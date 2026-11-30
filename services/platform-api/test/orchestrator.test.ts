/**
 * What a registration does to the rest of the stack when something in the
 * middle of it fails.
 *
 *   1. A CONVERGING registration never rolls back (audit F-07). The rollback
 *      was written for a first registration and ran on every boot: a paygate
 *      blip during a routine restart deleted the live app's Keycloak client —
 *      every session, every consent, the client secret. Now nothing that
 *      existed before the call is touched by its failure.
 *   2. A FIRST registration that fails after the client was created disables
 *      the client rather than deleting it, and never deletes a realm.
 *   3. The auth-gateway call is retried when the gateway is not answering
 *      (ECONNREFUSED while it boots — the `502 Failed to create auth tenant`
 *      Other App hit on a first registration). The call is convergent, so a
 *      retry is safe.
 *   4. The key a first registration issues carries the `register` scope.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { apiKeys, appLicenseKeys, apps, consentDocuments, consentRecords } from '@saas-stack/db';
import type { PlatformDb } from '@saas-stack/db';
import type { Logger } from '@saas-stack/shared';
import { OrchestratorService } from '../src/services/orchestrator.js';
import type { PlatformApiConfig } from '../src/config.js';
import type { LicensingService } from '../src/services/licensing-service.js';
import type { ConsentService } from '../src/services/consent-service.js';

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
} as unknown as Logger;

const config = {
  AUTH_GATEWAY_URL: 'http://auth-gateway.test',
  PAYGATE_URL: 'http://paygate.test',
  PLATFORM_ADMIN_KEY: 'k'.repeat(48),
  ENVIRONMENT: 'development',
} as PlatformApiConfig;

interface Call {
  method: string;
  url: string;
  body?: unknown;
}

/** The two internal services, canned. */
function stackStub(options: { paygateStatus?: number; refuseGatewayTimes?: number } = {}) {
  const calls: Call[] = [];
  let refusals = options.refuseGatewayTimes ?? 0;
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    let body: unknown;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    calls.push({ method, url, body });
    const json = (status: number, payload: unknown) =>
      new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });

    if (url.startsWith(config.AUTH_GATEWAY_URL)) {
      if (refusals > 0) {
        refusals -= 1;
        throw new TypeError('fetch failed: connect ECONNREFUSED 172.30.0.7:3000');
      }
      if (method === 'POST' && url.endsWith('/internal/tenants')) {
        const declared = body as { tenantId: string; client: { clientId: string } };
        return json(201, {
          tenantId: declared.tenantId,
          displayName: 'x',
          enabled: true,
          client: { clientId: declared.client.clientId, name: 'x', secret: 's', redirectUris: [], enabled: true },
        });
      }
      if (method === 'PATCH') return json(200, { clientId: 'x-app', enabled: false });
      if (method === 'DELETE') return new Response(null, { status: 204 });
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

/**
 * Enough of drizzle for onboardApp, updateApp and deleteApp: the app row, the
 * key rows, what an update wrote, and which tables a hard delete emptied.
 */
function fakeDb(existingApp: Record<string, unknown> | undefined) {
  const inserted: Array<{ table: unknown; values: unknown }> = [];
  const updated: Array<Record<string, unknown>> = [];
  const deleted: unknown[] = [];
  const deleter = {
    delete: (table: unknown) => ({
      where: () => {
        deleted.push(table);
        return Promise.resolve();
      },
    }),
  };
  const chain = (result: unknown[]) => {
    const thenable = {
      where: () => thenable,
      set: (values: Record<string, unknown>) => {
        updated.push(values);
        return thenable;
      },
      limit: () => thenable,
      then: (resolve: (v: unknown[]) => void, reject?: (e: unknown) => void) =>
        Promise.resolve(result).then(resolve, reject),
      catch: () => thenable,
    };
    return thenable;
  };
  const db = {
    query: { apps: { findFirst: async () => existingApp } },
    select: () => ({ from: (table: unknown) => chain(table === apiKeys ? (existingApp ? [{ keyId: 'existing' }] : []) : []) }),
    update: () => chain([]),
    insert: (table: unknown) => ({
      values: (values: unknown) => {
        inserted.push({ table, values });
        return Promise.resolve();
      },
    }),
    ...deleter,
    transaction: async (fn: (tx: typeof deleter) => Promise<void>) => fn(deleter),
  } as unknown as PlatformDb;
  return { db, inserted, updated, deleted };
}

const licensing = {
  ensureAppKey: async (appId: string) => ({
    appId,
    publicKey: 'pk',
    certPayload: 'c',
    certSig: 's',
    issuedAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2036-01-01T00:00:00.000Z',
    rootPublicKey: 'rpk',
  }),
} as unknown as LicensingService;

const consent = { recordAppDocuments: async () => {} } as unknown as ConsentService;

const declaration = {
  appId: 'demo',
  displayName: 'Demo',
  auth: { redirectUris: ['https://demo.example.test/cb'] },
  billing: { tiers: [{ key: 'free', displayName: { en: 'Free' } }] },
};

function service(stub: ReturnType<typeof stackStub>, db: PlatformDb) {
  return new OrchestratorService(db, config, silentLogger, licensing, consent, {
    fetch: stub.fetch,
    retryDelaysMs: [1, 1, 1],
  });
}

describe('rollback', () => {
  it('a converging registration whose billing step fails leaves the live client alone', async () => {
    const stub = stackStub({ paygateStatus: 502 });
    const { db } = fakeDb({ appId: 'demo', config: {}, deletedAt: null });
    await assert.rejects(service(stub, db).onboardApp(declaration), /paygate/);

    const touched = stub.calls.filter((c) => c.url.startsWith(config.AUTH_GATEWAY_URL) && c.method !== 'POST');
    assert.deepEqual(touched, [], 'no DELETE and no PATCH reached the auth gateway');
  });

  it('a first registration whose billing step fails disables the client it just created, and deletes nothing', async () => {
    const stub = stackStub({ paygateStatus: 502 });
    const { db, inserted } = fakeDb(undefined);
    await assert.rejects(service(stub, db).onboardApp(declaration), /paygate/);

    const deletes = stub.calls.filter((c) => c.method === 'DELETE');
    assert.deepEqual(deletes, [], 'a rollback never deletes a client or a realm');
    const disabled = stub.calls.find((c) => c.method === 'PATCH');
    assert.ok(disabled, 'the client was disabled');
    assert.equal(disabled.url, `${config.AUTH_GATEWAY_URL}/internal/tenants/demo/clients/demo-app`);
    assert.deepEqual(disabled.body, { enabled: false });
    assert.equal(inserted.length, 0, 'no app row and no key were written');
  });
});

describe('the auth-gateway call', () => {
  it('is retried while the gateway refuses connections, and the registration then succeeds', async () => {
    const stub = stackStub({ refuseGatewayTimes: 2 });
    const { db, inserted } = fakeDb(undefined);
    const result = await service(stub, db).onboardApp(declaration);
    assert.equal(result.status, 'active');
    const tenantPosts = stub.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/internal/tenants'));
    assert.equal(tenantPosts.length, 3, 'two refusals, then the answer');
    assert.ok(inserted.some((i) => i.table === apps), 'the app row was written');
  });

  it('gives up after the retries and reports the gateway, not a generic 500', async () => {
    const stub = stackStub({ refuseGatewayTimes: 10 });
    const { db } = fakeDb(undefined);
    await assert.rejects(service(stub, db).onboardApp(declaration), (err: Error & { statusCode?: number }) => {
      assert.equal(err.statusCode, 502);
      assert.match(err.message, /auth-gateway/);
      return true;
    });
  });
});

describe('a config PATCH that echoes a stored record', () => {
  it('drops the realm-wide auth keys an older record still carries, and keeps the rest', async () => {
    const stub = stackStub();
    const stored = {
      appId: 'demo',
      deletedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      config: {
        auth: { redirectUris: ['https://demo.example.test/cb'], registrationEnabled: true, identityProviders: [{ type: 'google', clientSecret: 'x' }] },
        showInHub: false,
      },
    };
    const { db, updated } = fakeDb(stored);
    const result = await service(stub, db).updateApp('demo', {
      config: { ...stored.config, showInHub: true },
    });
    assert.ok(result);
    const written = updated.find((u) => u.config !== undefined)!.config as Record<string, unknown>;
    assert.deepEqual(written.auth, { redirectUris: ['https://demo.example.test/cb'] }, 'the realm-wide leftovers are gone');
    assert.equal(written.showInHub, true, 'and the flag the caller changed landed');
  });
});

describe('the first key', () => {
  it('carries auth, billing, credits and register', async () => {
    const stub = stackStub();
    const { db, inserted } = fakeDb(undefined);
    const result = await service(stub, db).onboardApp(declaration);
    assert.ok(typeof result.apiKey === 'string' && result.apiKey.startsWith('ssk_test_'));
    const key = inserted.find((i) => i.table === apiKeys)?.values as { scopes: string[] };
    assert.deepEqual(key.scopes, ['auth', 'billing', 'credits', 'register']);
  });
});

describe('hard delete', () => {
  it('removes the app consent documents and records along with its keys and row', async () => {
    // A hard delete is documented as "permanent, all data removed". The consent
    // tables carry the app by scope rather than by foreign key, so they were
    // left behind: a throwaway app re-registered under the same id inherited
    // the old acceptances, and a changed document at an old version was
    // refused as a collision with a text nobody could see any more.
    const stub = stackStub();
    const { db, deleted } = fakeDb({ appId: 'demo', config: {}, deletedAt: null });
    await service(stub, db).deleteApp('demo', true, { purgeLicensing: true });
    for (const table of [appLicenseKeys, apiKeys, consentRecords, consentDocuments, apps]) {
      assert.ok(deleted.includes(table), 'a hard delete empties every table that names the app');
    }
    assert.ok(
      deleted.indexOf(consentRecords) < deleted.indexOf(consentDocuments),
      'records go before the documents they cite',
    );
    assert.ok(
      stub.calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/internal/tenants/demo')),
      'and the realm client is torn down',
    );
  });
});
