/**
 * Order S10: a tier bought once, through the real webhook handler — the
 * grant, the running subscription ended and detached, the row showing the
 * lifetime tier, the confirmation with the contract; and a refund taking it
 * all back. Order S23: the ended subscription's unused term goes back to the
 * card, not to a balance; a store subscription keeps running.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Logger, WebhookEvent } from '@saas-stack/shared';
import { processWebhookEvent } from '../src/routes/webhooks.js';
import { entitlementGrants, financialTransactions } from '@saas-stack/db';

const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent; } } as unknown as Logger;

function harness(opts: {
  sub?: Record<string, unknown>;
  grants?: Array<Record<string, unknown>>;
  fallback?: string | null;
  storeGrants?: Array<Record<string, unknown>>;
  cancelFails?: boolean;
  refund?: { amount: number; currency: string } | null;
} = {}) {
  const grants: Array<Record<string, unknown>> = [...(opts.grants ?? [])];
  const money: Array<Record<string, unknown>> = [];
  const updates: Array<Record<string, unknown>> = [];
  const rows: Array<Record<string, unknown>> = [];
  const cancels: Array<{ id: string; effective: string; opts?: unknown }> = [];
  const mails: Array<Record<string, unknown>> = [];
  const db = {
    insert: (table: unknown) => ({
      values: (v: Record<string, unknown>) => {
        if (table === financialTransactions) { money.push(v); return Promise.resolve(); }
        return {
          onConflictDoNothing: () => ({
            returning: async () => {
              if (table !== entitlementGrants) return [];
              if (grants.some((g) => g.externalId === v.externalId)) return [];
              grants.push({ ...v, id: `g${grants.length + 1}` });
              return [{ id: `g${grants.length}` }];
            },
          }),
        };
      },
    }),
    select: () => ({
      from: (table: unknown) => ({
        where: () => {
          const result = table === entitlementGrants ? grants.filter((g) => g.status === 'active') : [{ configData: { credits: [] } }];
          return Object.assign(Promise.resolve(result), { limit: async () => result });
        },
      }),
    }),
    update: () => ({ set: (v: Record<string, unknown>) => ({ where: async () => { updates.push(v); } }) }),
  };
  const current = { tier: 'plus', status: 'active', providerSubscriptionId: 'sub_plus', providerCustomerId: 'cus_1', cancelAtPeriodEnd: false, ...(opts.sub ?? {}) };
  const changed: string[] = [];
  const subscriptionService = {
    getSubscription: async () => current,
    createOrUpdate: async (_a: string, _u: string, data: Record<string, unknown>) => { rows.push(data); return data; },
    notifyChanged: (_a: string, u: string) => { changed.push(u); },
  };
  const refunds: Array<{ id: string; share: number; reason: string }> = [];
  const billingProvider = {
    cancelSubscription: async (id: string, effective: string, o?: unknown) => {
      if (opts.cancelFails) throw new Error('stripe down');
      cancels.push({ id, effective, opts: o });
      return {};
    },
    refundUnusedTerm: async (id: string, share: number, reason: string) => {
      refunds.push({ id, share, reason });
      return opts.refund === undefined ? { amount: 3999, currency: 'EUR' } : opts.refund;
    },
  };
  const notifications = {
    notify: async (m: Record<string, unknown>) => { mails.push(m); return 'sent'; },
    planDisplayName: async (_a: string, tier: string) => tier,
  };
  const creditService = { handleTierChange: async () => undefined };
  const entitlements = { lifetimeTier: async () => opts.fallback ?? null, liveGrants: async () => opts.storeGrants ?? [] };
  const run = (event: WebhookEvent) => processWebhookEvent(
    event, 'demoapp', db as never, creditService as never, subscriptionService as never, { getCurrent: async () => null, withdraw: async () => false } as never,
    notifications as never, silent, billingProvider as never, entitlements as never,
  );
  return { run, grants, money, rows, cancels, refunds, mails, updates, changed };
}

const paid: WebhookEvent = {
  eventId: 'evt_1', eventType: 'payment.succeeded', occurredAt: '2026-10-23T12:00:00Z', data: {},
  normalized: {
    transactionId: 'in_once_1', customerId: 'cus_1', amount: '14999', currency: 'EUR', checkoutType: 'one_time',
    metadata: { app_id: 'demoapp', user_id: 'u1', checkout_type: 'one_time', tier_key: 'alles' },
  },
};

describe('a tier bought once', () => {
  it('is granted for good, ends the running subscription without a balance credit and detaches the row from it', async () => {
    const h = harness();
    await h.run(paid);
    assert.deepEqual(h.grants.map((g) => [g.source, g.tier, g.kind, g.externalId, g.amountValue]), [['one_time', 'alles', 'lifetime', 'in_once_1', '149.99']]);
    // No `prorate`: Stripe's proration lands on the customer's balance, which
    // no later invoice would ever use (S23).
    assert.deepEqual(h.cancels, [{ id: 'sub_plus', effective: 'immediately', opts: undefined }]);
    const row = h.rows[0];
    assert.equal(row.tier, 'alles');
    assert.equal(row.status, 'active');
    assert.equal(row.detachedProviderSubscriptionId, 'sub_plus');
    assert.ok(row.cancelledAt instanceof Date, 'the detachment marker');
    const mail = h.mails.find((m) => m.key === 'purchase.lifetime')!;
    assert.deepEqual(mail.contract, { kind: 'payment' });
    assert.equal(h.money[0].type, 'one_time_purchase');
  });

  it("refunds the unused share of the subscription's last invoice to the card, and says how much (S23)", async () => {
    const DAY = 86_400_000;
    const now = Date.now();
    const h = harness({ sub: { billingCycle: 'yearly', currentPeriodStart: new Date(now - 73 * DAY), currentPeriodEnd: new Date(now + 292 * DAY) } });
    await h.run(paid);
    assert.equal(h.refunds.length, 1);
    assert.equal(h.refunds[0].id, 'sub_plus');
    assert.ok(Math.abs(h.refunds[0].share - 0.8) < 0.001, `share ${h.refunds[0].share}`);
    const vars = h.mails.find((m) => m.key === 'purchase.lifetime')!.vars as Record<string, unknown>;
    assert.equal(vars.refundAmount, '39.99');
    assert.equal(vars.refundCurrency, 'EUR');
  });

  it('refunds nothing when the subscription could not be ended — it is still charging', async () => {
    const DAY = 86_400_000;
    const now = Date.now();
    const h = harness({ cancelFails: true, sub: { currentPeriodStart: new Date(now - DAY), currentPeriodEnd: new Date(now + DAY) } });
    await h.run(paid);
    assert.equal(h.refunds.length, 0);
    assert.equal((h.mails.find((m) => m.key === 'purchase.lifetime')!.vars as Record<string, unknown>).refundAmount, undefined);
  });

  it('leaves a store subscription running, and the confirmation says to cancel it in the store (S23)', async () => {
    const until = new Date(Date.now() + 200 * 86_400_000);
    const h = harness({ sub: { tier: 'plus', providerSubscriptionId: null }, storeGrants: [{ source: 'apple', kind: 'subscription', tier: 'plus', expiresAt: until }] });
    await h.run(paid);
    assert.equal(h.cancels.length, 0);
    assert.equal(h.refunds.length, 0);
    const vars = h.mails.find((m) => m.key === 'purchase.lifetime')!.vars as Record<string, unknown>;
    assert.equal(vars.storeName, 'App Store');
    assert.equal(vars.storeUntilIso, until.toISOString());
  });

  it('is granted once however often the provider delivers it', async () => {
    const h = harness();
    await h.run(paid);
    await h.run({ ...paid, eventId: 'evt_2' });
    assert.equal(h.grants.length, 1);
    assert.equal(h.cancels.length, 1);
  });

  it('without a running subscription ends nothing and marks nothing detached', async () => {
    const h = harness({ sub: { tier: 'free', providerSubscriptionId: null } });
    await h.run(paid);
    assert.equal(h.cancels.length, 0);
    assert.equal(h.rows[0].detachedProviderSubscriptionId, undefined);
    assert.equal(h.rows[0].cancelledAt, undefined);
  });

  it('a full refund revokes the grant and returns the row to what is left', async () => {
    const h = harness({
      sub: { tier: 'alles', providerSubscriptionId: null },
      grants: [{ id: 'g1', source: 'one_time', tier: 'alles', status: 'active', externalId: 'in_once_1' }],
      fallback: null,
    });
    await h.run({
      eventId: 'evt_r', eventType: 'payment.refunded', occurredAt: '2026-10-24T12:00:00Z', data: {},
      normalized: { transactionId: 'in_once_1', amount: '14999', currency: 'EUR', checkoutType: 'one_time', refundedInFull: true, metadata: { user_id: 'u1', tier_key: 'alles', checkout_type: 'one_time' } },
    });
    assert.equal(h.updates[0].status, 'revoked');
    assert.deepEqual([h.rows[0].tier, h.rows[0].status], ['free', 'cancelled']);
    assert.ok(h.mails.some((m) => m.key === 'subscription.ended'));
    assert.deepEqual(h.changed, ['u1'], 'the app is told (S13)');
  });
});
