// The plan page's widget bundle comes from the portal's own origin, because
// the edge's CSP allows scripts from 'self' only.
//
//   node --test admin-portal/test/*.test.js   (part of `npm run test:unit`)

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');
const { registerWidgetsBundle, WIDGETS_BUNDLE_PATH } = require('../widgets-bundle');
const { planPage } = require('../plan');

function harness({ answers }) {
  let route;
  const app = { get: (p, handler) => { assert.equal(p, WIDGETS_BUNDLE_PATH); route = handler; } };
  let clock = 0;
  const fetched = [];
  registerWidgetsBundle(app, {
    paygateUrl: 'http://paygate:3001',
    now: () => clock,
    fetchImpl: async (url) => {
      fetched.push(url);
      const next = answers.shift();
      if (next instanceof Error) throw next;
      return { ok: next.status === 200, status: next.status, arrayBuffer: async () => Buffer.from(next.body) };
    },
  });
  const get = async () => {
    const res = { headers: {}, statusCode: 200, body: null };
    res.set = (k, v) => { res.headers[k.toLowerCase()] = v; return res; };
    res.status = (s) => { res.statusCode = s; return res; };
    res.send = (b) => { res.body = String(b); return res; };
    await route({}, res);
    return res;
  };
  return { get, fetched, tick: (ms) => { clock += ms; } };
}

describe("the widget bundle on the portal's origin", () => {
  it('is PayGate\'s own file, as JavaScript, fetched over the internal network', async () => {
    const { get, fetched } = harness({ answers: [{ status: 200, body: 'var SaasStack={};' }] });
    const res = await get();
    assert.equal(res.statusCode, 200);
    assert.equal(res.body, 'var SaasStack={};');
    assert.match(res.headers['content-type'], /^application\/javascript/);
    assert.deepEqual(fetched, ['http://paygate:3001/static/saas-stack-widgets.js']);
  });

  it('is kept for five minutes, and past that while PayGate cannot be reached', async () => {
    const { get, fetched, tick } = harness({ answers: [{ status: 200, body: 'v1' }, new Error('ECONNREFUSED'), { status: 200, body: 'v2' }] });
    assert.equal((await get()).body, 'v1');
    tick(60_000);
    assert.equal((await get()).body, 'v1');
    assert.equal(fetched.length, 1, 'cached');
    tick(5 * 60_000);
    assert.equal((await get()).body, 'v1', 'stale while PayGate is down');
    assert.equal((await get()).body, 'v2');
  });

  it('answers 502 when it never had a copy', async () => {
    const { get } = harness({ answers: [{ status: 404, body: '' }] });
    assert.equal((await get()).statusCode, 502);
  });

  it('is what the plan page loads, from its own origin', () => {
    const html = planPage({
      appId: 'demoapp', appName: 'Demo App', appDomain: 'demoapp.com', theme: {}, portalUrl: 'https://auth.example',
      paygateUrl: 'https://paygate.example', authGatewayUrl: 'https://gw.example', userToken: 't',
      checkoutConfig: { provider: 'stripe', publishableKey: 'pk_test_x' }, platformName: 'Stack', legalUrls: {},
    });
    assert.match(html, /<script src="\/static\/saas-stack-widgets\.js"><\/script>/);
    assert.doesNotMatch(html, /<script src="https:\/\/paygate\.example/);
  });

  it('is the only script the portal loads from anywhere but itself — there is none', () => {
    const portal = path.join(__dirname, '..');
    for (const file of fs.readdirSync(portal).filter((f) => f.endsWith('.js'))) {
      const src = fs.readFileSync(path.join(portal, file), 'utf8');
      assert.doesNotMatch(src, /<script[^>]*\bsrc="\$\{/, `${file} loads a script from a configured origin`);
    }
  });
});
