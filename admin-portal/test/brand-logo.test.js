// BRAND_LOGO_URL: the operator's own logo for the login page and the account console.
// The value ends up in a CSS url() and in an <img src>, so only three forms pass: an
// http(s) URL, a base64 data:image URL and a path on the same host. Anything else stops
// the portal at start rather than being dropped silently on every page.
//
//   node --test admin-portal/test/*.test.js   (part of `npm run test:unit`)

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { parseBrandLogoUrl, platformInfo } = require('../config');

describe('parseBrandLogoUrl', () => {
  it('is empty when unset or blank', () => {
    assert.equal(parseBrandLogoUrl(undefined), '');
    assert.equal(parseBrandLogoUrl('  '), '');
  });

  it('accepts an https URL, a base64 image and a same-host path, trimmed', () => {
    assert.equal(parseBrandLogoUrl('https://cdn.example/logo.svg'), 'https://cdn.example/logo.svg');
    assert.equal(parseBrandLogoUrl(' data:image/svg+xml;base64,PHN2Zz4= '), 'data:image/svg+xml;base64,PHN2Zz4=');
    assert.equal(parseBrandLogoUrl('/brand/logo.png'), '/brand/logo.png');
  });

  for (const bad of [
    'javascript:alert(1)',
    '//evil.example/x.png',
    'https://x.example/a.png")',
    'ftp://x.example/y.png',
    'data:text/html;base64,AAAA',
  ]) {
    it(`refuses ${bad}`, () => {
      assert.throws(() => parseBrandLogoUrl(bad), (err) => err instanceof Error && err.message.startsWith('BRAND_LOGO_URL'));
    });
  }
});

describe('platformInfo', () => {
  it('names the logo beside the brand', () => {
    assert.ok(Object.keys(platformInfo()).includes('brandLogoUrl'));
    assert.equal(platformInfo().brandLogoUrl, '');
  });
});
