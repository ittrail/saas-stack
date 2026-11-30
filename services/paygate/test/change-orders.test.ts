/**
 * A plan change is an order (2026-10-25): a customer who already pays and
 * moves to another tier or cycle gets the order page, with what the change
 * charges today from the provider's preview, and the change is made only by
 * "Zahlungspflichtig bestellen" — once, for the moment the preview was taken.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { BillingProvider, Logger } from '@saas-stack/shared';
import { billingConfig, checkoutOrders } from '@saas-stack/db';
import { CheckoutOrderService, CHANGE_ORDER_TTL_MS, type ChangeOrderDeps } from '../src/services/checkout-orders.js';
import { CheckoutLegalTexts } from '../src/services/checkout-legal-texts.js';

const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent; } } as unknown as Logger;
const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const NOW = new Date('2026-10-25T12:00:00Z');

/** One order row and one tier: enough of drizzle's builder for the service. */
function fakeDb() {
  const state: { row: Record<string, unknown> | null } = { row: null };
  const tier = { configData: { monthlyPrice: '5.99', annualPrice: '49.99', currency: 'EUR' }, displayName: { en: 'Everything', de: 'Alles' } };
  const db = {
    state,
    insert: () => ({ values: (v: Record<string, unknown>) => ({ returning: async () => { state.row = { id: ID, confirmedAt: null, failure: null, ...v }; return [{ id: ID }]; } }) }),
    update: () => ({
      set: (v: Record<string, unknown>) => ({
        where: () => {
          const apply = () => { Object.assign(state.row!, v); };
          return {
            // The claim: only an order not confirmed yet is taken.
            returning: async () => {
              if (v.confirmedAt instanceof Date && state.row!.confirmedAt) return [];
              apply();
              return [{ id: ID }];
            },
            then: (resolve: (x: unknown) => void) => { apply(); resolve(undefined); },
          };
        },
      }),
    }),
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          limit: async () => (table === checkoutOrders ? (state.row ? [state.row] : []) : table === billingConfig ? [tier] : []),
        }),
      }),
    }),
  };
  return db;
}

function provider(preview = { dueNow: '41.10', currency: 'EUR', nextBillingAt: '2027-10-25T12:00:00.000Z' }) {
  const calls: Array<{ subscriptionId: string; priceId: string; prorationDate?: number }> = [];
  const p = {
    calls,
    previewSubscriptionChange: async (subscriptionId: string, priceId: string, opts?: { prorationDate?: number }) => {
      calls.push({ subscriptionId, priceId, prorationDate: opts?.prorationDate });
      return { ...preview, prorationDate: opts!.prorationDate! };
    },
  };
  return p as unknown as BillingProvider & { calls: typeof calls };
}

function service(db: unknown, changes: ChangeOrderDeps | undefined) {
  return new CheckoutOrderService(db as never, {
    enabled: true, portalUrl: 'https://auth.example', taxBehavior: 'inclusive',
    legalTexts: new CheckoutLegalTexts(undefined, silent), changes,
  }, silent);
}

function recorder(fail?: Error) {
  const made: Array<Record<string, unknown>> = [];
  const mailed: Array<Record<string, unknown>> = [];
  const deps: ChangeOrderDeps = {
    change: async (input) => { if (fail) throw fail; made.push(input); },
    confirmed: async (input) => { mailed.push(input); },
  };
  return { deps, made, mailed };
}

const INPUT = {
  appId: 'demoapp', userId: '11111111-2222-4333-8444-555555555555', tier: 'alles', billingCycle: 'yearly' as const,
  previousTier: 'alles', previousCycle: 'monthly', subscriptionId: 'sub_1', priceId: 'price_alles_yearly',
  locale: 'de', termsUrl: 'https://demoapp.example/agb', doneUrl: 'https://auth.example/apps/demoapp/plan?changed=1',
};

describe('a plan change ordered on the order page', () => {
  it('is handed out as the order page, with the preview frozen on the order', async () => {
    const db = fakeDb();
    const p = provider();
    const out = await service(db, recorder().deps).createChange(INPUT, p, NOW);
    assert.equal(out.checkoutUrl, `https://auth.example/order/${ID}`);
    assert.deepEqual(p.calls, [{ subscriptionId: 'sub_1', priceId: 'price_alles_yearly', prorationDate: NOW.getTime() / 1000 }]);
    const row = db.state.row!;
    assert.equal(row.kind, 'change');
    assert.equal(row.dueNow, '41.10');
    assert.equal(row.amountValue, '49.99', 'the new yearly price');
    assert.equal(row.providerSessionUrl, INPUT.doneUrl);
    assert.equal((row.prorationDate as Date).getTime(), NOW.getTime());
    assert.equal((row.expiresAt as Date).getTime(), NOW.getTime() + CHANGE_ORDER_TTL_MS);

    const view = await service(db, recorder().deps).view(ID, NOW);
    assert.equal(view!.kind, 'change');
    assert.equal(view!.dueNow, '41.10');
    assert.equal(view!.nextBillingAt, '2027-10-25T12:00:00.000Z');
    assert.equal(view!.previousTier, 'alles');
    assert.ok(view!.waiver, 'the immediate-start consent of a subscription');
  });

  it('is made once, for the moment the customer was shown, and confirmed by mail', async () => {
    const db = fakeDb();
    const { deps, made, mailed } = recorder();
    const orders = service(db, deps);
    await orders.createChange(INPUT, provider(), NOW);
    const later = new Date(NOW.getTime() + 60_000);
    assert.deepEqual(await orders.confirm(ID, '203.0.113.9', later), { url: INPUT.doneUrl });
    assert.deepEqual(made, [{ appId: 'demoapp', userId: INPUT.userId, tier: 'alles', billingCycle: 'yearly', prorationDate: NOW.getTime() / 1000 }]);
    assert.equal(mailed.length, 1);
    assert.equal(mailed[0].dueNow, '41.10');
    assert.ok(db.state.row!.confirmedAt instanceof Date);

    // A second press goes on to the plan page and changes nothing again.
    assert.deepEqual(await orders.confirm(ID, undefined, later), { url: INPUT.doneUrl });
    assert.equal(made.length, 1);
    assert.equal(mailed.length, 1);
  });

  it('gives the press back when the provider refuses, and keeps the reason for the page', async () => {
    const db = fakeDb();
    const orders = service(db, recorder(new Error('Your card was declined.')).deps);
    await orders.createChange(INPUT, provider(), NOW);
    assert.deepEqual(await orders.confirm(ID, undefined, NOW), { failed: 'Your card was declined.' });
    assert.equal(db.state.row!.confirmedAt, null);
    assert.equal((await orders.view(ID, NOW))!.failure, 'Your card was declined.');
  });

  it('expires unmade after half an hour', async () => {
    const db = fakeDb();
    const { deps, made } = recorder();
    const orders = service(db, deps);
    await orders.createChange(INPUT, provider(), NOW);
    assert.deepEqual(await orders.confirm(ID, undefined, new Date(NOW.getTime() + CHANGE_ORDER_TTL_MS + 1)), { expired: true });
    assert.equal(made.length, 0);
  });

  it('is offered only where the order page, the change wiring and a preview all exist', () => {
    const p = provider();
    assert.equal(service(fakeDb(), recorder().deps).orderStepUrl('demoapp', p), 'https://auth.example/apps/demoapp/order');
    assert.equal(service(fakeDb(), undefined).orderStepUrl('demoapp', p), null);
    assert.equal(service(fakeDb(), recorder().deps).orderStepUrl('demoapp', {} as BillingProvider), null);
  });
});
