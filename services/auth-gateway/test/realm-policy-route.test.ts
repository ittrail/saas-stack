/**
 * The operator's sign-in policy through the gateway's own route, over the
 * Keycloak stub: what the portal sends lands in the realm, in the browser
 * flow and on the required action; what the portal did not send is not
 * touched; and the answer is read back from Keycloak, not echoed.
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

/** `null` for a realm per tenant: an explicit `undefined` would take the default. */
async function gateway(stub: KeycloakStub, sharedRealm: string | null = 'saas-stack') {
  const realm = sharedRealm ?? undefined;
  const adapter = adapterFor(stub, realm);
  const fastify = Fastify({ logger: false });
  registerErrorHandler(fastify, silentLogger);
  await fastify.register(internalRoutes({ authProvider: adapter, platformAdminKey: 'platform', sharedRealmName: realm }));
  await fastify.ready();
  return fastify;
}

const platform = { authorization: 'Bearer platform' };

describe('GET /internal/realm/policy', () => {
  it('reads the realm, the OTP sub-flow and the required action into one policy', async () => {
    const stub = new KeycloakStub();
    Object.assign(stub.realm, {
      passwordPolicy: 'length(10) and notUsername(undefined)',
      bruteForceProtected: true,
      failureFactor: 5,
      waitIncrementSeconds: 60,
      maxFailureWaitSeconds: 900,
      maxDeltaTimeSeconds: 43200,
      permanentLockout: false,
      ssoSessionIdleTimeout: 1800,
      ssoSessionMaxLifespan: 36000,
      registrationAllowed: true,
    });
    const fastify = await gateway(stub);
    const res = await fastify.inject({ method: 'GET', url: '/internal/realm/policy', headers: platform });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json().data, {
      password: { minLength: 10, notUsername: true },
      mfa: 'optional',
      bruteForce: { enabled: true, permanentLockout: false, failureFactor: 5, waitIncrementSeconds: 60, maxFailureWaitSeconds: 900, maxDeltaTimeSeconds: 43200 },
      sessions: { idleSeconds: 1800, maxSeconds: 36000 },
      registrationAllowed: true,
    });
    await fastify.close();
  });

  it('is refused without the platform key, and says so on a realm-per-tenant deployment', async () => {
    const shared = await gateway(new KeycloakStub());
    assert.equal((await shared.inject({ method: 'GET', url: '/internal/realm/policy' })).statusCode, 401);
    assert.equal((await shared.inject({ method: 'GET', url: '/internal/realm/policy', headers: { authorization: 'Bearer ssk_test_x' } })).statusCode, 403);
    await shared.close();

    const perTenant = await gateway(new KeycloakStub(), null);
    const res = await perTenant.inject({ method: 'GET', url: '/internal/realm/policy', headers: platform });
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error.message, /realm per tenant/);
    await perTenant.close();
  });
});

describe('PUT /internal/realm/policy', () => {
  it('writes the password policy and the lifetimes to the realm and leaves the blocks it was not sent', async () => {
    const stub = new KeycloakStub();
    Object.assign(stub.realm, { passwordPolicy: 'hashIterations(210000)', bruteForceProtected: true, failureFactor: 5, ssoSessionIdleTimeout: 1800 });
    const fastify = await gateway(stub);

    const res = await fastify.inject({
      method: 'PUT',
      url: '/internal/realm/policy',
      headers: platform,
      payload: { password: { minLength: 12, digits: 1, notEmail: true }, sessions: { idleSeconds: 900 } },
    });
    assert.equal(res.statusCode, 200, res.body);

    const [put] = stub.callsTo('PUT', /\/admin\/realms\/saas-stack$/);
    assert.deepEqual(put.body, {
      // The term the portal does not know survives the save.
      passwordPolicy: 'length(12) and digits(1) and notEmail and hashIterations(210000)',
      ssoSessionIdleTimeout: 900,
      // Keycloak puts it back to its default with every write that does not name it.
      oauth2DeviceCodeLifespan: 1,
    });
    assert.equal(stub.realm.bruteForceProtected, true, 'the brute-force block was not sent and is untouched');
    assert.equal(stub.realm.failureFactor, 5);
    assert.deepEqual(res.json().data.password, { minLength: 12, digits: 1, notEmail: true });
    assert.equal(res.json().data.sessions.idleSeconds, 900);
    await fastify.close();
  });

  it('makes a second factor required: the OTP sub-flow and form go REQUIRED and CONFIGURE_TOTP becomes a default action', async () => {
    const stub = new KeycloakStub();
    const fastify = await gateway(stub);

    const res = await fastify.inject({ method: 'PUT', url: '/internal/realm/policy', headers: platform, payload: { mfa: 'required' } });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().data.mfa, 'required');

    const subflow = stub.browserFlow.find((e) => e.id === 'exec-2fa')!;
    const otpForm = stub.browserFlow.find((e) => e.id === 'exec-otp')!;
    assert.equal(subflow.requirement, 'REQUIRED');
    assert.equal(otpForm.requirement, 'REQUIRED');
    assert.deepEqual(
      [stub.requiredActions.get('CONFIGURE_TOTP')!.enabled, stub.requiredActions.get('CONFIGURE_TOTP')!.defaultAction],
      [true, true],
    );
    // The whole representation went back, not a bare {enabled}: Keycloak's
    // PUT replaces the action and a body without its alias is a 400.
    const [actionPut] = stub.callsTo('PUT', /required-actions\/CONFIGURE_TOTP$/);
    assert.equal((actionPut.body as { alias: string }).alias, 'CONFIGURE_TOTP');
    // No realm PUT at all: nothing in the realm representation changed.
    assert.equal(stub.callsTo('PUT', /\/admin\/realms\/saas-stack$/).length, 0);

    // ...and back to optional, then off, each read back from the flow.
    const optional = await fastify.inject({ method: 'PUT', url: '/internal/realm/policy', headers: platform, payload: { mfa: 'optional' } });
    assert.equal(optional.json().data.mfa, 'optional');
    assert.equal(subflow.requirement, 'CONDITIONAL');
    assert.equal(otpForm.requirement, 'ALTERNATIVE');
    assert.equal(stub.requiredActions.get('CONFIGURE_TOTP')!.defaultAction, false);

    const off = await fastify.inject({ method: 'PUT', url: '/internal/realm/policy', headers: platform, payload: { mfa: 'off' } });
    assert.equal(off.json().data.mfa, 'off');
    assert.equal(subflow.requirement, 'DISABLED');
    assert.equal(stub.requiredActions.get('CONFIGURE_TOTP')!.enabled, false);
    await fastify.close();
  });

  it('refuses a block it does not know and a number a realm cannot carry', async () => {
    const fastify = await gateway(new KeycloakStub());
    const unknown = await fastify.inject({ method: 'PUT', url: '/internal/realm/policy', headers: platform, payload: { passwordPolicy: 'length(8)' } });
    assert.equal(unknown.statusCode, 400);
    const absurd = await fastify.inject({ method: 'PUT', url: '/internal/realm/policy', headers: platform, payload: { sessions: { idleSeconds: 5 } } });
    assert.equal(absurd.statusCode, 400);
    await fastify.close();
  });
});
