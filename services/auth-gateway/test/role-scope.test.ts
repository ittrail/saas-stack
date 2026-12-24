/**
 * An app's token carries the realm roles and its own client roles, never the
 * `account` client's: with Keycloak's full scope, `manage-account` opened the
 * Account REST API to every app that held a user's token (sessions, second
 * factor, linked identity providers). And the shared realm's public admin-cli
 * mints no token from a bare password.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { KeycloakStub } from './keycloak-stub.js';
import { adapterFor } from './harness.js';

const REALM = 'saas-stack';

function realmWith(): KeycloakStub {
  const stub = new KeycloakStub();
  stub.roleNames.push('super-admin');
  for (const builtIn of ['account', 'account-console', 'broker', 'realm-management']) {
    stub.clientState.set(stub.addClient(builtIn), { fullScopeAllowed: false });
  }
  for (const builtIn of ['admin-cli', 'security-admin-console']) {
    stub.clientState.set(stub.addClient(builtIn), { fullScopeAllowed: true, publicClient: true, directAccessGrantsEnabled: true });
  }
  return stub;
}

const writes = (stub: KeycloakStub) => stub.calls.filter((c) => c.method !== 'GET' && c.path.startsWith('/admin/'));
const scopeOf = (stub: KeycloakStub, id: string) => [...(stub.clientRealmScope.get(id) ?? [])].sort();

describe('ensureNarrowRoleScope', () => {
  it('maps the realm roles but the default-roles composite, THEN narrows, and marks the client', async () => {
    const stub = realmWith();
    const app = stub.addClient('notes-app');
    stub.clientState.set(app, { fullScopeAllowed: true, attributes: { 'post.logout.redirect.uris': 'https://x.example/out' } });

    await adapterFor(stub, REALM).ensureNarrowRoleScope(REALM);

    assert.deepEqual(scopeOf(stub, app), ['offline_access', 'super-admin', 'uma_authorization']);
    const state = stub.clientState.get(app)!;
    assert.equal(state.fullScopeAllowed, false);
    assert.deepEqual(state.attributes, {
      'post.logout.redirect.uris': 'https://x.example/out',
      'stack.role.scope': 'realm-roles',
    }, 'the other attributes are kept');
    const order = stub.calls.map((c) => `${c.method} ${c.path}`);
    const mapped = order.indexOf(`POST /admin/realms/${REALM}/clients/${app}/scope-mappings/realm`);
    const narrowed = order.indexOf(`PUT /admin/realms/${REALM}/clients/${app}`);
    assert.ok(mapped >= 0 && narrowed > mapped, 'the roles are mapped before the scope is narrowed');
  });

  it("treats a client without the field as Keycloak's default, full", async () => {
    const stub = realmWith();
    const app = stub.addClient('shop-app');
    await adapterFor(stub, REALM).ensureNarrowRoleScope(REALM);
    assert.equal(stub.clientState.get(app)?.fullScopeAllowed, false);
  });

  it("leaves Keycloak's own clients and a client narrow by design alone", async () => {
    const stub = realmWith();
    const cli = stub.addClient('notes-cli');
    stub.clientState.set(cli, { fullScopeAllowed: false, attributes: { 'stack.mcp.cli.app': 'notes' } });
    const dcr = stub.addDcrClient();
    stub.clientState.set(dcr, { fullScopeAllowed: false });

    await adapterFor(stub, REALM).ensureNarrowRoleScope(REALM);

    assert.deepEqual(writes(stub), [], 'no client was written');
    assert.equal(stub.clientState.get(stub.clients.get('admin-cli')!)?.fullScopeAllowed, true);
  });

  it('maps a realm role created later onto a client it narrowed, without writing the client again', async () => {
    const stub = realmWith();
    const app = stub.addClient('mail-app');
    const adapter = adapterFor(stub, REALM);
    await adapter.ensureNarrowRoleScope(REALM);
    stub.roleNames.push('auditor');
    stub.calls.length = 0;

    await adapter.ensureNarrowRoleScope(REALM);

    assert.ok(scopeOf(stub, app).includes('auditor'));
    assert.deepEqual(writes(stub).map((c) => c.method), ['POST'], 'only the new mapping');
  });

  it('is quiet on a second run', async () => {
    const stub = realmWith();
    stub.addClient('notes-app');
    const adapter = adapterFor(stub, REALM);
    await adapter.ensureNarrowRoleScope(REALM);
    stub.calls.length = 0;
    await adapter.ensureNarrowRoleScope(REALM);
    assert.deepEqual(writes(stub), []);
  });

  it('keeps the full scope when the roles cannot be mapped', async () => {
    const stub = realmWith();
    const app = stub.addClient('notes-app');
    stub.clientState.set(app, { fullScopeAllowed: true });
    stub.failWhen.push({ method: 'POST', path: /scope-mappings\/realm$/, status: 500 });

    await adapterFor(stub, REALM).ensureNarrowRoleScope(REALM);

    assert.equal(stub.clientState.get(app)?.fullScopeAllowed, true);
    assert.equal(stub.callsTo('PUT', new RegExp(`/clients/${app}$`)).length, 0);
  });

  it('narrows a client the adapter creates', async () => {
    const stub = realmWith();
    const created = await adapterFor(stub, REALM).createClient('any-app', {
      clientId: 'new-app',
      redirectUris: ['https://new.example/cb'],
    });
    const id = stub.clients.get('new-app')!;
    assert.equal(created.clientId, 'new-app');
    assert.equal(stub.clientState.get(id)?.fullScopeAllowed, false);
    assert.deepEqual(scopeOf(stub, id), ['offline_access', 'super-admin', 'uma_authorization']);
  });

  it('narrows one client by name, and says so', async () => {
    const stub = realmWith();
    const portal = stub.addClient('admin-portal-app');
    const adapter = adapterFor(stub, REALM);
    assert.equal(await adapter.ensureNarrowRoleScopeOn(REALM, 'admin-portal-app'), true);
    assert.equal(stub.clientState.get(portal)?.fullScopeAllowed, false);
    assert.equal(await adapter.ensureNarrowRoleScopeOn(REALM, 'nope-app'), false);
  });
});

describe('withoutServerErrors', () => {
  const narrow = (stub: KeycloakStub) => {
    const adapter = adapterFor(stub, REALM);
    return adapter.withoutServerErrors(async () => {
      await adapter.ensureNarrowRoleScope(REALM);
      await adapter.ensureNoAdminCliPasswordGrant(REALM);
      return true;
    });
  };

  it('is what the work says while Keycloak answers', async () => {
    const stub = realmWith();
    stub.addClient('notes-app');
    assert.equal(await narrow(stub), true);
    assert.equal(await adapterFor(stub, REALM).withoutServerErrors(async () => false), false);
  });

  it('is false when a call got no answer at all, though the step only warned', async () => {
    const stub = realmWith();
    const direct = stub.fetch;
    const adapter = adapterFor(Object.assign(Object.create(stub) as KeycloakStub, {
      fetch: (async (input, init) => {
        if (String(input).includes('/required-actions/delete_account')) throw new DOMException('timed out', 'TimeoutError');
        return direct(input, init);
      }) as typeof direct,
    }), REALM);
    assert.equal(await adapter.withoutServerErrors(async () => {
      await adapter.ensureSharedRealm();
      return true;
    }), false);
  });

  it('is false when a step only warned about a Keycloak that cannot answer, so that the set-up is done again', async () => {
    for (const failure of [
      { method: 'GET', path: /\/clients$/, status: 503 },
      { method: 'POST', path: /scope-mappings\/realm$/, status: 500 },
      { method: 'PUT', path: /\/clients\/[^/]+$/, status: 503 },
    ]) {
      const stub = realmWith();
      stub.addClient('notes-app');
      stub.failWhen.push(failure);
      assert.equal(await narrow(stub), false, `${failure.method} ${failure.status}`);
    }
  });

  it('does not count a refusal: the same call would be refused again', async () => {
    const stub = realmWith();
    stub.addClient('notes-app');
    stub.failWhen.push({ method: 'POST', path: /scope-mappings\/realm$/, status: 403 });
    assert.equal(await narrow(stub), true);
  });
});

describe('ensureNoAdminCliPasswordGrant', () => {
  it("turns off the shared realm admin-cli's password grant, and nothing else", async () => {
    const stub = realmWith();
    const adminCli = stub.clients.get('admin-cli')!;
    await adapterFor(stub, REALM).ensureNoAdminCliPasswordGrant(REALM);
    assert.equal(stub.clientState.get(adminCli)?.directAccessGrantsEnabled, false);
    assert.deepEqual(writes(stub).map((c) => c.body), [{ directAccessGrantsEnabled: false }]);
  });

  it('never touches master', async () => {
    const stub = realmWith();
    await adapterFor(stub, REALM).ensureNoAdminCliPasswordGrant('master');
    assert.deepEqual(stub.calls, []);
  });
});
