/**
 * Sessions that nobody will come back to do not stay in the process.
 */

const assert = require('node:assert/strict');
const { after, before, describe, it } = require('node:test');
const { promisify } = require('node:util');
const { startPortal, keycloakAnswers } = require('./support/portal');
const { SessionStore } = require('../session-store');
const { sessions } = require('../server');

const MINUTE = 60_000;

function storeAt(options) {
  const clock = { now: Date.UTC(2026, 0, 1) };
  const store = new SessionStore({ ...options, now: () => clock.now });
  const session = (fields, hours = 24) => ({ cookie: { expires: new Date(clock.now + hours * 60 * MINUTE).toISOString() }, ...fields });
  return {
    clock, store, session,
    get: promisify(store.get.bind(store)), set: promisify(store.set.bind(store)), touch: promisify(store.touch.bind(store)), destroy: promisify(store.destroy.bind(store)),
  };
}

describe('the sessions of visitors who have not signed in', () => {
  it('are kept long enough for a sign-in, and not longer', async () => {
    const { clock, store, session, get, set, touch } = storeAt();
    await set('a', session({ oidcTx: {} }));
    clock.now += 10 * MINUTE;
    assert.deepEqual((await get('a')).oidcTx, {});
    await touch('a', session({}));
    clock.now += 6 * MINUTE;
    assert.equal(await get('a'), undefined);
    assert.equal(store.size, 0);
  });

  it('are only so many, and the oldest goes first', async () => {
    const { store, session, get, set } = storeAt({ maxWaiting: 3 });
    await set('signed-in', session({ user: { sub: 'u' } }));
    for (const id of ['a', 'b', 'c']) await set(id, session({ n: 1 }));
    await set('a', session({ n: 2 })); // in use again, so no longer the oldest
    await set('d', session({ n: 1 }));
    assert.equal(await get('b'), undefined);
    for (const id of ['a', 'c', 'd', 'signed-in']) assert.ok(await get(id), id);
    assert.equal(store.size, 4);
  });
});

describe('a visitor who starts one sign-in after the other', () => {
  it('puts nobody else\'s sign-in out', async () => {
    const { store, session, get, set, destroy } = storeAt({ maxWaiting: 100, maxPerVisitor: 3 });
    await set('other', session({ visitor: '198.51.100.7' }));
    await set('nobody', session({ n: 1 }));
    for (let i = 0; i < 500; i += 1) await set(`busy-${i}`, session({ visitor: '203.0.113.9' }));
    assert.equal(store.size, 5);
    assert.ok(await get('other'));
    assert.ok(await get('nobody'));
    assert.equal(await get('busy-496'), undefined);
    for (const id of ['busy-497', 'busy-498', 'busy-499']) assert.ok(await get(id), id);
    await set('busy-497', session({ user: { sub: 'u' } }));
    await destroy('busy-498');
    await set('busy-500', session({ visitor: '203.0.113.9' }));
    assert.ok(await get('busy-499'), 'only what still waits is counted');
  });

  it('is told apart by the address the sign-in came from', async () => {
    const portal = await startPortal({ backend: keycloakAnswers });
    try {
      const first = portal.browser(undefined, { 'x-forwarded-for': '198.51.100.8' });
      const login = await first.get('/auth/login');
      for (let i = 0; i < 110; i += 1) await portal.browser(undefined, { 'x-forwarded-for': '203.0.113.10' }).get('/auth/login');
      const mine = [...sessions.waiting.values()].map((entry) => JSON.parse(entry.json).visitor);
      assert.equal(mine.filter((v) => v === '203.0.113.10').length, 100);
      assert.equal((await first.callback(new URL(login.location).searchParams.get('state'))).status, 302);
    } finally {
      await portal.stop();
    }
  });
});

describe('the session of a person who is signed in', () => {
  it('lasts as long as its cookie, from the last page on', async () => {
    const { clock, session, get, set, touch } = storeAt();
    await set('a', session({ user: { sub: 'u' } }));
    clock.now += 23 * 60 * MINUTE;
    await touch('a', session({}));
    clock.now += 23 * 60 * MINUTE;
    assert.equal((await get('a')).user.sub, 'u');
    clock.now += 60 * MINUTE;
    assert.equal(await get('a'), undefined);
  });

  it('is dropped when it has run out, asked for or not', async () => {
    const { clock, store, session, set } = storeAt();
    for (let i = 0; i < 10; i += 1) await set(`old-${i}`, session({ user: { sub: 'u' } }));
    clock.now += 25 * 60 * MINUTE;
    await set('new', session({ user: { sub: 'u' } }));
    assert.equal(store.size, 1);
  });

  it('takes the place of the one before the sign-in, and ends with the sign-out', async () => {
    const { store, session, get, set, destroy } = storeAt();
    await set('a', session({ oidcTx: {} }));
    await set('a', session({ user: { sub: 'u' } }));
    assert.equal(store.size, 1);
    await destroy('a');
    assert.equal(await get('a'), undefined);
    assert.equal(store.size, 0);
  });
});

describe('the portal', () => {
  let portal;
  before(async () => { portal = await startPortal({ backend: keycloakAnswers }); });
  after(() => portal.stop());

  it('keeps its sessions there, and none for a page that needs none', async () => {
    const size = sessions.size;
    await portal.browser().get('/');
    await portal.browser().get('/legal/terms');
    assert.equal(sessions.size, size);
    const browser = portal.browser();
    await browser.signIn();
    assert.equal(sessions.size, size + 1);
    await browser.get('/auth/logout');
    assert.equal(sessions.size, size);
  });
});
