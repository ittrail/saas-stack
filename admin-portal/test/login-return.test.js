// Where a signed-out visitor comes back to after signing in: the page they
// asked for, and for a posted form the page the form was on, never the
// POST-only route itself.
//
//   node --test admin-portal/test/*.test.js   (part of `npm run test:unit`)

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { loginUrlFor } = require('../auth');

const req = (method, originalUrl, headers = {}) => ({
  method, originalUrl, get: (h) => headers[h.toLowerCase()],
});

describe('the way back after a sign-in', () => {
  it('is the page a GET asked for', () => {
    assert.equal(loginUrlFor(req('GET', '/apps/demoapp/plan?locale=de')), '/auth/login?next=%2Fapps%2Fdemoapp%2Fplan%3Flocale%3Dde');
  });

  it('is the page a posted form was on, not the POST-only route', () => {
    const posted = req('POST', '/apps/demoapp/billing-portal', { host: 'auth.example', referer: 'https://auth.example/apps/demoapp/plan?locale=de' });
    assert.equal(loginUrlFor(posted), '/auth/login?next=%2Fapps%2Fdemoapp%2Fplan%3Flocale%3Dde');
  });

  it('is the hub for a posted form from another origin, or with no Referer', () => {
    assert.equal(loginUrlFor(req('POST', '/apps/demoapp/billing-portal', { host: 'auth.example', referer: 'https://evil.example/apps/x' })), '/auth/login');
    assert.equal(loginUrlFor(req('POST', '/apps/demoapp/billing-portal', { host: 'auth.example' })), '/auth/login');
  });
});
