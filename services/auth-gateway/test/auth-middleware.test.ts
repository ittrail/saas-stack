/**
 * Which credential opened the door, and for which app.
 *
 * The middleware resolves two kinds of key. PLATFORM_ADMIN_KEY acts on the app
 * in the URL and marks the request as the platform's. An app's `ssk_` key acts
 * on ITS OWN app and nothing else — a URL that names another app is a 403,
 * where it used to be silently answered about the key's app instead.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import { apiKeys, apps } from '@saas-stack/db';
import type { PlatformDb } from '@saas-stack/db';
import { hashApiKey, getKeyPrefix } from '@saas-stack/shared';
import type { RedisClient } from '@saas-stack/shared';
import { createAuthMiddleware } from '../src/middleware/auth.js';
import { registerErrorHandler } from '../src/http/error-handler.js';
import { silentLogger } from './harness.js';

const PLATFORM_KEY = 'p'.repeat(48);
const APP_A_KEY = 'ssk_test_' + 'a'.repeat(43);

/** Just enough of drizzle's query builder for the middleware's three statements. */
function fakeDb(rows: { apps: unknown[]; apiKeys: unknown[] }): PlatformDb {
  const chain = (result: unknown[]) => {
    const thenable = {
      where: () => thenable,
      set: () => thenable,
      then: (resolve: (v: unknown[]) => void, reject?: (e: unknown) => void) =>
        Promise.resolve(result).then(resolve, reject),
      catch: () => thenable,
    };
    return thenable;
  };
  return {
    select: () => ({
      from: (table: unknown) => chain(table === apps ? rows.apps : table === apiKeys ? rows.apiKeys : []),
    }),
    update: () => chain([]),
  } as unknown as PlatformDb;
}

const fakeRedis = {
  get: async () => null,
  set: async () => {},
  del: async () => {},
  incrementWithExpiry: async () => 1,
} as unknown as RedisClient;

async function gateway(): Promise<ReturnType<typeof Fastify>> {
  const db = fakeDb({
    apps: [{ appId: 'a', status: 'active', authTenantId: 'a' }],
    apiKeys: [
      {
        keyId: 'k1',
        appId: 'a',
        keyHash: await hashApiKey(APP_A_KEY),
        keyPrefix: getKeyPrefix(APP_A_KEY),
        scopes: ['app_admin'],
        revokedAt: null,
        expiresAt: null,
      },
    ],
  });
  const fastify = Fastify({ logger: false });
  registerErrorHandler(fastify, silentLogger);
  fastify.addHook('preHandler', createAuthMiddleware(db, silentLogger, PLATFORM_KEY, fakeRedis));
  fastify.get('/api/v1/:appId/whoami', async (request) => ({
    appId: request.appId,
    platformAdmin: request.platformAdmin,
    scopes: request.apiKeyScopes,
  }));
  await fastify.ready();
  return fastify;
}

describe('the API-key middleware', () => {
  it('marks the platform key as the platform, on the app the URL names', async () => {
    const fastify = await gateway();
    const res = await fastify.inject({ method: 'GET', url: '/api/v1/a/whoami', headers: { authorization: `Bearer ${PLATFORM_KEY}` } });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), { appId: 'a', platformAdmin: true, scopes: ['*'] });
    await fastify.close();
  });

  it('marks an app key as not the platform, on its own app', async () => {
    const fastify = await gateway();
    const res = await fastify.inject({ method: 'GET', url: '/api/v1/a/whoami', headers: { authorization: `Bearer ${APP_A_KEY}` } });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), { appId: 'a', platformAdmin: false, scopes: ['app_admin'] });
    await fastify.close();
  });

  it('refuses an app key on a URL that names another app', async () => {
    const fastify = await gateway();
    const res = await fastify.inject({ method: 'GET', url: '/api/v1/b/whoami', headers: { authorization: `Bearer ${APP_A_KEY}` } });
    assert.equal(res.statusCode, 403, res.body);
    assert.match(res.json().error.message, /belongs to app 'a'/);
    await fastify.close();
  });

  it('refuses an unknown key', async () => {
    const fastify = await gateway();
    const res = await fastify.inject({ method: 'GET', url: '/api/v1/a/whoami', headers: { authorization: 'Bearer ssk_test_nope' } });
    assert.equal(res.statusCode, 401, res.body);
    await fastify.close();
  });
});
