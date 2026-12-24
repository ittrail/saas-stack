/**
 * Who shares a budget with whom at PayGate: the visitors of one address, the
 * users of one app behind its server, and the deliveries of a provider.
 *
 * Needs a Postgres it may create databases on: PAYGATE_TEST_DATABASE_URL.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { apiKeys, apps } from '@saas-stack/db';
import { createRateLimitHook, generateApiKey, getKeyPrefix, hashApiKey } from '@saas-stack/shared';
import { eq } from 'drizzle-orm';
import { createAppAdminAuth } from '../src/middleware/auth.js';
import { ADDRESS_LIMIT, APP_LIMIT, paygateBucket, PROVIDER_LIMIT } from '../src/rate-limits.js';
import { createTestPlatformDatabase, NEEDS_DATABASE } from './support/database.js';
import { memoryRedis } from './support/redis.js';
import { recordingLogger } from './support/stack.js';

describe('the budget of a minute', NEEDS_DATABASE, () => {
  let database: Awaited<ReturnType<typeof createTestPlatformDatabase>>;
  let server: FastifyInstance;
  const store = memoryRedis();
  let key: string;

  before(async () => {
    database = await createTestPlatformDatabase();
    await database.db.insert(apps).values([{ appId: 'demo', displayName: 'Demo' }, { appId: 'other', displayName: 'Other' }]);
    const { logger } = recordingLogger();
    server = Fastify();
    server.addHook('onRequest', createRateLimitHook({
      redis: store.redis, config: ADDRESS_LIMIT, platformAdminKey: 'platform-key-of-the-stack', logger, bucketFor: paygateBucket(store.redis),
    }));
    const preHandler = createAppAdminAuth({ platformDb: database.db, redis: store.redis, logger });
    server.get('/api/v1/:appId/probe', { preHandler }, async () => ({}));
    server.get('/public/probe', async () => ({}));
    server.post('/webhooks/:provider', async () => ({}));
    await server.ready();
  });
  after(async () => {
    await server.close();
    await database.close();
  });
  beforeEach(async () => {
    store.values.clear();
    key = await newKey('demo');
  });

  async function newKey(appId: string): Promise<string> {
    const made = generateApiKey('development');
    await database.db.insert(apiKeys).values({ appId, name: 't', scopes: ['*'], keyHash: await hashApiKey(made), keyPrefix: getKeyPrefix(made) });
    return made;
  }
  const spend = (identifier: string, calls: number) => store.values.set(`rl:paygate:${identifier}`, String(calls));
  const ask = async (url: string, over: { bearer?: string; method?: 'GET' | 'POST' } = {}) => {
    const res = await server.inject({
      method: over.method ?? 'GET', url, remoteAddress: '203.0.113.9',
      headers: over.bearer ? { authorization: `Bearer ${over.bearer}` } : {},
    });
    return { status: res.statusCode, limit: Number(res.headers['x-ratelimit-limit']) };
  };

  it('is one for the visitors of an address', async () => {
    spend('203.0.113.9', ADDRESS_LIMIT.maxRequests - 1);
    assert.deepEqual(await ask('/public/probe'), { status: 200, limit: 100 });
    assert.equal((await ask('/public/probe')).status, 429);
  });

  it('is its own, and larger, for the server of an app', async () => {
    assert.equal((await ask('/api/v1/demo/probe', { bearer: key })).status, 200);
    spend('203.0.113.9', ADDRESS_LIMIT.maxRequests);
    assert.deepEqual(await ask('/api/v1/demo/probe', { bearer: key }), { status: 200, limit: APP_LIMIT });
    spend('app:demo', APP_LIMIT);
    assert.equal((await ask('/api/v1/demo/probe', { bearer: key })).status, 429);
  });

  it('is not shared between two apps', async () => {
    const other = await newKey('other');
    await ask('/api/v1/demo/probe', { bearer: key });
    await ask('/api/v1/other/probe', { bearer: other });
    spend('app:demo', APP_LIMIT);
    assert.equal((await ask('/api/v1/other/probe', { bearer: other })).status, 200);
  });

  it('is that of the address for a key that is wrong, or good no longer', async () => {
    assert.deepEqual(await ask('/api/v1/demo/probe', { bearer: generateApiKey('development') }), { status: 401, limit: 100 });
    await ask('/api/v1/demo/probe', { bearer: key });
    await database.db.update(apiKeys).set({ revokedAt: new Date() }).where(eq(apiKeys.keyHash, await hashApiKey(key)));
    assert.equal((await ask('/api/v1/demo/probe', { bearer: key })).status, 401);
    assert.deepEqual(await ask('/api/v1/demo/probe', { bearer: key }), { status: 401, limit: 100 });
    assert.equal([...store.values.keys()].filter((k) => k.startsWith('rl:paygate:key:')).length, 0);
  });

  it('is large enough for the bursts of a provider, and is chosen by the route', async () => {
    spend('203.0.113.9', ADDRESS_LIMIT.maxRequests);
    assert.deepEqual(await ask('/webhooks/stripe', { method: 'POST' }), { status: 200, limit: PROVIDER_LIMIT });
    assert.equal((await ask('/public/probe?/webhooks/')).status, 429);
    assert.equal((await ask('/webhooks/../public/probe')).status, 429);
  });
});
