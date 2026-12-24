/**
 * The provider's product and price ids belong to the stack: an app describes
 * its tiers and never says which product or price stands behind them.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { billingConfig } from '@saas-stack/db';
import { AppError } from '@saas-stack/shared';
import { billingConfigRoutes } from '../src/routes/billing-config.js';
import { NEEDS_DATABASE, createTestDatabase, type TestDatabase } from './support/database.js';

describe('PUT /billing/config', NEEDS_DATABASE, () => {
  let database: TestDatabase;
  let app: FastifyInstance;
  let keyId = 'app-key';
  before(async () => {
    database = await createTestDatabase();
    app = Fastify();
    app.setErrorHandler((err, _request, reply) => (err instanceof AppError
      ? reply.status(err.statusCode).send({ error: err.code })
      : reply.status(500).send({ error: String(err) })));
    await app.register(billingConfigRoutes, {
      db: database.db,
      appAdminAuth: async (request) => { request.apiKeyRecord = { keyId, appId: 'demoapp', scopes: ['billing'] }; },
    });
  });
  after(async () => { await app.close(); await database.close(); });
  beforeEach(async () => {
    keyId = 'app-key';
    await database.db.delete(billingConfig);
    await database.db.insert(billingConfig).values({
      appId: 'demoapp', configType: 'tier', configKey: 'pro', configData: { monthlyPrice: '10.00' },
      providerProductId: 'prod_own', providerPriceIds: { monthly: 'price_own' },
    });
  });
  const put = async (item: Record<string, unknown>) => {
    const res = await app.inject({ method: 'PUT', url: '/api/v1/demoapp/billing/config', payload: { items: [{ config_type: 'tier', config_key: 'pro', config_data: { features: ['x'] }, ...item }] } });
    return res.statusCode;
  };
  const ids = async (key = 'pro') => {
    const row = (await database.db.select().from(billingConfig)).find((r) => r.configKey === key);
    return row && [row.providerProductId, row.providerPriceIds];
  };
  const own = ['prod_own', { monthly: 'price_own' }];

  it('with an app key, changes the tier and keeps its product and prices', async () => {
    assert.equal(await put({}), 200);
    assert.deepEqual(await ids(), own);
    assert.deepEqual((await database.db.select().from(billingConfig))[0].configData, { features: ['x'] });
    // What GET answered can be sent back.
    assert.equal(await put({ provider_product_id: 'prod_own', provider_price_ids: { monthly: 'price_own' } }), 200);
    assert.equal(await put({ config_key: 'free', provider_product_id: null, provider_price_ids: null }), 200);
  });

  it('with an app key, refuses another product or price', async () => {
    assert.equal(await put({ provider_product_id: 'prod_other' }), 403);
    assert.equal(await put({ provider_product_id: null }), 403);
    assert.equal(await put({ provider_price_ids: { monthly: 'price_other' } }), 403);
    assert.equal(await put({ provider_price_ids: { monthly: 'price_own', yearly: 'price_other' } }), 403);
    assert.deepEqual(await ids(), own);
    assert.equal(await put({ config_key: 'new', provider_product_id: 'prod_other' }), 403);
    assert.equal(await ids('new'), undefined);
  });

  it('with the platform key, sets them', async () => {
    keyId = 'platform-admin';
    assert.equal(await put({ provider_product_id: 'prod_2', provider_price_ids: { monthly: 'price_2' } }), 200);
    assert.deepEqual(await ids(), ['prod_2', { monthly: 'price_2' }]);
    assert.equal(await put({}), 200);
    assert.deepEqual(await ids(), ['prod_2', { monthly: 'price_2' }], 'left out means unchanged');
    assert.equal(await put({ provider_product_id: null, provider_price_ids: null }), 200);
    assert.deepEqual(await ids(), [null, null]);
  });
});
