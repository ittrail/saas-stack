/**
 * The app checkout's provider customer is the caller's own, looked up from
 * the user the token names -- never one the request body names. A Stripe
 * customer belongs to the account, not to an app: a `customer_id` a caller
 * could choose would charge, and show, somebody else's billing account.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { checkoutRoutes } from '../src/routes/checkout.js';

interface Seen { customerId?: string; customerEmail?: string }

async function paygate(stored: string | null, seen: Seen[]): Promise<FastifyInstance> {
  const fastify = Fastify({ logger: false });
  const options = {
    billingProvider: {
      createCheckoutSession: async (input: Seen) => {
        seen.push({ customerId: input.customerId, customerEmail: input.customerEmail });
        return { url: 'https://checkout.example/s', sessionId: 's_1' };
      },
    },
    subscriptionService: {
      getSubscription: async () => ({ providerCustomerId: stored }),
    },
    appUserAuth: async (request: FastifyRequest) => {
      (request as FastifyRequest & { userId?: string }).userId = 'user-1';
    },
    resolveCreditPackByPrice: async () => ({ credits: [{ id: 'tokens', amount: 100 }] }),
    resolveAppReturnUrl: async () => undefined,
    resolveAppTermsUrl: async () => undefined,
    getBillingConfigRows: async () => [],
    customerSettings: { rememberLocale: async () => {} },
    orders: {
      wrap: async (_ctx: unknown, session: unknown) => session,
      orderStepUrl: () => undefined,
    },
    entitlements: {},
  };
  await fastify.register(checkoutRoutes, options as unknown as Parameters<typeof checkoutRoutes>[1]);
  await fastify.ready();
  return fastify;
}

const body = (extra: Record<string, unknown> = {}) => ({
  type: 'credits',
  items: [{ price_id: 'price_pack', quantity: 1 }],
  success_url: 'https://app.example/done',
  ...extra,
});

describe('POST /api/v1/:appId/checkout', () => {
  it("uses the caller's own customer, whatever customer_id the body names", async () => {
    const seen: Seen[] = [];
    const fastify = await paygate('cus_own', seen);
    const res = await fastify.inject({
      method: 'POST', url: '/api/v1/demo/checkout',
      payload: body({ customer_id: 'cus_somebody_else' }),
    });
    assert.equal(res.statusCode, 201, res.body);
    assert.deepEqual(seen, [{ customerId: 'cus_own', customerEmail: undefined }]);
  });

  it('names no customer for a caller who has none, so the provider makes one', async () => {
    const seen: Seen[] = [];
    const fastify = await paygate(null, seen);
    const res = await fastify.inject({
      method: 'POST', url: '/api/v1/demo/checkout',
      payload: body({ customer_id: 'cus_somebody_else', customer_email: 'ada@example.com' }),
    });
    assert.equal(res.statusCode, 201, res.body);
    assert.deepEqual(seen, [{ customerId: undefined, customerEmail: 'ada@example.com' }]);
  });
});
