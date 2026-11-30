// Order S20: the direct link to deleting the account. The page every SDK's
// deleteAccountUrl() points at, in four languages, sending the person back to
// the app it came from.
//
//   node --test admin-portal/test/*.test.js   (part of `npm run test:unit`)

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { deletePage, deletedPage, DELETE_STRINGS } = require('../account');

const user = { sub: 'u1', email: 'ada@example.org' };
const appNames = new Map([['demoapp', 'Demo App']]);
const base = { user, memberOf: ['demoapp'], appNames, perApp: [{ appId: 'demoapp', subscription: { providerSubscriptionId: 'sub_1' } }], flash: '' };

describe('the deletion page', () => {
  it('speaks the four languages', () => {
    for (const [key, table] of Object.entries(DELETE_STRINGS)) {
      for (const lang of ['en', 'de', 'fr', 'es']) assert.ok(table[lang], `${key}.${lang}`);
    }
  });

  it('in German, names what happens and keeps the language and the app across the POST', () => {
    const html = deletePage({ ...base, lang: 'de', appId: 'demoapp', home: { name: 'Demo App', url: 'https://demoapp.example' } });
    assert.match(html, /Konto löschen/);
    assert.match(html, /<strong>Demo App<\/strong> werden aufgefordert/);
    assert.match(html, /Abonnements \(Demo App\) werden beendet/);
    assert.match(html, /name="lang" value="de"/);
    assert.match(html, /name="app" value="demoapp"/);
    assert.match(html, /href="https:\/\/demoapp\.example">Konto behalten</);
  });

  it('without an app, "keep" goes to the account page', () => {
    assert.match(deletePage({ ...base, lang: 'fr' }), /href="\/account">Conserver mon compte</);
  });

  it('escapes the address', () => {
    assert.match(deletePage({ ...base, user: { email: '<x>@y.z' } }), /&lt;x&gt;@y\.z/);
  });

  it('after the deletion, offers the way back to the app', () => {
    const html = deletedPage({ apps: [] }, 'es', { name: 'Demo App', url: 'https://demoapp.example' });
    assert.match(html, /Su cuenta se ha eliminado/);
    assert.match(html, /Volver a Demo App/);
  });
});
