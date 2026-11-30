import type { BruteForcePolicy, MfaRequirement, PasswordPolicy, RealmPolicy, RealmPolicyUpdate, SessionPolicy } from '@saas-stack/shared';

/**
 * The operator's sign-in policy ⇄ what Keycloak keeps.
 *
 * Keycloak spreads it over three places: the realm's `passwordPolicy` string
 * (`length(12) and digits(1) and notUsername`), a dozen realm fields for
 * brute-force detection and session lifetimes, and — for whether a second
 * factor is asked — the browser flow's OTP sub-flow plus the
 * `CONFIGURE_TOTP` required action. Nothing here talks to Keycloak; the
 * adapter reads, this module decides, the adapter writes. It used to be an
 * app's business (`auth.passwordPolicy`, `auth.mfa` in the declaration),
 * which in shared-realm mode meant every app rewrote the policy for every
 * other app on every boot and `mfa.required` enforced nothing. It is the operator's now, from the portal, and it has to work.
 */

// ── The password policy string ─────────────────────────────────────────────

/** Keycloak's policy provider ids, and which field of ours each one is. */
const NUMERIC_TERMS: Array<[keyof PasswordPolicy, string]> = [
  ['minLength', 'length'],
  ['maxLength', 'maxLength'],
  ['digits', 'digits'],
  ['upperCase', 'upperCase'],
  ['lowerCase', 'lowerCase'],
  ['specialChars', 'specialChars'],
  ['history', 'passwordHistory'],
  ['expiryDays', 'forceExpiredPasswordChange'],
];
const BOOLEAN_TERMS: Array<[keyof PasswordPolicy, string]> = [
  ['notUsername', 'notUsername'],
  ['notEmail', 'notEmail'],
];

/**
 * `length(12) and notUsername(undefined) and hashIterations(210000)` → the
 * fields the portal offers, plus every term it does not know, verbatim.
 * Keycloak writes a value-less provider as `notUsername(undefined)` when it
 * is set from its own console and accepts the bare `notUsername` too; both
 * are read, the bare form is written.
 */
export function parsePasswordPolicy(value: string | undefined | null): { policy: PasswordPolicy; other: string[] } {
  const policy: PasswordPolicy = {};
  const other: string[] = [];
  const raw = (value ?? '').trim();
  if (!raw) return { policy, other };

  for (const term of raw.split(/\s+and\s+/i).map((t) => t.trim()).filter(Boolean)) {
    const m = /^([A-Za-z]+)(?:\((.*)\))?$/.exec(term);
    if (!m) {
      other.push(term);
      continue;
    }
    const [, name, arg] = m;
    const numeric = NUMERIC_TERMS.find(([, id]) => id === name);
    if (numeric) {
      const n = Number.parseInt(arg ?? '', 10);
      if (Number.isFinite(n)) {
        policy[numeric[0]] = n as never;
        continue;
      }
    }
    const boolean = BOOLEAN_TERMS.find(([, id]) => id === name);
    if (boolean && (arg === undefined || arg === '' || arg === 'undefined')) {
      policy[boolean[0]] = true as never;
      continue;
    }
    other.push(term);
  }
  return { policy, other };
}

/** The inverse: our fields first, then whatever else the realm carried. */
export function formatPasswordPolicy(policy: PasswordPolicy, other: string[]): string {
  const terms: string[] = [];
  for (const [field, id] of NUMERIC_TERMS) {
    const n = policy[field];
    if (typeof n === 'number' && Number.isFinite(n) && n > 0) terms.push(`${id}(${Math.floor(n)})`);
  }
  for (const [field, id] of BOOLEAN_TERMS) {
    if (policy[field] === true) terms.push(id);
  }
  return [...terms, ...other].join(' and ');
}

// ── The OTP sub-flow ───────────────────────────────────────────────────────

/** One entry of `GET /authentication/flows/{alias}/executions`, the fields read here. */
export interface FlowExecution {
  id: string;
  displayName?: string;
  providerId?: string;
  requirement: string;
  level: number;
  index: number;
  authenticationFlow?: boolean;
}

export type Requirement = 'REQUIRED' | 'ALTERNATIVE' | 'CONDITIONAL' | 'DISABLED';

/**
 * The OTP form and the sub-flow that holds it.
 *
 * Keycloak has called that sub-flow "Browser - Conditional OTP" and, since
 * 26, "Browser - Conditional 2FA"; the next release may call it something
 * else. The name is not read: the sub-flow is the nearest flow entry above
 * the `auth-otp-form` execution one level up, which is what "its parent"
 * means in the flat list Keycloak returns.
 */
export function otpExecutionsOf(executions: FlowExecution[]): { subflow: FlowExecution; otpForm: FlowExecution } | null {
  const at = executions.findIndex((e) => e.providerId === 'auth-otp-form');
  if (at < 0) return null;
  const otpForm = executions[at];
  for (let i = at - 1; i >= 0; i -= 1) {
    const e = executions[i];
    if (e.authenticationFlow && e.level === otpForm.level - 1) return { subflow: e, otpForm };
  }
  return null;
}

export interface RequiredActionState {
  enabled: boolean;
  defaultAction: boolean;
}

/**
 * off / optional / required, read back from what is actually there. The
 * sub-flow decides; a realm whose CONFIGURE_TOTP action is disabled is off
 * whatever the flow says, because nobody can set an authenticator up.
 */
export function mfaFromFlow(subflow: string, otpForm: string, action: RequiredActionState): MfaRequirement {
  if (!action.enabled) return 'off';
  if (subflow === 'DISABLED') return 'off';
  if (subflow === 'REQUIRED') return 'required';
  if (otpForm === 'DISABLED') return 'off';
  return 'optional';
}

/**
 * What each state writes.
 *
 * `required` sets the SUB-FLOW to REQUIRED, which makes Keycloak ignore the
 * "user configured" condition inside it, AND the OTP form to REQUIRED, which
 * makes a user without an authenticator set one up on the spot instead of
 * being skipped; the required action's default puts it on every new account
 * at first sign-in as well. `optional` is Keycloak's own default: asked of
 * whoever set one up. `off` disables the sub-flow, so an authenticator that
 * exists is not asked for, and hides the setup from the account console.
 */
export function mfaRequirements(mode: MfaRequirement): { subflow: Requirement; otpForm: Requirement; action: RequiredActionState } {
  switch (mode) {
    case 'off':
      return { subflow: 'DISABLED', otpForm: 'ALTERNATIVE', action: { enabled: false, defaultAction: false } };
    case 'required':
      return { subflow: 'REQUIRED', otpForm: 'REQUIRED', action: { enabled: true, defaultAction: true } };
    case 'optional':
    default:
      return { subflow: 'CONDITIONAL', otpForm: 'ALTERNATIVE', action: { enabled: true, defaultAction: false } };
  }
}

// ── The realm representation ───────────────────────────────────────────────

/** The realm fields this policy reads and writes. */
export interface RealmPolicyFields {
  passwordPolicy?: string | null;
  bruteForceProtected?: boolean;
  permanentLockout?: boolean;
  failureFactor?: number;
  waitIncrementSeconds?: number;
  maxFailureWaitSeconds?: number;
  maxDeltaTimeSeconds?: number;
  ssoSessionIdleTimeout?: number;
  ssoSessionMaxLifespan?: number;
  registrationAllowed?: boolean;
  browserFlow?: string;
}

export function policyFromRealm(realm: RealmPolicyFields, mfa: MfaRequirement): RealmPolicy {
  const bruteForce: BruteForcePolicy = {
    enabled: realm.bruteForceProtected === true,
    permanentLockout: realm.permanentLockout === true,
    failureFactor: realm.failureFactor ?? 30,
    waitIncrementSeconds: realm.waitIncrementSeconds ?? 60,
    maxFailureWaitSeconds: realm.maxFailureWaitSeconds ?? 900,
    maxDeltaTimeSeconds: realm.maxDeltaTimeSeconds ?? 43200,
  };
  const sessions: SessionPolicy = {
    idleSeconds: realm.ssoSessionIdleTimeout ?? 1800,
    maxSeconds: realm.ssoSessionMaxLifespan ?? 36000,
  };
  return {
    password: parsePasswordPolicy(realm.passwordPolicy).policy,
    mfa,
    bruteForce,
    sessions,
    registrationAllowed: realm.registrationAllowed === true,
  };
}

/**
 * The realm PUT for an update. Block by block: a block the caller did not
 * send changes nothing, and inside the password block the terms the portal
 * does not know are carried over from what the realm has.
 */
export function realmPatchFor(realm: RealmPolicyFields, update: RealmPolicyUpdate): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (update.password) {
    const { other } = parsePasswordPolicy(realm.passwordPolicy);
    patch.passwordPolicy = formatPasswordPolicy(update.password, other);
  }
  if (update.bruteForce) {
    const b = update.bruteForce;
    if (b.enabled !== undefined) patch.bruteForceProtected = b.enabled;
    if (b.permanentLockout !== undefined) patch.permanentLockout = b.permanentLockout;
    if (b.failureFactor !== undefined) patch.failureFactor = b.failureFactor;
    if (b.waitIncrementSeconds !== undefined) patch.waitIncrementSeconds = b.waitIncrementSeconds;
    if (b.maxFailureWaitSeconds !== undefined) patch.maxFailureWaitSeconds = b.maxFailureWaitSeconds;
    if (b.maxDeltaTimeSeconds !== undefined) patch.maxDeltaTimeSeconds = b.maxDeltaTimeSeconds;
  }
  if (update.sessions) {
    if (update.sessions.idleSeconds !== undefined) patch.ssoSessionIdleTimeout = update.sessions.idleSeconds;
    if (update.sessions.maxSeconds !== undefined) patch.ssoSessionMaxLifespan = update.sessions.maxSeconds;
  }
  if (update.registrationAllowed !== undefined) patch.registrationAllowed = update.registrationAllowed;
  return patch;
}
