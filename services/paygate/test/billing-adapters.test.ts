/**
 * What paygate sends the payment provider, checked without a payment
 * provider.
 *
 *   npm test --workspace=services/paygate
 *
 * The compliance fields on a Stripe Checkout Session are legal facts about
 * the sale — who the seller is, what the customer agreed to, when they lost
 * the right to withdraw — and the only place they exist is the form paygate
 * posts to Stripe. So that form is what is asserted, field by field, along
 * with the tax behaviour on every price and the proration each provider is
 * told about a plan change.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import type { BillingProvider, Logger, NormalizedPaymentData } from '@saas-stack/shared';
import { StripeAdapter, stripeCheckoutLocale, withdrawalWaiver } from '../src/adapters/stripe/index.js';
import { PaddleAdapter } from '../src/adapters/paddle/index.js';
import { assertReturnUrlAllowed } from '../src/routes/return-url.js';
import { CheckoutLegalTexts } from '../src/services/checkout-legal-texts.js';

/** The fields of the checkout form these tests look at. */
interface SessionForm {
  mode?: string;
  customer?: string;
  customer_update?: unknown;
  customer_creation?: string;
  billing_address_collection?: string;
  tax_id_collection?: unknown;
  consent_collection?: unknown;
  automatic_tax?: unknown;
  allow_promotion_codes?: string;
  locale?: string;
  invoice_creation?: unknown;
  subscription_data?: unknown;
  custom_text: { submit: { message: string }; terms_of_service_acceptance?: { message: string } };
}

const silent = {
  debug() {}, info() {}, warn() {}, error() {}, child() { return silent; },
} as unknown as Logger;

/** Replace fetch, capture the form each call posted, answer with `reply`. */
function captureFetch(reply: (path: string) => unknown): { calls: Array<{ method: string; path: string; form: URLSearchParams; body: unknown }>; restore: () => void } {
  const calls: Array<{ method: string; path: string; form: URLSearchParams; body: unknown }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const raw = typeof init?.body === 'string' ? init.body : '';
    let body: unknown = undefined;
    try { body = raw ? JSON.parse(raw) : undefined; } catch { /* form-encoded */ }
    calls.push({ method: (init?.method ?? 'GET').toUpperCase(), path, form: new URLSearchParams(raw), body });
    return new Response(JSON.stringify(reply(path)), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

const stripe = new StripeAdapter(
  { secretKey: 'sk_test_x', webhookSecret: 'whsec_x', legalName: 'Example Operator GmbH', vatId: 'ATU00000000', termsUrl: 'https://operator.test/terms' },
  silent,
);

const baseInput = {
  items: [{ priceId: 'price_1', quantity: 1 }],
  successUrl: 'https://app.test/ok',
  cancelUrl: 'https://app.test/no',
  metadata: { app_id: 'app', user_id: 'u1', checkout_type: 'subscription', tier_key: 'pro' },
};

describe('Stripe Checkout Session compliance', () => {
  it('collects address, VAT id and a required terms consent, and states the waiver', () => {
    const body = stripe.checkoutSessionBody(baseInput) as unknown as SessionForm;
    assert.equal(body.mode, 'subscription');
    assert.equal(body.billing_address_collection, 'required');
    assert.deepEqual(body.tax_id_collection, { enabled: 'true' });
    assert.deepEqual(body.consent_collection, { terms_of_service: 'required' });
    assert.match(body.custom_text.submit.message, /lose your 14-day right of withdrawal/);
    assert.match(body.custom_text.terms_of_service_acceptance?.message ?? '', /\[Terms of Service\]\(https:\/\/operator\.test\/terms\)/);
    assert.deepEqual(body.subscription_data, { metadata: baseInput.metadata }, 'app_id/user_id/tier_key travel on the subscription');
    assert.equal(body.customer_update, undefined, 'customer_update is only valid with an existing customer');
    assert.equal(body.automatic_tax, undefined, 'automatic tax is opt-in');
    assert.equal(body.allow_promotion_codes, undefined, 'promotion codes are opt-in');
    assert.equal(body.invoice_creation, undefined, 'subscriptions invoice on their own');
  });

  it('lets a returning customer update address and name, and prefers the app terms', () => {
    const body = stripe.checkoutSessionBody({ ...baseInput, customerId: 'cus_1', termsUrl: 'https://app.test/terms' }) as unknown as SessionForm;
    assert.equal(body.customer, 'cus_1');
    assert.deepEqual(body.customer_update, { address: 'auto', name: 'auto' });
    assert.match(body.custom_text.terms_of_service_acceptance?.message ?? '', /https:\/\/app\.test\/terms/);
  });

  it('speaks German when the browser does, and falls back to English otherwise', () => {
    const de = stripe.checkoutSessionBody({ ...baseInput, locale: 'de-AT' }) as unknown as SessionForm;
    assert.equal(de.locale, 'de');
    assert.match(de.custom_text.submit.message, /Widerrufsrecht/);
    assert.match(de.custom_text.terms_of_service_acceptance?.message ?? '', /Nutzungsbedingungen/);

    const fi = stripe.checkoutSessionBody({ ...baseInput, locale: 'fi' }) as unknown as SessionForm;
    assert.equal(fi.locale, 'fi');
    assert.match(fi.custom_text.submit.message, /14-day right of withdrawal/);

    assert.equal(stripeCheckoutLocale('en-GB'), 'en-GB');
    assert.equal(stripeCheckoutLocale('pt_BR'), 'pt-BR');
    assert.equal(stripeCheckoutLocale('xx-YY'), 'auto', 'an unknown tag becomes auto, never a 400');
    assert.equal(stripeCheckoutLocale(undefined), undefined);
  });

  it('a one-time credit purchase gets an invoice with the legal footer and a customer to hang it on', () => {
    const body = stripe.checkoutSessionBody({
      ...baseInput,
      metadata: { ...baseInput.metadata, checkout_type: 'credits', credits: '[]' },
    }) as unknown as SessionForm;
    assert.equal(body.mode, 'payment');
    assert.equal(body.customer_creation, 'always');
    assert.deepEqual(body.invoice_creation, { enabled: 'true', invoice_data: { footer: 'Example Operator GmbH · VAT ID ATU00000000' } });
    assert.match(body.custom_text.submit.message, /digital content is delivered immediately/);
    assert.match(withdrawalWaiver('payment', 'de'), /digitalen Inhalte sofort/);
  });

  it('honours the opt-in flags and the consent switch', () => {
    const tuned = new StripeAdapter(
      { secretKey: 'sk', webhookSecret: 'wh', checkoutTosConsent: false, automaticTax: true, allowPromotionCodes: true },
      silent,
    );
    const body = tuned.checkoutSessionBody(baseInput) as unknown as SessionForm;
    assert.equal(body.consent_collection, undefined);
    assert.equal(body.custom_text.terms_of_service_acceptance, undefined);
    assert.deepEqual(body.automatic_tax, { enabled: 'true' });
    assert.equal(body.allow_promotion_codes, 'true');
    assert.match(body.custom_text.submit.message, /withdrawal/, 'the waiver is not optional');
  });
});

describe('what the provider is told on the wire', () => {
  it('every Stripe price carries the configured tax behaviour', async () => {
    const captured = captureFetch(() => ({ id: 'price_new', product: 'prod_1', unit_amount: 999, currency: 'eur', active: true }));
    try {
      await stripe.createPrice('prod_1', { amount: '999', currency: 'EUR', type: 'recurring', billingPeriod: 'monthly' });
      assert.equal(captured.calls[0].form.get('tax_behavior'), 'inclusive');

      const exclusive = new StripeAdapter({ secretKey: 'sk', webhookSecret: 'wh', taxBehavior: 'exclusive' }, silent);
      await exclusive.createPrice('prod_1', { amount: '999', currency: 'EUR', type: 'one_time' });
      assert.equal(captured.calls[1].form.get('tax_behavior'), 'exclusive');
    } finally {
      captured.restore();
    }
  });

  it('maps the three proration modes to Stripe', async () => {
    const sub = { id: 'sub_1', customer: 'cus_1', status: 'active', items: { data: [{ id: 'si_1', price: { id: 'price_1', product: 'prod_1', currency: 'eur', active: true } }] } };
    const captured = captureFetch(() => sub);
    try {
      await stripe.updateSubscription('sub_1', 'price_2');
      await stripe.updateSubscription('sub_1', 'price_2', { proration: 'at_next_billing' });
      await stripe.updateSubscription('sub_1', 'price_2', { proration: 'none' });
      const posts = captured.calls.filter((c) => c.form.has('proration_behavior'));
      assert.deepEqual(posts.map((c) => c.form.get('proration_behavior')), ['always_invoice', 'create_prorations', 'none']);
      assert.equal(posts[0].form.get('items[0][price]'), 'price_2');
    } finally {
      captured.restore();
    }
  });

  it('maps the three proration modes to Paddle', async () => {
    const paddle = new PaddleAdapter({ apiKey: 'k', webhookSecret: 'w', environment: 'sandbox' }, silent);
    const sub = { data: { id: 'sub_1', customer_id: 'ctm_1', status: 'active', items: [], created_at: '2026-01-01T00:00:00Z' } };
    const captured = captureFetch(() => sub);
    try {
      await paddle.updateSubscription('sub_1', 'pri_2');
      await paddle.updateSubscription('sub_1', 'pri_2', { proration: 'at_next_billing' });
      await paddle.updateSubscription('sub_1', 'pri_2', { proration: 'none' });
      assert.deepEqual(
        captured.calls.map((c) => (c.body as { proration_billing_mode: string }).proration_billing_mode),
        ['prorated_immediately', 'prorated_next_billing_period', 'do_not_bill'],
      );
    } finally {
      captured.restore();
    }
  });

  it('puts the legal footer on a customer once, and on a new customer at creation', async () => {
    let footer: string | null = null;
    const captured = captureFetch((path) =>
      path.endsWith('/customers/cus_1') ? { id: 'cus_1', created: 1, invoice_settings: { footer } } : { id: 'cus_new', created: 1 },
    );
    try {
      await stripe.ensureCustomerInvoiceDefaults('cus_1');
      const update = captured.calls.find((c) => c.form.has('invoice_settings[footer]'));
      assert.equal(update?.form.get('invoice_settings[footer]'), 'Example Operator GmbH · VAT ID ATU00000000');

      footer = 'set';
      const before = captured.calls.length;
      await stripe.ensureCustomerInvoiceDefaults('cus_1');
      assert.equal(captured.calls.length, before, 'a customer confirmed once is not read again');

      await stripe.createCustomer({ email: 'a@b.test' });
      assert.equal(captured.calls.at(-1)?.form.get('invoice_settings[footer]'), 'Example Operator GmbH · VAT ID ATU00000000');
    } finally {
      captured.restore();
    }
  });
});

describe('a Stripe invoice event, as the API has shaped it since basil', () => {
  // An `invoice.payment_succeeded` fixture (API 2026-02-25.clover) with
  // synthetic ids and no customer identity. The subscription and its metadata
  // sit under `parent.subscription_details`; nothing is at the top level.
  const fixturePath = resolve(__dirname, 'fixtures/stripe-invoice.payment_succeeded.json');
  const event = JSON.parse(readFileSync(fixturePath, 'utf8')) as { data: { object: Record<string, unknown> } };

  /** Sign a body the way Stripe signs a delivery, with the adapter's secret. */
  function signed(body: string): Record<string, string> {
    const t = Math.floor(Date.now() / 1000);
    const v1 = crypto.createHmac('sha256', 'whsec_x').update(`${t}.${body}`).digest('hex');
    return { 'stripe-signature': `t=${t},v1=${v1}` };
  }

  it('resolves app, user, subscription, amount and period from the basil paths', async () => {
    const body = JSON.stringify(event);
    const parsed = await stripe.parseWebhook(signed(body), body);
    assert.equal(parsed.eventType, 'payment.succeeded');
    const pmt = parsed.normalized as NormalizedPaymentData;
    assert.equal(pmt.transactionId, 'in_example_invoice');
    assert.equal(pmt.subscriptionId, 'sub_example_subscription');
    assert.equal(pmt.customerId, 'cus_example_customer');
    assert.equal(pmt.amount, '2000');
    assert.equal(pmt.currency, 'EUR');
    assert.equal(pmt.metadata?.app_id, 'test-app');
    assert.equal(pmt.metadata?.user_id, '00000000-0000-4000-8000-000000000001');
    assert.equal(pmt.checkoutType, 'subscription');
    assert.equal(pmt.billingReason, 'subscription_update');
    // An upgrade within the same interval: both lines are prorations, which
    // bill no period of their own (the subscription event carries it).
    assert.equal(pmt.periodStart, undefined);
    assert.equal(pmt.periodEnd, undefined);
    assert.equal(event.data.object.subscription, undefined, 'the fixture really has no top-level subscription');
  });

  it('takes the period from the lines that bill one, never from a proration (2026-10-25)', async () => {
    // Yearly -> monthly, as Stripe test mode invoices it: the credit for the
    // unused year runs to the OLD period end; the new month is the period.
    const change = JSON.parse(JSON.stringify(event)) as { data: { object: { lines: { data: unknown[] } } } };
    const yearEnd = 1824537000;
    const start = 1792939800;
    const monthEnd = 1795618200;
    change.data.object.lines.data = [
      { amount: -29999, period: { start, end: yearEnd }, parent: { type: 'subscription_item_details', subscription_item_details: { proration: true } } },
      { amount: 2999, period: { start, end: monthEnd }, parent: { type: 'subscription_item_details', subscription_item_details: { proration: false } } },
    ];
    const body = JSON.stringify(change);
    const pmt = (await stripe.parseWebhook(signed(body), body)).normalized as NormalizedPaymentData;
    assert.equal(pmt.periodStart, new Date(start * 1000).toISOString());
    assert.equal(pmt.periodEnd, new Date(monthEnd * 1000).toISOString());

    // A renewal: no prorations, its one line is the period.
    change.data.object.lines.data = [
      { amount: 2999, period: { start: monthEnd, end: monthEnd + 2_678_400 }, parent: { type: 'subscription_item_details', subscription_item_details: { proration: false } } },
    ];
    const renewal = JSON.stringify(change);
    const r = (await stripe.parseWebhook(signed(renewal), renewal)).normalized as NormalizedPaymentData;
    assert.equal(r.periodEnd, new Date((monthEnd + 2_678_400) * 1000).toISOString());
  });

  it('a failed invoice reports what was due, not what was paid', async () => {
    const failed = JSON.parse(JSON.stringify(event)) as { type: string; data: { object: Record<string, unknown> } };
    failed.type = 'invoice.payment_failed';
    failed.data.object.amount_paid = 0;
    failed.data.object.amount_due = 2000;
    const body = JSON.stringify(failed);
    const parsed = await stripe.parseWebhook(signed(body), body);
    assert.equal(parsed.eventType, 'payment.failed');
    const pmt = parsed.normalized as NormalizedPaymentData;
    assert.equal(pmt.amount, '2000');
    assert.equal(pmt.subscriptionId, 'sub_example_subscription');
    assert.equal(pmt.metadata?.user_id, '00000000-0000-4000-8000-000000000001');
  });

  it('a paid one-time session is keyed on its invoice when it made one', async () => {
    const session = {
      id: 'evt_s', type: 'checkout.session.completed', created: Math.floor(Date.now() / 1000),
      data: { object: { id: 'cs_test_1', object: 'checkout.session', mode: 'payment', payment_status: 'paid', customer: 'cus_9', invoice: 'in_9', amount_total: 499, currency: 'eur', metadata: { app_id: 'a', user_id: 'u', checkout_type: 'credits', credits: '[{"id":"c","amount":100}]' } } },
    };
    const body = JSON.stringify(session);
    const parsed = await stripe.parseWebhook(signed(body), body);
    const pmt = parsed.normalized as NormalizedPaymentData;
    assert.equal(parsed.eventType, 'payment.succeeded');
    assert.equal(pmt.transactionId, 'in_9');
    assert.equal(pmt.customerId, 'cus_9');
    assert.equal(pmt.amount, '499');
    assert.equal(pmt.checkoutType, 'credits');
  });
});

describe('a refund or a chargeback finds its owner', () => {
  /** Sign a body the way Stripe signs a delivery, with the adapter's secret. */
  function signed(body: string): Record<string, string> {
    const t = Math.floor(Date.now() / 1000);
    const v1 = crypto.createHmac('sha256', 'whsec_x').update(`${t}.${body}`).digest('hex');
    return { 'stripe-signature': `t=${t},v1=${v1}` };
  }

  const invoice = {
    id: 'in_ref', object: 'invoice', customer: 'cus_ref', metadata: {},
    parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_ref', metadata: { app_id: 'test-app', user_id: 'u-ref', checkout_type: 'subscription', tier_key: 'pro' } } },
  };
  const charge = { id: 'ch_ref', object: 'charge', amount: 2000, amount_refunded: 2000, refunded: true, currency: 'eur', customer: 'cus_ref', payment_intent: 'pi_ref', metadata: {} };
  const stripeAnswers = (path: string) => (path.includes('/invoice_payments') ? { data: [{ invoice: 'in_ref' }] } : path.endsWith('/charges/ch_ref') ? charge : path.endsWith('/invoices/in_ref') ? invoice : {});

  it('a fully refunded subscription charge resolves through its invoice', async () => {
    const captured = captureFetch(stripeAnswers);
    try {
      const body = JSON.stringify({ id: 'evt_r', type: 'charge.refunded', created: Math.floor(Date.now() / 1000), data: { object: charge } });
      const parsed = await stripe.parseWebhook(signed(body), body);
      assert.equal(parsed.eventType, 'payment.refunded');
      const pmt = parsed.normalized as NormalizedPaymentData;
      assert.equal(pmt.transactionId, 'in_ref', 'accounted under the invoice the payment was');
      assert.equal(pmt.subscriptionId, 'sub_ref');
      assert.equal(pmt.customerId, 'cus_ref');
      assert.equal(pmt.metadata?.user_id, 'u-ref');
      assert.equal(pmt.checkoutType, 'subscription');
      assert.equal(pmt.amount, '2000');
      assert.equal(pmt.refundedInFull, true);
      assert.ok(captured.calls.some((c) => c.path.endsWith('/invoices/in_ref')), 'the invoice was fetched');
    } finally {
      captured.restore();
    }
  });

  it('a partial refund of a credit pack keeps the charge metadata and says it is partial', async () => {
    const captured = captureFetch(() => ({}));
    try {
      const packCharge = { ...charge, amount_refunded: 500, refunded: false, metadata: { app_id: 'test-app', user_id: 'u-pack', checkout_type: 'credits', credits: '[{"id":"render","amount":100}]' } };
      const body = JSON.stringify({ id: 'evt_p', type: 'charge.refunded', created: Math.floor(Date.now() / 1000), data: { object: packCharge } });
      const pmt = (await stripe.parseWebhook(signed(body), body)).normalized as NormalizedPaymentData;
      assert.equal(pmt.transactionId, 'ch_ref');
      assert.equal(pmt.metadata?.user_id, 'u-pack');
      assert.equal(pmt.checkoutType, 'credits');
      assert.equal(pmt.refundedInFull, false);
      assert.equal(captured.calls.length, 0, 'the checkout metadata on the charge says all there is to know');
    } finally {
      captured.restore();
    }
  });

  it('a chargeback fetches its charge, then the invoice, and says whether the bank took the money', async () => {
    const captured = captureFetch(stripeAnswers);
    try {
      const dispute = { id: 'dp_1', object: 'dispute', charge: 'ch_ref', amount: 2000, currency: 'eur', status: 'needs_response' };
      const body = JSON.stringify({ id: 'evt_d', type: 'charge.dispute.created', created: Math.floor(Date.now() / 1000), data: { object: dispute } });
      const parsed = await stripe.parseWebhook(signed(body), body);
      assert.equal(parsed.eventType, 'payment.disputed');
      const pmt = parsed.normalized as NormalizedPaymentData;
      assert.equal(pmt.disputeStatus, 'open');
      assert.equal(pmt.subscriptionId, 'sub_ref');
      assert.equal(pmt.metadata?.user_id, 'u-ref');
      assert.equal(pmt.amount, '2000');

      const warning = JSON.stringify({ id: 'evt_w', type: 'charge.dispute.created', created: Math.floor(Date.now() / 1000), data: { object: { ...dispute, status: 'warning_needs_response' } } });
      assert.equal(((await stripe.parseWebhook(signed(warning), warning)).normalized as NormalizedPaymentData).disputeStatus, 'inquiry');

      const won = JSON.stringify({ id: 'evt_won', type: 'charge.dispute.closed', created: Math.floor(Date.now() / 1000), data: { object: { ...dispute, status: 'won' } } });
      assert.equal(((await stripe.parseWebhook(signed(won), won)).normalized as NormalizedPaymentData).disputeStatus, 'won');
    } finally {
      captured.restore();
    }
  });

  it('a Paddle adjustment is a refund, or a chargeback when the bank acted', async () => {
    const paddle = new PaddleAdapter({ apiKey: 'k', webhookSecret: 'w', environment: 'sandbox' }, silent);
    const sign = (body: string) => {
      const ts = Math.floor(Date.now() / 1000);
      const h1 = crypto.createHmac('sha256', 'w').update(`${ts}:${body}`).digest('hex');
      return { 'paddle-signature': `ts=${ts};h1=${h1}` };
    };
    const adjustment = { id: 'adj_1', action: 'refund', type: 'partial', transaction_id: 'txn_1', subscription_id: 'sub_p', customer_id: 'ctm_p', currency_code: 'EUR', totals: { total: '500' } };

    const refund = JSON.stringify({ event_id: 'evt_pr', event_type: 'adjustment.created', occurred_at: new Date().toISOString(), data: adjustment });
    const r = await paddle.parseWebhook(sign(refund), refund);
    assert.equal(r.eventType, 'payment.refunded');
    const rp = r.normalized as NormalizedPaymentData;
    assert.equal(rp.transactionId, 'txn_1');
    assert.equal(rp.subscriptionId, 'sub_p');
    assert.equal(rp.customerId, 'ctm_p');
    assert.equal(rp.refundedInFull, false);
    assert.equal(rp.amount, '500');

    const chargeback = JSON.stringify({ event_id: 'evt_pc', event_type: 'adjustment.created', occurred_at: new Date().toISOString(), data: { ...adjustment, action: 'chargeback', type: 'full' } });
    const c = await paddle.parseWebhook(sign(chargeback), chargeback);
    assert.equal(c.eventType, 'payment.disputed');
    assert.equal((c.normalized as NormalizedPaymentData).disputeStatus, 'open');
    assert.equal((c.normalized as NormalizedPaymentData).refundedInFull, true);
  });
});

describe('where a portal may return a customer to', () => {
  const allowed = ['https://app.test', 'https://app.test/callback', 'https://auth.stack.test', '*', '+'];

  it('accepts a URL on a declared origin or the stack, and nothing else', () => {
    assert.equal(assertReturnUrlAllowed('https://app.test/account?x=1', allowed), 'https://app.test/account?x=1');
    assert.equal(assertReturnUrlAllowed('https://auth.stack.test/apps/app/plan', allowed), 'https://auth.stack.test/apps/app/plan');
    assert.throws(() => assertReturnUrlAllowed('https://evil.test/', allowed), /RETURN_URL_NOT_ALLOWED|not on an origin/);
    assert.throws(() => assertReturnUrlAllowed('https://app.test.evil.test/', allowed), /not on an origin/);
    assert.throws(() => assertReturnUrlAllowed('javascript:alert(1)', allowed), /absolute http/);
    assert.throws(() => assertReturnUrlAllowed('/relative', allowed), /absolute http/);
  });
});

describe('erasing a customer at Stripe', () => {
  it('deletes the customer object -- name, address, saved card -- with one DELETE, as the last step of an Art. 17 erasure', async () => {
    const fx = captureFetch(() => ({ id: 'cus_gone', object: 'customer', deleted: true }));
    try {
      await stripe.deleteCustomer('cus_gone');
      assert.deepEqual(fx.calls.map((c) => [c.method, c.path]), [['DELETE', '/v1/customers/cus_gone']]);
    } finally {
      fx.restore();
    }
  });

  it('is not offered by a merchant of record, which keeps its own customer records', () => {
    const paddle = new PaddleAdapter({ apiKey: 'k', webhookSecret: 's', environment: 'sandbox' }, silent);
    assert.equal((paddle as BillingProvider).deleteCustomer, undefined);
  });
});

describe('the checkout in four languages (order S4)', () => {
  it('states the waiver and the terms line in French and Spanish', () => {
    const fr = stripe.checkoutSessionBody({ ...baseInput, locale: 'fr-FR' }) as unknown as SessionForm;
    assert.equal(fr.locale, 'fr');
    assert.match(fr.custom_text.submit.message, /droit de rétractation de 14 jours/);
    assert.match(fr.custom_text.terms_of_service_acceptance?.message ?? '', /\[conditions d'utilisation\]\(https:\/\/operator\.test\/terms\)/);

    const es = stripe.checkoutSessionBody({ ...baseInput, locale: 'es' }) as unknown as SessionForm;
    assert.match(es.custom_text.submit.message, /derecho de desistimiento de 14 días/);
    assert.match(es.custom_text.terms_of_service_acceptance?.message ?? '', /condiciones de uso/);
  });

  it('a tier bought once is a payment, with an invoice', () => {
    const body = stripe.checkoutSessionBody({
      ...baseInput,
      metadata: { ...baseInput.metadata, checkout_type: 'one_time' },
    }) as unknown as SessionForm;
    assert.equal(body.mode, 'payment');
    assert.ok(body.invoice_creation);
  });

  it("puts the checkout's language on a NEW customer once the webhook names them, and never overwrites one they have", async () => {
    let preferred: string[] = [];
    const captured = captureFetch(() => ({ id: 'cus_2', created: 1, invoice_settings: { footer: 'set' }, preferred_locales: preferred }));
    try {
      await stripe.ensureCustomerInvoiceDefaults('cus_2', { locale: 'de-AT' });
      const update = captured.calls.find((c) => c.method === 'POST' && c.form.has('preferred_locales[0]'));
      assert.equal(update?.form.get('preferred_locales[0]'), 'de');

      preferred = ['fr'];
      const before = captured.calls.filter((c) => c.method === 'POST').length;
      await stripe.ensureCustomerInvoiceDefaults('cus_2', { locale: 'es' });
      assert.equal(captured.calls.filter((c) => c.method === 'POST').length, before, 'a language the customer already has stays');
    } finally {
      captured.restore();
    }
  });

  it("sets a RETURNING customer's language to the checkout they are about to see", async () => {
    const captured = captureFetch((path) => (path === '/v1/checkout/sessions' ? { id: 'cs_1', url: 'https://checkout' } : { id: 'cus_3', created: 1 }));
    try {
      await stripe.createCheckoutSession({ ...baseInput, customerId: 'cus_3', locale: 'es-ES' });
      const update = captured.calls.find((c) => c.path === '/v1/customers/cus_3' && c.method === 'POST');
      assert.equal(update?.form.get('preferred_locales[0]'), 'es');
    } finally {
      captured.restore();
    }
  });
});

describe("the operator's own checkout wording (order S7)", () => {
  function adapterWith(files: Record<string, string>): StripeAdapter {
    const dir = mkdtempSync(join(tmpdir(), 'legal-'));
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
    return new StripeAdapter(
      { secretKey: 'sk', webhookSecret: 'wh', termsUrl: 'https://operator.test/terms', legalTexts: new CheckoutLegalTexts(dir, silent) },
      silent,
    );
  }

  it('replaces the waiver per kind and language, and the terms line with its {url}', () => {
    const tuned = adapterWith({
      'checkout-waiver-subscription.de.txt': 'Widerrufen Sie innerhalb von 14 Tagen,\nzahlen Sie anteilig.',
      'checkout-terms.de.txt': 'Ich akzeptiere die [AGB]({url}).',
    });
    const de = tuned.checkoutSessionBody({ ...baseInput, locale: 'de' }) as unknown as SessionForm;
    assert.equal(de.custom_text.submit.message, 'Widerrufen Sie innerhalb von 14 Tagen, zahlen Sie anteilig.');
    assert.equal(de.custom_text.terms_of_service_acceptance?.message, 'Ich akzeptiere die [AGB](https://operator.test/terms).');

    // A kind the operator did not write keeps the built-in.
    const payment = tuned.checkoutSessionBody({ ...baseInput, locale: 'de', metadata: { ...baseInput.metadata, checkout_type: 'one_time' } }) as unknown as SessionForm;
    assert.match(payment.custom_text.submit.message, /digitalen Inhalte sofort/);
  });

  it("uses the operator's English before the built-in in another language", () => {
    const tuned = adapterWith({ 'checkout-waiver-subscription.en.txt': 'Reviewed wording.' });
    const fr = tuned.checkoutSessionBody({ ...baseInput, locale: 'fr' }) as unknown as SessionForm;
    assert.equal(fr.custom_text.submit.message, 'Reviewed wording.');
  });

  it('refuses a text Stripe would refuse (over 1200 characters) and a terms line without {url}', () => {
    const tuned = adapterWith({
      'checkout-waiver-subscription.en.txt': 'x'.repeat(1201),
      'checkout-terms.en.txt': 'I agree.',
    });
    const en = tuned.checkoutSessionBody(baseInput) as unknown as SessionForm;
    assert.match(en.custom_text.submit.message, /14-day right of withdrawal/);
    assert.match(en.custom_text.terms_of_service_acceptance?.message ?? '', /\[Terms of Service\]\(https:\/\/operator\.test\/terms\)/);
  });
});

// "OPERATOR* DEMOAPP" (2026-10-25): a one-time charge names the app through
// Stripe's dynamic suffix; a subscription's charges through its product.
describe("an app's name on the card statement", () => {
  it('rides on a one-time checkout as the payment intent\'s suffix, never on a subscription checkout', () => {
    const once = stripe.checkoutSessionBody({ ...baseInput, metadata: { ...baseInput.metadata, checkout_type: 'one_time' } }, undefined, 'DEMOAPP') as unknown as { payment_intent_data: Record<string, unknown> };
    assert.equal(once.payment_intent_data.statement_descriptor_suffix, 'DEMOAPP');
    const sub = stripe.checkoutSessionBody(baseInput, undefined, 'DEMOAPP') as unknown as Record<string, unknown>;
    assert.equal(JSON.stringify(sub).includes('statement_descriptor'), false);
    const none = stripe.checkoutSessionBody({ ...baseInput, metadata: { ...baseInput.metadata, checkout_type: 'credits' } }) as unknown as { payment_intent_data: Record<string, unknown> };
    assert.equal('statement_descriptor_suffix' in none.payment_intent_data, false);
  });

  it('is set on a product, cleared by null, and the account prefix is read once', async () => {
    const captured = captureFetch((path) => (path.endsWith('/account')
      ? { settings: { card_payments: { statement_descriptor_prefix: 'OPERATOR' }, payments: { statement_descriptor: 'OPERATOR' } } }
      : { id: 'prod_1', name: 'x', active: true, created: 1, updated: 1, metadata: {} }));
    try {
      await stripe.createProduct({ name: 'Demo App — Alles', statementDescriptor: 'OPERATOR* DEMOAPP' });
      assert.equal(captured.calls.at(-1)?.form.get('statement_descriptor'), 'OPERATOR* DEMOAPP');
      await stripe.updateProduct('prod_1', { statementDescriptor: null });
      assert.equal(captured.calls.at(-1)?.form.get('statement_descriptor'), '');
      assert.equal(await stripe.statementDescriptorPrefix(), 'OPERATOR');
      assert.equal(await stripe.statementDescriptorPrefix(), 'OPERATOR');
      assert.equal(captured.calls.filter((c) => c.path.endsWith('/account')).length, 1);
    } finally {
      captured.restore();
    }
  });
});
