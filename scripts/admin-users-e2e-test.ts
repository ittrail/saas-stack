/**
 * End-to-end proof of the CROSS-APP user directory in the admin portal.
 *
 *   npm run test:admin-users
 *
 * The directory answers three questions across app boundaries:
 *
 *   - WHO IS REGISTERED HERE, including a person who has not completed an app
 *     sign-in and therefore has no app_access marker yet.
 *   - WHICH APPS IS THIS PERSON IN, from the realm-wide membership markers.
 *   - HOW DID THEY REGISTER, from Keycloak's federated-identity links rather
 *     than a guess based on whether a password exists.
 *
 * What this suite proves, in order:
 *
 *   1. The directory reads the REAL source for the registration method. One
 *      user is given a genuine Keycloak federated-identity link against a
 *      throwaway identity provider, the other has only a password, and the
 *      two must come back different. A directory that guessed "password" for
 *      everybody would pass every other check in this file.
 *   2. A super-admin signs in through the real login page and the navigation
 *      offers the directory.
 *   3. The listing shows BOTH users — one created in each of two different
 *      apps — each against its own app and its own registration method, and
 *      neither carrying the other's app.
 *   4. Narrowing to one app uses the same `app_access_*` marker the per-app
 *      screen uses: the other user disappears.
 *   5. The detail page assembles the three halves the stack keeps in three
 *      places: the subscription and the licence from PayGate, the consent
 *      records from platform-api, the identity and app membership from the
 *      auth-gateway.
 *   6. A SUSPENSION TAKES EFFECT (docs/operations.md): suspended from
 *      the card with a reason, the account is read back from the gateway and
 *      from Keycloak itself as disabled, with who, when and why recorded and
 *      not one session left; its sign-in is refused; lifting it clears the
 *      record and the same person signs in again. The operator's own account
 *      offers no form, and the platform refuses to suspend a super-admin.
 *   7. A signed-in NON-super-admin is refused the directory exactly as they
 *      are refused `/apps` — the same status, whatever that status is, so the
 *      check cannot drift away from the other privileged screens.
 *   8. The subscription controls on the row DO something: cancelling a plan
 *      from the directory is read back from PayGate as `cancelAtPeriodEnd`,
 *      and withdrawing the cancellation clears it again. Each goes through
 *      the server-rendered confirmation page, never a `confirm()` popup.
 *
 * Needs: the dev stack up (`docker_compose_pkg_dev`), `npx playwright install
 * chromium` once, and the Keycloak container reachable through `docker exec`
 * (the throwaway identity provider, the federated link and the super-admin
 * role grant are all realm administration, which Traefik deliberately does not
 * route from outside).
 *
 * It creates two apps' worth of users, one identity provider and one licence
 * row, and removes every one of them on the way out. The second app is
 * registered for the run and removed too; set ADMIN_USERS_APP_B to use one
 * that is already registered instead.
 */

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import type { Browser, BrowserContext, Page } from 'playwright';

import { registerFixtureApp, removeFixtureApp } from './lib/fixture-app.js';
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
const PAYGATE_URL = process.env.PAYGATE_URL ?? HOST('paygate.saas-stack');
const PLATFORM_URL = process.env.PLATFORM_URL ?? HOST('platform.saas-stack');
const REALM = process.env.KEYCLOAK_REALM ?? 'saas-stack';

const ADMIN_KEY = setting('PLATFORM_ADMIN_KEY');
const KC_ADMIN_USER = setting('KEYCLOAK_ADMIN_USER', 'admin');
const KC_ADMIN_PASSWORD = setting('KEYCLOAK_ADMIN_PASSWORD');
const KC_CONTAINER = process.env.KEYCLOAK_CONTAINER ?? 'docker_compose_pkg_dev-keycloak-1';
const PG_CONTAINER = process.env.POSTGRES_CONTAINER ?? 'docker_compose_pkg_dev-postgres-1';
const PG_USER = setting('POSTGRES_USER', 'saasstack');
const PG_PASSWORD = setting('POSTGRES_PASSWORD');

const HEADLESS = process.env.HEADED !== '1';

/** Two DIFFERENT apps: the whole point is a listing that spans them. */
const APP_A = process.env.ADMIN_USERS_APP_A ?? 'test-app';
/** Unset, the suite registers APP_B for the run (lib/fixture-app.ts). */
const OWN_APP_B = !process.env.ADMIN_USERS_APP_B;
const APP_B = process.env.ADMIN_USERS_APP_B ?? `admin-users-b-${Date.now().toString(36)}`;

/** Long enough for any realm password policy the stack might grow. */
const PASSWORD = 'e2e-User-Directory-9!';

/** The throwaway identity provider that makes "registered via" answerable. */
const IDP_ALIAS = 'admin-users-e2e-idp';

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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
//
// Traefik routes `/realms` on the portal host and nothing else, so Keycloak's
// admin API is deliberately unreachable from outside the compose network.
// Everything below is realm administration a person would do in the Keycloak
// console: a throwaway identity provider, a federated link on one account, and
// the super-admin role on another. `kcadm.sh` is the console's own CLI.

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

/** psql into paygate_db — the same door `scripts/lib/platform-db.ts` uses. */
async function paygateSql(query: string): Promise<string> {
  const { stdout } = await execFileAsync(
    'docker',
    [
      'exec', '-e', `PGPASSWORD=${PG_PASSWORD}`, PG_CONTAINER,
      'psql', '-U', PG_USER, '-d', 'paygate_db', '-t', '-A', '-c', query,
    ],
    { maxBuffer: 8 * 1024 * 1024 },
  );
  return stdout.trim();
}

// ── MailHog ────────────────────────────────────────────────────────────────
//
// The dev stack's mail sink, published on 8025 (docker_compose_pkg_dev). Its
// v2 API hands the message back part by part with each part's own headers,
// which is what lets the text and the HTML alternative be asserted
// separately rather than as one blob in which either could carry the text.

const MAILHOG_API = process.env.MAILHOG_API ?? 'http://127.0.0.1:8025';

interface MailHogPart {
  Headers: Record<string, string[]>;
  Body: string;
  MIME?: { Parts: MailHogPart[] } | null;
}

function decodePart(part: MailHogPart): string {
  const encoding = (part.Headers['Content-Transfer-Encoding']?.[0] ?? '').toLowerCase();
  if (encoding === 'base64') return Buffer.from(part.Body.replace(/\s+/g, ''), 'base64').toString('utf8');
  if (encoding === 'quoted-printable') {
    return Buffer.from(
      part.Body.replace(/=\r?\n/g, '').replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))),
      'latin1',
    ).toString('utf8');
  }
  return part.Body;
}

/** Every leaf part, whatever the nesting. */
function leaves(part: MailHogPart): MailHogPart[] {
  return part.MIME?.Parts?.length ? part.MIME.Parts.flatMap(leaves) : [part];
}

async function mailHogMessageTo(address: string): Promise<{ text: string; html: string } | null> {
  for (let attempt = 0; attempt < 15; attempt += 1) {
    try {
      const res = await fetch(`${MAILHOG_API}/api/v2/search?kind=to&query=${encodeURIComponent(address)}&limit=5`);
      if (res.ok) {
        const body = (await res.json()) as { items?: Array<{ Content: MailHogPart; MIME?: { Parts: MailHogPart[] } | null }> };
        const item = body.items?.[0];
        if (item) {
          const parts = leaves({ ...item.Content, MIME: item.MIME ?? item.Content.MIME ?? null });
          const typed = (type: string) =>
            parts
              .filter((p) => (p.Headers['Content-Type']?.[0] ?? '').toLowerCase().startsWith(type))
              .map(decodePart)
              .join('\n');
          return { text: typed('text/plain'), html: typed('text/html') };
        }
      }
    } catch {
      // MailHog not reachable yet, or not at all — say so after the last try.
    }
    await sleep(2_000);
  }
  return null;
}

// ── The browser ────────────────────────────────────────────────────────────

async function signIn(page: Page, email: string): Promise<void> {
  await page.goto(`${PORTAL_URL}/auth/login`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForSelector('#kc-form-login', { state: 'visible', timeout: 60_000 });
  await page.fill('#username', email);
  await page.fill('#password', PASSWORD);
  await page.click('#kc-login');
  // The consent gate is served INSTEAD of the destination, so it has to be
  // dealt with before waiting for the destination.
  await acceptTermsIfShown(page);
  await page.waitForURL((u) => u.href.startsWith(PORTAL_URL) && !u.pathname.startsWith('/realms'), {
    timeout: 60_000,
  });
}

interface DirectoryRow {
  email: string;
  registration: string;
  apps: string;
}

/** Read the directory table as rows, the way a person reads it. */
async function readDirectory(page: Page, url: string): Promise<DirectoryRow[]> {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForSelector('main', { state: 'visible', timeout: 30_000 });
  return page.evaluate(() => {
    const table = document.querySelector('[data-testid="user-directory"]');
    if (!table) return [];
    return Array.from(table.querySelectorAll('tbody tr')).map((tr) => {
      const cells = Array.from(tr.querySelectorAll('td')).map((td) => (td as HTMLElement).innerText.trim());
      return { email: cells[0] ?? '', registration: cells[2] ?? '', apps: cells[3] ?? '' };
    });
  });
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const stamp = `dir${Date.now()}`;
  const emailA = `${stamp}-password@example.test`;
  const emailB = `${stamp}-social@example.test`;
  const emailAdmin = `${stamp}-operator@example.test`;

  let browser: Browser | undefined;
  let ctxUser: BrowserContext | undefined;
  let ctxAdmin: BrowserContext | undefined;

  let userA = '';
  let userB = '';
  let userAdmin = '';
  let idpCreated = false;
  let licenceSeeded = false;
  let subscriptionSeeded = false;

  console.log('The cross-app user directory, end to end');
  console.log(`  portal   ${PORTAL_URL}`);
  console.log(`  apps     ${APP_A} (password user) and ${APP_B} (identity-provider user)`);
  console.log(`  operator ${emailAdmin}\n`);

  try {
    // ── 0. A throwaway identity provider ──────────────────────────────────
    //
    // Realm-wide, and therefore created and destroyed inside this run: with no
    // identity provider on the realm there is no federated identity any user
    // could have, and "registered via" would be unfalsifiable.
    console.log('0. Realm setup...');
    await kcadm([
      'create', 'identity-provider/instances', '-r', REALM,
      '-s', `alias=${IDP_ALIAS}`,
      '-s', 'providerId=oidc',
      '-s', 'enabled=true',
      '-s', 'config.clientId=admin-users-e2e',
      '-s', 'config.clientSecret=admin-users-e2e-secret',
      '-s', 'config.authorizationUrl=https://identity.invalid/auth',
      '-s', 'config.tokenUrl=https://identity.invalid/token',
    ]);
    idpCreated = true;
    check(true, `a throwaway identity provider (${IDP_ALIAS}) exists on the realm`);
    if (OWN_APP_B) {
      await registerFixtureApp({
        platformUrl: PLATFORM_URL, adminKey: ADMIN_KEY, appId: APP_B,
        displayName: 'Admin Users E2E B', baseDomain: BASE_DOMAIN, port: PORT,
      });
    }
    // The directory names apps by their display names, so those are what it
    // is checked against.
    const nameOf = async (appId: string): Promise<string> => {
      const res = await api('GET', `${PLATFORM_URL}/api/v1/apps/${appId}`);
      const record = (res.body.data ?? res.body) as Record<string, unknown>;
      require_(res.status === 200 && typeof record.displayName === 'string', `app ${appId} is not registered`, res);
      return (record.displayName as string).toLowerCase();
    };
    const nameA = await nameOf(APP_A);
    const nameB = await nameOf(APP_B);

    // ── 1. Two users, in two different apps ───────────────────────────────
    console.log('\n1. Creating users in two different apps...');
    const createdA = await api('POST', `${AUTH_GATEWAY_URL}/api/v1/${APP_A}/users`, {
      email: emailA, password: PASSWORD, firstName: 'Ada', lastName: 'Lovelace', emailVerified: true,
    });
    require_(createdA.status === 201 || createdA.status === 200, 'could not create the first user', createdA);
    userA = String((createdA.body.data as Record<string, unknown>).userId ?? '');

    const createdB = await api('POST', `${AUTH_GATEWAY_URL}/api/v1/${APP_B}/users`, {
      email: emailB, password: PASSWORD, firstName: 'Alan', lastName: 'Turing', emailVerified: true,
    });
    require_(createdB.status === 201 || createdB.status === 200, 'could not create the second user', createdB);
    userB = String((createdB.body.data as Record<string, unknown>).userId ?? '');

    const createdAdmin = await api('POST', `${AUTH_GATEWAY_URL}/api/v1/${APP_A}/users`, {
      email: emailAdmin, password: PASSWORD, firstName: 'Ops', lastName: 'Operator', emailVerified: true,
    });
    require_(createdAdmin.status === 201 || createdAdmin.status === 200, 'could not create the operator', createdAdmin);
    userAdmin = String((createdAdmin.body.data as Record<string, unknown>).userId ?? '');

    check(
      /^[0-9a-f-]{36}$/i.test(userA) && /^[0-9a-f-]{36}$/i.test(userB),
      `one user in ${APP_A}, one in ${APP_B}`,
      { userA, userB },
    );

    // The second user gets a genuine federated-identity link — the thing
    // Keycloak actually stores when somebody signs up through a provider.
    await kcadm([
      'create', `users/${userB}/federated-identity/${IDP_ALIAS}`, '-r', REALM,
      '-s', `identityProvider=${IDP_ALIAS}`,
      '-s', 'userId=e2e-remote-subject',
      '-s', `userName=${emailB}`,
    ]);

    // And the operator gets the realm role the privileged screens require.
    await kcadm(['add-roles', '-r', REALM, '--uusername', emailAdmin, '--rolename', 'super-admin']);
    check(true, 'the operator holds the super-admin realm role');

    // A licence PayGate holds and nothing rendered until now. Issuance itself
    // is a subscription event (and a card), which this suite deliberately does
    // not drive; what is under test here is that the portal SHOWS the licence
    // PayGate has.
    const expires = new Date(Date.now() + 90 * 86_400_000).toISOString();
    const grace = new Date(Date.now() + 180 * 86_400_000).toISOString();
    await paygateSql(
      `INSERT INTO licenses (app_id, user_id, holder, plan, license_key, entitlements, issued_at, expires_at, grace_until)
       VALUES ('${APP_A}', '${userA}', 'Ada Lovelace', 'pro', 'e2e.not.a.real.licence', '{}'::jsonb, now(), '${expires}', '${grace}')`,
    );
    licenceSeeded = true;
    check(true, `a licence row exists for the first user in ${APP_A}`);

    // A paid plan with no provider subscription behind it — what a plan the
    // operator granted looks like, and enough for the cancel/withdraw
    // controls to have something to act on without a card. The provider
    // half of those calls is the plan-change suite's business.
    const periodEnd = new Date(Date.now() + 30 * 86_400_000).toISOString();
    await paygateSql(
      `INSERT INTO subscriptions (app_id, user_id, tier, status, billing_cycle, current_period_start, current_period_end)
       VALUES ('${APP_A}', '${userA}', 'pro', 'active', 'monthly', now(), '${periodEnd}')`,
    );
    subscriptionSeeded = true;
    check(true, `a pro subscription row exists for the first user in ${APP_A}`);

    // ── 2. The registration method comes from the real source ─────────────
    //
    // Asked of the API before the browser, because it is the one claim a
    // rendering test cannot distinguish from a lucky default: both users would
    // read "Password" if the directory were guessing.
    console.log('\n2. Reading the registration method back...');
    let listed: Record<string, unknown>[] = [];
    for (let attempt = 0; attempt < 14; attempt++) {
      const res = await api('GET', `${AUTH_GATEWAY_URL}/internal/users?search=${stamp}&perPage=25`);
      require_(res.status === 200, 'the directory endpoint refused', res);
      listed = (res.body.data ?? []) as Record<string, unknown>[];
      const b = listed.find((u) => u.email === emailB);
      if (b && (b.registration as { method?: string })?.method === 'identity-provider') break;
      // The realm's identity-provider list is cached for a minute, so a
      // listing taken moments after the provider was created can still be
      // running the "no providers, therefore every account is a password"
      // shortcut. Wait it out rather than assert against a stale minute.
      await sleep(5_000);
    }

    const rowA = listed.find((u) => u.email === emailA) as Record<string, unknown> | undefined;
    const rowB = listed.find((u) => u.email === emailB) as Record<string, unknown> | undefined;
    require_(!!rowA && !!rowB, 'the directory did not list both users', { listed: listed.map((u) => u.email) });

    check(
      (rowA!.registration as { method?: string })?.method === 'password',
      'the password user is reported as a local password',
      rowA!.registration,
    );
    check(
      (rowB!.registration as { method?: string })?.method === 'identity-provider' &&
        ((rowB!.registration as { providers?: string[] })?.providers ?? []).includes(IDP_ALIAS),
      `the federated user is reported as ${IDP_ALIAS}, from the account's own identity links`,
      rowB!.registration,
    );
    check(
      Array.isArray(rowA!.apps) && (rowA!.apps as string[]).includes(APP_A) && !(rowA!.apps as string[]).includes(APP_B),
      `the first user's apps are exactly ${APP_A}`,
      rowA!.apps,
    );
    check(
      Array.isArray(rowB!.apps) && (rowB!.apps as string[]).includes(APP_B) && !(rowB!.apps as string[]).includes(APP_A),
      `the second user's apps are exactly ${APP_B}`,
      rowB!.apps,
    );

    // ── 2b. And the APP-SCOPED listing still refuses to span apps ─────────
    //
    // The cross-app view exists because the app-scoped one must NOT span apps,
    // so the guarantee it is built beside is worth asserting in the same run:
    // an app's own listing, WITH a search term, must not return a user who
    // belongs to a different app. (Keycloak drops its attribute filter the
    // moment `search` is present, which is exactly how that guarantee was
    // being lost — see `applyUserSearch` in the Keycloak adapter.)
    const scoped = await api('GET', `${AUTH_GATEWAY_URL}/api/v1/${APP_A}/users?search=${stamp}&perPage=25`);
    require_(scoped.status === 200, `the ${APP_A} user listing refused`, scoped);
    const scopedEmails = ((scoped.body.data ?? []) as { email?: string }[]).map((u) => u.email);
    check(
      scopedEmails.includes(emailA) && !scopedEmails.includes(emailB),
      `a search on ${APP_A}'s own user list still cannot reach ${APP_B}'s users`,
      scopedEmails,
    );

    browser = await chromium.launch({ headless: HEADLESS });

    // ── 3. A NON-super-admin is refused, exactly as elsewhere ─────────────
    //
    // Compared against `/apps` rather than hard-coded, so this check follows
    // the other privileged screens if their refusal ever changes rather than
    // quietly asserting a status nothing else gives any more. It also signs
    // the user in, which is what puts consent records on the account for the
    // detail page to show.
    console.log('\n3. Signing in as an ordinary user...');
    ctxUser = await browser.newContext({ locale: 'en-US' });
    const userPage = await ctxUser.newPage();
    await signIn(userPage, emailA);

    const appsRefusal = await userPage.goto(`${PORTAL_URL}/apps`, { waitUntil: 'domcontentloaded' });
    const usersRefusal = await userPage.goto(`${PORTAL_URL}/users`, { waitUntil: 'domcontentloaded' });
    const appsStatus = appsRefusal?.status() ?? 0;
    const usersStatus = usersRefusal?.status() ?? 0;
    const leaked = await userPage.locator('[data-testid="user-directory"]').count();

    check(
      usersStatus === appsStatus && usersStatus !== 200,
      `a non-super-admin is refused /users exactly as they are refused /apps (${usersStatus})`,
      { usersStatus, appsStatus },
    );
    check(leaked === 0, 'the refusal renders no part of the directory', { tables: leaked });
    await ctxUser.close();
    ctxUser = undefined;

    // ── 4. The operator's listing ─────────────────────────────────────────
    console.log('\n4. Signing in as the super-admin...');
    ctxAdmin = await browser.newContext({ locale: 'en-US' });
    const page = await ctxAdmin.newPage();
    await signIn(page, emailAdmin);

    const navUsers = await page.locator('nav a[href="/users"]').count();
    check(navUsers > 0, 'the operator navigation offers the user directory');

    console.log('\n5. Reading the directory...');
    const rows = await readDirectory(page, `${PORTAL_URL}/users?q=${stamp}`);
    const viewA = rows.find((r) => r.email === emailA);
    const viewB = rows.find((r) => r.email === emailB);

    // The app chips are styled uppercase, so every comparison here is on
    // lowercased text: what is under test is which app is named, not its case.
    const appsOf = (r: DirectoryRow | undefined) => (r?.apps ?? '').toLowerCase();

    check(!!viewA && !!viewB, 'the listing shows both users, from two different apps', rows);
    check(
      !!viewA && appsOf(viewA).includes(nameA) && !appsOf(viewA).includes(nameB),
      `the ${APP_A} user is listed against ${APP_A} and not ${APP_B}`,
      viewA,
    );
    check(
      !!viewB && appsOf(viewB).includes(nameB) && !appsOf(viewB).includes(nameA),
      `the ${APP_B} user is listed against ${APP_B} and not ${APP_A}`,
      viewB,
    );
    check(
      !!viewA && /password/i.test(viewA.registration),
      'the listing calls the first user a password registration',
      viewA,
    );
    check(
      !!viewB && viewB.registration.toLowerCase().includes(IDP_ALIAS),
      'the listing names the identity provider the second user registered through',
      viewB,
    );

    // ── 6. Narrowing to one app uses the same marker ──────────────────────
    console.log('\n6. Narrowing to one app...');
    const narrowed = await readDirectory(page, `${PORTAL_URL}/users?q=${stamp}&app=${APP_B}`);
    check(
      narrowed.some((r) => r.email === emailB) && !narrowed.some((r) => r.email === emailA),
      `filtering to ${APP_B} keeps its member and drops the other app's`,
      narrowed,
    );

    // ── 7. The detail page, assembled from three services ─────────────────
    console.log('\n7. Opening the detail page...');
    await page.goto(`${PORTAL_URL}/users/${userA}`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForSelector('[data-testid="user-email"]', { state: 'visible', timeout: 30_000 });

    // No named helpers inside `evaluate`: tsx compiles a named arrow into a
    // `__name(...)` call that does not exist in the page, and the evaluation
    // fails with a ReferenceError that says nothing about why.
    const detail = await page.evaluate(() => ({
      email: (document.querySelector('[data-testid="user-email"]') as HTMLElement | null)?.innerText ?? '',
      registration: (document.querySelector('[data-testid="user-registration"]') as HTMLElement | null)?.innerText ?? '',
      status: (document.querySelector('[data-testid="user-status"]') as HTMLElement | null)?.innerText ?? '',
      consents: (document.querySelector('[data-testid="user-consents"]') as HTMLElement | null)?.innerText ?? '',
      appRows: Array.from(
        document.querySelector('[data-testid="user-apps"]')?.querySelectorAll('tbody tr') ?? [],
      ).map((tr) => Array.from(tr.querySelectorAll('td')).map((td) => (td as HTMLElement).innerText.trim())),
    }));

    check(detail.email === emailA, 'the detail page is the right person', detail.email);

    const appRow = detail.appRows.find((r) => r[0].toLowerCase() === 'test saas app');
    check(!!appRow, `the detail page lists ${APP_A} among this user's apps`, detail.appRows);
    check(
      !!appRow && appRow[1].length > 0 && appRow[2].length > 0,
      'the subscription tier and status come through from PayGate',
      appRow,
    );
    check(
      !!appRow && /pro/i.test(appRow[4]),
      'the licence PayGate holds is shown, with its plan',
      appRow,
    );
    check(
      /platform/i.test(detail.consents) && /accepted/i.test(detail.consents),
      'the consent records come through from platform-api',
      detail.consents.slice(0, 200),
    );
    check(/password/i.test(detail.registration), 'the detail page names the registration method', detail.registration);

    // ── 7b. A mail Keycloak itself sends carries the operator's identity ──
    //
    // The password reset is Keycloak's own mail, from the stack's email
    // theme. Its HTML part has carried the legal footer for a while; the
    // PLAIN-TEXT alternative -- what a strict mailbox or a screen reader
    // shows -- used to name nobody. Asserted on the mail as MailHog
    // received it, part by part, and only where the laptop stack can be
    // asked: a stack with no BRAND_LEGAL_NAME has no footer to look for.
    console.log('\n7b. Sending the password-reset mail and reading it back...');
    const legalName = process.env.BRAND_LEGAL_NAME ?? FILE_ENV.BRAND_LEGAL_NAME ?? '';
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30_000 }),
      page.click('[data-testid="user-reset-password"]'),
    ]);
    await page.waitForSelector('.alert', { state: 'visible', timeout: 30_000 });
    const resetFlash = (await page.locator('.alert').first().getAttribute('class')) ?? '';
    check(resetFlash.includes('alert-success'), 'the portal reports the reset mail as sent', await page.locator('.alert').first().innerText());
    if (!legalName) {
      console.log('  note BRAND_LEGAL_NAME is not set; the mail footer cannot be checked on this stack');
    } else {
      const mail = await mailHogMessageTo(emailA);
      check(mail !== null, 'MailHog received the reset mail', mail === null ? 'no message within 30 s' : 'received');
      if (mail) {
        check(mail.html.includes(legalName), 'its HTML part names the operator', mail.html.slice(0, 200));
        check(mail.text.includes(legalName), 'and so does its PLAIN-TEXT part, which used to name nobody', mail.text.slice(-300));
        check(/Legal notice: https?:\/\//.test(mail.text), 'the text part links the legal notice', mail.text.slice(-300));
      }
    }

    // ── 8. A suspension, asserted by its effect ───────────────────────────
    console.log('\n8. Suspending the account...');
    type DirUser = { enabled?: boolean; sessions?: number | null; suspension?: { at?: string; by?: string; reason?: string } | null };
    const before = await api('GET', `${AUTH_GATEWAY_URL}/internal/users/${userA}`);
    const beforeUser = (before.body.data ?? {}) as DirUser;
    require_(beforeUser.enabled === true && !beforeUser.suspension, 'the user was not active to begin with', before);
    console.log(`  note the account holds ${beforeUser.sessions ?? 'an unknown number of'} session(s) before the suspension`);

    const REASON = `e2e: phishing page ${stamp}`;
    await page.fill('[data-testid="suspension-reason"]', REASON);
    // The form posts and the route redirects back to THIS url, so waiting on
    // the url would return before the post had even been sent. Wait on the
    // navigation the click causes, and then on the flash the redirect carries.
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 60_000 }),
      page.click('[data-testid="user-suspend"]'),
    ]);
    await page.waitForSelector('.alert', { state: 'visible', timeout: 30_000 });

    // The flash first: a failed action reports itself as a warning, and
    // without this check a route that never reached the platform at all
    // looks exactly like one that did.
    const suspendFlash = await page.locator('.alert').first().innerText();
    check(/is suspended/i.test(suspendFlash), 'the portal reports the suspension as done', suspendFlash);

    const after = await api('GET', `${AUTH_GATEWAY_URL}/internal/users/${userA}`);
    const afterUser = (after.body.data ?? {}) as DirUser;
    check(afterUser.enabled === false, 'the gateway reports the account disabled', afterUser);
    check(
      afterUser.suspension?.reason === REASON && afterUser.suspension?.by === emailAdmin && !!afterUser.suspension?.at,
      'with the reason, the operator and the time recorded',
      afterUser.suspension,
    );
    check(afterUser.sessions === 0, 'and not one session left', { before: beforeUser.sessions, after: afterUser.sessions });

    // Keycloak itself, not the gateway's reading of it.
    const kcUser = JSON.parse(await kcadm(['get', `users/${userA}`, '-r', REALM])) as {
      enabled?: boolean;
      attributes?: Record<string, string[]>;
    };
    check(
      kcUser.enabled === false && kcUser.attributes?.suspension_reason?.[0] === REASON &&
        kcUser.attributes?.suspended_by?.[0] === emailAdmin && !!kcUser.attributes?.suspended_at?.[0],
      'Keycloak holds enabled=false and the three suspension attributes',
      { enabled: kcUser.enabled, attributes: kcUser.attributes },
    );

    check(
      (await page.locator('[data-testid="suspension-banner"]').count()) === 1,
      'the page carries the suspension banner',
    );
    const shownStatus = await page.locator('[data-testid="user-status"]').innerText();
    check(/suspended/i.test(shownStatus), 'and the status says suspended, not merely disabled', shownStatus);
    const listedRows = await readDirectory(page, `${PORTAL_URL}/users?q=${stamp}`);
    check(
      (await page.locator('[data-testid="user-directory"] [data-testid="badge-suspended"]').count()) === 1,
      'the directory listing marks exactly this account suspended',
      listedRows,
    );

    // The account can no longer sign in anywhere.
    const refusedCtx = await browser.newContext({ locale: 'en-US' });
    try {
      const refusedPage = await refusedCtx.newPage();
      await refusedPage.goto(`${PORTAL_URL}/auth/login`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      await refusedPage.waitForSelector('#kc-form-login', { state: 'visible', timeout: 60_000 });
      await refusedPage.fill('#username', emailA);
      await refusedPage.fill('#password', PASSWORD);
      await Promise.all([
        refusedPage.waitForLoadState('domcontentloaded'),
        refusedPage.click('#kc-login'),
      ]);
      await sleep(1_500);
      const refusedUrl = new URL(refusedPage.url());
      const refusedText = await refusedPage.locator('body').innerText();
      check(
        refusedUrl.pathname.startsWith('/realms/') && /disabled/i.test(refusedText),
        'a sign-in as the suspended account is refused by Keycloak',
        { url: refusedPage.url(), text: refusedText.slice(0, 300) },
      );
    } finally {
      await refusedCtx.close().catch(() => {});
    }

    // The operators themselves: no form on the operator's own page, and the
    // platform refuses a super-admin whoever asks.
    await page.goto(`${PORTAL_URL}/users/${userAdmin}`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    check(
      (await page.locator('[data-testid="user-suspend"]').count()) === 0 &&
        (await page.locator('[data-testid="suspension-protected"]').count()) === 1,
      'the operator\'s own page offers no suspension',
    );
    const protectedRes = await api('POST', `${PLATFORM_URL}/api/v1/users/${userAdmin}/suspend`, {
      actor: 'somebody-else@example.test',
      reason: 'must be refused',
    });
    check(
      protectedRes.status === 403 && protectedRes.body.error === 'PROTECTED_ACCOUNT',
      'the platform refuses to suspend a super-admin',
      protectedRes,
    );

    // ── 8b. Lifting it ────────────────────────────────────────────────────
    console.log('\n8b. Lifting the suspension...');
    await page.goto(`${PORTAL_URL}/users/${userA}`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 60_000 }),
      page.click('[data-testid="user-unsuspend"]'),
    ]);
    await page.waitForSelector('.alert', { state: 'visible', timeout: 30_000 });
    const liftFlash = await page.locator('.alert').first().innerText();
    check(/suspension lifted/i.test(liftFlash), 'the portal reports the suspension lifted', liftFlash);

    const lifted = (await api('GET', `${AUTH_GATEWAY_URL}/internal/users/${userA}`)).body.data as DirUser;
    check(lifted.enabled === true && lifted.suspension === null, 'the gateway reports the account enabled, with no suspension', lifted);
    const kcLifted = JSON.parse(await kcadm(['get', `users/${userA}`, '-r', REALM])) as {
      enabled?: boolean;
      attributes?: Record<string, string[]>;
    };
    check(
      kcLifted.enabled === true && !kcLifted.attributes?.suspended_at && !kcLifted.attributes?.suspended_by &&
        !kcLifted.attributes?.suspension_reason && !!kcLifted.attributes?.[`app_access_${APP_A}`],
      'Keycloak holds enabled=true, no suspension attribute, and the membership untouched',
      kcLifted,
    );

    const againCtx = await browser.newContext({ locale: 'en-US' });
    try {
      await signIn(await againCtx.newPage(), emailA);
      check(true, 'the same person signs in again');
    } catch (err) {
      check(false, 'the same person signs in again', String(err));
    } finally {
      await againCtx.close().catch(() => {});
    }

    // ── 9. The plan controls: cancel, then take it back ───────────────────
    //
    // Each control is a link to a confirmation page and a POST from there,
    // and each is asserted by what PayGate reports afterwards, not by the
    // flash alone: a route that redirected with "done" and called nothing
    // would look identical from the page.
    console.log('\n9. Cancelling the plan from the directory, then withdrawing the cancellation...');
    const subscriptionOf = async () => {
      const res = await api('GET', `${PAYGATE_URL}/api/v1/${APP_A}/users/${userA}/subscription`);
      require_(res.status === 200, 'PayGate refused the subscription read', res);
      return (res.body.data ?? {}) as { status?: string; cancelAtPeriodEnd?: boolean; tier?: string };
    };
    require_((await subscriptionOf()).cancelAtPeriodEnd === false, 'the seeded subscription was already cancelling');

    const rowOf = (rows: string[][]) => rows.find((r) => r[0].toLowerCase() === 'test saas app');
    const runAction = async (action: string): Promise<{ flashClass: string; flashText: string }> => {
      await page.goto(`${PORTAL_URL}/users/${userA}`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      await page.waitForSelector('[data-testid="user-apps"]', { state: 'visible', timeout: 30_000 });
      const link = page.locator(`[data-testid="user-app-row"][data-app="${APP_A}"] [data-testid="sub-action-${action}"]`);
      require_((await link.count()) === 1, `the ${APP_A} row does not offer "${action}"`, await page.locator('[data-testid="user-app-row"]').allInnerTexts());
      await Promise.all([
        page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30_000 }),
        link.click(),
      ]);
      // The confirmation is its own page — nothing has happened yet.
      await page.waitForSelector('[data-testid="sub-action-confirm"]', { state: 'visible', timeout: 30_000 });
      check(
        page.url().includes(`/users/${userA}/subscription/${APP_A}/${action}`),
        `"${action}" leads to a server-rendered confirmation page first`,
        page.url(),
      );
      await Promise.all([
        page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30_000 }),
        page.click('[data-testid="sub-action-confirm"]'),
      ]);
      await page.waitForSelector('.alert', { state: 'visible', timeout: 30_000 });
      const alert = page.locator('.alert').first();
      return { flashClass: (await alert.getAttribute('class')) ?? '', flashText: await alert.innerText() };
    };

    const cancelled = await runAction('cancel');
    check(cancelled.flashClass.includes('alert-success'), 'the portal reports the cancellation as done', cancelled);
    const afterCancel = await subscriptionOf();
    check(
      afterCancel.cancelAtPeriodEnd === true && afterCancel.status === 'active',
      'PayGate reads back cancel-at-period-end on the still-active plan',
      afterCancel,
    );
    const rowsAfterCancel = await page.evaluate(() =>
      Array.from(document.querySelector('[data-testid="user-apps"]')?.querySelectorAll('tbody tr') ?? []).map((tr) =>
        Array.from(tr.querySelectorAll('td')).map((td) => (td as HTMLElement).innerText.trim()),
      ),
    );
    check(/cancelling/i.test(rowOf(rowsAfterCancel)?.[2] ?? ''), 'and the row says "cancelling"', rowOf(rowsAfterCancel));
    check(
      (await page.locator(`[data-testid="user-app-row"][data-app="${APP_A}"] [data-testid="sub-action-cancel"]`).count()) === 0,
      'a plan that is already cancelling is not offered "cancel" again',
    );

    const kept = await runAction('revert-cancel');
    check(kept.flashClass.includes('alert-success'), 'the portal reports the withdrawal as done', kept);
    const afterRevert = await subscriptionOf();
    check(
      afterRevert.cancelAtPeriodEnd === false && afterRevert.status === 'active',
      'PayGate reads back the plan as no longer cancelling',
      afterRevert,
    );
  } finally {
    await ctxUser?.close().catch(() => {});
    await ctxAdmin?.close().catch(() => {});
    await browser?.close().catch(() => {});

    if (!process.env.KEEP_ADMIN_USERS_ARTIFACTS) {
      console.log('\nCleaning up...');
      if (licenceSeeded && userA) {
        await paygateSql(`DELETE FROM licenses WHERE user_id = '${userA}'`).catch(() => {});
      }
      if (subscriptionSeeded && userA) {
        await paygateSql(`DELETE FROM subscriptions WHERE user_id = '${userA}'`).catch(() => {});
      }
      for (const [appId, id] of [[APP_A, userA], [APP_B, userB], [APP_A, userAdmin]] as const) {
        if (id) await api('DELETE', `${AUTH_GATEWAY_URL}/api/v1/${appId}/users/${id}`).catch(() => {});
      }
      if (idpCreated) {
        // Realm-wide: leaving it behind would put a dead sign-in button on
        // every app's login page on this stack.
        await kcadm(['delete', `identity-provider/instances/${IDP_ALIAS}`, '-r', REALM]).catch(() => {});
      }
      console.log('Removed the users, the licence row and the identity provider.');
      if (OWN_APP_B) {
        console.log(`Removed the app ${APP_B} (${await removeFixtureApp({ platformUrl: PLATFORM_URL, adminKey: ADMIN_KEY, appId: APP_B })}).`);
      }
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
