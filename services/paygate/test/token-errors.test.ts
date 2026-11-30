/**
 * An expired or otherwise unverifiable user token is a 401 -- the answer the
 * widgets act on by sending the customer back to sign in. The check used to
 * look for "JWT" in the error MESSAGE, and jose's expiry reads
 * `"exp" claim timestamp check failed`, so a customer who sat on the plan
 * page for longer than a token lives got a 500 and "Something went wrong"
 * on the next click.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { errors } from 'jose';
import { isTokenVerificationError } from '../src/middleware/auth.js';

describe('a token that does not verify', () => {
  it('is recognised by what jose says about it, whatever the wording', () => {
    assert.equal(isTokenVerificationError(new errors.JWTExpired('"exp" claim timestamp check failed', {})), true);
    assert.equal(isTokenVerificationError(new errors.JWTClaimValidationFailed('unexpected "iss" claim value', {})), true);
    assert.equal(isTokenVerificationError(new errors.JWSSignatureVerificationFailed()), true);
    assert.equal(isTokenVerificationError(new errors.JWKSNoMatchingKey()), true);
    assert.equal(isTokenVerificationError(new Error('JWT malformed')), true);
  });

  it('does not swallow a real failure as a bad token', () => {
    assert.equal(isTokenVerificationError(new Error('connect ECONNREFUSED 10.0.0.5:5432')), false);
    assert.equal(isTokenVerificationError('nope'), false);
  });
});
