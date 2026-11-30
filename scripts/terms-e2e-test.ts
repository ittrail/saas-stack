/**
 * End-to-end proof that the operator's PLATFORM terms acceptance actually works.
 *
 *   npm run test:terms
 *
 * THIS SUITE HAS BEEN REPOINTED, and the reason is the whole of the change it
 * follows. It used to assert that Keycloak's built-in `TERMS_AND_CONDITIONS`
 * required action was enabled and default on the realm. That mechanism has
 * been RETIRED, because it could serve exactly one document, for one realm,
 * with no version, recorded as a user attribute nobody can query, and applied
 * only to users created after it was switched on — a gap the README used to
 * have to write up as unclosable without a manual backfill.
 *
 * The platform terms are now collected by the STACK'S OWN consent gate: a page
 * the auth-gateway serves inside the sign-in path, recording a versioned row
 * in `platform_db`. `docs/authentication.md` is the design; `npm run
 * test:consent` covers the app half and everything about two documents at
 * once. THIS suite still owns the same question it always did — does a user
 * actually get asked for the PLATFORM's terms, and is the acceptance actually
 * recorded — and it still answers it by asking Keycloak and then asking a
 * browser, rather than by reading a log line.
 *
 * What it proves, in order:
 *
 *   1. Keycloak's own admin API says `TERMS_AND_CONDITIONS` is DISABLED and
 *      not a default action. Two mechanisms for one concept is how they drift;
 *      a realm carrying both would ask for the platform terms twice on one
 *      sign-in, once with a version and once without. This is the assertion
 *      that stops the retired one coming back.
 *   2. The operator's document is recorded in `platform_db`, at the version
 *      the environment names, marked as the operator's — so a consent can name
 *      a version that something actually describes.
 *   3. A user created the way every app creates users — the auth-gateway's
 *      admin route — starts with no consent at all.
 *   4. That user, signing in through a real browser, is stopped before
 *      reaching anything. The page is the PLATFORM's, it links to the
 *      operator's configured terms URL, it names the version, and it offers a
 *      decline as well as an accept — a consent you cannot refuse is not a
 *      consent. It asks for ONE document, because the admin portal is a
 *      platform surface and has no product terms of its own.
 *   5. Accepting finishes the sign-in and lands the user where they were
 *      going, and the acceptance is a row in `consent_records` naming the
 *      scope, the version, the decision and which app's sign-in collected it.
 *      That row is the durable evidence; the page is only how it gets there.
 *   6. The second sign-in does not ask again.
 *
 * WHAT IT NO LONGER HAS TO DISCLAIM. The old version of this file ended with a
 * paragraph explaining that users who existed before the required action was
 * switched on were NOT covered, for ever, and that closing it needed a
 * backfill nothing in this repo ran. The gate evaluates consent on every
 * sign-in rather than stamping it onto a user at creation, so that gap does
 * not exist and there is nothing here to leave out.
 *
 * Needs: the dev stack up (`docker_compose_pkg_dev`) with PLATFORM_TERMS_URL
 * and PLATFORM_TERMS_VERSION configured, and `npx playwright install chromium`
 * once.
 */

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import type { Browser, BrowserContext } from 'playwright';

import { acceptTermsIfShown } from './lib/platform-terms.js';
import { queryPlatformDb } from './lib/platform-db.js';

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
const KC_CLIENT_ID = setting('KEYCLOAK_SVC_CLIENT_ID', 'saas-stack-svc');
const KC_CLIENT_SECRET = setting('KEYCLOAK_SVC_CLIENT_SECRET');
const AUTH_GW_CONTAINER =
  process.env.AUTH_GW_CONTAINER ?? 'docker_compose_pkg_dev-auth-gateway-1';
const PG_CONTAINER = process.env.PG_CONTAINER ?? 'docker_compose_pkg_dev-postgres-1';
const PG_USER = setting('POSTGRES_USER');
const PG_PASSWORD = setting('POSTGRES_PASSWORD');

const HEADLESS = process.env.HEADED !== '1';
const APP_ID = process.env.TERMS_APP_ID ?? 'test-app';
const PASSWORD = 'e2e-Platform-Terms-7!';

/**
 * The document the gate must show.
 *
 * Both halves are operator configuration on the auth-gateway, and an
 * unconfigured stack has no platform document at all — the stack ships the
 * mechanism, not the wording, and it never invents a document nobody wrote. A
 * suite cannot prove a step that is deliberately not there, so it says so and
 * stops rather than passing vacuously.
 */
const EXPECTED_TERMS_URL = process.env.PLATFORM_TERMS_URL || FILE_ENV.PLATFORM_TERMS_URL || '';
const EXPECTED_TERMS_VERSION =
  process.env.PLATFORM_TERMS_VERSION || FILE_ENV.PLATFORM_TERMS_VERSION || '';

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

// ── Keycloak, asked directly ───────────────────────────────────────────────

/**
 * Run one admin-API GET against Keycloak and hand back the JSON.
 *
 * Keycloak's admin API is deliberately not published through Traefik, so the
 * question is asked from inside the compose network through the auth-gateway
 * container using the stack's own service account — the same route the
 * compliance suite uses for the same reason. Returns null when that is not
 * possible; a caller that cannot ask must not pretend it did.
 */
async function keycloakGet(path: string): Promise<unknown | null> {
  const script = `
    const base = process.env.KEYCLOAK_BASE_URL || 'http://keycloak:8080';
    (async () => {
      const tokenRes = await fetch(base + '/realms/master/protocol/openid-connect/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: ${JSON.stringify(KC_CLIENT_ID)},
          client_secret: ${JSON.stringify(KC_CLIENT_SECRET)},
        }),
      });
      if (!tokenRes.ok) { console.log('null'); return; }
      const token = (await tokenRes.json()).access_token;
      const res = await fetch(base + ${JSON.stringify(path)}, {
        headers: { Authorization: 'Bearer ' + token },
      });
      if (!res.ok) { console.log('null'); return; }
      console.log(JSON.stringify(await res.json()));
    })().catch(() => console.log('null'));
  `;
  try {
    const { stdout } = await execFileAsync('docker', ['exec', AUTH_GW_CONTAINER, 'node', '-e', script], {
      maxBuffer: 8 * 1024 * 1024,
    });
    const answer = stdout.trim();
    return answer === 'null' || answer === '' ? null : (JSON.parse(answer) as unknown);
  } catch {
    return null;
  }
}

/** Ask platform_db itself: the API's answer and the database's are not the same evidence. */
async function sql(query: string): Promise<string[][]> {
  return queryPlatformDb({ container: PG_CONTAINER, user: PG_USER, password: PG_PASSWORD }, query);
}

// ── The suite ──────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const stamp = Date.now();
  const email = `terms-e2e-${stamp}@example.test`;

  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let userId = '';

  console.log('The platform terms, end to end');
  console.log(`  portal ${PORTAL_URL}`);
  console.log(`  realm  ${REALM}`);
  console.log(`  terms  ${EXPECTED_TERMS_URL || '(not configured)'} @ ${EXPECTED_TERMS_VERSION || '(none)'}`);
  console.log(`  user   ${email}\n`);

  require_(
    EXPECTED_TERMS_URL !== '' && EXPECTED_TERMS_VERSION !== '',
    'PLATFORM_TERMS_URL and PLATFORM_TERMS_VERSION are not set on this stack, so there IS no ' +
      'platform document and there is no step to prove. Set both on the auth-gateway ' +
      '(docker_compose_pkg_dev/.env) and restart it. A production instance MUST set them ' +
      'before it takes a real user.',
  );

  try {
    // ── 1. The mechanism that is NOT in use ───────────────────────────────
    console.log("1. Asking Keycloak whether its own terms step is really off...");
    const action = (await keycloakGet(
      `/admin/realms/${REALM}/authentication/required-actions/TERMS_AND_CONDITIONS`,
    )) as { alias?: string; enabled?: boolean; defaultAction?: boolean } | null;

    require_(
      action !== null,
      "Keycloak's admin API could not be reached from the auth-gateway container — " +
        'the state of the required action is unknown, which is not a pass',
    );
    check(
      action!.enabled === false,
      'Keycloak says TERMS_AND_CONDITIONS is DISABLED — the stack gate owns the platform terms alone',
      action,
    );
    check(
      action!.defaultAction === false,
      'and not a default action, so no newly created user picks up a second, versionless terms step',
      action,
    );

    // ── 2. The operator's document ────────────────────────────────────────
    console.log('\n2. Asking platform_db which document a consent would name...');
    const docs = await sql("select version, url, source from consent_documents where scope = 'platform'");
    check(
      docs.some((d) => d[0] === EXPECTED_TERMS_VERSION && d[1] === EXPECTED_TERMS_URL && d[2] === 'operator'),
      `the platform document is recorded as ${EXPECTED_TERMS_VERSION} → ${EXPECTED_TERMS_URL}, from the operator`,
      docs,
    );

    // ── 3. A user created the way every app creates one ───────────────────
    console.log('\n3. Creating a user through the auth-gateway admin route...');
    const created = await api('POST', `${AUTH_GATEWAY_URL}/api/v1/${APP_ID}/users`, {
      email,
      password: PASSWORD,
      firstName: 'Ada',
      lastName: 'Lovelace',
      emailVerified: true,
    });
    require_(created.status === 201 || created.status === 200, 'user creation failed', created);
    userId = String(((created.body.data ?? {}) as Record<string, unknown>).userId ?? '');
    require_(/^[0-9a-f-]{36}$/i.test(userId), 'auth-gateway did not return a uuid', created.body);

    const before = await sql(`select count(*) from consent_records where user_id = '${userId}'`);
    check(before[0][0] === '0', 'the new user has accepted nothing yet', before);

    // ── 4. The gate, in a real browser ────────────────────────────────────
    console.log('\n4. Signing in and meeting the terms...');
    browser = await chromium.launch({ headless: HEADLESS });
    context = await browser.newContext({
      locale: 'en-US',
      extraHTTPHeaders: { 'Accept-Language': 'en-US,en;q=0.9' },
    });
    const page = await context.newPage();

    await page.goto(`${PORTAL_URL}/auth/login`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForSelector('#kc-form-login', { state: 'visible', timeout: 60_000 });
    await page.fill('#username', email);
    await page.fill('#password', PASSWORD);
    await page.click('#kc-login');

    await page.waitForSelector('#consent-accept', { state: 'visible', timeout: 30_000 });
    check(
      page.url().includes('/_consent?flow='),
      "the sign-in stops on the stack's own consent gate, hosted by the auth-gateway",
      page.url(),
    );

    const gate = await page.evaluate(() => ({
      titles: Array.from(document.querySelectorAll('.doc-title')).map((e) => (e as HTMLElement).innerText),
      meta: Array.from(document.querySelectorAll('.doc-meta')).map((e) => (e as HTMLElement).innerText),
      values: Array.from(document.querySelectorAll('[data-doc]')).map((e) => (e as HTMLInputElement).value),
      links: Array.from(document.querySelectorAll('.doc-meta a')).map((a) => a.getAttribute('href') ?? ''),
      accept: document.querySelector('#consent-accept') !== null,
      decline: document.querySelector('#consent-decline') !== null,
    }));

    check(
      // scope:key:version — the platform document is always keyed `terms`, and
      // the key is in the value because an app can now ask for several
      // documents at once and two checkboxes must never collide.
      gate.values.length === 1 && gate.values[0] === `platform:terms:${EXPECTED_TERMS_VERSION}`,
      'it asks for exactly ONE document — the admin portal is a platform surface with no product terms',
      gate.values,
    );
    check(
      /platform/i.test(gate.titles.join(' ')),
      "the page says these are the PLATFORM's terms, not an individual app's",
      gate.titles,
    );
    check(
      gate.links.includes(EXPECTED_TERMS_URL),
      `the document links to the configured platform terms URL (${EXPECTED_TERMS_URL})`,
      gate.links,
    );
    check(
      gate.meta.join(' ').includes(EXPECTED_TERMS_VERSION),
      `and names the version on the page (${EXPECTED_TERMS_VERSION}), which is what the record will say`,
      gate.meta,
    );
    check(gate.accept && gate.decline, 'it offers both accept and decline', gate);

    // ── 5. Accepting gets you where you were going ────────────────────────
    console.log('\n5. Accepting...');
    const accepted = await acceptTermsIfShown(page, { required: true });
    check(accepted, 'the accept button submits the gate');

    await page.waitForURL((u) => u.href.startsWith(PORTAL_URL) && !u.pathname.startsWith('/realms'), {
      timeout: 60_000,
    });
    check(true, 'the sign-in finished and landed on the portal the user was headed for');

    const recorded = await sql(
      `select scope, document_version, decision, app_id, locale from consent_records ` +
        `where user_id = '${userId}'`,
    );
    check(recorded.length === 1, 'exactly one consent record was written', recorded);
    check(
      recorded[0]?.[0] === 'platform' && recorded[0]?.[1] === EXPECTED_TERMS_VERSION,
      `the record names the platform scope and the version that was shown (${EXPECTED_TERMS_VERSION})`,
      recorded[0],
    );
    check(
      recorded[0]?.[2] === 'accepted' && recorded[0]?.[3] === 'admin-portal' && recorded[0]?.[4] === 'en',
      "and carries the decision, which app's sign-in collected it, and the language it was read in",
      recorded[0],
    );

    // ── 6. Once, not every time ───────────────────────────────────────────
    console.log('\n6. Signing in again...');
    await page.goto(`${PORTAL_URL}/auth/logout`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.goto(`${PORTAL_URL}/auth/login`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForSelector('#kc-form-login', { state: 'visible', timeout: 60_000 });
    await page.fill('#username', email);
    await page.fill('#password', PASSWORD);
    await page.click('#kc-login');
    const askedAgain = await acceptTermsIfShown(page, { timeoutMs: 5_000 });
    check(!askedAgain, 'the second sign-in does not ask again — acceptance is recorded, not repeated');
    await page.waitForURL((u) => u.href.startsWith(PORTAL_URL) && !u.pathname.startsWith('/realms'), {
      timeout: 60_000,
    });
    const still = await sql(`select count(*) from consent_records where user_id = '${userId}'`);
    check(still[0][0] === '1', 'and writes no second record for the same version', still);
  } finally {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    if (userId && !process.env.KEEP_TERMS_ARTIFACTS) {
      const deleted = await api('DELETE', `${AUTH_GATEWAY_URL}/api/v1/${APP_ID}/users/${userId}`);
      await sql(`delete from consent_records where user_id = '${userId}'`).catch(() => []);
      console.log(`\nRemoved the test user (${deleted.status}).`);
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
