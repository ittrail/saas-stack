/**
 * An app key is worth what the key table says at the moment it is used:
 * revoking it, or letting it expire, ends it at the very next call.
 *
 * Needs a Postgres it may create databases on: PAYGATE_TEST_DATABASE_URL.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { apiKeys, apps } from '@saas-stack/db';
import { generateApiKey, getKeyPrefix, hashApiKey, UnauthorizedError } from '@saas-stack/shared';
import { createAppAdminAuth } from '../src/middleware/auth.js';
import { createTestPlatformDatabase, NEEDS_DATABASE } from './support/database.js';
import { memoryRedis } from './support/redis.js';
import { recordingLogger } from './support/stack.js';

describe('an app key at PayGate', NEEDS_DATABASE, () => {
  let database: Awaited<ReturnType<typeof createTestPlatformDatabase>>;
  let server: FastifyInstance;

  before(async () => {
    database = await createTestPlatformDatabase();
    await database.db.insert(apps).values({ appId: 'demo', displayName: 'Demo' });
    server = Fastify();
    server.get('/api/v1/:appId/probe', {
      preHandler: createAppAdminAuth({ platformDb: database.db, redis: memoryRedis().redis, logger: recordingLogger().logger }),
    }, async (request) => ({ scopes: request.apiKeyRecord!.scopes }));
  });
  after(async () => {
    await server.close();
    await database.close();
  });

  async function newKey(over: Partial<typeof apiKeys.$inferInsert> = {}): Promise<string> {
    const key = generateApiKey('development');
    await database.db.insert(apiKeys).values({
      appId: 'demo', name: 'test', scopes: ['billing'], keyHash: await hashApiKey(key), keyPrefix: getKeyPrefix(key), ...over,
    });
    return key;
  }
  const ask = async (key: string) => {
    const res = await server.inject({ method: 'GET', url: '/api/v1/demo/probe', headers: { authorization: `Bearer ${key}` } });
    return { status: res.statusCode, message: (res.json() as { message?: string }).message };
  };
  const change = async (key: string, set: Partial<typeof apiKeys.$inferInsert>) =>
    database.db.update(apiKeys).set(set).where(eq(apiKeys.keyHash, await hashApiKey(key)));

  it('is refused from the moment it is revoked', async () => {
    const key = await newKey();
    assert.equal((await ask(key)).status, 200);
    await change(key, { revokedAt: new Date() });
    assert.equal((await ask(key)).status, 401);
  });

  it('is refused from the moment it expires', async () => {
    const key = await newKey({ expiresAt: new Date(Date.now() + 60_000) });
    assert.equal((await ask(key)).status, 200);
    await change(key, { expiresAt: new Date(Date.now() - 1000) });
    assert.deepEqual(await ask(key), { status: 401, message: 'API key has expired' });
  });

  it('is refused as soon as its app is withdrawn', async () => {
    const key = await newKey();
    assert.equal((await ask(key)).status, 200);
    await database.db.update(apps).set({ deletedAt: new Date() }).where(eq(apps.appId, 'demo'));
    assert.equal((await ask(key)).message, new UnauthorizedError('App not found or inactive').message);
    await database.db.update(apps).set({ deletedAt: null }).where(eq(apps.appId, 'demo'));
  });

  it('is marked as used, and not again on every call', async () => {
    const key = await newKey();
    const lastUsed = async () => (await database.db.select().from(apiKeys).where(eq(apiKeys.keyHash, await hashApiKey(key))))[0].lastUsedAt;
    await ask(key);
    let first = await lastUsed();
    for (let i = 0; i < 50 && !first; i += 1) { await new Promise((r) => setTimeout(r, 20)); first = await lastUsed(); }
    assert.ok(first);
    await ask(key);
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(await lastUsed(), first);
  });
});
