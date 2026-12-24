/**
 * One visitor cannot use up what the portal needs for everybody else.
 */

const assert = require('node:assert/strict');
const { after, before, beforeEach, describe, it } = require('node:test');
const { startPortal, keycloakAnswers } = require('./support/portal');
const { createRateLimiter, visitorKey } = require('../visitor-limit');

const from = (ip) => ({ 'x-forwarded-for': `${ip}, 172.18.0.4` });

describe('the public pages', () => {
  let portal;
  let answer;
  let appStatus = 200;
  let attributes = {};
  before(async () => {
    portal = await startPortal({
      backend: (call) => answer
        || keycloakAnswers(call, { attributes })
        || { status: call.service === 'platform' ? appStatus : 200, data: { data: {}, attributes, appId: 'demo-app', displayName: 'Demo', status: 'active' } },
    });
  });
  after(() => portal.stop());
  beforeEach(() => { answer = undefined; });

  for (const [n, path] of ['/apps/demo-app/cancel', '/order/order-1', '/branding/demo-app-app', '/auth/login'].entries()) {
    it(`stop asking the services for a visitor who floods ${path}, and only for that one`, async () => {
      const busy = portal.browser(undefined, from(`203.0.113.${n}`));
      let served = 0;
      while ((await busy.get(path)).status !== 429) {
        served += 1;
        assert.ok(served <= 300, 'refused at some point');
      }
      assert.equal(served, 300);
      portal.calls.length = 0;
      const refused = await busy.get(path);
      assert.equal(refused.status, 429);
      assert.equal(refused.headers['retry-after'], '60');
      assert.equal((await busy.post(path)).status, 429);
      assert.deepEqual(portal.calls, []);
      assert.ok((await portal.browser(undefined, from('198.51.100.7')).get(path)).status < 400);
    });
  }

  it('leave the health check alone', async () => {
    const probe = portal.browser(undefined, from('203.0.113.99'));
    for (let i = 0; i < 301; i += 1) await probe.get('/health');
    assert.equal((await probe.get('/health')).status, 200);
  });

  it('say "try again" when a service does not answer, not "there is no such thing"', async () => {
    const visitor = portal.browser(undefined, from('203.0.113.100'));
    for (const status of [429, 500, 503]) {
      answer = { status, data: { error: 'x' } };
      for (const path of ['/apps/demo-app/cancel?lang=en', '/order/order-1?lang=en']) {
        const res = await visitor.get(path);
        assert.equal(res.status, 503, `${path} on ${status}`);
        assert.match(res.text, /try again/i);
        assert.equal((await visitor.post(path)).status, 503);
      }
    }
    answer = undefined;
    await visitor.signIn();
    attributes = { 'app_access_demo-app': ['1'] };
    appStatus = 503;
    assert.equal((await visitor.get('/apps/demo-app/plan')).status, 503);
    appStatus = 404;
    assert.equal((await visitor.get('/apps/demo-app/plan')).status, 404);
    answer = { status: 503, data: { error: 'x' } };
    const billing = await visitor.post('/apps/demo-app/billing-portal');
    assert.equal(billing.status, 503);
    assert.match(billing.text, /try again/i);
    answer = { status: 404, data: { error: 'NOT_FOUND' } };
    assert.equal((await visitor.get('/apps/demo-app/cancel?lang=en')).status, 404);
    assert.equal((await visitor.get('/order/order-1?lang=en')).status, 404);
  });
});

describe('the limiter', () => {
  it('forgets the key that was used longest ago when there are too many, and no other', () => {
    const allow = createRateLimiter(1, 60_000, 3);
    for (const key of ['a', 'b', 'c']) assert.equal(allow(key, 0), true);
    assert.equal(allow('a', 1), false); // used again
    assert.equal(allow('d', 2), true);
    assert.equal(allow('a', 3), false);
    assert.equal(allow('c', 3), false);
    assert.equal(allow('b', 3), true);
  });

  it('counts an IPv6 connection as one visitor', () => {
    const key = (ip) => visitorKey({ headers: { 'x-forwarded-for': ip } });
    assert.equal(key('2001:db8:1:2::1'), key('2001:db8:1:2:ffff:ffff:ffff:ffff'));
    assert.equal(key('2001:db8:1:2::1'), key('2001:0DB8:0001:0002:0:0:0:9'));
    assert.notEqual(key('2001:db8:1:2::1'), key('2001:db8:1:3::1'));
    assert.equal(key('2001:db8::1'), '2001:db8:0:0::/64');
    assert.equal(key('::ffff:203.0.113.9'), '203.0.113.9');
    assert.equal(key('203.0.113.9'), '203.0.113.9');
  });
});
