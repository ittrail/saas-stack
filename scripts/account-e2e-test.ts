/**
 * End-to-end proof that a user of ANY app on this stack can manage their own
 * account without that app building anything.
 *
 *   npm run test:account
 *
 * The surface this covers was, before it was wired up, entirely present and
 * entirely unreachable: Keycloak's Account Console has always answered at
 * /realms/<realm>/account and Traefik has always routed it, but it was
 * unthemed, no page linked to it, and the hub beside it listed every app the
 * operator runs rather than the ones the user had actually signed into. None
 * of that can be proved by calling an API — it is all a browser looking at a
 * page — so this drives Chromium, the way the checkout test drives Stripe.
 *
 * What it proves, in order:
 *
 *   1. The login page offers "forgot password". That link renders under
 *      `<#if realm.resetPasswordAllowed>`, and the flag is now part of the
 *      realm settings the auth-gateway converges on every boot rather than
 *      something only the optional admin portal ever set.
 *   2. A brand-new user is stopped on the PLATFORM terms before
 *      anything else, and accepting them lets the sign-in finish. Every user
 *      this stack creates carries the realm's default TERMS_AND_CONDITIONS
 *      required action, so this is what a real person meets on their first
 *      sign-in and the suite meets it the same way.
 *   3. A real user can sign in, and the hub they land on has a navigation bar
 *      with a link to their account and a way to log out. It used to have
 *      neither — a signed-in user could not reach anything at all.
 *   4. The hub lists the app the user has signed into and NOT the app they
 *      have not. Both are registered, both are `showInHub`, and the only
 *      thing separating them is the `app_access_<appId>` attribute.
 *   5. The account console loads for that session, renders, and is OURS: the
 *      stack theme's marker property is present, the page is on the
 *      stack's ground colour rather than PatternFly's white, and the type is
 *      the stack's, not Red Hat Text.
 *   6. Self-service account deletion is offered — `deleteAccountAllowed` in
 *      the console's own environment block, which is true only when the realm
 *      required action is enabled AND the user holds the account client's
 *      `delete-account` role.
 *
 * Needs: the dev stack up (`docker_compose_pkg_dev`) and
 * `npx playwright install chromium` once. The app the user never touches is
 * registered for the run and removed afterwards; set ACCOUNT_STRANGER_APP to
 * use one that is already registered instead. Credentials are read from the
 * environment, falling back to `docker_compose_pkg_dev/.env`, exactly as the
 * checkout test does.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import type { Browser, BrowserContext, Page } from 'playwright';

import { registerFixtureApp, removeFixtureApp } from './lib/fixture-app.js';
import { acceptTermsIfShown } from './lib/platform-terms.js';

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
const PLATFORM_URL = process.env.PLATFORM_URL ?? HOST('platform.saas-stack');
const REALM = process.env.KEYCLOAK_REALM ?? 'saas-stack';
const ACCOUNT_CONSOLE_URL = `${PORTAL_URL}/realms/${REALM}/account/`;

const ADMIN_KEY = setting('PLATFORM_ADMIN_KEY');
const HEADLESS = process.env.HEADED !== '1';

/** The app the test user signs into, and therefore the one the hub must show. */
const MEMBER_APP = process.env.ACCOUNT_MEMBER_APP ?? 'test-app';
/**
 * A second registered app the user never touches. It must NOT be listed.
 * Unset, the suite registers one for the run (lib/fixture-app.ts).
 */
const OWN_STRANGER = !process.env.ACCOUNT_STRANGER_APP;
const STRANGER_APP = process.env.ACCOUNT_STRANGER_APP ?? `account-stranger-${Date.now().toString(36)}`;

/** Long enough for any realm password policy the stack might grow. */
const PASSWORD = 'e2e-Account-Console-9!';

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

// ── The two apps the hub filter is judged on ───────────────────────────────

interface AppRecord {
  appId: string;
  domain?: string;
  displayName?: string;
  config?: Record<string, unknown>;
}

/**
 * Put an app on the hub and hand back what it looked like before.
 *
 * `showInHub` is the operator's filter and is off for both apps in a stock
 * dev stack, so with neither of them on the hub the user filter would be
 * asserted against an empty list and would pass no matter what it did. Both
 * are turned on for the run and put back afterwards.
 */
async function setShowInHub(appId: string, value: boolean): Promise<AppRecord> {
  const before = await api('GET', `${PLATFORM_URL}/api/v1/apps/${appId}`);
  require_(before.status === 200, `app ${appId} is not registered on this stack`, before);
  const app = before.body as unknown as AppRecord;
  const config = { ...(app.config ?? {}), showInHub: value };
  const patched = await api('PATCH', `${PLATFORM_URL}/api/v1/apps/${appId}`, { config });
  require_(patched.status === 200, `could not set showInHub on ${appId}`, patched);
  return app;
}

async function restoreConfig(app: AppRecord): Promise<void> {
  await api('PATCH', `${PLATFORM_URL}/api/v1/apps/${app.appId}`, { config: app.config ?? {} });
}

// ── The browser ────────────────────────────────────────────────────────────

/**
 * Sign in through the portal's own OAuth round trip, on Keycloak's real login
 * page — which is the only place the "forgot password" link exists, so the
 * check for it happens here rather than in a page of its own.
 */
async function signIn(page: Page, email: string): Promise<void> {
  await page.goto(`${PORTAL_URL}/auth/login`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForSelector('#kc-form-login', { state: 'visible', timeout: 60_000 });

  // 1. Forgot password. Addressed by the action it points at rather than by
  //    its label, which is localised.
  const forgot = page.locator('a[href*="reset-credentials"]');
  const forgotCount = await forgot.count();
  check(
    forgotCount > 0,
    'the login page offers "forgot password" (realm.resetPasswordAllowed is set)',
    { links: forgotCount },
  );

  await page.fill('#username', email);
  await page.fill('#password', PASSWORD);
  await page.click('#kc-login');

  // 2. The platform terms. Keycloak serves the interstitial INSTEAD of the
  //    destination, so this has to be dealt with before waiting for the
  //    destination — otherwise the wait times out and the terms step looks
  //    like a broken redirect. `required` because the user was created moments
  //    ago through the admin API and the realm marks the action default: if it
  //    is not there, terms acceptance has silently stopped working.
  const shown = await acceptTermsIfShown(page, { required: true });
  check(shown, 'a brand-new user is stopped to accept the platform terms');

  await page.waitForURL((u) => u.href.startsWith(PORTAL_URL) && !u.pathname.startsWith('/realms'), {
    timeout: 60_000,
  });
}

interface HubView {
  navHtml: string;
  accountLinks: number;
  logoutLinks: number;
  listedApps: string[];
  bodyText: string;
}

async function readHub(page: Page): Promise<HubView> {
  await page.goto(`${PORTAL_URL}/`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForSelector('nav', { state: 'visible', timeout: 30_000 });

  return page.evaluate((realm: string) => {
    const nav = document.querySelector('nav');
    const links = Array.from(nav?.querySelectorAll('a') ?? []);
    return {
      navHtml: nav?.outerHTML ?? '',
      accountLinks: links.filter((a) => a.getAttribute('href')?.includes(`/realms/${realm}/account`)).length,
      logoutLinks: links.filter((a) => a.getAttribute('href') === '/auth/logout').length,
      // The hub renders one card per app, each wrapped in a link to the app's
      // domain; the domain is the only thing on the card that identifies it
      // unambiguously.
      listedApps: Array.from(document.querySelectorAll('main a[href^="https://"]')).map(
        (a) => (a as HTMLAnchorElement).href,
      ),
      bodyText: document.body.innerText,
    };
  }, REALM);
}

interface ConsoleView {
  themeMarker: string;
  background: string;
  fontFamily: string;
  rendered: boolean;
  stillLoading: boolean;
  deleteAccountAllowed: boolean;
  title: string;
}

/**
 * Load the account console in the signed-in browser and describe what it
 * actually painted.
 *
 * "Branded" is asserted three ways, because any one of them alone is weak:
 * a marker custom property proves OUR stylesheet is on the page, the ground
 * colour proves it won over PatternFly's, and the font proves the type token
 * took effect too. Stock PatternFly has none of the three.
 */
async function readConsole(page: Page): Promise<ConsoleView> {
  await page.goto(ACCOUNT_CONSOLE_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });

  // The console is a React application; it paints a spinner first and swaps
  // it for the page. Waiting for the masthead is waiting for it to be real.
  await page.waitForSelector('[data-testid="page-header"], .pf-v5-c-masthead', {
    state: 'visible',
    timeout: 60_000,
  });

  return page.evaluate(() => {
    const root = document.documentElement;
    const styles = getComputedStyle(root);
    const envEl = document.getElementById('environment');
    let deleteAccountAllowed = false;
    try {
      const env = JSON.parse(envEl?.textContent ?? '{}');
      deleteAccountAllowed = env?.features?.deleteAccountAllowed === true;
    } catch {
      // Left false — a console whose environment block will not parse has
      // bigger problems than the delete button.
    }
    return {
      themeMarker: styles.getPropertyValue('--saas-stack-account-theme').trim(),
      background: getComputedStyle(document.body).backgroundColor,
      fontFamily: getComputedStyle(document.body).fontFamily,
      rendered: document.querySelectorAll('.pf-v5-c-masthead, [data-testid="page-header"]').length > 0,
      stillLoading: document.querySelectorAll('.keycloak__loading-container').length > 0,
      deleteAccountAllowed,
      title: document.title,
    };
  });
}

/**
 * The masthead logo's src once the console has settled. The theme ships a neutral
 * logo.svg; BRAND_LOGO_URL, read from /platform-info, replaces it after the masthead has
 * rendered, so this waits up to 12 s for `expected` to appear before reading.
 */
async function readMastheadLogo(page: Page, expected: string): Promise<string> {
  await page
    .waitForFunction(
      (want) => (document.querySelector('.pf-v5-c-masthead__brand img') as HTMLImageElement | null)?.src.includes(want) === true,
      expected,
      { timeout: 12_000 },
    )
    .catch(() => {});
  return page.evaluate(() => (document.querySelector('.pf-v5-c-masthead__brand img') as HTMLImageElement | null)?.src ?? '(no masthead image)');
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const stamp = Date.now();
  const email = `account-e2e-${stamp}@example.test`;

  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let userId = '';
  let memberBefore: AppRecord | undefined;
  let strangerBefore: AppRecord | undefined;

  console.log('The stack-wide account surface, end to end');
  console.log(`  portal   ${PORTAL_URL}`);
  console.log(`  console  ${ACCOUNT_CONSOLE_URL}`);
  console.log(`  user     ${email}`);
  console.log(`  member of ${MEMBER_APP}, never signed into ${STRANGER_APP}\n`);

  try {
    // ── 0. Both apps on the hub, so the user filter has something to hide ──
    console.log('0. Putting both apps on the hub...');
    if (OWN_STRANGER) {
      await registerFixtureApp({
        platformUrl: PLATFORM_URL, adminKey: ADMIN_KEY, appId: STRANGER_APP,
        displayName: 'Account E2E Stranger', baseDomain: BASE_DOMAIN, port: PORT,
      });
    }
    memberBefore = await setShowInHub(MEMBER_APP, true);
    strangerBefore = await setShowInHub(STRANGER_APP, true);
    check(true, `${MEMBER_APP} and ${STRANGER_APP} are both showInHub for this run`);

    // ── 1. A real user of ONE of them ─────────────────────────────────────
    console.log('\n1. Creating the user...');
    const created = await api('POST', `${AUTH_GATEWAY_URL}/api/v1/${MEMBER_APP}/users`, {
      email,
      password: PASSWORD,
      firstName: 'Grace',
      lastName: 'Hopper',
      emailVerified: true,
    });
    require_(created.status === 201 || created.status === 200, 'user creation failed', created);
    const user = (created.body.data ?? {}) as Record<string, unknown>;
    userId = String(user.userId ?? '');
    require_(/^[0-9a-f-]{36}$/i.test(userId), 'auth-gateway did not return a uuid', user);

    const attributes = (user.attributes ?? {}) as Record<string, unknown>;
    check(
      attributes[`app_access_${MEMBER_APP}`] !== undefined &&
        attributes[`app_access_${STRANGER_APP}`] === undefined,
      `the user carries app_access_${MEMBER_APP} and not app_access_${STRANGER_APP}`,
      attributes,
    );

    // ── 2. Sign in, and see the login page's forgot-password link ─────────
    console.log('\n2. Signing in through the real login page...');
    browser = await chromium.launch({ headless: HEADLESS });
    context = await browser.newContext({
      locale: 'en-US',
      extraHTTPHeaders: { 'Accept-Language': 'en-US,en;q=0.9' },
    });
    const page = await context.newPage();
    await signIn(page, email);
    check(true, 'the user signed in and landed back on the portal');

    // ── 3. The hub ────────────────────────────────────────────────────────
    console.log('\n3. Reading the hub...');
    const hub = await readHub(page);

    check(
      hub.accountLinks > 0,
      'the navigation bar links to the account console',
      { nav: hub.navHtml.slice(0, 400) },
    );
    check(
      hub.logoutLinks > 0,
      'the navigation bar has a logout link',
      { nav: hub.navHtml.slice(0, 400) },
    );

    const memberDomain = memberBefore.domain ?? '';
    const strangerDomain = strangerBefore.domain ?? '';
    check(
      hub.listedApps.some((href) => href.includes(memberDomain)),
      `the hub lists ${MEMBER_APP}, which the user has signed into`,
      { listed: hub.listedApps, expected: memberDomain },
    );
    check(
      !hub.listedApps.some((href) => href.includes(strangerDomain)),
      `the hub does NOT list ${STRANGER_APP}, which the user has never signed into`,
      { listed: hub.listedApps, notExpected: strangerDomain },
    );

    // ── 4. The account console, themed ────────────────────────────────────
    console.log('\n4. Opening the account console...');
    const view = await readConsole(page);

    check(view.rendered && !view.stillLoading, 'the account console loads and renders', view);
    check(
      view.themeMarker === '"saas-stack"',
      'the console is running the stack account theme, not stock PatternFly',
      { marker: view.themeMarker },
    );
    check(
      view.background === 'rgb(27, 31, 34)',
      'the console is painted on the stack ground colour (#1b1f22), not PatternFly white',
      { background: view.background },
    );
    check(
      view.fontFamily.includes('Source Sans Pro'),
      "the console uses the stack's typeface, not PatternFly's Red Hat Text",
      { fontFamily: view.fontFamily },
    );
    const info = (await fetch(`${PORTAL_URL}/platform-info`).then((r) => r.json())) as { brandLogoUrl?: string };
    const platformLogo = info.brandLogoUrl ?? '';
    const logo = await readMastheadLogo(page, platformLogo || 'logo.svg');
    check(
      logo.includes(platformLogo || 'logo.svg'),
      platformLogo ? "the masthead shows the operator's BRAND_LOGO_URL" : "the masthead shows the theme's neutral logo.svg",
      { src: logo.slice(0, 120) },
    );

    // ── 5. Self-service deletion is on offer ──────────────────────────────
    console.log('\n5. Checking self-service deletion...');
    check(
      view.deleteAccountAllowed,
      'the console offers account deletion (realm action enabled and the role granted)',
      { deleteAccountAllowed: view.deleteAccountAllowed },
    );
  } finally {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});

    if (userId && !process.env.KEEP_ACCOUNT_ARTIFACTS) {
      const deleted = await api('DELETE', `${AUTH_GATEWAY_URL}/api/v1/${MEMBER_APP}/users/${userId}`);
      console.log(`\nRemoved the test user (${deleted.status}).`);
    }
    // Both apps go back to whatever the operator had them set to.
    if (memberBefore) await restoreConfig(memberBefore).catch(() => {});
    if (OWN_STRANGER) {
      if (!process.env.KEEP_ACCOUNT_ARTIFACTS) console.log(`Removed the app ${STRANGER_APP} (${await removeFixtureApp({ platformUrl: PLATFORM_URL, adminKey: ADMIN_KEY, appId: STRANGER_APP })}).`);
    } else if (strangerBefore) {
      await restoreConfig(strangerBefore).catch(() => {});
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
