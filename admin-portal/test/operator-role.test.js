/**
 * Operator rights last as long as the role in Keycloak does, not as long as
 * the session that was opened with it.
 */

const assert = require('node:assert/strict');
const { after, before, beforeEach, describe, it, mock } = require('node:test');
const { startPortal, keycloakAnswers, OPERATOR } = require('./support/portal');

describe('an open session of an operator', () => {
  let portal;
  let browser;
  let keycloak;
  const asked = () => portal.calls.filter((c) => c.path.endsWith('/role-mappings/realm')).length;
  const changes = () => portal.calls.filter((c) => c.service !== 'keycloak' && c.method !== 'GET').length;

  before(async () => {
    portal = await startPortal({
      backend: (call) => {
        if (call.service === 'keycloak' && keycloak.silent && !call.path.endsWith('/token')) return new Promise(() => {});
        if (call.service === 'keycloak' && keycloak.down) return { status: 503, data: { error: 'unavailable' } };
        return keycloakAnswers(call, keycloak) || (call.path === '/api/v1/apps' ? { data: { apps: [] } } : { data: { data: {} } });
      },
    });
  });
  after(() => portal.stop());
  beforeEach(async () => {
    keycloak = { superAdmins: [OPERATOR.sub] };
    browser = portal.browser();
    await browser.signIn();
    portal.calls.length = 0;
  });

  it('changes nothing any more once the role is gone', async () => {
    keycloak.superAdmins = ['somebody-else'];
    const res = await browser.post('/apps/demo-app/toggle-hub');
    assert.equal(res.status, 403);
    assert.equal(changes(), 0);
    assert.equal((await browser.get('/apps')).status, 403);
    const hub = await browser.get('/dashboard');
    assert.equal(hub.status, 200);
    assert.doesNotMatch(hub.text, /ADMIN|href="\/users"/);
  });

  it('changes nothing any more once the account is disabled', async () => {
    keycloak.disabled = [OPERATOR.sub];
    assert.equal((await browser.post('/apps/demo-app/toggle-hub')).status, 403);
    assert.equal(changes(), 0);
    assert.equal((await browser.get('/apps')).status, 403);
  });

  it('does not wait for ever for Keycloak to say', async () => {
    const real = AbortSignal.timeout.bind(AbortSignal);
    const asked = [];
    mock.method(AbortSignal, 'timeout', (ms) => { asked.push(ms); return real(20); });
    keycloak.silent = true;
    try {
      assert.equal((await browser.post('/apps/demo-app/toggle-hub')).status, 503);
      assert.ok(asked.length > 0 && Math.max(...asked) <= 5_000, String(asked));
    } finally {
      mock.restoreAll();
    }
  });

  it('shows nothing any more a minute later', async () => {
    assert.equal((await browser.get('/apps')).status, 200);
    keycloak.superAdmins = ['somebody-else'];
    const later = Date.now() + 61_000;
    mock.method(Date, 'now', () => later);
    try {
      assert.equal((await browser.get('/apps')).status, 403);
    } finally {
      mock.restoreAll();
    }
    assert.equal((await browser.get('/apps')).status, 403, 'and it stays that way');
  });

  it('shows the person their own page instead of the operator\'s', async () => {
    keycloak.superAdmins = [];
    const later = Date.now() + 61_000;
    mock.method(Date, 'now', () => later);
    try {
      assert.doesNotMatch((await browser.get('/dashboard')).text, /ADMIN|href="\/users"/);
    } finally {
      mock.restoreAll();
    }
  });

  it('asks Keycloak before every change, and once a minute for reading', async () => {
    for (let i = 0; i < 3; i += 1) await browser.get('/apps');
    assert.equal(asked(), 0, 'the sign-in just did');
    for (let i = 0; i < 3; i += 1) assert.equal((await browser.post('/apps/demo-app/toggle-hub')).status, 302);
    assert.equal(asked(), 3);
  });

  it('changes nothing while Keycloak does not say, and is there again afterwards', async () => {
    keycloak.down = true;
    const res = await browser.post('/apps/demo-app/toggle-hub');
    assert.equal(res.status, 503);
    assert.match(res.text, /could not be checked/);
    assert.equal(changes(), 0);
    keycloak.down = false;
    assert.equal((await browser.post('/apps/demo-app/toggle-hub')).status, 302);
  });

  it('never gets the role back by asking: that takes a sign-in', async () => {
    keycloak.superAdmins = ['somebody-else'];
    await browser.post('/apps/demo-app/toggle-hub');
    keycloak.superAdmins = [];
    assert.equal((await browser.post('/apps/demo-app/toggle-hub')).status, 403);
    assert.equal(portal.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/role-mappings/realm')).length, 0);
  });
});
