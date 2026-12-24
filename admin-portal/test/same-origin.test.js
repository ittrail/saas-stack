/**
 * A form is accepted from the portal's own pages only, whoever is signed in.
 */

const assert = require('node:assert/strict');
const { after, before, describe, it } = require('node:test');
const { startPortal, keycloakAnswers } = require('./support/portal');
const { app } = require('../server');

/** Every route that changes something, with its parameters filled in. */
const ROUTES = app.router.stack
  .filter((layer) => layer.route && layer.route.methods.post)
  .map((layer) => layer.route.path
    .replace(':appId', 'demo-app')
    .replace(':action', 'cancel')
    .replace(/:(userId|keyId|rootId|orderId)/, '0b0e9a4c-3f5c-4f0e-9d55-6a1c7f0b2d11')
    .replace(':alias', 'google')
    .replace(':realm', 'saas-stack'));

/** Apple answers a sign-in with a form post of its own; Keycloak checks its `state`. */
const FROM_ELSEWHERE = '/realms/saas-stack/broker/apple/endpoint';

const FOREIGN = [
  ['another site', { 'sec-fetch-site': 'cross-site', origin: 'https://example.org' }],
  ['another host of the same domain', { 'sec-fetch-site': 'same-site', origin: 'https://demo.example.com' }],
  ['another site, in a browser that sends only the origin', { 'sec-fetch-site': undefined, origin: 'https://example.org' }],
  ['a page without an origin', { 'sec-fetch-site': undefined, origin: 'null' }],
  ['another port', { 'sec-fetch-site': undefined, origin: 'https://auth.example.com:8443' }],
];

describe('a form', () => {
  let portal;
  let browser;
  before(async () => {
    portal = await startPortal({ backend: (call) => keycloakAnswers(call) || { data: { data: {} } } });
    browser = portal.browser();
    await browser.signIn();
  });
  after(() => portal.stop());

  it('covers the portal', () => {
    assert.ok(ROUTES.length > 35, `${ROUTES.length} routes`);
    assert.ok(ROUTES.includes(FROM_ELSEWHERE));
    assert.ok(ROUTES.every((path) => !path.includes(':')), ROUTES.join(' '));
  });

  for (const [who, headers] of FOREIGN) {
    it(`from ${who} is refused on every route, before anything is asked or done`, async () => {
      for (const path of ROUTES.filter((p) => p !== FROM_ELSEWHERE)) {
        portal.calls.length = 0;
        const res = await browser.post(path, {}, { headers });
        assert.equal(res.status, 403, path);
        assert.match(res.text, /did not come from this site/, path);
        assert.deepEqual(portal.calls.map((c) => c.path), [], path);
      }
    });
  }

  it('from the portal is accepted, whichever of the two headers says so', async () => {
    for (const headers of [
      { 'sec-fetch-site': 'same-origin' },
      { 'sec-fetch-site': 'same-origin', origin: 'null' },
      { 'sec-fetch-site': undefined, origin: 'https://auth.example.com' },
      { 'sec-fetch-site': undefined, origin: 'https://auth.example.com', host: 'portal.internal:3020' },
      { 'sec-fetch-site': undefined, origin: 'http://localhost:3020', host: 'localhost:3020' },
    ]) {
      const res = await browser.post('/apps/demo-app/toggle-hub', {}, { headers });
      assert.equal(res.status, 302, JSON.stringify(headers));
    }
  });

  it('that is sent again from the address bar is accepted', async () => {
    const res = await browser.post('/apps/demo-app/toggle-hub', {}, { headers: { 'sec-fetch-site': 'none' } });
    assert.equal(res.status, 302);
  });

  it('from Apple reaches Keycloak', async () => {
    const res = await browser.post(FROM_ELSEWHERE, { state: 's', code: 'c' }, { headers: { 'sec-fetch-site': 'cross-site', origin: 'https://appleid.apple.com' } });
    assert.equal(res.status, 303);
    assert.equal(res.location, `${FROM_ELSEWHERE}?state=s&code=c`);
  });

  it('is asked for with links from anywhere', async () => {
    for (const path of ['/dashboard', '/apps/demo-app']) {
      const res = await browser.get(path, { headers: { 'sec-fetch-site': 'cross-site' } });
      assert.equal(res.status, 200, path);
    }
  });
});
