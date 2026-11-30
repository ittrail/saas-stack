/**
 * Order S21: the stack's order page in front of Stripe's. A checkout is handed
 * out as the order page; the provider's page is released only by the button
 * that names the obligation to pay, and that press is recorded.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Logger } from '@saas-stack/shared';
import { CheckoutOrderService } from '../src/services/checkout-orders.js';
import { CheckoutLegalTexts } from '../src/services/checkout-legal-texts.js';

const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent; } } as unknown as Logger;
const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

function fakeDb(tierConfig: Record<string, unknown>) {
  const rows: Array<Record<string, unknown>> = [];
  const updates: Array<Record<string, unknown>> = [];
  let selectCall = 0;
  const db = {
    rows, updates,
    insert: () => ({ values: (v: Record<string, unknown>) => ({ returning: async () => { rows.push({ id: ID, ...v, confirmedAt: null }); return [{ id: ID }]; } }) }),
    update: () => ({ set: (v: Record<string, unknown>) => ({ where: async () => { updates.push(v); Object.assign(rows[0], v); } }) }),
    select: () => ({
      from: () => ({
        where: () => {
          selectCall += 1;
          const result = Promise.resolve(selectCall === 1 || rows.length === 0 ? [{ configData: tierConfig, displayName: { en: 'Everything', de: 'Alles' } }] : []);
          return Object.assign(result, { limit: async () => (rows.length && selectCall > 1 ? rows : [{ configData: tierConfig, displayName: { en: 'Everything', de: 'Alles' } }]) });
        },
      }),
    }),
  };
  return db;
}

function service(db: unknown, enabled = true) {
  return new CheckoutOrderService(db as never, {
    enabled, portalUrl: 'https://auth.example', taxBehavior: 'inclusive', legalTexts: new CheckoutLegalTexts(undefined, silent),
  }, silent);
}

const session = { checkoutId: 'cs_test_1', checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_1', expiresAt: '2026-10-24T12:00:00.000Z' };

describe('a checkout is handed out as the order page', () => {
  it('records what is offered and answers with the order page, not Stripe', async () => {
    const db = fakeDb({ annualPrice: '49.99', monthlyPrice: '5.99', currency: 'EUR' });
    const out = await service(db).wrap(
      { appId: 'demoapp', userId: 'u1', kind: 'subscription', tier: 'alles', billingCycle: 'yearly', locale: 'de', termsUrl: 'https://demoapp.example/agb' },
      session,
    );
    assert.equal(out.checkoutUrl, `https://auth.example/order/${ID}`);
    assert.equal(out.orderId, ID);
    assert.equal(db.rows[0].providerSessionUrl, session.checkoutUrl);
    assert.equal(db.rows[0].amountValue, '49.99');
    assert.equal(db.rows[0].billingCycle, 'yearly');
  });

  it('is switched off by CHECKOUT_ORDER_PAGE=false', async () => {
    const out = await service(fakeDb({}), false).wrap({ appId: 'a', userId: 'u', kind: 'subscription', tier: 't' }, session);
    assert.equal(out.checkoutUrl, session.checkoutUrl);
  });
});

// Order S24: the order page says what the provider's page says — the app's
// own withdrawal notice and terms line when it declared them.
describe("an app's own wording on the order page", () => {
  it('is the withdrawal notice, and the terms line with its link', async () => {
    const db = fakeDb({ monthlyPrice: '5.99' });
    const orders = new CheckoutOrderService(db as never, {
      enabled: true, portalUrl: 'https://auth.example', taxBehavior: 'inclusive',
      legalTexts: new CheckoutLegalTexts(undefined, silent, {
        legalOf: async () => ({
          checkoutWaiver: { subscription: { de: 'Ihr Widerrufsrecht bleibt bestehen; bei Widerruf zahlen Sie anteilig.' } },
          termsLine: { de: 'Es gelten die [AGB von Demo App]({url}).' },
        }),
        fetchText: async () => { throw new Error('no pages here'); },
      }),
    }, silent);
    await orders.wrap({ appId: 'demoapp', userId: 'u1', kind: 'subscription', tier: 'alles', locale: 'de', termsUrl: 'https://demoapp.example/agb' }, session);
    const view = await orders.view(ID);
    assert.equal(view?.waiver, 'Ihr Widerrufsrecht bleibt bestehen; bei Widerruf zahlen Sie anteilig.');
    assert.equal(view?.termsLine, 'Es gelten die [AGB von Demo App](https://demoapp.example/agb).');
  });

  it('is null for an app that declared no terms line: the page keeps its own sentence', async () => {
    const db = fakeDb({ monthlyPrice: '5.99' });
    const orders = service(db);
    await orders.wrap({ appId: 'demoapp', userId: 'u1', kind: 'subscription', tier: 'alles', locale: 'de', termsUrl: 'https://demoapp.example/agb' }, session);
    assert.equal((await orders.view(ID))?.termsLine, null);
  });
});

describe('the button', () => {
  it('releases the provider page and records the first press only', async () => {
    const db = fakeDb({ monthlyPrice: '5.99' });
    const orders = service(db);
    await orders.wrap({ appId: 'demoapp', userId: 'u1', kind: 'subscription', tier: 'alles' }, session);
    const now = new Date('2026-10-23T12:00:00Z');
    assert.deepEqual(await orders.confirm(ID, '203.0.113.9', now), { url: session.checkoutUrl });
    assert.equal(db.updates.length, 1);
    assert.ok(db.updates[0].confirmedAt instanceof Date);
    assert.match(String(db.updates[0].confirmedIpHash), /^[0-9a-f]{64}$/, 'the address is kept only as a hash');
    await orders.confirm(ID, '203.0.113.9', now);
    assert.equal(db.updates.length, 1, 'a second press changes nothing');
  });

  it('releases nothing once the provider session has expired', async () => {
    const db = fakeDb({ monthlyPrice: '5.99' });
    const orders = service(db);
    await orders.wrap({ appId: 'demoapp', userId: 'u1', kind: 'subscription', tier: 'alles' }, session);
    assert.deepEqual(await orders.confirm(ID, undefined, new Date('2026-10-25T00:00:00Z')), { expired: true });
  });

  it('knows no order for a malformed id', async () => {
    assert.equal(await service(fakeDb({})).confirm('../etc', undefined), null);
  });
});
