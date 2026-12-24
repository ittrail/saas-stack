/**
 * After a sign-in a person lands on a page of the portal, wherever the link
 * that started it came from.
 */

const assert = require('node:assert/strict');
const { after, before, describe, it } = require('node:test');
const { startPortal, keycloakAnswers } = require('./support/portal');
const { loginUrlFor } = require('../auth');

const HOME = 'https://auth.example.com';

/** Read as a browser reads an address, each of these is another site or the sign-in itself. */
const ELSEWHERE = [
  '//example.org/', 'https://example.org/', 'example.org',
  '/\\example.org/', '/\\/example.org/', '\\\\example.org/', '/a\\b',
  '/\t/example.org/', '/\n/example.org/', '/\u0000/example.org/', ' //example.org/',
  '/auth/logout', '/auth/login?next=/apps', '/AUTH/logout', '/./auth/logout', '/x/../auth/logout',
  `/apps?q=${'x'.repeat(2048)}`,
];

const PAGES = ['/apps', '/apps/demo-app/plan?locale=de&returnUrl=https%3A%2F%2Fexample.org%2Fsettings', '/authors', '/.//example.org/', '/?a=//example.org'];

describe('the page after a sign-in', () => {
  let portal;
  before(async () => { portal = await startPortal({ backend: keycloakAnswers }); });
  after(() => portal.stop());

  it('is the one asked for, when that is a page of the portal', async () => {
    for (const next of PAGES) {
      const res = await portal.browser().signIn(next);
      assert.equal(new URL(res.location, HOME).origin, HOME, next);
      assert.equal(res.location, next);
    }
  });

  it('is the dashboard for anything else', async () => {
    for (const next of ELSEWHERE) assert.equal((await portal.browser().signIn(next)).location, '/dashboard', JSON.stringify(next));
  });

  it('is asked for by the same rule', () => {
    const wanted = (originalUrl) => loginUrlFor({ method: 'GET', originalUrl });
    for (const next of ELSEWHERE) assert.equal(wanted(next), '/auth/login', JSON.stringify(next));
    for (const next of PAGES) assert.equal(wanted(next), `/auth/login?next=${encodeURIComponent(next)}`);
  });
});
