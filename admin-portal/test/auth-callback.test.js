// What a sign-in callback that did not complete turns into. It used to be
// "Invalid auth callback. Try again" for everything, including the person
// whose verification mail had continued the login in a second tab.
//
//   node --test admin-portal/test/*.test.js   (part of `npm run test:unit`)

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { callbackFailure } = require('../auth-callback');

const err = (code, oauthError) => Object.assign(new Error(code), { code, oauthError });

describe('a sign-in callback that did not complete', () => {
  it('goes on to where they were heading when another tab signed them in already', () => {
    const session = { user: { sub: 'u' }, returnTo: '/apps' };
    assert.deepEqual(callbackFailure(err('invalid_state'), session), { redirect: '/apps' });
    assert.equal(session.returnTo, undefined, 'consumed');
    assert.deepEqual(callbackFailure(err('authorization_error', 'temporarily_unavailable'), { user: {}, isSuperAdmin: true }), { redirect: '/dashboard' });
  });

  it('says what most likely happened, with a fresh sign-in, when nobody is signed in', () => {
    const expired = callbackFailure(err('authorization_error', 'temporarily_unavailable'), {});
    assert.equal(expired.status, 400);
    assert.match(expired.message, /finished somewhere else/);
    assert.match(expired.message, /another tab/);
    assert.match(expired.message, /href="\/auth\/login"/);
    assert.match(expired.message, /\(temporarily_unavailable\)/);

    assert.match(callbackFailure(err('authorization_error', 'access_denied'), {}).message, /^The sign-in was cancelled\./);
    assert.match(callbackFailure(err('invalid_state'), {}).message, /no longer valid/);
  });

  it('escapes what the identity provider sent', () => {
    assert.doesNotMatch(callbackFailure(err('authorization_error', '<img src=x>'), {}).message, /<img/);
  });

  it('leaves every other failure to the caller', () => {
    assert.equal(callbackFailure(err('token_request_failed'), {}), null);
    assert.equal(callbackFailure(new Error('boom'), {}), null);
  });
});
