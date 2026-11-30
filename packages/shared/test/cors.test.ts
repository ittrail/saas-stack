/**
 * Which browser origins the gateway and paygate reflect.
 *
 * The allowlist used to be the static env list plus `apps.domain` matched
 * on the hostname alone, so an app that declared `other-app.localtest.me:8095`
 * as its domain — a laptop app lives on a port — matched nothing, and the
 * `auth.webOrigins` an app declared were not consulted at all. Both are
 * honoured now, and a domain that names a port matches that port exactly.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { APP_DOMAIN_PATTERN, appWebOriginsFromConfig, createOriginChecker, originMatchesDomain } from '../src/cors.js';

function check(origin: string, options: Parameters<typeof createOriginChecker>[0]): Promise<boolean> {
  const fn = createOriginChecker(options);
  return new Promise((resolve, reject) => fn(origin, (err, ok) => (err ? reject(err) : resolve(ok))));
}

describe('the origin checker', () => {
  const apps = {
    domains: ['other-app.localtest.me:8095', 'app.example'],
    origins: ['https://app.example.com', 'http://localhost:3000/'],
  };
  const options = { staticOrigins: 'https://auth.example.com', loadAppOrigins: async () => apps };

  it('reflects a declared domain that carries a port, on that port only', async () => {
    assert.equal(await check('http://other-app.localtest.me:8095', options), true);
    assert.equal(await check('http://other-app.localtest.me:8096', options), false);
    assert.equal(await check('http://other-app.localtest.me', options), false);
  });

  it('reflects a bare domain and its subdomains on any port', async () => {
    assert.equal(await check('https://app.example', options), true);
    assert.equal(await check('https://www.app.example', options), true);
    assert.equal(await check('http://www.app.example:8091', options), true);
    assert.equal(await check('https://notapp.example', options), false);
  });

  it('reflects a declared web origin exactly', async () => {
    assert.equal(await check('https://app.example.com', options), true);
    assert.equal(await check('https://app.example.com/', options), true);
    assert.equal(await check('http://app.example.com', options), false, 'the scheme is part of an origin');
    assert.equal(await check('http://localhost:3000', options), true);
    assert.equal(await check('http://localhost:3001', options), false);
  });

  it('reflects the static list and nothing without an Origin', async () => {
    assert.equal(await check('https://auth.example.com', options), true);
    assert.equal(await check('https://evil.example.com', options), false);
    const fn = createOriginChecker(options);
    await new Promise<void>((resolve) => fn(undefined, (_err, ok) => { assert.equal(ok, false); resolve(); }));
  });

  it('reads an app record for its web origins', () => {
    assert.deepEqual(
      appWebOriginsFromConfig({ auth: { webOrigins: ['http://other-app.localtest.me:8095', 'javascript:alert(1)', 7] } }),
      ['http://other-app.localtest.me:8095'],
    );
    assert.deepEqual(appWebOriginsFromConfig({}), []);
    assert.deepEqual(appWebOriginsFromConfig(null), []);
  });
});

describe('a domain', () => {
  it('is a registrable hostname with an optional port, never a bare TLD or localhost', () => {
    for (const ok of ['app.example', 'www.example.com', 'other-app.localtest.me:8095', 'a.b.c.d']) {
      assert.match(ok, APP_DOMAIN_PATTERN, ok);
    }
    for (const bad of ['com', 'localhost', 'localhost:3000', '-bad.example', 'http://x.example', 'x.example/path', '']) {
      assert.doesNotMatch(bad, APP_DOMAIN_PATTERN, bad);
    }
  });

  it('with a port matches exactly; without, matches subdomains', () => {
    assert.equal(originMatchesDomain(new URL('http://a.b.example:8080'), 'a.b.example:8080'), true);
    assert.equal(originMatchesDomain(new URL('http://a.b.example'), 'a.b.example:8080'), false);
    assert.equal(originMatchesDomain(new URL('https://x.a.b.example:9'), 'b.example'), true);
  });
});
