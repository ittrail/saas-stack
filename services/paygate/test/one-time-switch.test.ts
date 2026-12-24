/**
 * Order S23: buying a tier once while a subscription runs. A Stripe
 * subscription ends at once and the unused share of its last paid invoice
 * goes back to the card — and the customer sees that amount BEFORE they
 * confirm. A store subscription cannot be refunded by the stack: it keeps
 * running, and the customer is told to cancel it in the store.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Logger } from '@saas-stack/shared';
import { quoteOneTimeSwitch, unusedRefundAmount } from '../src/services/one-time-switch.js';
import { StripeAdapter } from '../src/adapters/stripe/index.js';

const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent; } } as unknown as Logger;

const NOW = new Date('2026-10-23T12:00:00Z');
const DAY = 86_400_000;

describe('the unused share of a paid term', () => {
  it('is a share of what the last invoice took, rounded down to the cent', () => {
    assert.equal(unusedRefundAmount(4999, 0.8), 3999);
    assert.equal(unusedRefundAmount(4999, 1.5), 4999, 'never more than was paid');
    assert.equal(unusedRefundAmount(4999, -0.1), 0);
    assert.equal(unusedRefundAmount(0, 0.5), 0);
  });
});

describe('Stripe, asked what the unused term is worth', () => {
  it('answers from the last paid invoice and refunds nothing', async () => {
    const calls: Array<{ method: string; path: string }> = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ method: (init?.method ?? 'GET').toUpperCase(), path: new URL(String(url)).pathname });
      return new Response(JSON.stringify({ latest_invoice: { id: 'in_1', amount_paid: 4999, currency: 'eur', payments: { data: [{ payment: { payment_intent: 'pi_1' } }] } } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
    try {
      const out = await new StripeAdapter({ secretKey: 'sk', webhookSecret: 'wh' }, silent).quoteUnusedTermRefund('sub_plus', 0.8);
      assert.deepEqual(out, { amount: 3999, currency: 'EUR' });
    } finally {
      globalThis.fetch = original;
    }
    assert.deepEqual(calls.map((c) => c.method), ['GET'], 'nothing is refunded by a quote');
  });
});

describe('the quote for buying once', () => {
  function deps(opts: { sub?: Record<string, unknown>; grants?: Array<Record<string, unknown>>; refund?: { amount: number; currency: string } | null; noQuote?: boolean }) {
    const asked: Array<{ id: string; share: number }> = [];
    return {
      asked,
      deps: {
        subscriptionService: { getSubscription: async () => ({ tier: 'free', status: 'active', providerSubscriptionId: null, ...(opts.sub ?? {}) }) },
        entitlements: {
          liveGrants: async () => opts.grants ?? [],
          get: async () => ({ sources: [{ source: 'apple', manageUrl: 'https://apps.apple.com/account/subscriptions' }] }),
        },
        billingProvider: opts.noQuote ? {} : {
          quoteUnusedTermRefund: async (id: string, share: number) => { asked.push({ id, share }); return opts.refund === undefined ? { amount: 3999, currency: 'EUR' } : opts.refund; },
        },
      },
    };
  }

  it('for a running Stripe subscription: it ends now, and this much goes back to the card', async () => {
    const d = deps({ sub: { tier: 'plus', billingCycle: 'yearly', providerSubscriptionId: 'sub_plus', currentPeriodStart: new Date(NOW.getTime() - 73 * DAY), currentPeriodEnd: new Date(NOW.getTime() + 292 * DAY) } });
    const quote = await quoteOneTimeSwitch(d.deps as never, 'demoapp', 'u1', NOW);
    assert.deepEqual(quote.subscription, { tier: 'plus', billingCycle: 'yearly', endsNow: true, refund: { amount: '39.99', currency: 'EUR' }, share: 0.8 });
    assert.equal(quote.store, null);
    assert.equal(d.asked[0].id, 'sub_plus');
    // A licence for the running term works offline until the term is over.
    const licence = { plan: 'plus', graceUntil: new Date(NOW.getTime() + 292 * DAY).toISOString() };
    const licensed = await quoteOneTimeSwitch({ ...d.deps, licences: { getCurrent: async () => licence } } as never, 'demoapp', 'u1', NOW);
    assert.deepEqual([licensed.subscription?.endsNow, licensed.subscription?.refund], [true, null]);
    const other = await quoteOneTimeSwitch({ ...d.deps, licences: { getCurrent: async () => ({ ...licence, plan: 'team' }) } } as never, 'demoapp', 'u1', NOW);
    assert.ok(other.subscription?.refund);
    assert.ok(Math.abs(d.asked[0].share - 0.8) < 1e-9);
  });

  it('without a known period, or a provider that cannot say, it still ends — with no amount promised', async () => {
    const noPeriod = await quoteOneTimeSwitch(deps({ sub: { tier: 'plus', providerSubscriptionId: 'sub_plus' } }).deps as never, 'demoapp', 'u1', NOW);
    assert.equal(noPeriod.subscription?.refund, null);
    const noQuote = await quoteOneTimeSwitch(deps({ noQuote: true, sub: { tier: 'plus', providerSubscriptionId: 'sub_plus', currentPeriodStart: new Date(NOW.getTime() - DAY), currentPeriodEnd: new Date(NOW.getTime() + DAY) } }).deps as never, 'demoapp', 'u1', NOW);
    assert.equal(noQuote.subscription?.endsNow, true);
    assert.equal(noQuote.subscription?.refund, null);
  });

  it('for a store subscription: nothing refunded, it runs to the end of its term, cancelled in the store', async () => {
    const until = new Date(NOW.getTime() + 200 * DAY);
    const quote = await quoteOneTimeSwitch(deps({ grants: [{ source: 'apple', kind: 'subscription', tier: 'plus', expiresAt: until }] }).deps as never, 'demoapp', 'u1', NOW);
    assert.equal(quote.subscription, null);
    assert.deepEqual(quote.store, { source: 'apple', storeName: 'App Store', tier: 'plus', until: until.toISOString(), manageUrl: 'https://apps.apple.com/account/subscriptions' });
  });

  it('with nothing running, there is nothing to say', async () => {
    assert.deepEqual(await quoteOneTimeSwitch(deps({}).deps as never, 'demoapp', 'u1', NOW), { subscription: null, store: null });
  });
});
