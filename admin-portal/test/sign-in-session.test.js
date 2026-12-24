/**
 * The session a sign-in ends in is a new one: nobody knew its id before, and
 * nothing of whoever used the browser earlier is in it.
 */

const assert = require('node:assert/strict');
const { after, before, describe, it } = require('node:test');
const { startPortal, keycloakAnswers, OPERATOR } = require('./support/portal');

const COOKIE = '__Host-portal';

describe('the session after a sign-in', () => {
  let portal;
  before(async () => { portal = await startPortal({ backend: (call) => keycloakAnswers(call) || { data: { data: [], apps: [] } } }); });
  after(() => portal.stop());

  it('has an id of its own, and the one from before opens nothing', async () => {
    const browser = portal.browser();
    const login = await browser.get('/auth/login');
    const earlier = new Map(browser.cookies);
    assert.ok(earlier.has(COOKIE), [...earlier.keys()].join());

    const res = await browser.callback(new URL(login.location).searchParams.get('state'));
    assert.equal(res.location, '/dashboard');
    assert.notEqual(browser.cookies.get(COOKIE), earlier.get(COOKIE));
    assert.equal((await browser.get('/dashboard')).status, 200);

    const other = portal.browser();
    other.cookies = earlier;
    assert.equal((await other.get('/dashboard')).location, '/auth/login?next=%2Fdashboard');
  });

  it('still leads to the page that was asked for', async () => {
    assert.equal((await portal.browser().signIn('/apps?lang=de')).location, '/apps?lang=de');
  });

  it('holds nothing of the person who used the browser before', async () => {
    const browser = portal.browser();
    await browser.signIn();
    await browser.post('/settings/sign-in-policy'); // leaves a message for the next page
    browser.user = { sub: 'person-2', email: 'person@example.com', name: 'Pia Person', email_verified: true };
    assert.equal((await browser.signIn()).location, '/');
    assert.doesNotMatch((await browser.get('/dashboard')).text, new RegExp(`Sign-in policy|${OPERATOR.name}`));
    assert.equal((await browser.get('/apps')).status, 403);
  });

  it('goes on where another tab of the same browser was heading', async () => {
    const browser = portal.browser();
    const first = new URL((await browser.get('/auth/login?next=/apps')).location).searchParams.get('state');
    const second = new URL((await browser.get('/auth/login')).location).searchParams.get('state');
    assert.equal((await browser.callback(second)).status, 302);
    const late = await browser.callback(first);
    assert.equal(late.status, 302);
    assert.equal(late.location, '/dashboard');
  });

  it('is kept in a cookie that only this host can set', async () => {
    const res = await portal.browser().get('/auth/login');
    assert.equal(res.headers['set-cookie'].length, 1);
    const [pair, ...attributes] = res.headers['set-cookie'][0].split('; ');
    assert.ok(pair.startsWith(`${COOKIE}=`), pair);
    for (const attribute of ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax']) assert.ok(attributes.includes(attribute), attribute);
    assert.ok(!attributes.some((a) => a.startsWith('Domain')));
  });
});
