/**
 * Pending apps (docs/onboarding.md).
 *
 * The operator names an app and gets its key; the app registers itself with
 * that key. What has to hold:
 *
 *   1. The id is derived from the name, or refused when nothing usable is left.
 *   2. Only the platform key reserves, the body is strict, and the key always
 *      carries `register`.
 *   3. A reservation writes a pending row and one key, and nothing else; a
 *      taken id is a 409, a soft-deleted one included.
 *   4. The app's first registration on a pending row is a FIRST registration:
 *      the row is updated to active, no second key is issued, and a failure
 *      disables the client it created.
 *   5. A pending app is deleted outright, whatever the caller asked for.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import { apiKeys, appLicenseKeys, apps, consentDocuments, consentRecords } from '@saas-stack/db';
import type { PlatformDb } from '@saas-stack/db';
import { AppError } from '@saas-stack/shared';
import type { Logger, RedisClient } from '@saas-stack/shared';
import { deriveAppId } from '../src/services/app-id.js';
import { OrchestratorService } from '../src/services/orchestrator.js';
import type { AppReservation } from '../src/services/orchestrator.js';
import { pendingAppsRoutes } from '../src/routes/pending-apps.js';
import { createAdminAuthMiddleware } from '../src/middleware/admin-auth.js';
import type { PlatformApiConfig } from '../src/config.js';
import type { LicensingService } from '../src/services/licensing-service.js';
import type { ConsentService } from '../src/services/consent-service.js';

const PLATFORM_KEY = 'p'.repeat(48);

const config = {
  AUTH_GATEWAY_URL: 'http://auth-gateway.test',
  PAYGATE_URL: 'http://paygate.test',
  PLATFORM_ADMIN_KEY: PLATFORM_KEY,
  ENVIRONMENT: 'development',
} as PlatformApiConfig;

const silentLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as Logger;

const fakeRedis = {
  get: async () => null,
  set: async () => {},
  del: async () => {},
  incrementWithExpiry: async () => 1,
} as unknown as RedisClient;

describe('the app id a name gives', () => {
  it('is the name, lowercased, with German letters spelt out and everything else turned into hyphens', () => {
    assert.equal(deriveAppId('Demoapp Print'), 'demoapp-print');
    assert.equal(deriveAppId('Bücherei Süß'), 'buecherei-suess');
    assert.equal(deriveAppId('ÄÖÜ'), 'aeoeue');
    assert.equal(deriveAppId('Café Crème'), 'cafe-creme');
    assert.equal(deriveAppId('  --My__App!! 2 '), 'my-app-2');
  });

  it('is cut to 50 characters without ending on a hyphen', () => {
    const id = deriveAppId(`${'a'.repeat(49)} b`);
    assert.equal(id, 'a'.repeat(49));
    assert.equal(deriveAppId('x'.repeat(80)).length, 50);
  });

  it('is refused when nothing usable is left, and for the reserved id', () => {
    assert.throws(() => deriveAppId('!!'), /No app id can be derived/);
    assert.throws(() => deriveAppId('a'), /No app id can be derived/, 'one character is too short');
    assert.throws(() => deriveAppId('Platform'), /reserved/);
  });
});

describe('POST /api/v1/pending-apps', () => {
  async function api() {
    const reserved: AppReservation[] = [];
    const orchestrator = {
      reserveApp: async (r: AppReservation) => {
        reserved.push(r);
        return { appId: r.appId, status: 'pending', apiKey: 'ssk_test_x', scopes: r.scopes };
      },
    } as unknown as OrchestratorService;
    const fastify = Fastify({ logger: false });
    fastify.setErrorHandler((error, _request, reply) => {
      if (error instanceof AppError) {
        return reply.status(error.statusCode).send({ error: error.code, message: error.message, details: error.details });
      }
      return reply.status(500).send({ error: 'INTERNAL_ERROR', message: String(error) });
    });
    await fastify.register(pendingAppsRoutes(orchestrator, createAdminAuthMiddleware(config, fakeRedis)));
    await fastify.ready();
    const post = (payload: unknown, key = PLATFORM_KEY) =>
      fastify.inject({ method: 'POST', url: '/api/v1/pending-apps', headers: { authorization: `Bearer ${key}` }, payload: payload as object });
    return { fastify, reserved, post };
  }

  it('reserves from a name alone, with the first key\'s scopes', async () => {
    const { fastify, reserved, post } = await api();
    const res = await post({ display_name: 'Demoapp Print' });
    assert.equal(res.statusCode, 201, res.body);
    assert.deepEqual(reserved[0], {
      appId: 'demoapp-print',
      displayName: 'Demoapp Print',
      scopes: ['auth', 'billing', 'credits', 'register'],
      keyName: 'Default API Key',
      expiresAt: undefined,
    });
    await fastify.close();
  });

  it('takes an explicit id, a key name, an expiry and extra scopes, and always adds register', async () => {
    const { fastify, reserved, post } = await api();
    const expires = new Date(Date.now() + 86_400_000).toISOString();
    const res = await post({ display_name: 'X', app_id: 'my-x', scopes: ['app_admin', 'billing'], key_name: 'staging', expires_at: expires });
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(reserved[0].appId, 'my-x');
    assert.deepEqual(reserved[0].scopes, ['billing', 'app_admin', 'register'], 'canonical order, register added');
    assert.equal(reserved[0].keyName, 'staging');
    assert.equal(reserved[0].expiresAt?.toISOString(), expires);
    await fastify.close();
  });

  it('refuses a bad id, an unknown field, an unknown scope, a past expiry and an underivable name', async () => {
    const { fastify, reserved, post } = await api();
    for (const body of [
      { display_name: 'X', app_id: 'My App' },
      { display_name: 'X', app_id: 'platform' },
      { display_name: 'X', appId: 'x' },
      { display_name: 'X', scopes: ['*'] },
      { display_name: 'X', expires_at: '2020-01-01T00:00:00Z' },
      { display_name: '!!' },
      { display_name: '   ' },
    ]) {
      const res = await post(body);
      assert.equal(res.statusCode, 400, `${JSON.stringify(body)} → ${res.body}`);
    }
    assert.equal(reserved.length, 0);
    await fastify.close();
  });

  it('takes the platform key only', async () => {
    const { fastify, reserved, post } = await api();
    const res = await post({ display_name: 'X' }, 'ssk_test_' + 'a'.repeat(43));
    assert.equal(res.statusCode, 401);
    assert.equal(reserved.length, 0);
    await fastify.close();
  });
});

// ── The orchestrator ────────────────────────────────────────────────────────

/** The two internal services, canned: what a first registration calls. */
function stackStub(options: { paygateStatus?: number; gatewayDeleteStatus?: number } = {}) {
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body });
    const json = (status: number, payload: unknown) =>
      new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
    if (url.startsWith(config.AUTH_GATEWAY_URL)) {
      if (method === 'POST' && url.endsWith('/internal/tenants')) {
        const declared = body as { tenantId: string; client: { clientId: string } };
        return json(201, { tenantId: declared.tenantId, client: { clientId: declared.client.clientId, secret: 's', enabled: true } });
      }
      if (method === 'PATCH') return json(200, { enabled: false });
      if (method === 'DELETE') {
        const status = options.gatewayDeleteStatus ?? 204;
        return status === 204 ? new Response(null, { status }) : json(status, { error: { code: 'NOT_FOUND', message: 'Client not found' } });
      }
    }
    if (url.startsWith(config.PAYGATE_URL)) {
      if (url.endsWith('/mail/invalidate')) return new Response(null, { status: 204 });
      if (url.endsWith('/internal/apps/billing')) {
        const status = options.paygateStatus ?? 200;
        return json(status, status === 200 ? { tiers: [] } : { error: 'PROVIDER_ERROR', message: 'paygate is down' });
      }
      if (method === 'DELETE') return new Response(null, { status: 204 });
    }
    return json(404, { error: 'NOT_FOUND', message: `stub has no route for ${method} ${url}` });
  };
  return { calls, fetch: fetchImpl };
}

/** Enough of drizzle for reserveApp, onboardApp and deleteApp. */
function fakeDb(existingApp: Record<string, unknown> | undefined, options: { insertError?: unknown } = {}) {
  const inserted: Array<{ table: unknown; values: Record<string, unknown> }> = [];
  const updated: Array<Record<string, unknown>> = [];
  const deleted: unknown[] = [];
  const selected: unknown[] = [];
  const chain = (result: unknown[]) => {
    const thenable = {
      where: () => thenable,
      set: (values: Record<string, unknown>) => {
        updated.push(values);
        return thenable;
      },
      limit: () => thenable,
      then: (resolve: (v: unknown[]) => void, reject?: (e: unknown) => void) => Promise.resolve(result).then(resolve, reject),
      catch: () => thenable,
    };
    return thenable;
  };
  const writer = {
    insert: (table: unknown) => ({
      values: (values: Record<string, unknown>) => {
        if (options.insertError) return Promise.reject(options.insertError);
        inserted.push({ table, values });
        const done = Promise.resolve();
        return Object.assign(done, { returning: async () => [{ keyId: 'key-1' }] });
      },
    }),
    delete: (table: unknown) => ({
      where: () => {
        deleted.push(table);
        return Promise.resolve();
      },
    }),
  };
  const db = {
    query: { apps: { findFirst: async () => existingApp } },
    select: () => ({
      from: (table: unknown) => {
        selected.push(table);
        // The pending app holds the key it was reserved with.
        return chain(table === apiKeys && existingApp ? [{ keyId: 'reserved-key' }] : []);
      },
    }),
    update: () => chain([]),
    ...writer,
    transaction: async <T>(fn: (tx: typeof writer) => Promise<T>) => fn(writer),
  } as unknown as PlatformDb;
  return { db, inserted, updated, deleted, selected };
}

const licensing = {
  ensureAppKey: async (appId: string) => ({ appId, publicKey: 'pk', expiresAt: '2036-01-01T00:00:00.000Z', rootPublicKey: 'rpk' }),
} as unknown as LicensingService;
const consent = { recordAppDocuments: async () => {} } as unknown as ConsentService;

function service(stub: ReturnType<typeof stackStub>, db: PlatformDb) {
  return new OrchestratorService(db, config, silentLogger, licensing, consent, { fetch: stub.fetch, retryDelaysMs: [1] });
}

const PENDING_ROW = { appId: 'demo', displayName: 'Demo', status: 'pending', config: {}, deletedAt: null };

const declaration = {
  appId: 'demo',
  displayName: 'Demo',
  auth: { redirectUris: ['https://demo.example.test/cb'] },
  billing: { tiers: [{ key: 'free', displayName: { en: 'Free' } }] },
};

describe('reserving an app', () => {
  it('writes a pending row and one key, and calls no other service', async () => {
    const stub = stackStub();
    const { db, inserted } = fakeDb(undefined);
    const result = await service(stub, db).reserveApp({
      appId: 'demo',
      displayName: 'Demo',
      scopes: ['auth', 'billing', 'credits', 'register'],
      keyName: 'Default API Key',
    });

    assert.equal(result.status, 'pending');
    assert.ok(typeof result.apiKey === 'string' && (result.apiKey as string).startsWith('ssk_test_'));
    assert.equal(result.keyId, 'key-1');
    const row = inserted.find((i) => i.table === apps)!.values;
    assert.deepEqual(row, { appId: 'demo', displayName: 'Demo', status: 'pending', config: {} });
    const key = inserted.find((i) => i.table === apiKeys)!.values;
    assert.deepEqual(key.scopes, ['auth', 'billing', 'credits', 'register']);
    assert.equal(key.appId, 'demo');
    assert.notEqual(key.keyHash, result.apiKey, 'only the hash is stored');
    assert.deepEqual(stub.calls, [], 'no Keycloak, no paygate');
  });

  it('refuses a taken id with 409, a soft-deleted app included', async () => {
    for (const row of [{ ...PENDING_ROW, status: 'active' }, { ...PENDING_ROW, status: 'deleted', deletedAt: new Date() }]) {
      const { db, inserted } = fakeDb(row);
      await assert.rejects(
        service(stackStub(), db).reserveApp({ appId: 'demo', displayName: 'Demo', scopes: ['register'], keyName: 'k' }),
        (err: AppError) => err.statusCode === 409 && err.code === 'APP_ID_TAKEN',
      );
      assert.equal(inserted.length, 0);
    }
  });

  it('turns a race on the primary key into the same 409', async () => {
    const { db } = fakeDb(undefined, { insertError: Object.assign(new Error('wrapped'), { cause: { code: '23505' } }) });
    await assert.rejects(
      service(stackStub(), db).reserveApp({ appId: 'demo', displayName: 'Demo', scopes: ['register'], keyName: 'k' }),
      (err: AppError) => err.statusCode === 409,
    );
  });
});

describe('the first registration of a pending app', () => {
  it('updates the row to active, creates the client and billing, and issues no second key', async () => {
    const stub = stackStub();
    const { db, inserted, updated } = fakeDb(PENDING_ROW);
    const result = await service(stub, db).onboardApp(declaration, { kind: 'app', appId: 'demo', keyId: 'reserved-key' });

    assert.equal(result.status, 'active');
    assert.equal(result.apiKey, undefined, 'the app already holds its key');
    assert.equal(inserted.length, 0, 'no new row, no new key');
    const write = updated.find((u) => u.status !== undefined)!;
    assert.equal(write.status, 'active');
    assert.equal(write.deletedAt, null);
    // A reserved row has none, and the gateway refuses every call for an app
    // without one ("App does not have an auth tenant configured") -- the
    // login page's branding among them (demoapp, 2026-10-25).
    assert.equal(write.authTenantId, 'demo', 'the registration names the auth tenant');
    assert.ok(stub.calls.some((c) => c.method === 'POST' && c.url.endsWith('/internal/tenants')), 'the client was created');
    assert.ok(stub.calls.some((c) => c.method === 'POST' && c.url.endsWith('/internal/apps/billing')), 'billing was set up');
  });

  it('rolls back like a first registration when billing fails: the client it created is disabled', async () => {
    const stub = stackStub({ paygateStatus: 502 });
    const { db, updated } = fakeDb(PENDING_ROW);
    await assert.rejects(service(stub, db).onboardApp(declaration, { kind: 'app', appId: 'demo', keyId: 'reserved-key' }), /paygate/);
    const disabled = stub.calls.find((c) => c.method === 'PATCH');
    assert.ok(disabled, 'the client was disabled');
    assert.equal(disabled.url, `${config.AUTH_GATEWAY_URL}/internal/tenants/demo/clients/demo-app`);
    assert.equal(updated.length, 0, 'the row stays pending');
  });
});

describe('deleting a pending app', () => {
  it('removes the row, its keys and its consent documents even when a soft delete was asked for', async () => {
    const stub = stackStub({ gatewayDeleteStatus: 404 });
    const { db, deleted, updated, selected } = fakeDb(PENDING_ROW);
    await service(stub, db).deleteApp('demo', false);

    for (const table of [apiKeys, consentRecords, consentDocuments, apps]) {
      assert.ok(deleted.includes(table), 'every table that names the app is emptied');
    }
    assert.ok(!selected.includes(appLicenseKeys), 'a pending app has no signing key to ask about');
    assert.equal(updated.length, 0, 'no soft-delete mark');
    assert.ok(stub.calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/internal/tenants/demo')));
    assert.ok(stub.calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/internal/apps/demo/billing')));
    assert.ok(!stub.calls.some((c) => c.method === 'PATCH'), 'nothing is disabled, it is gone');
  });
});
