/**
 * Where a checkout sends the customer afterwards. The stack's own order page
 * links there too, on the host people sign in on.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import { publicRoutes } from '../src/routes/public.js';
import { checkoutRoutes } from '../src/routes/checkout.js';
import { adminRoutes } from '../src/routes/admin.js';

const signedIn = async (request: { userId?: string }) => { request.userId = 'u1'; };

async function checkout(path: string, payload: Record<string, unknown>) {
  const sessions: Array<{ successUrl: string; cancelUrl?: string }> = [];
  const app = Fastify();
  const options = {
    publicAuth: signedIn, appUserAuth: signedIn, appAdminAuth: async () => undefined, appKeyAuth: async () => undefined,
    billingProvider: { createCheckoutSession: async (input: { successUrl: string; cancelUrl?: string }) => { sessions.push(input); return { checkoutUrl: 'https://pay.example.com/s' }; } },
    subscriptionService: { ensureSubscription: async () => undefined, getSubscription: async () => ({ tier: 'free', status: 'active', providerCustomerId: null }) },
    entitlements: { liveGrants: async () => [], rankOf: async () => 0 },
    resolveCreditPackByPrice: async () => ({ credits: [{ id: 'render', amount: 10 }] }),
    resolveAppTermsUrl: async () => undefined,
    resolveAppAllowedOrigins: async () => ['https://app.example.com', 'https://auth.example.net'],
    getBillingConfigRows: async () => [{ configKey: 'pro', configData: { listed: true }, providerPriceIds: { monthly: 'price_m' } }],
    customerSettings: { rememberLocale: async () => undefined },
    orders: { wrap: async (_order: unknown, session: unknown) => session, orderStepUrl: () => undefined },
  };
  await app.register(publicRoutes, options as never);
  await app.register(checkoutRoutes, options as never);
  await app.register(adminRoutes, options as never);
  const res = await app.inject({ method: 'POST', url: path, payload });
  await app.close();
  return { status: res.statusCode, body: res.body, session: sessions[0] && { successUrl: sessions[0].successUrl, cancelUrl: sessions[0].cancelUrl } };
}

const credits = { type: 'credits', items: [{ price_id: 'price_pack' }] };
const own = { success_url: 'https://app.example.com/done?session={CHECKOUT_SESSION_ID}', cancel_url: 'https://auth.example.net/plan/testapp?checkout=cancel' };
const sent = { successUrl: own.success_url, cancelUrl: own.cancel_url };

describe('where a checkout sends the customer', () => {
  it("is a page of the app or of the stack when the customer's browser asks for it", async () => {
    const ok = await checkout('/public/v1/testapp/checkout', { ...credits, ...own });
    assert.equal(ok.status, 201, ok.body);
    assert.deepEqual(ok.session, sent);
    for (const other of [{ cancel_url: 'https://elsewhere.example.org/' }, { success_url: 'https://elsewhere.example.org/' }, { cancel_url: 'http://app.example.com/' }]) {
      const res = await checkout('/public/v1/testapp/checkout', { ...credits, ...own, ...other });
      assert.equal(res.status, 400, JSON.stringify(other));
      assert.equal(res.session, undefined);
      assert.match(res.body, new RegExp(Object.keys(other)[0]));
    }
  });

  for (const [who, path, order] of [
    ['with the user', '/api/v1/testapp/checkout', credits],
    ['for the user', '/api/v1/testapp/users/00000000-0000-4000-8000-000000000001/checkout', { tier: 'pro', interval: 'monthly' }],
    ['and the browser', '/public/v1/testapp/checkout', credits],
  ] as const) {
    it(`is a web page, when the app asks ${who}`, async () => {
      for (const field of ['success_url', 'cancel_url']) {
        for (const url of ['javascript:void(0)', 'data:text/html,x', 'myapp://done']) {
          const res = await checkout(path, { ...order, ...own, [field]: url });
          assert.equal(res.status, 400, `${field} ${url}`);
          assert.equal(res.session, undefined);
        }
      }
    });
  }

  it('may be on any host for the app itself, whose key asks', async () => {
    const elsewhere = { success_url: 'https://shop.example.org/done', cancel_url: 'https://shop.example.org/' };
    for (const [path, order] of [
      ['/api/v1/testapp/checkout', credits],
      ['/api/v1/testapp/users/00000000-0000-4000-8000-000000000001/checkout', { tier: 'pro', interval: 'monthly' }],
    ] as const) {
      const res = await checkout(path, { ...order, ...elsewhere });
      assert.equal(res.status, 201, res.body);
      assert.deepEqual(res.session, { successUrl: elsewhere.success_url, cancelUrl: elsewhere.cancel_url });
    }
  });
});
