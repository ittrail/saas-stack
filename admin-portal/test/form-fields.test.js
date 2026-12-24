/**
 * Every form of the portal copes with a request that no page of its sends: one
 * without fields, and one with every field twice.
 */

const assert = require('node:assert/strict');
const { after, before, describe, it } = require('node:test');
const { startPortal, keycloakAnswers } = require('./support/portal');
const { app } = require('../server');

const FIELDS = [
  'appId', 'tier', 'billing_cycle', 'effective', 'label', 'password', 'reason', 'amount', 'credit_type_id', 'expires_at', 'registrationAllowed',
  'verifyEmail', 'host', 'port', 'from', 'user', 'auth', 'encryption', 'clientId', 'clientSecret', 'name', 'app_id', 'display_name', 'scopes',
  'confirm', 'lang', 'token', 'cluster_id', 'email', 'kind', 'evenIfSuspended',
];
const TWICE = FIELDS.flatMap((name) => [`${name}=demo-app`, `${name}=demo-app`]).join('&');
const posts = app.router.stack.filter((layer) => layer.route?.methods.post).map((layer) => layer.route.path);
const values = { appId: 'demo-app', userId: 'person-1', keyId: 'key-1', rootId: 'root-1', orderId: 'order-1', alias: 'google', action: 'cancel', doc: 'terms' };

describe('a form', () => {
  let portal;
  const failed = [];
  before(async () => {
    portal = await startPortal({
      backend: (call) => keycloakAnswers(call)
        || (call.path === '/internal/users' && { data: { data: [] } })
        || { data: { appId: 'demo-app', displayName: 'Demo', status: 'active', apps: [], data: { id: 'x', apps: [], appId: 'demo-app' } } },
    });
  });
  after(() => portal.stop());

  async function send(options, body) {
    for (const path of posts) {
      const browser = portal.browser();
      await browser.signIn();
      const url = path.replace(/:(\w+)/g, (_, name) => values[name] || 'x');
      const res = await browser.request('POST', url, {
        headers: { origin: 'https://auth.example.com', 'sec-fetch-site': 'same-origin', ...options }, body,
      });
      if (res.status === 500 || /Cannot read prop|is not a function| at .*\.js:/.test(res.text)) failed.push(`${url}: ${res.status}`);
    }
    assert.ok(posts.length > 30);
    assert.deepEqual(failed.splice(0), []);
  }

  it('without fields is answered', () => send({}, undefined));
  it('with every field twice is answered', () => send({}, new URLSearchParams(TWICE)));

  it('that is searched with a field twice is answered', async () => {
    const browser = portal.browser();
    await browser.signIn();
    for (const path of ['/users?q=a&q=b&app=a&app=b&enabled=true&enabled=true', '/settings?root_id=a&root_id=b', '/apps?root_id=a&root_id=b']) {
      assert.equal((await browser.get(path)).status, 200, path);
    }
  });
});
