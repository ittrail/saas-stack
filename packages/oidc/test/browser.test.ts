/**
 * A login belongs to the browser that began it.
 *
 * The callback is a link, and a link can be opened by somebody else. If it
 * finished there, that person would be working in the account of the one who
 * began the login. So every store holds a login for one browser.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { OidcClient } from '../src/client.js';
import { isOidcError } from '../src/errors.js';
import { cookieStore, MemoryTransactionStore } from '../src/store.js';
import type { LoginTransaction, TransactionStore } from '../src/types.js';
import { baseClaims, CLIENT_ID, fakeRealm, ISSUER, makeKeyPair, REDIRECT_URI, signJwt } from './helpers.js';

const SECRET = 'a-made-up-secret-of-32-characters';
const realmKey = makeKeyPair('realm-key-1');

/** A browser: a jar that keeps what `Set-Cookie` says, and a store for each request it makes. */
function browser(over: { secret?: string; secure?: boolean } = {}) {
  const jar = new Map<string, string>();
  const headers: string[] = [];
  const request = (): TransactionStore =>
    cookieStore({
      secret: SECRET,
      cookies: [['theme', 'dark'], ...jar].map(([name, value]) => `${name}=${value}`).join('; '),
      setCookie: (header) => {
        headers.push(header);
        const [pair] = header.split('; ');
        const at = pair!.indexOf('=');
        if (/; Max-Age=0(;|$)/.test(header)) jar.delete(pair!.slice(0, at));
        else jar.set(pair!.slice(0, at), pair!.slice(at + 1));
      },
      ...over,
    });
  return { jar, headers, request };
}

const login = (state: string, over: Partial<LoginTransaction> = {}): LoginTransaction => ({
  state, nonce: 'n', codeVerifier: 'v', createdAt: Date.now(), ...over,
});
/** A state as this package mints them: 32 random bytes, base64url. */
const state = (letter: string): string => letter.repeat(43);

async function finishes(begin: TransactionStore, finish: () => TransactionStore) {
  const realm = fakeRealm({ keys: [realmKey.jwk] });
  const client = new OidcClient({ issuer: ISSUER, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, fetch: realm.fetch });
  const req = await client.createAuthorizationRequest(begin, { returnTo: '/invoices' });
  realm.tokenResponse = { status: 200, body: { access_token: 'at', id_token: signJwt(realmKey.privateKey, baseClaims({ nonce: req.nonce })) } };
  const callback = () => client.handleCallback(finish(), { code: 'the-code', state: req.state });
  return { callback, realm };
}

const refused = (err: unknown): boolean => isOidcError(err) && err.code === 'invalid_state';

test('with a cookie, a login ends in the browser that began it, once', async () => {
  const mine = browser();
  const { callback, realm } = await finishes(mine.request(), mine.request);
  const result = await callback();
  assert.equal(result.user.sub, 'user-123');
  assert.equal(result.transaction.returnTo, '/invoices');
  assert.equal(mine.jar.size, 0, 'nothing of the login is left');
  await assert.rejects(callback, refused);
  assert.equal(realm.tokenRequests.length, 1);
});

test('with a cookie, the callback of a login finds nothing in another browser', async () => {
  const mine = browser();
  const other = browser();
  await other.request().put(state('o'), login(state('o')));
  const { callback, realm } = await finishes(mine.request(), other.request);
  await assert.rejects(callback, refused);
  assert.equal(realm.tokenRequests.length, 0, 'the code is not even redeemed');
  assert.equal(mine.jar.size, 1, 'and the login goes on where it began');
});

test('with the memory store, the callback of a login finds nothing in another browser', async () => {
  const store = new MemoryTransactionStore();
  const { callback, realm } = await finishes(store.forBrowser('session-1'), () => store.forBrowser('session-2'));
  await assert.rejects(callback, refused);
  assert.equal(realm.tokenRequests.length, 0);

  const own = await finishes(store.forBrowser('session-1'), () => store.forBrowser('session-1'));
  assert.equal((await own.callback()).user.sub, 'user-123');
});

test('the memory store holds no login without knowing the browser', async () => {
  const store = new MemoryTransactionStore();
  for (const id of ['', undefined, null]) assert.throws(() => store.forBrowser(id as string), TypeError);
  const client = new OidcClient({ issuer: ISSUER, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, fetch: fakeRealm({ keys: [] }).fetch });
  await assert.rejects(client.createAuthorizationRequest(store as unknown as TransactionStore), /forBrowser/);
});

test('the login cookie is for this host only, short-lived and out of reach of scripts', async () => {
  const mine = browser();
  await mine.request().put(state('a'), login(state('a')));
  const [name] = [...mine.jar.keys()];
  assert.match(name!, /^__Host-/, 'no other host of the domain can set it');
  const attributes = mine.headers[0]!.split('; ').slice(1);
  assert.deepEqual(attributes.filter((a) => !a.startsWith('Max-Age=')).sort(), ['HttpOnly', 'Path=/', 'SameSite=Lax', 'Secure']);
  const maxAge = Number(attributes.find((a) => a.startsWith('Max-Age='))!.slice('Max-Age='.length));
  assert.ok(maxAge > 0 && maxAge <= 600, String(maxAge));

  const plain = browser({ secure: false });
  await plain.request().put(state('a'), login(state('a')));
  assert.doesNotMatch(plain.headers[0]!, /__Host-|Secure/, 'a browser would drop either over plain http');
});

test('a login cookie that this app did not write is no login', async () => {
  const mine = browser();
  await mine.request().put(state('a'), login(state('a')));
  const [[name, value]] = [...mine.jar] as [[string, string]];
  const taken = async (cookie: string, secret = SECRET, s = state('a')) =>
    cookieStore({ secret, cookies: `${name}=${cookie}`, setCookie: () => {} }).take(s);

  assert.equal((await taken(value))?.state, state('a'));
  const [payload, mac] = value.split('.') as [string, string];
  const forged = Buffer.from(JSON.stringify(login(state('a'), { returnTo: '/admin' }))).toString('base64url');
  for (const cookie of [`${forged}.${mac}`, payload, `${payload}.`, `${payload}.${mac}x`, `.${mac}`, '', '.', 'x']) {
    assert.equal(await taken(cookie), undefined, cookie);
  }
  assert.equal(await taken(value, 'another-secret-of-more-than-32-chars'), undefined);
  // The same cookie name, for a state that only begins alike.
  assert.equal(await taken(value, SECRET, `${state('a').slice(0, -1)}b`), undefined);
});

test('an abandoned login ends after ten minutes, also when the browser keeps the cookie', async () => {
  const mine = browser();
  await mine.request().put(state('a'), login(state('a'), { createdAt: Date.now() - 9 * 60 * 1000 }));
  assert.equal((await mine.request().take(state('a')))?.state, state('a'));

  const late = browser();
  await late.request().put(state('a'), login(state('a'), { createdAt: Date.now() - 11 * 60 * 1000 }));
  late.jar.set(late.headers[0]!.split('=')[0]!, late.headers[0]!.split('; ')[0]!.split('=')[1]!);
  assert.equal(await late.request().take(state('a')), undefined);
});

test('logins of several tabs fit side by side, and stay small', async () => {
  const mine = browser();
  for (const [i, letter] of [...'abcde'].entries()) {
    await mine.request().put(state(letter), login(state(letter), { createdAt: Date.now() - (10 - i), returnTo: `/${'\u00e4'.repeat(2000)}` }));
  }
  assert.equal(mine.jar.size, 3, 'the newest three');
  assert.ok([...mine.jar].join('').length < 8192, 'well within what a server takes as headers');
  assert.equal(await mine.request().take(state('a')), undefined);
  const newest = await mine.request().take(state('e'));
  assert.equal(newest?.state, state('e'));
  assert.equal(newest?.returnTo, undefined, 'a path too long for a cookie is left out, the login still works');
  assert.equal((await mine.request().take(state('d')))?.state, state('d'));
});

test('a state from the outside never reaches a header', async () => {
  const mine = browser();
  for (const s of ['x', `${state('a').slice(1)};`, `${state('a')}\r\nSet-Cookie: a=b`, '', '__proto__']) {
    assert.equal(await mine.request().take(s), undefined);
  }
  assert.deepEqual(mine.headers, []);
});

test('the cookie store wants a real secret', () => {
  for (const secret of ['', 'changeme', undefined, null]) {
    assert.throws(() => cookieStore({ secret: secret as string, cookies: '', setCookie: () => {} }), /32 characters/);
  }
});
