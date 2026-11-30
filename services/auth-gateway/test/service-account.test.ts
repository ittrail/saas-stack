/**
 * The admin service account carries the `kc-admin-api` scope.
 *
 * Keycloak 26.8.2 refuses every Admin REST API token without that client scope
 * (401, "Admin REST API audience check"). Its upgrade gives the scope to
 * `admin-cli` and `security-admin-console` only; the gateway and the admin
 * portal authenticate as the stack's own service account, so
 * `ensureServiceAccount` has to give it the scope, on every boot, or an
 * upgraded Keycloak takes the whole stack's Keycloak half down.
 *
 *   npm test --workspace=services/auth-gateway
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ADMIN_API_CLIENT_SCOPE, KeycloakAdapter } from '../src/adapters/keycloak/index.js';

interface Call { method: string; path: string }

/** The master realm as `ensureServiceAccount` sees it, recording every call. */
function masterRealm(opts: { scopes: Array<{ id: string; name: string }>; scopePutStatus?: number }) {
  const calls: Call[] = [];
  const errors: unknown[] = [];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = url.pathname;
    calls.push({ method, path });

    if (path === '/realms/master/protocol/openid-connect/token') {
      return json({ access_token: 'bootstrap-token', expires_in: 60 });
    }
    if (method === 'GET' && path === '/admin/realms/master/clients') return json([{ id: 'svc-uuid', clientId: 'svc' }]);
    if (method === 'PUT' && path === '/admin/realms/master/clients/svc-uuid') return new Response(null, { status: 204 });
    if (path === '/admin/realms/master/clients/svc-uuid/service-account-user') return json({ id: 'sa-user' });
    if (path === '/admin/realms/master/roles/admin') return json({ id: 'admin-role', name: 'admin' });
    if (path === '/admin/realms/master/users/sa-user/role-mappings/realm') return new Response(null, { status: 204 });
    if (method === 'GET' && path === '/admin/realms/master/client-scopes') return json(opts.scopes);
    if (method === 'PUT' && path.startsWith('/admin/realms/master/clients/svc-uuid/default-client-scopes/')) {
      return new Response(null, { status: opts.scopePutStatus ?? 204 });
    }
    return json({ error: `unexpected ${method} ${path}` }, 500);
  };

  const logger = {
    debug() {}, info() {}, warn() {},
    error(obj: unknown) { errors.push(obj); },
    child() { return logger; },
  };
  const adapter = new KeycloakAdapter(
    'http://keycloak.test', 'admin', 'bootstrap-pw', logger as never, 'saas-stack', 'SaaS Stack',
    'svc', 'svc-secret', undefined, false,
    { fetch: fetch as typeof globalThis.fetch },
  );
  return { adapter, calls, errors };
}

const scopePuts = (calls: Call[]) =>
  calls.filter((c) => c.method === 'PUT' && c.path.includes('/default-client-scopes/'));

describe('the admin service account', () => {
  it('gets the kc-admin-api scope as a default scope on a Keycloak that has it (26.8.2 and later)', async () => {
    const { adapter, calls, errors } = masterRealm({
      scopes: [
        { id: 'roles-id', name: 'roles' },
        { id: 'kc-admin-api-id', name: ADMIN_API_CLIENT_SCOPE },
      ],
    });
    await adapter.ensureServiceAccount();
    assert.deepEqual(scopePuts(calls).map((c) => c.path), [
      '/admin/realms/master/clients/svc-uuid/default-client-scopes/kc-admin-api-id',
    ]);
    assert.deepEqual(errors, []);
  });

  it('is left alone on a Keycloak without the scope (before 26.8.2)', async () => {
    const { adapter, calls, errors } = masterRealm({ scopes: [{ id: 'roles-id', name: 'roles' }] });
    await adapter.ensureServiceAccount();
    assert.ok(calls.some((c) => c.path === '/admin/realms/master/client-scopes'), 'the scopes were looked up');
    assert.deepEqual(scopePuts(calls), []);
    assert.deepEqual(errors, []);
  });

  it('logs an error, and does not throw, when Keycloak refuses the scope', async () => {
    const { adapter, errors } = masterRealm({
      scopes: [{ id: 'kc-admin-api-id', name: ADMIN_API_CLIENT_SCOPE }],
      scopePutStatus: 403,
    });
    await adapter.ensureServiceAccount();
    assert.equal(errors.length, 1);
    assert.match(JSON.stringify(errors[0]), /403/);
  });
});
