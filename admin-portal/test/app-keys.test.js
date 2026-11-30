// Adding an app and managing its keys from the portal
// (docs/onboarding.md). No stack: the routes
// are handed a fake platform API and a fake Express app.
//
//   node --test admin-portal/test/*.test.js   (part of `npm run test:unit`)

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const {
  statusBadge,
  parseNewAppForm,
  parseNewKeyForm,
  addAppCard,
  setupBlock,
  keyCreatedPage,
  apiKeysCard,
  pendingAppPage,
  revokeConfirmPage,
  registerAppKeyRoutes,
} = require('../app-keys');

const URLS = {
  platform: 'https://platform.saas-stack.example.test',
  paygate: 'https://paygate.saas-stack.example.test',
  gateway: 'https://auth-gw.saas-stack.example.test',
  issuer: 'https://auth.example.test/realms/saas-stack',
};
const KEY_ID = '0b9c4b1e-6a51-4d1c-9a1f-2f4f7f1f0a11';
const RAW_KEY = 'ssk_live_' + 'k'.repeat(43);
const FUTURE = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);

function key(extra = {}) {
  return {
    keyId: KEY_ID,
    prefix: 'ssk_live_abc',
    name: 'Default API Key',
    scopes: ['auth', 'billing', 'credits', 'register'],
    createdAt: '2026-10-25T08:00:00.000Z',
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
    ...extra,
  };
}

describe('the Add app form', () => {
  it('needs a name and nothing else', () => {
    assert.deepEqual(parseNewAppForm({ display_name: '  Demoapp Print ' }), { payload: { display_name: 'Demoapp Print' }, errors: [] });
    assert.match(parseNewAppForm({}).errors.join(), /name/);
  });

  it('takes an id, user management and an expiry under Advanced', () => {
    const { payload, errors } = parseNewAppForm({ display_name: 'X', app_id: 'my-x', app_admin: '1', expires_at: FUTURE });
    assert.deepEqual(errors, []);
    assert.deepEqual(payload, {
      display_name: 'X',
      app_id: 'my-x',
      scopes: ['auth', 'billing', 'credits', 'register', 'app_admin'],
      expires_at: `${FUTURE}T23:59:59.000Z`,
    });
  });

  it('refuses a bad id and a past expiry before asking the stack', () => {
    assert.match(parseNewAppForm({ display_name: 'X', app_id: 'My App' }).errors.join(), /lowercase/);
    assert.match(parseNewAppForm({ display_name: 'X', expires_at: '2020-01-01' }).errors.join(), /past/);
    assert.match(parseNewAppForm({ display_name: 'X', expires_at: 'soon' }).errors.join(), /not a date/);
  });

  it('is a plain form posting to /apps, no script', () => {
    const html = addAppCard();
    assert.match(html, /<form method="POST" action="\/apps">/);
    assert.match(html, /name="display_name" required/);
    assert.doesNotMatch(html, /<script|onsubmit/);
  });
});

describe('the New key form', () => {
  it('keeps the scopes in the canonical order and refuses unknown ones', () => {
    assert.deepEqual(parseNewKeyForm({ name: 'ci', scopes: ['register', 'billing'] }).payload, { name: 'ci', scopes: ['billing', 'register'] });
    assert.deepEqual(parseNewKeyForm({ name: 'ci', scopes: 'credits' }).payload.scopes, ['credits'], 'one checkbox arrives as a string');
    assert.match(parseNewKeyForm({ name: 'ci', scopes: ['*'] }).errors.join(), /Unknown scope/);
    assert.match(parseNewKeyForm({ name: 'ci' }).errors.join(), /at least one scope/);
    assert.match(parseNewKeyForm({ scopes: ['auth'] }).errors.join(), /name/);
  });
});

describe('the pages', () => {
  it('badges a pending app amber and an active one green', () => {
    assert.match(statusBadge('pending'), /badge-pending[^>]*>pending</);
    assert.match(statusBadge(undefined), /badge-active[^>]*>active</);
  });

  it('shows a new key once, with the setup an app needs, all of it escaped', () => {
    const html = keyCreatedPage({
      app: { appId: 'demoapp-print', displayName: 'Demo App <b>Print</b>', status: 'pending' },
      key: { apiKey: RAW_KEY, scopes: ['auth', 'register'], name: 'Default API Key' },
      urls: URLS,
      created: true,
    });
    assert.match(html, /data-testid="key-once"/);
    assert.match(html, new RegExp(`data-testid="raw-key">${RAW_KEY}<`));
    assert.match(html, /SAAS_STACK_API_KEY=ssk_live_k+/);
    assert.match(html, /SAAS_STACK_PLATFORM_URL=https:\/\/platform\.saas-stack\.example\.test/);
    assert.match(html, /SAAS_STACK_PAYGATE_URL=https:\/\/paygate\.saas-stack\.example\.test\/api\/v1\/demoapp-print/);
    assert.match(html, /OIDC_DISCOVERY_URL=https:\/\/auth-gw\.saas-stack\.example\.test\/api\/v1\/demoapp-print\/\.well-known\/openid-configuration/);
    assert.match(html, /OIDC_CLIENT_ID=demoapp-print-app/);
    assert.match(html, /curl -X POST https:\/\/platform\.saas-stack\.example\.test\/api\/v1\/apps/);
    assert.match(html, /&quot;app_id&quot;: &quot;demoapp-print&quot;/);
    assert.match(html, /Demo App &lt;b&gt;Print&lt;\/b&gt;/);
    assert.doesNotMatch(html, /<b>Print/);
  });

  it('does not print the setup block for a key of an active app', () => {
    const html = keyCreatedPage({ app: { appId: 'example', status: 'active' }, key: { apiKey: RAW_KEY, scopes: ['billing'] }, urls: URLS });
    assert.match(html, /Key created/);
    assert.doesNotMatch(html, /data-testid="setup-block"/);
  });

  it('quotes a name with an apostrophe so the curl line still runs', () => {
    const html = setupBlock({ appId: 'bobs-app', displayName: "Bob's App", urls: URLS });
    assert.ok(html.includes("&quot;display_name&quot;: &quot;Bob'\\''s App&quot;"), 'the quote closes, escapes and reopens');
  });

  it('never puts a real key into the setup block of the app page', () => {
    const html = setupBlock({ appId: 'x-y', urls: {} });
    assert.match(html, /SAAS_STACK_API_KEY=&lt;the key shown when it was created&gt;/);
    assert.match(html, /SAAS_STACK_PLATFORM_URL=&lt;platform-api URL&gt;/, 'an unset public URL is a placeholder, not an in-cluster address');
  });

  it('lists the keys, live first, with Revoke on live ones only', () => {
    const html = apiKeysCard({
      appId: 'example',
      keys: [
        key({ keyId: '11111111-1111-4111-8111-111111111111', name: 'old', revokedAt: '2026-10-01T00:00:00.000Z' }),
        key({ name: 'expired', keyId: '22222222-2222-4222-8222-222222222222', expiresAt: '2026-01-01T00:00:00.000Z' }),
        key(),
      ],
    });
    const rows = html.match(/data-testid="api-key-row"/g) || [];
    assert.equal(rows.length, 3);
    assert.ok(html.indexOf('Default API Key') < html.indexOf('>old<'), 'the live key comes first');
    assert.equal((html.match(/>Revoke</g) || []).length, 1);
    assert.match(html, new RegExp(`href="/apps/example/api-keys/${KEY_ID}/revoke"`));
    assert.match(html, /revoked 2026-10-01/);
    assert.match(html, />expired</);
    assert.match(html, /action="\/apps\/example\/api-keys"/);
    assert.match(html, /value="register" checked/);
    assert.doesNotMatch(html, /value="app_admin" checked/);
  });

  it('gives a pending app its banner, its setup, its keys and Delete', () => {
    const html = pendingAppPage({ app: { appId: 'demo', displayName: 'Demo', status: 'pending', createdAt: '2026-10-25T08:00:00.000Z' }, keys: [key()], urls: URLS });
    for (const id of ['pending-banner', 'setup-block', 'api-keys', 'delete-pending']) assert.match(html, new RegExp(`data-testid="${id}"`));
    assert.match(html, /href="\/apps\/demo\/delete"/);
  });

  it('warns when the key to revoke is an active app\'s last working one', () => {
    const app = { appId: 'example', status: 'active' };
    assert.match(revokeConfirmPage({ app, key: key(), liveKeys: 1 }), /data-testid="last-key"/);
    assert.doesNotMatch(revokeConfirmPage({ app, key: key(), liveKeys: 2 }), /data-testid="last-key"/);
    assert.doesNotMatch(revokeConfirmPage({ app: { ...app, status: 'pending' }, key: key(), liveKeys: 1 }), /data-testid="last-key"/);
  });
});

describe('the routes', () => {
  function harness(answers = {}) {
    const routes = new Map();
    const calls = [];
    const app = {
      get: (path, _guard, handler) => routes.set(`GET ${path}`, handler),
      post: (path, _guard, handler) => routes.set(`POST ${path}`, handler),
    };
    const platformApi = async (method, path, body) => {
      calls.push({ method, path, body });
      const answer = answers[`${method} ${path}`];
      if (typeof answer === 'function') return answer(body);
      return answer || { ok: false, status: 404, data: { error: 'NOT_FOUND', message: 'no such thing' } };
    };
    registerAppKeyRoutes(app, { platformApi, requireSuperAdmin: () => {}, layout: (title, content) => `<title>${title}</title>${content}`, urls: URLS });
    async function call(route, params = {}, body = {}) {
      const req = { params, body, session: { user: { email: 'ops@example.test' } } };
      const out = { headers: {} };
      const res = {
        redirect: (to) => (out.redirected = to),
        send: (html) => (out.html = html),
        set: (k, v) => (out.headers[k] = v),
      };
      await routes.get(route)(req, res);
      return { ...out, flash: req.session.flash };
    }
    return { routes, calls, call };
  }

  const PENDING = { ok: true, status: 200, data: { appId: 'demo', displayName: 'Demo', status: 'pending', createdAt: '2026-10-25T08:00:00.000Z' } };
  const ACTIVE = { ok: true, status: 200, data: { appId: 'demo', displayName: 'Demo', status: 'active' } };
  const KEYS = { ok: true, status: 200, data: { apiKeys: [key()] } };

  it('registers add, create key, revoke and delete, each confirmation as GET and POST', () => {
    const { routes } = harness();
    assert.deepEqual([...routes.keys()].sort(), [
      'GET /apps/:appId/api-keys/:keyId/revoke',
      'GET /apps/:appId/delete',
      'POST /apps',
      'POST /apps/:appId/api-keys',
      'POST /apps/:appId/api-keys/:keyId/revoke',
      'POST /apps/:appId/delete',
    ]);
  });

  it('adds an app from its name and shows the key in the response itself, never cached', async () => {
    const { calls, call } = harness({
      'POST /api/v1/pending-apps': (body) => ({ ok: true, status: 201, data: { appId: 'demoapp-print', displayName: body.display_name, status: 'pending', apiKey: RAW_KEY, scopes: ['auth', 'billing', 'credits', 'register'] } }),
    });
    const out = await call('POST /apps', {}, { display_name: 'Demoapp Print' });
    assert.deepEqual(calls, [{ method: 'POST', path: '/api/v1/pending-apps', body: { display_name: 'Demoapp Print' } }]);
    assert.equal(out.headers['Cache-Control'], 'no-store');
    assert.match(out.html, new RegExp(RAW_KEY));
    assert.equal(out.flash, undefined, 'the key never passes through the session');
  });

  it('says why an app was not added, and points at Advanced for a taken id', async () => {
    const { call } = harness({ 'POST /api/v1/pending-apps': { ok: false, status: 409, data: { error: 'APP_ID_TAKEN', message: "The app id 'demo' is taken. Choose another one." } } });
    const out = await call('POST /apps', {}, { display_name: 'Demo' });
    assert.equal(out.redirected, '/apps');
    assert.match(out.flash.message, /is taken.*Advanced/);
    const local = await harness().call('POST /apps', {}, {});
    assert.match(local.flash.message, /Give the app a name/);
  });

  it('creates another key for an existing app', async () => {
    const { calls, call } = harness({
      'GET /api/v1/apps/demo': ACTIVE,
      'POST /api/v1/apps/demo/api-keys': { ok: true, status: 201, data: { apiKey: RAW_KEY, name: 'ci', scopes: ['billing'] } },
    });
    const out = await call('POST /apps/:appId/api-keys', { appId: 'demo' }, { name: 'ci', scopes: 'billing' });
    assert.deepEqual(calls[1], { method: 'POST', path: '/api/v1/apps/demo/api-keys', body: { name: 'ci', scopes: ['billing'] } });
    assert.equal(out.headers['Cache-Control'], 'no-store');
    assert.match(out.html, new RegExp(RAW_KEY));
  });

  it('revokes a live key behind a confirmation page', async () => {
    const { calls, call } = harness({
      'GET /api/v1/apps/demo': ACTIVE,
      'GET /api/v1/apps/demo/api-keys': KEYS,
      [`DELETE /api/v1/apps/demo/api-keys/${KEY_ID}`]: { ok: true, status: 204, data: null },
    });
    const page = await call('GET /apps/:appId/api-keys/:keyId/revoke', { appId: 'demo', keyId: KEY_ID });
    assert.match(page.html, new RegExp(`action="/apps/demo/api-keys/${KEY_ID}/revoke"`));
    assert.ok(!calls.some((c) => c.method === 'DELETE'), 'the GET revokes nothing');

    const done = await call('POST /apps/:appId/api-keys/:keyId/revoke', { appId: 'demo', keyId: KEY_ID });
    assert.ok(calls.some((c) => c.method === 'DELETE' && c.path === `/api/v1/apps/demo/api-keys/${KEY_ID}`));
    assert.equal(done.redirected, '/apps/demo');
    assert.equal(done.flash.type, 'success');
  });

  it('refuses a key id that is not one, or a key that is already revoked, without calling DELETE', async () => {
    const { calls, call } = harness({
      'GET /api/v1/apps/demo': ACTIVE,
      'GET /api/v1/apps/demo/api-keys': { ok: true, status: 200, data: { apiKeys: [key({ revokedAt: '2026-10-01T00:00:00.000Z' })] } },
    });
    const bogus = await call('POST /apps/:appId/api-keys/:keyId/revoke', { appId: 'demo', keyId: '../../x' });
    assert.match(bogus.flash.message, /not there/);
    const revoked = await call('POST /apps/:appId/api-keys/:keyId/revoke', { appId: 'demo', keyId: KEY_ID });
    assert.match(revoked.flash.message, /no longer works/);
    assert.ok(!calls.some((c) => c.method === 'DELETE'));
  });

  it('deletes a pending app behind a confirmation page', async () => {
    const { calls, call } = harness({
      'GET /api/v1/apps/demo': PENDING,
      'GET /api/v1/apps/demo/api-keys': KEYS,
      'DELETE /api/v1/apps/demo': { ok: true, status: 204, data: null },
    });
    const page = await call('GET /apps/:appId/delete', { appId: 'demo' });
    assert.match(page.html, /action="\/apps\/demo\/delete"/);
    assert.match(page.html, /its 1 key\b/);
    const done = await call('POST /apps/:appId/delete', { appId: 'demo' });
    assert.ok(calls.some((c) => c.method === 'DELETE' && c.path === '/api/v1/apps/demo'));
    assert.equal(done.redirected, '/apps');
    assert.equal(done.flash.type, 'success');
  });

  it('never deletes an active app', async () => {
    const { calls, call } = harness({ 'GET /api/v1/apps/demo': ACTIVE, 'GET /api/v1/apps/demo/api-keys': KEYS });
    const page = await call('GET /apps/:appId/delete', { appId: 'demo' });
    assert.equal(page.redirected, '/apps/demo');
    const post = await call('POST /apps/:appId/delete', { appId: 'demo' });
    assert.match(post.flash.message, /Only a pending app/);
    assert.ok(!calls.some((c) => c.method === 'DELETE'));
  });

  it('turns a transport failure into a warning, not a crash', async () => {
    const routes = new Map();
    registerAppKeyRoutes({ get: () => {}, post: (p, _g, h) => routes.set(p, h) }, {
      platformApi: async () => { throw new Error('connect ECONNREFUSED'); },
      requireSuperAdmin: () => {},
      layout: (t, c) => c,
      urls: URLS,
    });
    const req = { params: {}, body: { display_name: 'X' }, session: {} };
    let redirected;
    await routes.get('/apps')(req, { redirect: (to) => (redirected = to) });
    assert.equal(redirected, '/apps');
    assert.match(req.session.flash.message, /App not added: connect ECONNREFUSED/);
  });
});
