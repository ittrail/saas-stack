/**
 * The checks a hand-rolled implementation skips.
 *
 * Both of this repo's hand-rolled flows validated `state` and stopped there:
 * the ID token was base64-decoded and believed. Every rejection below is one
 * that neither of them could have made.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { OidcClient } from '../src/client.js';
import { OidcError, isOidcError } from '../src/errors.js';
import { MemoryTransactionStore, objectStore } from '../src/store.js';
import { appAccess, hasAppAccess, isExpiring, readUser } from '../src/claims.js';
import { accountUrl, cancelUrl, deleteAccountUrl, planUrl, safeReturnTo } from '../src/urls.js';
import type { IdTokenClaims, Jwk, LoginTransaction } from '../src/types.js';
import { baseClaims, CLIENT_ID, fakeRealm, ISSUER, makeKeyPair, metadata, REDIRECT_URI, signJwt } from './helpers.js';

const realmKey = makeKeyPair('realm-key-1');
const attackerKey = makeKeyPair('realm-key-1'); // SAME kid — a wrong key, honestly labelled

function newClient(over: Partial<ConstructorParameters<typeof OidcClient>[0]> = {}, keys: Jwk[] = [realmKey.jwk]) {
  const realm = fakeRealm({ keys });
  const client = new OidcClient({
    issuer: ISSUER,
    clientId: CLIENT_ID,
    clientSecret: 'a-confidential-client-secret',
    redirectUri: REDIRECT_URI,
    fetch: realm.fetch,
    ...over,
  });
  return { client, realm };
}

/** Drive a full sign-in, letting a test bend any part of it. */
async function signIn(opts: {
  claimsOver?: Record<string, unknown>;
  signWith?: import('node:crypto').KeyObject;
  header?: Record<string, unknown>;
  tamperState?: (state: string) => string;
  clientOver?: Partial<ConstructorParameters<typeof OidcClient>[0]>;
  keys?: Jwk[];
} = {}) {
  const { client, realm } = newClient(opts.clientOver, opts.keys ?? [realmKey.jwk]);
  const store = new MemoryTransactionStore().forBrowser('this-one');
  const req = await client.createAuthorizationRequest(store);

  const claims = baseClaims({ nonce: req.nonce, ...opts.claimsOver });
  const idToken = signJwt(opts.signWith ?? realmKey.privateKey, claims, opts.header);
  realm.tokenResponse = {
    status: 200,
    body: { access_token: 'at', refresh_token: 'rt', id_token: idToken, token_type: 'Bearer', expires_in: 300 },
  };

  const state = opts.tamperState ? opts.tamperState(req.state) : req.state;
  return { client, realm, store, req, promise: client.handleCallback(store, { code: 'the-code', state }) };
}

async function rejects(promise: Promise<unknown>, code: string): Promise<OidcError> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  assert.ok(err, `expected a rejection with code \`${code}\`, but it resolved`);
  assert.ok(isOidcError(err), `expected an OidcError, got ${String(err)}`);
  assert.equal(err.code, code, `expected code \`${code}\`, got \`${err.code}\`: ${err.message}`);
  return err;
}

// ── The happy path, so the rejections mean something ────────────────────────

test('a correct sign-in returns validated claims and the session-shaped user', async () => {
  const { promise } = await signIn();
  const result = await promise;
  assert.equal(result.claims.sub, 'user-123');
  assert.equal(result.user.email, 'someone@example.test');
  assert.equal(result.user.email_verified, true);
  assert.equal(result.user.preferred_username, 'someone');
  assert.equal(result.tokens.access_token, 'at');
});

test('the authorization URL carries state, nonce and an S256 PKCE challenge', async () => {
  const { client } = newClient();
  const store = new MemoryTransactionStore().forBrowser('this-one');
  const req = await client.createAuthorizationRequest(store, { returnTo: '/dashboard' });
  const url = new URL(req.url);

  assert.equal(url.origin + url.pathname, metadata.authorization_endpoint);
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('client_id'), CLIENT_ID);
  assert.equal(url.searchParams.get('redirect_uri'), REDIRECT_URI);
  assert.equal(url.searchParams.get('state'), req.state);
  assert.equal(url.searchParams.get('nonce'), req.nonce);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');

  // The challenge is the S256 of the verifier — and the verifier itself never
  // appears in the URL.
  const expected = createHash('sha256').update(req.transaction.codeVerifier, 'ascii').digest().toString('base64url');
  assert.equal(url.searchParams.get('code_challenge'), expected);
  assert.ok(!req.url.includes(req.transaction.codeVerifier));
  assert.ok(req.transaction.codeVerifier.length >= 43 && req.transaction.codeVerifier.length <= 128);
  assert.equal(req.transaction.returnTo, '/dashboard');
});

test('the code exchange sends the PKCE verifier and the client secret', async () => {
  const { realm, promise } = await signIn();
  await promise;
  assert.equal(realm.tokenRequests.length, 1);
  const body = realm.tokenRequests[0]!;
  assert.equal(body.get('grant_type'), 'authorization_code');
  assert.equal(body.get('code'), 'the-code');
  assert.equal(body.get('redirect_uri'), REDIRECT_URI);
  assert.equal(body.get('client_secret'), 'a-confidential-client-secret');
  assert.ok(body.get('code_verifier'), 'the exchange must carry code_verifier');
});

// ── The five that matter ────────────────────────────────────────────────────

test('a tampered `state` is rejected', async () => {
  const { promise } = await signIn({ tamperState: (s) => `${s.slice(0, -1)}${s.endsWith('A') ? 'B' : 'A'}` });
  await rejects(promise, 'invalid_state');
});

test('a `state` from another browser is rejected, and a missing one too', async () => {
  const { client } = newClient();
  const store = new MemoryTransactionStore().forBrowser('this-one');
  await client.createAuthorizationRequest(store);
  await rejects(client.handleCallback(store, { code: 'c', state: 'a-state-nobody-issued' }), 'invalid_state');
  await rejects(client.handleCallback(store, { code: 'c' }), 'invalid_state');
});

test('a `state` cannot be replayed — the transaction is one-shot', async () => {
  const { client, realm } = newClient();
  const store = new MemoryTransactionStore().forBrowser('this-one');
  const req = await client.createAuthorizationRequest(store);
  const idToken = signJwt(realmKey.privateKey, baseClaims({ nonce: req.nonce }));
  realm.tokenResponse = { status: 200, body: { access_token: 'at', id_token: idToken } };

  await client.handleCallback(store, { code: 'c', state: req.state });
  await rejects(client.handleCallback(store, { code: 'c', state: req.state }), 'invalid_state');
});

test('a wrong `nonce` is rejected', async () => {
  const { promise } = await signIn({ claimsOver: { nonce: 'a-nonce-from-some-other-login' } });
  await rejects(promise, 'invalid_nonce');
});

test('an ID token with NO nonce is rejected when one was issued', async () => {
  const { promise } = await signIn({ claimsOver: { nonce: undefined } });
  await rejects(promise, 'invalid_nonce');
});

test('an ID token signed by the wrong key is rejected', async () => {
  // Same `kid`, same algorithm, same claims — only the private key differs.
  // A base64-decode "validation" accepts this without noticing.
  const { promise } = await signIn({ signWith: attackerKey.privateKey });
  await rejects(promise, 'invalid_signature');
});

test('an ID token naming a key the realm does not have is rejected', async () => {
  const { promise } = await signIn({ signWith: attackerKey.privateKey, header: { kid: 'a-key-from-nowhere' } });
  await rejects(promise, 'unknown_signing_key');
});

test('an expired ID token is rejected', async () => {
  const now = Math.floor(Date.now() / 1000);
  // Beyond the default 60s tolerance, so this is expiry and not clock skew.
  const { promise } = await signIn({ claimsOver: { exp: now - 3600, iat: now - 7200 } });
  await rejects(promise, 'token_expired');
});

test('an ID token for a different `aud` is rejected', async () => {
  const { promise } = await signIn({ claimsOver: { aud: 'some-other-app' } });
  await rejects(promise, 'invalid_audience');
});

test('an ID token with several audiences needs `azp` to name this client', async () => {
  await rejects((await signIn({ claimsOver: { aud: [CLIENT_ID, 'account'], azp: 'some-other-app' } })).promise, 'invalid_audience');
  // The same token with the right `azp` is fine.
  const ok = await (await signIn({ claimsOver: { aud: [CLIENT_ID, 'account'], azp: CLIENT_ID } })).promise;
  assert.equal(ok.claims.sub, 'user-123');
});

// ── The rest of the validation ──────────────────────────────────────────────

test('an ID token from another issuer is rejected', async () => {
  const { promise } = await signIn({ claimsOver: { iss: 'https://auth.evil.example/realms/saas-stack' } });
  await rejects(promise, 'invalid_issuer');
});

test('`alg: none` is rejected', async () => {
  const { client, realm } = newClient();
  const store = new MemoryTransactionStore().forBrowser('this-one');
  const req = await client.createAuthorizationRequest(store);
  const h = Buffer.from(JSON.stringify({ alg: 'none', kid: 'realm-key-1' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(baseClaims({ nonce: req.nonce }))).toString('base64url');
  realm.tokenResponse = { status: 200, body: { access_token: 'at', id_token: `${h}.${p}.` } };
  // No RSA key matches `alg: none`, so it never reaches the verifier at all.
  await rejects(client.handleCallback(store, { code: 'c', state: req.state }), 'unknown_signing_key');
});

test('an HS256 token forged with the client secret is rejected', async () => {
  // The classic confusion attack: sign with the shared secret and hope the
  // relying party feeds it to an HMAC verifier.
  const { client, realm } = newClient();
  const store = new MemoryTransactionStore().forBrowser('this-one');
  const req = await client.createAuthorizationRequest(store);
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', kid: 'realm-key-1' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(baseClaims({ nonce: req.nonce }))).toString('base64url');
  const sig = createHash('sha256').update('whatever').digest('base64url');
  realm.tokenResponse = { status: 200, body: { access_token: 'at', id_token: `${h}.${p}.${sig}` } };
  await rejects(client.handleCallback(store, { code: 'c', state: req.state }), 'unknown_signing_key');
});

test('a token response with no id_token is rejected', async () => {
  const { client, realm } = newClient();
  const store = new MemoryTransactionStore().forBrowser('this-one');
  const req = await client.createAuthorizationRequest(store);
  realm.tokenResponse = { status: 200, body: { access_token: 'at' } };
  await rejects(client.handleCallback(store, { code: 'c', state: req.state }), 'invalid_id_token');
});

test('a refused token exchange carries the OAuth error through', async () => {
  const { client, realm } = newClient();
  const store = new MemoryTransactionStore().forBrowser('this-one');
  const req = await client.createAuthorizationRequest(store);
  realm.tokenResponse = {
    status: 403,
    body: { error: 'access_denied', error_description: 'Registration is currently closed for this application' },
  };
  const err = await rejects(client.handleCallback(store, { code: 'c', state: req.state }), 'token_request_failed');
  assert.equal(err.status, 403);
  assert.equal(err.oauthError, 'access_denied');
  assert.match(err.oauthErrorDescription ?? '', /Registration is currently closed/);
});

test('an `error=` on the redirect is surfaced, and leaves the login for the callback that carries the code', async () => {
  // A verification mail continues a login in a second tab; Keycloak then sends
  // the first tab back with an error and the second one with the code.
  const { client, realm } = newClient();
  const store = new MemoryTransactionStore().forBrowser('this-one');
  const req = await client.createAuthorizationRequest(store);
  const err = await rejects(
    client.handleCallback(store, { state: req.state, error: 'temporarily_unavailable', error_description: 'authentication_expired' }),
    'authorization_error',
  );
  assert.equal(err.oauthError, 'temporarily_unavailable');
  realm.tokenResponse = { status: 200, body: { access_token: 'at', id_token: signJwt(realmKey.privateKey, baseClaims({ nonce: req.nonce })) } };
  const done = await client.handleCallback(store, { code: 'c', state: req.state });
  assert.equal(done.tokens.access_token, 'at');
  // ...and the code is still one-shot.
  await rejects(client.handleCallback(store, { code: 'c', state: req.state }), 'invalid_state');
});

test('an `error=` that belongs to no login here says `invalid_state`, and none of its words', async () => {
  const { client } = newClient();
  const store = new MemoryTransactionStore().forBrowser('this-one');
  const req = await client.createAuthorizationRequest(store);
  const err = await rejects(
    client.handleCallback(store, { state: 'nobody-issued-this', error: 'access_denied', error_description: 'Call 555-0100' }),
    'invalid_state',
  );
  assert.equal(err.oauthError, undefined);
  assert.equal(err.oauthErrorDescription, undefined);
  assert.doesNotMatch(err.message, /access_denied|555/);
  // The login that is in flight goes on.
  await rejects(client.handleCallback(store, { state: req.state, error: 'access_denied' }), 'authorization_error');
});

// ── Where the user goes after the sign-in ───────────────────────────────────

/** Paths of the app; the same list stands in every SDK's tests. */
const HERE = ['/', '/dashboard', '/a/b?x=1&next=https%3A%2F%2Fexample.org#top', '/search?q=a b', '/x//y', '/k\u00e4se'];
/** Read as a browser reads an address, each of these is or may become another site. */
const ELSEWHERE = [
  '', 'dashboard', 'example.org', 'https://example.org/', '//example.org/', '/\\example.org/', '/\\/example.org/',
  '\\\\example.org/', '/a\\b', '/\t/example.org/', '\t//example.org/', '/\n/example.org/', '/\r\n/example.org/',
  '/\u0000/example.org/', '/\u0085/example.org/', ' //example.org/', '/dashboard\n', '/%2F/example.org/', '/%2fexample.org/',
  '/%5Cexample.org/', 'javascript:alert(1)', 'https://app.test.local.example.org/', 'https://app.test.local@example.org/',
  'https://app.test.local//example.org/', 'https://app.test.local/\\example.org/', `/${'x'.repeat(2048)}`,
];

test('`returnTo` comes back as a path of this app, whatever the login was started with', async () => {
  const { client, realm } = newClient();
  const comesBack = async (returnTo?: string) => {
    const session = {};
    const req = await client.createAuthorizationRequest(objectStore(session), { returnTo });
    realm.tokenResponse = { status: 200, body: { access_token: 'at', id_token: signJwt(realmKey.privateKey, baseClaims({ nonce: req.nonce })) } };
    return (await client.handleCallback(objectStore(session), { code: 'c', state: req.state })).transaction.returnTo;
  };
  for (const path of HERE) assert.equal(await comesBack(path), path);
  for (const other of ELSEWHERE) assert.equal(await comesBack(other), '/', JSON.stringify(other));
  assert.equal(await comesBack('https://app.test.local/settings?tab=2'), '/settings?tab=2', "the app's own origin is its path");
  assert.equal(await comesBack(undefined), undefined);
});

test('safeReturnTo knows a path of the app from everything else', () => {
  for (const path of HERE) assert.equal(safeReturnTo(path), path);
  for (const other of [...ELSEWHERE, undefined, null, 1, ['/x'], 'https://app.test.local/x']) assert.equal(safeReturnTo(other), '/');
});

// ── Discovery ───────────────────────────────────────────────────────────────

test('discovery is fetched once and cached, and so is the key set', async () => {
  const { client, realm } = newClient();
  const store = new MemoryTransactionStore().forBrowser('this-one');
  await client.createAuthorizationRequest(store);
  await client.createAuthorizationRequest(store);
  await client.metadata();
  assert.equal(realm.jwksFetches, 0, 'no ID token yet, so no key set is needed');

  const req = await client.createAuthorizationRequest(store);
  realm.tokenResponse = {
    status: 200,
    body: { access_token: 'at', id_token: signJwt(realmKey.privateKey, baseClaims({ nonce: req.nonce })) },
  };
  await client.handleCallback(store, { code: 'c', state: req.state });
  assert.equal(realm.jwksFetches, 1);

  const req2 = await client.createAuthorizationRequest(store);
  realm.tokenResponse = {
    status: 200,
    body: { access_token: 'at', id_token: signJwt(realmKey.privateKey, baseClaims({ nonce: req2.nonce })) },
  };
  await client.handleCallback(store, { code: 'c', state: req2.state });
  assert.equal(realm.jwksFetches, 1, 'the second sign-in reuses the cached key set');
});

test('discoveryUrl takes a realm base or a full well-known URL, like the Go and .NET SDKs', async () => {
  const realm = fakeRealm({ keys: [realmKey.jwk] });
  const asked: string[] = [];
  const spy = (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    asked.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    return realm.fetch(input, init);
  }) as typeof globalThis.fetch;

  const base = 'http://keycloak:8080/realms/saas-stack';
  await new OidcClient({
    issuer: ISSUER,
    clientId: CLIENT_ID,
    redirectUri: REDIRECT_URI,
    discoveryUrl: base,
    fetch: spy,
  }).metadata();
  await new OidcClient({
    issuer: ISSUER,
    clientId: CLIENT_ID,
    redirectUri: REDIRECT_URI,
    discoveryUrl: `${base}/.well-known/openid-configuration`,
    fetch: spy,
  }).metadata();

  assert.deepEqual(asked, [
    `${base}/.well-known/openid-configuration`,
    `${base}/.well-known/openid-configuration`,
  ]);
});

test('a client that asks the gateway for its addresses sends the code there too', async () => {
  const exchangedAt = async (config: { discoveryUrl?: string; tokenEndpoint?: string }) => {
    const realm = fakeRealm({ keys: [realmKey.jwk] });
    const posted: string[] = [];
    const client = new OidcClient({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      ...config,
      fetch: (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
        if (init?.method === 'POST') {
          posted.push(String(input));
          return new Response('{"error":"invalid_grant"}', { status: 400 });
        }
        return realm.fetch(input, init);
      }) as typeof globalThis.fetch,
    });
    await assert.rejects(client.refresh('r'));
    return posted[0];
  };
  const gateway = 'http://auth-gateway:3000/api/v1/myapp';
  const own = `${gateway}/protocol/openid-connect/token`;
  assert.equal(await exchangedAt({ discoveryUrl: `${gateway}/.well-known/openid-configuration` }), own);
  assert.equal(await exchangedAt({ discoveryUrl: `${gateway}/` }), own);
  // Named by the app: that address and no other.
  assert.equal(await exchangedAt({ discoveryUrl: gateway, tokenEndpoint: 'https://t.test/x' }), 'https://t.test/x');
  // The realm's own discovery: the realm's own token endpoint.
  const direct = await exchangedAt({ discoveryUrl: 'http://keycloak:8080/realms/saas-stack' });
  assert.equal(direct, await exchangedAt({}));
  assert.doesNotMatch(direct!, /api\/v1/);
});

test('a discovery document advertising a different issuer is refused', async () => {
  const { client } = newClient({ issuer: 'https://auth.test.local/realms/some-other-realm' });
  await rejects(client.metadata(), 'issuer_mismatch');
});

test('key rotation is picked up, but only once per unknown kid burst', async () => {
  const rotated = makeKeyPair('realm-key-2');
  const realm = fakeRealm({ keys: [realmKey.jwk] });
  const client = new OidcClient({ issuer: ISSUER, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, fetch: realm.fetch });
  const store = new MemoryTransactionStore().forBrowser('this-one');

  // Warm the cache with the old key.
  const warm = await client.createAuthorizationRequest(store);
  realm.tokenResponse = { status: 200, body: { access_token: 'at', id_token: signJwt(realmKey.privateKey, baseClaims({ nonce: warm.nonce }), { kid: 'realm-key-1' }) } };
  await client.handleCallback(store, { code: 'c', state: warm.state });
  assert.equal(realm.jwksFetches, 1);

  // The realm rotates; a token arrives under the new kid.
  realm.keys = [realmKey.jwk, rotated.jwk];
  const req = await client.createAuthorizationRequest(store);
  realm.tokenResponse = { status: 200, body: { access_token: 'at', id_token: signJwt(rotated.privateKey, baseClaims({ nonce: req.nonce }), { kid: 'realm-key-2' }) } };
  const ok = await client.handleCallback(store, { code: 'c', state: req.state });
  assert.equal(ok.claims.sub, 'user-123');
  assert.equal(realm.jwksFetches, 2, 'exactly one refetch');

  // A burst of tokens naming keys that do not exist must not become a burst of
  // fetches at the realm.
  const before = realm.jwksFetches;
  for (let i = 0; i < 5; i++) {
    const r = await client.createAuthorizationRequest(store);
    realm.tokenResponse = {
      status: 200,
      body: { access_token: 'at', id_token: signJwt(attackerKey.privateKey, baseClaims({ nonce: r.nonce }), { kid: `forged-${i}` }) },
    };
    await rejects(client.handleCallback(store, { code: 'c', state: r.state }), 'unknown_signing_key');
  }
  assert.equal(realm.jwksFetches, before, 'no refetch storm from forged kids');
});

// ── Refresh and logout ──────────────────────────────────────────────────────

test('refresh sends the refresh_token grant and returns the new token set', async () => {
  const { client, realm } = newClient();
  realm.tokenResponse = { status: 200, body: { access_token: 'at2', refresh_token: 'rt2', expires_in: 300 } };
  const tokens = await client.refresh('rt1');
  assert.equal(tokens.access_token, 'at2');
  assert.equal(tokens.refresh_token, 'rt2');
  const body = realm.tokenRequests[0]!;
  assert.equal(body.get('grant_type'), 'refresh_token');
  assert.equal(body.get('refresh_token'), 'rt1');
  assert.equal(body.get('client_id'), CLIENT_ID);
});

test('a refused refresh throws token_request_failed rather than returning junk', async () => {
  const { client, realm } = newClient();
  realm.tokenResponse = { status: 400, body: { error: 'invalid_grant', error_description: 'Session not active' } };
  const err = await rejects(client.refresh('stale'), 'token_request_failed');
  assert.equal(err.oauthError, 'invalid_grant');
});

test('the logout URL is RP-initiated logout with a post-logout redirect', async () => {
  const { client } = newClient();
  const url = new URL(await client.logoutUrl({ postLogoutRedirectUri: 'https://app.test.local', idTokenHint: 'the-id-token' }));
  assert.equal(url.origin + url.pathname, metadata.end_session_endpoint);
  assert.equal(url.searchParams.get('client_id'), CLIENT_ID);
  assert.equal(url.searchParams.get('post_logout_redirect_uri'), 'https://app.test.local');
  assert.equal(url.searchParams.get('id_token_hint'), 'the-id-token');
});

// ── The token endpoint override (the auth-gateway proxy) ────────────────────

test('a tokenEndpoint override sends the exchange to the gateway, not the realm', async () => {
  const realm = fakeRealm({ keys: [realmKey.jwk] });
  const gatewayEndpoint = 'http://auth-gateway:3000/api/v1/test-app/protocol/openid-connect/token';
  const seen: URLSearchParams[] = [];
  const client = new OidcClient({
    issuer: ISSUER,
    clientId: CLIENT_ID,
    redirectUri: REDIRECT_URI,
    tokenEndpoint: gatewayEndpoint,
    fetch: (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === gatewayEndpoint) {
        seen.push(new URLSearchParams(String(init?.body ?? '')));
        const idToken = signJwt(realmKey.privateKey, baseClaims({ nonce: seen.at(-1)!.get('__nonce') ?? '' }));
        return new Response(JSON.stringify({ access_token: 'at', id_token: idToken }), { status: 200 });
      }
      return realm.fetch(input, init);
    }) as typeof globalThis.fetch,
  });

  const store = new MemoryTransactionStore().forBrowser('this-one');
  const req = await client.createAuthorizationRequest(store);
  // The gateway proxies the realm's own response, so the ID token still has to
  // validate against the realm's keys and this login's nonce.
  await rejects(client.handleCallback(store, { code: 'c', state: req.state }), 'invalid_nonce');
  assert.equal(seen.length, 1);
  assert.equal(realm.tokenRequests.length, 0, 'the realm token endpoint was never called');
  assert.ok(seen[0]!.get('code_verifier'), 'PKCE survives the proxy');
});

// ── Stores ──────────────────────────────────────────────────────────────────

test('objectStore keeps the transaction on a session object and consumes it once', async () => {
  const session: Record<string, unknown> = {};
  const store = objectStore(session);
  const tx: LoginTransaction = { state: 's1', nonce: 'n1', codeVerifier: 'v1', createdAt: Date.now() };
  store.put('s1', tx);
  assert.ok(session.oidcTx);
  assert.equal(store.take('s2'), undefined, 'a state nobody issued gets nothing');
  assert.deepEqual(store.take('s1'), tx);
  assert.equal(store.take('s1'), undefined, 'one-shot');
  assert.equal(session.oidcTx, undefined, 'and an empty store leaves nothing on the session');
});

test('objectStore holds logins from several tabs at once, the newest five, none older than ten minutes', async () => {
  const session: Record<string, unknown> = {};
  const store = objectStore(session);
  const tx = (state: string, createdAt = Date.now()): LoginTransaction => ({ state, nonce: 'n', codeVerifier: 'v', createdAt });
  store.put('tab1', tx('tab1'));
  store.put('tab2', tx('tab2'));
  assert.equal((await store.take('tab1'))?.state, 'tab1', 'the second login did not overwrite the first');
  assert.equal((await store.take('tab2'))?.state, 'tab2');

  for (let i = 1; i <= 6; i++) store.put(`s${i}`, tx(`s${i}`, Date.now() - (10 - i)));
  assert.equal(await store.take('s1'), undefined, 'the oldest of six is dropped');
  assert.equal((await store.take('s6'))?.state, 's6');

  store.put('old', tx('old', Date.now() - 11 * 60 * 1000));
  assert.equal(await store.take('old'), undefined, 'an abandoned login expires');
});

test('objectStore reads a session written when it held a single login', async () => {
  const tx: LoginTransaction = { state: 's1', nonce: 'n1', codeVerifier: 'v1', createdAt: Date.now() };
  const session: Record<string, unknown> = { oidcTx: tx };
  assert.deepEqual(objectStore(session).take('s1'), tx);
});

test('MemoryTransactionStore expires an abandoned login', async () => {
  const store = new MemoryTransactionStore(-1).forBrowser('this-one');
  store.put('s', { state: 's', nonce: 'n', codeVerifier: 'v', createdAt: Date.now() - 10 });
  assert.equal(store.take('s'), undefined);
});

// ── Claims helpers ──────────────────────────────────────────────────────────

test('appAccess reads the stack\'s app_access_<appId> attributes by presence', () => {
  const attrs = { app_access_test_app: ['1'], app_access_example: '1', app_access_zero: '0', email: 'x@y.z' };
  assert.deepEqual(appAccess(attrs), ['example', 'test_app', 'zero']);
  assert.equal(hasAppAccess(attrs, 'example'), true);
  // "0" is still presence — the gateway writes "1" and nothing reads the value.
  assert.equal(hasAppAccess(attrs, 'zero'), true);
  assert.equal(hasAppAccess(attrs, 'never-seen'), false);
  assert.deepEqual(appAccess(null), []);
});

test('readUser produces the session shape the apps already used', () => {
  const user = readUser(baseClaims() as unknown as IdTokenClaims);
  assert.deepEqual(Object.keys(user).sort(), [
    'email', 'email_verified', 'family_name', 'given_name', 'name', 'preferred_username', 'sub',
  ]);
});

test('isExpiring answers the refresh middleware\'s question', () => {
  const now = Math.floor(Date.now() / 1000);
  assert.equal(isExpiring({ exp: now + 3600 }), false);
  assert.equal(isExpiring({ exp: now + 10 }), true);
  assert.equal(isExpiring({ exp: now - 10 }), true);
  assert.equal(isExpiring(null), false);
});

test('the account and plan URLs are the two links an app owes its users', () => {
  const a = new URL(accountUrl(ISSUER, { referrer: CLIENT_ID, referrerUri: 'https://app.test.local/' }));
  assert.equal(a.pathname, '/realms/saas-stack/account/');
  assert.equal(a.searchParams.get('referrer'), CLIENT_ID);
  assert.equal(a.searchParams.get('referrer_uri'), 'https://app.test.local/');
  assert.equal(planUrl('https://auth.test.local/', 'test-app'), 'https://auth.test.local/apps/test-app/plan');
});

test('the cancellation page and the account deletion are links too', () => {
  assert.equal(cancelUrl('https://auth.test.local/', 'test-app'), 'https://auth.test.local/apps/test-app/cancel');
  assert.equal(cancelUrl('https://auth.test.local', 'a b', { lang: 'de' }), 'https://auth.test.local/apps/a%20b/cancel?lang=de');
  assert.equal(deleteAccountUrl('https://auth.test.local/'), 'https://auth.test.local/account/delete');
  assert.equal(deleteAccountUrl('https://auth.test.local', { appId: 'test-app', lang: 'fr' }), 'https://auth.test.local/account/delete?app=test-app&lang=fr');
});

test('OidcError is thrown for a missing required config, at construction', () => {
  assert.throws(() => new OidcClient({ issuer: '', clientId: 'x', redirectUri: 'y' }), TypeError);
  assert.throws(() => new OidcClient({ issuer: 'i', clientId: '', redirectUri: 'y' }), TypeError);
  assert.throws(() => new OidcClient({ issuer: 'i', clientId: 'x', redirectUri: '' }), TypeError);
});

test('a client secret can be late-bound, because bootstrap learns it after construction', async () => {
  let secret = '';
  const realm = fakeRealm({ keys: [realmKey.jwk] });
  const client = new OidcClient({
    issuer: ISSUER, clientId: CLIENT_ID, redirectUri: REDIRECT_URI,
    clientSecret: () => secret, fetch: realm.fetch,
  });
  secret = 'learned-during-bootstrap';
  realm.tokenResponse = { status: 200, body: { access_token: 'at' } };
  await client.refresh('rt');
  assert.equal(realm.tokenRequests[0]!.get('client_secret'), 'learned-during-bootstrap');
});
