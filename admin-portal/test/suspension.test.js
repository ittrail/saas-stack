// The portal's half of suspending a user (docs/operations.md): what the
// two user pages and the lists render, and what the four POST routes send and
// where they come back to. No stack: the routes are handed a fake platform
// API and a fake Express app.
//
//   node --test admin-portal/test/*.test.js   (part of `npm run test:unit`)

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const {
  statusBadge,
  statusCell,
  suspensionBanner,
  suspensionCard,
  suspensionFlash,
  protectedReason,
  parseReason,
  registerSuspensionRoutes,
} = require('../suspension');
const { userDetailPage, userDirectoryPage } = require('../directory');

const USER = '11111111-2222-4333-8444-555555555555';
const OPERATOR = { sub: '99999999-2222-4333-8444-555555555555', email: 'ops@example.test' };
const SUSPENSION = { at: '2026-09-28T10:00:00.000Z', by: 'ops@example.test', reason: 'Phishing <script>alert(1)</script>' };

function user(extra = {}) {
  return { userId: USER, email: 'phish@example.test', enabled: true, emailVerified: true, suspension: null, apps: [], ...extra };
}

describe('the status of an account', () => {
  it('tells a suspension from a plain disable, and both from an active account', () => {
    assert.match(statusBadge(user({ enabled: false, suspension: SUSPENSION })), /badge-suspended[^>]*>Suspended</);
    assert.match(statusBadge(user({ enabled: false })), />Disabled</);
    assert.match(statusBadge(user()), />Active</);
    assert.match(statusBadge(user({ emailVerified: false })), />Unverified</);
  });

  it('shows when, by whom and why in a list row, escaped', () => {
    const cell = statusCell(user({ enabled: false, suspension: SUSPENSION }));
    assert.match(cell, /ops@example\.test/);
    assert.match(cell, /Phishing &lt;script&gt;/);
    assert.doesNotMatch(cell, /<script>/);
    assert.doesNotMatch(statusBadge(user({ enabled: false, suspension: SUSPENSION })), /<script>/, 'the tooltip is escaped too');
  });

  it('puts a banner only on a suspended account\'s page', () => {
    assert.equal(suspensionBanner(user()), '');
    assert.equal(suspensionBanner(user({ enabled: false })), '');
    const banner = suspensionBanner(user({ enabled: false, suspension: SUSPENSION }));
    assert.match(banner, /SUSPENDED/);
    assert.match(banner, /ops@example\.test/);
    assert.match(banner, /Phishing &lt;script&gt;/);
  });
});

describe('the Suspend user card', () => {
  const actionBase = `/apps/example/users/${USER}`;

  it('offers a suspension with an optional, bounded reason', () => {
    const card = suspensionCard({ user: user(), actionBase });
    assert.match(card, new RegExp(`action="${actionBase}/suspend"`));
    assert.match(card, /<textarea[^>]*name="reason"[^>]*maxlength="500"/);
    assert.doesNotMatch(card, /required/, 'the reason is optional');
    assert.doesNotMatch(card, /\/unsuspend/);
    assert.doesNotMatch(card, /onsubmit|<script/, 'a plain form, no script');
  });

  it('offers to lift a suspension, and to retry the apps', () => {
    const card = suspensionCard({ user: user({ enabled: false, suspension: SUSPENSION }), actionBase });
    assert.match(card, new RegExp(`action="${actionBase}/unsuspend"`));
    assert.match(card, /Lift suspension/);
    assert.match(card, /Suspend again/);
    assert.match(card, /Phishing &lt;script&gt;/);
  });

  it('calls a merely disabled account what it is, and offers both', () => {
    const card = suspensionCard({ user: user({ enabled: false }), actionBase });
    assert.match(card, /disabled but not suspended/);
    assert.match(card, /\/suspend"/);
    assert.match(card, /\/unsuspend"/);
  });

  it('renders no form at all for a protected account', () => {
    const card = suspensionCard({ user: user(), actionBase, protectedNote: 'This is your own account.' });
    assert.doesNotMatch(card, /<form/);
    assert.match(card, /your own account/);
  });
});

describe('who may not be suspended from here', () => {
  it('is the operator\'s own account, by id or by address, and the bootstrap account', () => {
    assert.match(protectedReason(user({ userId: OPERATOR.sub }), OPERATOR, ''), /your own/);
    assert.match(protectedReason(user({ email: 'OPS@example.test' }), OPERATOR, ''), /your own/);
    assert.match(protectedReason(user({ email: 'bootstrap@example.test' }), OPERATOR, 'bootstrap@example.test'), /bootstrap/);
    assert.equal(protectedReason(user(), OPERATOR, 'bootstrap@example.test'), null);
  });

  it('cuts a reason to what the platform accepts', () => {
    assert.equal(parseReason('  spam  '), 'spam');
    assert.equal(parseReason(undefined), '');
    assert.equal(parseReason('x'.repeat(600)).length, 500);
  });
});

describe('the flash after a suspension', () => {
  const answer = (extra = {}) => ({
    ok: true,
    status: 200,
    data: {
      userId: USER,
      email: 'phish@example.test',
      suspended: true,
      keycloak: { enabled: false, sessionsEnded: 2, consentsRevoked: ['mcp'], warnings: [] },
      apps: [{ appId: 'example', outcome: 'confirmed', status: 200 }, { appId: 'other', outcome: 'not_configured' }],
      unconfirmed: [],
      ...extra,
    },
  });

  it('is a success that names every app and what it did', () => {
    const flash = suspensionFlash(answer(), false);
    assert.equal(flash.type, 'success');
    assert.match(flash.message, /phish@example\.test is suspended/);
    assert.match(flash.message, /2 sessions ended/);
    assert.match(flash.message, /example confirmed/);
    assert.match(flash.message, /other not notified/);
  });

  it('is a warning that says the suspension stands when an app did not confirm', () => {
    const flash = suspensionFlash(
      answer({ apps: [{ appId: 'example', outcome: 'failed', status: 500 }], unconfirmed: ['example'] }),
      false,
    );
    assert.equal(flash.type, 'warning');
    assert.match(flash.message, /example did NOT confirm \(500\)/);
    assert.match(flash.message, /stays suspended regardless; suspend again/);
  });

  it('carries the refusal the platform gave, as text', () => {
    const flash = suspensionFlash({ ok: false, status: 403, data: { error: 'PROTECTED_ACCOUNT', message: 'holds the <b>super-admin</b> role' } }, false);
    assert.equal(flash.type, 'warning');
    assert.equal(flash.message, 'Not suspended: holds the <b>super-admin</b> role');
  });

  it('reports a Keycloak step that did not complete', () => {
    const flash = suspensionFlash(answer({ keycloak: { sessionsEnded: 0, consentsRevoked: [], warnings: ['Keycloak refused to end the sessions (500)'] } }), false);
    assert.equal(flash.type, 'warning');
    assert.match(flash.message, /refused to end the sessions/);
  });
});

describe('the routes', () => {
  function harness(platformAnswer = { ok: true, status: 200, data: { email: 'phish@example.test', apps: [], unconfirmed: [], keycloak: {} } }) {
    const routes = new Map();
    const calls = [];
    const app = { post: (path, _guard, handler) => routes.set(path, handler) };
    const platformApi = async (method, path, body) => {
      calls.push({ method, path, body });
      return platformAnswer;
    };
    registerSuspensionRoutes(app, { platformApi, requireSuperAdmin: () => {} });
    async function post(path, params, body = {}, sessionUser = OPERATOR) {
      const req = { params, body, session: { user: sessionUser } };
      let redirected;
      await routes.get(path)(req, { redirect: (to) => (redirected = to) });
      return { redirected, flash: req.session.flash };
    }
    return { routes, calls, post };
  }

  it('registers suspend and lift on both user pages', () => {
    const { routes } = harness();
    assert.deepEqual([...routes.keys()].sort(), [
      '/apps/:appId/users/:userId/suspend',
      '/apps/:appId/users/:userId/unsuspend',
      '/users/:userId/suspend',
      '/users/:userId/unsuspend',
    ]);
  });

  it('suspends through the platform with the operator as actor and the reason, and comes back to the app page', async () => {
    const { calls, post } = harness();
    const out = await post('/apps/:appId/users/:userId/suspend', { appId: 'example', userId: USER }, { reason: '  phishing  ' });
    assert.deepEqual(calls, [{ method: 'POST', path: `/api/v1/users/${USER}/suspend`, body: { actor: 'ops@example.test', reason: 'phishing' } }]);
    assert.equal(out.redirected, `/apps/example/users/${USER}`);
    assert.equal(out.flash.type, 'success');
  });

  it('lifts with the actor alone, and comes back to the directory page', async () => {
    const { calls, post } = harness();
    const out = await post('/users/:userId/unsuspend', { userId: USER }, { reason: 'ignored' });
    assert.deepEqual(calls, [{ method: 'POST', path: `/api/v1/users/${USER}/unsuspend`, body: { actor: 'ops@example.test' } }]);
    assert.equal(out.redirected, `/users/${USER}`);
  });

  it('refuses the operator\'s own account, a session with no address and an id that is not one, without calling anything', async () => {
    const { calls, post } = harness();
    const own = await post('/users/:userId/suspend', { userId: OPERATOR.sub });
    assert.match(own.flash.message, /your own account/);
    const anonymous = await post('/users/:userId/suspend', { userId: USER }, {}, { sub: 'x' });
    assert.match(anonymous.flash.message, /no email address/);
    const bogus = await post('/apps/:appId/users/:userId/suspend', { appId: 'example', userId: '../../x' });
    assert.equal(bogus.redirected, '/apps');
    assert.equal(calls.length, 0);
  });

  it('turns a transport failure into a warning, not a crash', async () => {
    const routes = new Map();
    registerSuspensionRoutes({ post: (p, _g, h) => routes.set(p, h) }, {
      platformApi: async () => { throw new Error('connect ECONNREFUSED'); },
      requireSuperAdmin: () => {},
    });
    const req = { params: { userId: USER }, body: {}, session: { user: OPERATOR } };
    let redirected;
    await routes.get('/users/:userId/suspend')(req, { redirect: (to) => (redirected = to) });
    assert.equal(redirected, `/users/${USER}`);
    assert.match(req.session.flash.message, /Not suspended: connect ECONNREFUSED/);
  });
});

describe('the directory pages', () => {
  const page = (u, extra = {}) => userDetailPage({
    user: { ...u, registration: { method: 'password' }, sessions: 0 },
    apps: [],
    perApp: [],
    consents: [],
    consentsCard: () => '',
    accountConsoleUrl: 'https://auth.example.test/realms/x/account/',
    flash: '',
    ...extra,
  });

  it('has the Suspend user card where the bare Disable toggle was, and no toggle', () => {
    const html = page(user());
    assert.match(html, /data-testid="user-suspend"/);
    assert.match(html, new RegExp(`action="/users/${USER}/suspend"`));
    assert.doesNotMatch(html, /user-toggle-enabled|\/disable"|\/enable"/);
  });

  it('shows the banner and the badge on a suspended account', () => {
    const html = page(user({ enabled: false, suspension: SUSPENSION }));
    assert.match(html, /data-testid="suspension-banner"/);
    assert.match(html, /data-testid="user-status"><span class="badge badge-suspended"/);
    assert.match(html, /data-testid="user-unsuspend"/);
  });

  it('shows no form for the operator\'s own account', () => {
    const html = page(user(), { suspensionProtected: 'This is your own account. You cannot suspend yourself.' });
    assert.doesNotMatch(html, /data-testid="user-suspend"/);
    assert.match(html, /data-testid="suspension-protected"/);
  });

  it('lists a suspended user with the badge in the directory', () => {
    const html = userDirectoryPage({
      users: [user({ enabled: false, suspension: SUSPENSION }), user({ userId: USER.replace('1', '2'), email: 'off@example.test', enabled: false })],
      pagination: { page: 1, totalPages: 1, total: 2 },
      apps: [],
      query: {},
    });
    assert.equal((html.match(/class="badge badge-suspended"/g) || []).length, 1);
    assert.equal((html.match(/class="badge badge-admin"[^>]*>Disabled</g) || []).length, 1);
  });
});
