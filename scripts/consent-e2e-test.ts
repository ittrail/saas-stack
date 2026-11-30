/**
 * End-to-end proof that the stack collects BOTH sets of terms, once each, and
 * can still say a year later what anybody agreed to.
 *
 *   npm run test:consent
 *
 * A user registering through any app on this stack has to accept two
 * documents: the operator's PLATFORM terms, once ever, at their first
 * registration anywhere; and THAT APP'S OWN terms, once per app. Signing into
 * a second app must ask only for the second app's. Neither Other App nor
 * Example builds any of it — the stack hosts the page, in the sign-in path,
 * themed for the app.
 *
 * What it proves, in order:
 *
 *   1. THE OLD MECHANISM IS GONE. Keycloak's own admin API says its
 *      `TERMS_AND_CONDITIONS` required action is disabled and not default.
 *      Two mechanisms for one concept is how they drift, and this is the
 *      assertion that stops the retired one coming back — a realm carrying
 *      both would ask for the platform terms twice on one sign-in.
 *   1b. …AND ONLY WHERE THIS GATE REPLACES IT. Never retire what you do not
 *      replace. The gate is built only in SHARED-REALM mode, so on a
 *      per-tenant realm Keycloak's step is the only thing there is — and for
 *      one release it was switched off there anyway, leaving those
 *      deployments collecting no terms acceptance at all. A second
 *      auth-gateway is started from the same image with SHARED_REALM_NAME
 *      unset, a throwaway realm is created through it, and Keycloak's admin
 *      API is asked: the step must read back ENABLED and default there, and
 *      still disabled on the shared realm. Both the container and the realm
 *      are removed afterwards.
 *   2. THE GATE IS THE DEFAULT PATH. The discovery document the gateway serves
 *      names the GATEWAY as the authorization endpoint, so an app that
 *      integrates the documented way is gated without knowing the feature
 *      exists. It also asserts the honest limit: Keycloak's own discovery
 *      still names Keycloak, and an app pointed there is not gated.
 *   3. AN APP DECLARING THREE DOCUMENTS IS ASKED FOR THREE, PLUS THE
 *      PLATFORM'S. In a real browser: four checkboxes, in the declared order,
 *      each named, versioned and linked, the optional one marked as optional,
 *      with a decline beside the accept — a consent you cannot refuse is not a
 *      consent.
 *   4. THE SERVER COUNTS THE REQUIRED BOXES. Posting an accept with a required
 *      document unticked records nothing and returns to the gate. The page's
 *      JavaScript is a nicety; a client that posts whatever it likes is gated
 *      as hard.
 *   5. AN OPTIONAL DOCUMENT DOES NOT BLOCK, AND ITS REFUSAL IS RECORDED.
 *      Accepting three and leaving the optional one unticked finishes the
 *      sign-in and writes FOUR rows — three acceptances and one decline,
 *      because "asked and said no" is a different fact from "never asked" —
 *      each against the right key and the right version.
 *   6. AN ANSWERED OPTIONAL DOCUMENT IS NOT ASKED AGAIN. Refusing it is an
 *      answer; a gate that re-asked on every sign-in would be nagging.
 *   7. A SECOND APP ASKS ONLY FOR ITS OWN, and it declares its one document
 *      with the singular `terms` SHORTHAND — which must go on working
 *      unchanged, because Example is landing exactly that declaration.
 *   8. RAISING ONE DOCUMENT'S VERSION RE-ASKS THAT ONE AND NOTHING ELSE, and
 *      does not invalidate what came before: the v1 record is still there,
 *      untouched, beside the new v2 one.
 *   9. DROPPING A DOCUMENT STOPS IT BEING ASKED AND DELETES NO HISTORY. The
 *      rows for a document an app no longer declares are exactly where they
 *      were.
 *  10. DECLINING DOES NOT SIGN YOU IN. The decline is recorded as a decision,
 *      the app gets the standard `access_denied`, and the single-sign-on
 *      session is ended — so the next sign-in meets a login form rather than
 *      walking straight through.
 *  11. A VERSION MEANS SOMETHING, PER DOCUMENT. Re-declaring one key's version
 *      with different text is refused and names that key; re-declaring it
 *      identically is convergent and fine. Declaring `terms` and `consents` in
 *      one payload is refused rather than guessed at.
 *  12. GDPR CARRIES ALL OF IT. Every consent appears in the export with its
 *      key and the document it was given against, and an erasure deletes every
 *      one of them while leaving behind a count that names no user, no app and
 *      no time of day.
 *
 * Everything runs against throwaway app ids and cleans up after itself.
 *
 * Needs: the dev stack up (`docker_compose_pkg_dev`), `PLATFORM_TERMS_URL` and
 * `PLATFORM_TERMS_VERSION` configured on it, and `npx playwright install
 * chromium` once.
 */

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import type { Browser, BrowserContext, Page } from 'playwright';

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
const KEYCLOAK_URL = process.env.KEYCLOAK_PUBLIC_URL ?? `http://auth.${BASE_DOMAIN}:${PORT}`;
const AUTH_GATEWAY_URL = process.env.AUTH_GATEWAY_URL ?? HOST('auth-gw.saas-stack');
const PLATFORM_API_URL = process.env.PLATFORM_API_URL ?? HOST('platform.saas-stack');
const REALM = process.env.KEYCLOAK_REALM ?? 'saas-stack';

const ADMIN_KEY = setting('PLATFORM_ADMIN_KEY');
const KC_CLIENT_ID = setting('KEYCLOAK_SVC_CLIENT_ID', 'saas-stack-svc');
const KC_CLIENT_SECRET = setting('KEYCLOAK_SVC_CLIENT_SECRET');
const AUTH_GW_CONTAINER =
  process.env.AUTH_GW_CONTAINER ?? 'docker_compose_pkg_dev-auth-gateway-1';
const PG_CONTAINER = process.env.PG_CONTAINER ?? 'docker_compose_pkg_dev-postgres-1';
const PG_USER = setting('POSTGRES_USER');
const PG_PASSWORD = setting('POSTGRES_PASSWORD');

const PLATFORM_TERMS_URL = setting('PLATFORM_TERMS_URL');
const PLATFORM_TERMS_VERSION = setting('PLATFORM_TERMS_VERSION');

const HEADLESS = process.env.HEADED !== '1';
const PASSWORD = 'e2e-Consent-Gate-7!';

const stamp = Date.now();
const APP_A = `consent-a-${stamp}`;
const APP_B = `consent-b-${stamp}`;
/**
 * Where a finished sign-in lands.
 *
 * The suite needs a redirect URI that is registered, absolute, and actually
 * answers, so that "the flow completed and handed the app a code" is something
 * a browser can be looked at to confirm. The portal's health endpoint is all
 * three and holds no state, so landing on it proves the hand-off and changes
 * nothing.
 */
const LANDING = `${PORTAL_URL}/health`;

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

// ── Keycloak and Postgres, asked directly ──────────────────────────────────

/**
 * One admin-API GET against Keycloak, from inside the compose network.
 *
 * Keycloak's admin API is deliberately not published through Traefik, so the
 * question is asked through the auth-gateway container with the stack's own
 * service account — the same route the terms and compliance suites use, for
 * the same reason. Null when it cannot be asked: a caller that cannot ask must
 * not pretend it did.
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

// ── A PER-TENANT-REALM deployment, brought up for the length of one check ──
//
// The stack has two realm modes and the consent gate only runs in one of them.
// SHARED-REALM mode (`SHARED_REALM_NAME` set, what every supplied compose file
// configures) is everything above and below this block. PER-TENANT mode
// (`SHARED_REALM_NAME` unset, one realm per app) has no gate at all: the gate
// is constructed only in shared-realm mode, because its session-check client
// lives in the shared realm, and `/auth` plain-302s to Keycloak instead.
//
// For one release the Keycloak adapter retired `TERMS_AND_CONDITIONS` on
// per-tenant realms ANYWAY — the old step switched off and the new one never
// reaching it — so those deployments collected no terms acceptance at all and
// nothing said so. That is what this section exists to stop coming back.
//
// It cannot be proved against the dev stack itself, which is shared-realm. So
// a SECOND auth-gateway is started from the same image with SHARED_REALM_NAME
// removed and everything else identical, a throwaway realm is created through
// it, and Keycloak's own admin API is asked what state the step is in. The
// container and the realm are both removed afterwards.
const PT_REALM = `pt-consent-${stamp}`;
const PT_CONTAINER = `saas-stack-pertenant-gw-${stamp}`;
const COMPOSE_PROJECT = process.env.COMPOSE_PROJECT ?? 'docker_compose_pkg_dev';

async function docker(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('docker', args, { maxBuffer: 32 * 1024 * 1024 });
  return stdout;
}

/** Run one snippet of JS inside the per-tenant gateway container. */
async function inPerTenantGateway(script: string): Promise<string> {
  return (await docker(['exec', PT_CONTAINER, 'node', '-e', script])).trim();
}

/**
 * Start it. Returns null when docker is not reachable from here, so the suite
 * can say the check was SKIPPED rather than quietly passing.
 *
 * The env is lifted verbatim from the running shared gateway and one variable
 * is dropped, which is the point: the only difference between the two
 * containers is the realm mode. AUTH_GATEWAY_PUBLIC_URL and
 * CONSENT_GATE_ENABLED stay exactly as the shared gateway has them, so a
 * failure here can only mean the realm mode.
 */
async function startPerTenantGateway(): Promise<string | null> {
  try {
    const image = (
      await docker(['inspect', AUTH_GW_CONTAINER, '--format', '{{.Config.Image}}'])
    ).trim();
    const env = JSON.parse(
      await docker(['inspect', AUTH_GW_CONTAINER, '--format', '{{json .Config.Env}}']),
    ) as string[];

    const create = ['create', '--name', PT_CONTAINER, '--network', `${COMPOSE_PROJECT}_default`];
    for (const entry of env) {
      const name = entry.split('=')[0];
      // The variable under test, and the image's own baggage.
      if (name === 'SHARED_REALM_NAME') continue;
      if (['PATH', 'HOME', 'HOSTNAME', 'TERM', 'NODE_VERSION', 'YARN_VERSION'].includes(name)) {
        continue;
      }
      create.push('-e', entry);
    }
    create.push(image);
    await docker(create);
    // Postgres and Valkey are on the internal network, and the container must
    // be on it BEFORE it starts — hence create/connect/start rather than run.
    await docker(['network', 'connect', `${COMPOSE_PROJECT}_data`, PT_CONTAINER]);
    await docker(['start', PT_CONTAINER]);

    for (let i = 0; i < 60; i += 1) {
      const log = await docker(['logs', PT_CONTAINER]).catch(() => '');
      if (log.includes('Auth-gateway listening')) return log;
      await new Promise((r) => setTimeout(r, 500));
    }
    return await docker(['logs', PT_CONTAINER]).catch(() => '');
  } catch {
    return null;
  }
}

async function stopPerTenantGateway(): Promise<void> {
  await docker(['rm', '-f', PT_CONTAINER]).catch(() => {});
}

// ── App registration ───────────────────────────────────────────────────────

interface Declared {
  key: string;
  version: string;
  url: string;
  title?: Record<string, string>;
  required?: boolean;
}

/** An app declaring the GENERAL form: an ordered list of documents. */
function listPayload(appId: string, consents: Declared[]): Record<string, unknown> {
  return {
    app_id: appId,
    display_name: 'Consent E2E A',
    auth: { redirectUris: [LANDING] },
    consents,
  };
}

/**
 * An app declaring the SHORTHAND: one `terms` block and no list.
 *
 * This is the form Example is landing right now, so it is not a legacy path
 * being tolerated — it is a supported spelling, and the suite proves it still
 * produces exactly one document, keyed `terms`.
 */
function termsPayload(appId: string, version: string, url: string): Record<string, unknown> {
  return {
    app_id: appId,
    display_name: 'Consent E2E B',
    auth: { redirectUris: [LANDING] },
    terms: { version, url, title: { en: `${appId} terms of service` } },
  };
}

async function registerApp(payload: Record<string, unknown>): Promise<Json> {
  return api('POST', `${PLATFORM_API_URL}/api/v1/apps`, payload);
}

// ── The browser side of a sign-in ──────────────────────────────────────────

/** The gateway's authorization URL for one app, as the SDK would build it. */
function authUrl(appId: string): string {
  const params = new URLSearchParams({
    client_id: `${appId}-app`,
    redirect_uri: LANDING,
    response_type: 'code',
    scope: 'openid',
    state: `e2e-${appId}`,
  });
  return `${AUTH_GATEWAY_URL}/api/v1/${appId}/protocol/openid-connect/auth?${params.toString()}`;
}

interface GateView {
  present: boolean;
  titles: string[];
  /** The checkbox values, in the order they are shown: `scope:key:version`. */
  versions: string[];
  /** The same, but only the boxes the page marks as required. */
  required: string[];
  links: string[];
  accept: boolean;
  decline: boolean;
  url: string;
}

async function readGate(page: Page): Promise<GateView> {
  const present = (await page.locator('#consent-accept').count()) > 0;
  if (!present) {
    return {
      present: false,
      titles: [],
      versions: [],
      required: [],
      links: [],
      accept: false,
      decline: false,
      url: page.url(),
    };
  }
  return {
    present: true,
    titles: await page.locator('.doc-title').allInnerTexts(),
    versions: await page.locator('[data-doc]').evaluateAll((els) =>
      els.map((e) => (e as HTMLInputElement).value),
    ),
    required: await page.locator('[data-required]').evaluateAll((els) =>
      els.map((e) => (e as HTMLInputElement).value),
    ),
    links: await page.locator('.doc-meta a').evaluateAll((els) =>
      els.map((e) => (e as HTMLAnchorElement).href),
    ),
    accept: true,
    decline: (await page.locator('#consent-decline').count()) > 0,
    url: page.url(),
  };
}

/** Tick exactly these checkbox values and submit. */
async function acceptOnly(page: Page, values: string[]): Promise<void> {
  const boxes = page.locator('[data-doc]');
  const n = await boxes.count();
  for (let i = 0; i < n; i += 1) {
    const box = boxes.nth(i);
    const value = await box.inputValue();
    if (values.includes(value)) await box.check();
    else await box.uncheck();
  }
  await page.click('#consent-accept');
  await page.waitForLoadState('networkidle', { timeout: 60_000 });
}

/** Every consent row this user holds, as `scope/key@version=decision`. */
async function recordsFor(userId: string): Promise<string[]> {
  const rows = await sql(
    `select scope, document_key, document_version, decision from consent_records ` +
      `where user_id = '${userId}' order by scope, document_key, document_version, decision`,
  );
  return rows.map((r) => `${r[0]}/${r[1]}@${r[2]}=${r[3]}`);
}

/** Sign in from scratch: the login form, then wherever the gate sends us. */
async function signIn(page: Page, appId: string, email: string): Promise<void> {
  await page.goto(authUrl(appId), { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForSelector('#kc-form-login', { state: 'visible', timeout: 60_000 });
  await page.fill('#username', email);
  await page.fill('#password', PASSWORD);
  await page.click('#kc-login');
  await page.waitForLoadState('networkidle', { timeout: 60_000 });
}

/** Start a sign-in with a session already in place. */
async function visit(page: Page, appId: string): Promise<void> {
  await page.goto(authUrl(appId), { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForLoadState('networkidle', { timeout: 60_000 });
}

/**
 * Click through the account selector if it is showing.
 *
 * A sign-in with NOTHING outstanding does not land on the app: it lands on the
 * "continue as you?" page the gate hands over to. That is not what these
 * checks are about, so this steps past it — and its presence is itself the
 * proof that the gate let the sign-in through rather than stopping it.
 */
async function passSelector(page: Page): Promise<void> {
  const card = page.locator('.account-card');
  if ((await card.count()) > 0) {
    await card.first().click();
    await page.waitForLoadState('networkidle', { timeout: 60_000 });
  }
}

// ── The suite ──────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const email = `consent-e2e-${stamp}@example.test`;

  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let userId = '';

  console.log('Consent: two documents, one flow');
  console.log(`  gateway  ${AUTH_GATEWAY_URL}`);
  console.log(`  platform ${PLATFORM_TERMS_URL} @ ${PLATFORM_TERMS_VERSION}`);
  console.log(`  apps     ${APP_A}, ${APP_B}`);
  console.log(`  user     ${email}\n`);

  try {
    // ── 1. The retired mechanism ──────────────────────────────────────────
    console.log('1. Keycloak\'s own terms step is retired...');
    const action = (await keycloakGet(
      `/admin/realms/${REALM}/authentication/required-actions/TERMS_AND_CONDITIONS`,
    )) as { enabled?: boolean; defaultAction?: boolean } | null;
    require_(
      action !== null,
      "Keycloak's admin API could not be reached from the auth-gateway container — " +
        'the state of the required action is unknown, which is not a pass',
    );
    check(action!.enabled === false, 'Keycloak says TERMS_AND_CONDITIONS is DISABLED', action);
    check(
      action!.defaultAction === false,
      'and not a default action, so no new user picks it up',
      action,
    );

    const docRows = await sql(
      `select version, url, source from consent_documents where scope = 'platform'`,
    );
    check(
      docRows.some((r) => r[0] === PLATFORM_TERMS_VERSION && r[1] === PLATFORM_TERMS_URL && r[2] === 'operator'),
      `the platform document is recorded in platform_db as ${PLATFORM_TERMS_VERSION}, from the operator`,
      docRows,
    );

    // ── 1b. …and retired ONLY where this gate replaces it ───────────────
    //
    // NEVER RETIRE WHAT YOU DO NOT REPLACE. The check above proves Keycloak’s
    // step is off on THIS realm, and it is off because the gate is on it. On a
    // realm the gate does not reach, the same assertion inverted is the one
    // that matters: Keycloak’s own step has to be ON, because otherwise
    // nothing at all asks that realm’s users for the platform terms.
    console.log('\n1b. A PER-TENANT realm, where this gate does not run...');

    const ptLog = await startPerTenantGateway();
    if (ptLog === null) {
      console.log('  skip docker is not reachable from here; the per-tenant realm check is skipped');
    } else {
      check(
        ptLog.includes('Consent gate is OFF'),
        'a gateway with SHARED_REALM_NAME unset says plainly that it runs NO consent gate',
        ptLog.split(/\r?\n/).filter((l) => l.includes('Consent gate')).slice(-1),
      );

      const createdRealm = await inPerTenantGateway(`
        (async () => {
          const res = await fetch('http://localhost:3000/internal/tenants', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'Bearer ' + ${JSON.stringify(ADMIN_KEY)},
            },
            body: JSON.stringify({
              tenantId: ${JSON.stringify(PT_REALM)},
              displayName: 'Per-tenant consent e2e',
              client: {
                clientId: ${JSON.stringify(`${PT_REALM}-app`)},
                redirectUris: ['http://localhost:9/callback'],
              },
            }),
          });
          console.log(res.status);
        })().catch((e) => console.log('ERR ' + e.message));
      `);
      check(
        createdRealm === '200' || createdRealm === '201',
        `the per-tenant gateway creates its own realm (${PT_REALM})`,
        createdRealm,
      );

      const ptAction = (await keycloakGet(
        `/admin/realms/${PT_REALM}/authentication/required-actions/TERMS_AND_CONDITIONS`,
      )) as { enabled?: boolean; defaultAction?: boolean } | null;
      require_(
        ptAction !== null,
        "Keycloak's admin API could not be asked about the per-tenant realm — the state of " +
          'its required action is unknown, which is not a pass',
      );
      check(
        ptAction!.enabled === true,
        "on a realm with NO consent gate, Keycloak's own TERMS_AND_CONDITIONS is ENABLED",
        ptAction,
      );
      check(
        ptAction!.defaultAction === true,
        'and marked default, so a user registering there is actually asked',
        ptAction,
      );

      // The two modes must not have been made the same by this fix. The shared
      // realm the gate DOES run on is still retired, read back a second time
      // now that the per-tenant realm has been written.
      const sharedStill = (await keycloakGet(
        `/admin/realms/${REALM}/authentication/required-actions/TERMS_AND_CONDITIONS`,
      )) as { enabled?: boolean; defaultAction?: boolean } | null;
      check(
        sharedStill?.enabled === false && sharedStill?.defaultAction === false,
        'while the SHARED realm, which the gate does reach, stays retired — exactly one ' +
          'mechanism per realm, never two and never none',
        sharedStill,
      );
    }

    // ── 2. Two apps: one declaring a LIST, one declaring the SHORTHAND ────
    console.log('\n2. Registering two apps: three documents and one...');
    const A_TERMS: Declared = {
      key: 'terms',
      version: 'a-terms-v1',
      url: 'https://example.invalid/a/terms-v1',
      title: { en: 'App A Terms of Service' },
    };
    const A_DPA: Declared = {
      key: 'dpa',
      version: 'a-dpa-v1',
      url: 'https://example.invalid/a/dpa-v1',
      title: { en: 'App A Data Processing Agreement' },
    };
    const A_MARKETING: Declared = {
      key: 'marketing',
      version: 'a-mkt-v1',
      url: 'https://example.invalid/a/marketing-v1',
      title: { en: 'App A Marketing Emails' },
      required: false,
    };

    const regA = await registerApp(listPayload(APP_A, [A_TERMS, A_DPA, A_MARKETING]));
    require_(regA.status === 201, 'app A did not register', regA);
    const regB = await registerApp(termsPayload(APP_B, 'b-v1', 'https://example.invalid/b/terms-v1'));
    require_(regB.status === 201, 'app B did not register', regB);

    const shownA = await api('GET', `${PLATFORM_API_URL}/api/v1/apps/${APP_A}/consent`);
    const docsA = (shownA.body.documents ?? []) as Array<Record<string, unknown>>;
    check(
      docsA.map((d) => d.key).join(',') === 'terms,dpa,marketing',
      'the admin surface reports app A\'s THREE documents, in the order the app declared them',
      docsA.map((d) => `${String(d.key)}@${String(d.version)}`),
    );
    check(
      docsA[0]?.required === true && docsA[1]?.required === true && docsA[2]?.required === false,
      'and says which of them block: two required, the marketing one optional',
      docsA.map((d) => `${String(d.key)}:${String(d.required)}`),
    );
    check(
      docsA.every((d) => d.source === 'app'),
      'each was declared by the app itself, and each is recorded as its own document',
      docsA.map((d) => d.source),
    );

    const shownB = await api('GET', `${PLATFORM_API_URL}/api/v1/apps/${APP_B}/consent`);
    const docsB = (shownB.body.documents ?? []) as Array<Record<string, unknown>>;
    check(
      docsB.length === 1 && docsB[0]?.key === 'terms' && docsB[0]?.required === true,
      'the singular `terms` SHORTHAND lands as exactly one required document keyed `terms` — ' +
        'the form Example is declaring right now, unchanged',
      docsB,
    );

    const storedKeys = await sql(
      `select document_key, version from consent_documents where scope = '${APP_A}' order by document_key`,
    );
    check(
      storedKeys.length === 3 &&
        storedKeys.map((r) => r[0]).join(',') === 'dpa,marketing,terms',
      'and platform_db holds one row per document, keyed — not one row per app',
      storedKeys,
    );

    const discovery = await (
      await fetch(`${AUTH_GATEWAY_URL}/api/v1/${APP_A}/.well-known/openid-configuration`)
    ).json();
    check(
      String((discovery as Record<string, string>).authorization_endpoint).startsWith(
        `${AUTH_GATEWAY_URL}/api/v1/${APP_A}/`,
      ),
      "the gateway's discovery names the GATEWAY as the authorization endpoint, so an app that " +
        'integrates the documented way is gated without doing anything',
      (discovery as Record<string, string>).authorization_endpoint,
    );
    const kcDiscovery = await (
      await fetch(`${KEYCLOAK_URL}/realms/${REALM}/.well-known/openid-configuration`)
    ).json();
    check(
      String((kcDiscovery as Record<string, string>).authorization_endpoint).startsWith(KEYCLOAK_URL),
      "Keycloak's OWN discovery still names Keycloak — an app pointed there is NOT gated, and " +
        'that limit is asserted here rather than left to be discovered',
      (kcDiscovery as Record<string, string>).authorization_endpoint,
    );

    // ── 3. A first sign-in is asked for all of them, in order ─────────────
    console.log('\n3. A first sign-in, asked for the platform\'s and all three of app A\'s...');
    const created = await api('POST', `${AUTH_GATEWAY_URL}/api/v1/${APP_A}/users`, {
      email,
      password: PASSWORD,
      firstName: 'Grace',
      lastName: 'Hopper',
      emailVerified: true,
    });
    require_(created.status === 201 || created.status === 200, 'user creation failed', created);
    userId = String(((created.body.data ?? {}) as Record<string, unknown>).userId ?? '');
    require_(/^[0-9a-f-]{36}$/i.test(userId), 'auth-gateway did not return a uuid', created.body);

    browser = await chromium.launch({ headless: HEADLESS });
    context = await browser.newContext({
      locale: 'en-US',
      extraHTTPHeaders: { 'Accept-Language': 'en-US,en;q=0.9' },
    });
    const page = await context.newPage();

    const PLATFORM_BOX = `platform:terms:${PLATFORM_TERMS_VERSION}`;
    const A_TERMS_BOX = `${APP_A}:terms:a-terms-v1`;
    const A_DPA_BOX = `${APP_A}:dpa:a-dpa-v1`;
    const A_MKT_BOX = `${APP_A}:marketing:a-mkt-v1`;

    await signIn(page, APP_A, email);
    const gate1 = await readGate(page);
    check(gate1.present, "the sign-in is stopped on the stack's consent gate", gate1.url);
    check(gate1.versions.length === 4, 'it asks for FOUR documents on one page', gate1.versions);
    check(
      gate1.versions.join('|') === [PLATFORM_BOX, A_TERMS_BOX, A_DPA_BOX, A_MKT_BOX].join('|'),
      'the platform document comes FIRST — it is stack-owned and no app can move it — and the ' +
        "app's own follow in the order the app declared them",
      gate1.versions,
    );
    check(
      gate1.required.join('|') === [PLATFORM_BOX, A_TERMS_BOX, A_DPA_BOX].join('|'),
      'three of the four are marked required; the marketing consent is not',
      gate1.required,
    );
    check(
      gate1.titles.some((t) => t.includes('Data Processing Agreement')) &&
        gate1.titles.some((t) => t.includes('Terms of Service')),
      'the DPA is its own named document beside the terms, not an annex of them',
      gate1.titles,
    );
    check(
      gate1.titles.some((t) => /Optional/i.test(t)),
      'and the optional one says so on the page',
      gate1.titles,
    );
    check(
      gate1.links.includes(PLATFORM_TERMS_URL) &&
        gate1.links.includes('https://example.invalid/a/terms-v1') &&
        gate1.links.includes('https://example.invalid/a/dpa-v1') &&
        gate1.links.includes('https://example.invalid/a/marketing-v1'),
      'each document links to the document itself — four checkboxes, four links',
      gate1.links,
    );
    check(gate1.decline, 'a decline is offered beside the accept', gate1.decline);

    // ── 4. The server counts the REQUIRED boxes ───────────────────────────
    console.log('\n4. Posting an accept with the DPA unticked...');
    const flowId = new URL(gate1.url).searchParams.get('flow') ?? '';
    // The flow is bound to the browser that started it: the cookie the
    // gateway set at /auth and the token it put in the page both travel with
    // the post, exactly as the browser would send them. Without them the
    // gateway answers 400 and records nothing, whoever holds the flow id.
    const gateCookie = (await context.cookies()).find((c) => c.name === `sg_${flowId}`);
    const csrf = await page.locator('input[name="csrf"]').inputValue();
    const halfBody = new URLSearchParams({ flow: flowId, decision: 'accept', csrf });
    halfBody.append('accept', PLATFORM_BOX);
    halfBody.append('accept', A_TERMS_BOX);
    const half = await fetch(`${AUTH_GATEWAY_URL}/api/v1/_consent`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: `${gateCookie?.name}=${gateCookie?.value}`,
      },
      body: halfBody.toString(),
      redirect: 'manual',
    });
    const stranger = await fetch(`${AUTH_GATEWAY_URL}/api/v1/_consent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: halfBody.toString(),
      redirect: 'manual',
    });
    check(
      stranger.status === 400,
      'a post from anywhere but the browser that started the flow is refused, whoever holds the flow id',
      { status: stranger.status },
    );
    check(
      half.status === 302 && (half.headers.get('location') ?? '').includes('/_consent?flow='),
      'a post that skips a REQUIRED document is sent back to the gate rather than accepted',
      { status: half.status, location: half.headers.get('location') },
    );
    const afterHalf = await sql(`select count(*) from consent_records where user_id = '${userId}'`);
    check(afterHalf[0][0] === '0', 'and records nothing at all — not even the two it did tick', afterHalf);

    // ── 5. Accepting three, refusing the optional one ─────────────────────
    console.log('\n5. Accepting the three required and leaving the optional one...');
    await page.reload({ waitUntil: 'networkidle' });
    await acceptOnly(page, [PLATFORM_BOX, A_TERMS_BOX, A_DPA_BOX]);
    check(
      page.url().startsWith(LANDING) && page.url().includes('code='),
      'an unticked OPTIONAL document does not block: the sign-in finishes and the app is handed ' +
        'its authorization code',
      page.url(),
    );

    const afterFirst = await recordsFor(userId);
    check(
      afterFirst.length === 4,
      'FOUR rows land for one page: one per document, not one per app',
      afterFirst,
    );
    check(
      afterFirst.includes(`platform/terms@${PLATFORM_TERMS_VERSION}=accepted`),
      'the platform record names the platform scope and the version that was shown',
      afterFirst,
    );
    check(
      afterFirst.includes(`${APP_A}/terms@a-terms-v1=accepted`) &&
        afterFirst.includes(`${APP_A}/dpa@a-dpa-v1=accepted`),
      "the app's two required documents are recorded SEPARATELY, each with its own key and its " +
        'own version',
      afterFirst,
    );
    check(
      afterFirst.includes(`${APP_A}/marketing@a-mkt-v1=declined`),
      'and the optional one is recorded as DECLINED — "asked and said no" is a different fact ' +
        'from "never asked", and only one of them is evidence',
      afterFirst,
    );
    const appIds = await sql(
      `select distinct app_id from consent_records where user_id = '${userId}'`,
    );
    check(
      appIds.length === 1 && appIds[0][0] === APP_A,
      'every row says which app asked, the platform one included',
      appIds,
    );

    // ── 6. An answered optional document is not asked again ───────────────
    console.log('\n6. Coming back to app A...');
    await visit(page, APP_A);
    const gate2 = await readGate(page);
    check(
      !gate2.present,
      'nothing is outstanding: a refused optional document has been ANSWERED, and a gate that ' +
        'asked again on every sign-in would be nagging rather than consent',
      gate2.url,
    );
    const afterReturn = await recordsFor(userId);
    check(
      afterReturn.length === 4,
      'and no second refusal is written for a question that was not put',
      afterReturn,
    );
    await passSelector(page);

    // ── 7. A second app asks only for its own ─────────────────────────────
    console.log('\n7. Signing into the second app...');
    await visit(page, APP_B);
    const gate3 = await readGate(page);
    check(gate3.present, 'the second app also stops on the gate', gate3.url);
    check(
      gate3.versions.length === 1 && gate3.versions[0] === `${APP_B}:terms:b-v1`,
      "it asks for ONE document — its own, declared with the `terms` shorthand — because the " +
        "platform half is accepted and app A's three are not app B's business",
      gate3.versions,
    );
    await acceptOnly(page, [`${APP_B}:terms:b-v1`]);
    check(
      page.url().startsWith(LANDING) && page.url().includes('code='),
      'accepting it finishes that sign-in too',
      page.url(),
    );

    // ── 8. Raising ONE document's version ─────────────────────────────────
    console.log('\n8. Raising app A\'s DPA, and nothing else...');
    const A_DPA_V2: Declared = {
      key: 'dpa',
      version: 'a-dpa-v2',
      url: 'https://example.invalid/a/dpa-v2',
      title: { en: 'App A Data Processing Agreement' },
    };
    const bumped = await registerApp(listPayload(APP_A, [A_TERMS, A_DPA_V2, A_MARKETING]));
    require_(bumped.status === 201, 'app A did not re-register with a new DPA version', bumped);

    await visit(page, APP_A);
    const gate4 = await readGate(page);
    check(gate4.present, 'raising one version asks again', gate4.url);
    check(
      gate4.versions.length === 1 && gate4.versions[0] === `${APP_A}:dpa:a-dpa-v2`,
      'for THAT DOCUMENT ONLY — the terms the user already accepted are not re-asked because a ' +
        'different document moved',
      gate4.versions,
    );
    await acceptOnly(page, [`${APP_A}:dpa:a-dpa-v2`]);

    const afterBump = await recordsFor(userId);
    check(
      afterBump.includes(`${APP_A}/dpa@a-dpa-v1=accepted`) &&
        afterBump.includes(`${APP_A}/dpa@a-dpa-v2=accepted`),
      'the v1 acceptance is STILL THERE, untouched, beside the new v2 one',
      afterBump.filter((r) => r.includes('/dpa@')),
    );

    // ── 9. Dropping a document ────────────────────────────────────────────
    console.log('\n9. Dropping the DPA from the declaration...');
    const dropped = await registerApp(listPayload(APP_A, [A_TERMS, A_MARKETING]));
    require_(dropped.status === 201, 'app A did not re-register without the DPA', dropped);

    const shownDropped = await api('GET', `${PLATFORM_API_URL}/api/v1/apps/${APP_A}/consent`);
    check(
      ((shownDropped.body.documents ?? []) as Array<Record<string, unknown>>)
        .map((d) => d.key)
        .join(',') === 'terms,marketing',
      'the app now asks for two documents, and the DPA is not one of them',
      shownDropped.body.documents,
    );

    await visit(page, APP_A);
    const gate5 = await readGate(page);
    check(
      !gate5.present,
      'a document the app has stopped declaring simply stops being asked',
      gate5.url,
    );
    const afterDrop = await recordsFor(userId);
    check(
      afterDrop.includes(`${APP_A}/dpa@a-dpa-v1=accepted`) &&
        afterDrop.includes(`${APP_A}/dpa@a-dpa-v2=accepted`),
      'and DELETES NO HISTORY: both DPA acceptances are exactly where they were',
      afterDrop.filter((r) => r.includes('/dpa@')),
    );
    const droppedDoc = await sql(
      `select count(*) from consent_documents where scope = '${APP_A}' and document_key = 'dpa'`,
    );
    check(
      Number(droppedDoc[0][0]) === 2,
      'the documents themselves stay too, so an old record can still say what it was given against',
      droppedDoc,
    );
    await passSelector(page);

    // ── 10. Declining ─────────────────────────────────────────────────────
    console.log('\n10. Raising the terms, and declining them...');
    const A_TERMS_V2: Declared = {
      key: 'terms',
      version: 'a-terms-v2',
      url: 'https://example.invalid/a/terms-v2',
      title: { en: 'App A Terms of Service' },
    };
    const reterms = await registerApp(listPayload(APP_A, [A_TERMS_V2, A_MARKETING]));
    require_(reterms.status === 201, 'app A did not re-register with new terms', reterms);

    await visit(page, APP_A);
    const gate6 = await readGate(page);
    check(
      gate6.present && gate6.versions.length === 1 && gate6.versions[0] === `${APP_A}:terms:a-terms-v2`,
      'the raised terms are asked for, alone',
      gate6.versions,
    );
    await page.click('#consent-decline');
    await page.waitForLoadState('networkidle', { timeout: 60_000 });
    check(
      page.url().startsWith(LANDING) && page.url().includes('error=access_denied'),
      'declining hands the app the standard OIDC access_denied and stops',
      page.url(),
    );
    check(
      page.url().includes('consent_declined'),
      'and says why, so the app can tell it apart from any other refusal',
      page.url(),
    );
    const declined = await sql(
      `select decision from consent_records where user_id = '${userId}' ` +
        `and scope = '${APP_A}' and document_key = 'terms' and document_version = 'a-terms-v2'`,
    );
    check(
      declined.length === 1 && declined[0][0] === 'declined',
      'the refusal is RECORDED against that document — a decline is a decision, not the absence ' +
        'of one',
      declined,
    );

    await page.goto(authUrl(APP_A), { waitUntil: 'domcontentloaded', timeout: 60_000 });
    const backAtLogin = await page
      .waitForSelector('#kc-form-login', { state: 'visible', timeout: 20_000 })
      .then(() => true)
      .catch(() => false);
    check(
      backAtLogin,
      'and the session was ended: the next sign-in meets a login form, not a silent walk-through',
      page.url(),
    );

    await page.fill('#username', email);
    await page.fill('#password', PASSWORD);
    await page.click('#kc-login');
    await page.waitForLoadState('networkidle', { timeout: 60_000 });
    const gate7 = await readGate(page);
    check(
      gate7.present &&
        gate7.versions.length === 1 &&
        gate7.versions[0] === `${APP_A}:terms:a-terms-v2`,
      'a REQUIRED document that was declined is asked again on the next sign-in — nobody ' +
        'declines their way past the gate',
      gate7.versions,
    );
    await acceptOnly(page, [`${APP_A}:terms:a-terms-v2`]);
    const termsHistory = await recordsFor(userId);
    check(
      termsHistory.includes(`${APP_A}/terms@a-terms-v1=accepted`) &&
        termsHistory.includes(`${APP_A}/terms@a-terms-v2=declined`) &&
        termsHistory.includes(`${APP_A}/terms@a-terms-v2=accepted`),
      'and the whole history of that one document is answerable: v1 accepted, v2 refused, v2 ' +
        'later accepted',
      termsHistory.filter((r) => r.includes('/terms@')),
    );

    // ── 11. A version means something, per document ───────────────────────
    console.log('\n11. Trying to move a document under a version...');
    const moved = await registerApp(
      listPayload(APP_A, [
        { ...A_TERMS_V2, url: 'https://example.invalid/a/terms-EDITED' },
        A_MARKETING,
      ]),
    );
    check(
      moved.status === 400,
      're-declaring a version with different content is REFUSED',
      { status: moved.status, body: moved.body },
    );
    check(
      JSON.stringify(moved.body).includes('TERMS_VERSION_IMMUTABLE'),
      'and says which rule it broke, with the code an app already handles',
      moved.body,
    );
    check(
      JSON.stringify(moved.body).includes('terms'),
      'and WHICH DOCUMENT broke it, which is the whole point of a key',
      moved.body,
    );
    const same = await registerApp(listPayload(APP_A, [A_TERMS_V2, A_MARKETING]));
    check(
      same.status === 201,
      'while re-declaring them identically is convergent and fine — an app may boot as often as ' +
        'it likes',
      same.status,
    );

    const ambiguous = await registerApp({
      ...listPayload(APP_A, [A_TERMS_V2]),
      terms: { version: 'a-terms-v2', url: 'https://example.invalid/a/terms-v2' },
    });
    check(
      ambiguous.status === 400 &&
        JSON.stringify(ambiguous.body).includes('CONSENT_DECLARATION_AMBIGUOUS'),
      'declaring `terms` AND `consents` in one payload is refused rather than guessed at — they ' +
        'are two spellings of one thing',
      { status: ambiguous.status, body: ambiguous.body },
    );

    // ── 12. GDPR carries all of it ────────────────────────────────────────
    console.log('\n12. The export, and the erasure...');
    const exported = await api(
      'POST',
      `${PLATFORM_API_URL}/api/v1/apps/${APP_A}/users/${userId}/export`,
    );
    check(exported.status === 200, 'the export answers 200', exported.status);
    const consents = (exported.body.consents ?? []) as Array<Record<string, unknown>>;
    const exportedIds = consents.map(
      (c) => `${String(c.scope)}/${String(c.documentKey)}@${String(c.documentVersion)}=${String(c.decision)}`,
    );
    check(
      consents.length === 8,
      'it carries EVERY consent this person has given — eight rows across two apps, five ' +
        'documents and the platform',
      exportedIds,
    );
    check(
      consents.every((c) => typeof c.documentKey === 'string' && c.documentKey !== ''),
      'each one names WHICH document it was, not only which app',
      exportedIds,
    );
    check(
      exportedIds.includes(`${APP_A}/dpa@a-dpa-v1=accepted`) &&
        exportedIds.includes(`${APP_A}/dpa@a-dpa-v2=accepted`),
      'including the document the app has since stopped declaring — an export is of what the ' +
        'stack HOLDS, not of what it currently asks',
      exportedIds,
    );
    check(
      exportedIds.includes(`${APP_A}/marketing@a-mkt-v1=declined`),
      'and the refusal of the optional one, which is exactly the row a marketing consent exists ' +
        'to be able to produce',
      exportedIds,
    );
    check(
      exportedIds.includes(`platform/terms@${PLATFORM_TERMS_VERSION}=accepted`),
      "including the PLATFORM one, which is not any app's and would be the easiest to leave out",
      exportedIds,
    );
    check(
      consents.every(
        (c) => c.document === null || typeof (c.document as Record<string, unknown>)?.url === 'string',
      ),
      'and each is joined to the document it was given against, so the export says WHAT was agreed',
      consents[0],
    );

    const erasuresBefore = await sql('select count(*) from consent_erasures');
    const erased = await api(
      'POST',
      `${PLATFORM_API_URL}/api/v1/apps/${APP_A}/users/${userId}/delete`,
    );
    check(erased.status === 200, 'the erasure answers 200', erased);
    const report = (erased.body.consentErasure ?? {}) as Record<string, unknown>;
    check(
      Number(report.recordsDeleted) === 8,
      'and reports how many consent records it destroyed — all eight, not one per app',
      report,
    );

    const leftBehind = await sql(
      `select count(*) from consent_records where user_id = '${userId}'`,
    );
    check(leftBehind[0][0] === '0', 'not one consent row is left carrying that user id', leftBehind);

    const erasuresAfter = await sql('select count(*) from consent_erasures');
    check(
      Number(erasuresAfter[0][0]) - Number(erasuresBefore[0][0]) === 8,
      'what survives is an anonymous count, one row per destroyed consent',
      { before: erasuresBefore[0][0], after: erasuresAfter[0][0] },
    );
    const anonKeys = await sql(
      `select distinct document_key from consent_erasures where document_key in ('dpa', 'marketing')`,
    );
    check(
      anonKeys.length === 2,
      'and it keeps WHICH document each was, so "how many people accepted the DPA" survives an ' +
        'erasure while the person does not',
      anonKeys,
    );
    const anonColumns = await sql(
      `select column_name from information_schema.columns where table_name = 'consent_erasures' order by column_name`,
    );
    const names = anonColumns.map((r) => r[0]);
    check(
      !names.includes('user_id') && !names.includes('app_id') && !names.includes('ip'),
      'and it has no user id, no app id and no IP — anonymisation, not pseudonymisation',
      names,
    );
    userId = ''; // the erasure deleted the identity; nothing left to clean up
  } finally {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    // The throwaway per-tenant realm goes through the gateway that made it,
    // which in per-tenant mode deletes the realm itself; then the container.
    await inPerTenantGateway(`
      (async () => {
        const res = await fetch('http://localhost:3000/internal/tenants/' + ${JSON.stringify(PT_REALM)}, {
          method: 'DELETE',
          headers: { Authorization: 'Bearer ' + ${JSON.stringify(ADMIN_KEY)} },
        });
        console.log(res.status);
      })().catch(() => console.log('ERR'));
    `).catch(() => '');
    await stopPerTenantGateway();
    if (!process.env.KEEP_CONSENT_ARTIFACTS) {
      if (userId) {
        await api('DELETE', `${AUTH_GATEWAY_URL}/api/v1/${APP_A}/users/${userId}`);
      }
      for (const appId of [APP_A, APP_B]) {
        const gone = await api(
          'DELETE',
          `${PLATFORM_API_URL}/api/v1/apps/${appId}?hard=true&purge_licensing=true`,
        );
        console.log(`\nRemoved ${appId} (${gone.status}).`);
      }
      await sql(
        `delete from consent_documents where scope in ('${APP_A}', '${APP_B}')`,
      ).catch(() => []);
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
