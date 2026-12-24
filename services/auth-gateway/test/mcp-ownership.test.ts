/**
 * An MCP scope has one owner, and so has a resource. The scope carries the
 * owner's mark; an app converges its own scopes on every start and can touch
 * nobody else's: not another app's, and not one of Keycloak's own.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AppMcpNames, McpConfig } from '@saas-stack/shared';
import { KeycloakStub } from './keycloak-stub.js';
import { adapterFor } from './harness.js';

const REALM = 'saas-stack';
const OWNER = 'stack.mcp.app';

const mcp = (resourceUrl: string, ...scopes: string[]): McpConfig => ({
  resourceUrl,
  scopes: scopes.map((name) => ({ name, displayName: { en: `Text of ${name}` } })),
  dcr: { enabled: true },
});
const NOTES = mcp('https://notes.example.com/mcp', 'notes:pages:read');

function realmWith(...appIds: string[]): KeycloakStub {
  const stub = new KeycloakStub();
  for (const appId of appIds) stub.addClient(`${appId}-app`);
  return stub;
}

/** A scope as an earlier release wrote it: the audience is there, the owner is not. */
function unmarked(stub: KeycloakStub, name: string, audience: string) {
  const scope = stub.addClientScope({
    name,
    attributes: { 'include.in.token.scope': 'true', 'gui.order': '7' },
    protocolMappers: [{ name: 'mcp-audience', protocolMapper: 'oidc-audience-mapper', config: { 'included.custom.audience': audience } }],
  });
  stub.defaultOptionalScopes.add(scope.id);
  return scope;
}

const audienceOf = (stub: KeycloakStub, name: string) =>
  stub.scopeNamed(name)!.protocolMappers.find((m) => m.name === 'mcp-audience')!.config['included.custom.audience'];
const writes = (stub: KeycloakStub) => stub.calls.filter((c) => c.method !== 'GET' && c.path.startsWith('/admin/'));

describe('declaring MCP scopes', () => {
  it('marks each scope with the app that declared it, and converges it afterwards', async () => {
    const stub = realmWith('notes');
    const adapter = adapterFor(stub, REALM);
    await adapter.configureMcp('notes', NOTES);
    assert.equal(stub.scopeNamed('notes:pages:read')!.attributes[OWNER], 'notes');

    await adapter.configureMcp('notes', mcp('https://new.example.com/mcp', 'notes:pages:read'));
    assert.equal(audienceOf(stub, 'notes:pages:read'), 'https://new.example.com/mcp');
    assert.equal(stub.scopeNamed('notes:pages:read')!.attributes[OWNER], 'notes');
  });

  it("refuses another app's scope, and writes nothing at all", async () => {
    const stub = realmWith('notes', 'shop');
    const adapter = adapterFor(stub, REALM);
    await adapter.configureMcp('notes', NOTES);
    const before = JSON.stringify([...stub.clientScopes.values()]);
    stub.calls.length = 0;

    await assert.rejects(
      adapter.configureMcp('shop', mcp('https://shop.example.com/mcp', 'shop:orders:read', 'notes:pages:read')),
      (err: { statusCode?: number; code?: string; message: string }) =>
        err.statusCode === 409 && err.code === 'MCP_SCOPE_TAKEN' && /notes:pages:read/.test(err.message),
    );

    assert.equal(JSON.stringify([...stub.clientScopes.values()]), before);
    assert.deepEqual(writes(stub), []);
  });

  it("refuses the name of a scope that is Keycloak's own", async () => {
    for (const name of ['email', 'roles', 'offline_access']) {
      const stub = realmWith('shop');
      const scope = stub.addClientScope({ name, attributes: { 'consent.screen.text': 'its own' } });
      await assert.rejects(adapterFor(stub, REALM).configureMcp('shop', mcp('https://shop.example.com/mcp', name)), { code: 'MCP_SCOPE_TAKEN' });
      assert.deepEqual(stub.clientScopes.get(scope.id)!.protocolMappers, []);
      assert.equal(stub.defaultOptionalScopes.size, 0);
    }
  });

  it("refuses the resource another app's scopes put into a token, a trailing slash or not", async () => {
    const stub = realmWith('notes', 'shop');
    const adapter = adapterFor(stub, REALM);
    await adapter.configureMcp('notes', NOTES);
    for (const resource of ['https://notes.example.com/mcp', 'https://notes.example.com/mcp/', 'https://NOTES.example.com:443/mcp']) {
      await assert.rejects(adapter.configureMcp('shop', mcp(resource, 'shop:orders:read')), { code: 'MCP_RESOURCE_TAKEN', message: /If that app is gone/ });
    }
    assert.equal(stub.scopeNamed('shop:orders:read'), undefined);
  });

  it('takes over a scope from before the mark when it is plainly the app\'s own: by its name, or by its audience', async () => {
    const stub = realmWith('notes');
    unmarked(stub, 'notes:pages:read', 'https://old.example.com/mcp');
    unmarked(stub, 'pages.write', 'https://notes.example.com/mcp');
    await adapterFor(stub, REALM).configureMcp('notes', mcp('https://notes.example.com/mcp', 'notes:pages:read', 'pages.write'));
    for (const name of ['notes:pages:read', 'pages.write']) {
      assert.equal(stub.scopeNamed(name)!.attributes[OWNER], 'notes');
      assert.equal(audienceOf(stub, name), 'https://notes.example.com/mcp');
    }
  });

  it('refuses one from before the mark that points elsewhere', async () => {
    const stub = realmWith('shop');
    unmarked(stub, 'notes:pages:read', 'https://notes.example.com/mcp');
    await assert.rejects(adapterFor(stub, REALM).configureMcp('shop', mcp('https://shop.example.com/mcp', 'notes:pages:read')), { code: 'MCP_SCOPE_TAKEN' });
    assert.equal(audienceOf(stub, 'notes:pages:read'), 'https://notes.example.com/mcp');
  });

  it('refuses a scope another app created between the look and the write', async () => {
    const stub = realmWith('shop');
    const racing = stub.fetch;
    let raced = false;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      if (init?.method === 'POST' && /\/client-scopes$/.test(String(input)) && !raced) {
        raced = true;
        await adapterFor(stub, REALM).configureMcp('notes', mcp('https://notes.example.com/mcp', 'things'));
      }
      return racing(input, init);
    };
    const adapter = adapterFor({ fetch } as KeycloakStub, REALM);
    await assert.rejects(adapter.configureMcp('shop', mcp('https://shop.example.com/mcp', 'things')), { code: 'MCP_SCOPE_TAKEN' });
    assert.equal(audienceOf(stub, 'things'), 'https://notes.example.com/mcp');
  });
});

describe('the first start after the update', () => {
  it('marks the scopes nobody marked: the app the name says, then the one that declares it, the oldest first', async () => {
    const stub = realmWith('notes', 'shop');
    for (const name of ['notes:pages:read', 'things', 'shop:orders:read', 'gone:x:y']) unmarked(stub, name, 'https://x.example.com/mcp');
    stub.addClientScope({ name: 'email' });
    const apps: AppMcpNames[] = [
      { appId: 'shop', scopes: ['shop:orders:read', 'notes:pages:read', 'things'] },
      { appId: 'notes', scopes: ['notes:pages:read', 'things'] },
    ];
    const adapter = adapterFor(stub, REALM);
    await adapter.ensureOwnMcpScopes(REALM, apps);

    const owner = (name: string) => stub.scopeNamed(name)!.attributes[OWNER];
    assert.equal(owner('notes:pages:read'), 'notes', 'its name says whose it is, whoever declared it first');
    assert.equal(owner('shop:orders:read'), 'shop');
    assert.equal(owner('things'), 'shop', 'two apps declare it: the one registered first');
    assert.equal(owner('gone:x:y'), undefined, 'no registered app has a claim');
    assert.equal(owner('email'), undefined);
    assert.equal(stub.scopeNamed('things')!.attributes['gui.order'], '7', 'the rest of the scope is as it was');
    assert.equal(audienceOf(stub, 'things'), 'https://x.example.com/mcp');

    stub.calls.length = 0;
    await adapter.ensureOwnMcpScopes(REALM, apps);
    assert.deepEqual(writes(stub), [], 'once');
  });

  it("takes a mark over the registered apps' declarations", async () => {
    const stub = realmWith('notes', 'shop');
    const adapter = adapterFor(stub, REALM);
    await adapter.configureMcp('notes', mcp('https://notes.example.com/mcp', 'things'));
    stub.clientOptionalScopes.set(stub.clients.get('shop-app')!, new Set([stub.scopeNamed('things')!.id]));
    await adapter.ensureOwnMcpScopes(REALM, [{ appId: 'shop', scopes: ['things'] }, { appId: 'notes', scopes: ['things'] }]);
    assert.equal(stub.scopeNamed('things')!.attributes[OWNER], 'notes');
    assert.equal(stub.clientOptionalScopes.get(stub.clients.get('shop-app')!)!.size, 0);
    assert.equal(stub.clientOptionalScopes.get(stub.clients.get('notes-app')!)!.size, 1);
  });
});

describe('withdrawing MCP', () => {
  it("deletes the app's own scopes and leaves another app's, whatever the body names", async () => {
    const stub = realmWith('notes', 'shop');
    const adapter = adapterFor(stub, REALM);
    await adapter.configureMcp('notes', NOTES);
    await adapter.configureMcp('shop', mcp('https://shop.example.com/mcp', 'shop:orders:read'));
    const email = stub.addClientScope({ name: 'email' });

    await adapter.revokeMcp('shop', mcp('https://shop.example.com/mcp', 'shop:orders:read', 'notes:pages:read', 'email'));

    assert.equal(stub.scopeNamed('shop:orders:read'), undefined);
    assert.ok(stub.scopeNamed('notes:pages:read'));
    assert.ok(stub.clientScopes.has(email.id));
    assert.ok(stub.defaultOptionalScopes.has(stub.scopeNamed('notes:pages:read')!.id));
    const allowed = stub.anonymousPolicy('allowed-client-templates')!.config['allowed-client-scopes'];
    assert.ok(allowed.includes('notes:pages:read') && allowed.includes('email') && !allowed.includes('shop:orders:read'));
  });
});
