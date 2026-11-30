/**
 * Which app a client id belongs to, for the login theme's branding
 * (docs/mcp.md, B).
 *
 * The admin portal's public `/branding/:clientId` maps `<appId>-app` itself;
 * for any other id it asks here. Only the stack's own marker on that exact
 * client counts: a client a stranger registered (an MCP connector, through
 * DCR) must never be dressed as an app, or its consent page would be a
 * phishing aid.
 *
 *   npm test --workspace=services/auth-gateway
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import { registerErrorHandler } from '../src/http/error-handler.js';
import { internalRoutes } from '../src/routes/internal.js';
import { KeycloakStub } from './keycloak-stub.js';
import { adapterFor, silentLogger } from './harness.js';

/** `null`: a realm per tenant. */
async function gateway(stub: KeycloakStub, realm: string | null = 'saas-stack') {
  const sharedRealm = realm ?? undefined;
  const adapter = adapterFor(stub, sharedRealm);
  const fastify = Fastify({ logger: false });
  registerErrorHandler(fastify, silentLogger);
  await fastify.register(internalRoutes({ authProvider: adapter, platformAdminKey: 'platform', sharedRealmName: sharedRealm }));
  await fastify.ready();
  return fastify;
}

async function appOf(fastify: Awaited<ReturnType<typeof gateway>>, clientId: string, key = 'platform') {
  return fastify.inject({
    method: 'GET',
    url: `/internal/clients/${clientId}/app`,
    headers: { authorization: `Bearer ${key}` },
  });
}

/** A client carrying the stack's CLI marker, as `upsertMcpCliClient` leaves it. */
function markedClient(stub: KeycloakStub, clientId: string, app: string): string {
  const id = stub.addClient(clientId);
  stub.clientState.set(id, { publicClient: true, attributes: { 'stack.mcp.cli.app': app } });
  return id;
}

const keycloakClientLookups = (stub: KeycloakStub) => stub.calls.filter((c) => /\/clients(\?|\/|$)/.test(c.path));

describe('GET /internal/clients/:clientId/app', () => {
  it("names the app whose marker the client carries", async () => {
    const stub = new KeycloakStub();
    markedClient(stub, 'example-git', 'example');
    const fastify = await gateway(stub);

    const res = await appOf(fastify, 'example-git');
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), { data: { clientId: 'example-git', appId: 'example' } });
    assert.deepEqual(
      keycloakClientLookups(stub).map((c) => `${c.method} ${c.path}`),
      ['GET /admin/realms/saas-stack/clients?clientId=example-git'],
      'one exact lookup by client id, no search',
    );
    await fastify.close();
  });

  it('finds the CLI client a registration made', async () => {
    const stub = new KeycloakStub();
    stub.addClient('example-app');
    for (const name of ['offline_access', 'basic']) stub.addClientScope({ name });
    await adapterFor(stub, 'saas-stack').configureMcp('example', {
      resourceUrl: 'https://app.example.test/mcp',
      scopes: [{ name: 'example:sites:read', displayName: { en: 'View your sites' } }],
      cliClient: { clientId: 'example-git', displayName: 'Example Git' },
    });
    const fastify = await gateway(stub);
    assert.equal((await appOf(fastify, 'example-git')).json().data.appId, 'example');
    await fastify.close();
  });

  it('gives an unmarked client no app: a DCR connector, or any client the stack did not mark', async () => {
    const stub = new KeycloakStub();
    const dcr = stub.addDcrClient();
    const plain = stub.addClient('some-tool');
    stub.clientState.set(plain, { attributes: { 'stack.something.else': 'example', description: 'example' } });
    const fastify = await gateway(stub);

    for (const clientId of [dcr, 'some-tool']) {
      const res = await appOf(fastify, clientId);
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(res.json(), { data: { clientId, appId: null } }, clientId);
    }
    await fastify.close();
  });

  it('gives an unknown client id no app', async () => {
    const fastify = await gateway(new KeycloakStub());
    const res = await appOf(fastify, 'nobody-has-this');
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().data.appId, null);
    await fastify.close();
  });

  it('gives no app for a marker that names no app id', async () => {
    const stub = new KeycloakStub();
    markedClient(stub, 'odd-tool', '../example');
    markedClient(stub, 'odd-tool-2', 'Example');
    const fastify = await gateway(stub);
    assert.equal((await appOf(fastify, 'odd-tool')).json().data.appId, null);
    assert.equal((await appOf(fastify, 'odd-tool-2')).json().data.appId, null);
    await fastify.close();
  });

  it('refuses an id that is no client id, before anything reaches Keycloak', async () => {
    const stub = new KeycloakStub();
    const fastify = await gateway(stub);
    for (const clientId of ['Bad_ID', '..%2Fadmin', 'a%20b', 'ab', 'x'.repeat(65), 'x%3Fq%3Dstack.mcp.cli.app%3Aexample']) {
      const res = await appOf(fastify, clientId);
      assert.equal(res.statusCode, 400, `${clientId}: ${res.body}`);
    }
    assert.deepEqual(keycloakClientLookups(stub), []);
    await fastify.close();
  });

  it("answers no app for an app's own client or a client the stack or Keycloak owns, without asking Keycloak", async () => {
    const stub = new KeycloakStub();
    // Even marked, these can never be an app's CLI client (cliClientIdProblem).
    markedClient(stub, 'example-app', 'example');
    markedClient(stub, 'account-console', 'example');
    const fastify = await gateway(stub);
    for (const clientId of ['example-app', 'account-console', 'admin-cli']) {
      const res = await appOf(fastify, clientId);
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(res.json().data.appId, null, clientId);
    }
    assert.deepEqual(keycloakClientLookups(stub), []);
    await fastify.close();
  });

  it('is behind the platform key', async () => {
    const stub = new KeycloakStub();
    markedClient(stub, 'example-git', 'example');
    const fastify = await gateway(stub);
    assert.equal((await appOf(fastify, 'example-git', 'app:example')).statusCode, 403);
    const anonymous = await fastify.inject({ method: 'GET', url: '/internal/clients/example-git/app' });
    assert.equal(anonymous.statusCode, 401);
    assert.deepEqual(keycloakClientLookups(stub), []);
    await fastify.close();
  });

  it('refuses on a realm-per-tenant deployment, where there is no one realm to look in', async () => {
    const stub = new KeycloakStub();
    const fastify = await gateway(stub, null);
    assert.equal((await appOf(fastify, 'example-git')).statusCode, 400);
    assert.deepEqual(keycloakClientLookups(stub), []);
    await fastify.close();
  });
});
