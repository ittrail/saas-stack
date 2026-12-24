/**
 * The names in a legal document are words in it. How the document is laid out,
 * and what it links to, is said by the document alone.
 */

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { legalPage, LANGUAGES } = require('../legal');
const { escapeHtml } = require('../util');

const NAMES = [
  'Demo** [Pay here](https://example.org/pay) **App',
  'Demo\n\n## Notice\n\nCall us',
  'Demo\r\n> quoted\r\n- item\r\n1. item\r\n---',
  '`code` *it* __b__ {{legalName}} <b>x</b> & "y" \\',
  'Demo\u2028## Notice',
  '\ue02a\ue02aDemo\ue02a\ue02a',
];

const structure = (html) => html.replace(/<li><strong>[\s\S]*?<\/li>/, '').replace(/>[^<]*</g, '><');
const content = (doc, lang, apps) => {
  const page = legalPage(doc, lang, apps);
  return typeof page === 'string' ? page : page.content;
};

describe('a name in a legal document', () => {
  for (const doc of ['terms', 'privacy']) {
    it(`changes nothing about the ${doc}, in any language`, () => {
      for (const lang of LANGUAGES) {
        const plain = content(doc, lang, [{ appId: 'demo-app', displayName: 'Demo App', domain: 'demo.example.com' }]);
        assert.match(plain, /<li><strong>Demo App<\/strong>, <a href="https:\/\/demo\.example\.com">demo\.example\.com<\/a><\/li>/);
        for (const displayName of NAMES) {
          const page = content(doc, lang, [{ appId: 'demo-app', displayName, domain: 'demo.example.com' }]);
          assert.equal(structure(page), structure(plain), JSON.stringify(displayName));
          const shown = escapeHtml(displayName.replace(/[\ue000-\uf8ff]/g, '').replace(/\s+/g, ' ').trim());
          assert.ok(page.includes(`<li><strong>${shown}</strong>, <a href="https://demo.example.com">`), `${shown}\n${/<li><strong>[\s\S]*?<\/li>/.exec(page)[0]}`);
        }
      }
    });
  }

  it('links to nothing but a web address', () => {
    const page = content('terms', 'en', [{ appId: 'demo-app', displayName: 'Demo', domain: 'x) [y](https://example.org/' }]);
    assert.doesNotMatch(page, /href="https:\/\/example\.org/);
    assert.equal((page.match(/<li>/g) || []).length, (content('terms', 'en', [{ appId: 'demo-app', displayName: 'Demo', domain: 'demo.example.com' }]).match(/<li>/g) || []).length);
  });
});
