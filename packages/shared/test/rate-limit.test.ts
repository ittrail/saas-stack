/**
 * One address has one budget, except for the stack's own servers: they ask on
 * behalf of everybody at once, from one address.
 *
 * Run with: npx tsx --test packages/shared/test/rate-limit.test.ts
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createRateLimitHook } from '../src/rate-limit.js';
import type { RedisClient } from '../src/redis.js';

const KEY = 'platform-admin-key-0123456789abcdef0123456789';

function limiter({ down = false } = {}) {
  const counts = new Map<string, number>();
  const redis = {
    async incrementWithExpiry(key: string) {
      if (down) throw new Error('connection refused');
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return counts.get(key);
    },
  } as unknown as RedisClient;
  const logged: string[] = [];
  const hook = createRateLimitHook({
    redis,
    config: { keyPrefix: 'rl:test', maxRequests: 3, windowSeconds: 60 },
    platformAdminKey: KEY,
    logger: { error: (_fields: unknown, message: string) => void logged.push(message) },
  });
  /** The status the hook answered with, or undefined when the request goes on. */
  const ask = async (request: { authorization?: string; ip?: string; url?: string } = {}) => {
    const headers: Record<string, unknown> = {};
    let status: number | undefined;
    const reply = {
      header(name: string, value: unknown) { headers[name] = value; },
      status(code: number) { status = code; return { send: () => reply }; },
    };
    await hook(
      { url: request.url ?? '/api/v1/apps', ip: request.ip ?? '203.0.113.9', headers: { authorization: request.authorization } },
      reply,
    );
    return { status, headers };
  };
  return { ask, counts, logged };
}

describe('the requests of one address', () => {
  it('are refused above the limit, and those of another address are not', async () => {
    const { ask } = limiter();
    for (const remaining of [2, 1, 0]) {
      assert.deepEqual(await ask(), { status: undefined, headers: { 'X-RateLimit-Limit': 3, 'X-RateLimit-Remaining': remaining } });
    }
    assert.equal((await ask()).status, 429);
    assert.equal((await ask({ ip: '203.0.113.10' })).status, undefined);
  });

  it('go on for the health check', async () => {
    const { ask, counts } = limiter();
    for (let i = 0; i < 5; i += 1) assert.equal((await ask({ url: '/health' })).status, undefined);
    assert.equal(counts.size, 0);
  });

  it('are refused while nothing can be counted', async () => {
    const { ask, logged } = limiter({ down: true });
    assert.equal((await ask()).status, 503);
    assert.equal(logged.length, 1);
  });
});

describe('the stack\'s own calls', () => {
  it('are not counted, so nobody\'s visits use up what they need', async () => {
    const { ask, counts } = limiter();
    for (let i = 0; i < 10; i += 1) assert.equal((await ask({ authorization: `Bearer ${KEY}` })).status, undefined);
    assert.equal(counts.size, 0);
    for (let i = 0; i < 4; i += 1) await ask();
    assert.equal((await ask()).status, 429);
    assert.equal((await ask({ authorization: `Bearer ${KEY}` })).status, undefined, 'from an address that has none left');
  });

  it('are those with the platform key, and no others', async () => {
    const { ask, counts } = limiter();
    const others = [`Bearer ${KEY}x`, `Bearer ${KEY.slice(0, -1)}`, 'Bearer ', KEY, `Basic ${KEY}`, `Bearer ssk_live_${KEY}`, '', undefined];
    for (const [i, authorization] of others.entries()) await ask({ authorization, ip: `203.0.113.${i}` });
    assert.equal(counts.size, others.length);
  });

  it('do not exist without a platform key', async () => {
    const hook = (platformAdminKey: string) => createRateLimitHook({
      redis: { incrementWithExpiry: async () => 99 } as unknown as RedisClient,
      config: { keyPrefix: 'rl:test', maxRequests: 3, windowSeconds: 60 },
      platformAdminKey,
      logger: { error: () => undefined },
    });
    let status = 0;
    const reply = { header: () => undefined, status: (code: number) => { status = code; return { send: () => undefined }; } };
    await hook('')({ url: '/', ip: '203.0.113.9', headers: { authorization: 'Bearer ' } }, reply);
    assert.equal(status, 429);
  });
});
