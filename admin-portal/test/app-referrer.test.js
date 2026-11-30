// The app a portal sign-in is on its way to, and the app whose look a public
// `/branding/:clientId` answers with.
//
//   node --test admin-portal/test/*.test.js   (part of `npm run test:unit`)

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { referrerFor, brandingAppId, createBrandingLookup } = require('../app-referrer');

describe('the referrer of a portal sign-in', () => {
  it("names the app whose plan page the sign-in lands on", () => {
    assert.equal(referrerFor('/apps/demoapp/plan'), 'demoapp-app');
    assert.equal(referrerFor('/apps/demoapp/plan?portal=none'), 'demoapp-app');
    assert.equal(referrerFor('/apps/example/plan/'), 'example-app');
    assert.equal(referrerFor('/apps/demoapp/order?tier=alles&cycle=yearly'), 'demoapp-app');
  });

  it("is empty for the portal's own pages, and for anything that is no app id", () => {
    for (const next of [undefined, '', '/', '/dashboard', '/apps/demoapp', '/apps/demoapp/users', '/apps/demoapp/planx', '/apps/demoapp/orders',
      '/apps/admin-portal/plan', '/apps/Demo App/plan', '/apps/..%2Fx/plan', '/apps/-x/plan']) {
      assert.equal(referrerFor(next), '', String(next));
    }
  });
});

describe('the app id behind /branding/:clientId', () => {
  it("is the client id without its '-app'", () => {
    assert.equal(brandingAppId('demoapp-app'), 'demoapp');
    assert.equal(brandingAppId('admin-portal-app'), 'admin-portal');
  });

  it("is empty for an id without '-app': which app such a client is, only the gateway can say", () => {
    for (const clientId of ['account-console', 'example', 'example-git']) {
      assert.equal(brandingAppId(clientId), '', clientId);
    }
  });

  it('is empty for anything that is no app id, so it never reaches the theme lookup', () => {
    for (const clientId of ['../../health?x=', 'a/b', '..', '', 'UPPER-app', 'x?y', 'x#y', '-app', undefined]) {
      assert.equal(brandingAppId(clientId), '', String(clientId));
    }
  });
});

/**
 * The gateway as /branding sees it: which app a client is (the stack's CLI
 * marker), and an app's stored theme. Every call is recorded.
 */
function fakeGateway({ clients = {}, themes = {} } = {}) {
  const calls = [];
  const state = { clientLookupFails: false };
  async function api(method, path) {
    calls.push(`${method} ${path}`);
    let m;
    if ((m = /^\/internal\/clients\/([^/]+)\/app$/.exec(path))) {
      if (state.clientLookupFails) return { ok: false, status: 502, data: null };
      const clientId = decodeURIComponent(m[1]);
      return { ok: true, status: 200, data: { data: { clientId, appId: clients[clientId] ?? null } } };
    }
    if ((m = /^\/api\/v1\/([^/]+)\/theme$/.exec(path))) {
      const theme = themes[decodeURIComponent(m[1])];
      return theme ? { ok: true, status: 200, data: { data: theme } } : { ok: false, status: 404, data: null };
    }
    throw new Error(`unexpected gateway call ${method} ${path}`);
  }
  return { api, calls, state };
}

const EXAMPLE_THEME = { displayName: 'Example', primaryColor: '#f5a623' };
const DEMOAPP_THEME = { displayName: 'Demo App', primaryColor: '#123456' };

describe('/branding/:clientId', () => {
  function lookup(gateway, options = {}) {
    return createBrandingLookup({ gatewayApi: gateway.api, ...options });
  }

  it("answers an app's own client with that app's theme, without asking which app it is", async () => {
    const gateway = fakeGateway({ themes: { demoapp: DEMOAPP_THEME } });
    assert.deepEqual(await lookup(gateway)('demoapp-app'), DEMOAPP_THEME);
    assert.deepEqual(gateway.calls, ['GET /api/v1/demoapp/theme']);
  });

  it("answers an app's CLI client with that app's theme, from the gateway's answer", async () => {
    const gateway = fakeGateway({ clients: { 'example-git': 'example' }, themes: { example: EXAMPLE_THEME } });
    assert.deepEqual(await lookup(gateway)('example-git'), EXAMPLE_THEME);
    assert.deepEqual(gateway.calls, ['GET /internal/clients/example-git/app', 'GET /api/v1/example/theme']);
  });

  it('gives an unmarked client no look: a DCR connector, an unknown id, a stack client, a bare app id', async () => {
    // The gateway knows no app for any of these, so no theme is fetched
    // even where an app of that name has one.
    const gateway = fakeGateway({ themes: { example: EXAMPLE_THEME } });
    const brandingFor = lookup(gateway);
    for (const clientId of ['3f1c2a9e-5b7d-4e8f-9a0b-1c2d3e4f5a6b', 'some-tool', 'account-console', 'example']) {
      assert.deepEqual(await brandingFor(clientId), {}, clientId);
    }
    assert.ok(gateway.calls.every((c) => c.startsWith('GET /internal/clients/')), 'no theme is fetched for any of them');
  });

  it('never sends an id that is no client id anywhere', async () => {
    const gateway = fakeGateway({ clients: { 'example-git': 'example' }, themes: { example: EXAMPLE_THEME } });
    const brandingFor = lookup(gateway);
    for (const clientId of ['../../health?x=', 'a/b', '..', '', 'UPPER', 'Bad_ID', 'a b', 'x?y', 'x#y', '-app', 'UPPER-app',
      'ab', 'x'.repeat(65), '%2e%2e', undefined, null, 42]) {
      assert.deepEqual(await brandingFor(clientId), {}, String(clientId));
    }
    assert.deepEqual(gateway.calls, []);
  });

  it('remembers which app a client is for a minute, then asks again', async () => {
    let clock = 1_000_000;
    const gateway = fakeGateway({ clients: { 'example-git': 'example' }, themes: { example: EXAMPLE_THEME } });
    const brandingFor = lookup(gateway, { now: () => clock });
    await brandingFor('example-git');
    await brandingFor('some-tool');
    clock += 59_000;
    assert.deepEqual(await brandingFor('example-git'), EXAMPLE_THEME);
    assert.deepEqual(await brandingFor('some-tool'), {});
    const asked = () => gateway.calls.filter((c) => c.startsWith('GET /internal/clients/'));
    assert.equal(asked().length, 2, 'both answers, the app and the none, came from the cache');
    assert.equal(gateway.calls.filter((c) => c.endsWith('/theme')).length, 2, 'the theme itself is read every time');
    clock += 2_000;
    await brandingFor('example-git');
    assert.equal(asked().length, 3);
  });

  it('remembers no answer it did not get: a failed lookup is asked again', async () => {
    const gateway = fakeGateway({ clients: { 'example-git': 'example' }, themes: { example: EXAMPLE_THEME } });
    const brandingFor = lookup(gateway);
    gateway.state.clientLookupFails = true;
    assert.deepEqual(await brandingFor('example-git'), {});
    gateway.state.clientLookupFails = false;
    assert.deepEqual(await brandingFor('example-git'), EXAMPLE_THEME);
  });

  it('remembers a bounded number of clients', async () => {
    const gateway = fakeGateway();
    const brandingFor = lookup(gateway, { maxEntries: 2 });
    for (const clientId of ['tool-one', 'tool-two', 'tool-three', 'tool-one']) await brandingFor(clientId);
    assert.deepEqual(gateway.calls, [
      'GET /internal/clients/tool-one/app',
      'GET /internal/clients/tool-two/app',
      'GET /internal/clients/tool-three/app',
      'GET /internal/clients/tool-one/app',
    ]);
  });

  it('fetches no theme for an answer that is no app id', async () => {
    const gateway = fakeGateway({ clients: { 'odd-tool': '../admin' } });
    assert.deepEqual(await lookup(gateway)('odd-tool'), {});
    assert.deepEqual(gateway.calls, ['GET /internal/clients/odd-tool/app']);
  });

  it('answers {} when the app has no stored theme', async () => {
    const gateway = fakeGateway({ clients: { 'example-git': 'example' } });
    assert.deepEqual(await lookup(gateway)('example-git'), {});
  });
});
