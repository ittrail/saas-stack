/**
 * What a registration does to an app's tiers at the payment provider:
 * order S1 (an annual-only tier), S9 (`listed`), S10 (`oneTimePrice`), and the
 * gap S10 exposed — an interval declared on a tier AFTER its product existed
 * was silently never priced, so the table offered what checkout could not sell.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import type { BillingProvider, Logger } from '@saas-stack/shared';
import { internalBillingRoutes } from '../src/routes/internal.js';

const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent; } } as unknown as Logger;

interface Row { appId: string; configType: string; configKey: string; configData: unknown; providerProductId: string | null; providerPriceIds: unknown }

/** Just enough of drizzle for internal.ts: findMany, insert…onConflictDoUpdate, update…where. */
function fakeDb(rows: Row[]) {
  const key = (r: { configType: string; configKey: string }) => `${r.configType}:${r.configKey}`;
  return {
    rows,
    query: { billingConfig: { findMany: async () => rows.map((r) => ({ ...r })) } },
    insert: () => ({
      values: (v: Row) => ({
        onConflictDoUpdate: async ({ set }: { set: Partial<Row> }) => {
          const found = rows.find((r) => key(r) === key(v));
          if (found) Object.assign(found, set);
          else rows.push({ ...v });
        },
      }),
    }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    delete: () => ({ where: async () => undefined }),
  };
}

function fakeProvider() {
  const prices: Array<{ productId: string; type: string; billingPeriod?: string; amount: string }> = [];
  let n = 0;
  const provider = {
    getProduct: async (productId: string) => ({ productId, metadata: { app_id: 'demoapp' } }),
    createProduct: async () => ({ productId: `prod_${++n}` }),
    createPrice: async (productId: string, input: { type: string; billingPeriod?: string; amount: string }) => {
      prices.push({ productId, ...input });
      return { priceId: `price_${prices.length}` };
    },
  } as unknown as BillingProvider;
  return { provider, prices };
}

async function register(db: ReturnType<typeof fakeDb>, provider: BillingProvider, tiers: unknown[]) {
  const app = Fastify();
  await app.register(internalBillingRoutes({ billingProvider: provider, db: db as never, platformAdminKey: 'k', notifications: { invalidateApp() {} } as never, logger: silent }));
  const res = await app.inject({
    method: 'POST', url: '/internal/apps/billing', headers: { authorization: 'Bearer k' },
    payload: { appId: 'demoapp', appDisplayName: 'Demo App', provider: 'stripe', tiers, renewalReminder: { yearlyDays: 14 } },
  });
  await app.close();
  assert.equal(res.statusCode, 201, res.body);
  return res.json() as { tiers: Array<{ key: string; provider_price_ids: Record<string, string> }> };
}

const name = { en: 'X' };

describe('tier convergence', () => {
  it('prices an annual-only tier yearly, a one-time price as a one_time price, and stores listed', async () => {
    const db = fakeDb([]);
    const { provider, prices } = fakeProvider();
    const out = await register(db, provider, [
      { key: 'plus', displayName: name, annualPrice: '9.99' },
      { key: 'alles', displayName: name, monthlyPrice: '5.99', annualPrice: '49.99', oneTimePrice: '149.99' },
      { key: 'alles-code', displayName: name, annualPrice: '24.99', listed: false },
    ]);
    assert.deepEqual(Object.keys(out.tiers[0].provider_price_ids), ['yearly']);
    assert.deepEqual(Object.keys(out.tiers[1].provider_price_ids).sort(), ['monthly', 'once', 'yearly']);
    assert.deepEqual(prices.find((p) => p.amount === '14999'), { productId: 'prod_2', type: 'one_time', amount: '14999', currency: 'EUR', metadata: { app_id: 'demoapp', tier_key: 'alles', interval: 'once' } });
    const code = db.rows.find((r) => r.configKey === 'alles-code')!;
    assert.equal((code.configData as { listed: boolean }).listed, false);
    assert.equal((db.rows.find((r) => r.configKey === 'plus')!.configData as { listed: boolean }).listed, true);
    const settings = db.rows.find((r) => r.configType === 'settings')!;
    assert.deepEqual(settings.configData, { tierAfterRegistration: 'free', renewalReminder: { yearlyDays: 14 } });
  });

  it('creates the price for an interval declared on an EXISTING tier, on its existing product', async () => {
    const db = fakeDb([{
      appId: 'demoapp', configType: 'tier', configKey: 'alles',
      configData: { monthlyPrice: '5.99', annualPrice: '49.99', currency: 'EUR' },
      providerProductId: 'prod_old', providerPriceIds: { monthly: 'price_m', yearly: 'price_y' },
    }]);
    const { provider, prices } = fakeProvider();
    const out = await register(db, provider, [
      { key: 'alles', displayName: name, monthlyPrice: '5.99', annualPrice: '49.99', oneTimePrice: '149.99' },
    ]);
    assert.equal(prices.length, 1, 'only the new interval is priced');
    assert.equal(prices[0].productId, 'prod_old');
    assert.deepEqual(out.tiers[0].provider_price_ids, { monthly: 'price_m', yearly: 'price_y', once: 'price_1' });
  });

  it('stops selling an interval the tier no longer declares', async () => {
    const db = fakeDb([{
      appId: 'demoapp', configType: 'tier', configKey: 'plus',
      configData: { monthlyPrice: '0.99', annualPrice: '9.99', currency: 'EUR' },
      providerProductId: 'prod_old', providerPriceIds: { monthly: 'price_m', yearly: 'price_y' },
    }]);
    const { provider } = fakeProvider();
    const out = await register(db, provider, [{ key: 'plus', displayName: name, annualPrice: '9.99' }]);
    assert.deepEqual(out.tiers[0].provider_price_ids, { yearly: 'price_y' });
  });
});

// "OPERATOR* DEMOAPP" on the card statement (2026-10-25). A product's
// statement_descriptor is the WHOLE text of its subscription charges, so the
// account's prefix is written in front of the app's suffix.
describe("an app's statement descriptor suffix", () => {
  function describingProvider(prefix: string | null | Error = 'OPERATOR', owner: string | null = 'demoapp') {
    const created: Array<Record<string, unknown>> = [];
    const updated: Array<{ productId: string; data: Record<string, unknown> }> = [];
    const archived: string[] = [];
    let n = 0;
    const provider = {
      createProduct: async (input: Record<string, unknown>) => { created.push(input); return { productId: `prod_${++n}` }; },
      getProduct: async (productId: string) => ({ productId, metadata: owner ? { app_id: owner } : undefined }),
      archiveProduct: async (productId: string) => { archived.push(productId); },
      updateProduct: async (productId: string, data: Record<string, unknown>) => { updated.push({ productId, data }); return { productId }; },
      createPrice: async () => ({ priceId: `price_${++n}` }),
      statementDescriptorPrefix: async () => { if (prefix instanceof Error) throw prefix; return prefix; },
    } as unknown as BillingProvider;
    return { provider, created, updated, archived };
  }

  async function registerWith(db: ReturnType<typeof fakeDb>, provider: BillingProvider, suffix?: string) {
    const app = Fastify();
    await app.register(internalBillingRoutes({ billingProvider: provider, db: db as never, platformAdminKey: 'k', notifications: { invalidateApp() {} } as never, logger: silent }));
    const res = await app.inject({
      method: 'POST', url: '/internal/apps/billing', headers: { authorization: 'Bearer k' },
      payload: { appId: 'demoapp', appDisplayName: 'Demo App', provider: 'stripe', tiers: [{ key: 'alles', displayName: name, monthlyPrice: '5.99' }], ...(suffix !== undefined ? { statementDescriptorSuffix: suffix } : {}) },
    });
    await app.close();
    return res;
  }

  async function remove(db: ReturnType<typeof fakeDb>, provider: BillingProvider) {
    const app = Fastify();
    await app.register(internalBillingRoutes({ billingProvider: provider, db: db as never, platformAdminKey: 'k', notifications: { invalidateApp() {} } as never, logger: silent }));
    await app.inject({ method: 'DELETE', url: '/internal/apps/demoapp/billing', headers: { authorization: 'Bearer k' } });
    await app.close();
  }

  it('puts "<prefix>* <suffix>" on a new tier product, and keeps the suffix for one-time checkouts', async () => {
    const db = fakeDb([]);
    const { provider, created } = describingProvider();
    assert.equal((await registerWith(db, provider, 'Demo App')).statusCode, 201);
    assert.equal(created[0].statementDescriptor, 'OPERATOR* DEMO APP');
    const settings = db.rows.find((r) => r.configType === 'settings')!;
    assert.equal((settings.configData as { statementDescriptorSuffix?: string }).statementDescriptorSuffix, 'DEMO APP');
  });

  it('writes it onto an existing product, and removes it once the app stops declaring it', async () => {
    const db = fakeDb([{ appId: 'demoapp', configType: 'tier', configKey: 'alles', configData: { monthlyPrice: '5.99', currency: 'EUR' }, providerProductId: 'prod_old', providerPriceIds: { monthly: 'price_m' } }]);
    const { provider, updated } = describingProvider();
    await registerWith(db, provider, 'DEMOAPP');
    await registerWith(db, provider);
    assert.deepEqual(updated, [
      { productId: 'prod_old', data: { statementDescriptor: 'OPERATOR* DEMOAPP' } },
      { productId: 'prod_old', data: { statementDescriptor: null } },
    ]);
  });

  it('touches only a product made for this app, whatever the row names', async () => {
    const row = () => ({ appId: 'demoapp', configType: 'tier', configKey: 'alles', configData: { currency: 'EUR' }, providerProductId: 'prod_old', providerPriceIds: { monthly: 'price_m' } });
    for (const owner of ['otherapp', null]) {
      const p = describingProvider('OPERATOR', owner);
      assert.equal((await registerWith(fakeDb([row()]), p.provider, 'DEMOAPP')).statusCode, 201);
      await remove(fakeDb([row()]), p.provider);
      assert.deepEqual([p.updated, p.archived], [[], []]);
    }
    const own = describingProvider();
    await remove(fakeDb([row()]), own.provider);
    assert.deepEqual(own.archived, ['prod_old']);
    // A price is not created on another app's product either.
    const unpriced = { ...row(), providerPriceIds: {} };
    assert.equal((await registerWith(fakeDb([unpriced]), describingProvider('OPERATOR', 'otherapp').provider)).statusCode, 409);
    assert.equal((await registerWith(fakeDb([unpriced]), describingProvider('OPERATOR', null).provider)).statusCode, 201, 'the operator may have made the product by hand');
  });

  it('leaves the products alone when the prefix cannot be read, or the account has none', async () => {
    const db = fakeDb([{ appId: 'demoapp', configType: 'tier', configKey: 'alles', configData: { monthlyPrice: '5.99', currency: 'EUR' }, providerProductId: 'prod_old', providerPriceIds: { monthly: 'price_m' } }]);
    const down = describingProvider(new Error('Stripe is down'));
    assert.equal((await registerWith(db, down.provider, 'DEMOAPP')).statusCode, 201, 'a registration never fails over it');
    assert.deepEqual(down.updated, []);
    const none = describingProvider(null);
    await registerWith(db, none.provider, 'DEMOAPP');
    assert.deepEqual(none.updated, [], 'a suffix alone would be the whole statement text, without the company');
  });

  it('always fits 22 characters: a prefix of up to 10, "* ", a suffix of up to 10', async () => {
    const db = fakeDb([]);
    const { provider, created } = describingProvider('OPERATORXX');
    await registerWith(db, provider, 'DEMOAPPXXX');
    assert.equal(created[0].statementDescriptor, 'OPERATORXX* DEMOAPPXXX');
  });

  it('refuses a suffix Stripe would refuse', async () => {
    for (const bad of ['', '12345', 'DEMOAPP*', 'DEMOAPP.COM!', 'ELEVENCHARS', "O'BRIEN", 'DEMOÄPP']) {
      const res = await registerWith(fakeDb([]), describingProvider().provider, bad);
      assert.equal(res.statusCode, 400, bad);
    }
  });
});
