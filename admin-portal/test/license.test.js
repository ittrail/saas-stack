// Where a licence is bound and moving it (cluster milestone 0, S4): the
// holder's page and its release, the operator's release, the directory cell
// and the plan page's link. No stack: a fake Express app and fake APIs.
//
//   node --test admin-portal/test/*.test.js   (part of `npm run test:unit`)

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { registerLicenseRoutes } = require('../license');
const { userDetailPage } = require('../directory');
const { planPage, FOOTER_STRINGS } = require('../plan');

const SUB = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-2222-4333-8444-555555555555';
// The new installation's cluster id (Ruling 9: a release names its target).
const TARGET = 'mfrggzdfmztwq2lknnwg23tpoa';
const BOUND = {
  plan: 'platform', expires_at: '2027-12-31T00:00:00.000Z', grace_until: '2028-03-31T00:00:00.000Z',
  cluster_id: 'abcdef0123456789', cluster_bound_at: '2026-11-01T10:00:00.000Z',
};
const UNBOUND = { ...BOUND, cluster_id: null, cluster_bound_at: null };

function harness({ license = BOUND, readStatus = license ? 200 : 404, release = { ok: true, status: 200, data: { data: { released: true, previous_cluster_id: 'abcdef0123456789' } } } } = {}) {
  const routes = new Map();
  const calls = [];
  const app = { get: (p, ...h) => routes.set(`GET ${p}`, h), post: (p, ...h) => routes.set(`POST ${p}`, h) };
  const requireAuth = (_req, _res, next) => next();
  const requireSuperAdmin = (req, res, next) => (req.session.isSuperAdmin ? next() : res.status(403).send('Forbidden'));
  registerLicenseRoutes(app, {
    paygateApi: async (method, path, body) => {
      calls.push({ method, path, body });
      if (path.endsWith('/release')) return release;
      return { ok: readStatus === 200, status: readStatus, data: readStatus === 200 ? { data: license } : {} };
    },
    authGatewayApi: async (_m, path) => (path.includes('/internal/users/')
      ? { ok: true, data: { data: { email: 'holder@example.test' } } }
      : { ok: true, data: { data: { displayName: 'Example', primaryColor: '#f59e0b' } } }),
    platformApi: async () => ({ ok: true, data: { displayName: 'Example' } }),
    requireAuth,
    requireSuperAdmin,
    layout: (_title, content) => `<layout>${content}</layout>`,
    renderFlash: (f) => (f ? `<flash>${f.message}</flash>` : ''),
    platformName: 'Stack', legalName: 'Example Operator GmbH', legalUrls: {},
  });
  async function call(method, path, { params = {}, query = {}, body = {}, session = {} } = {}) {
    const out = { status: 200, body: '', redirect: null };
    const res = {
      locals: {},
      status(c) { out.status = c; return res; },
      send(b) { out.body = String(b); return res; },
      redirect(a, b) { out.redirect = b || a; return res; },
    };
    const req = { params, query, body, session: { user: { sub: SUB }, ...session }, get: () => '' };
    const chain = routes.get(`${method} ${path}`);
    let i = 0;
    const next = async () => { const h = chain[i++]; if (h) await h(req, res, next); };
    await next();
    return { out, req };
  }
  return { call, calls };
}

const params = { appId: 'example' };

describe('the holder page', () => {
  it('shows plan, expiry, grace and where the licence is bound', async () => {
    const { call } = harness();
    const { out } = await call('GET', '/apps/:appId/license', { params });
    assert.equal(out.status, 200);
    assert.match(out.body, /data-ss-portal-page="license"/);
    assert.match(out.body, /platform/);
    assert.match(out.body, /2027-12-31/);
    assert.match(out.body, /2028-03-31/);
    assert.match(out.body, /Bound to installation <code>abcdef<\/code>… since 2026-11-01/);
    assert.doesNotMatch(out.body, /abcdef0/, 'only six characters of the id');
    assert.match(out.body, /Move to a new installation/);
  });

  it('says when it is not bound, and offers no move', async () => {
    const { call } = harness({ license: UNBOUND });
    const { out } = await call('GET', '/apps/:appId/license', { params });
    // Not "yet": after an operator's open release it was bound before.
    assert.match(out.body, /Not bound to an installation</);
    assert.doesNotMatch(out.body, /bound to an installation yet/);
    assert.doesNotMatch(out.body, /Move to a new installation/);
    const de = await call('GET', '/apps/:appId/license', { params, query: { lang: 'de' } });
    assert.match(de.out.body, /An keine Installation gebunden/);
  });

  it('speaks German on ?lang=de', async () => {
    const { call } = harness();
    const { out } = await call('GET', '/apps/:appId/license', { params, query: { lang: 'de' } });
    assert.match(out.body, /Auf neue Installation umziehen/);
    assert.match(out.body, /Gebunden an Installation/);
  });

  it('is a 404 for someone without a licence', async () => {
    const { call } = harness({ license: null });
    const { out } = await call('GET', '/apps/:appId/license', { params });
    assert.equal(out.status, 404);
  });

  it('says "try again" when PayGate does not answer, not that there is no licence', async () => {
    for (const readStatus of [401, 429, 500, 503]) {
      const { call } = harness({ readStatus });
      for (const path of ['/apps/:appId/license', '/apps/:appId/license/release']) {
        const { out } = await call('GET', path, { params, query: { lang: 'de' } });
        assert.equal(out.status, 503, `${path} on ${readStatus}`);
        assert.match(out.body, /gleich noch einmal/);
        assert.doesNotMatch(out.body, /Hier gibt es keine Lizenz/);
      }
    }
  });

  it('reads the SESSION\'s licence, whatever the request carries', async () => {
    const { call, calls } = harness();
    await call('GET', '/apps/:appId/license', { params: { ...params, userId: OTHER }, query: { userId: OTHER, sub: OTHER } });
    assert.ok(calls.length >= 1);
    for (const c of calls) assert.ok(c.path.includes(SUB) && !c.path.includes(OTHER), c.path);
  });
});

describe('the holder\'s release', () => {
  it('confirms first: the 7-day rule and the old installation staying unlicensed', async () => {
    const { call } = harness();
    const { out } = await call('GET', '/apps/:appId/license/release', { params });
    assert.match(out.body, /once every 7 days/);
    assert.match(out.body, /keeps running unlicensed after its cached key expires/);
    assert.match(out.body, /<form method="post" action="\/apps\/example\/license\/release">/);
  });

  it('asks for the new installation\'s id, required, and says where to find it', async () => {
    const { call } = harness();
    const { out } = await call('GET', '/apps/:appId/license/release', { params });
    assert.match(out.body, /<label for="cluster_id">Installation id of the new installation<\/label>/);
    assert.match(out.body, /<input[^>]*name="cluster_id"[^>]*required/);
    assert.match(out.body, /pattern="\[a-z2-7\]\{26\}"/);
    assert.match(out.body, /\/data\/cluster\/id/);
    assert.match(out.body, /cluster_id=/);
    assert.match(out.body, /notice the new installation shows/);
    const de = await call('GET', '/apps/:appId/license/release', { params, query: { lang: 'de' } });
    assert.match(de.out.body, /Installations-ID der neuen Installation/);
  });

  for (const [what, body] of [
    ['a missing id', {}],
    ['an empty id', { cluster_id: '   ' }],
    ['a short id', { cluster_id: 'a'.repeat(25) }],
    ['an id with characters outside a-z2-7', { cluster_id: `${'a'.repeat(25)}0` }],
    ['markup', { cluster_id: '<script>x</script>' }],
  ]) {
    it(`refuses ${what} before paygate is called, and says why on the confirmation`, async () => {
      const { call, calls } = harness();
      const { out, req } = await call('POST', '/apps/:appId/license/release', { params, body });
      assert.equal(calls.length, 0, 'paygate was called');
      assert.match(out.redirect, /^\/apps\/example\/license\/release/);
      assert.match(req.session.licenseReleaseError, /26 characters/);
      const page = await call('GET', '/apps/:appId/license/release', { params, session: { ...req.session } });
      assert.match(page.out.body, /26 characters/);
      assert.doesNotMatch(page.out.body, /<script>x/);
      assert.equal(page.req.session.licenseReleaseError, undefined, 'the message is shown once');
    });
  }

  it('releases the session\'s own licence by: holder, to the id entered, and never anyone else\'s', async () => {
    const { call, calls } = harness();
    const { out, req } = await call('POST', '/apps/:appId/license/release', {
      params: { ...params, userId: OTHER },
      query: { userId: OTHER },
      body: { userId: OTHER, sub: OTHER, by: 'operator', cluster_id: `  ${TARGET.toUpperCase()} ` },
    });
    const post = calls.find((c) => c.method === 'POST');
    assert.equal(post.path, `/api/v1/example/users/${SUB}/license/release`);
    assert.deepEqual(post.body, { by: 'holder', cluster_id: TARGET });
    assert.equal(calls.filter((c) => c.path.includes(OTHER)).length, 0);
    assert.match(out.redirect, /^\/apps\/example\/license\?/);
    assert.match(req.session.licenseFlash, /now bound to installation mfrggz/);
  });

  it('shows the next allowed date when it is too soon', async () => {
    const { call } = harness({ release: { ok: false, status: 409, data: { error: 'RELEASE_TOO_SOON', next_allowed_at: '2026-11-14T09:00:00.000Z' } } });
    const { out, req } = await call('POST', '/apps/:appId/license/release', { params, body: { cluster_id: TARGET } });
    assert.match(out.redirect, /^\/apps\/example\/license/);
    assert.match(req.session.licenseFlash, /2026-11-14/);
    const page = await call('GET', '/apps/:appId/license', { params, session: { licenseFlash: req.session.licenseFlash } });
    assert.match(page.out.body, /next move is possible from 2026-11-14/);
  });

  it('explains a move that lost to a concurrent one', async () => {
    const { call } = harness({ release: { ok: false, status: 409, data: { error: 'RELEASE_CONFLICT' } } });
    const { req } = await call('POST', '/apps/:appId/license/release', { params, body: { cluster_id: TARGET } });
    assert.match(req.session.licenseFlash, /just moved by another request.*Reload the page/);
    const de = await call('POST', '/apps/:appId/license/release', { params, body: { cluster_id: TARGET, lang: 'de' } });
    assert.match(de.req.session.licenseFlash, /gerade durch eine andere Anfrage umgezogen/);
  });

  it('says plainly when the licence is already bound to that installation', async () => {
    const { call } = harness({ release: { ok: false, status: 409, data: { error: 'ALREADY_BOUND_THERE' } } });
    const { req } = await call('POST', '/apps/:appId/license/release', { params, body: { cluster_id: TARGET } });
    assert.match(req.session.licenseFlash, /already bound to installation mfrggz.*nothing changed/);
    const de = await call('POST', '/apps/:appId/license/release', { params, body: { cluster_id: TARGET, lang: 'de' } });
    assert.match(de.req.session.licenseFlash, /bereits an Installation mfrggz/);
  });
});

describe('the operator\'s release', () => {
  const opParams = { ...params, userId: SUB };
  it('is refused with 403 unless super-admin', async () => {
    const { call, calls } = harness();
    const get = await call('GET', '/users/:userId/apps/:appId/license/release', { params: opParams });
    const post = await call('POST', '/users/:userId/apps/:appId/license/release', { params: opParams });
    assert.equal(get.out.status, 403);
    assert.equal(post.out.status, 403);
    assert.equal(calls.length, 0);
  });

  it('confirms, then releases by: operator for the named user, without an id: the open release', async () => {
    const { call, calls } = harness();
    const session = { isSuperAdmin: true, user: { sub: OTHER } };
    const page = await call('GET', '/users/:userId/apps/:appId/license/release', { params: opParams, session });
    assert.match(page.out.body, /holder@example\.test/);
    assert.match(page.out.body, /action="\/users\/[^"]+\/apps\/example\/license\/release"/);
    const done = await call('POST', '/users/:userId/apps/:appId/license/release', { params: opParams, session });
    const post = calls.find((c) => c.method === 'POST');
    assert.equal(post.path, `/api/v1/example/users/${SUB}/license/release`);
    assert.deepEqual(post.body, { by: 'operator' });
    assert.equal(done.out.redirect, `/users/${SUB}`);
    assert.equal(done.req.session.flash.type, 'success');
  });

  it('offers the same id field, optional, with what an empty one means', async () => {
    const { call } = harness();
    const page = await call('GET', '/users/:userId/apps/:appId/license/release', { params: opParams, session: { isSuperAdmin: true } });
    assert.match(page.out.body, /<input[^>]*name="cluster_id"/);
    assert.doesNotMatch(page.out.body, /<input[^>]*name="cluster_id"[^>]*required/);
    assert.match(page.out.body, /leave empty to release without a target \(the next installation that renews takes it\)/);
  });

  it('passes a valid id as cluster_id', async () => {
    const { call, calls } = harness();
    const done = await call('POST', '/users/:userId/apps/:appId/license/release', {
      params: opParams, session: { isSuperAdmin: true }, body: { cluster_id: TARGET },
    });
    assert.deepEqual(calls.find((c) => c.method === 'POST').body, { by: 'operator', cluster_id: TARGET });
    assert.equal(done.req.session.flash.type, 'success');
    assert.match(done.req.session.flash.message, /mfrggz/);
  });

  it('refuses an invalid id before paygate is called', async () => {
    const { call, calls } = harness();
    const done = await call('POST', '/users/:userId/apps/:appId/license/release', {
      params: opParams, session: { isSuperAdmin: true }, body: { cluster_id: 'nope' },
    });
    assert.equal(calls.length, 0);
    assert.equal(done.out.redirect, `/users/${SUB}/apps/example/license/release`);
    assert.equal(done.req.session.flash.type, 'warning');
    assert.match(done.req.session.flash.message, /26 characters/);
  });

  it('explains a move that lost to a concurrent one', async () => {
    const { call } = harness({ release: { ok: false, status: 409, data: { error: 'RELEASE_CONFLICT', message: 'x' } } });
    const done = await call('POST', '/users/:userId/apps/:appId/license/release', {
      params: opParams, session: { isSuperAdmin: true }, body: { cluster_id: TARGET },
    });
    assert.equal(done.req.session.flash.type, 'warning');
    assert.match(done.req.session.flash.message, /just moved by another request.*Reload the page/);
  });

  it('says plainly when the licence is already bound to that installation', async () => {
    const { call } = harness({ release: { ok: false, status: 409, data: { error: 'ALREADY_BOUND_THERE', message: 'x' } } });
    const done = await call('POST', '/users/:userId/apps/:appId/license/release', {
      params: opParams, session: { isSuperAdmin: true }, body: { cluster_id: TARGET },
    });
    assert.equal(done.req.session.flash.type, 'warning');
    assert.match(done.req.session.flash.message, /already bound to installation mfrggz/);
  });
});

describe('the directory and the plan page', () => {
  const page = (license) => userDetailPage({
    user: { userId: SUB, email: 'h@example.test', enabled: true, registration: { method: 'password' }, sessions: 0 },
    apps: [{ appId: 'example', displayName: 'Example' }],
    perApp: [{ appId: 'example', userId: SUB, subscription: null, license }],
    consents: [], consentsCard: () => '', accountConsoleUrl: 'https://auth.example.test/', flash: '',
  });
  it('shows "bound since" with a release link, or "not bound"', () => {
    const bound = page(BOUND);
    assert.match(bound, /bound since/);
    assert.match(bound, new RegExp(`href="/users/${SUB}/apps/example/license/release"`));
    assert.match(page(UNBOUND), /not bound</);
    assert.doesNotMatch(page(UNBOUND), /not bound yet/);
    assert.doesNotMatch(page(UNBOUND), /license\/release/);
  });
  const planOpts = {
    appId: 'example', appName: 'Example', appDomain: '', theme: {}, portalUrl: 'https://auth.example.test', paygateUrl: 'https://pg.example.test',
    authGatewayUrl: 'https://gw.example.test', userToken: 't', checkoutConfig: { provider: 'stripe', publishableKey: 'pk' },
    platformName: 'Stack', legalUrls: {}, hasCredits: false, brandEmail: 'o@example.test',
  };
  it('links the plan page to the licence only when one exists', () => {
    assert.match(planPage({ ...planOpts, hasLicense: true }), /href="https:\/\/auth\.example\.test\/apps\/example\/license"[^>]*>Licence</);
    assert.doesNotMatch(planPage(planOpts), /\/license"/);
  });
  it('localises the licence link like the page\'s other labels (the browser picks from the same table)', () => {
    const html = planPage({ ...planOpts, hasLicense: true });
    assert.match(html, /<a href="[^"]+\/apps\/example\/license" data-i18n-footer="licence"/);
    assert.deepEqual(
      { en: FOOTER_STRINGS.licence.en, de: FOOTER_STRINGS.licence.de, fr: FOOTER_STRINGS.licence.fr, es: FOOTER_STRINGS.licence.es },
      { en: 'Licence', de: 'Lizenz', fr: 'Licence', es: 'Licencia' },
    );
    // The page ships the table to the script that fills every data-i18n-footer label.
    assert.match(html, /"licence":\{"en":"Licence","de":"Lizenz"/);
  });
});
