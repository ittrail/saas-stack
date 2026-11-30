// Order S19: Sign in with Apple on Keycloak's generic OIDC provider — the
// expiring ES256 client secret, the provider's configuration, the form-post
// bridge for its callback, and the renewal.
//
//   node --test admin-portal/test/*.test.js   (part of `npm run test:unit`)

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { describe, it } = require('node:test');
const {
  mintAppleClientSecret, appleIdpBody, validateAppleForm, rotateAppleSecret, appleCallbackBridge, appleCard,
} = require('../apple-signin');

const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const P8 = privateKey.export({ type: 'pkcs8', format: 'pem' });
const creds = { servicesId: 'com.demoapp.signin', teamId: 'ABCDE12345', keyId: 'XYZ9876543', privateKey: P8 };
const now = new Date('2026-10-23T12:00:00Z');

describe('the client secret', () => {
  it('is an ES256 JWT Apple accepts: kid, iss = team, sub = services id, aud = Apple, six months at most', () => {
    const { secret, expiresAt } = mintAppleClientSecret(creds, now);
    const [h, p, s] = secret.split('.');
    const header = JSON.parse(Buffer.from(h, 'base64url'));
    const claims = JSON.parse(Buffer.from(p, 'base64url'));
    assert.deepEqual(header, { alg: 'ES256', kid: 'XYZ9876543', typ: 'JWT' });
    assert.deepEqual([claims.iss, claims.sub, claims.aud], ['ABCDE12345', 'com.demoapp.signin', 'https://appleid.apple.com']);
    assert.ok(claims.exp - claims.iat <= 183 * 86_400);
    assert.equal(expiresAt.toISOString(), new Date((claims.exp) * 1000).toISOString());
    const ok = crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'));
    assert.equal(ok, true);
  });
});

describe('the provider', () => {
  it('is a generic OIDC provider shaped for Apple', () => {
    const body = appleIdpBody(creds, now);
    assert.equal(body.alias, 'apple');
    assert.equal(body.providerId, 'oidc');
    assert.equal(body.config.authorizationUrl, 'https://appleid.apple.com/auth/authorize?response_mode=form_post');
    assert.equal(body.config.disableUserInfo, 'true');
    assert.equal(body.config.issuer, 'https://appleid.apple.com');
    assert.equal(body.config.clientId, 'com.demoapp.signin');
    assert.match(body.config.defaultScope, /email/);
  });

  it('refuses a form that cannot work', () => {
    assert.ok(validateAppleForm({ ...creds, teamId: 'x' }, { requireKey: true }).errors.length > 0);
    assert.ok(validateAppleForm({ ...creds, privateKey: 'not a key' }, { requireKey: true }).errors.length > 0);
    assert.equal(validateAppleForm(creds, { requireKey: true }).errors.length, 0);
  });

  it('the card shows the return URL to enter at Apple', () => {
    assert.match(appleCard({ existing: null, redirectBase: 'https://auth.example/realms/saas-stack/broker' }), /https:\/\/auth\.example\/realms\/saas-stack\/broker\/apple\/endpoint/);
  });
});

describe('the callback bridge', () => {
  function call(body, realm = 'saas-stack') {
    const out = {};
    const res = {
      set() { return res; },
      status(c) { out.status = c; return res; },
      send(b) { out.body = b; return res; },
      redirect(code, url) { out.status = code; out.url = url; return res; },
    };
    appleCallbackBridge({ body, params: { realm } }, res);
    return out;
  }
  it('turns Apple’s POST into a GET of the same endpoint with code and state', () => {
    const out = call({ code: 'c1', state: 's1', id_token: 'x', user: '{"name":{}}' });
    assert.equal(out.status, 303);
    assert.equal(out.url, '/realms/saas-stack/broker/apple/endpoint?state=s1&code=c1');
  });
  it('carries an error, and refuses a POST without state', () => {
    assert.equal(call({ state: 's', error: 'user_cancelled_authorize' }).url, '/realms/saas-stack/broker/apple/endpoint?state=s&error=user_cancelled_authorize');
    assert.equal(call({ code: 'c' }).status, 400);
  });
});

describe('the renewal', () => {
  function api(config) {
    const calls = [];
    return {
      calls,
      fn: async (method, path, body) => {
        calls.push({ method, path, body });
        if (method === 'GET') return { ok: true, data: { alias: 'apple', enabled: true, config } };
        return { ok: true };
      },
    };
  }
  const quiet = { log() {}, error() {} };
  it('replaces a secret within sixty days of running out', async () => {
    const stored = appleIdpBody(creds, new Date('2026-05-01T00:00:00Z')).config;
    const a = api(stored);
    assert.equal(await rotateAppleSecret(a.fn, now, quiet), true);
    assert.equal(a.calls[1].method, 'PUT');
    assert.ok(Date.parse(a.calls[1].body.config.appleSecretExpiresAt) > Date.parse(stored.appleSecretExpiresAt));
  });
  it('leaves a fresh one alone', async () => {
    const a = api(appleIdpBody(creds, now).config);
    assert.equal(await rotateAppleSecret(a.fn, now, quiet), false);
    assert.equal(a.calls.length, 1);
  });
});
