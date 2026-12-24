/**
 * What an app's API key may do to a user in shared-realm mode, and what it
 * may see. The three rules, each pinned here:
 *
 *   1. MEMBERSHIP IS STAMPED BY THE STACK, NEVER BY A CLIENT. A create that
 *      carries `app_access_<other>` lands without it (F-01).
 *   2. AN APP KEY ACTS WITHIN ITS APP. Credentials, the address, the enabled
 *      flag and the identity itself belong to the platform: with an app key
 *      those are 403 SHARED_IDENTITY, and DELETE means "leave this app" —
 *      the marker and the app's own attributes go, the account stays (F-02).
 *   3. AN APP SEES ITS OWN ATTRIBUTES ONLY. Every attribute an app writes is
 *      kept in its own namespace; another app's attributes and markers are
 *      neither readable nor writable through it (F-13).
 *
 *   npm test --workspace=services/auth-gateway
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { KeycloakStub } from './keycloak-stub.js';
import { asApp, asPlatform, buildGateway } from './harness.js';

function seedMember(stub: KeycloakStub, apps: string[], extra: Record<string, string[]> = {}) {
  const attributes: Record<string, string[]> = { ...extra };
  for (const app of apps) attributes[`app_access_${app}`] = ['1'];
  return stub.addUser({ username: 'max@example.test', email: 'max@example.test', emailVerified: true, attributes });
}

describe('F-01: a create cannot plant a user into another app', () => {
  it('drops client-supplied app_access_* and stamps only its own', async () => {
    const stub = new KeycloakStub();
    const { fastify } = await buildGateway(stub);
    const res = await fastify.inject({
      method: 'POST',
      url: '/api/v1/a/users',
      headers: asApp('a'),
      payload: {
        email: 'x@example.test',
        attributes: { app_access_b: '1', app_access_a: '1', role: 'admin' },
      },
    });
    assert.equal(res.statusCode, 201, res.body);

    const [posted] = stub.callsTo('POST', /\/users$/);
    const sent = (posted.body as { attributes: Record<string, string[]> }).attributes;
    assert.deepEqual(sent, { 'a.role': ['admin'], app_access_a: ['1'] });

    const stored = [...stub.users.values()][0];
    assert.equal(stored.attributes?.app_access_b, undefined, 'the other app never gains a member');
    assert.deepEqual(res.json().data.attributes, { role: 'admin', app_access_a: '1' });
    await fastify.close();
  });
});

describe('F-13: an app reads and writes only its own attributes', () => {
  it('presents the own marker and the own namespace, nothing else', async () => {
    const stub = new KeycloakStub();
    const user = seedMember(stub, ['a', 'b'], { 'a.plan': ['pro'], 'b.plan': ['free'], unowned: ['x'] });
    const { fastify } = await buildGateway(stub);

    const viaA = await fastify.inject({ method: 'GET', url: `/api/v1/a/users/${user.id}`, headers: asApp('a') });
    assert.equal(viaA.statusCode, 200, viaA.body);
    assert.deepEqual(viaA.json().data.attributes, { app_access_a: '1', plan: 'pro' });

    const viaB = await fastify.inject({ method: 'GET', url: `/api/v1/b/users/${user.id}`, headers: asApp('b') });
    assert.deepEqual(viaB.json().data.attributes, { app_access_b: '1', plan: 'free' });

    const listed = await fastify.inject({ method: 'GET', url: '/api/v1/a/users', headers: asApp('a') });
    assert.equal(listed.statusCode, 200, listed.body);
    assert.deepEqual(listed.json().data[0].attributes, { app_access_a: '1', plan: 'pro' });

    const attrs = await fastify.inject({ method: 'GET', url: `/api/v1/a/users/${user.id}/attributes`, headers: asApp('a') });
    assert.deepEqual(attrs.json().data, { app_access_a: '1', plan: 'pro' });
    await fastify.close();
  });

  it('a PATCH replaces the own namespace and leaves every other app alone', async () => {
    const stub = new KeycloakStub();
    const user = seedMember(stub, ['a', 'b'], { 'a.plan': ['pro'], 'a.seat': ['3'], 'b.plan': ['free'] });
    const { fastify } = await buildGateway(stub);

    const res = await fastify.inject({
      method: 'PATCH',
      url: `/api/v1/a/users/${user.id}`,
      headers: asApp('a'),
      payload: { firstName: 'Max', attributes: { plan: 'team', app_access_c: '1' } },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json().data.attributes, { app_access_a: '1', plan: 'team' });

    const raw = stub.users.get(user.id)!.attributes!;
    assert.deepEqual(raw, {
      app_access_a: ['1'],
      app_access_b: ['1'],
      'b.plan': ['free'],
      'a.plan': ['team'],
    });
    assert.equal(stub.users.get(user.id)!.firstName, 'Max');
    await fastify.close();
  });

  it('the attributes endpoint merges into the own namespace only', async () => {
    const stub = new KeycloakStub();
    const user = seedMember(stub, ['a', 'b'], { 'a.plan': ['pro'], 'b.plan': ['free'] });
    const { fastify } = await buildGateway(stub);

    const res = await fastify.inject({
      method: 'PATCH',
      url: `/api/v1/a/users/${user.id}/attributes`,
      headers: asApp('a'),
      payload: { tier: 'gold', app_access_b: '0' },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json().data, { app_access_a: '1', plan: 'pro', tier: 'gold' });

    const raw = stub.users.get(user.id)!.attributes!;
    assert.deepEqual(raw['b.plan'], ['free']);
    assert.deepEqual(raw.app_access_b, ['1'], 'another app\'s membership is not writable');
    assert.deepEqual(raw['a.tier'], ['gold']);
    await fastify.close();
  });

  it('a user without the marker is not found through this app at all', async () => {
    const stub = new KeycloakStub();
    const user = seedMember(stub, ['b']);
    const { fastify } = await buildGateway(stub);
    const res = await fastify.inject({ method: 'GET', url: `/api/v1/a/users/${user.id}`, headers: asApp('a') });
    assert.equal(res.statusCode, 404);
    await fastify.close();
  });
});

describe('F-02: the shared identity belongs to the platform, not to an app', () => {
  const refused: Array<['PUT' | 'POST', string, Record<string, unknown> | undefined]> = [
    ['PUT', 'set-password', { password: 'anotherlongpassword' }],
    ['POST', 'disable', undefined],
    ['POST', 'enable', undefined],
  ];

  for (const [method, leaf, payload] of refused) {
    it(`an app key gets 403 SHARED_IDENTITY on ${method} …/${leaf}`, async () => {
      const stub = new KeycloakStub();
      const user = seedMember(stub, ['a']);
      const { fastify } = await buildGateway(stub);
      const res = await fastify.inject({
        method,
        url: `/api/v1/a/users/${user.id}/${leaf}`,
        headers: asApp('a'),
        ...(payload ? { payload } : {}),
      });
      assert.equal(res.statusCode, 403, res.body);
      assert.equal(res.json().error.code, 'SHARED_IDENTITY');
      assert.equal(stub.callsTo('PUT', /reset-password$/).length, 0);
      assert.equal(stub.users.get(user.id)!.enabled, true);
      await fastify.close();
    });
  }

  it('an app key creates an account without a password, unverified and enabled, and sends its owner to choose one', async () => {
    const stub = new KeycloakStub();
    const { fastify } = await buildGateway(stub);
    const create = (payload: Record<string, unknown>, headers = asApp('a')) =>
      fastify.inject({ method: 'POST', url: '/api/v1/a/users', headers, payload: { email: 'max@example.test', ...payload } });

    for (const payload of [{ password: 'anotherlongpassword' }, { emailVerified: true }, { enabled: false }]) {
      const res = await create(payload);
      assert.equal(res.statusCode, 403, res.body);
      assert.equal(res.json().error.code, 'SHARED_IDENTITY');
      assert.match(res.json().error.message, /Leave out .*reset-password/, 'and says what the app does instead');
    }
    assert.equal(stub.users.size, 0, 'nothing was created');

    const made = await create({ firstName: 'Max', emailVerified: false, enabled: true, attributes: { plan: 'pro' } });
    assert.equal(made.statusCode, 201, made.body);
    const user = [...stub.users.values()][0];
    assert.equal(user.emailVerified, false);
    assert.equal(user.enabled, true);
    assert.equal(user.credentials, undefined);
    assert.deepEqual(user.attributes, { app_access_a: ['1'], 'a.plan': ['pro'] });
    const mail = await fastify.inject({ method: 'POST', url: `/api/v1/a/users/${user.id}/reset-password`, headers: asApp('a') });
    assert.equal(mail.statusCode, 200, mail.body);
    await fastify.close();
  });

  it('the platform key creates an account as it likes, and so does an app key with a realm per app', async () => {
    const payload = { email: 'max@example.test', password: 'anotherlongpassword', emailVerified: true };
    for (const [headers, options] of [[asPlatform(), undefined], [asApp('a'), { sharedRealm: undefined }]] as const) {
      const stub = new KeycloakStub();
      const { fastify } = await buildGateway(stub, options);
      const res = await fastify.inject({ method: 'POST', url: '/api/v1/a/users', headers, payload });
      assert.equal(res.statusCode, 201, res.body);
      const user = [...stub.users.values()][0];
      assert.equal(user.emailVerified, true);
      assert.equal(user.credentials?.length, 1);
      await fastify.close();
    }
  });

  it('an app key may not change the address, the verified flag or the enabled flag', async () => {
    const stub = new KeycloakStub();
    const user = seedMember(stub, ['a']);
    const { fastify } = await buildGateway(stub);
    for (const payload of [{ email: 'evil@example.test' }, { emailVerified: false }, { enabled: false }]) {
      const res = await fastify.inject({
        method: 'PATCH',
        url: `/api/v1/a/users/${user.id}`,
        headers: asApp('a'),
        payload,
      });
      assert.equal(res.statusCode, 403, res.body);
      assert.equal(res.json().error.code, 'SHARED_IDENTITY');
    }
    assert.equal(stub.users.get(user.id)!.email, 'max@example.test');
    assert.equal(stub.users.get(user.id)!.enabled, true);

    const names = await fastify.inject({
      method: 'PATCH',
      url: `/api/v1/a/users/${user.id}`,
      headers: asApp('a'),
      payload: { firstName: 'Max', lastName: 'Muster' },
    });
    assert.equal(names.statusCode, 200, names.body);
    await fastify.close();
  });

  it('the platform key may, and an address change is unverified until proven', async () => {
    const stub = new KeycloakStub();
    const user = seedMember(stub, ['a']);
    const { fastify } = await buildGateway(stub);

    const pw = await fastify.inject({
      method: 'PUT',
      url: `/api/v1/a/users/${user.id}/set-password`,
      headers: asPlatform(),
      payload: { password: 'anotherlongpassword' },
    });
    assert.equal(pw.statusCode, 200, pw.body);
    assert.equal(stub.callsTo('PUT', /reset-password$/).length, 1);

    const mail = await fastify.inject({
      method: 'PATCH',
      url: `/api/v1/a/users/${user.id}`,
      headers: asPlatform(),
      payload: { email: 'new@example.test' },
    });
    assert.equal(mail.statusCode, 200, mail.body);
    assert.equal(stub.users.get(user.id)!.email, 'new@example.test');
    assert.equal(stub.users.get(user.id)!.emailVerified, false, 'nobody has proven the new address');
    const verify = stub.callsTo('PUT', /execute-actions-email$/);
    assert.deepEqual(verify.at(-1)?.body, ['VERIFY_EMAIL']);

    const off = await fastify.inject({ method: 'POST', url: `/api/v1/a/users/${user.id}/disable`, headers: asPlatform() });
    assert.equal(off.statusCode, 200, off.body);
    assert.equal(stub.users.get(user.id)!.enabled, false);
    await fastify.close();
  });

  it('DELETE with an app key means leave the app: the account survives', async () => {
    const stub = new KeycloakStub();
    stub.addClient('a-app');
    stub.addClient('b-app');
    const user = seedMember(stub, ['a', 'b'], { 'a.plan': ['pro'], 'b.plan': ['free'] });
    const onlyA = stub.addSession(user.id, ['a-app']);
    const shared = stub.addSession(user.id, ['a-app', 'b-app']);
    const onlyB = stub.addSession(user.id, ['b-app']);
    stub.consents.set(user.id, new Set(['a-app']));
    const { fastify } = await buildGateway(stub);

    const res = await fastify.inject({ method: 'DELETE', url: `/api/v1/a/users/${user.id}`, headers: asApp('a') });
    assert.equal(res.statusCode, 204, res.body);

    const after = stub.users.get(user.id);
    assert.ok(after, 'the identity is not deleted by an app');
    assert.deepEqual(after.attributes, { app_access_b: ['1'], 'b.plan': ['free'] });
    assert.equal(stub.sessions.has(onlyA.id), false, 'a session only this app held is ended');
    assert.equal(stub.sessions.has(shared.id), true, 'a session another app shares survives');
    assert.equal(stub.sessions.has(onlyB.id), true);
    assert.equal(stub.consents.get(user.id)?.has('a-app'), false, 'offline tokens for this app are revoked');
    assert.equal(stub.callsTo('DELETE', /\/users\/[^/]+$/).length, 0, 'no user DELETE reached Keycloak');

    // Gone from the app: the membership fence now refuses it.
    const gone = await fastify.inject({ method: 'GET', url: `/api/v1/a/users/${user.id}`, headers: asApp('a') });
    assert.equal(gone.statusCode, 404);
    await fastify.close();
  });

  it('takes a user id and nothing but a user id', async () => {
    // The router decodes these before a route sees them: an id with a query,
    // a fragment or a longer path behind it.
    for (const suffix of ['%3Fx', '%23x', '%2Fsessions', '%2F..', '%20']) {
      const stub = new KeycloakStub();
      stub.addClient('a-app');
      const user = seedMember(stub, ['a', 'b']);
      const before = JSON.stringify(user);
      const { fastify } = await buildGateway(stub);
      for (const headers of [asApp('a'), asPlatform()]) {
        for (const method of ['GET', 'PATCH', 'DELETE'] as const) {
          const res = await fastify.inject({
            method, url: `/api/v1/a/users/${user.id}${suffix}`, headers,
            ...(method === 'PATCH' ? { payload: { firstName: 'X' } } : {}),
          });
          assert.equal(res.statusCode, 404, `${method} ${suffix}: ${res.body}`);
        }
      }
      assert.equal(JSON.stringify(stub.users.get(user.id)), before);
      assert.deepEqual(stub.calls.filter((c) => c.path.includes('/users/')), [], 'Keycloak was not even asked');
      await fastify.close();
    }
  });

  it('with a realm per app, a user id does not lead out of the app\'s realm', async () => {
    const stub = new KeycloakStub();
    const { fastify } = await buildGateway(stub, { sharedRealm: undefined });
    for (const id of ['..%2F..%2Fb', '%2E%2E', '..%2F..%2Fb%2Fusers%2F11111111-2222-4333-8444-555555555555']) {
      for (const method of ['GET', 'PATCH', 'DELETE'] as const) {
        const res = await fastify.inject({
          method, url: `/api/v1/a/users/${id}`, headers: asApp('a'),
          ...(method === 'PATCH' ? { payload: { enabled: false } } : {}),
        });
        assert.equal(res.statusCode, 404, `${method} ${id}: ${res.body}`);
      }
    }
    assert.deepEqual(stub.calls.filter((c) => c.path.startsWith('/admin/realms/')), []);
    await fastify.close();
  });

  it('the adapter encodes what it puts into a path, so an id stays an id', async () => {
    const stub = new KeycloakStub();
    stub.addClient('a-app');
    const user = seedMember(stub, ['a']);
    const { adapter, fastify } = await buildGateway(stub);
    for (const id of [`${user.id}?x`, `${user.id}#x`, `x/../${user.id}`]) {
      await assert.rejects(adapter.leaveApp('a', id));
      await assert.rejects(adapter.deleteUser('a', id));
      await assert.rejects(adapter.updateUser('a', id, { firstName: 'X' }));
    }
    for (const id of ['', '.', '..']) await assert.rejects(adapter.deleteUser('a', id), { statusCode: 400 });
    await assert.rejects(adapter.removeIdentityProvider('a', `../../users/${user.id}`));
    assert.ok(stub.users.has(user.id));
    await fastify.close();
  });

  it('DELETE with the platform key deletes the identity', async () => {
    const stub = new KeycloakStub();
    const user = seedMember(stub, ['a', 'b']);
    const { fastify } = await buildGateway(stub);
    const res = await fastify.inject({ method: 'DELETE', url: `/api/v1/a/users/${user.id}`, headers: asPlatform() });
    assert.equal(res.statusCode, 204, res.body);
    assert.equal(stub.users.has(user.id), false);
    await fastify.close();
  });

  it('identity providers are realm-wide, so an app key may not write them', async () => {
    const stub = new KeycloakStub();
    const { fastify } = await buildGateway(stub);
    const res = await fastify.inject({
      method: 'POST',
      url: '/api/v1/a/identity-providers',
      headers: asApp('a'),
      payload: { type: 'google', clientId: 'x', clientSecret: 'y' },
    });
    assert.equal(res.statusCode, 403, res.body);
    assert.equal(stub.callsTo('POST', /identity-provider/).length, 0);

    const ok = await fastify.inject({
      method: 'POST',
      url: '/api/v1/a/identity-providers',
      headers: asPlatform(),
      payload: { type: 'google', clientId: 'x', clientSecret: 'y' },
    });
    assert.equal(ok.statusCode, 201, ok.body);
    await fastify.close();
  });
});

describe('a realm per tenant needs none of this', () => {
  it('an app key does everything, and attributes are stored as written', async () => {
    const stub = new KeycloakStub();
    const user = stub.addUser({ username: 'u@example.test', email: 'u@example.test', attributes: { plan: ['pro'] } });
    const { fastify } = await buildGateway(stub, { sharedRealm: undefined });

    const pw = await fastify.inject({
      method: 'PUT',
      url: `/api/v1/a/users/${user.id}/set-password`,
      headers: asApp('a'),
      payload: { password: 'anotherlongpassword' },
    });
    assert.equal(pw.statusCode, 200, pw.body);

    const got = await fastify.inject({ method: 'GET', url: `/api/v1/a/users/${user.id}`, headers: asApp('a') });
    assert.deepEqual(got.json().data.attributes, { plan: 'pro' });

    const patched = await fastify.inject({
      method: 'PATCH',
      url: `/api/v1/a/users/${user.id}`,
      headers: asApp('a'),
      payload: { attributes: { plan: 'team' } },
    });
    assert.equal(patched.statusCode, 200, patched.body);
    assert.deepEqual(stub.users.get(user.id)!.attributes, { plan: ['team'] });

    const del = await fastify.inject({ method: 'DELETE', url: `/api/v1/a/users/${user.id}`, headers: asApp('a') });
    assert.equal(del.statusCode, 204);
    assert.equal(stub.users.has(user.id), false, 'the realm is the app\'s own, so delete deletes');
    await fastify.close();
  });
});
