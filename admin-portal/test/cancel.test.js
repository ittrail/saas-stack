// The public cancellation page (§ 312k BGB, order S6): three pages, no
// sign-in, four languages, and a third page that reads the same whatever was
// found. No stack: the routes get a fake Express app and fake APIs.
//
//   node --test admin-portal/test/*.test.js   (part of `npm run test:unit`)

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const {
  registerCancelRoutes, resolveLanguage, signToken, verifyToken, parseForm, LANGUAGES, CANCEL_STRINGS,
} = require('../cancel');
const { createRateLimiter, clientIp } = require('../visitor-limit');

const SECRET = 'test-secret';

function harness({ paygate = async () => ({ ok: true, status: 201, data: { data: { id: 'req-1', receivedAt: '2026-10-23T14:05:00.000Z', outcome: 'not_found' } } }), now = () => Date.parse('2026-10-23T14:00:00Z'), appStatus = 'active', down = {} } = {}) {
  const routes = new Map();
  const calls = [];
  const app = {
    get: (path, handler) => routes.set(`GET ${path}`, handler),
    post: (path, handler) => routes.set(`POST ${path}`, handler),
  };
  registerCancelRoutes(app, {
    platformApi: async (_m, path) => (down.platform ? Promise.reject(new Error('fetch failed')) : path.includes('/apps/demoapp') ? { ok: true, data: { appId: 'demoapp', displayName: 'Demo App', status: appStatus } } : { ok: false, status: 404 }),
    authGatewayApi: async () => (down.gateway ? Promise.reject(new Error('fetch failed')) : { ok: true, data: { data: { displayName: 'Demo App', primaryColor: '#ff6600' } } }),
    paygateApi: async (method, path, body) => { calls.push({ method, path, body }); return paygate(method, path, body); },
    secret: SECRET,
    brandName: 'Example SaaS Stack',
    brandEmail: 'office@example.test',
    legalName: 'Example Operator GmbH',
    legalUrls: { imprint: 'https://auth.example/legal/imprint', privacy: 'https://auth.example/legal/privacy', terms: 'https://auth.example/legal/terms' },
    now,
  });
  async function call(method, path, { params = { appId: 'demoapp' }, query = {}, body = {}, headers = {} } = {}) {
    const out = { status: 200, body: '', headers: {} };
    const res = {
      status(code) { out.status = code; return res; },
      set(k, v) { out.headers[k] = v; return res; },
      send(b) { out.body = String(b); return res; },
    };
    const req = { params, query, body, headers, socket: { remoteAddress: '172.18.0.5' }, get: (h) => headers[h.toLowerCase()] };
    await routes.get(`${method} ${path}`)(req, res);
    return out;
  }
  return { call, calls };
}

const filled = { lang: 'de', kind: 'ordinary', name: 'Ada Lovelace', email: 'ada@example.org', contractRef: '' };

describe('the language', () => {
  it('is ?lang=, else Accept-Language among the four, else English', () => {
    assert.equal(resolveLanguage('fr', 'de-DE'), 'fr');
    assert.equal(resolveLanguage('', 'it;q=1, es-ES;q=0.8'), 'es');
    assert.equal(resolveLanguage('', 'it'), 'en');
    assert.deepEqual(LANGUAGES, ['en', 'de', 'fr', 'es']);
  });
  it('every text exists in all four', () => {
    for (const [key, table] of Object.entries(CANCEL_STRINGS)) {
      for (const lang of LANGUAGES) assert.ok(table[lang], `${key}.${lang}`);
    }
  });
  it('the German button says "jetzt kündigen", as the law has it', () => {
    assert.equal(CANCEL_STRINGS.confirm.de, 'jetzt kündigen');
    assert.equal(CANCEL_STRINGS.footerCancel.de, 'Verträge hier kündigen');
  });
});

describe('the signed summary', () => {
  it('round-trips, and refuses a tampered, foreign or stale token', () => {
    const now = Date.parse('2026-10-23T14:00:00Z');
    const token = signToken(SECRET, { appId: 'demoapp', email: 'a@b.c' }, now);
    assert.equal(verifyToken(SECRET, token, now + 60_000).email, 'a@b.c');
    assert.equal(verifyToken('other-secret', token, now), null);
    const [body, mac] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ appId: 'demoapp', email: 'victim@b.c', ts: now })).toString('base64url');
    assert.equal(verifyToken(SECRET, `${forged}.${mac}`, now), null);
    assert.equal(verifyToken(SECRET, `${body}.${mac}`, now + 31 * 60_000), null, 'thirty minutes');
    assert.equal(verifyToken(SECRET, 'garbage', now), null);
  });
});

describe('the form', () => {
  it('needs a name, an address, and a reason for an extraordinary cancellation', () => {
    assert.equal(parseForm({ ...filled }, 'de').errors.length, 0);
    assert.equal(parseForm({ ...filled, name: ' ' }, 'de').errors.length, 1);
    assert.equal(parseForm({ ...filled, email: 'nope' }, 'en').errors[0], 'Please enter a valid email address.');
    assert.match(parseForm({ ...filled, kind: 'extraordinary' }, 'de').errors[0], /Grund/);
  });
});

describe('the address on the form', () => {
  it('is any address a person can have, and never the browser\'s to refuse', async () => {
    const taken = (email) => parseForm({ ...filled, email }, 'en').errors.length === 0;
    for (const email of ['ada@example.org', "o'neill@example.org", 'jörg@example.org', 'ada@bücher.example', 'a&b/c@example.org', 'ada+x@mail.example.org']) {
      assert.ok(taken(email), email);
    }
    for (const email of ['', 'ada', 'ada@', '@example.org', 'ada@example', 'ada @example.org', 'a@b@example.org']) assert.ok(!taken(email), email);
    const page = await harness().call('GET', '/apps/:appId/cancel');
    assert.match(page.body, /<input type="text" inputmode="email" id="email" name="email" required/);
  });

  it('is asked for again when PayGate does not take it', async () => {
    const { call } = harness({ paygate: async () => ({ ok: false, status: 400, data: { error: 'VALIDATION_ERROR' } }) });
    const summary = await call('POST', '/apps/:appId/cancel', { body: filled });
    const token = /name="token" value="([^"]+)"/.exec(summary.body)[1];
    const out = await call('POST', '/apps/:appId/cancel/confirm', { body: { lang: 'de', token } });
    assert.equal(out.status, 400);
    assert.match(out.body, /data-testid="cancel-errors">[^<]*E-Mail-Adresse[^<]*office@example\.test/);
    assert.match(out.body, /value="ada@example\.org"/);
    assert.match(out.body, /value="Ada Lovelace"/);
    assert.doesNotMatch(out.body, /cancel-confirm|erneut/);
  });
});

describe('the name on the form', () => {
  it('is one line of the length a name has, as it goes into a mail', () => {
    const name = (value) => parseForm({ ...filled, name: value }, 'en').form.name;
    assert.equal(name('  Ada\r\n\r\nLovelace\t\u2028 King \u0007 '), 'Ada Lovelace King');
    assert.equal(name('Ä. Øster-Ünlü & Söhne GmbH & Co. KG'), 'Ä. Øster-Ünlü & Söhne GmbH & Co. KG');
    assert.equal(name('x'.repeat(500)).length, 120);
    assert.equal(parseForm({ ...filled, name: '\r\n\u200b' }, 'en').errors.length, 1);
  });
  it('and the contract\'s number are the only lines; the reason keeps its paragraphs', () => {
    const { form } = parseForm({ ...filled, contractRef: 'A-1\nB', reason: 'one\n\ntwo' }, 'en');
    assert.equal(form.contractRef, 'A-1 B');
    assert.equal(form.reason, 'one\n\ntwo');
  });
});

describe('the client address', () => {
  it('is the first public hop from the right, not the proxy in front of the portal', () => {
    assert.equal(clientIp({ headers: { 'x-forwarded-for': '203.0.113.9, 172.18.0.4' }, socket: {} }), '203.0.113.9');
    assert.equal(clientIp({ headers: {}, socket: { remoteAddress: '172.18.0.4' } }), '172.18.0.4');
  });
  it('is rate limited in a sliding window', () => {
    const allow = createRateLimiter(2, 1000);
    assert.equal(allow('a', 0), true);
    assert.equal(allow('a', 1), true);
    assert.equal(allow('a', 2), false);
    assert.equal(allow('b', 2), true);
    assert.equal(allow('a', 1001), true);
  });
});

describe('the three pages', () => {
  it('the form needs no sign-in and speaks the reader\'s language, themed for the app', async () => {
    const { call } = harness();
    const out = await call('GET', '/apps/:appId/cancel', { query: { lang: 'de' } });
    assert.equal(out.status, 200);
    assert.match(out.body, /<html lang="de">/);
    assert.match(out.body, /Vertrag kündigen/);
    assert.match(out.body, /Demo App/);
    assert.match(out.body, /#ff6600/);
    assert.match(out.body, /noindex/);
  });

  it('an unknown or deleted app is a 404', async () => {
    assert.equal((await harness().call('GET', '/apps/:appId/cancel', { params: { appId: 'nope' } })).status, 404);
    assert.equal((await harness({ appStatus: 'deleted' }).call('GET', '/apps/:appId/cancel')).status, 404);
  });

  it('the summary repeats what was entered and carries the "jetzt kündigen" button', async () => {
    const { call, calls } = harness();
    const out = await call('POST', '/apps/:appId/cancel', { body: filled });
    assert.equal(out.status, 200);
    assert.match(out.body, /data-testid="cancel-confirm">jetzt kündigen</);
    assert.match(out.body, /ada@example\.org/);
    assert.equal(calls.length, 0, 'nothing is cancelled before the button');
  });

  it('a form with mistakes comes back with them, nothing sent', async () => {
    const { call } = harness();
    const out = await call('POST', '/apps/:appId/cancel', { body: { ...filled, kind: 'extraordinary' } });
    assert.equal(out.status, 400);
    assert.match(out.body, /cancel-errors/);
  });

  it('the button cancels through PayGate and the last page says the same whatever was found', async () => {
    const outcomes = ['cancelled', 'not_found', 'store_managed'];
    const bodies = [];
    for (const outcome of outcomes) {
      const { call, calls } = harness({ paygate: async () => ({ ok: true, status: 201, data: { data: { id: 'r', receivedAt: '2026-10-23T14:05:00.000Z', outcome } } }) });
      const summary = await call('POST', '/apps/:appId/cancel', { body: filled });
      const token = /name="token" value="([^"]+)"/.exec(summary.body)[1];
      const done = await call('POST', '/apps/:appId/cancel/confirm', { body: { lang: 'de', token } });
      assert.equal(done.status, 200);
      assert.equal(calls[0].path, '/internal/apps/demoapp/cancellations');
      assert.deepEqual(calls[0].body, { name: 'Ada Lovelace', email: 'ada@example.org', kind: 'ordinary', locale: 'de' });
      assert.match(done.body, /Ihre Kündigung ist eingegangen/);
      assert.match(done.body, /23\. Oktober 2026/);
      bodies.push(done.body);
    }
    assert.equal(new Set(bodies).size, 1, 'the outcome never shows');
  });

  it('a cancellation PayGate did not take is NOT reported as received', async () => {
    const { call } = harness({ paygate: async () => ({ ok: false, status: 429, data: {} }) });
    const summary = await call('POST', '/apps/:appId/cancel', { body: filled });
    const token = /name="token" value="([^"]+)"/.exec(summary.body)[1];
    const out = await call('POST', '/apps/:appId/cancel/confirm', { body: { lang: 'de', token } });
    assert.equal(out.status, 502);
    assert.match(out.body, /NICHT eingegangen/);
    assert.match(out.body, /office@example\.test/);
    assert.doesNotMatch(out.body, /cancel-done/);
  });

  it('says so when nobody knows whether the cancellation arrived', async () => {
    const answers = [async () => { throw new Error('fetch failed'); }, async () => ({ ok: false, status: 500, data: null })];
    for (const paygate of answers) {
      const { call } = harness({ paygate });
      const summary = await call('POST', '/apps/:appId/cancel', { body: filled });
      const token = /name="token" value="([^"]+)"/.exec(summary.body)[1];
      const out = await call('POST', '/apps/:appId/cancel/confirm', { body: { lang: 'de', token } });
      assert.equal(out.status, 502);
      assert.match(out.body, /nicht sicher, ob Ihre Kündigung eingegangen ist/);
      assert.match(out.body, /E-Mail an ada@example\.org/);
      assert.match(out.body, /office@example\.test/);
      assert.match(out.body, /data-testid="cancel-confirm"/);
      assert.doesNotMatch(out.body, /NICHT eingegangen|cancel-done/);
    }
  });

  it('arrives while the services that only dress the page are away', async () => {
    const down = {};
    const { call, calls } = harness({ down });
    down.gateway = true;
    assert.equal((await call('GET', '/apps/:appId/cancel')).status, 200);
    const summary = await call('POST', '/apps/:appId/cancel', { body: filled });
    assert.equal(summary.status, 200);
    const token = /name="token" value="([^"]+)"/.exec(summary.body)[1];
    down.platform = true;
    const done = await call('POST', '/apps/:appId/cancel/confirm', { body: { lang: 'de', token } });
    assert.equal(done.status, 200);
    assert.match(done.body, /Ihre Kündigung ist eingegangen/);
    assert.equal(calls.length, 1);
    const forged = await call('POST', '/apps/:appId/cancel/confirm', { body: { lang: 'de', token: `${token}x` } });
    assert.equal(forged.status, 503);
    assert.equal(calls.length, 1);
  });

  it('an expired or forged summary sends the person back to the form', async () => {
    const { call, calls } = harness();
    const out = await call('POST', '/apps/:appId/cancel/confirm', { body: { lang: 'en', token: 'x.y' } });
    assert.equal(out.status, 400);
    assert.match(out.body, /expired/);
    assert.equal(calls.length, 0);
  });
});
