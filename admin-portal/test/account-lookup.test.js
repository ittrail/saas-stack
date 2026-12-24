/**
 * "Which applications does this person use?" has an answer, or no answer. No
 * answer is never taken for "none".
 */

const assert = require('node:assert/strict');
const { after, before, beforeEach, describe, it } = require('node:test');
const { startPortal, keycloakAnswers } = require('./support/portal');

const PERSON = { sub: 'person-1', email: 'person@example.com', name: 'Pia Person', email_verified: true };

describe('a person\'s own account', () => {
  let portal;
  let browser;
  let lookup;
  let erased;
  const changes = () => portal.calls.filter((c) => c.method !== 'GET' && c.service !== 'keycloak').map((c) => `${c.method} ${c.service} ${c.path}`);

  before(async () => {
    portal = await startPortal({
      backend: (call) => keycloakAnswers(call)
        || (call.path === '/internal/users/person-1' && lookup)
        || (call.path === '/api/v1/apps' && { data: { apps: [{ appId: 'demo-app', displayName: 'Demo', domain: 'demo.example.com' }] } })
        || (erased && call.path.endsWith('/delete') && { data: erased })
        || { data: { data: null } },
    });
    browser = portal.browser(PERSON);
    await browser.signIn();
  });
  after(() => portal.stop());
  beforeEach(() => { portal.calls.length = 0; });

  for (const status of [404, 429, 500, 502]) {
    it(`is left alone when the lookup answers ${status}`, async () => {
      lookup = { status, data: { error: 'x' } };
      const posted = await browser.post('/account/delete', { confirm: PERSON.email });
      assert.equal(posted.status, 302);
      assert.equal(posted.location, '/account/delete');
      assert.deepEqual(changes(), []);

      await browser.post('/account/delete', { confirm: PERSON.email, lang: 'de' });
      lookup = { data: { data: { apps: ['demo-app'] } } };
      const page = await browser.get('/account/delete?lang=de');
      assert.match(page.text, /Ihr Konto wurde NICHT gelöscht: Ihr Konto konnte gerade nicht gelesen werden\./);
    });

    it(`is not shown as unused when the lookup answers ${status}`, async () => {
      lookup = { status, data: { error: 'x' } };
      for (const path of ['/account', '/account/delete']) {
        const page = await browser.get(path);
        assert.equal(page.status, 503, path);
        assert.match(page.text, /could not be read just now/, path);
        assert.doesNotMatch(page.text, /not signed in to any application|nothing to export|not used any application/i, path);
      }
      await browser.post('/account/export');
      lookup = { data: { data: { apps: ['demo-app'] } } };
      assert.match((await browser.get('/account')).text, /The export failed: Your account could not be read just now\./);
    });
  }

  it('is erased across the applications it uses, and through any of them when it uses none', async () => {
    lookup = { data: { data: { apps: ['demo-app'] } } };
    await browser.post('/account/delete', { confirm: PERSON.email });
    assert.deepEqual(changes(), ['POST platform /api/v1/apps/demo-app/users/person-1/delete']);

    portal.calls.length = 0;
    lookup = { data: { data: { apps: [] } } };
    await browser.signIn();
    const done = await browser.post('/account/delete', { confirm: PERSON.email });
    assert.match(done.text, /account-deleted/);
    assert.deepEqual(changes(), ['POST platform /api/v1/apps/demo-app/users/person-1/delete']);
  });

  it('says which applications have not confirmed the deletion', async () => {
    lookup = { data: { data: { apps: ['demo-app'] } } };
    erased = { apps: [{ appId: 'demo-app', appDeletion: 'success' }], unconfirmed: ['other-app'] };
    try {
      await browser.signIn();
      const done = await browser.post('/account/delete', { confirm: PERSON.email, lang: 'de' });
      assert.match(done.text, /Noch nicht bestätigt: other-app\./);
    } finally {
      erased = undefined;
    }
  });
});
