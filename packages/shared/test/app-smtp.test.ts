/** A stored SMTP password belongs to the server and the login it was given for. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { sealAppSmtpConfig, SMTP_DECRYPT_MESSAGES, SMTP_PASSWORD_REDACTED } from '../src/app-smtp.js';
import { ValidationError } from '../src/errors.js';
import { decryptSecret } from '../src/secrets.js';

const SEAL = 'a-password-that-seals-secrets';
const declared = { host: 'smtp.example.com', port: 587, secure: false, user: 'mailer', from: 'billing@example.com' };
const stored = sealAppSmtpConfig({ ...declared, password: 'the-password' }, SEAL);

describe('a declaration without the password', () => {
  it('keeps the stored one for the same server and login', () => {
    for (const again of [
      declared,
      { ...declared, password: SMTP_PASSWORD_REDACTED },
      { ...declared, host: 'SMTP.example.com' },
      { ...declared, requireTls: true },
      { ...declared, from: 'other@example.com', fromName: 'Billing' },
    ]) assert.equal(sealAppSmtpConfig(again, SEAL, stored).passwordEnc, stored.passwordEnc);
  });

  for (const [what, change] of Object.entries({
    'another host': { host: 'smtp.example.net' },
    'another port': { port: 2525 },
    'another login': { user: 'somebody' },
    'another kind of connection': { secure: true },
    'a connection that may stay unencrypted': { requireTls: false },
  })) {
    it(`is refused for ${what}, and says what is missing`, () => {
      for (const password of [undefined, SMTP_PASSWORD_REDACTED]) {
        assert.throws(() => sealAppSmtpConfig({ ...declared, ...change, password }, SEAL, stored), (err: unknown) =>
          err instanceof ValidationError && err.details?.path === 'email.smtp.password' && /password again/.test(err.message));
      }
      const given = sealAppSmtpConfig({ ...declared, ...change, password: 'new' }, SEAL, stored);
      assert.equal(decryptSecret(given.passwordEnc!, SEAL, SMTP_DECRYPT_MESSAGES), 'new');
    });
  }

  it('may ask for more encryption than before', () => {
    const open = sealAppSmtpConfig({ ...declared, requireTls: false, password: 'p' }, SEAL);
    assert.equal(sealAppSmtpConfig(declared, SEAL, open).passwordEnc, open.passwordEnc);
  });

  it('forgets the password for a server that needs no login', () => {
    const { user: _user, ...open } = declared;
    assert.equal(sealAppSmtpConfig({ ...open, host: 'relay.example.net' }, SEAL, stored).passwordEnc, undefined);
  });
});
