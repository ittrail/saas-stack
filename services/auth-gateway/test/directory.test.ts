/**
 * The cross-app directory's lookup BY ID: a caller that holds user ids and
 * stores no address of anybody (PayGate's cross-app listings) asks who they
 * are in one call, and an id the realm no longer has is absent rather than
 * an error.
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

async function gateway(stub: KeycloakStub) {
  const adapter = adapterFor(stub, 'saas-stack');
  const fastify = Fastify({ logger: false });
  registerErrorHandler(fastify, silentLogger);
  await fastify.register(internalRoutes({ authProvider: adapter, platformAdminKey: 'platform', sharedRealmName: 'saas-stack' }));
  await fastify.ready();
  return fastify;
}

describe('GET /internal/users?ids=', () => {
  it('answers exactly the accounts named, with their apps, and skips one that is gone', async () => {
    const stub = new KeycloakStub();
    const ada = stub.addUser({ username: 'ada@example.test', email: 'ada@example.test', firstName: 'Ada', attributes: { app_access_a: ['1'] } });
    const alan = stub.addUser({ username: 'alan@example.test', email: 'alan@example.test', enabled: false });
    stub.addUser({ username: 'nobody@example.test', email: 'nobody@example.test' });
    const gone = '00000000-0000-4000-8000-999999999999';
    const fastify = await gateway(stub);

    const res = await fastify.inject({
      method: 'GET',
      url: `/internal/users?ids=${ada.id},${alan.id},${gone}`,
      headers: { authorization: 'Bearer platform' },
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json() as { data: Array<Record<string, unknown>>; pagination: Record<string, number> };
    assert.deepEqual(
      body.data.map((u) => [u.userId, u.email, u.enabled, u.apps]),
      [
        [ada.id, 'ada@example.test', true, ['a']],
        [alan.id, 'alan@example.test', false, []],
      ],
    );
    assert.equal(body.pagination.total, 2);
    await fastify.close();
  });

  it('refuses a list that is not made of user ids, and one longer than a page', async () => {
    const fastify = await gateway(new KeycloakStub());
    const bad = await fastify.inject({
      method: 'GET',
      url: '/internal/users?ids=not-an-id',
      headers: { authorization: 'Bearer platform' },
    });
    assert.equal(bad.statusCode, 400);
    const many = Array.from({ length: 101 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`).join(',');
    const long = await fastify.inject({
      method: 'GET',
      url: `/internal/users?ids=${many}`,
      headers: { authorization: 'Bearer platform' },
    });
    assert.equal(long.statusCode, 400);
    await fastify.close();
  });

  it('is behind the platform key, like the rest of the directory', async () => {
    const fastify = await gateway(new KeycloakStub());
    const res = await fastify.inject({
      method: 'GET',
      url: '/internal/users?ids=00000000-0000-4000-8000-000000000001',
      headers: { authorization: 'Bearer app:a' },
    });
    assert.equal(res.statusCode, 403);
    await fastify.close();
  });
});

describe('DELETE /internal/users/:userId', () => {
  it('deletes the identity whatever apps it is in, for the platform key and for no other', async () => {
    const stub = new KeycloakStub();
    const ada = stub.addUser({ username: 'ada@example.test', email: 'ada@example.test' });
    const fastify = await gateway(stub);
    const remove = (id: string, key: string) =>
      fastify.inject({ method: 'DELETE', url: `/internal/users/${id}`, headers: { authorization: `Bearer ${key}` } });

    assert.equal((await remove(ada.id, 'app:a')).statusCode, 403);
    assert.equal((await remove(`${ada.id}%3Fx`, 'platform')).statusCode, 400);
    assert.ok(stub.users.has(ada.id));
    assert.equal((await remove(ada.id, 'platform')).statusCode, 204);
    assert.equal(stub.users.has(ada.id), false);
    assert.equal((await remove(ada.id, 'platform')).statusCode, 404);
    await fastify.close();
  });
});
