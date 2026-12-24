/**
 * Signing out has to reach Keycloak, and has to be able to come back.
 *
 *   npm test --workspace=services/auth-gateway
 *
 * An app that clears only its own cookie leaves the realm's SSO session
 * alive, and the next sign-in hands the same person straight back -- with a
 * social login, the same Google account, for ever. RP-initiated logout needs
 * the app's client to list where `post_logout_redirect_uri` may point, and a
 * client created through the admin API lists nothing, so Keycloak refused
 * every one ("Invalid redirect uri"). A registration now converges that list
 * every time: the app's own `postLogoutRedirectUris`, or Keycloak's `+` ("the
 * valid redirect URIs") when it declares none.
 *
 * And the account chooser: Google and Microsoft reuse whatever account the
 * browser is signed into unless the provider carries `prompt=select_account`.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import { registerErrorHandler } from '../src/http/error-handler.js';
import { internalRoutes } from '../src/routes/internal.js';
import { KeycloakStub } from './keycloak-stub.js';
import { adapterFor, silentLogger } from './harness.js';

const platform = { authorization: 'Bearer platform' };
const GATE_RETURN = 'https://auth-gw.example.test/api/v1/_gate/return';
const ATTRIBUTE = 'post.logout.redirect.uris';

async function gateway(stub: KeycloakStub) {
  const adapter = adapterFor(stub, 'saas-stack');
  adapter.setConsentReturnUri(GATE_RETURN);
  const fastify = Fastify({ logger: false });
  registerErrorHandler(fastify, silentLogger);
  await fastify.register(internalRoutes({ authProvider: adapter, platformAdminKey: 'platform', sharedRealmName: 'saas-stack' }));
  await fastify.ready();
  return { fastify, adapter };
}

function tenant(client: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    tenantId: 'shop',
    displayName: 'Shop',
    client: { clientId: 'shop-app', redirectUris: ['https://shop.example.test/auth/callback', 'https://shop.example.test/account'], ...client },
    ...extra,
  };
}

function clientState(stub: KeycloakStub, clientId = 'shop-app'): Record<string, unknown> {
  const id = stub.clients.get(clientId);
  assert.ok(id, `${clientId} exists`);
  return stub.clientState.get(id!)!;
}

function attributes(stub: KeycloakStub, clientId = 'shop-app'): Record<string, string> {
  return (clientState(stub, clientId).attributes as Record<string, string>) ?? {};
}

describe('a registration converges where RP-initiated logout may land', () => {
  it('an app that declares nothing gets "+" -- its redirect URIs -- on its first registration', async () => {
    const stub = new KeycloakStub();
    const { fastify } = await gateway(stub);
    const res = await fastify.inject({ method: 'POST', url: '/internal/tenants', headers: platform, payload: tenant({}) });
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(attributes(stub)[ATTRIBUTE], '+');
    assert.deepEqual(res.json().client.postLogoutRedirectUris, ['+'], 'the answer says what the realm now holds');
    // `+` covers the gate's return URL too; consent-gate.test.ts pins that it
    // redirects nowhere for a browser that did not start the flow.
    assert.ok((clientState(stub).redirectUris as string[]).includes(GATE_RETURN));
    await fastify.close();
  });

  it('a declared list is written exactly, joined the way Keycloak stores it', async () => {
    const stub = new KeycloakStub();
    const { fastify } = await gateway(stub);
    const res = await fastify.inject({
      method: 'POST',
      url: '/internal/tenants',
      headers: platform,
      payload: tenant({ postLogoutRedirectUris: ['https://shop.example.test/account/signed-out', 'https://shop.example.test/'] }),
    });
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(attributes(stub)[ATTRIBUTE], 'https://shop.example.test/account/signed-out##https://shop.example.test/');
    assert.deepEqual(res.json().client.postLogoutRedirectUris, ['https://shop.example.test/account/signed-out', 'https://shop.example.test/']);
    await fastify.close();
  });

  it('a client that predates this gains the list on its next registration, and keeps its theme', async () => {
    const stub = new KeycloakStub();
    const { fastify } = await gateway(stub);
    // The first boot, as it was before: a themed client with no post-logout list at all.
    const first = await fastify.inject({
      method: 'POST',
      url: '/internal/tenants',
      headers: platform,
      payload: tenant({}, { theme: { primaryColor: '#f5b84d', displayName: 'Shop' } }),
    });
    assert.equal(first.statusCode, 201, first.body);
    const id = stub.clients.get('shop-app')!;
    const { [ATTRIBUTE]: _dropped, ...rest } = attributes(stub);
    stub.clientState.set(id, { ...clientState(stub), attributes: rest });
    assert.equal(attributes(stub)[ATTRIBUTE], undefined);

    const again = await fastify.inject({
      method: 'POST',
      url: '/internal/tenants',
      headers: platform,
      payload: tenant({ postLogoutRedirectUris: ['https://shop.example.test/account/signed-out'] }),
    });
    assert.equal(again.statusCode, 201, again.body);
    assert.equal(attributes(stub)[ATTRIBUTE], 'https://shop.example.test/account/signed-out');
    assert.equal(attributes(stub)['theme.primaryColor'], '#f5b84d', 'the theme attributes survived the PUT');
    assert.equal(attributes(stub)['theme.displayName'], 'Shop');
    // What was SENT touched the one attribute and nothing else.
    const puts = stub.callsTo('PUT', new RegExp(`/clients/${id}$`));
    const lastPut = puts[puts.length - 1].body as { attributes?: Record<string, string> };
    assert.deepEqual(lastPut.attributes, { [ATTRIBUTE]: 'https://shop.example.test/account/signed-out' });
    await fastify.close();
  });

  it('is idempotent, and dropping the declaration returns the client to "+"', async () => {
    const stub = new KeycloakStub();
    const { fastify } = await gateway(stub);
    const declared = tenant({ postLogoutRedirectUris: ['https://shop.example.test/account/signed-out'] });
    for (let i = 0; i < 3; i++) {
      const res = await fastify.inject({ method: 'POST', url: '/internal/tenants', headers: platform, payload: declared });
      assert.equal(res.statusCode, 201, res.body);
      assert.equal(attributes(stub)[ATTRIBUTE], 'https://shop.example.test/account/signed-out');
    }
    for (const payload of [tenant({}), tenant({ postLogoutRedirectUris: [] })]) {
      const res = await fastify.inject({ method: 'POST', url: '/internal/tenants', headers: platform, payload });
      assert.equal(res.statusCode, 201, res.body);
      assert.equal(attributes(stub)[ATTRIBUTE], '+');
    }
    await fastify.close();
  });

  it('refuses an empty string in the list', async () => {
    const stub = new KeycloakStub();
    const { fastify } = await gateway(stub);
    const res = await fastify.inject({ method: 'POST', url: '/internal/tenants', headers: platform, payload: tenant({ postLogoutRedirectUris: [''] }) });
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(stub.clients.has('shop-app'), false);
    await fastify.close();
  });

  it('a client the gateway creates for itself gets no list -- nothing ever signs out through it', async () => {
    const stub = new KeycloakStub();
    const adapter = adapterFor(stub, 'saas-stack');
    await adapter.createClient('saas-stack', {
      clientId: 'auth-gateway-session-check',
      redirectUris: ['https://auth-gw.example.test/api/v1/_session-check/callback'],
      publicClient: true,
      directAccessGrants: false,
    });
    const post = stub.callsTo('POST', /\/clients$/)[0].body as { attributes?: Record<string, string> };
    assert.equal(post.attributes?.['post.logout.redirect.uris'], undefined);
    assert.deepEqual((await adapter.getClient('saas-stack', 'auth-gateway-session-check')).postLogoutRedirectUris, []);
  });
});

describe('an identity provider the stack creates', () => {
  it('asks Google and Microsoft to show their account chooser, and leaves the others alone', async () => {
    const stub = new KeycloakStub();
    const adapter = adapterFor(stub, 'saas-stack');
    for (const type of ['google', 'microsoft', 'github']) {
      await adapter.addIdentityProvider('saas-stack', { type, clientId: `${type}-id`, clientSecret: `${type}-secret` });
    }
    const configs = Object.fromEntries(
      stub.callsTo('POST', /\/identity-provider\/instances$/).map((c) => {
        const body = c.body as { alias: string; config: Record<string, string> };
        return [body.alias, body.config];
      }),
    );
    assert.equal(configs.google.prompt, 'select_account');
    assert.equal(configs.microsoft.prompt, 'select_account');
    assert.equal(configs.github.prompt, undefined);
    assert.equal(configs.google.clientSecret, 'google-secret', 'the secret is still what was given');
  });
});
