/**
 * The stored mail password goes only where it was typed for: a save that
 * changes the server, port, encryption or user needs it typed again.
 */

const assert = require('node:assert/strict');
const { after, before, beforeEach, describe, it } = require('node:test');
const { startPortal, keycloakAnswers, OPERATOR } = require('./support/portal');

// As Keycloak answers: the password masked.
const MASK = '**********';
const STORED = { host: 'smtp.example.com', port: '587', starttls: 'true', ssl: 'false', auth: 'true', user: 'mailer', password: MASK, from: 'noreply@example.com' };
const SAME = { from: 'noreply@example.com', host: 'smtp.example.com', port: '587', encryption: 'starttls', auth: 'true', user: 'mailer', password: '' };

describe('saving the mail settings', () => {
  let portal;
  let browser;
  let stored;
  let unreadable;
  const saves = () => portal.calls.filter((c) => c.service === 'keycloak' && c.method === 'PUT').map((c) => c.body.smtpServer);
  const save = async (change) => {
    const posted = await browser.post('/settings/smtp', { ...SAME, ...change });
    assert.equal(posted.location, '/settings');
    return (await browser.get('/settings')).text;
  };

  before(async () => {
    portal = await startPortal({
      backend: (call) => {
        if (call.service === 'keycloak' && /^\/admin\/realms\/[^/]+$/.test(call.path)) {
          if (call.method === 'PUT') return { data: {} };
          return unreadable ? { status: 500, data: { error: 'x' } } : { data: { smtpServer: stored } };
        }
        return keycloakAnswers(call);
      },
    });
    browser = portal.browser(OPERATOR);
    await browser.signIn();
  });
  after(() => portal.stop());
  beforeEach(() => { stored = STORED; unreadable = false; portal.calls.length = 0; });

  it('keeps the stored password while server, port, encryption and user stay', async () => {
    const page = await save({ from: 'other@example.com' });
    assert.equal(saves().length, 1);
    assert.equal(saves()[0].password, MASK);
    assert.match(page, /SMTP settings saved\./);
  });

  for (const [what, change] of [
    ['server', { host: 'smtp.example.net' }],
    ['port', { port: '2525' }],
    ['encryption', { encryption: 'none' }],
    ['encryption to SSL', { encryption: 'ssl' }],
    ['user', { user: 'someone-else' }],
    ['server, with the mask typed in', { host: 'smtp.example.net', password: MASK }],
  ]) {
    it(`saves nothing without the password after a change of ${what}`, async () => {
      const page = await save(change);
      assert.deepEqual(saves(), []);
      assert.match(page, /type the SMTP password again/);
    });
  }

  it('takes a changed server with the password typed again', async () => {
    await save({ host: 'smtp.example.net', password: 'new-secret' });
    assert.equal(saves()[0].password, 'new-secret');
  });

  it('saves nothing when the stored settings cannot be read', async () => {
    unreadable = true;
    await browser.post('/settings/smtp', SAME);
    assert.deepEqual(saves(), []);
  });

  it('needs no password where none is stored', async () => {
    stored = {};
    await save({});
    assert.equal(saves().length, 1);
    assert.equal(saves()[0].password, undefined);
  });
});
