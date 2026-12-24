/**
 * The plan change a customer makes with nothing but their own token.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import { publicRoutes } from '../src/routes/public.js';

const tiers = [
  { configKey: 'pro', configData: { listed: true }, providerPriceIds: { monthly: 'price_m' } },
];

async function change(payload: Record<string, unknown>) {
  const changes: unknown[][] = [];
  const app = Fastify();
  await app.register(publicRoutes, {
    publicAuth: async (request: { userId?: string }) => { request.userId = 'u1'; },
    subscriptionService: {
      ensureSubscription: async () => undefined,
      change: async (...args: unknown[]) => { changes.push(args); return { tier: args[2] }; },
    },
    getBillingConfigRows: async () => tiers,
  } as never);
  const res = await app.inject({ method: 'POST', url: '/public/v1/testapp/subscription/change', payload });
  await app.close();
  return { status: res.statusCode, proration: changes[0]?.[4] };
}

describe("a customer's own plan change", () => {
  it('is prorated and settled at once, whatever the request asks for', async () => {
    const body = { tier: 'pro', billing_cycle: 'monthly' };
    assert.deepEqual(await change(body), { status: 200, proration: 'prorated_immediately' });
    for (const proration of ['none', 'at_next_billing']) {
      assert.deepEqual(await change({ ...body, proration }), { status: 200, proration: 'prorated_immediately' });
    }
  });
});
