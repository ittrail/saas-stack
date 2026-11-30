// The order step: an app's buy and change buttons go straight to the order
// page for exactly that purchase, a first purchase and a change alike.
//
//   node --test admin-portal/test/*.test.js   (part of `npm run test:unit`)

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { startOrder } = require('../order-step');

const USER = { sub: '11111111-2222-4333-8444-555555555555', email: 'max@example.test' };
const PORTAL = 'https://auth.example';

function paygate(answers) {
  const calls = [];
  const api = async (method, path, body) => {
    calls.push({ method, path, body });
    const key = path.endsWith('/change-order') ? 'change' : 'checkout';
    return answers[key];
  };
  return { api, calls };
}

const order = (id) => ({ ok: true, status: 201, data: { data: { checkoutUrl: `${PORTAL}/order/${id}` } } });
const refused = (status, error, message = '') => ({ ok: false, status, data: { error, message } });

describe('the order step', () => {
  it('turns a first purchase into its checkout order', async () => {
    const { api, calls } = paygate({ checkout: order('o1') });
    const out = await startOrder({ paygateApi: api, portalUrl: PORTAL }, { appId: 'demoapp', user: USER, tier: 'plus', cycle: 'yearly', locale: 'de' });
    assert.deepEqual(out, { redirect: `${PORTAL}/order/o1` });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, `/api/v1/demoapp/users/${USER.sub}/checkout`);
    assert.deepEqual(calls[0].body, {
      tier: 'plus', interval: 'yearly', locale: 'de', customer_email: USER.email,
      success_url: `${PORTAL}/apps/demoapp/plan?checkout=success`, cancel_url: `${PORTAL}/apps/demoapp/plan?checkout=cancel`,
    });
  });

  it('turns a change for someone who pays already into a change order', async () => {
    const { api, calls } = paygate({ checkout: refused(409, 'already_subscribed'), change: order('o2') });
    const out = await startOrder({ paygateApi: api, portalUrl: PORTAL }, { appId: 'demoapp', user: USER, tier: 'alles', cycle: 'monthly' });
    assert.deepEqual(out, { redirect: `${PORTAL}/order/o2` });
    assert.equal(calls[1].path, `/api/v1/demoapp/users/${USER.sub}/change-order`);
    assert.deepEqual(calls[1].body, { tier: 'alles', interval: 'monthly' });
  });

  it('buys once through a checkout even for a subscriber — it ends the subscription there (S10)', async () => {
    const { api, calls } = paygate({ checkout: order('o3') });
    const out = await startOrder({ paygateApi: api, portalUrl: PORTAL }, { appId: 'demoapp', user: USER, tier: 'alles', cycle: 'once' });
    assert.deepEqual(out, { redirect: `${PORTAL}/order/o3` });
    assert.equal(calls[0].body.interval, 'once');
  });

  it('goes to the plan page for the plan the customer already has', async () => {
    const { api } = paygate({ checkout: refused(409, 'already_subscribed'), change: refused(409, 'ALREADY_ON_PLAN') });
    assert.deepEqual(await startOrder({ paygateApi: api, portalUrl: PORTAL }, { appId: 'demoapp', user: USER, tier: 'alles', cycle: 'yearly' }),
      { redirect: `${PORTAL}/apps/demoapp/plan` });
    const { api: entitled } = paygate({ checkout: refused(409, 'already_entitled') });
    assert.deepEqual(await startOrder({ paygateApi: entitled, portalUrl: PORTAL }, { appId: 'demoapp', user: USER, tier: 'alles', cycle: 'once' }),
      { redirect: `${PORTAL}/apps/demoapp/plan` });
  });

  it('leaves a change to the plan page where the stack has no order step for it', async () => {
    const { api } = paygate({ checkout: refused(409, 'already_subscribed'), change: refused(409, 'ORDER_STEP_UNAVAILABLE') });
    assert.deepEqual(await startOrder({ paygateApi: api, portalUrl: PORTAL }, { appId: 'demoapp', user: USER, tier: 'alles', cycle: 'yearly' }),
      { redirect: `${PORTAL}/apps/demoapp/plan?tier=alles&cycle=yearly` });
  });

  it('reports anything else as a failure, for the page to say so', async () => {
    const { api } = paygate({ checkout: refused(400, 'VALIDATION_ERROR', "Unknown tier 'x'") });
    const out = await startOrder({ paygateApi: api, portalUrl: PORTAL }, { appId: 'demoapp', user: USER, tier: 'x', cycle: 'monthly' });
    assert.equal(out.status, 400);
    assert.match(out.failed, /Unknown tier/);
  });
});
