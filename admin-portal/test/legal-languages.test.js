// The portal's legal pages in every language they ship in (order item S12:
// every customer-facing legal text in English, German, French and Spanish).
// What a reader's `?lang=` and Accept-Language resolve to, that every shipped
// template exists in every language and asks for exactly the placeholders the
// English one does, and that a rendered page is in the language it says.
// No stack: the documents are the files in admin-portal/legal/.
//
//   node --test admin-portal/test/*.test.js   (part of `npm run test:unit`)

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, it } = require('node:test');

// Point LEGAL_DIR at a directory with nothing in it, so every page below comes
// from the shipped template and not from whatever a machine has mounted at
// the default /etc/saas-stack/legal.
process.env.LEGAL_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'legal-empty-'));

const {
  DOCUMENTS,
  LANGUAGES,
  TEMPLATE_DIR,
  NOTE,
  LABELS,
  TEMPLATE_ERROR,
  resolveLanguage,
  legalPage,
  fillTemplate,
} = require('../legal');

const SHIPPED = ['en', 'de', 'fr', 'es'];

/** Every mustache tag in a template, sigil included: `{{#email}}`, `{{/email}}`, `{{legalName}}`. */
function placeholders(markdown) {
  return new Set(markdown.match(/\{\{[#^/]?\s*[\w.]+\s*\}\}/g) || []);
}

/** The heading levels of a template, in order — its section structure. */
function headings(markdown) {
  return markdown.split(/\r?\n/).filter((l) => /^#{1,6}\s/.test(l)).map((l) => l.match(/^#+/)[0].length);
}

function template(doc, lang) {
  return fs.readFileSync(path.join(TEMPLATE_DIR, `${doc}.${lang}.md`), 'utf8');
}

describe('which language a reader gets', () => {
  it('ships English, German, French and Spanish', () => {
    assert.deepEqual(LANGUAGES, SHIPPED);
  });

  it('takes an explicit ?lang= for every shipped language, over Accept-Language', () => {
    assert.equal(resolveLanguage('fr', 'de-DE,de;q=0.9'), 'fr');
    assert.equal(resolveLanguage('es', 'de-DE,de;q=0.9'), 'es');
    assert.equal(resolveLanguage('FR', ''), 'fr');
    assert.equal(resolveLanguage(' es ', undefined), 'es');
  });

  it('negotiates fr-FR and es-ES, and region variants, to their base language', () => {
    assert.equal(resolveLanguage(undefined, 'fr-FR'), 'fr');
    assert.equal(resolveLanguage(undefined, 'es-ES'), 'es');
    assert.equal(resolveLanguage(undefined, 'fr-CH,fr;q=0.9,en;q=0.8'), 'fr');
    assert.equal(resolveLanguage(undefined, 'es-419,es;q=0.9'), 'es');
    assert.equal(resolveLanguage(undefined, 'it-IT,es;q=0.7,en;q=0.5'), 'es', 'the best language that ships wins');
  });

  it('falls back to English for an unknown ?lang= or a language that does not ship', () => {
    assert.equal(resolveLanguage('it', 'fr-FR'), 'fr', 'an unshipped ?lang= defers to Accept-Language');
    assert.equal(resolveLanguage(undefined, 'it-IT'), 'en');
    assert.equal(resolveLanguage('xx', ''), 'en');
  });
});

describe('the shipped templates', () => {
  for (const doc of Object.keys(DOCUMENTS)) {
    const english = template(doc, 'en');

    for (const lang of SHIPPED.filter((l) => l !== 'en')) {
      it(`${doc}.${lang}.md exists and asks for exactly the placeholders ${doc}.en.md does`, () => {
        assert.ok(fs.existsSync(path.join(TEMPLATE_DIR, `${doc}.${lang}.md`)), `${doc}.${lang}.md is missing`);
        assert.deepEqual([...placeholders(template(doc, lang))].sort(), [...placeholders(english)].sort());
      });

      it(`${doc}.${lang}.md keeps the section structure of ${doc}.en.md`, () => {
        assert.deepEqual(headings(template(doc, lang)), headings(english));
      });

      it(`${doc}.${lang}.md fills without error with everything set and with nothing set`, () => {
        const full = {
          brandName: 'B', legalName: 'L', address: 'A', addressInline: 'A', email: 'e@x.test', phone: '1',
          register: 'R', vatId: 'V', representative: 'P', portalUrl: 'https://p', accountUrl: 'https://a',
          imprintUrl: 'https://i', privacyUrl: 'https://pr', termsUrl: 'https://t', termsVersion: '1',
          paymentProvider: 'Stripe', stripe: true, paddle: true,
          apps: [{ name: 'App', domain: 'app.test', url: 'https://app.test' }],
        };
        for (const vars of [full, {}]) {
          const filled = fillTemplate(template(doc, lang), vars);
          assert.doesNotMatch(filled, /\{\{/, 'no placeholder survives');
        }
      });
    }
  }
});

describe('a rendered page', () => {
  for (const lang of SHIPPED) {
    it(`renders every document from the ${lang} template, titled and marked in ${lang}`, () => {
      for (const doc of Object.keys(DOCUMENTS)) {
        const page = legalPage(doc, lang, [{ appId: 'demo', displayName: 'Demo', domain: 'demo.test' }]);
        assert.equal(page.lang, lang, `${doc} is served in ${lang}`);
        assert.equal(page.origin, 'template');
        assert.equal(page.title, DOCUMENTS[doc][lang]);
        assert.match(page.content, new RegExp(`<article class="legal" lang="${lang}"`));
        assert.doesNotMatch(page.content, /\{\{/, 'no placeholder survives');
        assert.match(page.content, /Demo/, 'the application list is filled in');
      }
    });
  }

  it('translates every piece of page chrome into every shipped language', () => {
    for (const lang of SHIPPED) {
      assert.ok(NOTE[lang], `template note in ${lang}`);
      assert.ok(LABELS[lang]?.language && LABELS[lang]?.other, `toolbar labels in ${lang}`);
      assert.match(TEMPLATE_ERROR[lang] || '', /\{0\}/, `templating error in ${lang}`);
      for (const doc of Object.keys(DOCUMENTS)) assert.ok(DOCUMENTS[doc][lang], `${doc} name in ${lang}`);
    }
  });

  it('shows the French chrome on a French page, and links every shipped language', () => {
    const page = legalPage('privacy', 'fr', []);
    assert.match(page.content, /Langue/);
    assert.match(page.content, /Autres documents/);
    assert.match(page.content, /Mentions légales/);
    assert.match(page.content, /data-testid="legal-template-note"[^>]*>Modèle/);
    for (const lang of ['en', 'de', 'es']) assert.match(page.content, new RegExp(`hreflang="${lang}"`));
    assert.match(page.content, /<strong>FR<\/strong>/);
  });

  it('shows the Spanish chrome on a Spanish page', () => {
    const page = legalPage('imprint', 'es', []);
    assert.match(page.content, /Idioma/);
    assert.match(page.content, /Otros documentos/);
    assert.match(page.content, /Condiciones de uso de la plataforma/);
    assert.match(page.content, /data-testid="legal-template-note"[^>]*>Plantilla/);
  });
});
