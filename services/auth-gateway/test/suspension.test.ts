/**
 * Suspending a user: the Keycloak half (docs/operations.md).
 *
 * The incident that asked for it: phishing operators who signed up through
 * Google. Deleting them handed them a fresh identity at their next click on
 * "Sign in with Google"; a bare `enabled: false` left every session, consent
 * and offline token they held alive and recorded nothing. Pinned here, over
 * the in-memory Keycloak:
 *
 *   1. A suspension disables FIRST, records who, when and why on the account,
 *      then ends every session and revokes every consent and offline token.
 *   2. A repeat is the retry: idempotent, it keeps when and by whom.
 *   3. The operators cannot be suspended — a super-admin, the bootstrap
 *      account, the actor's own account — and nothing changes when refused.
 *   4. A step after the disable that fails is a warning; the disable stands.
 *   5. Unsuspend enables and removes the record, and nothing else.
 *   6. While suspended, no bare enable brings the account back.
 *   7. An app's view never shows or reaches the record.
 *
 *   npm test --workspace=services/auth-gateway
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import { registerErrorHandler } from '../src/http/error-handler.js';
import { internalRoutes } from '../src/routes/internal.js';
import { KeycloakStub, type StubUser } from './keycloak-stub.js';
import { adapterFor, asApp, asPlatform, buildGateway, silentLogger } from './harness.js';

const PLATFORM = { authorization: 'Bearer platform' };
const OPERATOR = 'ops@example.test';
const BOOTSTRAP = 'bootstrap@example.test';

async function gateway(stub: KeycloakStub) {
  const adapter = adapterFor(stub, 'saas-stack');
  const fastify = Fastify({ logger: false });
  registerErrorHandler(fastify, silentLogger);
  await fastify.register(
    internalRoutes({
      authProvider: adapter,
      platformAdminKey: 'platform',
      sharedRealmName: 'saas-stack',
      protectedEmails: [BOOTSTRAP.toUpperCase()],
      logger: silentLogger,
    }),
  );
  await fastify.ready();
  return fastify;
}

/** An MCP client that signs in by its metadata document: the id in the consent's path is a URL. */
const DOCUMENT_CLIENT = 'https://chatgpt.com/oauth/client.json';

/** A phisher: in two apps, signed in, with an MCP client's offline token and a consent. */
function seedAbuser(stub: KeycloakStub): StubUser {
  stub.addClient('example-app');
  stub.addClient('other-app');
  stub.addClient('mcp-dcr-client');
  const user = stub.addUser({
    username: 'phish@example.test',
    email: 'phish@example.test',
    emailVerified: true,
    attributes: { app_access_example: ['1'], app_access_other: ['1'], 'example.plan': ['free'] },
  });
  stub.addSession(user.id, ['example-app']);
  stub.addSession(user.id, ['other-app', 'example-app']);
  stub.consents.set(user.id, new Set(['example-app', 'mcp-dcr-client', DOCUMENT_CLIENT]));
  return user;
}

function suspend(fastify: Awaited<ReturnType<typeof gateway>>, userId: string, payload: unknown) {
  return fastify.inject({ method: 'POST', url: `/internal/users/${userId}/suspend`, headers: PLATFORM, payload: payload as object });
}

describe('POST /internal/users/:id/suspend', () => {
  it('disables first, records who, when and why, ends every session and revokes every consent and offline token', async () => {
    const stub = new KeycloakStub();
    const user = seedAbuser(stub);
    const fastify = await gateway(stub);

    const res = await suspend(fastify, user.id, { actor: OPERATOR, reason: 'Phishing page on example' });
    assert.equal(res.statusCode, 200, res.body);
    const data = res.json().data;

    const stored = stub.users.get(user.id)!;
    assert.equal(stored.enabled, false, 'the account is disabled');
    assert.deepEqual(stored.attributes?.suspended_by, [OPERATOR]);
    assert.deepEqual(stored.attributes?.suspension_reason, ['Phishing page on example']);
    assert.ok(!Number.isNaN(Date.parse(stored.attributes?.suspended_at?.[0] ?? '')), 'suspended_at is a timestamp');
    assert.deepEqual(stored.attributes?.app_access_example, ['1'], 'memberships stay: the apps still have to be told');
    assert.deepEqual(stored.attributes?.['example.plan'], ['free'], 'an app\'s own data is not touched');

    assert.equal([...stub.sessions.values()].filter((s) => s.userId === user.id).length, 0, 'no session survives');
    assert.equal(stub.consents.get(user.id)?.size, 0, 'no consent or offline token survives');

    // The ORDER: nothing may sign in between the logout and the disable.
    const put = stub.calls.findIndex((c) => c.method === 'PUT' && c.path.endsWith(`/users/${user.id}`));
    const logout = stub.calls.findIndex((c) => c.method === 'POST' && c.path.endsWith(`/users/${user.id}/logout`));
    assert.ok(put !== -1 && logout !== -1 && put < logout, 'the disable is written before the logout');

    assert.equal(data.enabled, false);
    assert.equal(data.email, 'phish@example.test');
    assert.deepEqual(data.apps, ['example', 'other'], 'the apps to tell, from the membership markers');
    assert.equal(data.sessionsEnded, 2);
    assert.deepEqual([...data.consentsRevoked].sort(), ['example-app', DOCUMENT_CLIENT, 'mcp-dcr-client']);
    assert.deepEqual(data.warnings, []);
    assert.deepEqual(data.suspension, {
      at: stored.attributes?.suspended_at?.[0],
      by: OPERATOR,
      reason: 'Phishing page on example',
    });
    await fastify.close();
  });

  it('is idempotent: a repeat keeps when and by whom, keeps the reason unless a new one is given, and ends sessions again', async () => {
    const stub = new KeycloakStub();
    const user = seedAbuser(stub);
    const fastify = await gateway(stub);

    const first = (await suspend(fastify, user.id, { actor: OPERATOR, reason: 'first reason' })).json().data;
    stub.addSession(user.id, ['example-app']);

    const again = await suspend(fastify, user.id, { actor: 'second@example.test' });
    assert.equal(again.statusCode, 200, again.body);
    assert.deepEqual(again.json().data.suspension, first.suspension, 'nothing about the record changed');
    assert.equal([...stub.sessions.values()].filter((s) => s.userId === user.id).length, 0, 'the retry ends sessions again');

    const reworded = await suspend(fastify, user.id, { actor: 'second@example.test', reason: 'better reason' });
    assert.deepEqual(reworded.json().data.suspension, { ...first.suspension, reason: 'better reason' });
    await fastify.close();
  });

  it('stores no reason attribute when none was given, and cleans control characters out of one that was', async () => {
    const stub = new KeycloakStub();
    const quiet = seedAbuser(stub);
    const loud = stub.addUser({ username: 'loud@example.test', email: 'loud@example.test' });
    const fastify = await gateway(stub);

    assert.equal((await suspend(fastify, quiet.id, { actor: OPERATOR })).statusCode, 200);
    assert.equal(stub.users.get(quiet.id)?.attributes?.suspension_reason, undefined);

    const res = await suspend(fastify, loud.id, { actor: OPERATOR, reason: '  line one\r\nline two\u0000 ' });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(stub.users.get(loud.id)?.attributes?.suspension_reason, ['line one  line two']);
    await fastify.close();
  });

  it('refuses the operators themselves, and changes nothing when it does', async () => {
    const stub = new KeycloakStub();
    const admin = stub.addUser({ username: 'admin@example.test', email: 'admin@example.test' });
    stub.realmRoles.set(admin.id, ['default-roles-saas-stack', 'super-admin']);
    const bootstrap = stub.addUser({ username: BOOTSTRAP, email: BOOTSTRAP });
    const self = stub.addUser({ username: OPERATOR, email: OPERATOR });
    const fastify = await gateway(stub);

    const cases: Array<[StubUser, string]> = [
      [admin, 'PROTECTED_ACCOUNT'],
      [bootstrap, 'PROTECTED_ACCOUNT'],
      [self, 'SELF_SUSPENSION'],
    ];
    for (const [target, code] of cases) {
      const res = await suspend(fastify, target.id, { actor: OPERATOR.toUpperCase(), reason: 'no' });
      assert.equal(res.statusCode, 403, `${target.email}: ${res.body}`);
      assert.equal(res.json().error.code, code, target.email);
      assert.equal(stub.users.get(target.id)?.enabled, true, `${target.email} is still enabled`);
    }
    assert.equal(stub.callsTo('PUT', /\/users\//).length, 0, 'no account was written');
    assert.equal(stub.callsTo('POST', /\/logout$/).length, 0, 'no session was ended');
    await fastify.close();
  });

  it('reports a logout or a revocation that fails, and the disable stands', async () => {
    const stub = new KeycloakStub();
    const user = seedAbuser(stub);
    stub.failWhen.push({ method: 'POST', path: /\/logout$/, status: 500 });
    stub.failWhen.push({ method: 'DELETE', path: /\/consents\/mcp-dcr-client$/, status: 500 });
    const fastify = await gateway(stub);

    const res = await suspend(fastify, user.id, { actor: OPERATOR, reason: 'phishing' });
    assert.equal(res.statusCode, 200, res.body);
    const data = res.json().data;
    assert.equal(stub.users.get(user.id)?.enabled, false, 'the account is disabled regardless');
    assert.equal(data.warnings.length, 2, JSON.stringify(data.warnings));
    assert.match(data.warnings.join(' '), /sessions/);
    assert.match(data.warnings.join(' '), /mcp-dcr-client/);
    assert.deepEqual(data.consentsRevoked, ['example-app', DOCUMENT_CLIENT], 'the other clients were still revoked');
    await fastify.close();
  });

  it('fails without touching anything when the disable itself fails', async () => {
    const stub = new KeycloakStub();
    const user = seedAbuser(stub);
    stub.failWhen.push({ method: 'PUT', path: /\/users\/[^/]+$/, status: 500 });
    const fastify = await gateway(stub);

    const res = await suspend(fastify, user.id, { actor: OPERATOR });
    assert.equal(res.statusCode, 502, res.body);
    assert.equal(stub.callsTo('POST', /\/logout$/).length, 0, 'nothing ran after the failed disable');
    await fastify.close();
  });

  it('validates the body: who is acting is required, the reason is bounded, nothing else is accepted', async () => {
    const stub = new KeycloakStub();
    const user = seedAbuser(stub);
    const fastify = await gateway(stub);
    for (const payload of [{}, { actor: '  ' }, { actor: OPERATOR, reason: 'x'.repeat(501) }, { actor: OPERATOR, until: 'tomorrow' }]) {
      const res = await suspend(fastify, user.id, payload);
      assert.equal(res.statusCode, 400, JSON.stringify(payload));
    }
    const unknown = await suspend(fastify, '00000000-0000-4000-8000-999999999999', { actor: OPERATOR });
    assert.equal(unknown.statusCode, 404);
    assert.equal(stub.users.get(user.id)?.enabled, true);
    await fastify.close();
  });

  it('is behind the platform key', async () => {
    const stub = new KeycloakStub();
    const user = seedAbuser(stub);
    const fastify = await gateway(stub);
    const res = await fastify.inject({
      method: 'POST',
      url: `/internal/users/${user.id}/suspend`,
      headers: { authorization: 'Bearer app:example' },
      payload: { actor: OPERATOR },
    });
    assert.equal(res.statusCode, 403);
    assert.equal(stub.users.get(user.id)?.enabled, true);
    await fastify.close();
  });
});

describe('POST /internal/users/:id/unsuspend', () => {
  it('enables the account and removes the record, and nothing else', async () => {
    const stub = new KeycloakStub();
    const user = seedAbuser(stub);
    const fastify = await gateway(stub);
    await suspend(fastify, user.id, { actor: OPERATOR, reason: 'mistake' });

    const res = await fastify.inject({
      method: 'POST',
      url: `/internal/users/${user.id}/unsuspend`,
      headers: PLATFORM,
      payload: { actor: OPERATOR },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json().data, {
      userId: user.id,
      email: 'phish@example.test',
      enabled: true,
      suspension: null,
      apps: ['example', 'other'],
    });
    const stored = stub.users.get(user.id)!;
    assert.equal(stored.enabled, true);
    assert.deepEqual(stored.attributes, {
      app_access_example: ['1'],
      app_access_other: ['1'],
      'example.plan': ['free'],
    });
    await fastify.close();
  });
});

describe('the directory shows a suspension apart from a plain disable', () => {
  it('carries suspension on the listing and the detail, and null where there is none', async () => {
    const stub = new KeycloakStub();
    const user = seedAbuser(stub);
    const plain = stub.addUser({ username: 'off@example.test', email: 'off@example.test', enabled: false });
    const fastify = await gateway(stub);
    await suspend(fastify, user.id, { actor: OPERATOR, reason: 'phishing' });

    const list = await fastify.inject({ method: 'GET', url: `/internal/users?ids=${user.id},${plain.id}`, headers: PLATFORM });
    const rows = list.json().data as Array<{ userId: string; enabled: boolean; suspension: unknown }>;
    const row = rows.find((r) => r.userId === user.id)!;
    assert.equal(row.enabled, false);
    assert.equal((row.suspension as { reason: string }).reason, 'phishing');
    assert.equal(rows.find((r) => r.userId === plain.id)!.suspension, null, 'disabled is not suspended');

    const detail = await fastify.inject({ method: 'GET', url: `/internal/users/${user.id}`, headers: PLATFORM });
    assert.equal(detail.json().data.suspension.by, OPERATOR);
    await fastify.close();
  });
});

describe('no bare enable brings a suspended account back', () => {
  it('refuses the directory enable with 409 USER_SUSPENDED, and still enables a merely disabled one', async () => {
    const stub = new KeycloakStub();
    const user = seedAbuser(stub);
    const plain = stub.addUser({ username: 'off@example.test', email: 'off@example.test', enabled: false });
    const fastify = await gateway(stub);
    await suspend(fastify, user.id, { actor: OPERATOR });

    const refused = await fastify.inject({ method: 'POST', url: `/internal/users/${user.id}/enable`, headers: PLATFORM, payload: {} });
    assert.equal(refused.statusCode, 409, refused.body);
    assert.equal(refused.json().error.code, 'USER_SUSPENDED');
    assert.equal(stub.users.get(user.id)?.enabled, false);

    const ok = await fastify.inject({ method: 'POST', url: `/internal/users/${plain.id}/enable`, headers: PLATFORM, payload: {} });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(stub.users.get(plain.id)?.enabled, true);
    await fastify.close();
  });

  it('refuses the app-scoped enable and a PATCH to enabled, even with the platform key', async () => {
    const stub = new KeycloakStub();
    const user = seedAbuser(stub);
    const internal = await gateway(stub);
    await suspend(internal, user.id, { actor: OPERATOR });
    await internal.close();

    const { fastify } = await buildGateway(stub);
    const enable = await fastify.inject({ method: 'POST', url: `/api/v1/example/users/${user.id}/enable`, headers: asPlatform() });
    assert.equal(enable.statusCode, 409, enable.body);
    const patch = await fastify.inject({
      method: 'PATCH',
      url: `/api/v1/example/users/${user.id}`,
      headers: asPlatform(),
      payload: { enabled: true },
    });
    assert.equal(patch.statusCode, 409, patch.body);
    assert.equal(stub.users.get(user.id)?.enabled, false);

    // A PATCH that does not touch `enabled` still works on a suspended account.
    const rename = await fastify.inject({
      method: 'PATCH',
      url: `/api/v1/example/users/${user.id}`,
      headers: asPlatform(),
      payload: { firstName: 'Still' },
    });
    assert.equal(rename.statusCode, 200, rename.body);
    await fastify.close();
  });
});

describe('an app never sees or reaches the record', () => {
  it('hides the attributes from an app\'s view and keeps them through the app\'s own writes', async () => {
    const stub = new KeycloakStub();
    const user = seedAbuser(stub);
    const internal = await gateway(stub);
    await suspend(internal, user.id, { actor: OPERATOR, reason: 'phishing' });
    await internal.close();

    const { fastify } = await buildGateway(stub);
    const read = await fastify.inject({ method: 'GET', url: `/api/v1/example/users/${user.id}`, headers: asApp('example') });
    assert.equal(read.statusCode, 200, read.body);
    const attrs = read.json().data.attributes as Record<string, string>;
    assert.equal(attrs.suspended_at, undefined);
    assert.equal(attrs.suspended_by, undefined);

    // An app replacing its own map, and writing a key of the same name, lands
    // in its own namespace and leaves the record alone.
    const write = await fastify.inject({
      method: 'PATCH',
      url: `/api/v1/example/users/${user.id}`,
      headers: asApp('example'),
      payload: { attributes: { suspended_at: '' } },
    });
    assert.equal(write.statusCode, 200, write.body);
    const stored = stub.users.get(user.id)!.attributes!;
    assert.equal(stored.suspended_by?.[0], OPERATOR);
    assert.deepEqual(stored['example.suspended_at'], ['']);
    await fastify.close();
  });
});

describe('a suspension and another write to the same account', () => {
  const RECORD = { at: '2026-09-28T10:00:00.000Z', by: OPERATOR, reason: 'Phishing page' };
  type Adapter = ReturnType<typeof adapterFor>;
  const writes: Array<[string, (adapter: Adapter, userId: string) => Promise<unknown>]> = [
    ['a new name', (adapter, id) => adapter.updateUser('saas-stack', id, { firstName: 'Max' })],
    ["an app's attribute", (adapter, id) => adapter.setUserAttributes('example', id, { plan: 'pro' })],
    ["an app's attributes, replaced", (adapter, id) => adapter.updateUser('example', id, { attributes: { plan: 'pro' } })],
    ['leaving an app', (adapter, id) => adapter.leaveApp('example', id)],
  ];

  for (const [what, write] of writes) {
    it(`${what} at the same moment leaves the suspension in place`, async () => {
      const stub = new KeycloakStub();
      const user = seedAbuser(stub);
      // The first write to the account is slow: it has read the account and
      // not written it back yet when the suspension starts.
      const direct = stub.fetch;
      let slowed = false;
      const slow: typeof direct = async (input, init) => {
        if (init?.method === 'PUT' && String(input).endsWith(`/users/${user.id}`) && !slowed) {
          slowed = true;
          await new Promise((resolve) => setTimeout(resolve, 60));
        }
        return direct(input, init);
      };
      const adapter = adapterFor(Object.assign(Object.create(stub) as KeycloakStub, { fetch: slow }), 'saas-stack');

      const written = write(adapter, user.id);
      await new Promise((resolve) => setTimeout(resolve, 20));
      await Promise.all([written, adapter.suspendUser('saas-stack', user.id, RECORD)]);

      const stored = stub.users.get(user.id)!;
      assert.equal(stored.enabled, false);
      assert.deepEqual(stored.attributes?.suspended_at, [RECORD.at]);
      assert.deepEqual(stored.attributes?.suspended_by, [RECORD.by]);
      assert.equal(stored.email, 'phish@example.test');
      assert.equal(stored.username, 'phish@example.test');
    });
  }

  it('an enable, or a deletion that does not name the suspension, is refused when the suspension comes first', async () => {
    for (const write of [
      (adapter: Adapter, id: string) => adapter.updateUser('saas-stack', id, { enabled: true }),
      (adapter: Adapter, id: string) => adapter.deleteUser('saas-stack', id),
    ]) {
      const stub = new KeycloakStub();
      const user = seedAbuser(stub);
      const adapter = adapterFor(stub, 'saas-stack');
      const suspended = adapter.suspendUser('saas-stack', user.id, RECORD);
      await assert.rejects(write(adapter, user.id), { statusCode: 409, code: 'USER_SUSPENDED' });
      await suspended;
      assert.equal(stub.users.get(user.id)!.enabled, false);
    }
  });

  it('are refused with 503 while too many wait for one account, and go on once Keycloak answers', async () => {
    const stub = new KeycloakStub();
    const user = seedAbuser(stub);
    const other = stub.addUser({ username: 'other@example.test', email: 'other@example.test' });
    const direct = stub.fetch;
    let answer = (): void => {};
    const hangs = new Promise<void>((resolve) => { answer = resolve; });
    const slow: typeof direct = async (input, init) => {
      if (String(input).endsWith(`/users/${user.id}`)) await hangs;
      return direct(input, init);
    };
    const adapter = adapterFor(Object.assign(Object.create(stub) as KeycloakStub, { fetch: slow }), 'saas-stack');

    const waiting = Array.from({ length: 10 }, (_, i) => adapter.updateUser('saas-stack', user.id, { firstName: `Max ${i}` }));
    await assert.rejects(adapter.updateUser('saas-stack', user.id, { firstName: 'Late' }), { statusCode: 503 });
    await adapter.updateUser('saas-stack', other.id, { firstName: 'Eva' });
    answer();
    await Promise.all(waiting);
    await adapter.updateUser('saas-stack', user.id, { firstName: 'Again' });
    assert.equal(stub.users.get(user.id)!.firstName, 'Again');
  });

  it('a write says only what it changes, so nothing else can go back to what it was', async () => {
    const stub = new KeycloakStub();
    const user = seedAbuser(stub);
    const adapter = adapterFor(stub, 'saas-stack');
    for (const [, write] of writes) await write(adapter, user.id);
    await adapter.updateUser('saas-stack', user.id, {});
    const bodies = stub.callsTo('PUT', new RegExp(`/users/${user.id}$`)).map((c) => c.body as Record<string, unknown>);
    assert.equal(bodies.length, writes.length, 'a write that changes nothing is none');
    assert.deepEqual(bodies[0], { firstName: 'Max' });
    for (const body of bodies) {
      assert.equal('enabled' in body, false);
      assert.equal('emailVerified' in body, false);
    }
    const stored = stub.users.get(user.id)!;
    assert.deepEqual([stored.firstName, stored.email, stored.enabled], ['Max', 'phish@example.test', true]);
  });
});

describe('deleting a suspended account', () => {
  it('takes an order that says so: without the account the person could sign up again at once', async () => {
    const stub = new KeycloakStub();
    const user = seedAbuser(stub);
    const internal = await gateway(stub);
    assert.equal((await suspend(internal, user.id, { actor: OPERATOR })).statusCode, 200);
    const { fastify } = await buildGateway(stub);
    const doors = [
      (query: string) => internal.inject({ method: 'DELETE', url: `/internal/users/${user.id}${query}`, headers: PLATFORM }),
      (query: string) => fastify.inject({ method: 'DELETE', url: `/api/v1/example/users/${user.id}${query}`, headers: asPlatform() }),
    ];
    for (const door of doors) {
      const refused = await door('');
      assert.equal(refused.statusCode, 409, refused.body);
      assert.equal(refused.json().error.code, 'USER_SUSPENDED');
      assert.ok(stub.users.has(user.id));
    }
    for (const door of doors) {
      const account = structuredClone(stub.users.get(user.id)!);
      assert.equal((await door('?evenIfSuspended=true')).statusCode, 204);
      assert.equal(stub.users.has(user.id), false);
      stub.users.set(user.id, account);
    }
    await internal.close();
    await fastify.close();
  });
});
