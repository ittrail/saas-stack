/**
 * An account is deleted by the platform's erasure, which reaches every app and
 * the billing first. Keycloak's own `delete_account` step takes the identity
 * alone, so the gateway keeps it off.
 *
 *   npm test --workspace=services/auth-gateway
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { KeycloakStub } from './keycloak-stub.js';
import { adapterFor } from './harness.js';

const ACTION = { alias: 'delete_account', name: 'Delete Account', providerId: 'delete_account', enabled: true, defaultAction: true, priority: 60, config: {} };
const writes = (stub: KeycloakStub) => stub.callsTo('PUT', /required-actions\/delete_account$/).length;

describe("Keycloak's own account deletion", () => {
  it('is switched off at every start, also where an earlier release switched it on', async () => {
    const stub = new KeycloakStub();
    stub.requiredActions.set('delete_account', { ...ACTION });
    await adapterFor(stub, 'saas-stack').ensureSharedRealm();
    assert.deepEqual(stub.requiredActions.get('delete_account'), { ...ACTION, enabled: false, defaultAction: false });
    assert.equal(stub.calls.filter((c) => c.method !== 'GET' && c.path.includes('/composites')).length, 0, 'and nobody is given the role for it');

    await adapterFor(stub, 'saas-stack').ensureSharedRealm();
    assert.equal(writes(stub), 1, 'written once');
  });

  it('is left alone where it is off or missing', async () => {
    const stub = new KeycloakStub();
    await adapterFor(stub, 'saas-stack').ensureSharedRealm();
    stub.requiredActions.set('delete_account', { ...ACTION, enabled: false });
    await adapterFor(stub, 'saas-stack').ensureSharedRealm();
    assert.equal(writes(stub), 0);
  });

  it('never stops the gateway from starting', async () => {
    const stub = new KeycloakStub();
    stub.failWhen.push({ method: 'GET', path: /required-actions\/delete_account$/, status: 500 });
    await adapterFor(stub, 'saas-stack').ensureSharedRealm();
  });
});
