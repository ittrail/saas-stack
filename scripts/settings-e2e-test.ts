/**
 * End-to-end proof of the operator's SIGN-IN POLICY card on /settings.
 *
 *   npm run test:settings
 *
 * Before it existed, the password policy, the second-factor rule, the
 * lockout rule and the session lifetimes lived in Keycloak's admin console,
 * which Traefik deliberately does not route: setting them meant `docker exec
 * … kcadm.sh update realms/saas-stack`. And an app used to be able to
 * declare `auth.passwordPolicy` and `auth.mfa`, which in shared-realm mode
 * rewrote them for every other app on every boot -- and `mfa.required`
 * never enforced anything at all (docs/authentication.md, "Shared realm and per-tenant mode").
 *
 * What this suite proves, in order:
 *
 *   1. A super-admin signs in through the real login page and /settings
 *      carries the card, filled from what the realm has.
 *   2. Saving the card LANDS IN KEYCLOAK: the realm's passwordPolicy string,
 *      its brute-force fields and its session lifetimes are read back with
 *      kcadm; the browser flow's OTP sub-flow and OTP form read REQUIRED and
 *      CONFIGURE_TOTP is a default action.
 *   3. The policy is ENFORCED, not merely stored: a password shorter than
 *      the new minimum is refused for a new account, and a fresh account's
 *      sign-in stops on Keycloak's authenticator-setup page before it gets
 *      anywhere near an app.
 *   4. The card reads the saved values back, so the operator sees what is.
 *
 * Needs: the dev stack up (`docker_compose_pkg_dev`), `npx playwright install
 * chromium` once, and the Keycloak container reachable through `docker exec`
 * (the super-admin role grant and the read-back are realm administration).
 *
 * It changes the realm's policy for the duration of the run and restores
 * what it found on the way out, whatever happened in between -- a stack
 * left with a second factor required would refuse every other suite's
 * password grant.
 */

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import type { Browser, BrowserContext, Page } from 'playwright';

import { acceptTermsIfShown } from './lib/platform-terms.js';

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// ── Configuration ──────────────────────────────────────────────────────────

function envFileDefaults(): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    const raw = readFileSync(resolve(ROOT, 'docker_compose_pkg_dev/.env'), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
      if (m) out[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
    }
  } catch {
    // Not there — every value must then come from the environment.
  }
  return out;
}

const FILE_ENV = envFileDefaults();

function setting(name: string, fallback?: string): string {
  const value = process.env[name] ?? FILE_ENV[name] ?? fallback;
  if (value === undefined || value === '') {
    throw new Error(`${name} is not set (and not in docker_compose_pkg_dev/.env)`);
  }
  return value;
}

const BASE_DOMAIN = setting('BASE_DOMAIN', 'saas.localtest.me');
const PORT = process.env.STACK_PORT ?? '8080';
const HOST = (sub: string) => `http://${sub}.${BASE_DOMAIN}:${PORT}`;

const PORTAL_URL = process.env.PORTAL_URL ?? `http://auth.${BASE_DOMAIN}:${PORT}`;
const AUTH_GATEWAY_URL = process.env.AUTH_GATEWAY_URL ?? HOST('auth-gw.saas-stack');
const REALM = process.env.KEYCLOAK_REALM ?? 'saas-stack';

const ADMIN_KEY = setting('PLATFORM_ADMIN_KEY');
const KC_ADMIN_USER = setting('KEYCLOAK_ADMIN_USER', 'admin');
const KC_ADMIN_PASSWORD = setting('KEYCLOAK_ADMIN_PASSWORD');
const KC_CONTAINER = process.env.KEYCLOAK_CONTAINER ?? 'docker_compose_pkg_dev-keycloak-1';

const HEADLESS = process.env.HEADED !== '1';
const APP = process.env.SETTINGS_APP ?? 'test-app';

/** Long enough for the policy this suite sets (11) and whatever it finds. */
const PASSWORD = 'e2e-Settings-Policy-9!';

// ── Reporting ──────────────────────────────────────────────────────────────

const failures: string[] = [];
let checks = 0;

function check(ok: boolean, what: string, detail?: unknown): void {
  checks += 1;
  if (ok) {
    console.log(`  ok   ${what}`);
  } else {
    const extra = detail === undefined ? '' : ` — ${String(JSON.stringify(detail)).slice(0, 400)}`;
    console.log(`  FAIL ${what}${extra}`);
    failures.push(what);
  }
}

function require_(condition: boolean, message: string, detail?: unknown): void {
  if (!condition) {
    throw new Error(`${message}${detail === undefined ? '' : ` — ${JSON.stringify(detail).slice(0, 600)}`}`);
  }
}

// ── HTTP ───────────────────────────────────────────────────────────────────

interface Json {
  status: number;
  body: Record<string, unknown>;
}

async function api(method: string, url: string, body?: unknown): Promise<Json> {
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${ADMIN_KEY}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw = await res.text();
  try {
    return { status: res.status, body: raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {} };
  } catch {
    return { status: res.status, body: { raw: raw.slice(0, 400) } };
  }
}

// ── Realm administration, through the container ────────────────────────────

let kcLoggedIn = false;

async function kcadm(args: string[]): Promise<string> {
  if (!kcLoggedIn) {
    await execFileAsync('docker', [
      'exec', KC_CONTAINER, '/opt/keycloak/bin/kcadm.sh',
      'config', 'credentials',
      '--server', 'http://localhost:8080',
      '--realm', 'master',
      '--user', KC_ADMIN_USER,
      '--password', KC_ADMIN_PASSWORD,
    ]);
    kcLoggedIn = true;
  }
  const { stdout } = await execFileAsync(
    'docker',
    ['exec', KC_CONTAINER, '/opt/keycloak/bin/kcadm.sh', ...args],
    { maxBuffer: 8 * 1024 * 1024 },
  );
  return stdout;
}

async function kcadmJson<T>(args: string[]): Promise<T> {
  return JSON.parse(await kcadm(args)) as T;
}

interface RealmFields {
  passwordPolicy?: string;
  bruteForceProtected?: boolean;
  permanentLockout?: boolean;
  failureFactor?: number;
  waitIncrementSeconds?: number;
  maxFailureWaitSeconds?: number;
  maxDeltaTimeSeconds?: number;
  ssoSessionIdleTimeout?: number;
  ssoSessionMaxLifespan?: number;
  browserFlow?: string;
}

interface Execution {
  id: string;
  displayName?: string;
  providerId?: string;
  requirement: string;
  level: number;
  authenticationFlow?: boolean;
}

/** What Keycloak actually holds, from the three places the policy lives. */
async function readKeycloak(): Promise<{ realm: RealmFields; subflow?: string; otpForm?: string; totp: { enabled: boolean; defaultAction: boolean } }> {
  const realm = await kcadmJson<RealmFields>([
    'get', `realms/${REALM}`,
    '--fields', 'passwordPolicy,bruteForceProtected,permanentLockout,failureFactor,waitIncrementSeconds,maxFailureWaitSeconds,maxDeltaTimeSeconds,ssoSessionIdleTimeout,ssoSessionMaxLifespan,browserFlow',
  ]);
  const flow = await kcadmJson<Execution[]>([
    'get', `authentication/flows/${encodeURIComponent(realm.browserFlow ?? 'browser')}/executions`, '-r', REALM,
  ]);
  const at = flow.findIndex((e) => e.providerId === 'auth-otp-form');
  let subflow: string | undefined;
  if (at >= 0) {
    for (let i = at - 1; i >= 0; i -= 1) {
      if (flow[i].authenticationFlow && flow[i].level === flow[at].level - 1) {
        subflow = flow[i].requirement;
        break;
      }
    }
  }
  const totp = await kcadmJson<{ enabled: boolean; defaultAction: boolean }>([
    'get', 'authentication/required-actions/CONFIGURE_TOTP', '-r', REALM,
  ]);
  return { realm, subflow, otpForm: at >= 0 ? flow[at].requirement : undefined, totp: { enabled: totp.enabled, defaultAction: totp.defaultAction } };
}

// ── The browser ────────────────────────────────────────────────────────────

async function signIn(page: Page, email: string): Promise<void> {
  await page.goto(`${PORTAL_URL}/auth/login`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForSelector('#kc-form-login', { state: 'visible', timeout: 60_000 });
  await page.fill('#username', email);
  await page.fill('#password', PASSWORD);
  await page.click('#kc-login');
  await acceptTermsIfShown(page);
  await page.waitForURL((u) => u.href.startsWith(PORTAL_URL) && !u.pathname.startsWith('/realms'), {
    timeout: 60_000,
  });
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const stamp = `pol${Date.now()}`;
  const emailAdmin = `${stamp}-operator@example.test`;
  const emailSubject = `${stamp}-subject@example.test`;

  let browser: Browser | undefined;
  let ctxAdmin: BrowserContext | undefined;
  let ctxSubject: BrowserContext | undefined;
  let userAdmin = '';
  let userSubject = '';
  let original: Record<string, unknown> | undefined;

  console.log('The sign-in policy, end to end');
  console.log(`  portal   ${PORTAL_URL}`);
  console.log(`  operator ${emailAdmin}\n`);

  try {
    // ── 0. What the realm has now, to put back afterwards ─────────────────
    const before = await api('GET', `${AUTH_GATEWAY_URL}/internal/realm/policy`);
    require_(before.status === 200, 'the gateway did not answer the current policy; is the stack up and rebuilt?', before);
    original = before.body.data as Record<string, unknown>;
    check(
      typeof original.mfa === 'string' && typeof (original.bruteForce as { enabled?: unknown })?.enabled === 'boolean',
      'the gateway reports the realm\'s current sign-in policy',
      original,
    );
    require_(original.mfa !== 'required', 'the realm already requires a second factor; this suite needs a stack it can sign into with a password');

    // ── 1. The operator ───────────────────────────────────────────────────
    console.log('\n1. Creating the operator...');
    const createdAdmin = await api('POST', `${AUTH_GATEWAY_URL}/api/v1/${APP}/users`, {
      email: emailAdmin, password: PASSWORD, firstName: 'Ops', lastName: 'Operator', emailVerified: true,
    });
    require_(createdAdmin.status === 201 || createdAdmin.status === 200, 'could not create the operator', createdAdmin);
    userAdmin = String((createdAdmin.body.data as Record<string, unknown>).userId ?? '');
    await kcadm(['add-roles', '-r', REALM, '--uusername', emailAdmin, '--rolename', 'super-admin']);
    check(true, 'the operator holds the super-admin realm role');

    browser = await chromium.launch({ headless: HEADLESS });
    ctxAdmin = await browser.newContext({ locale: 'en-US' });
    const page = await ctxAdmin.newPage();
    await signIn(page, emailAdmin);

    // ── 2. The card ───────────────────────────────────────────────────────
    console.log('\n2. Opening /settings...');
    await page.goto(`${PORTAL_URL}/settings`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForSelector('[data-testid="sign-in-policy"]', { state: 'visible', timeout: 30_000 });
    const shownMfa = await page.locator('input[name="mfa"]:checked').getAttribute('value');
    check(shownMfa === original.mfa, `the card shows the second-factor rule the realm has (${String(original.mfa)})`, shownMfa);
    const shownIdle = await page.locator('[data-testid="policy-idleMinutes"]').inputValue();
    check(
      Number(shownIdle) === Math.round(Number((original.sessions as { idleSeconds: number }).idleSeconds) / 60),
      'and the session idle time, in minutes',
      { shownIdle, original: original.sessions },
    );

    // ── 3. Saving it ──────────────────────────────────────────────────────
    console.log('\n3. Saving a policy...');
    await page.fill('[data-testid="policy-minLength"]', '11');
    await page.fill('[data-testid="policy-digits"]', '1');
    await page.fill('[data-testid="policy-history"]', '2');
    await page.locator('[data-testid="policy-notUsername"]').setChecked(true);
    await page.locator('[data-testid="policy-mfa-required"]').check();
    await page.locator('[data-testid="policy-bruteForceEnabled"]').setChecked(true);
    await page.fill('[data-testid="policy-failureFactor"]', '7');
    await page.fill('[data-testid="policy-waitIncrementMinutes"]', '2');
    await page.fill('[data-testid="policy-maxFailureWaitMinutes"]', '20');
    await page.fill('[data-testid="policy-maxDeltaTimeHours"]', '13');
    await page.fill('[data-testid="policy-idleMinutes"]', '25');
    await page.fill('[data-testid="policy-maxHours"]', '9');
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30_000 }),
      page.click('[data-testid="policy-save"]'),
    ]);
    await page.waitForSelector('.alert', { state: 'visible', timeout: 30_000 });
    const flash = page.locator('.alert').first();
    const flashClass = (await flash.getAttribute('class')) ?? '';
    check(flashClass.includes('alert-success'), 'the portal reports the policy as saved', { flashClass, text: await flash.innerText() });

    // ── 4. Read back from Keycloak, not from the portal ───────────────────
    console.log('\n4. Reading Keycloak...');
    const kc = await readKeycloak();
    const terms = (kc.realm.passwordPolicy ?? '').split(/\s+and\s+/).map((t) => t.trim());
    check(
      terms.includes('length(11)') && terms.includes('digits(1)') && terms.includes('passwordHistory(2)') && terms.includes('notUsername'),
      'the realm\'s passwordPolicy string carries the four terms',
      kc.realm.passwordPolicy,
    );
    check(
      kc.realm.bruteForceProtected === true && kc.realm.failureFactor === 7 && kc.realm.waitIncrementSeconds === 120 &&
        kc.realm.maxFailureWaitSeconds === 1200 && kc.realm.maxDeltaTimeSeconds === 46800,
      'the brute-force fields landed, minutes and hours turned into seconds',
      kc.realm,
    );
    check(
      kc.realm.ssoSessionIdleTimeout === 1500 && kc.realm.ssoSessionMaxLifespan === 32400,
      'the session lifetimes landed',
      { idle: kc.realm.ssoSessionIdleTimeout, max: kc.realm.ssoSessionMaxLifespan },
    );
    check(kc.subflow === 'REQUIRED' && kc.otpForm === 'REQUIRED', 'the browser flow\'s OTP sub-flow and OTP form are REQUIRED', kc);
    check(kc.totp.enabled && kc.totp.defaultAction, 'CONFIGURE_TOTP is enabled and a default action', kc.totp);

    // ── 5. Enforced, not merely stored ────────────────────────────────────
    console.log('\n5. The policy in force...');
    const tooShort = await api('POST', `${AUTH_GATEWAY_URL}/api/v1/${APP}/users`, {
      email: `${stamp}-short@example.test`, password: 'short1', emailVerified: true,
    });
    check(tooShort.status === 400, 'a new account with a 6-character password is refused (400)', tooShort);
    if (tooShort.status !== 400) {
      const id = String(((tooShort.body.data ?? {}) as Record<string, unknown>).userId ?? '');
      if (id) await api('DELETE', `${AUTH_GATEWAY_URL}/api/v1/${APP}/users/${id}`).catch(() => {});
    }

    const createdSubject = await api('POST', `${AUTH_GATEWAY_URL}/api/v1/${APP}/users`, {
      email: emailSubject, password: PASSWORD, firstName: 'Second', lastName: 'Factor', emailVerified: true,
    });
    require_(createdSubject.status === 201 || createdSubject.status === 200, 'could not create the subject', createdSubject);
    userSubject = String((createdSubject.body.data as Record<string, unknown>).userId ?? '');

    ctxSubject = await browser.newContext({ locale: 'en-US' });
    const subjectPage = await ctxSubject.newPage();
    await subjectPage.goto(`${PORTAL_URL}/auth/login`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await subjectPage.waitForSelector('#kc-form-login', { state: 'visible', timeout: 60_000 });
    await subjectPage.fill('#username', emailSubject);
    await subjectPage.fill('#password', PASSWORD);
    await subjectPage.click('#kc-login');
    // Keycloak's own authenticator-setup page: the one-time-code field and
    // the secret it shows for manual entry. Nothing in the stack renders
    // either, so their presence is Keycloak enforcing the rule.
    const setup = await Promise.race([
      subjectPage.waitForSelector('#totp, input[name="totp"]', { state: 'visible', timeout: 30_000 }).then(() => 'setup' as const),
      subjectPage.waitForURL((u) => u.href.startsWith(PORTAL_URL) && !u.pathname.startsWith('/realms'), { timeout: 30_000 }).then(() => 'through' as const).catch(() => null),
    ]).catch(() => null);
    check(
      setup === 'setup',
      'a fresh account\'s sign-in stops on the authenticator-setup page before it reaches anything',
      { outcome: setup, url: subjectPage.url() },
    );
    await ctxSubject.close();
    ctxSubject = undefined;

    // ── 6. The card reads it back ─────────────────────────────────────────
    console.log('\n6. The card after the save...');
    await page.goto(`${PORTAL_URL}/settings`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForSelector('[data-testid="sign-in-policy"]', { state: 'visible', timeout: 30_000 });
    const after = {
      minLength: await page.locator('[data-testid="policy-minLength"]').inputValue(),
      mfa: await page.locator('input[name="mfa"]:checked').getAttribute('value'),
      failureFactor: await page.locator('[data-testid="policy-failureFactor"]').inputValue(),
      idle: await page.locator('[data-testid="policy-idleMinutes"]').inputValue(),
      notUsername: await page.locator('[data-testid="policy-notUsername"]').isChecked(),
    };
    check(
      after.minLength === '11' && after.mfa === 'required' && after.failureFactor === '7' && after.idle === '25' && after.notUsername,
      'the card shows the saved policy, read from the realm',
      after,
    );
  } finally {
    await ctxSubject?.close().catch(() => {});
    await ctxAdmin?.close().catch(() => {});
    await browser?.close().catch(() => {});

    console.log('\nRestoring the realm...');
    if (original) {
      const restored = await api('PUT', `${AUTH_GATEWAY_URL}/internal/realm/policy`, {
        password: original.password,
        mfa: original.mfa,
        bruteForce: original.bruteForce,
        sessions: original.sessions,
      });
      if (restored.status !== 200) {
        console.log(`  FAIL could not restore the sign-in policy: ${JSON.stringify(restored).slice(0, 400)}`);
        failures.push('restore the sign-in policy');
      } else {
        const now = (restored.body.data ?? {}) as Record<string, unknown>;
        console.log(`  ok   restored (mfa ${String(now.mfa)}, password ${JSON.stringify(now.password)})`);
      }
    }
    if (!process.env.KEEP_SETTINGS_ARTIFACTS) {
      for (const id of [userAdmin, userSubject]) {
        if (id) await api('DELETE', `${AUTH_GATEWAY_URL}/api/v1/${APP}/users/${id}`).catch(() => {});
      }
      console.log('Removed the operator and the subject.');
    }
  }

  console.log(`\n${checks - failures.length}/${checks} checks passed.`);
  if (failures.length > 0) {
    console.log('\nFailed:');
    for (const f of failures) console.log(`  - ${f}`);
  }
  process.exit(failures.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
