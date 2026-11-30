/**
 * Paying on Stripe's hosted Checkout page in a real browser, for the suites
 * that buy something (checkout, plan-change, plan-page).
 *
 * Stripe renders the form inside its Elements iframes (email, card, billing
 * address and the terms consent), next to an invisible hCaptcha, and
 * Playwright's headless shell renders none of it. The suites therefore launch
 * Chromium itself (`STRIPE_CHROMIUM`; `npx playwright install chromium`
 * installs it) and look for each field in whichever frame holds it, by the
 * ids Stripe gives it in either the iframe layout or the older one-document
 * layout.
 *
 * The context should be pinned to en-US: Stripe renders in the browser's
 * language, and a German page still pays but its error text is not matched.
 *
 * Set STRIPE_DEBUG_DIR to get a screenshot and every frame's form fields there
 * when a field cannot be found — what to look at when Stripe changes its page.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Locator, Page } from 'playwright';

/** Launch options for a Chromium that renders Stripe's Checkout. */
export const STRIPE_CHROMIUM = { channel: 'chromium' } as const;

export interface StripePayment {
  email: string;
  cardNumber: string;
  /** Where Stripe sends the customer after paying: the session's success URL, or its origin. */
  returnTo: string;
}

export interface StripePaymentOutcome {
  /** The URL the page was on once it settled. */
  landedOn: string;
  /** Stripe's own error lines, when the payment did not go through. */
  errorText: string;
}

const FIELDS = {
  email: ['#email', '#linkAuthentication-emailInput', 'input[name="email"]'],
  // In the iframe layout the card is the accordion button that shows the card brands.
  cardTab: ['#payment-method-accordion-item-title-card', '[role="button"]:has([data-testid="visa"])'],
  cardNumber: ['#cardNumber', '#Field-numberInput', 'input[name="number"]', 'input[autocomplete="cc-number"]'],
  cardExpiry: ['#cardExpiry', '#Field-expiryInput', 'input[name="expiry"]', 'input[autocomplete="cc-exp"]'],
  cardCvc: ['#cardCvc', '#Field-cvcInput', 'input[name="cvc"]', 'input[autocomplete="cc-csc"]'],
  name: ['#billingName', '#billingAddress-nameInput', 'input[name="name"]'],
  country: ['#billingCountry', '#billingAddress-countryInput', 'select[name="country"]'],
  line1: ['#billingAddressLine1', '#billingAddress-addressLine1Input', 'input[name="addressLine1"]'],
  locality: ['#billingLocality', '#billingAddress-localityInput', 'input[name="locality"]'],
  postalCode: ['#billingPostalCode', '#billingAddress-postalCodeInput', 'input[name="postalCode"]'],
  // ONLY the terms consent. The page also offers "I'm purchasing as a
  // business" (which then demands a VAT id) and Link's "save my
  // information"; a suite that ticked every box would buy something else.
  terms: ['#termsOfServiceConsentCheckbox', '#paymentForm-termsOfServiceConsentInput', 'input[name="termsOfServiceConsent"]'],
  submit: ['[data-testid="payment-form-submit-button"]', '[data-testid="hosted-payment-submit-button"]', 'button[type="submit"]'],
  error: ['[role="alert"]', '.Notice', '#cardNumber-errors', '.p-FieldError'],
} as const;

/** The first visible match for any of `selectors`, in any frame of the page. */
async function find(page: Page, selectors: readonly string[]): Promise<Locator | null> {
  for (const frame of page.frames()) {
    for (const selector of selectors) {
      const candidate = frame.locator(selector).first();
      if (await candidate.isVisible().catch(() => false)) return candidate;
    }
  }
  return null;
}

async function waitFor(page: Page, selectors: readonly string[], timeoutMs: number): Promise<Locator | null> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const hit = await find(page, selectors);
    if (hit || Date.now() > until) return hit;
    await page.waitForTimeout(500);
  }
}

async function dump(page: Page, what: string): Promise<void> {
  const dir = process.env.STRIPE_DEBUG_DIR;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: join(dir, 'stripe.png'), fullPage: true }).catch(() => undefined);
  const lines = [`missing: ${what}`, `url: ${page.url()}`];
  for (const frame of page.frames()) {
    const fields = await frame
      .evaluate(() =>
        Array.from(document.querySelectorAll('input, select, button, [role], [data-testid]')).map(
          (el) =>
            `${el.tagName.toLowerCase()}#${el.id}[name=${el.getAttribute('name') ?? ''}]` +
            `[role=${el.getAttribute('role') ?? ''}][testid=${el.getAttribute('data-testid') ?? ''}]` +
            `[value=${el.getAttribute('value') ?? ''}] ${(el.textContent ?? '').trim().slice(0, 30)}`,
        ),
      )
      .catch((err) => [`(unreadable: ${String(err).slice(0, 80)})`]);
    lines.push(`${frame.url().slice(0, 120)}\n  ${fields.join('\n  ')}`);
  }
  writeFileSync(join(dir, 'stripe-frames.txt'), lines.join('\n'));
}

async function required(page: Page, name: keyof typeof FIELDS, timeoutMs: number): Promise<Locator> {
  const hit = await waitFor(page, FIELDS[name], timeoutMs);
  if (!hit) {
    await dump(page, name);
    throw new Error(`Stripe's checkout shows no ${name} field (${page.url().slice(0, 80)})`);
  }
  return hit;
}

async function fillIfShown(page: Page, name: keyof typeof FIELDS, value: string): Promise<void> {
  const field = await find(page, FIELDS[name]);
  if (field && (await field.isEditable().catch(() => false))) await field.fill(value);
}

/**
 * Fill in Stripe's page and submit it. The page may still be on the stack's
 * order page (order S21), whose button leads on to Stripe.
 */
export async function payOnStripeCheckout(page: Page, payment: StripePayment): Promise<StripePaymentOutcome> {
  if (/\/order\/[0-9a-f-]{36}$/.test(new URL(page.url()).pathname)) {
    await Promise.all([
      page.waitForURL((u) => u.hostname.endsWith('checkout.stripe.com'), { timeout: 90_000 }),
      page.click('[data-testid="order-confirm"]'),
    ]);
  }

  // A session that already knows the customer's email shows it as text, with
  // no email field; the card section is then the first thing to appear.
  if (!(await waitFor(page, [...FIELDS.email, ...FIELDS.cardTab, ...FIELDS.cardNumber], 90_000))) {
    await dump(page, 'email or card');
    throw new Error(`Stripe's checkout shows no form (${page.url().slice(0, 80)})`);
  }
  await fillIfShown(page, 'email', payment.email);

  // Card is one accordion item among several (Klarna, Link, wallets) and is
  // not always the open one. Opening it is what makes the card fields exist.
  const cardTab = await find(page, FIELDS.cardTab);
  if (cardTab) await cardTab.click({ force: true });

  await (await required(page, 'cardNumber', 60_000)).fill(payment.cardNumber);
  await (await required(page, 'cardExpiry', 5_000)).fill('12/34');
  await (await required(page, 'cardCvc', 5_000)).fill('123');
  await fillIfShown(page, 'name', 'Ada Lovelace');

  // The billing address is REQUIRED on every session PayGate creates (an
  // invoice needs one, and it decides the VAT). Country first: it decides
  // which of the other fields Stripe asks for.
  const country = await find(page, FIELDS.country);
  if (country) await country.selectOption('AT').catch(() => undefined);
  await fillIfShown(page, 'line1', 'Musterstraße 1');
  await fillIfShown(page, 'locality', 'Wien');
  await fillIfShown(page, 'postalCode', '1010');

  const terms = await find(page, FIELDS.terms);
  // Stripe's styled checkbox sits under its label, so a pointer click lands on
  // the label; the element's own click() is what toggles it.
  if (terms && !(await terms.isChecked())) await terms.evaluate((el) => (el as HTMLInputElement).click());

  await (await required(page, 'submit', 5_000)).click();

  // Either it goes through and Stripe redirects, or it does not and Stripe
  // shows a message, in the form or under a field. Wait for whichever happens.
  const until = Date.now() + 120_000;
  while (Date.now() < until) {
    if (page.url().startsWith(payment.returnTo)) return { landedOn: page.url(), errorText: '' };
    const errorText = await shownErrors(page);
    if (errorText) {
      await dump(page, `a redirect (Stripe said: ${errorText})`);
      return { landedOn: page.url(), errorText };
    }
    await page.waitForTimeout(500);
  }
  await dump(page, 'a redirect or an error after submitting');
  return { landedOn: page.url(), errorText: '' };
}

/**
 * The text of every visible, non-empty error message in Stripe's own frames.
 * hCaptcha's frames are skipped: their templates carry an alert of their own
 * ("Please try again") that is part of the captcha, not of the payment.
 */
async function shownErrors(page: Page): Promise<string> {
  const lines = new Set<string>();
  for (const frame of page.frames()) {
    if (/hcaptcha/i.test(frame.url())) continue;
    for (const selector of FIELDS.error) {
      for (const el of await frame.locator(selector).all().catch(() => [])) {
        if (!(await el.isVisible().catch(() => false))) continue;
        const text = ((await el.textContent().catch(() => '')) ?? '').trim();
        if (text) lines.add(text);
      }
    }
  }
  return [...lines].join(' | ');
}

/**
 * Open `checkoutUrl` (the stack's order page or Stripe's own) in a fresh en-US
 * context of `browser`, pay there, and close the context again.
 */
export async function payInFreshContext(
  browser: Browser,
  checkoutUrl: string,
  payment: StripePayment,
): Promise<StripePaymentOutcome> {
  const context = await browser.newContext({
    locale: 'en-US',
    extraHTTPHeaders: { 'Accept-Language': 'en-US,en;q=0.9' },
  });
  try {
    const page = await context.newPage();
    // The `#fragment` on a Stripe checkout URL is not decoration: without it
    // the page loads and renders nothing at all.
    await page.goto(checkoutUrl, { waitUntil: 'load', timeout: 90_000 });
    return await payOnStripeCheckout(page, payment);
  } finally {
    await context.close();
  }
}
