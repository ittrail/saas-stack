/**
 * End-to-end proof that a paying customer can actually buy a tier.
 *
 *   npm run test:checkout
 *
 * Everything else in this repo can be exercised by calling an API. The one
 * path that cannot is the only one a customer ever walks: Stripe's HOSTED
 * checkout page. It is Stripe's HTML, not ours, so the only honest way to
 * cover it is to open it in a browser and type a card into it. This does
 * that, with Playwright and Chromium, against the running dev stack and a
 * real Stripe TEST-mode account.
 *
 * The chain it proves, end to end and in order:
 *
 *   1. auth-gateway mints a real Keycloak user with a full profile. In
 *      shared-realm mode it also stamps `app_access_<appId>`, which is what
 *      later lets paygate resolve the licence holder — see § "unreachable
 *      recipient" in the mail test for what happens when it cannot.
 *   2. paygate turns a TIER NAME into a Stripe Checkout Session.
 *   3. **A browser pays.** Chromium loads that `cs_test_…` URL, fills in
 *      4242 4242 4242 4242 and submits, and must land on `success_url`.
 *   4. The events Stripe really emitted are fetched from the Stripe API and
 *      delivered to paygate, signed with `STRIPE_WEBHOOK_SECRET`. Stripe
 *      cannot reach localhost and there is no Stripe CLI here, so the
 *      delivery hop is ours; the payloads and the signature check are not.
 *   5. paygate holds an ACTIVE subscription with a real period end.
 *   6. A licence was issued for that user, with the plan's entitlements, and
 *      it verifies against the stack's own trusted roots with the stack's own
 *      `verifyLicense`.
 *   7. `subscription.started` and `license.issued` are in MailHog, multipart,
 *      both parts non-empty.
 *
 * Then, optionally (`SKIP_DECLINE=1` to turn it off), the same browser flow
 * with Stripe's declining test card, which must NOT produce a subscription.
 *
 * Needs: the dev stack up (`docker_compose_pkg_dev`), `BILLING_PROVIDER=stripe`
 * with test keys, and `npx playwright install chromium` once. Credentials are
 * read from the environment, falling back to `docker_compose_pkg_dev/.env`.
 */

import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';
import { generateEd25519Keypair, verifyLicense } from '@saas-stack/shared';

import { queryPlatformDb } from './lib/platform-db.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// ── Configuration ──────────────────────────────────────────────────────────

/**
 * The dev stack's `.env` is gitignored and holds the keys this needs. Reading
 * it as a fallback is what makes `npm run test:checkout` work with no setup
 * for whoever already has the stack running; an explicit environment variable
 * always wins.
 */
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
const APP_URL = process.env.CHECKOUT_RETURN_URL ?? HOST('test-app.saas-stack');
const MAILHOG_API = process.env.MAILHOG_API ?? 'http://localhost:8025';

const ADMIN_KEY = setting('PLATFORM_ADMIN_KEY');
const STRIPE_SECRET_KEY = setting('STRIPE_SECRET_KEY');
const STRIPE_WEBHOOK_SECRET = setting('STRIPE_WEBHOOK_SECRET');
/** paygate's own tables, for what no endpoint exposes (`initial_charge_seen`). */
const PG_CONTAINER = process.env.PG_CONTAINER ?? 'docker_compose_pkg_dev-postgres-1';
const PG_USER = setting('POSTGRES_USER');
const PG_PASSWORD = setting('POSTGRES_PASSWORD');
/** The seller on the invoice footer, as the stack is configured. Empty = not asserted. */
const BRAND_LEGAL_NAME = process.env.BRAND_LEGAL_NAME ?? FILE_ENV.BRAND_LEGAL_NAME ?? '';
const TOS_CONSENT = (process.env.STRIPE_CHECKOUT_TOS_CONSENT ?? FILE_ENV.STRIPE_CHECKOUT_TOS_CONSENT ?? 'true') !== 'false';
/** The stack's own web origin: a portal `return_url` the app never declared but PayGate must still accept. */
const STACK_ORIGIN = process.env.STACK_ORIGIN ?? `http://auth.${BASE_DOMAIN}:${PORT}`;

const APP_ID = process.env.CHECKOUT_APP_ID ?? 'example';
const TIER = process.env.CHECKOUT_TIER ?? 'pro';
const INTERVAL = process.env.CHECKOUT_INTERVAL ?? 'monthly';
const HEADLESS = process.env.HEADED !== '1';
const RUN_DECLINE = process.env.SKIP_DECLINE !== '1';

const GOOD_CARD = '4242424242424242';
/** Stripe's "card_declined / generic_decline" test number. */
const DECLINED_CARD = '4000000000000002';

const SUCCESS_URL = `${APP_URL}/?checkout=success`;
const CANCEL_URL = `${APP_URL}/?checkout=cancel`;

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

async function api(
  method: string,
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Json> {
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${ADMIN_KEY}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw = await res.text();
  try {
    return { status: res.status, body: raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {} };
  } catch {
    // Not every error page on the way in is JSON; keep the body for the report.
    return { status: res.status, body: { raw: raw.slice(0, 400) } };
  }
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
      ...(method === 'GET' || !encoded
        ? {}
        : { 'Content-Type': 'application/x-www-form-urlencoded' }),
    },
    body: method === 'GET' ? undefined : encoded,
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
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

// ── MailHog ────────────────────────────────────────────────────────────────

interface MailHogPart {
  Headers: Record<string, string[]>;
  Body: string;
}

interface MailHogMessage {
  Content: MailHogPart;
  MIME: { Parts: MailHogPart[] } | null;
  Raw: { To: string[] };
}

function header(part: MailHogPart, name: string): string {
  const key = Object.keys(part.Headers).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? (part.Headers[key][0] ?? '') : '';
}

function decode(part: MailHogPart): string {
  const encoding = header(part, 'Content-Transfer-Encoding').toLowerCase();
  if (encoding === 'base64') return Buffer.from(part.Body, 'base64').toString('utf8');
  return part.Body;
}

async function mailFor(email: string): Promise<MailHogMessage[]> {
  const res = await fetch(`${MAILHOG_API}/api/v2/messages?limit=500`);
  if (!res.ok) throw new Error(`MailHog API returned ${res.status}`);
  const body = (await res.json()) as { items: MailHogMessage[] };
  return body.items.filter((m) => (m.Raw?.To ?? []).includes(email));
}

/**
 * Assert one template arrived and is a well-formed mail. Mail is sent after
 * the webhook returns, so this waits rather than sampling once.
 */
async function checkMail(email: string, key: string): Promise<void> {
  let found: MailHogMessage | undefined;
  for (let i = 0; i < 30 && !found; i += 1) {
    const messages = await mailFor(email);
    found = messages.find((m) => header(m.Content, 'X-Mail-Template') === key);
    if (!found) await sleep(1000);
  }

  if (!found) {
    check(false, `${key}: mailed to ${email}`);
    return;
  }

  const parts = found.MIME?.Parts ?? [];
  const text = parts.find((p) => header(p, 'Content-Type').includes('text/plain'));
  const html = parts.find((p) => header(p, 'Content-Type').includes('text/html'));
  const subject = header(found.Content, 'Subject');
  const textBody = text ? decode(text).trim() : '';
  const htmlBody = html ? decode(html).trim() : '';

  check(
    Boolean(subject) &&
      textBody.length > 0 &&
      htmlBody.length > 0 &&
      !textBody.includes('{{') &&
      !htmlBody.includes('{{'),
    `${key}: mailed to the customer, both parts non-empty, nothing unrendered`,
    { subject, text: textBody.length, html: htmlBody.length },
  );
}

// ── Stripe's hosted checkout, in a real browser ────────────────────────────

interface PaymentOutcome {
  landedOn: string;
  errorText: string;
}

/**
 * Fill in Stripe's page and submit it.
 *
 * Everything here is Stripe's DOM, so it is addressed the way Stripe's own
 * docs address it — by the stable input ids (`cardNumber`, `cardExpiry`,
 * `cardCvc`, `billingName`) rather than by position or by label text, which
 * is localised. The context is pinned to en-US for the same reason: Stripe
 * renders the page in the browser's language, and a German page would still
 * pay but its error text would not be assertable.
 */
async function payOnStripe(
  browser: Browser,
  checkoutUrl: string,
  email: string,
  cardNumber: string,
): Promise<PaymentOutcome> {
  const context = await browser.newContext({
    locale: 'en-US',
    extraHTTPHeaders: { 'Accept-Language': 'en-US,en;q=0.9' },
  });
  const page: Page = await context.newPage();

  try {
    // The `#fragment` on a checkout URL is not decoration: without it the page
    // loads and renders nothing at all.
    await page.goto(checkoutUrl, { waitUntil: 'load', timeout: 90_000 });

    // Order S21: the stack's order page comes first ("order with obligation
    // to pay"); its button is what leads on to Stripe's payment page.
    if (/\/order\/[0-9a-f-]{36}$/.test(new URL(page.url()).pathname)) {
      await Promise.all([
        page.waitForURL((u) => u.hostname.endsWith('checkout.stripe.com'), { timeout: 90_000 }),
        page.click('[data-testid="order-confirm"]'),
      ]);
    }
    await page.waitForSelector('#email', { state: 'visible', timeout: 90_000 });
    await page.fill('#email', email);

    // Card is one accordion item among several (Klarna, Link, wallets) and is
    // not always the open one. Opening it explicitly is what makes the card
    // inputs exist.
    const cardTab = page.locator('#payment-method-accordion-item-title-card');
    if ((await cardTab.count()) > 0) {
      await cardTab.first().click({ force: true });
    }

    await page.waitForSelector('#cardNumber', { state: 'visible', timeout: 60_000 });
    await page.fill('#cardNumber', cardNumber);
    await page.fill('#cardExpiry', '12/34');
    await page.fill('#cardCvc', '123');
    await page.fill('#billingName', 'Ada Lovelace');

    // The billing address is REQUIRED on every session paygate creates (an
    // invoice needs one, and it decides the VAT), so the whole of it is
    // filled: country first, because it decides which of the other fields
    // Stripe asks for, then whatever appeared.
    const country = page.locator('#billingCountry');
    if ((await country.count()) > 0) {
      await country.selectOption('AT').catch(() => undefined);
    }
    for (const [selector, value] of [
      ['#billingAddressLine1', 'Musterstraße 1'],
      ['#billingLocality', 'Wien'],
      ['#billingPostalCode', '1010'],
    ] as const) {
      const field = page.locator(selector);
      if ((await field.count()) > 0 && (await field.first().isVisible())) {
        await field.first().fill(value);
      }
    }

    // The terms consent Stripe will not let the customer skip. ONLY that
    // checkbox: the page also offers "I'm purchasing as a business" (which
    // would then demand a VAT id) and Link's "save my information", and a
    // suite that ticked every box would be buying something else.
    const consent = page.locator('#termsOfServiceConsentCheckbox');
    if ((await consent.count()) > 0 && (await consent.first().isVisible())) {
      await consent.first().check();
    }

    await page.locator('button[type="submit"]').first().click();

    // Either it goes through and Stripe redirects, or it does not and Stripe
    // shows a message. Wait for whichever happens.
    const settled = await Promise.race([
      page
        .waitForURL((url) => url.href.startsWith(APP_URL), { timeout: 120_000 })
        .then(() => 'redirected' as const),
      page
        .waitForSelector('[role="alert"], .Notice, #cardNumber-errors', {
          state: 'visible',
          timeout: 120_000,
        })
        .then(() => 'error' as const),
    ]).catch(() => 'timeout' as const);

    // A declined card can also surface as inline text under the field, so read
    // the whole page rather than trusting one selector.
    const errorText =
      settled === 'redirected'
        ? ''
        : ((await page.evaluate(() => document.body.innerText)) || '')
            .split('\n')
            .map((l) => l.trim())
            .filter((l) => /declin|error|invalid|not be processed|try again/i.test(l))
            .join(' | ');

    return { landedOn: page.url(), errorText };
  } finally {
    await context.close();
  }
}

// ── The chain after the payment ────────────────────────────────────────────

/**
 * Everything Stripe emitted for this checkout, oldest first.
 *
 * Filtering on the customer and subscription ids rather than on the event type
 * matters: the Stripe account is shared with other test runs, and a run must
 * never deliver another run's events to paygate.
 */
async function eventsForCheckout(
  customerId: string,
  subscriptionId: string,
  sessionId: string,
): Promise<Record<string, unknown>[]> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const { body } = await stripe('GET', 'events', { limit: '100' });
    const all = (body.data ?? []) as Record<string, unknown>[];
    const mine = all.filter((event) => {
      const object = ((event.data as Record<string, unknown>)?.object ?? {}) as Record<
        string,
        unknown
      >;
      return (
        object.customer === customerId ||
        object.id === customerId ||
        object.id === subscriptionId ||
        object.id === sessionId ||
        object.subscription === subscriptionId
      );
    });

    const types = new Set(mine.map((e) => e.type as string));
    if (types.has('checkout.session.completed') && types.has('customer.subscription.created')) {
      return mine.reverse();
    }
    await sleep(3000);
  }
  return [];
}

async function main(): Promise<void> {
  const stamp = Date.now();
  const email = `checkout-e2e-${stamp}@example.test`;
  let browser: Browser | undefined;
  let subscriptionId = '';

  console.log(`Stripe hosted-checkout end-to-end, app=${APP_ID} tier=${TIER} (${INTERVAL})`);
  console.log(`  paygate  ${PAYGATE_URL}`);
  console.log(`  customer ${email}\n`);

  try {
    // ── 1. A real Keycloak user, with the profile the stack needs ─────────
    console.log('1. Creating the customer in Keycloak...');
    const created = await api('POST', `${AUTH_GATEWAY_URL}/api/v1/${APP_ID}/users`, {
      email,
      firstName: 'Ada',
      lastName: 'Lovelace',
      emailVerified: true,
    });
    require_(created.status === 201 || created.status === 200, 'user creation failed', created);
    const user = (created.body.data ?? {}) as Record<string, unknown>;
    const userId = String(user.userId ?? '');
    require_(/^[0-9a-f-]{36}$/i.test(userId), 'auth-gateway did not return a uuid', user);
    check(true, `Keycloak user created with a full profile — ${userId}`);

    // Keycloak's VERIFY_PROFILE blocks a user with no name, and paygate cannot
    // mail a user it cannot resolve, so both are asserted rather than assumed.
    const attributes = (user.attributes ?? {}) as Record<string, unknown>;
    check(
      attributes[`app_access_${APP_ID}`] !== undefined,
      `the user carries app_access_${APP_ID}, so paygate can resolve them`,
      attributes,
    );

    const readBack = await api('GET', `${AUTH_GATEWAY_URL}/api/v1/${APP_ID}/users/${userId}`);
    const readUser = (readBack.body.data ?? {}) as Record<string, unknown>;
    check(
      readBack.status === 200 && readUser.email === email && readUser.firstName === 'Ada',
      'the same lookup paygate makes to find a recipient succeeds',
      readBack,
    );

    // ── 2. A tier name becomes a Stripe Checkout Session ──────────────────
    console.log('\n2. Asking paygate to sell the tier...');
    const checkout = await api(
      'POST',
      `${PAYGATE_URL}/api/v1/${APP_ID}/users/${userId}/checkout`,
      // A German-speaking browser: the page AND the legal wording on it must
      // follow. The Playwright steps address Stripe's inputs by id, which do
      // not change with the language.
      { tier: TIER, interval: INTERVAL, success_url: SUCCESS_URL, cancel_url: CANCEL_URL, locale: 'de-AT' },
    );
    require_(checkout.status === 201, 'checkout was not created', checkout);
    const session = (checkout.body.data ?? {}) as Record<string, unknown>;
    const checkoutUrl = String(session.checkoutUrl ?? '');
    const sessionId = String(session.checkoutId ?? '');
    check(
      sessionId.startsWith('cs_test_') && (checkoutUrl.startsWith('https://checkout.stripe.com/') || /\/order\/[0-9a-f-]{36}$/.test(checkoutUrl)),
      `paygate returned a real Stripe test checkout session — ${sessionId}`,
      session,
    );

    // ── 2b. What the session collects and says, read back from Stripe ─────
    //
    // The legal facts of the sale live nowhere but on this object: that the
    // seller asked for an address and a VAT id, that the customer had to
    // agree to the terms, and that they were told, in their language, that
    // the service starts now and the right of withdrawal goes with it.
    console.log('\n2b. What Stripe was told to collect and to say...');
    const appRecord = await api('GET', `${PLATFORM_URL}/api/v1/apps/${APP_ID}`);
    const appConfig = (appRecord.body.config ?? {}) as {
      consents?: Array<{ key?: string; url?: string }> | null;
      terms?: { url?: string } | null;
      auth?: { webOrigins?: string[]; redirectUris?: string[] };
    };
    const declaredTermsUrl =
      (appConfig.consents ?? []).find((c) => c.key === 'terms')?.url ?? appConfig.terms?.url ?? '';

    const sessionRead = await stripe('GET', `checkout/sessions/${sessionId}`);
    require_(sessionRead.status === 200, 'could not read the new session back from Stripe', sessionRead);
    const cs = sessionRead.body as {
      billing_address_collection?: string;
      tax_id_collection?: { enabled?: boolean };
      consent_collection?: { terms_of_service?: string } | null;
      custom_text?: {
        submit?: { message?: string } | null;
        terms_of_service_acceptance?: { message?: string } | null;
      };
      locale?: string;
      mode?: string;
      metadata?: Record<string, string>;
    };
    check(cs.billing_address_collection === 'required', 'the billing address is required', cs.billing_address_collection);
    check(cs.tax_id_collection?.enabled === true, 'a VAT id is collected', cs.tax_id_collection);
    check(cs.locale === 'de', 'the page renders in the language the browser reported (de-AT → de)', cs.locale);
    check(
      /Widerrufsrecht/.test(cs.custom_text?.submit?.message ?? ''),
      'the withdrawal waiver is stated above the Pay button, in German',
      cs.custom_text?.submit,
    );
    if (TOS_CONSENT) {
      check(cs.consent_collection?.terms_of_service === 'required', 'agreeing to the terms is required', cs.consent_collection);
      if (declaredTermsUrl) {
        check(
          (cs.custom_text?.terms_of_service_acceptance?.message ?? '').includes(declaredTermsUrl),
          `the consent links to the terms the app declared — ${declaredTermsUrl}`,
          cs.custom_text?.terms_of_service_acceptance,
        );
      } else {
        console.log('   (the app declares no terms document; the consent uses the account ToS URL)');
      }
    } else {
      check(!cs.consent_collection?.terms_of_service, 'STRIPE_CHECKOUT_TOS_CONSENT=false: no consent is asked', cs.consent_collection);
    }
    check(
      cs.metadata?.app_id === APP_ID && cs.metadata?.user_id === userId && cs.metadata?.tier_key === TIER,
      'the session carries app_id, user_id and tier_key set server-side',
      cs.metadata,
    );

    // ── 3. A browser pays ─────────────────────────────────────────────────
    console.log(`\n3. Paying on Stripe's hosted page (${HEADLESS ? 'headless' : 'headed'})...`);
    browser = await chromium.launch({ headless: HEADLESS });
    const outcome = await payOnStripe(browser, checkoutUrl, email, GOOD_CARD);
    console.log(`   landed on ${outcome.landedOn.slice(0, 120)}`);
    check(
      outcome.landedOn.startsWith(APP_URL) && outcome.landedOn.includes('checkout=success'),
      "the browser completed Stripe's hosted checkout and landed on success_url",
      outcome,
    );
    require_(
      outcome.landedOn.startsWith(APP_URL),
      'the payment did not complete, so nothing after it can be checked',
      outcome,
    );

    // ── 4. Stripe's own events, delivered to paygate ──────────────────────
    console.log('\n4. Collecting what Stripe emitted, and delivering it signed...');
    const fetched = await stripe('GET', `checkout/sessions/${sessionId}`);
    require_(fetched.status === 200, 'could not read the checkout session back', fetched);
    const customerId = String(fetched.body.customer ?? '');
    subscriptionId = String(fetched.body.subscription ?? '');
    check(
      fetched.body.payment_status === 'paid' && Boolean(subscriptionId),
      `Stripe recorded the session as paid and attached a subscription — ${subscriptionId}`,
      { payment_status: fetched.body.payment_status, subscriptionId },
    );

    const events = await eventsForCheckout(customerId, subscriptionId, sessionId);
    check(events.length > 0, `Stripe emitted events for this checkout (${events.length})`);
    console.log(`   ${events.map((e) => e.type as string).join(', ')}`);

    const objectOf = (type: string): Record<string, unknown> =>
      ((events.find((e) => e.type === type)?.data as Record<string, unknown> | undefined)?.object ??
        {}) as Record<string, unknown>;
    const subObject = objectOf('customer.subscription.created');
    const subMeta = (subObject.metadata ?? {}) as Record<string, string>;
    check(
      subMeta.app_id === APP_ID && subMeta.user_id === userId && subMeta.tier_key === TIER,
      'the Stripe SUBSCRIPTION carries app_id, user_id and tier_key (subscription_data.metadata)',
      subMeta,
    );
    // The first invoice, as Stripe shapes it since API 2025-03-31.basil: the
    // subscription and its metadata under `parent.subscription_details`, not
    // at the top. This is what paygate has to read to account a renewal.
    const invoiceObject = objectOf('invoice.payment_succeeded');
    const invoiceId = String(invoiceObject.id ?? '');
    const invoiceParent = (invoiceObject.parent ?? {}) as {
      subscription_details?: { subscription?: string; metadata?: Record<string, string> };
    };
    check(
      invoiceId.startsWith('in_') &&
        invoiceParent.subscription_details?.subscription === subscriptionId &&
        invoiceParent.subscription_details?.metadata?.user_id === userId,
      `Stripe's invoice names the subscription under parent.subscription_details — ${invoiceId}`,
      { invoiceId, parent: invoiceParent },
    );

    const results: [string, number][] = [];
    for (const event of events) {
      results.push([event.type as string, await deliverEvent(event)]);
    }
    check(
      results.every(([, status]) => status >= 200 && status < 300),
      'paygate accepted every signed event',
      results,
    );

    // A signature paygate did not verify would make the whole delivery
    // meaningless, so prove the check is live rather than assumed.
    const tampered = await fetch(`${PAYGATE_URL}/webhooks/stripe/${APP_ID}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Stripe-Signature': `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}`,
      },
      body: JSON.stringify(events[0] ?? { id: 'evt_x', type: 'ping' }),
    });
    check(
      tampered.status === 400 || tampered.status === 401,
      `the same event with a bad signature is refused (${tampered.status})`,
    );

    // ── 4b. The seller on the invoice ─────────────────────────────────────
    if (BRAND_LEGAL_NAME) {
      let footered = false;
      for (let i = 0; i < 10 && !footered; i += 1) {
        const cust = await stripe('GET', `customers/${customerId}`);
        const footer = String((cust.body.invoice_settings as { footer?: string } | undefined)?.footer ?? '');
        footered = footer.includes(BRAND_LEGAL_NAME);
        if (!footered) await sleep(1000);
      }
      check(footered, `the Stripe customer carries the legal invoice footer naming ${BRAND_LEGAL_NAME}`);
    } else {
      console.log('   (BRAND_LEGAL_NAME unset; the invoice footer is not asserted)');
    }

    // ── 5. The subscription ───────────────────────────────────────────────
    console.log('\n5. What paygate now holds...');
    await sleep(2000);
    const sub = await api('GET', `${PAYGATE_URL}/api/v1/${APP_ID}/users/${userId}/subscription`);
    const subData = (sub.body.data ?? {}) as Record<string, unknown>;
    check(subData.tier === TIER, `the subscription is on the tier that was bought (${TIER})`, subData);
    check(subData.status === 'active', 'the subscription is active', subData);
    const periodEnd = subData.currentPeriodEnd ? new Date(String(subData.currentPeriodEnd)) : null;
    check(
      periodEnd !== null && periodEnd.getTime() > Date.now(),
      `it carries a real current_period_end in the future — ${String(subData.currentPeriodEnd)}`,
      subData,
    );

    // ── 5b. The payment was ACCOUNTED, not merely acknowledged ────────────
    //
    // `invoice.payment_succeeded` is the event that writes the accounting
    // row, reloads credits at renewal, re-issues the licence and sends the
    // renewal mail. On an account past basil it used to resolve to nobody and
    // do none of that, while answering 200. So: the row, keyed on the
    // invoice, and the marker that says the first charge has been seen.
    console.log('\n5b. The accounting record for the first charge...');
    const tx = await api('GET', `${PAYGATE_URL}/api/v1/${APP_ID}/transactions?per_page=100`);
    const txRows = (tx.body.data ?? []) as Array<{
      user_id?: string; type?: string; provider_reference?: string; amount?: { value?: string; currency?: string };
    }>;
    const firstCharge = txRows.find((r) => r.provider_reference === invoiceId);
    check(
      firstCharge?.type === 'subscription_payment' && firstCharge.user_id === userId &&
        Number(firstCharge.amount?.value ?? 0) > 0,
      `a financial_transactions row exists for invoice ${invoiceId}`,
      firstCharge ?? { transactions: txRows.length },
    );
    const marker = await queryPlatformDb(
      { container: PG_CONTAINER, user: PG_USER, password: PG_PASSWORD, database: 'paygate_db' },
      `SELECT initial_charge_seen FROM subscriptions WHERE provider_subscription_id = '${subscriptionId}'`,
    );
    check(
      marker[0]?.[0] === 't',
      'paygate recorded that the first charge has been seen (initial_charge_seen = true)',
      marker,
    );

    // ── 5c. Payment method & invoices: the provider portal, for this user ─
    console.log('\n5c. A billing portal session for the customer...');
    const appOrigin = new URL(
      appConfig.auth?.webOrigins?.[0] ?? appConfig.auth?.redirectUris?.[0] ?? 'https://invalid.test',
    ).origin;
    const portal = await api(
      'POST',
      `${PAYGATE_URL}/api/v1/${APP_ID}/users/${userId}/billing-portal`,
      { return_url: `${appOrigin}/account` },
    );
    const portalUrl = String(((portal.body.data ?? {}) as Record<string, unknown>).portal_url ?? '');
    check(
      portal.status === 200 && portalUrl.startsWith('https://billing.stripe.com/'),
      `the app can open the provider's portal for its user, returning to its own origin — ${portalUrl.slice(0, 40)}…`,
      portal,
    );
    const stackPortal = await api(
      'POST',
      `${PAYGATE_URL}/api/v1/${APP_ID}/users/${userId}/billing-portal`,
      { return_url: `${STACK_ORIGIN}/apps/${APP_ID}/plan` },
    );
    check(
      stackPortal.status === 200 &&
        String(((stackPortal.body.data ?? {}) as Record<string, unknown>).portal_url ?? '').startsWith('https://'),
      "and returning to the stack's own plan page",
      stackPortal,
    );
    const foreign = await api(
      'POST',
      `${PAYGATE_URL}/api/v1/${APP_ID}/users/${userId}/billing-portal`,
      { return_url: 'https://evil.example.test/steal' },
    );
    check(
      foreign.status === 400,
      `a return_url on an origin the app never declared is refused (${foreign.status})`,
      foreign.body,
    );

    // ── 6. The licence ────────────────────────────────────────────────────
    console.log('\n6. The licence that followed...');
    let licence: Record<string, unknown> = {};
    for (let i = 0; i < 20; i += 1) {
      const res = await api('GET', `${PAYGATE_URL}/api/v1/${APP_ID}/users/${userId}/license`);
      if (res.status === 200) {
        licence = (res.body.data ?? {}) as Record<string, unknown>;
        break;
      }
      await sleep(1000);
    }
    check(Boolean(licence.license), 'a licence was issued for this user', licence);
    check(licence.plan === TIER, `the licence names the plan that was bought (${TIER})`, licence);
    check(licence.holder === 'Ada Lovelace', "the licence is made out to the customer's name", licence);
    check(
      Boolean(licence.delivered_at),
      'the licence is recorded as delivered, not merely issued',
      licence,
    );

    // Entitlements come from the app's own `licensing.plans`, so read them
    // from the app rather than hard-coding a number this test would then be
    // the only place that knows.
    const app = await api('GET', `${PLATFORM_URL}/api/v1/apps/${APP_ID}`);
    const licensing = (((app.body.config ?? {}) as Record<string, unknown>).licensing ??
      {}) as { plans?: Record<string, Record<string, number>> };
    const expected = licensing.plans?.[TIER] ?? {};
    check(
      JSON.stringify(licence.entitlements ?? {}) === JSON.stringify(expected),
      `the licence carries the plan's declared entitlements — ${JSON.stringify(expected)}`,
      licence.entitlements,
    );

    if (periodEnd) {
      const expiry = new Date(String(licence.expires_at)).getTime();
      check(
        Math.abs(expiry - periodEnd.getTime()) < 60_000,
        'the licence expires when the paid period ends',
        { expires_at: licence.expires_at, currentPeriodEnd: subData.currentPeriodEnd },
      );
    }

    // ── 6b. …and it verifies, with the stack's own verifier ───────────────
    const roots = await api('GET', `${PLATFORM_URL}/api/v1/licensing/trusted-public-keys`);
    const trusted = (roots.body.public_keys ?? []) as string[];
    check(trusted.length > 0, `the stack published ${trusted.length} trusted root keys`);

    const verified = verifyLicense(String(licence.license ?? ''), trusted, APP_ID);
    check(verified.ok, 'the licence verifies against the trusted roots', verified);
    if (verified.ok) {
      check(
        verified.decoded.lic.holder_id === userId,
        'the signed payload binds the licence to this customer',
        verified.decoded.lic,
      );
    }

    // A licence minted for this app must not verify as another app's — the
    // check that stops one tenant's licence unlocking another's product.
    const wrongApp = verifyLicense(String(licence.license ?? ''), trusted, 'some-other-app');
    check(!wrongApp.ok, 'the same licence is refused when checked against another app id');

    // And a licence not signed by a trusted root must not pass.
    const stranger = generateEd25519Keypair();
    const untrusted = verifyLicense(String(licence.license ?? ''), [stranger.publicKey], APP_ID);
    check(!untrusted.ok, 'the licence is refused under a root the stack never issued');

    // ── 7. The mail the customer actually receives ────────────────────────
    console.log('\n7. What the customer was mailed...');
    await checkMail(email, 'subscription.started');
    await checkMail(email, 'license.issued');

    // ── 8. The declined card ──────────────────────────────────────────────
    if (RUN_DECLINE) {
      console.log('\n8. The same flow with a card Stripe declines...');
      const declineEmail = `checkout-decline-${stamp}@example.test`;
      const declineUser = await api('POST', `${AUTH_GATEWAY_URL}/api/v1/${APP_ID}/users`, {
        email: declineEmail,
        firstName: 'Grace',
        lastName: 'Hopper',
        emailVerified: true,
      });
      const declineUserId = String(
        ((declineUser.body.data ?? {}) as Record<string, unknown>).userId ?? '',
      );
      require_(Boolean(declineUserId), 'could not create the declined-card user', declineUser);

      const declineCheckout = await api(
        'POST',
        `${PAYGATE_URL}/api/v1/${APP_ID}/users/${declineUserId}/checkout`,
        { tier: TIER, interval: INTERVAL, success_url: SUCCESS_URL, cancel_url: CANCEL_URL },
      );
      require_(declineCheckout.status === 201, 'declined-card checkout not created', declineCheckout);
      const declineUrl = String(
        ((declineCheckout.body.data ?? {}) as Record<string, unknown>).checkoutUrl ?? '',
      );

      const declined = await payOnStripe(browser, declineUrl, declineEmail, DECLINED_CARD);
      check(
        !declined.landedOn.startsWith(APP_URL),
        'a declined card does not reach success_url',
        declined,
      );
      check(
        /declin/i.test(declined.errorText),
        `Stripe told the customer the card was declined — "${declined.errorText.slice(0, 120)}"`,
        declined,
      );

      const noSub = await api(
        'GET',
        `${PAYGATE_URL}/api/v1/${APP_ID}/users/${declineUserId}/subscription`,
      );
      // paygate answers for a user with no subscription row with the free
      // tier rather than a 404, so what proves nothing was sold is the absence
      // of a provider subscription and of a paid period — not the absence of a
      // record.
      const noSubData = (noSub.body.data ?? {}) as Record<string, unknown>;
      check(
        noSubData.tier !== TIER &&
          !noSubData.providerSubscriptionId &&
          !noSubData.currentPeriodEnd,
        'a customer whose card was declined is left on the free tier, with no provider subscription',
        noSubData,
      );
      const noLicence = await api(
        'GET',
        `${PAYGATE_URL}/api/v1/${APP_ID}/users/${declineUserId}/license`,
      );
      check(noLicence.status === 404, 'and no licence was issued to them', noLicence.status);
    } else {
      console.log('\n8. Declined-card path skipped (SKIP_DECLINE=1).');
    }
  } finally {
    await browser?.close();

    // Test mode still accumulates live objects, and a subscription left
    // running renews on Stripe's clock. Cancel it unless it is wanted.
    if (subscriptionId && !process.env.KEEP_CHECKOUT_ARTIFACTS) {
      const cancelled = await stripe('DELETE', `subscriptions/${subscriptionId}`);
      console.log(
        `\nCancelled the Stripe test subscription ${subscriptionId} (${cancelled.status}).`,
      );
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
