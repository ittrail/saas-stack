/**
 * A brand-new app registers through BOTH services.
 *
 * The platform API's orchestrator posts to the auth gateway's real
 * `/internal/tenants` route — the gateway's plugin, mounted in this process
 * over an in-memory Keycloak — so the declaration the orchestrator sends and
 * the schema the gateway accepts are checked against each other. They
 * drifted once: the gateway's schema became strict and the orchestrator was
 * still forwarding `registrationEnabled`, and every registration on the
 * stack answered 400 while every unit test in each service stayed green.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { apiKeys, apps } from '@saas-stack/db';
import type { PlatformDb } from '@saas-stack/db';
import type { Logger } from '@saas-stack/shared';
import { KeycloakStub } from '../../auth-gateway/test/keycloak-stub.js';
import { adapterFor } from '../../auth-gateway/test/harness.js';
import { internalRoutes } from '../../auth-gateway/src/routes/internal.js';
import { registerErrorHandler } from '../../auth-gateway/src/http/error-handler.js';
import { OrchestratorService } from '../src/services/orchestrator.js';
import type { PlatformApiConfig } from '../src/config.js';
import type { LicensingService } from '../src/services/licensing-service.js';
import type { ConsentService } from '../src/services/consent-service.js';

const silentLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, fatal: () => {}, trace: () => {}, child: () => silentLogger } as unknown as Logger;
const PLATFORM_KEY = 'k'.repeat(48);

function fakeDb() {
  const inserted: Array<{ table: unknown; values: Record<string, unknown> }> = [];
  const chain = (result: unknown[]) => {
    const thenable = {
      where: () => thenable,
      set: () => thenable,
      limit: () => thenable,
      then: (resolve: (v: unknown[]) => void, reject?: (e: unknown) => void) => Promise.resolve(result).then(resolve, reject),
      catch: () => thenable,
    };
    return thenable;
  };
  const db = {
    query: { apps: { findFirst: async () => undefined } },
    select: () => ({ from: () => chain([]) }),
    update: () => chain([]),
    insert: (table: unknown) => ({ values: (values: Record<string, unknown>) => { inserted.push({ table, values }); return Promise.resolve(); } }),
  } as unknown as PlatformDb;
  return { db, inserted };
}

describe('a first registration, end to end through both services', () => {
  const stub = new KeycloakStub();
  let gateway: FastifyInstance;
  let gatewayUrl = '';

  before(async () => {
    gateway = Fastify({ logger: false });
    registerErrorHandler(gateway, silentLogger);
    await gateway.register(
      internalRoutes({ authProvider: adapterFor(stub, 'saas-stack'), platformAdminKey: PLATFORM_KEY, sharedRealmName: 'saas-stack' }),
    );
    await gateway.listen({ port: 0, host: '127.0.0.1' });
    const address = gateway.server.address() as { port: number };
    gatewayUrl = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    await gateway.close();
  });

  it('creates the client with the declared redirect URIs and theme, and issues a key with the register scope', async () => {
    const config = {
      AUTH_GATEWAY_URL: gatewayUrl,
      PAYGATE_URL: 'http://paygate.test',
      PLATFORM_ADMIN_KEY: PLATFORM_KEY,
      ENVIRONMENT: 'development',
    } as PlatformApiConfig;
    // paygate is canned; the auth gateway is real.
    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.startsWith('http://paygate.test')) {
        return new Response(url.endsWith('/billing') ? JSON.stringify({ tiers: [] }) : null, {
          status: url.endsWith('/billing') ? 200 : 204,
          headers: url.endsWith('/billing') ? { 'content-type': 'application/json' } : {},
        });
      }
      return globalThis.fetch(input, init);
    };
    const { db, inserted } = fakeDb();
    const licensing = {
      ensureAppKey: async (appId: string) => ({ appId, publicKey: 'pk', certPayload: 'c', certSig: 's', issuedAt: 'i', expiresAt: 'e', rootPublicKey: 'r' }),
    } as unknown as LicensingService;
    const consent = { recordAppDocuments: async () => {} } as unknown as ConsentService;
    const orchestrator = new OrchestratorService(db, config, silentLogger, licensing, consent, { fetch: fetchImpl, retryDelaysMs: [1] });

    const result = await orchestrator.onboardApp({
      appId: 'fresh-app',
      displayName: 'Fresh App',
      domain: 'fresh.example.com',
      theme: { primaryColor: '#123456', logoUrl: 'https://fresh.example.com/logo.png' },
      auth: { redirectUris: ['https://fresh.example.com/callback'], webOrigins: ['https://fresh.example.com'] },
      billing: { tiers: [{ key: 'free', displayName: { en: 'Free' } }] },
    });

    assert.equal(result.status, 'active');
    const auth = result.auth as { client: { clientId: string; secret: string } };
    assert.equal(auth.client.clientId, 'fresh-app-app');
    assert.equal(auth.client.secret, 'secret-of-fresh-app-app', 'the client secret comes back on registration');

    const internalId = stub.clients.get('fresh-app-app');
    assert.ok(internalId, 'the OIDC client exists in the realm');
    const state = stub.clientState.get(internalId!)!;
    assert.deepEqual(state.redirectUris, ['https://fresh.example.com/callback']);
    assert.deepEqual(state.webOrigins, ['https://fresh.example.com']);
    assert.equal((state.attributes as Record<string, string>)['theme.primaryColor'], '#123456', 'the theme landed on the client');
    assert.equal(
      (state.attributes as Record<string, string>)['post.logout.redirect.uris'],
      '+',
      'an app that declares no post-logout list may sign out to any of its redirect URIs',
    );

    assert.ok(inserted.some((i) => i.table === apps), 'the app row was written');
    const key = inserted.find((i) => i.table === apiKeys)!.values;
    assert.deepEqual(key.scopes, ['auth', 'billing', 'credits', 'register']);
    assert.ok(typeof result.apiKey === 'string');
  });

  it('converges the same app again without an api key and without touching the client on a paygate failure', async () => {
    const config = {
      AUTH_GATEWAY_URL: gatewayUrl,
      PAYGATE_URL: 'http://paygate.test',
      PLATFORM_ADMIN_KEY: PLATFORM_KEY,
      ENVIRONMENT: 'development',
    } as PlatformApiConfig;
    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.startsWith('http://paygate.test')) {
        return new Response(JSON.stringify({ error: 'PROVIDER_ERROR', message: 'down' }), { status: 502, headers: { 'content-type': 'application/json' } });
      }
      return globalThis.fetch(input, init);
    };
    const { db } = fakeDb();
    (db as unknown as { query: { apps: { findFirst: () => Promise<unknown> } } }).query.apps.findFirst = async () => ({ appId: 'fresh-app', config: {}, deletedAt: null });
    const licensing = { ensureAppKey: async () => ({}) } as unknown as LicensingService;
    const consent = { recordAppDocuments: async () => {} } as unknown as ConsentService;
    const orchestrator = new OrchestratorService(db, config, silentLogger, licensing, consent, { fetch: fetchImpl, retryDelaysMs: [1] });

    await assert.rejects(
      orchestrator.onboardApp({
        appId: 'fresh-app',
        displayName: 'Fresh App',
        auth: { redirectUris: ['https://fresh.example.com/callback2'] },
        billing: { tiers: [{ key: 'free', displayName: { en: 'Free' } }] },
      }),
      /paygate/,
    );
    assert.ok(stub.clients.has('fresh-app-app'), 'the live client survived the failed convergence');
    const state = stub.clientState.get(stub.clients.get('fresh-app-app')!)!;
    assert.deepEqual(state.redirectUris, ['https://fresh.example.com/callback2'], 'the client was converged before paygate failed');
    assert.notEqual(state.enabled, false, 'and not disabled either');
  });

  // Order S22: the contract confirmation attaches the file an app's consent
  // names. paygate reads it from the STORED consents, so the registration
  // must store it — it used to be dropped on the way in.
  it("stores a consent's documentUrl with the app, where the contract confirmation reads it", async () => {
    const config = {
      AUTH_GATEWAY_URL: gatewayUrl,
      PAYGATE_URL: 'http://paygate.test',
      PLATFORM_ADMIN_KEY: PLATFORM_KEY,
      ENVIRONMENT: 'development',
    } as PlatformApiConfig;
    const { db } = fakeDb();
    const written: Array<Record<string, unknown>> = [];
    (db as unknown as { query: { apps: { findFirst: () => Promise<unknown> } } }).query.apps.findFirst = async () => ({ appId: 'fresh-app', config: {}, deletedAt: null });
    (db as unknown as { update: () => unknown }).update = () => ({
      set: (values: Record<string, unknown>) => {
        written.push(values);
        return { where: () => Promise.resolve() };
      },
    });
    const recorded: unknown[] = [];
    const licensing = { ensureAppKey: async () => ({}) } as unknown as LicensingService;
    const consent = { recordAppDocuments: async (_app: string, docs: unknown[]) => { recorded.push(...docs); } } as unknown as ConsentService;
    const orchestrator = new OrchestratorService(db, config, silentLogger, licensing, consent, { retryDelaysMs: [1] });

    await orchestrator.onboardApp({
      appId: 'fresh-app',
      displayName: 'Fresh App',
      auth: { redirectUris: ['https://fresh.example.com/callback'] },
      consents: [
        { key: 'terms', version: '2026-09-29', url: 'https://fresh.example.com/terms/', documentUrl: 'https://fresh.example.com/terms/' },
        { key: 'dpa', version: '2026-09-29', url: 'https://fresh.example.com/dpa/' },
      ],
    });

    const stored = (written[0].config as { consents: Array<Record<string, unknown>> }).consents;
    assert.equal(stored[0].documentUrl, 'https://fresh.example.com/terms/');
    assert.equal('documentUrl' in stored[1], false, 'none declared, none stored');
    assert.equal((recorded[0] as { documentUrl?: string }).documentUrl, 'https://fresh.example.com/terms/');
  });

  // Order S24: paygate reads the app's checkout wording from the stored app
  // record, so the declaration must arrive there whole.
  it("stores a declared legal block with the app, where paygate reads it", async () => {
    const config = {
      AUTH_GATEWAY_URL: gatewayUrl,
      PAYGATE_URL: 'http://paygate.test',
      PLATFORM_ADMIN_KEY: PLATFORM_KEY,
      ENVIRONMENT: 'development',
    } as PlatformApiConfig;
    const { db } = fakeDb();
    const written: Array<Record<string, unknown>> = [];
    (db as unknown as { query: { apps: { findFirst: () => Promise<unknown> } } }).query.apps.findFirst = async () => ({ appId: 'fresh-app', config: {}, deletedAt: null });
    (db as unknown as { update: () => unknown }).update = () => ({
      set: (values: Record<string, unknown>) => {
        written.push(values);
        return { where: () => Promise.resolve() };
      },
    });
    const licensing = { ensureAppKey: async () => ({}) } as unknown as LicensingService;
    const consent = { recordAppDocuments: async () => {} } as unknown as ConsentService;
    const orchestrator = new OrchestratorService(db, config, silentLogger, licensing, consent, { retryDelaysMs: [1] });
    const legal = { checkoutWaiver: { subscription: { de: 'Ihr Widerrufsrecht erlischt nicht.' } }, termsLine: 'https://fresh.example.com/legal/terms-{lang}.txt' };

    await orchestrator.onboardApp({
      appId: 'fresh-app',
      displayName: 'Fresh App',
      auth: { redirectUris: ['https://fresh.example.com/callback'] },
      legal,
    });

    assert.deepEqual((written[0].config as { legal?: unknown }).legal, legal);
  });

  it('carries a declared post-logout list through to the client, and stores it with the auth block', async () => {
    const config = {
      AUTH_GATEWAY_URL: gatewayUrl,
      PAYGATE_URL: 'http://paygate.test',
      PLATFORM_ADMIN_KEY: PLATFORM_KEY,
      ENVIRONMENT: 'development',
    } as PlatformApiConfig;
    const { db } = fakeDb();
    const written: Array<Record<string, unknown>> = [];
    (db as unknown as { query: { apps: { findFirst: () => Promise<unknown> } } }).query.apps.findFirst = async () => ({ appId: 'fresh-app', config: {}, deletedAt: null });
    (db as unknown as { update: () => unknown }).update = () => ({
      set: (values: Record<string, unknown>) => {
        written.push(values);
        return { where: () => Promise.resolve() };
      },
    });
    const licensing = { ensureAppKey: async () => ({}) } as unknown as LicensingService;
    const consent = { recordAppDocuments: async () => {} } as unknown as ConsentService;
    const orchestrator = new OrchestratorService(db, config, silentLogger, licensing, consent, { retryDelaysMs: [1] });

    const result = await orchestrator.onboardApp({
      appId: 'fresh-app',
      displayName: 'Fresh App',
      auth: {
        redirectUris: ['https://fresh.example.com/callback'],
        postLogoutRedirectUris: ['https://fresh.example.com/signed-out'],
      },
    });

    const state = stub.clientState.get(stub.clients.get('fresh-app-app')!)!;
    const attributes = state.attributes as Record<string, string>;
    assert.equal(attributes['post.logout.redirect.uris'], 'https://fresh.example.com/signed-out');
    assert.equal(attributes['theme.primaryColor'], '#123456', 'the theme from the first registration is still there');
    const client = (result.auth as { client: { postLogoutRedirectUris: string[] } }).client;
    assert.deepEqual(client.postLogoutRedirectUris, ['https://fresh.example.com/signed-out']);
    const stored = (written[0].config as { auth: Record<string, unknown> }).auth;
    assert.deepEqual(stored.postLogoutRedirectUris, ['https://fresh.example.com/signed-out']);
  });

  it('stores the sign-in address with the auth block, where the consent gate reads it -- and the tenant body does not carry it', async () => {
    // The gateway's tenant route is strict; a key it does not know refuses
    // the whole registration, and an older gateway image does not know this
    // one. The gate reads it from the app record instead.
    const config = {
      AUTH_GATEWAY_URL: gatewayUrl,
      PAYGATE_URL: 'http://paygate.test',
      PLATFORM_ADMIN_KEY: PLATFORM_KEY,
      ENVIRONMENT: 'development',
    } as PlatformApiConfig;
    const { db } = fakeDb();
    const written: Array<Record<string, unknown>> = [];
    (db as unknown as { query: { apps: { findFirst: () => Promise<unknown> } } }).query.apps.findFirst = async () => ({ appId: 'fresh-app', config: {}, deletedAt: null });
    (db as unknown as { update: () => unknown }).update = () => ({
      set: (values: Record<string, unknown>) => {
        written.push(values);
        return { where: () => Promise.resolve() };
      },
    });
    const licensing = { ensureAppKey: async () => ({}) } as unknown as LicensingService;
    const consent = { recordAppDocuments: async () => {} } as unknown as ConsentService;
    const orchestrator = new OrchestratorService(db, config, silentLogger, licensing, consent, { retryDelaysMs: [1] });

    const result = await orchestrator.onboardApp({
      appId: 'fresh-app',
      displayName: 'Fresh App',
      auth: {
        redirectUris: ['https://fresh.example.com/callback'],
        initiateLoginUri: 'https://fresh.example.com/login',
      },
    });

    const client = (result.auth as { client: Record<string, unknown> }).client;
    assert.equal(client.initiateLoginUri, undefined, 'the tenant body does not carry it');
    const stored = (written[0].config as { auth: Record<string, unknown> }).auth;
    assert.equal(stored.initiateLoginUri, 'https://fresh.example.com/login');
  });
});
