/**
 * An operator deletes a person's account: a suspended one only when they say
 * so, and an app that has not confirmed is named.
 */

const assert = require('node:assert/strict');
const { after, before, beforeEach, describe, it } = require('node:test');
const { startPortal, keycloakAnswers } = require('./support/portal');

const ID = '0b0e9a4c-3f5c-4f0e-9d55-6a1c7f0b2d11';

describe('deleting a person', () => {
  let portal;
  let browser;
  let suspension;
  let unconfirmed;
  const orders = () => portal.calls.filter((c) => c.path.endsWith('/delete')).map((c) => c.body);
  before(async () => {
    portal = await startPortal({
      backend: (call) => {
        const person = { userId: ID, email: 'person@example.com', enabled: !suspension, suspension, apps: ['demo-app'], attributes: {} };
        if (call.path.endsWith('/delete')) return { data: { appDeletion: 'success', keycloakDeletion: 'success', unconfirmed } };
        if (call.path === `/internal/users/${ID}` || call.path === `/api/v1/demo-app/users/${ID}`) return { data: { data: person } };
        if (call.path === '/api/v1/apps') return { data: { apps: [{ appId: 'demo-app', displayName: 'Demo' }] } };
        return keycloakAnswers(call) || { data: { data: [] } };
      },
    });
    browser = portal.browser();
    await browser.signIn();
  });
  after(() => portal.stop());
  beforeEach(() => { suspension = null; unconfirmed = []; portal.calls.length = 0; });

  for (const [page, form] of [[`/users/${ID}`, { appId: 'demo-app' }], [`/apps/demo-app/users/${ID}`, {}]]) {
    it(`${page.startsWith('/users') ? 'in the directory' : 'in an app'} asks once more when the account is suspended`, async () => {
      const field = /name="evenIfSuspended" value="true" required/;
      assert.doesNotMatch((await browser.get(page)).text, field);
      suspension = { at: '2026-01-02T03:04:05Z', by: 'ops@example.com', reason: '' };
      assert.match((await browser.get(page)).text, field);

      await browser.post(`${page}/gdpr-delete`, form);
      await browser.post(`${page}/gdpr-delete`, { ...form, evenIfSuspended: 'true' });
      assert.deepEqual(orders().map((body) => body ?? null), [null, { evenIfSuspended: true }]);
    });

    it(`${page.startsWith('/users') ? 'in the directory' : 'in an app'} names the apps that have not confirmed`, async () => {
      unconfirmed = ['other-app'];
      await browser.post(`${page}/gdpr-delete`, form);
      const { text } = await browser.get('/users');
      assert.match(text, /alert-warning/);
      assert.match(text, new RegExp(`other-app did NOT confirm.*/api/v1/apps/other-app/users/${ID}/delete`));
    });
  }
});
