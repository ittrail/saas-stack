/**
 * What the portal writes to its log names nobody and holds no part of a secret.
 */

process.env.BOOTSTRAP_SUPER_ADMIN_EMAIL = 'first@example.com';

const assert = require('node:assert/strict');
const { after, before, describe, it, mock } = require('node:test');
const { startPortal, keycloakAnswers } = require('./support/portal');
const { bootstrap } = require('../bootstrap');

const FIRST = { sub: 'person-1', email: 'first@example.com', name: 'Fay First', email_verified: true };
const SECRET = 'Zq7Wm2Xc9Vb4Nk1L';

describe('the log', () => {
  let portal;
  const lines = [];
  before(async () => {
    portal = await startPortal({
      backend: (call) => (call.path.endsWith('/client-secret') && { data: { value: SECRET } })
        || (call.path.endsWith('/clients') && { data: [{ id: 'c-1' }] })
        || (call.path === '/realms/master' && { data: {} })
        || (call.method === 'POST' && call.service === 'keycloak' && !call.path.endsWith('/token') && { status: 409, data: {} })
        || keycloakAnswers(call, { superAdmins: [] })
        || (call.path === '/internal/users/person-1' && { data: { data: { apps: ['demo-app'] } } })
        || (call.path === '/api/v1/apps' && { data: { apps: [{ appId: 'demo-app' }] } })
        || { data: { data: null } },
    });
    for (const level of ['log', 'warn', 'error']) mock.method(console, level, (...args) => { lines.push(args.map(String).join(' ')); });
  });
  after(async () => { mock.restoreAll(); await portal.stop(); });

  it('says that the client secret is there, and nothing of it', async () => {
    await bootstrap();
    const log = lines.join('\n');
    assert.match(log, /Client secret/);
    assert.ok(!log.includes(SECRET.slice(0, 4)));
  });

  it('names a person by the id alone', async () => {
    const browser = portal.browser(FIRST);
    await browser.signIn();
    await browser.post('/account/delete', { confirm: FIRST.email });
    const log = lines.join('\n');
    assert.match(log, /person-1.*super-admin/);
    assert.match(log, /person-1 deleted their own account/);
    assert.ok(!log.includes('first@example.com'));
  });
});
