/**
 * End-to-end proof that upgrading a plan does NOT create a second
 * subscription.
 *
 *   npm run test:plan-change
 *
 * The defect this exists to keep dead: the widget's Upgrade and Downgrade
 * buttons started a FRESH checkout. Checkout creates a new subscription, and
 * `customerId: undefined` made Stripe mint a new CUSTOMER for it too — so one
 * person who upgraded ended up as two Stripe customers carrying the same
 * email, with two active subscriptions billing in parallel, and the stack's
 * `(appId, userId)` row remembered only the newer one. The older subscription
 * billed forever with nothing anywhere pointing at it.
 *
 * Every assertion here is made against Stripe itself, in test mode, not
 * against the stack's own idea of what it did — the stack's idea of it was
 * exactly what was wrong.
 *
 * What it walks, in order:
 *
 *   1. A real Keycloak user, and a real browser-shaped ACCESS TOKEN for them
 *      (direct grant on the app's own OIDC client, so `azp` is `<appId>-app`
 *      and the token is indistinguishable from one a signed-in browser holds).
 *      Everything after this uses ONLY that token — no admin key, no API key —
 *      because the whole defect lived in the fact that the correct route was
 *      unreachable from a browser.
 *   2. A first purchase through `POST /public/v1/:appId/checkout`, paid on
 *      Stripe's hosted page in Chromium, with Stripe's own events delivered
 *      back signed.
 *   3. **The upgrade**, through the route the widget now calls:
 *      `POST /public/v1/:appId/subscription/change`. Then the proof —
 *      Stripe holds EXACTLY ONE non-terminal subscription for that customer,
 *      it is on the new tier's price, its id is the SAME id as before (the
 *      subscription was changed, not replaced), and the local row agrees.
 *   4. The downgrade direction, asserted the same way.
 *   5. A second checkout for the same user reuses the stored Stripe customer
 *      instead of minting another one.
 *   6. The webhook backstop: a real second subscription is created directly at
 *      Stripe, and its real `customer.subscription.created` event is
 *      delivered. The handler must cancel the subscription it displaces, so
 *      even a double-subscribe that gets past every other guard leaves the
 *      customer paying once.
 *
 * Needs: the dev stack up (`docker_compose_pkg_dev`, and locally the
 * `docker-compose.local-http.yml` overlay — without its `AUTH_TOKEN_ISSUER`
 * line paygate refuses every browser token and none of this can run),
 * `BILLING_PROVIDER=stripe` with test keys, and `npx playwright install
 * chromium` once.
 */

import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';

import { acceptPlatformTerms } from './lib/platform-terms.js';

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

const PAYGATE_URL = process.env.PAYGATE_URL ?? HOST('paygate.saas-stack');
const PLATFORM_URL = process.env.PLATFORM_URL ?? HOST('platform.saas-stack');
const AUTH_GATEWAY_URL = process.env.AUTH_GATEWAY_URL ?? HOST('auth-gw.saas-stack');
const KEYCLOAK_URL = process.env.KEYCLOAK_URL ?? `http://auth.${BASE_DOMAIN}:${PORT}`;
const REALM = process.env.KEYCLOAK_REALM ?? 'saas-stack';
const APP_URL = process.env.CHECKOUT_RETURN_URL ?? HOST('test-app.saas-stack');

const ADMIN_KEY = setting('PLATFORM_ADMIN_KEY');
const STRIPE_SECRET_KEY = setting('STRIPE_SECRET_KEY');
const STRIPE_WEBHOOK_SECRET = setting('STRIPE_WEBHOOK_SECRET');

const APP_ID = process.env.CHECKOUT_APP_ID ?? 'example';
/** The tier bought first, and the one a downgrade comes back to. */
const LOW_TIER = process.env.PLAN_CHANGE_LOW_TIER ?? 'pro';
/** The tier upgraded to. Must be a different, also-priced tier. */
const HIGH_TIER = process.env.PLAN_CHANGE_HIGH_TIER ?? 'studio';
const CYCLE: 'monthly' | 'yearly' = 'monthly';
const HEADLESS = process.env.HEADED !== '1';

const GOOD_CARD = '4242424242424242';

const SUCCESS_URL = `${APP_URL}/?checkout=success`;
const CANCEL_URL = `${APP_URL}/?checkout=cancel`;

/**
 * Stripe statuses that mean the customer is still on the hook for money.
 * `canceled` and `incomplete_expired` are terminal; everything else either
 * bills now or is expected to.
 */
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

/** An admin-key call — used ONLY to provision the fixture user. */
function admin(method: string, url: string, body?: unknown): Promise<Json> {
  return http(method, url, body, { Authorization: `Bearer ${ADMIN_KEY}` });
}

/**
 * A call made exactly as the widget makes it: a user access token and nothing
 * else. If a route needs more than this, a browser cannot reach it — which is
 * the whole reason the plan-change route did not exist.
 */
function asUser(method: string, path: string, token: string, body?: unknown): Promise<Json> {
  return http(method, `${PAYGATE_URL}${path}`, body, { Authorization: `Bearer ${token}` });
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
}

/** Every subscription Stripe holds for this customer, terminal ones included. */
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
    return { id: String(row.id), status: String(row.status), priceId: String(price.id ?? '') };
  });
}

async function liveSubscriptionsFor(customerId: string): Promise<StripeSub[]> {
  return (await subscriptionsFor(customerId)).filter((s) => LIVE_STATUSES.has(s.status));
}

/**
 * Deliver one real Stripe event to paygate, signed the way Stripe signs.
 *
 * `t=<unix>,v1=<hmac-sha256 of "<t>.<body>">`, over the EXACT bytes posted —
 * which is why the body is serialised once and both signed and sent.
 */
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

// ── A real, browser-shaped user token ──────────────────────────────────────

/**
 * The app's own OIDC client secret.
 *
 * paygate accepts a user token only when `azp` is `<appId>-app` — the app's
 * own confidential client — so a token minted under any other client is not a
 * substitute for the real thing. Onboarding is convergent, and the
 * auth-gateway's tenant call returns the client it converged, so asking it to
 * converge the client to the shape it is already in both yields the secret and
 * changes nothing.
 *
 * Deliberately NOT platform-api's `POST /api/v1/apps`: that also rewrites the
 * app's stored config, and a block the call omits is dropped.
 */
async function appClient(): Promise<{ secret: string; redirectUri: string }> {
  const app = await admin('GET', `${PLATFORM_URL}/api/v1/apps/${APP_ID}`);
  require_(app.status === 200, 'could not read the app record', app);
  const config = (app.body.config ?? {}) as { auth?: { redirectUris?: string[]; webOrigins?: string[] } };
  const redirectUris = config.auth?.redirectUris ?? [];
  require_(redirectUris.length > 0, 'the app declares no redirect URIs', config);

  const converged = await admin('POST', `${AUTH_GATEWAY_URL}/internal/tenants`, {
    tenantId: APP_ID,
    displayName: String(app.body.displayName ?? APP_ID),
    domain: app.body.domain,
    client: {
      clientId: `${APP_ID}-app`,
      name: `${String(app.body.displayName ?? APP_ID)} Application`,
      redirectUris,
      webOrigins: config.auth?.webOrigins,
    },
  });
  require_(converged.status >= 200 && converged.status < 300, 'tenant convergence failed', converged);
  const secret = (converged.body.client as { secret?: string } | undefined)?.secret;
  require_(Boolean(secret), 'auth-gateway did not return the app client secret', converged.body);
  // The redirect URI comes back too, because the platform terms step below has
  // to start a real authorization-code round trip and Keycloak checks it.
  return { secret: secret!, redirectUri: redirectUris[0] };
}

/** Direct grant on the app's own client: the token a signed-in browser holds. */
async function userAccessToken(
  clientSecret: string,
  username: string,
  password: string,
): Promise<string> {
  const res = await fetch(`${KEYCLOAK_URL}/realms/${REALM}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: `${APP_ID}-app`,
      client_secret: clientSecret,
      username,
      password,
      scope: 'openid email profile',
    }).toString(),
  });
  const body = (await res.json()) as { access_token?: string };
  require_(res.ok && Boolean(body.access_token), 'could not mint a user token', body);
  return body.access_token!;
}

// ── Stripe's hosted checkout, in a real browser ────────────────────────────

/**
 * Fill in Stripe's page and submit it. Everything here is Stripe's DOM, so it
 * is addressed by the stable input ids Stripe's own docs use, and the context
 * is pinned to en-US because Stripe renders in the browser's language.
 */
async function payOnStripe(browser: Browser, checkoutUrl: string, email: string): Promise<string> {
  const context = await browser.newContext({
    locale: 'en-US',
    extraHTTPHeaders: { 'Accept-Language': 'en-US,en;q=0.9' },
  });
  const page: Page = await context.newPage();

  try {
    await page.goto(checkoutUrl, { waitUntil: 'load', timeout: 90_000 });

    // Order S21: the stack's order page comes first ("order with obligation
    // to pay"); its button is what leads on to Stripe's payment page.
    if (/\/order\/[0-9a-f-]{36}$/.test(new URL(page.url()).pathname)) {
      await Promise.all([
        page.waitForURL((u) => u.hostname.endsWith('checkout.stripe.com'), { timeout: 90_000 }),
        page.click('[data-testid="order-confirm"]'),
      ]);
    }

    // The widget passes `customer_email` as a prefill, and a session that
    // already knows the email renders it as read-only text with NO `#email`
    // input at all. So wait for whichever of the two the page actually has,
    // and only type an email when there is somewhere to type it.
    await page.waitForSelector('#email, #cardNumber, #payment-method-accordion-item-title-card', {
      state: 'visible',
      timeout: 90_000,
    });
    const emailInput = page.locator('#email');
    if ((await emailInput.count()) > 0 && (await emailInput.first().isVisible())) {
      await emailInput.first().fill(email);
    }

    const cardTab = page.locator('#payment-method-accordion-item-title-card');
    if ((await cardTab.count()) > 0) await cardTab.first().click({ force: true });

    await page.waitForSelector('#cardNumber', { state: 'visible', timeout: 60_000 });
    await page.fill('#cardNumber', GOOD_CARD);
    await page.fill('#cardExpiry', '12/34');
    await page.fill('#cardCvc', '123');
    await page.fill('#billingName', 'Ada Lovelace');

    // A required billing address, then the one consent checkbox — never the
    // "purchasing as a business" or Link boxes beside it.
    const country = page.locator('#billingCountry');
    if ((await country.count()) > 0) await country.selectOption('AT').catch(() => undefined);
    for (const [selector, value] of [
      ['#billingAddressLine1', 'Musterstraße 1'],
      ['#billingLocality', 'Wien'],
      ['#billingPostalCode', '1010'],
    ] as const) {
      const field = page.locator(selector);
      if ((await field.count()) > 0 && (await field.first().isVisible())) await field.first().fill(value);
    }
    const consent = page.locator('#termsOfServiceConsentCheckbox');
    if ((await consent.count()) > 0 && (await consent.first().isVisible())) await consent.first().check();

    await page.locator('button[type="submit"]').first().click();
    await page
      .waitForURL((url) => url.href.startsWith(APP_URL), { timeout: 120_000 })
      .catch(() => undefined);

    return page.url();
  } finally {
    await context.close();
  }
}

// ── The run ────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const stamp = Date.now();
  const email = `plan-change-e2e-${stamp}@example.test`;
  const password = `Pl4n-Change!${stamp}`;
  let browser: Browser | undefined;
  const madeSubscriptions = new Set<string>();

  console.log(`Plan-change end-to-end, app=${APP_ID} ${LOW_TIER} → ${HIGH_TIER} → ${LOW_TIER} (${CYCLE})`);
  console.log(`  paygate  ${PAYGATE_URL}`);
  console.log(`  customer ${email}\n`);

  try {
    // ── 1. A customer, and the token a browser would hold for them ────────
    console.log('1. Minting a real user and a real browser access token...');
    const { secret: clientSecret, redirectUri } = await appClient();

    const created = await admin('POST', `${AUTH_GATEWAY_URL}/api/v1/${APP_ID}/users`, {
      email,
      firstName: 'Ada',
      lastName: 'Lovelace',
      emailVerified: true,
    });
    require_(created.status === 201 || created.status === 200, 'user creation failed', created);
    const userId = String(((created.body.data ?? {}) as Record<string, unknown>).userId ?? '');
    require_(/^[0-9a-f-]{36}$/i.test(userId), 'auth-gateway did not return a uuid', created.body);

    const pw = await admin(
      'PUT',
      `${AUTH_GATEWAY_URL}/api/v1/${APP_ID}/users/${userId}/set-password`,
      { password, temporary: false },
    );
    require_(pw.status === 200, 'could not set the user password', pw);

    // THE PLATFORM TERMS COME FIRST, AND THEY HAVE TO.
    //
    // The realm's TERMS_AND_CONDITIONS required action is enabled and default,
    // so Keycloak stamps it on this user at creation, and it refuses to mint a
    // token for a user with a pending required action:
    //
    //   {"error":"invalid_grant","error_description":"Account is not fully set up"}
    //
    // A direct grant here stands in for the token a signed-in browser holds,
    // and a browser cannot reach that state without accepting the terms, so
    // the suite accepts them the same way — a real sign-in over Keycloak's own
    // login and required-action endpoints, no admin API shortcut.
    const terms = await acceptPlatformTerms({
      keycloakUrl: KEYCLOAK_URL,
      realm: REALM,
      clientId: `${APP_ID}-app`,
      redirectUri,
      username: email,
      password,
      // Through the GATEWAY'''s authorization endpoint, which is where the
      // consent gate lives. Keycloak'''s own endpoint would sign the user in
      // without ever showing it -- the documented bypass, and not what this
      // suite means to exercise.
      gatewayUrl: AUTH_GATEWAY_URL,
      appId: APP_ID,
    });
    check(
      terms === 'accepted',
      'the customer accepted the platform terms before a token could be minted',
      { outcome: terms },
    );

    const token = await userAccessToken(clientSecret, email, password);
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as Record<string, unknown>;
    check(
      claims.azp === `${APP_ID}-app` && claims.typ === 'Bearer' && claims.sub === userId,
      `the token is a real access token for this user on the app's own client (azp=${String(claims.azp)})`,
      { azp: claims.azp, typ: claims.typ },
    );

    // Everything from here uses ONLY that token. If any of it 401s, the route
    // is not reachable from a browser and the defect is back.
    const readSub = await asUser('GET', `/public/v1/${APP_ID}/subscription`, token);
    check(
      readSub.status === 200,
      `paygate accepts the browser token on /public/v1 (${readSub.status})`,
      readSub.body,
    );
    require_(
      readSub.status === 200,
      'the browser token was refused — check AUTH_TOKEN_ISSUER in the local-http overlay',
      readSub.body,
    );

    // ── 2. Prices, straight from the app's own public billing config ──────
    const cfg = await http('GET', `${PAYGATE_URL}/public/v1/${APP_ID}/billing/config`);
    const tiers = (cfg.body.data ?? []) as Array<{
      config_type: string;
      config_key: string;
      provider_price_ids: Record<string, string> | null;
    }>;
    const priceOf = (tier: string): string => {
      const row = tiers.find((t) => t.config_type === 'tier' && t.config_key === tier);
      const id = row?.provider_price_ids?.[CYCLE];
      require_(Boolean(id), `no ${CYCLE} price configured for tier ${tier}`, row);
      return id!;
    };
    const lowPrice = priceOf(LOW_TIER);
    const highPrice = priceOf(HIGH_TIER);

    // ── 3. The FIRST purchase, through the widget's checkout route ────────
    console.log(`\n2. Buying ${LOW_TIER} through POST /public/v1/${APP_ID}/checkout...`);
    const checkout = await asUser('POST', `/public/v1/${APP_ID}/checkout`, token, {
      type: 'subscription',
      items: [{ price_id: lowPrice, quantity: 1 }],
      customer_email: email,
      success_url: SUCCESS_URL,
      cancel_url: CANCEL_URL,
      metadata: { tier: LOW_TIER, billing_cycle: CYCLE },
    });
    require_(checkout.status === 201, 'checkout was not created', checkout);
    const session = (checkout.body.data ?? {}) as Record<string, unknown>;
    const sessionId = String(session.checkoutId ?? '');
    const checkoutUrl = String(session.checkoutUrl ?? '');
    check(
      sessionId.startsWith('cs_test_') && (checkoutUrl.startsWith('https://checkout.stripe.com/') || /\/order\/[0-9a-f-]{36}$/.test(checkoutUrl)),
      `a real Stripe test checkout session — ${sessionId}`,
      session,
    );

    console.log(`\n3. Paying on Stripe's hosted page (${HEADLESS ? 'headless' : 'headed'})...`);
    browser = await chromium.launch({ headless: HEADLESS });
    const landedOn = await payOnStripe(browser, checkoutUrl, email);
    console.log(`   landed on ${landedOn.slice(0, 120)}`);
    require_(landedOn.startsWith(APP_URL), 'the payment did not complete', { landedOn });

    const fetched = await stripe('GET', `checkout/sessions/${sessionId}`);
    const customerId = String(fetched.body.customer ?? '');
    const firstSubId = String(fetched.body.subscription ?? '');
    madeSubscriptions.add(firstSubId);
    require_(Boolean(customerId && firstSubId), 'Stripe did not attach a customer + subscription', fetched.body);
    check(true, `Stripe billed customer ${customerId} for subscription ${firstSubId}`);

    console.log('\n4. Delivering Stripe\'s own events, signed...');
    const createdEvent = await eventFor(firstSubId, 'customer.subscription.created');
    require_(createdEvent !== null, 'Stripe never emitted customer.subscription.created');
    const status = await deliverEvent(createdEvent!);
    check(status >= 200 && status < 300, `paygate accepted subscription.created (${status})`);

    await sleep(1500);
    const afterBuy = (await asUser('GET', `/public/v1/${APP_ID}/subscription`, token)).body.data as Record<string, unknown>;
    check(
      afterBuy.tier === LOW_TIER && afterBuy.providerSubscriptionId === firstSubId,
      `paygate holds the ${LOW_TIER} subscription it just sold`,
      afterBuy,
    );
    check(
      afterBuy.providerCustomerId === customerId,
      'and it recorded the Stripe customer, which is what lets a later checkout reuse it',
      afterBuy,
    );

    // ── 4. THE UPGRADE — the route the widget now calls ───────────────────
    console.log(`\n5. Upgrading ${LOW_TIER} → ${HIGH_TIER} through POST /public/v1/${APP_ID}/subscription/change...`);
    // The invoice the subscription is on before the change. The default
    // proration (`prorated_immediately`) must bill the difference NOW, which
    // on Stripe is a new invoice; `at_next_billing` (below) must not.
    const latestInvoice = async (): Promise<string> =>
      String((await stripe('GET', `subscriptions/${firstSubId}`)).body.latest_invoice ?? '');
    const invoiceBeforeUpgrade = await latestInvoice();
    const upgrade = await asUser('POST', `/public/v1/${APP_ID}/subscription/change`, token, {
      tier: HIGH_TIER,
      billing_cycle: CYCLE,
    });
    check(
      upgrade.status === 200,
      `the plan-change route answered a browser token (${upgrade.status}) — before this fix it did not exist`,
      upgrade.body,
    );
    require_(upgrade.status === 200, 'the upgrade failed, so nothing after it means anything', upgrade.body);

    const upgraded = (upgrade.body.data ?? {}) as Record<string, unknown>;
    check(upgraded.tier === HIGH_TIER, `the local row is on ${HIGH_TIER}`, upgraded);

    // THE PROOF.
    await sleep(2000);
    const afterUpgrade = await liveSubscriptionsFor(customerId);
    for (const s of afterUpgrade) madeSubscriptions.add(s.id);
    check(
      afterUpgrade.length === 1,
      `Stripe holds EXACTLY ONE live subscription for this customer after the upgrade (found ${afterUpgrade.length})`,
      afterUpgrade,
    );
    check(
      afterUpgrade[0]?.id === firstSubId,
      'it is the SAME subscription, changed in place — not a second one beside the first',
      { before: firstSubId, after: afterUpgrade[0]?.id },
    );
    check(
      afterUpgrade[0]?.priceId === highPrice,
      `and it is now on the ${HIGH_TIER} price (${highPrice})`,
      afterUpgrade[0],
    );
    check(
      upgraded.providerSubscriptionId === afterUpgrade[0]?.id,
      "the local row's providerSubscriptionId is that same live subscription",
      { local: upgraded.providerSubscriptionId, stripe: afterUpgrade[0]?.id },
    );
    const invoiceAfterUpgrade = await latestInvoice();
    check(
      invoiceAfterUpgrade !== '' && invoiceAfterUpgrade !== invoiceBeforeUpgrade,
      'the default proration (prorated_immediately) billed the difference now — Stripe raised a new invoice',
      { before: invoiceBeforeUpgrade, after: invoiceAfterUpgrade },
    );

    // One customer, not N. The second half of the defect.
    const customers = await stripe('GET', 'customers', { email, limit: '100' });
    const customerIds = ((customers.body.data ?? []) as Record<string, unknown>[]).map((c) => String(c.id));
    check(
      customerIds.length === 1 && customerIds[0] === customerId,
      `Stripe knows this email as exactly ONE customer (found ${customerIds.length})`,
      customerIds,
    );

    // ── 5. The downgrade direction ────────────────────────────────────────
    console.log(`\n6. Downgrading ${HIGH_TIER} → ${LOW_TIER} through the same route...`);
    // `proration` is HONOURED, not merely accepted: `at_next_billing` changes
    // the plan now and puts the prorated credit on the next invoice instead
    // of raising one — Stripe `create_prorations`.
    const invoiceBeforeDowngrade = await latestInvoice();
    const downgrade = await asUser('POST', `/public/v1/${APP_ID}/subscription/change`, token, {
      tier: LOW_TIER,
      billing_cycle: CYCLE,
      proration: 'at_next_billing',
    });
    check(downgrade.status === 200, `the downgrade was accepted (${downgrade.status})`, downgrade.body);
    const downgraded = (downgrade.body.data ?? {}) as Record<string, unknown>;
    check(downgraded.tier === LOW_TIER, `the local row is back on ${LOW_TIER}`, downgraded);

    await sleep(2000);
    const afterDowngrade = await liveSubscriptionsFor(customerId);
    for (const s of afterDowngrade) madeSubscriptions.add(s.id);
    check(
      afterDowngrade.length === 1,
      `Stripe still holds EXACTLY ONE live subscription after the downgrade (found ${afterDowngrade.length})`,
      afterDowngrade,
    );
    check(
      afterDowngrade[0]?.id === firstSubId && afterDowngrade[0]?.priceId === lowPrice,
      `it is the same subscription, now on the ${LOW_TIER} price — the downgrade took effect immediately`,
      afterDowngrade[0],
    );
    const invoiceAfterDowngrade = await latestInvoice();
    check(
      invoiceAfterDowngrade === invoiceBeforeDowngrade,
      'proration=at_next_billing raised NO invoice now',
      { before: invoiceBeforeDowngrade, after: invoiceAfterDowngrade },
    );
    const pending = await stripe('GET', 'invoiceitems', { customer: customerId, pending: 'true', limit: '10' });
    const pendingItems = (pending.body.data ?? []) as Array<{ amount?: number }>;
    check(
      pendingItems.length > 0 && pendingItems.some((i) => (i.amount ?? 0) < 0),
      `and left the prorated credit as pending invoice items for the next invoice (${pendingItems.length})`,
      pendingItems,
    );

    // ── 6. A returning customer is not a new customer ─────────────────────
    console.log('\n7. A second checkout for the same user...');
    const second = await asUser('POST', `/public/v1/${APP_ID}/checkout`, token, {
      type: 'subscription',
      items: [{ price_id: highPrice, quantity: 1 }],
      customer_email: email,
      success_url: SUCCESS_URL,
      cancel_url: CANCEL_URL,
      metadata: { tier: HIGH_TIER, billing_cycle: CYCLE },
    });
    require_(second.status === 201, 'the second checkout was not created', second);
    const secondId = String(((second.body.data ?? {}) as Record<string, unknown>).checkoutId ?? '');
    const secondSession = await stripe('GET', `checkout/sessions/${secondId}`);
    check(
      String(secondSession.body.customer ?? '') === customerId,
      'the session is opened AGAINST THE STORED CUSTOMER, not a freshly minted one',
      { expected: customerId, got: secondSession.body.customer },
    );
    // Nothing is paid on it; close it so it cannot be.
    await stripe('POST', `checkout/sessions/${secondId}/expire`);

    // ── 7. The webhook backstop ───────────────────────────────────────────
    //
    // Everything above closes the door the widget walked through. This proves
    // the last line of defence: if a second subscription is created ANYWAY, by
    // any path, the `subscription.created` handler must cancel the one it
    // displaces rather than silently forgetting it.
    console.log('\n8. The webhook backstop: a second subscription arriving out of nowhere...');
    // Checkout attaches the card to the SUBSCRIPTION, not to the customer's
    // invoice settings, so a subscription created straight through the API has
    // to be told which card to charge or Stripe refuses it outright.
    const cards = await stripe('GET', `customers/${customerId}/payment_methods`, { type: 'card' });
    const cardId = String(((cards.body.data ?? []) as Record<string, unknown>[])[0]?.id ?? '');
    require_(Boolean(cardId), 'the customer has no card to charge a second subscription to', cards.body);

    const rogue = await stripe('POST', 'subscriptions', {
      customer: customerId,
      'items[0][price]': highPrice,
      default_payment_method: cardId,
      'metadata[app_id]': APP_ID,
      'metadata[user_id]': userId,
    });
    require_(rogue.status === 200, 'could not create the second subscription at Stripe', rogue.body);
    const rogueId = String(rogue.body.id ?? '');
    madeSubscriptions.add(rogueId);
    check(rogueId !== firstSubId, `a second live subscription now exists at Stripe — ${rogueId}`);

    const twoLive = await liveSubscriptionsFor(customerId);
    check(
      twoLive.length === 2,
      `the customer really is double-subscribed before the webhook arrives (${twoLive.length})`,
      twoLive,
    );

    const rogueEvent = await eventFor(rogueId, 'customer.subscription.created');
    require_(rogueEvent !== null, 'Stripe never emitted an event for the second subscription');
    const rogueStatus = await deliverEvent(rogueEvent!);
    check(
      rogueStatus >= 200 && rogueStatus < 300,
      `paygate processed the second subscription.created without failing (${rogueStatus})`,
    );

    await sleep(3000);
    const afterGuard = await liveSubscriptionsFor(customerId);
    check(
      afterGuard.length === 1,
      `the guard left EXACTLY ONE live subscription (found ${afterGuard.length})`,
      afterGuard,
    );
    check(
      afterGuard[0]?.id === rogueId,
      'the survivor is the NEW subscription — the displaced one was cancelled, not the incoming one',
      { kept: afterGuard[0]?.id, expected: rogueId },
    );
    const displaced = (await subscriptionsFor(customerId)).find((s) => s.id === firstSubId);
    check(
      displaced?.status === 'canceled',
      `the displaced subscription ${firstSubId} is cancelled at Stripe (${displaced?.status})`,
      displaced,
    );

    // ── 8. The shipped widget really calls the new route ──────────────────
    //
    // The assertions above prove the ROUTE behaves. This proves the widget
    // bundle a browser actually downloads is the thing that calls it — the
    // defect was never in the route, it was in which route the button chose.
    console.log('\n9. The widget bundle paygate serves...');
    const bundle = await fetch(`${PAYGATE_URL}/static/saas-stack-widgets.js`);
    const js = bundle.ok ? await bundle.text() : '';
    check(
      js.includes('/subscription/change'),
      'the served widget bundle contains the plan-change call',
      { status: bundle.status, bytes: js.length },
    );
    check(
      js.includes('providerSubscriptionId'),
      'and it decides on providerSubscriptionId, so a subscribed customer cannot be sent to checkout',
    );
  } finally {
    await browser?.close();

    // Test mode still bills on Stripe's clock. Nothing this run created may
    // be left running, whether it was meant to survive or not.
    if (!process.env.KEEP_CHECKOUT_ARTIFACTS) {
      for (const id of madeSubscriptions) {
        if (!id) continue;
        const res = await stripe('DELETE', `subscriptions/${id}`);
        console.log(`\nCancelled Stripe test subscription ${id} (${res.status}).`);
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
