/**
 * Who may declare an app (audit F-04).
 *
 * Self-registration runs from inside every app on every boot, and it used to
 * need PLATFORM_ADMIN_KEY — the credential that opens every app, every user
 * and every licence on the stack — in every app's environment. Two credentials
 * open POST /api/v1/apps now:
 *
 *   - the platform key, for any app: the operator's first registration and
 *     anything else the operator does;
 *   - the app's OWN ssk_ key carrying the `register` scope, for that app and
 *     no other. It cannot create a different app id, and it cannot reach the
 *     other platform routes.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import { apiKeys } from '@saas-stack/db';
import type { PlatformDb } from '@saas-stack/db';
import { AppError, hashApiKey, getKeyPrefix } from '@saas-stack/shared';
import type { RedisClient } from '@saas-stack/shared';
import { appsRoutes } from '../src/routes/apps.js';
import { createAdminAuthMiddleware } from '../src/middleware/admin-auth.js';
import { createRegistrantAuth } from '../src/middleware/registrant-auth.js';
import type { OrchestratorService } from '../src/services/orchestrator.js';
import type { PlatformApiConfig } from '../src/config.js';

const PLATFORM_KEY = 'p'.repeat(48);
const APP_A_KEY = 'ssk_test_' + 'a'.repeat(43);
const APP_A_KEY_NO_REGISTER = 'ssk_test_' + 'n'.repeat(43);
const REVOKED_KEY = 'ssk_test_' + 'r'.repeat(43);

const config = { PLATFORM_ADMIN_KEY: PLATFORM_KEY } as PlatformApiConfig;

const fakeRedis = {
  get: async () => null,
  set: async () => {},
  del: async () => {},
  incrementWithExpiry: async () => 1,
} as unknown as RedisClient;

function fakeDb(rows: unknown[]): PlatformDb {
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
    select: () => ({ from: (table: unknown) => chain(table === apiKeys ? rows : []) }),
    update: () => chain([]),
  } as unknown as PlatformDb;
}

async function keyRow(raw: string, appId: string, scopes: string[], revoked = false) {
  return {
    keyId: `key-${appId}-${scopes.join('-')}`,
    appId,
    keyHash: await hashApiKey(raw),
    keyPrefix: getKeyPrefix(raw),
    scopes,
    revokedAt: revoked ? new Date() : null,
    expiresAt: null,
  };
}

function declaration(appId: string) {
  return {
    app_id: appId,
    display_name: 'App',
    auth: { redirectUris: ['https://app.example.test/callback'] },
  };
}

async function platformApi() {
  const db = fakeDb([
    await keyRow(APP_A_KEY, 'app-a', ['auth', 'billing', 'credits', 'register']),
    await keyRow(APP_A_KEY_NO_REGISTER, 'app-a', ['auth', 'billing', 'credits']),
    await keyRow(REVOKED_KEY, 'app-a', ['register'], true),
  ]);
  const onboarded: Array<{ appId: string; registrant: unknown }> = [];
  const orchestrator = {
    onboardApp: async (cfg: { appId: string }, registrant: unknown) => {
      onboarded.push({ appId: cfg.appId, registrant });
      return { appId: cfg.appId, status: 'active' };
    },
    listApps: async () => [],
  } as unknown as OrchestratorService;

  const fastify = Fastify({ logger: false });
  fastify.setErrorHandler((error, _request, reply) => {
    if (error instanceof AppError) {
      return reply.status(error.statusCode).send({ error: error.code, message: error.message, details: error.details });
    }
    return reply.status(500).send({ error: 'INTERNAL_ERROR', message: String(error) });
  });
  await fastify.register(
    appsRoutes(orchestrator, createAdminAuthMiddleware(config, fakeRedis), createRegistrantAuth(config, fakeRedis, db)),
  );
  await fastify.ready();
  return { fastify, onboarded };
}

function bearer(key: string) {
  return { authorization: `Bearer ${key}` };
}

describe('POST /api/v1/apps: who may declare an app', () => {
  it('the platform key declares any app', async () => {
    const { fastify, onboarded } = await platformApi();
    const res = await fastify.inject({ method: 'POST', url: '/api/v1/apps', headers: bearer(PLATFORM_KEY), payload: declaration('brand-new') });
    assert.equal(res.statusCode, 201, res.body);
    assert.deepEqual(onboarded[0], { appId: 'brand-new', registrant: { kind: 'platform' } });
    await fastify.close();
  });

  it('an app key with the register scope declares its own app', async () => {
    const { fastify, onboarded } = await platformApi();
    const res = await fastify.inject({ method: 'POST', url: '/api/v1/apps', headers: bearer(APP_A_KEY), payload: declaration('app-a') });
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(onboarded.length, 1);
    assert.equal(onboarded[0].appId, 'app-a');
    assert.deepEqual(onboarded[0].registrant, { kind: 'app', appId: 'app-a', keyId: 'key-app-a-auth-billing-credits-register' });
    await fastify.close();
  });

  it('an app key cannot declare a different app id, so it cannot create one either', async () => {
    const { fastify, onboarded } = await platformApi();
    const res = await fastify.inject({ method: 'POST', url: '/api/v1/apps', headers: bearer(APP_A_KEY), payload: declaration('app-b') });
    assert.equal(res.statusCode, 403, res.body);
    assert.equal(res.json().error, 'APP_KEY_MISMATCH');
    assert.equal(onboarded.length, 0, 'the orchestrator was never reached');
    await fastify.close();
  });

  it('an app key without the register scope is refused', async () => {
    const { fastify, onboarded } = await platformApi();
    const res = await fastify.inject({ method: 'POST', url: '/api/v1/apps', headers: bearer(APP_A_KEY_NO_REGISTER), payload: declaration('app-a') });
    assert.equal(res.statusCode, 403, res.body);
    assert.equal(res.json().error, 'REGISTER_SCOPE_REQUIRED');
    assert.equal(onboarded.length, 0);
    await fastify.close();
  });

  it('a revoked key and an unknown key are 401', async () => {
    const { fastify } = await platformApi();
    for (const key of [REVOKED_KEY, 'ssk_test_' + 'x'.repeat(43), 'not-a-key']) {
      const res = await fastify.inject({ method: 'POST', url: '/api/v1/apps', headers: bearer(key), payload: declaration('app-a') });
      assert.equal(res.statusCode, 401, `${key}: ${res.body}`);
    }
    await fastify.close();
  });

  it('an app key opens nothing else on the platform API', async () => {
    const { fastify } = await platformApi();
    const res = await fastify.inject({ method: 'GET', url: '/api/v1/apps', headers: bearer(APP_A_KEY) });
    assert.equal(res.statusCode, 401, res.body);
    await fastify.close();
  });

  it('the realm-wide auth blocks are refused by name, not silently applied', async () => {
    const { fastify, onboarded } = await platformApi();
    for (const block of ['passwordPolicy', 'mfa', 'identityProviders', 'registrationEnabled']) {
      const payload = declaration('app-a');
      const res = await fastify.inject({
        method: 'POST',
        url: '/api/v1/apps',
        headers: bearer(PLATFORM_KEY),
        payload: { ...payload, auth: { ...payload.auth, [block]: block === 'registrationEnabled' ? true : {} } },
      });
      assert.equal(res.statusCode, 400, res.body);
      assert.equal(res.json().error, 'REALM_WIDE_SETTING', res.body);
      assert.match(res.json().message, new RegExp(`auth\\.${block}`));
    }
    assert.equal(onboarded.length, 0);
    await fastify.close();
  });
});
