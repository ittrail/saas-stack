/**
 * A service that takes a call and never answers does not hold a page.
 */

const assert = require('node:assert/strict');
const { after, before, beforeEach, describe, it, mock } = require('node:test');
const { startPortal, keycloakAnswers } = require('./support/portal');
const api = require('../api');

const silence = () => new Promise(() => {});

describe('a service that does not answer', () => {
  let portal;
  let silent;
  const asked = [];
  before(async () => {
    const real = AbortSignal.timeout.bind(AbortSignal);
    mock.method(AbortSignal, 'timeout', (ms) => { asked.push(ms); return real(ms / 100); });
    portal = await startPortal({
      backend: (call) => (silent.includes(call.service) ? silence() : keycloakAnswers(call) || {
        status: call.path.endsWith('/cancellations') ? 201 : 200,
        data: { appId: 'demo-app', displayName: 'Demo', status: 'active', data: { id: 'r-1', receivedAt: '2026-01-02T03:04:05.000Z' } },
      }),
    });
  });
  after(async () => { mock.restoreAll(); await portal.stop(); });
  beforeEach(() => { silent = []; asked.length = 0; });

  it('is given up on, whichever it is', async () => {
    silent = ['platform', 'gateway', 'paygate', 'keycloak'];
    for (const call of [
      () => api.platformApi('GET', '/x'), () => api.authGatewayApi('GET', '/x'), () => api.paygateApi('GET', '/x'),
      () => api.platformApi('POST', '/x', {}, { timeoutMs: 700 }), () => api.getKeycloakAdminToken({ attempts: 1 }),
    ]) await assert.rejects(call(), { name: /TimeoutError|Error/ });
    assert.equal(await api.getUserAppAccess('person-1'), null);
    assert.equal(asked.length, 6);
    assert.equal(asked[3], 700);

    silent = [];
    asked.length = 0;
    await api.keycloakIdpApi('GET', '');
    await api.keycloakRealmApi('PUT', {});
    assert.equal(asked.length, 4, 'the token and the call, twice');
  });

  it('every write to the realm names the lifetime of device codes, which Keycloak resets otherwise', async () => {
    portal.calls.length = 0;
    await api.keycloakRealmApi('PUT', { verifyEmail: true });
    assert.deepEqual(portal.calls.at(-1).body, { oauth2DeviceCodeLifespan: 1, verifyEmail: true });
  });

  it('keeps no cancellation from arriving that it is not needed for', async () => {
    const visitor = portal.browser(undefined, { 'x-forwarded-for': '203.0.113.7' });
    silent = ['gateway'];
    const summary = await visitor.post('/apps/demo-app/cancel', { lang: 'en', kind: 'ordinary', name: 'Pia Person', email: 'person@example.com' });
    assert.equal(summary.status, 200);
    const token = /name="token" value="([^"]+)"/.exec(summary.text)[1];
    silent = ['gateway', 'platform'];
    const done = await visitor.post('/apps/demo-app/cancel/confirm', { lang: 'en', token });
    assert.equal(done.status, 200);
    assert.match(done.text, /cancel-done/);
  });

  it('is waited for longer when it has to ask every application', async () => {
    const operator = portal.browser();
    await operator.signIn();
    asked.length = 0;
    await operator.post('/users/person-1/gdpr-export', { appId: 'demo-app' });
    assert.ok(asked.includes(300_000), String(asked));
  });
});
