/**
 * No "review profile" form after a social login (2026-10-25). Submitting it
 * lowercased an email the identity provider had sent with capitals, Keycloak
 * took that for a changed address, and `trustEmail` was not applied: a
 * Microsoft work account with no surname was asked to verify its email.
 *
 *   npm test --workspace=services/auth-gateway
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { KeycloakAdapter } from '../src/adapters/keycloak/index.js';
import { KeycloakStub } from './keycloak-stub.js';
import { silentLogger } from './harness.js';

const KEY = 'update.profile.on.first.login';

function adapter(stub: KeycloakStub): KeycloakAdapter {
  return new KeycloakAdapter(
    'http://keycloak.test', undefined, undefined, silentLogger, 'saas-stack', 'SaaS Stack',
    'svc', 'svc-secret', undefined, false,
    { fetch: stub.fetch },
  );
}

describe('the first broker login flow', () => {
  it('has its review profile form turned off on every boot', async () => {
    const stub = new KeycloakStub();
    await adapter(stub).ensureSharedRealm();
    assert.equal(stub.authConfigs.get('cfg-review')!.config[KEY], 'off');
    assert.equal(stub.authConfigs.get('cfg-review')!.alias, 'review profile config', 'the rest of the config kept');
  });

  it('is left alone when the form is off already', async () => {
    const stub = new KeycloakStub();
    stub.authConfigs.get('cfg-review')!.config[KEY] = 'off';
    await adapter(stub).ensureSharedRealm();
    assert.ok(!stub.calls.some((c) => c.method === 'PUT' && c.path.includes('/authentication/config/')));
  });

  it('gets a config of its own when the step has none', async () => {
    const stub = new KeycloakStub();
    delete stub.firstBrokerFlow[0].authenticationConfig;
    stub.authConfigs.clear();
    await adapter(stub).ensureSharedRealm();
    const id = stub.firstBrokerFlow[0].authenticationConfig!;
    assert.equal(stub.authConfigs.get(id)!.config[KEY], 'off');
  });

  it('is not touched when the operator took the review step out', async () => {
    const stub = new KeycloakStub();
    stub.firstBrokerFlow.splice(0, 1);
    await adapter(stub).ensureSharedRealm();
    assert.equal(stub.authConfigs.get('cfg-review')!.config[KEY], 'missing');
  });

  it('never stops the gateway from starting', async () => {
    const stub = new KeycloakStub();
    stub.failWhen.push({ method: 'GET', path: /first%20broker%20login/, status: 500 });
    await adapter(stub).ensureSharedRealm();
  });
});

describe('the address of a Microsoft account', () => {
  const provider = (alias: string, providerId: string, config: Record<string, string> = {}) => ({
    alias, providerId, enabled: true, trustEmail: true, firstBrokerLoginFlowAlias: 'first broker login',
    config: { clientId: 'client', clientSecret: '**********', ...config },
  });

  it('is proven by mail, on a provider made before this rule too', async () => {
    const stub = new KeycloakStub();
    const before = provider('microsoft', 'microsoft', { prompt: 'select_account' });
    stub.identityProviders.set('microsoft', before);
    stub.identityProviders.set('work', provider('work', 'microsoft', { tenantId: ' Common ' }));
    stub.identityProviders.set('google', provider('google', 'google'));
    await adapter(stub).ensureSharedRealm();
    assert.deepEqual(stub.identityProviders.get('microsoft'), { ...before, trustEmail: false }, 'and nothing else is written');
    assert.equal(stub.identityProviders.get('work')!.trustEmail, false);
    assert.equal(stub.identityProviders.get('google')!.trustEmail, true);

    const writes = () => stub.calls.filter((c) => c.method === 'PUT' && c.path.includes('/identity-provider/')).length;
    assert.equal(writes(), 2);
    await adapter(stub).ensureSharedRealm();
    assert.equal(writes(), 2, 'written once');
  });

  it('is taken as it is from the one organisation the operator named', async () => {
    const stub = new KeycloakStub();
    stub.identityProviders.set('microsoft', provider('microsoft', 'microsoft', { tenantId: '11111111-2222-4333-8444-555555555555' }));
    await adapter(stub).ensureSharedRealm();
    assert.equal(stub.identityProviders.get('microsoft')!.trustEmail, true);
  });

  it('is not trusted on a provider added through the API', async () => {
    const stub = new KeycloakStub();
    await adapter(stub).addIdentityProvider('saas-stack', { type: 'microsoft', clientId: 'client', clientSecret: 'made-up' });
    assert.notEqual(stub.identityProviders.get('microsoft')!.trustEmail, true);
  });

  it('never stops the gateway from starting', async () => {
    const stub = new KeycloakStub();
    stub.failWhen.push({ method: 'GET', path: /identity-provider\/instances/, status: 500 });
    await adapter(stub).ensureSharedRealm();
  });
});
