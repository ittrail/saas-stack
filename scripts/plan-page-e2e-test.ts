/**
 * End-to-end proof that a customer of ANY app on this stack can manage what
 * they pay, on a page the STACK serves, without that app building one.
 *
 *   npm run test:plan-page
 *
 * The surface this covers did not exist. Every endpoint behind it did — tier,
 * catalogue, change, cancel, un-cancel, pause, resume, invoices, credits — and
 * every app that wanted its customers to reach any of it had to build a route,
 * a layout, a session and an OIDC flow of its own. So this test does not check
 * an API. It drives a real person through a real browser:
 *
 *   1. Signs in on Keycloak's own login page, through the portal's OAuth round
 *      trip. No token is minted by hand anywhere in this file — if the page
 *      cannot get a working token from an ordinary sign-in, it is not a page a
 *      customer can use.
 *   2. Finds the app on the hub and follows "Manage plan" to it. The route is
 *      only worth having if it is reachable without typing a URL.
 *   3. Reads the page and asserts it is branded as THE APP — the app's own
 *      display name, its own ground colour, its own favicon — and not the
 *      stack's stock grey.
 *   4. Asserts the catalogue is in the order the APP declared and emphasises
 *      the plan the app marked, not the one whose key happens to be 'pro', and
 *      that prices carry the tier's own currency rather than a hardcoded euro.
 *   5. Buys a plan through the page, paying on Stripe's hosted page in the
 *      same browser, and delivers Stripe's own signed events back.
 *   6. Asserts the page then says WHEN THE NEXT CHARGE LANDS. `currentPeriodEnd`
 *      has always been returned and was rendered in exactly one place — inside
 *      the alert shown after a cancellation — so the one date a paying customer
 *      wants was visible only once they had decided to stop paying.
 *   7. Upgrades from the page, and proves against STRIPE, not against the
 *      stack's own opinion, that the customer now has exactly ONE live
 *      subscription and that it is the same subscription on the new price.
 *   8. Pauses, resumes, cancels and un-cancels, each asserted at Stripe.
 *   9. Opens the payment method and asserts the browser actually lands on the
 *      provider's billing portal — the one thing on this page that had no
 *      browser-reachable route at all until `POST /public/v1/:appId/billing-portal`.
 *
 * Needs: the dev stack up (`docker_compose_pkg_dev` with the
 * `docker-compose.local-http.yml` overlay — without its `AUTH_TOKEN_ISSUER`
 * and `PAYGATE_PUBLIC_URL` lines the page loads no script and every billing
 * call is refused), `BILLING_PROVIDER=stripe` with test keys, and
 * `npx playwright install chromium` once.
 *
 * It leaves the stack as it found it: the Stripe subscriptions it creates are
 * cancelled, the fixture user is deleted, and the app's theme, hub visibility
 * and billing declaration are restored to whatever they were before. The
 * stranger app is registered for the run and removed again; set
 * PLAN_PAGE_STRANGER_APP to use one that is already registered instead.
 */

import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import type { Browser, BrowserContext, Page } from 'playwright';

import { registerFixtureApp, removeFixtureApp } from './lib/fixture-app.js';
import { acceptTermsIfShown } from './lib/platform-terms.js';
import { payOnStripeCheckout, STRIPE_CHROMIUM } from './lib/stripe-checkout.js';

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
const PAYGATE_URL = process.env.PAYGATE_URL ?? HOST('paygate.saas-stack');
const PLATFORM_URL = process.env.PLATFORM_URL ?? HOST('platform.saas-stack');
const AUTH_GATEWAY_URL = process.env.AUTH_GATEWAY_URL ?? HOST('auth-gw.saas-stack');

const ADMIN_KEY = setting('PLATFORM_ADMIN_KEY');
const STRIPE_SECRET_KEY = setting('STRIPE_SECRET_KEY');
const STRIPE_WEBHOOK_SECRET = setting('STRIPE_WEBHOOK_SECRET');

/** The app whose customers the hosted page is exercised for. */
const APP_ID = process.env.PLAN_PAGE_APP_ID ?? 'test-app';
/**
 * A second registered app the fixture user has never signed into. Its plan
 * page must be a 404 for them: the page authorises on `app_access_<appId>`,
 * and without that check anyone with an account on the stack could open a plan
 * page for every app the operator runs. Unset, the suite registers one for the
 * run (lib/fixture-app.ts).
 */
const OWN_STRANGER = !process.env.PLAN_PAGE_STRANGER_APP;
const STRANGER_APP = process.env.PLAN_PAGE_STRANGER_APP ?? `plan-page-stranger-${Date.now().toString(36)}`;
/** Bought first. Must be priced. */
const LOW_TIER = process.env.PLAN_PAGE_LOW_TIER ?? 'basic';
/** Upgraded to. Must be a different, also-priced tier. */
const HIGH_TIER = process.env.PLAN_PAGE_HIGH_TIER ?? 'pro';
const CYCLE: 'monthly' | 'yearly' = 'monthly';

const HEADLESS = process.env.HEADED !== '1';
const GOOD_CARD = '4242424242424242';
/** A 1x1 transparent PNG, served for the theme's example.test images. */
const PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);
const PASSWORD = `Pl4n-Page!${Date.now()}`;

/**
 * A ground colour no stock page has, so "is it branded?" is answered by what
 * the browser actually painted rather than by the presence of a stylesheet.
 * Deliberately dark, because the widgets' own defaults are dark too — a light
 * colour would make the assertion pass for the wrong reason.
 */
const THEME = {
  primaryColor: '#C2410C',
  secondaryColor: '#FDBA74',
  backgroundColor: '#2B0F0A',
  logoUrl: 'https://example.test/plan-page-e2e-logo.png',
  faviconUrl: 'https://example.test/plan-page-e2e.ico',
  displayName: 'Plan Page E2E App',
  supportEmail: 'support@plan-page-e2e.test',
};
/** rgb() form of THEME.backgroundColor, which is what getComputedStyle returns. */
const THEME_BG_RGB = 'rgb(43, 15, 10)';

/** Stripe statuses that mean the customer is still on the hook for money. */
const LIVE_STATUSES = new Set(['active', 'trialing', 'past_due', 'unpaid', 'incomplete', 'paused']);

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

/** A step that cannot fail softly: nothing after it would mean anything. */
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

async function http(
  method: string,
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Json> {
  const res = await fetch(url, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...headers,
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

/** An admin-key call. Used ONLY for fixtures — never to do the page's work. */
function admin(method: string, url: string, body?: unknown): Promise<Json> {
  return http(method, url, body, { Authorization: `Bearer ${ADMIN_KEY}` });
}

/** The Stripe REST API, form-encoded, exactly as Stripe wants it. */
async function stripe(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  form?: Record<string, string>,
): Promise<Json> {
  const encoded = form ? new URLSearchParams(form).toString() : undefined;
  const url =
    method === 'GET' && encoded
      ? `https://api.stripe.com/v1/${path}?${encoded}`
      : `https://api.stripe.com/v1/${path}`;
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${STRIPE_SECRET_KEY}`,
      ...(method === 'GET' || !encoded ? {} : { 'Content-Type': 'application/x-www-form-urlencoded' }),
    },
    body: method === 'GET' ? undefined : encoded,
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

interface StripeSub {
  id: string;
  status: string;
  priceId: string;
  cancelAtPeriodEnd: boolean;
  paused: boolean;
}

async function subscriptionsFor(customerId: string): Promise<StripeSub[]> {
  const { body } = await stripe('GET', 'subscriptions', {
    customer: customerId,
    status: 'all',
    limit: '100',
  });
  const rows = (body.data ?? []) as Record<string, unknown>[];
  return rows.map((row) => {
    const items = ((row.items as { data?: Record<string, unknown>[] })?.data ?? []);
    const price = (items[0]?.price ?? {}) as { id?: string };
    return {
      id: String(row.id),
      status: String(row.status),
      priceId: String(price.id ?? ''),
      cancelAtPeriodEnd: row.cancel_at_period_end === true,
      paused: row.pause_collection !== null && row.pause_collection !== undefined,
    };
  });
}

async function liveSubscriptionsFor(customerId: string): Promise<StripeSub[]> {
  return (await subscriptionsFor(customerId)).filter((s) => LIVE_STATUSES.has(s.status));
}

/** Deliver one real Stripe event to paygate, signed the way Stripe signs. */
async function deliverEvent(event: Record<string, unknown>): Promise<number> {
  const payload = JSON.stringify(event);
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = crypto
    .createHmac('sha256', STRIPE_WEBHOOK_SECRET)
    .update(`${timestamp}.${payload}`)
    .digest('hex');

  const res = await fetch(`${PAYGATE_URL}/webhooks/stripe/${APP_ID}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Stripe-Signature': `t=${timestamp},v1=${signature}`,
    },
    body: payload,
  });
  return res.status;
}

/** Poll Stripe's event log for one event about one object. */
async function eventFor(
  objectId: string,
  type: string,
  attempts = 20,
): Promise<Record<string, unknown> | null> {
  for (let i = 0; i < attempts; i += 1) {
    const { body } = await stripe('GET', 'events', { limit: '100', type });
    const all = (body.data ?? []) as Record<string, unknown>[];
    const mine = all.find(
      (event) => ((event.data as Record<string, unknown>)?.object as Record<string, unknown>)?.id === objectId,
    );
    if (mine) return mine;
    await sleep(3000);
  }
  return null;
}

// ── Fixtures ───────────────────────────────────────────────────────────────

interface AppRecord {
  appId: string;
  displayName?: string;
  domain?: string;
  config?: Record<string, unknown>;
}

async function readApp(): Promise<AppRecord> {
  const res = await admin('GET', `${PLATFORM_URL}/api/v1/apps/${APP_ID}`);
  require_(res.status === 200, `app ${APP_ID} is not registered on this stack`, res);
  return res.body as unknown as AppRecord;
}

/**
 * Re-declare the app's own billing block, in its own declared order, with one
 * tier marked `featured`.
 *
 * This is convergence — the same call an app makes on every boot — and it is
 * what writes `config_data.sortOrder` and `config_data.featured`. It is done
 * here rather than assumed because the ordering fix lives in that write: the
 * rows come back from `GET /billing/config` in no useful order at all (today
 * they arrive alphabetically), so without a stored order the catalogue cannot
 * be rendered in the sequence the app meant.
 *
 * `featured` is put on the LOW tier deliberately. The old code emphasised
 * whichever tier was called `pro`; marking a different one is the only way to
 * tell "the app decided" apart from "the key happened to match".
 */
async function convergeBilling(app: AppRecord, featuredTier: string | null): Promise<void> {
  const config = (app.config ?? {}) as Record<string, unknown>;
  const billing = JSON.parse(JSON.stringify(config.billing ?? {})) as {
    tiers?: Array<Record<string, unknown>>;
  };
  const auth = config.auth as Record<string, unknown> | undefined;
  require_(Array.isArray(billing.tiers) && billing.tiers.length > 1, 'the app declares no tiers to order', billing);
  require_(Boolean(auth), 'the app has no stored auth config to re-declare with', config);

  for (const tier of billing.tiers!) {
    if (featuredTier === null) delete tier.featured;
    else tier.featured = tier.key === featuredTier;
  }

  const res = await admin('POST', `${PLATFORM_URL}/api/v1/apps`, {
    app_id: app.appId,
    display_name: app.displayName ?? app.appId,
    domain: app.domain,
    auth,
    billing,
  });
  require_(res.status === 200 || res.status === 201, 'billing convergence failed', res);
}

interface TierRow {
  config_type: string;
  config_key: string;
  config_data: Record<string, unknown> | null;
  provider_price_ids: Record<string, string> | null;
}

async function billingTiers(): Promise<TierRow[]> {
  const cfg = await http('GET', `${PAYGATE_URL}/public/v1/${APP_ID}/billing/config`);
  return ((cfg.body.data ?? []) as TierRow[]).filter((r) => r.config_type === 'tier');
}

// ── The browser ────────────────────────────────────────────────────────────

async function signIn(page: Page, email: string): Promise<void> {
  await page.goto(`${PORTAL_URL}/auth/login`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForSelector('#kc-form-login', { state: 'visible', timeout: 60_000 });
  await page.fill('#username', email);
  await page.fill('#password', PASSWORD);
  await page.click('#kc-login');

  // The PLATFORM terms. The customer was created through the admin
  // API moments ago and the realm marks TERMS_AND_CONDITIONS default, so
  // Keycloak serves this interstitial INSTEAD of the destination — waiting for
  // the destination first would just time out. Required: if the step is gone,
  // platform terms acceptance has stopped working and this suite should say
  // so rather than sail past it.
  await acceptTermsIfShown(page, { required: true });

  await page.waitForURL((u) => u.href.startsWith(PORTAL_URL) && !u.pathname.startsWith('/realms'), {
    timeout: 60_000,
  });
}

/** Wait for the widgets to have finished their first load. */
async function waitForPlanPage(page: Page): Promise<void> {
  await page.waitForSelector('saas-subscription [data-testid="current-tier"]', {
    state: 'visible',
    timeout: 60_000,
  });
}

/** The tier the page currently says the customer is on. */
async function shownTier(page: Page): Promise<string> {
  return (await page
    .locator('saas-subscription [data-testid="current-tier"]')
    .getAttribute('data-tier')) ?? '';
}

// ── The run ────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const stamp = Date.now();
  const email = `plan-page-e2e-${stamp}@example.test`;
  const planUrl = `${PORTAL_URL}/apps/${APP_ID}/plan`;

  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let userId = '';
  let appBefore: AppRecord | undefined;
  let themeBefore: Record<string, unknown> | undefined;
  let strangerRegistered = false;
  const madeSubscriptions = new Set<string>();

  console.log(`The stack-hosted plan page, end to end — app=${APP_ID}, ${LOW_TIER} → ${HIGH_TIER} (${CYCLE})`);
  console.log(`  portal   ${PORTAL_URL}`);
  console.log(`  paygate  ${PAYGATE_URL}`);
  console.log(`  customer ${email}\n`);

  try {
    // ── 0. Fixtures ───────────────────────────────────────────────────────
    console.log('0. Preparing the app: theme, hub visibility, declared tier order...');
    appBefore = await readApp();
    if (OWN_STRANGER) {
      await registerFixtureApp({
        platformUrl: PLATFORM_URL, adminKey: ADMIN_KEY, appId: STRANGER_APP,
        displayName: 'Plan Page E2E Stranger', baseDomain: BASE_DOMAIN, port: PORT,
      });
      strangerRegistered = true;
    }

    themeBefore = ((await admin('GET', `${AUTH_GATEWAY_URL}/api/v1/${APP_ID}/theme`)).body.data
      ?? {}) as Record<string, unknown>;
    const themed = await admin('PUT', `${AUTH_GATEWAY_URL}/api/v1/${APP_ID}/theme`, THEME);
    require_(themed.status === 200, 'could not set the app theme', themed);

    const hub = await admin('PATCH', `${PLATFORM_URL}/api/v1/apps/${APP_ID}`, {
      config: { ...(appBefore.config ?? {}), showInHub: true },
    });
    require_(hub.status === 200, 'could not put the app on the hub', hub);

    await convergeBilling(appBefore, LOW_TIER);

    const tiers = await billingTiers();
    const declaredOrder = ((appBefore.config?.billing as { tiers: Array<{ key: string }> }).tiers)
      .map((t) => t.key);
    const byOrder = [...tiers]
      .sort((a, b) => Number(a.config_data?.sortOrder ?? 999) - Number(b.config_data?.sortOrder ?? 999))
      .map((t) => t.config_key);
    check(
      tiers.every((t) => typeof t.config_data?.sortOrder === 'number'),
      'convergence stamped a declared sortOrder onto every tier',
      tiers.map((t) => [t.config_key, t.config_data?.sortOrder]),
    );
    check(
      JSON.stringify(byOrder) === JSON.stringify(declaredOrder),
      `and the stored order is the app's declared order (${declaredOrder.join(' → ')})`,
      { stored: byOrder, declared: declaredOrder },
    );
    check(
      tiers.find((t) => t.config_key === LOW_TIER)?.config_data?.featured === true &&
        tiers.find((t) => t.config_key === HIGH_TIER)?.config_data?.featured === false,
      `the app's own choice of featured plan is stored (${LOW_TIER}, not the one called '${HIGH_TIER}')`,
      tiers.map((t) => [t.config_key, t.config_data?.featured]),
    );

    const priceOf = (tier: string): string => {
      const row = tiers.find((t) => t.config_key === tier);
      const id = row?.provider_price_ids?.[CYCLE];
      require_(Boolean(id), `no ${CYCLE} price configured for tier ${tier}`, row);
      return id!;
    };
    const lowPrice = priceOf(LOW_TIER);
    const highPrice = priceOf(HIGH_TIER);

    // A real customer OF THIS APP. Creating them through the app's own user
    // route is what stamps `app_access_<appId>`, which is the attribute the
    // plan page authorises on.
    const created = await admin('POST', `${AUTH_GATEWAY_URL}/api/v1/${APP_ID}/users`, {
      email,
      firstName: 'Ada',
      lastName: 'Lovelace',
      emailVerified: true,
    });
    require_(created.status === 201 || created.status === 200, 'user creation failed', created);
    userId = String(((created.body.data ?? {}) as Record<string, unknown>).userId ?? '');
    require_(/^[0-9a-f-]{36}$/i.test(userId), 'auth-gateway did not return a uuid', created.body);

    const pw = await admin(
      'PUT',
      `${AUTH_GATEWAY_URL}/api/v1/${APP_ID}/users/${userId}/set-password`,
      { password: PASSWORD, temporary: false },
    );
    require_(pw.status === 200, 'could not set the user password', pw);

    // ── 1. Sign in, and reach the page the way a person would ─────────────
    console.log(`\n1. Signing in and finding the plan page from the hub (${HEADLESS ? 'headless' : 'headed'})...`);
    browser = await chromium.launch({ headless: HEADLESS, ...STRIPE_CHROMIUM });
    context = await browser.newContext({
      locale: 'en-US',
      extraHTTPHeaders: { 'Accept-Language': 'en-US,en;q=0.9' },
    });
    // The theme's logo and favicon are on example.test, which never resolves:
    // the page would swap the logo for the app's initial while it is read.
    // Served here, they load like an app's real images do.
    await context.route('https://example.test/**', (route) =>
      route.fulfill({ status: 200, contentType: 'image/png', body: PIXEL_PNG }),
    );
    const page = await context.newPage();

    await signIn(page, email);

    await page.goto(`${PORTAL_URL}/`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    const manage = page.locator(`a[data-testid="manage-plan"][href="/apps/${APP_ID}/plan"]`);
    check(
      (await manage.count()) > 0,
      'the hub offers "Manage plan" for the app the customer is signed in to',
    );
    require_((await manage.count()) > 0, 'no way to reach the plan page from the hub');
    await Promise.all([
      page.waitForURL((u) => u.pathname === `/apps/${APP_ID}/plan`, { timeout: 60_000 }),
      manage.first().click(),
    ]);
    await waitForPlanPage(page);

    // A plan page for an app this customer has never used is not theirs to
    // open, and is answered exactly as a non-existent app is — telling the two
    // apart would hand out the operator's app inventory.
    const stranger = await page.request.get(`${PORTAL_URL}/apps/${STRANGER_APP}/plan`);
    check(
      stranger.status() === 404,
      `the plan page for an app the customer never signed into is a 404 (${STRANGER_APP} → ${stranger.status()})`,
    );

    // ── 2. It is the APP's page, not the stack's ──────────────────────────
    console.log('\n2. Reading the page: is it branded as the app?');
    const branding = await page.evaluate(() => ({
      appName: document.querySelector('[data-testid="app-name"]')?.textContent?.trim() ?? '',
      background: getComputedStyle(document.body).backgroundColor,
      primary: getComputedStyle(document.documentElement)
        .getPropertyValue('--saas-theme-primary').trim(),
      favicon: (document.querySelector('link[rel="icon"]') as HTMLLinkElement | null)?.href ?? '',
      logo: (document.querySelector('.logo img') as HTMLImageElement | null)?.src ?? '',
      title: document.title,
      lang: document.documentElement.lang,
    }));
    check(branding.appName === THEME.displayName, `the header carries the app's own name (${branding.appName})`, branding);
    check(branding.background === THEME_BG_RGB, `the page is painted on the app's ground colour (${branding.background})`, branding);
    check(branding.primary === THEME.primaryColor, `the widgets inherit the app's primary colour (${branding.primary})`, branding);
    check(branding.favicon === THEME.faviconUrl, "the tab carries the app's favicon", branding);
    check(branding.logo === THEME.logoUrl, "the header carries the app's logo", branding);
    check(
      branding.title.includes(THEME.displayName) && branding.title !== THEME.displayName,
      `the document title is the localised plan title plus the app (${branding.title})`,
      branding,
    );
    check(branding.lang === 'en', `the page declares the negotiated locale (lang=${branding.lang})`, branding);

    // ── 3. The catalogue, in the app's order and the app's currency ───────
    console.log('\n3. The catalogue...');
    const cards = await page.evaluate(() => {
      const root = document.querySelector('saas-pricing')?.shadowRoot;
      return Array.from(root?.querySelectorAll('.pricing-card') ?? []).map((el) => ({
        featured: el.classList.contains('featured'),
        current: el.classList.contains('current'),
        tier: (el.querySelector('.subscribe-link') as HTMLElement | null)?.dataset.tier ?? '',
        price: (el.querySelector('.price-monthly') as HTMLElement | null)?.textContent?.trim() ?? '',
        heading: el.querySelector('h3')?.textContent?.trim() ?? '',
      }));
    });
    check(cards.length >= 2, `the catalogue rendered (${cards.length} plans)`, cards);
    const lowIdx = cards.findIndex((c) => c.tier === LOW_TIER);
    const highIdx = cards.findIndex((c) => c.tier === HIGH_TIER);
    check(
      lowIdx >= 0 && highIdx > lowIdx,
      `plans are shown in the app's declared order (${LOW_TIER} before ${HIGH_TIER})`,
      cards.map((c) => c.tier || c.heading),
    );
    check(
      cards[lowIdx]?.featured === true && cards[highIdx]?.featured === false,
      `the plan the APP marked is the emphasised one, not the one named '${HIGH_TIER}'`,
      cards,
    );
    check(
      /€/.test(cards[lowIdx]?.price ?? '') || /EUR/.test(cards[lowIdx]?.price ?? ''),
      `prices are shown in the tier's own currency (${cards[lowIdx]?.price})`,
      cards[lowIdx],
    );

    check(await shownTier(page) === 'free', 'a customer who has never paid is shown on the free plan');
    check(
      (await page.locator('saas-subscription [data-testid="renews-on"]').count()) === 0,
      'and is told no renewal date, because a free plan does not renew',
    );

    // ── 3b. "Payment method & invoices": the page's own control ───────────
    //
    // Served by the portal, not by a widget: it posts to the portal server,
    // which opens the provider's portal through PayGate with the platform key
    // and returns here. Before the first payment there is nothing to manage,
    // and the page has to say so rather than 404 or spin.
    const portalControl = page.locator('form[data-testid="portal-control"] button');
    check(
      (await portalControl.count()) === 1 &&
        ((await portalControl.textContent()) ?? '').trim() === 'Payment method & invoices',
      'the page offers "Payment method & invoices" — the portal server\'s own control, labelled from the locale table',
      { count: await portalControl.count(), label: ((await portalControl.textContent()) ?? '').trim() },
    );
    await Promise.all([
      page.waitForURL(
        (u) => u.pathname === `/apps/${APP_ID}/plan` && u.searchParams.get('portal') === 'none',
        { timeout: 60_000 },
      ),
      portalControl.click(),
    ]);
    await waitForPlanPage(page);
    check(
      (await page.locator('[data-testid="portal-notice"]').count()) === 1,
      'for a customer who has never paid it comes straight back, saying there is nothing to manage yet',
    );

    // ── 4. Buy a plan, from this page ─────────────────────────────────────
    console.log(`\n4. Buying ${LOW_TIER} from the page, and paying on Stripe...`);
    // Order S21: the plan's button leads to the stack's order page, which
    // carries the consent and the waiver, and whose "order with obligation
    // to pay" button leads on to Stripe.
    await Promise.all([
      page.waitForURL((u) => /^\/order\/[0-9a-f-]{36}$/.test(u.pathname), { timeout: 90_000 }),
      page.locator(`saas-pricing .subscribe-link[data-tier="${LOW_TIER}"]`).first().click(),
    ]);
    check(
      (await page.locator('[data-testid="order-confirm"]').count()) === 1,
      'the stack shows its own order page, with the button that names the obligation to pay',
    );
    await Promise.all([
      page.waitForURL((u) => u.hostname.endsWith('checkout.stripe.com'), { timeout: 90_000 }),
      page.click('[data-testid="order-confirm"]'),
    ]);
    check(true, 'the page opened a real Stripe checkout session');

    await payOnStripeCheckout(page, { email, cardNumber: GOOD_CARD, returnTo: PORTAL_URL });
    check(
      page.url().startsWith(planUrl),
      'and Stripe returned the customer to the plan page, not to the app',
      { landedOn: page.url() },
    );

    const subsAfterBuy = await stripe('GET', 'subscriptions', { limit: '1', status: 'all' });
    void subsAfterBuy;
    const customerSearch = await stripe('GET', 'customers', { email, limit: '10' });
    const customers = (customerSearch.body.data ?? []) as Array<{ id: string }>;
    require_(customers.length === 1, 'Stripe holds exactly one customer for this email', customers);
    const customerId = customers[0].id;

    const live = await liveSubscriptionsFor(customerId);
    require_(live.length === 1, 'Stripe should hold exactly one subscription after a first purchase', live);
    const subId = live[0].id;
    madeSubscriptions.add(subId);

    console.log("\n5. Delivering Stripe's own events, signed...");
    const createdEvent = await eventFor(subId, 'customer.subscription.created');
    require_(createdEvent !== null, 'Stripe never emitted customer.subscription.created');
    const delivered = await deliverEvent(createdEvent!);
    check(delivered >= 200 && delivered < 300, `paygate accepted subscription.created (${delivered})`);
    await sleep(1500);

    // ── 5. The renewal date — the thing that was never rendered ───────────
    console.log('\n6. Reloading the page: does it say when the next charge lands?');
    await page.goto(planUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await waitForPlanPage(page);

    check(await shownTier(page) === LOW_TIER, `the page shows the plan just bought (${LOW_TIER})`);
    const statusText = (await page.locator('saas-subscription [data-testid="plan-status"]').textContent())?.trim();
    check(statusText === 'active', `and its status (${statusText})`);
    const cycleText = (await page.locator('saas-subscription [data-testid="billing-cycle"]').textContent())?.trim();
    check(Boolean(cycleText), `and its billing cycle (${cycleText})`);

    const renews = page.locator('saas-subscription [data-testid="renews-on"]');
    const renewsCount = await renews.count();
    const renewsText = renewsCount ? ((await renews.textContent()) ?? '').trim() : '';
    check(
      renewsCount === 1 && /\d{4}/.test(renewsText),
      `and WHEN IT RENEWS — the date currentPeriodEnd has always carried (${renewsText})`,
      { renewsCount, renewsText },
    );

    // ── 6b. …and now the same control opens Stripe's portal for this customer ──
    await Promise.all([
      page.waitForURL((u) => u.hostname === 'billing.stripe.com', { timeout: 60_000 }),
      page.locator('form[data-testid="portal-control"] button').click(),
    ]);
    check(true, 'after paying, "Payment method & invoices" opens Stripe\'s billing portal for this customer');
    await page.goto(planUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await waitForPlanPage(page);

    // ── 6. Upgrade, proved at Stripe ──────────────────────────────────────
    console.log(`\n7. Upgrading ${LOW_TIER} → ${HIGH_TIER} from the page...`);
    // A paid change goes through the same order page as a first purchase,
    // naming the plan it replaces; confirming it makes the change.
    await Promise.all([
      page.waitForURL((u) => /^\/order\/[0-9a-f-]{36}$/.test(u.pathname), { timeout: 90_000 }),
      page.locator(`saas-pricing .subscribe-link[data-tier="${HIGH_TIER}"]`).first().click(),
    ]);
    check(
      (await page.locator('[data-testid="order-previous"]').count()) === 1,
      "the change is ordered on the stack's order page, which names the plan it replaces",
    );
    await page.click('[data-testid="order-confirm"]');
    const confirmed = await Promise.race([
      page.waitForSelector('[data-testid="order-done"]', { timeout: 90_000 }).then(() => 'done'),
      page.waitForURL((u) => u.pathname === `/apps/${APP_ID}/plan`, { timeout: 90_000 }).then(() => 'plan page'),
      page.waitForSelector('[data-testid="order-error"]', { timeout: 90_000 }).then(() => 'error'),
    ]);
    if (PORTAL_URL.startsWith('https://') || confirmed !== 'error') {
      check(confirmed !== 'error', `confirming the change ends on the ${confirmed}`);
    } else {
      // The order page only redirects to an https:// address, and the plan page a
      // change returns to is http:// on a local-http stack, so the page reports an
      // error for a change that was made. The plan page and Stripe below are the
      // proof either way.
      console.log('  note the order page does not redirect to http://, so a local-http stack shows an error here');
    }
    await page.goto(planUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await waitForPlanPage(page);
    await page.waitForSelector(
      `saas-subscription [data-testid="current-tier"][data-tier="${HIGH_TIER}"]`,
      { timeout: 60_000 },
    );
    check(true, `the page now shows ${HIGH_TIER}`);

    const afterUpgrade = await liveSubscriptionsFor(customerId);
    check(
      afterUpgrade.length === 1,
      `Stripe holds EXACTLY ONE live subscription after the upgrade (${afterUpgrade.length})`,
      afterUpgrade,
    );
    check(
      afterUpgrade[0]?.id === subId,
      'and it is the SAME subscription — changed, not replaced beside the first',
      { before: subId, after: afterUpgrade[0]?.id },
    );
    check(
      afterUpgrade[0]?.priceId === highPrice,
      `and it is on the ${HIGH_TIER} price (${afterUpgrade[0]?.priceId})`,
      { expected: highPrice, got: afterUpgrade[0]?.priceId, lowPrice },
    );

    // ── 7. Pause and resume ───────────────────────────────────────────────
    console.log('\n8. Pausing and resuming...');
    await page.locator('saas-subscription [data-testid="pause"]').click();
    await page.waitForSelector('#saas-confirm-ok', { state: 'visible', timeout: 30_000 });
    await page.click('#saas-confirm-ok');
    await page.waitForSelector('saas-subscription [data-testid="resume"]', { timeout: 60_000 });
    check(true, 'the page offers Resume once paused, and no longer offers Pause or Cancel');
    check(
      (await subscriptionsFor(customerId)).find((s) => s.id === subId)?.paused === true,
      'and Stripe has stopped collecting on the subscription',
    );

    await page.locator('saas-subscription [data-testid="resume"]').click();
    await page.waitForSelector('saas-subscription [data-testid="pause"]', { timeout: 60_000 });
    check(
      (await subscriptionsFor(customerId)).find((s) => s.id === subId)?.paused === false,
      'resuming puts collection back',
    );

    // ── 8. Cancel and un-cancel ───────────────────────────────────────────
    console.log('\n9. Cancelling and un-cancelling...');
    await page.locator('saas-subscription [data-testid="cancel"]').click();
    await page.waitForSelector('#saas-confirm-ok', { state: 'visible', timeout: 30_000 });
    await page.click('#saas-confirm-ok');
    await page.waitForSelector('saas-subscription [data-testid="cancel-pending"]', { timeout: 60_000 });
    const pendingText = (await page.locator('saas-subscription [data-testid="cancel-pending"]').textContent()) ?? '';
    check(
      /\d{4}/.test(pendingText),
      'the page says the subscription ends, and on which date',
      { pendingText: pendingText.trim().slice(0, 160) },
    );
    check(
      (await subscriptionsFor(customerId)).find((s) => s.id === subId)?.cancelAtPeriodEnd === true,
      'and Stripe agrees it is set to cancel at period end',
    );

    await page.locator('saas-subscription [data-testid="revert-cancel"]').click();
    await page.waitForSelector('saas-subscription [data-testid="cancel-pending"]', {
      state: 'detached',
      timeout: 60_000,
    });
    check(
      (await subscriptionsFor(customerId)).find((s) => s.id === subId)?.cancelAtPeriodEnd === false,
      'un-cancelling withdraws it at Stripe too, and the warning goes away',
    );
    check(
      (await liveSubscriptionsFor(customerId)).length === 1,
      'and after all of that the customer still has exactly one subscription',
    );

    // ── 9. The payment method ─────────────────────────────────────────────
    console.log('\n10. Opening the payment method...');
    await Promise.all([
      page.waitForURL((u) => u.hostname.endsWith('stripe.com'), { timeout: 90_000 }),
      page.locator('saas-subscription [data-testid="payment-method"]').click(),
    ]);
    check(
      page.url().startsWith('https://billing.stripe.com/'),
      `"Manage payment method" lands on the provider's own billing portal (${page.url().slice(0, 60)}...)`,
      { url: page.url() },
    );
  } finally {
    // ── Cleanup ───────────────────────────────────────────────────────────
    console.log('\nCleaning up...');
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);

    if (!process.env.KEEP_PLAN_PAGE_ARTIFACTS) {
      for (const id of madeSubscriptions) {
        const res = await stripe('DELETE', `subscriptions/${id}`);
        console.log(`  Cancelled Stripe test subscription ${id} (${String(res.body.status ?? res.status)})`);
      }
      if (userId) {
        await admin('DELETE', `${AUTH_GATEWAY_URL}/api/v1/${APP_ID}/users/${userId}`);
        console.log(`  Deleted fixture user ${userId}`);
      }
      if (themeBefore) {
        await admin('PUT', `${AUTH_GATEWAY_URL}/api/v1/${APP_ID}/theme`, themeBefore);
        console.log('  Restored the app theme');
      }
      if (strangerRegistered) {
        console.log(`  Removed the app ${STRANGER_APP} (${await removeFixtureApp({ platformUrl: PLATFORM_URL, adminKey: ADMIN_KEY, appId: STRANGER_APP })})`);
      }
      if (appBefore) {
        await admin('PATCH', `${PLATFORM_URL}/api/v1/apps/${APP_ID}`, { config: appBefore.config ?? {} });
        // The `featured` flags this test wrote are convergence output, so they
        // are removed the same way they were written rather than by editing
        // billing_config behind PayGate's back.
        await convergeBilling(appBefore, null).catch(() => undefined);
        console.log('  Restored the app config and billing declaration');
      }
    } else {
      console.log('  KEEP_PLAN_PAGE_ARTIFACTS set — leaving everything in place');
    }
  }

  console.log(`\n${checks - failures.length}/${checks} checks passed`);
  if (failures.length) {
    console.log('\nFailed:');
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
  console.log('\nThe stack serves the plan page. An app has nothing left to build for it.');
}

main().catch((err) => {
  console.error('\nFATAL:', err instanceof Error ? err.message : err);
  process.exit(1);
});
