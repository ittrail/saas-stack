/**
 * One realm holds every app's MCP scopes, and each of them puts its own app's
 * audience into a token. Keycloak hands a new client all of them, because they
 * are the realm's default-optional scopes; an app's own client keeps only its
 * own, so what an app can ask Keycloak for on behalf of a person ends at the
 * app itself.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AppMcpNames } from '@saas-stack/shared';
import { KeycloakStub } from './keycloak-stub.js';
import { adapterFor } from './harness.js';

const REALM = 'saas-stack';

const NOTES: AppMcpNames = { appId: 'notes', resourceUrl: 'https://notes.example.com/mcp', scopes: ['notes:pages:read', 'notes:pages:write'] };
const SHOP: AppMcpNames = { appId: 'shop', resourceUrl: 'https://shop.example.com/mcp', scopes: ['shop:orders:read'] };
const PLAIN: AppMcpNames = { appId: 'plain', scopes: [] };

const config = (app: AppMcpNames) => ({
  resourceUrl: app.resourceUrl!,
  scopes: app.scopes.map((name) => ({ name })),
  dcr: { enabled: true },
});

/** A realm as Keycloak ships it: default scopes, default-optional scopes, one of them for SAML. */
function realm(): KeycloakStub {
  const stub = new KeycloakStub();
  for (const name of ['basic', 'profile', 'email', 'roles', 'web-origins', 'acr']) {
    stub.defaultDefaultScopes.add(stub.addClientScope({ name }).id);
  }
  stub.defaultDefaultScopes.add(stub.addClientScope({ name: 'role_list', protocol: 'saml' }).id);
  for (const name of ['address', 'phone', 'offline_access', 'microprofile-jwt']) {
    stub.defaultOptionalScopes.add(stub.addClientScope({ name }).id);
  }
  return stub;
}

const held = (stub: KeycloakStub, clientId: string, kind: 'optional' | 'default' = 'optional') =>
  [...((kind === 'optional' ? stub.clientOptionalScopes : stub.clientDefaultScopes).get(stub.clients.get(clientId)!) ?? [])]
    .map((id) => stub.clientScopes.get(id)!.name)
    .sort();

const scopeWrites = (stub: KeycloakStub) =>
  stub.calls.filter((c) => c.method !== 'GET' && /-client-scopes\/|\/clients\/[^/]+$/.test(c.path));

const OPTIONAL = ['address', 'microprofile-jwt', 'offline_access', 'phone'];

describe('a new client', () => {
  it("holds the realm's own scopes and none of the apps' MCP scopes", async () => {
    const stub = realm();
    const adapter = adapterFor(stub, REALM);
    await adapter.createClient('notes', { clientId: 'notes-app', redirectUris: [] });
    await adapter.configureMcp('notes', config(NOTES));

    await adapter.createClient('plain', { clientId: 'plain-app', redirectUris: [] });

    assert.deepEqual(held(stub, 'plain-app'), OPTIONAL);
    assert.deepEqual(held(stub, 'plain-app', 'default'), ['acr', 'basic', 'email', 'profile', 'roles', 'web-origins']);
    assert.deepEqual(held(stub, 'notes-app'), [...OPTIONAL, ...NOTES.scopes].sort(), 'the app that declared them has them');
  });

  it('is not created at all when the realm\'s scopes cannot be read', async () => {
    const stub = realm();
    stub.failWhen.push({ method: 'GET', path: /\/client-scopes$/, status: 500 });
    await assert.rejects(adapterFor(stub, REALM).createClient('plain', { clientId: 'plain-app', redirectUris: [] }));
    assert.equal(stub.clients.has('plain-app'), false);
  });

  it('still gets a scope an operator put on the realm\'s lists', async () => {
    const stub = realm();
    stub.defaultOptionalScopes.add(stub.addClientScope({ name: 'department' }).id);
    await adapterFor(stub, REALM).createClient('plain', { clientId: 'plain-app', redirectUris: [] });
    assert.deepEqual(held(stub, 'plain-app'), [...OPTIONAL, 'department'].sort());
  });
});

describe('ensureOwnMcpScopes: the clients of an existing installation', () => {
  const APPS = [NOTES, SHOP, PLAIN];

  /** Three apps as an earlier release left them: each client holds every MCP scope there is. */
  async function installation(): Promise<KeycloakStub> {
    const stub = realm();
    for (const app of APPS) stub.addClient(`${app.appId}-app`);
    const adapter = adapterFor(stub, REALM);
    await adapter.configureMcp('notes', config(NOTES));
    await adapter.configureMcp('shop', config(SHOP));
    for (const clientId of ['notes-app', 'shop-app', 'plain-app']) {
      const id = stub.clients.get(clientId)!;
      stub.clientOptionalScopes.set(id, new Set(stub.defaultOptionalScopes));
      stub.clientState.set(id, { attributes: { 'post.logout.redirect.uris': 'https://x.example.com/out' } });
    }
    stub.calls.length = 0;
    return stub;
  }

  it("takes the other apps' scopes off each app's client and leaves everything else", async () => {
    const stub = await installation();
    await adapterFor(stub, REALM).ensureOwnMcpScopes(REALM, APPS);

    assert.deepEqual(held(stub, 'notes-app'), [...OPTIONAL, ...NOTES.scopes].sort());
    assert.deepEqual(held(stub, 'shop-app'), [...OPTIONAL, ...SHOP.scopes].sort());
    assert.deepEqual(held(stub, 'plain-app'), OPTIONAL);
    const attributes = stub.clientState.get(stub.clients.get('plain-app')!)!.attributes as Record<string, string>;
    assert.equal(attributes['post.logout.redirect.uris'], 'https://x.example.com/out');
    assert.equal(stub.clientScopes.size, 14, 'the scopes themselves stay');
    assert.ok(stub.defaultOptionalScopes.has(stub.scopeNamed('shop:orders:read')!.id), 'and so does the list a registering MCP client gets');
  });

  it("does the same for the gateway's own session-check client", async () => {
    const stub = await installation();
    stub.clientOptionalScopes.set(stub.addClient('auth-gateway-session-check'), new Set(stub.defaultOptionalScopes));
    await adapterFor(stub, REALM).ensureOwnMcpScopes(REALM, APPS);
    assert.deepEqual(held(stub, 'auth-gateway-session-check'), OPTIONAL);
  });

  it('leaves the MCP connections alone: registered clients, metadata documents, CLI clients, and clients an operator made', async () => {
    const stub = await installation();
    const connector = stub.addDcrClient();
    const document = 'https://claude.ai/oauth/claude-code-client-metadata';
    stub.addDocumentClient(document);
    stub.clientState.set(stub.addClient('shop-git'), { attributes: { 'stack.mcp.cli.app': 'shop' } });
    stub.addClient('wiki');
    for (const id of [connector, document, 'shop-git', 'wiki']) {
      stub.clientOptionalScopes.set(stub.clients.get(id)!, new Set(stub.defaultOptionalScopes));
    }
    const before = [connector, document, 'shop-git', 'wiki'].map((id) => held(stub, id));

    await adapterFor(stub, REALM).ensureOwnMcpScopes(REALM, APPS);

    assert.deepEqual([connector, document, 'shop-git', 'wiki'].map((id) => held(stub, id)), before);
  });

  it('happens once: a scope an operator attaches afterwards stays, and a converged start writes nothing', async () => {
    const stub = await installation();
    const adapter = adapterFor(stub, REALM);
    await adapter.ensureOwnMcpScopes(REALM, APPS);
    stub.clientOptionalScopes.get(stub.clients.get('plain-app')!)!.add(stub.scopeNamed('shop:orders:read')!.id);
    stub.calls.length = 0;

    await adapter.ensureOwnMcpScopes(REALM, APPS);

    assert.ok(held(stub, 'plain-app').includes('shop:orders:read'));
    assert.deepEqual(scopeWrites(stub), []);
  });

  it('keeps a scope an operator made a DEFAULT of the client: Keycloak only ever hands them on as optional', async () => {
    const stub = await installation();
    const plain = stub.clients.get('plain-app')!;
    const orders = stub.scopeNamed('shop:orders:read')!.id;
    stub.clientOptionalScopes.get(plain)!.delete(orders);
    stub.clientDefaultScopes.set(plain, new Set([orders]));
    await adapterFor(stub, REALM).ensureOwnMcpScopes(REALM, APPS);
    assert.deepEqual(held(stub, 'plain-app', 'default'), ['shop:orders:read']);
  });

  it('never cleans a client it created itself', async () => {
    const stub = await installation();
    const adapter = adapterFor(stub, REALM);
    await adapter.createClient('fresh', { clientId: 'fresh-app', redirectUris: [] });
    stub.clientOptionalScopes.get(stub.clients.get('fresh-app')!)!.add(stub.scopeNamed('shop:orders:read')!.id);
    await adapter.ensureOwnMcpScopes(REALM, [...APPS, { appId: 'fresh', scopes: [] }]);
    assert.ok(held(stub, 'fresh-app').includes('shop:orders:read'));
  });

  it('cleans the clients although a scope could not be marked, and comes back to the scope', async () => {
    const stub = await installation();
    const orders = stub.scopeNamed('shop:orders:read')!;
    delete orders.attributes['stack.mcp.app'];
    stub.failWhen.push({ method: 'PUT', path: new RegExp(`/client-scopes/${orders.id}$`), status: 500 });
    const adapter = adapterFor(stub, REALM);
    await assert.rejects(adapter.ensureOwnMcpScopes(REALM, APPS));
    assert.deepEqual(held(stub, 'plain-app'), OPTIONAL);

    stub.failWhen.length = 0;
    await adapter.ensureOwnMcpScopes(REALM, APPS);
    assert.equal(orders.attributes['stack.mcp.app'], 'shop');
  });

  it('comes back to a client it could not finish', async () => {
    const stub = await installation();
    const adapter = adapterFor(stub, REALM);
    const plain = stub.clients.get('plain-app')!;
    stub.failWhen.push({ method: 'DELETE', path: new RegExp(`/clients/${plain}/`), status: 500 });
    await assert.rejects(adapter.ensureOwnMcpScopes(REALM, APPS));
    assert.deepEqual(held(stub, 'shop-app'), [...OPTIONAL, ...SHOP.scopes].sort(), 'the others are done all the same');

    stub.failWhen.length = 0;
    await adapter.ensureOwnMcpScopes(REALM, APPS);
    assert.deepEqual(held(stub, 'plain-app'), OPTIONAL);
  });
});
