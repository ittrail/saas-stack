/**
 * A device code signs somebody else's device in. Any client that registers
 * itself may ask for the flow, so the realm's codes are over before anybody
 * could enter one, and only a client that an app declared for it has codes
 * that last (`mcp.cliClient.deviceFlow`).
 *
 * Keycloak puts the lifetime back to its default with every realm update that
 * does not name it, so every write to the realm has to.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { KeycloakStub } from './keycloak-stub.js';
import { adapterFor } from './harness.js';

describe("the realm's device codes", () => {
  it('last a second after every start, on a realm that exists as well as on a new one', async () => {
    const stub = new KeycloakStub();
    await adapterFor(stub, 'saas-stack').ensureSharedRealm();
    const sent = stub.calls.filter((c) => (c.method === 'POST' && c.path === '/admin/realms') || (c.method === 'PUT' && /^\/admin\/realms\/[^/]+$/.test(c.path)));
    assert.ok(sent.length > 0);
    for (const call of sent) assert.equal((call.body as Record<string, unknown>).oauth2DeviceCodeLifespan, 1, `${call.method} ${call.path}`);
  });

  it('still do after the operator changed the sign-in policy', async () => {
    const stub = new KeycloakStub();
    const adapter = adapterFor(stub, 'saas-stack');
    await adapter.ensureSharedRealm();
    await adapter.setRealmPolicy('saas-stack', { password: { minLength: 14 } } as never);
    assert.equal(stub.realm.oauth2DeviceCodeLifespan, 1);
  });

  it('and after a realm of its own got a new theme', async () => {
    const stub = new KeycloakStub();
    await adapterFor(stub, undefined).setTheme('example', { primaryColor: '#123456' } as never);
    assert.equal(stub.realm.oauth2DeviceCodeLifespan, 1);
  });
});
