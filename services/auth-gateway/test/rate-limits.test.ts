/**
 * Whose requests share a budget at the gateway: a browser's are counted by its
 * address, and an app's server asks for tokens for all its people from one.
 */
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { createRateLimitHook } from '@saas-stack/shared';
import type { RedisClient } from '@saas-stack/shared';
import { ADDRESS_LIMIT, TOKEN_LIMIT, gatewayBucket } from '../src/rate-limits.js';
import { silentLogger } from './harness.js';

const TOKEN = '/api/v1/shop/protocol/openid-connect/token';

describe('the budget of a minute', () => {
  const counts = new Map<string, number>();
  let server: FastifyInstance;

  beforeEach(async () => {
    counts.clear();
    server = Fastify();
    server.addHook('onRequest', createRateLimitHook({
      redis: {
        incrementWithExpiry: async (key: string) => { counts.set(key, (counts.get(key) ?? 0) + 1); return counts.get(key)!; },
      } as unknown as RedisClient,
      config: ADDRESS_LIMIT, platformAdminKey: 'platform-key-of-the-stack', logger: silentLogger, bucketFor: gatewayBucket,
    }));
    server.post('/api/v1/:appId/protocol/openid-connect/token', async () => ({}));
    server.get('/api/v1/:appId/theme', async () => ({}));
    await server.ready();
  });
  const ask = async (method: 'GET' | 'POST', url: string, remoteAddress = '203.0.113.9') => {
    const res = await server.inject({ method, url, remoteAddress });
    return { status: res.statusCode, limit: Number(res.headers['x-ratelimit-limit']) };
  };

  it("does not end an app's sign-ins and refreshes at the hundredth of all its people", async () => {
    for (let n = 0; n < TOKEN_LIMIT; n += 1) assert.equal((await ask('POST', TOKEN)).status, 200, `request ${n + 1}`);
    assert.deepEqual(await ask('POST', TOKEN), { status: 429, limit: TOKEN_LIMIT });
  });

  it('is another one for everything else that address asks', async () => {
    counts.set(`${ADDRESS_LIMIT.keyPrefix}:203.0.113.9`, ADDRESS_LIMIT.maxRequests);
    assert.equal((await ask('GET', '/api/v1/shop/theme')).status, 429);
    assert.equal((await ask('POST', TOKEN)).status, 200);
  });

  it('is one per address, whatever app the address names, and nobody else can use it up', async () => {
    counts.set(`${ADDRESS_LIMIT.keyPrefix}:token:203.0.113.9`, TOKEN_LIMIT);
    assert.equal((await ask('POST', TOKEN.replace('shop', 'made-up'))).status, 429);
    assert.equal((await ask('POST', TOKEN, '203.0.113.10')).status, 200);
  });

  it('goes by the route that answers, not by how the address is written', async () => {
    assert.equal((await ask('GET', '/api/v1/shop/theme?x=/protocol/openid-connect/token')).limit, ADDRESS_LIMIT.maxRequests);
    assert.equal((await ask('POST', `${TOKEN}/`)).limit, ADDRESS_LIMIT.maxRequests);
  });
});
