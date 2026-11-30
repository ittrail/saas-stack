/**
 * The operator's sign-in policy, mapped to and from what Keycloak keeps:
 * the realm's `passwordPolicy` string, its brute-force and session fields,
 * and the browser flow's OTP sub-flow plus the CONFIGURE_TOTP required
 * action. Pure, so it is pinned without a Keycloak.
 *
 *   npm test --workspace=services/auth-gateway
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  formatPasswordPolicy,
  mfaFromFlow,
  mfaRequirements,
  otpExecutionsOf,
  parsePasswordPolicy,
  policyFromRealm,
  realmPatchFor,
} from '../src/adapters/keycloak/realm-policy.js';

describe('the password policy string', () => {
  it('parses every term the portal offers, in either of the two spellings Keycloak uses', () => {
    const parsed = parsePasswordPolicy(
      'length(12) and maxLength(64) and digits(1) and upperCase(2) and lowerCase(1) and specialChars(1) ' +
        'and notUsername(undefined) and notEmail and passwordHistory(3) and forceExpiredPasswordChange(90)',
    );
    assert.deepEqual(parsed.policy, {
      minLength: 12,
      maxLength: 64,
      digits: 1,
      upperCase: 2,
      lowerCase: 1,
      specialChars: 1,
      notUsername: true,
      notEmail: true,
      history: 3,
      expiryDays: 90,
    });
    assert.deepEqual(parsed.other, []);
  });

  it('keeps the terms it does not know, so a save from the portal cannot drop them', () => {
    const parsed = parsePasswordPolicy('hashIterations(210000) and length(8) and regexPattern(^[a-z]+$)');
    assert.deepEqual(parsed.policy, { minLength: 8 });
    assert.deepEqual(parsed.other, ['hashIterations(210000)', 'regexPattern(^[a-z]+$)']);
    assert.equal(
      formatPasswordPolicy(parsed.policy, parsed.other),
      'length(8) and hashIterations(210000) and regexPattern(^[a-z]+$)',
    );
  });

  it('formats an empty policy as an empty string, which is how Keycloak spells "none"', () => {
    assert.equal(formatPasswordPolicy({}, []), '');
    assert.deepEqual(parsePasswordPolicy(''), { policy: {}, other: [] });
    assert.deepEqual(parsePasswordPolicy(undefined), { policy: {}, other: [] });
  });

  it('writes booleans bare and drops a zero or an unset number', () => {
    assert.equal(
      formatPasswordPolicy({ minLength: 10, digits: 0, upperCase: undefined, notUsername: true, notEmail: false }, []),
      'length(10) and notUsername',
    );
  });
});

/** The browser flow as Keycloak 26 lists it, trimmed to what matters. */
const flow = [
  { id: 'cookie', displayName: 'Cookie', providerId: 'auth-cookie', requirement: 'ALTERNATIVE', level: 0, index: 0 },
  { id: 'forms', displayName: 'forms', authenticationFlow: true, requirement: 'ALTERNATIVE', level: 0, index: 4 },
  { id: 'pw', displayName: 'Username Password Form', providerId: 'auth-username-password-form', requirement: 'REQUIRED', level: 1, index: 0 },
  { id: '2fa', displayName: 'Browser - Conditional 2FA', authenticationFlow: true, requirement: 'CONDITIONAL', level: 1, index: 1 },
  { id: 'cond', displayName: 'Condition - user configured', providerId: 'conditional-user-configured', requirement: 'REQUIRED', level: 2, index: 0 },
  { id: 'otp', displayName: 'OTP Form', providerId: 'auth-otp-form', requirement: 'ALTERNATIVE', level: 2, index: 2 },
  { id: 'webauthn', displayName: 'WebAuthn Authenticator', providerId: 'webauthn-authenticator', requirement: 'DISABLED', level: 2, index: 3 },
];

describe('the OTP sub-flow', () => {
  it('is found as the parent of the OTP form, whatever Keycloak calls it this release', () => {
    const found = otpExecutionsOf(flow);
    assert.equal(found?.subflow.id, '2fa');
    assert.equal(found?.otpForm.id, 'otp');
    // An older Keycloak names it "Browser - Conditional OTP"; the lookup
    // does not read the name at all.
    const renamed = flow.map((e) => (e.id === '2fa' ? { ...e, displayName: 'Browser - Conditional OTP' } : e));
    assert.equal(otpExecutionsOf(renamed)?.subflow.id, '2fa');
    assert.equal(otpExecutionsOf(flow.filter((e) => e.id !== 'otp')), null);
  });

  it('reads the three states back from the sub-flow and the required action', () => {
    assert.equal(mfaFromFlow('CONDITIONAL', 'ALTERNATIVE', { enabled: true, defaultAction: false }), 'optional');
    assert.equal(mfaFromFlow('REQUIRED', 'REQUIRED', { enabled: true, defaultAction: true }), 'required');
    assert.equal(mfaFromFlow('REQUIRED', 'ALTERNATIVE', { enabled: true, defaultAction: false }), 'required');
    assert.equal(mfaFromFlow('DISABLED', 'ALTERNATIVE', { enabled: true, defaultAction: false }), 'off');
    // The sub-flow says conditional but the action that lets anybody set an
    // authenticator up is gone: nobody can ever be asked, so it is off.
    assert.equal(mfaFromFlow('CONDITIONAL', 'ALTERNATIVE', { enabled: false, defaultAction: false }), 'off');
  });

  it('writes each state as one sub-flow requirement, one OTP form requirement and one required action', () => {
    assert.deepEqual(mfaRequirements('off'), {
      subflow: 'DISABLED',
      otpForm: 'ALTERNATIVE',
      action: { enabled: false, defaultAction: false },
    });
    assert.deepEqual(mfaRequirements('optional'), {
      subflow: 'CONDITIONAL',
      otpForm: 'ALTERNATIVE',
      action: { enabled: true, defaultAction: false },
    });
    // REQUIRED on both: the sub-flow so the conditions inside it stop
    // gating, the form so a user without an authenticator is sent to set one
    // up rather than skipped. The action's default puts it on every new
    // account at first sign-in.
    assert.deepEqual(mfaRequirements('required'), {
      subflow: 'REQUIRED',
      otpForm: 'REQUIRED',
      action: { enabled: true, defaultAction: true },
    });
  });
});

describe('the realm representation', () => {
  const realm = {
    passwordPolicy: 'length(8) and hashIterations(210000)',
    bruteForceProtected: true,
    permanentLockout: false,
    failureFactor: 5,
    waitIncrementSeconds: 60,
    maxFailureWaitSeconds: 900,
    maxDeltaTimeSeconds: 43200,
    ssoSessionIdleTimeout: 1800,
    ssoSessionMaxLifespan: 36000,
    registrationAllowed: true,
    browserFlow: 'browser',
  };

  it('is read into the policy the portal shows', () => {
    assert.deepEqual(policyFromRealm(realm, 'optional'), {
      password: { minLength: 8 },
      mfa: 'optional',
      bruteForce: {
        enabled: true,
        permanentLockout: false,
        failureFactor: 5,
        waitIncrementSeconds: 60,
        maxFailureWaitSeconds: 900,
        maxDeltaTimeSeconds: 43200,
      },
      sessions: { idleSeconds: 1800, maxSeconds: 36000 },
      registrationAllowed: true,
    });
  });

  it('is patched block by block, and a block that was not sent is not touched', () => {
    const patch = realmPatchFor(realm, {
      password: { minLength: 12, digits: 1 },
      sessions: { idleSeconds: 900, maxSeconds: 28800 },
    });
    assert.deepEqual(patch, {
      passwordPolicy: 'length(12) and digits(1) and hashIterations(210000)',
      ssoSessionIdleTimeout: 900,
      ssoSessionMaxLifespan: 28800,
    });
    assert.deepEqual(
      realmPatchFor(realm, { bruteForce: { enabled: false } }),
      { bruteForceProtected: false },
    );
    assert.deepEqual(realmPatchFor(realm, {}), {});
  });
});
