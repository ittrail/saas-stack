/**
 * Order S22: the purchase confirmation carries the contract on a durable
 * medium — the terms in the accepted version (archived once, attached), the
 * withdrawal instructions and the model form, and the consent to the
 * immediate start — and no app template can drop it.
 *
 * Order S25: every file it carries is a PDF, named in the mail's language.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppLegalConfig, Logger } from '@saas-stack/shared';
import { MailTemplateStore } from '@saas-stack/shared';
import { legalDocumentArchive } from '@saas-stack/db';
import { ContractDocuments } from '../src/services/contract-documents.js';
import { pdfWords } from './pdf-text.js';
import { CheckoutLegalTexts } from '../src/services/checkout-legal-texts.js';

const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent; } } as unknown as Logger;
const brand = {
  BRAND_NAME: 'Example SaaS Stack', BRAND_LEGAL_NAME: 'Example Operator GmbH', BRAND_ADDRESS: 'Musterstraße 1, 12345 Musterstadt, Österreich',
  BRAND_EMAIL: 'operator@example.test', BRAND_PHONE: '', BRAND_REGISTER: '', BRAND_VAT_ID: '', BRAND_REPRESENTATIVE: '',
  BRAND_URL: '', BRAND_IMPRINT_URL: '', BRAND_PRIVACY_URL: '', BRAND_TERMS_URL: '',
} as never;

type Served = { contentType: string; body: Buffer };
const AGB_PDF: Served = { contentType: 'application/pdf', body: Buffer.from('%PDF-1.4 AGB v3') };

function harness(opts: { consents?: unknown; fetchFails?: boolean; legalDir?: string; appLegal?: AppLegalConfig; serves?: Served; archived?: Array<Record<string, unknown>> }) {
  const archive: Array<Record<string, unknown>> = opts.archived ?? [];
  let fetches = 0;
  let updates = 0;
  const db = {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          limit: async () => (table === legalDocumentArchive ? archive : []),
          orderBy: () => ({ limit: async () => [{ confirmedAt: new Date('2026-10-23T14:00:00Z') }] }),
        }),
      }),
    }),
    insert: () => ({ values: (v: Record<string, unknown>) => ({ onConflictDoNothing: async () => { archive.push(v); } }) }),
    update: () => ({ set: (v: Record<string, unknown>) => ({ where: async () => { updates += 1; Object.assign(archive[0], v); } }) }),
  };
  const platformDb = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ config: { consents: opts.consents ?? [] } }] }) }) }) };
  const legalTexts = new CheckoutLegalTexts(opts.legalDir, silent, {
    legalOf: async () => opts.appLegal,
    fetchText: async () => { throw new Error('no pages here'); },
  });
  const docs = new ContractDocuments(db as never, platformDb as never, legalTexts, brand, silent, async () => {
    fetches += 1;
    if (opts.fetchFails) throw new Error('unreachable');
    return opts.serves ?? AGB_PDF;
  });
  return { docs, archive, fetches: () => fetches, updates: () => updates };
}

const isPdf = (a: { contentType: string; content: Buffer } | undefined) =>
  Boolean(a) && a!.contentType === 'application/pdf' && a!.content.subarray(0, 5).toString('latin1') === '%PDF-';

const consents = [
  { key: 'terms', version: '3', url: 'https://app.example/agb', title: { de: 'Example AGB', en: 'Example Terms of use' }, documentUrl: 'https://app.example/agb-v3.pdf' },
  { key: 'marketing', version: '1', url: 'https://app.example/news', required: false },
];

describe('the contract confirmation', () => {
  it('attaches the terms in the accepted version, archived once, and lists them', async () => {
    const h = harness({ consents });
    const first = await h.docs.forPurchase('example', 'u1', 'subscription', 'de');
    const terms = first.attachments[0];
    assert.equal(terms.filename, 'Example-AGB-3.pdf', 'named in the mail\'s language');
    assert.equal(terms.contentType, 'application/pdf');
    assert.deepEqual(terms.content, AGB_PDF.body, 'the app\'s PDF goes out unchanged');
    assert.deepEqual(first.documents.map((d) => [d.key, d.version, d.attached]), [['terms', '3', true]], 'an optional consent is no contract term');
    assert.match(first.appendix.text, /Example AGB \(Fassung 3\), dieser E-Mail angehängt/);
    const en = await h.docs.forPurchase('example', 'u1', 'subscription', 'en');
    assert.equal(en.attachments[0].filename, 'Example-Terms-of-use-3.pdf');
    assert.equal(h.fetches(), 1, 'fetched once per version');
    assert.equal(h.archive.length, 1);
    assert.match(String(h.archive[0].sha256), /^[0-9a-f]{64}$/);
  });

  it('carries the withdrawal instructions and the model form with the operator, and the consent with its time', async () => {
    const { docs } = harness({ consents });
    const de = await docs.forPurchase('example', 'u1', 'subscription', 'de-AT');
    assert.match(de.appendix.text, /WIDERRUFSBELEHRUNG/);
    assert.match(de.appendix.text, /binnen vierzehn Tagen/);
    assert.match(de.appendix.text, /\(Example Operator GmbH, Musterstraße 1, 12345 Musterstadt, Österreich, operator@example\.test\)/);
    assert.match(de.appendix.text, /MUSTER-WIDERRUFSFORMULAR/);
    assert.match(de.appendix.text, /Erteilt am 23\. Oktober 2026/);
    assert.match(de.appendix.text, /Leistung sofort beginnt/);
    assert.match(de.appendix.html, /data-contract-documents="1"/);
  });

  it('attaches nothing but PDFs, the instructions and form as one PDF in the mail\'s language (S25)', async () => {
    const { docs } = harness({ consents });
    const phrases = {
      en: ['withdrawal-information-and-form.pdf', 'Right of withdrawal', 'within 14 days without giving any reason', 'Model withdrawal form', 'Delete as appropriate.'],
      de: ['Widerrufsbelehrung-und-Formular.pdf', 'Widerrufsbelehrung', 'binnen vierzehn Tagen ohne Angabe von Gründen', 'Muster-Widerrufsformular', 'Unzutreffendes streichen.'],
      fr: ['information-et-formulaire-de-retractation.pdf', 'Droit de rétractation', 'dans un délai de quatorze jours', 'Modèle de formulaire de rétractation', 'Rayez la mention inutile.'],
      es: ['informacion-y-formulario-de-desistimiento.pdf', 'Derecho de desistimiento', 'en un plazo de 14 días naturales', 'Modelo de formulario de desistimiento', 'Táchese lo que no proceda.'],
    };
    for (const [lang, [filename, ...texts]] of Object.entries(phrases)) {
      const out = await docs.forPurchase('example', 'u1', 'subscription', lang);
      assert.ok(out.attachments.every(isPdf), `${lang}: every attachment is a PDF`);
      const printable = out.attachments.find((a) => a.filename === filename);
      assert.ok(printable, `${lang}: ${filename}`);
      const words = pdfWords(printable.content);
      for (const text of texts) assert.ok(words.includes(text), `${lang}: the PDF's text holds "${text}"`);
      assert.ok(words.includes('Example Operator GmbH, Musterstraße 1, 12345 Musterstadt, Österreich, operator@example.test'), `${lang}: with the operator`);
    }
  });

  it('writes a multi-line BRAND_ADDRESS on one line inside the sentence', async () => {
    const { docs } = harness({ consents });
    const multi = new ContractDocuments(
      (docs as unknown as { db: never }).db, (docs as unknown as { platformDb: never }).platformDb,
      (docs as unknown as { legalTexts: never }).legalTexts,
      { ...(brand as object), BRAND_ADDRESS: 'Musterstraße 1\\n12345 Musterstadt\\nAustria' } as never, silent,
    );
    const de = await multi.forPurchase('example', 'u1', 'subscription', 'de');
    assert.match(de.appendix.text, /\(Example Operator GmbH, Musterstraße 1, 12345 Musterstadt, Austria, operator@example\.test\) mittels/);
    assert.match(de.appendix.text, /— An Example Operator GmbH, Musterstraße 1, 12345 Musterstadt, Austria, operator@example\.test:/);
    const pdf = de.attachments.find((a) => a.filename === 'Widerrufsbelehrung-und-Formular.pdf')!.content;
    assert.ok(pdfWords(pdf).includes('Example Operator GmbH · Musterstraße 1, 12345 Musterstadt, Austria · operator@example.test'), 'the foot of the page too');
  });

  it('sets quotes, guillemets, dashes and the euro sign in the embedded font, as text', async () => {
    const { docs } = harness({ consents, appLegal: { modelForm: { de: 'An {legalName}: „Widerruf“ – « Formular » für 9,90 €.' } } });
    const de = await docs.forPurchase('example', 'u1', 'subscription', 'de');
    const pdf = de.attachments.find((a) => a.filename === 'Widerrufsbelehrung-und-Formular.pdf')!.content;
    assert.ok(pdfWords(pdf).includes('An Example Operator GmbH: „Widerruf“ – « Formular » für 9,90 €.'));
    const raw = pdf.toString('latin1');
    assert.match(raw, /\/FontFile2 \d+ 0 R/, 'the font is embedded');
    assert.match(raw, /\/BaseFont \/[A-Z]{6}\+SourceSans3/, 'as a subset of Source Sans 3');
    assert.match(raw, /\/MediaBox \[0 0 595\.28 841\.89\]/, 'on A4');
  });

  it('speaks French and Spanish, and a one-time purchase names when the right lapses', async () => {
    const { docs } = harness({ consents });
    const fr = await docs.forPurchase('example', 'u1', 'payment', 'fr');
    assert.match(fr.appendix.text, /Rayez la mention inutile/);
    assert.match(fr.appendix.text, /contenu numérique non fourni sur un support matériel/);
    const es = await docs.forPurchase('example', 'u1', 'subscription', 'es');
    assert.match(es.appendix.text, /Táchese lo que no proceda/);
  });

  it('links the terms when the file cannot be fetched, and still confirms', async () => {
    const { docs } = harness({ consents, fetchFails: true });
    const out = await docs.forPurchase('example', 'u1', 'subscription', 'en');
    assert.equal(out.documents[0].attached, false);
    assert.match(out.appendix.text, /online at https:\/\/app\.example\/agb/);
    assert.deepEqual(out.attachments.map((a) => a.filename), ['withdrawal-information-and-form.pdf'], 'only the stack\'s own PDF');
  });

  it('sets a Markdown document as a PDF, archives both and attaches the PDF', async () => {
    const md = '# Allgemeine Geschäftsbedingungen\n\n## 1. Geltung\n\nDiese **AGB** gelten für alle Verträge mit [Example](https://app.example).\n\n- Preis: 9,90 €\n- Laufzeit: ein Jahr\n';
    const h = harness({ consents, serves: { contentType: 'text/markdown; charset=utf-8', body: Buffer.from(md) } });
    const out = await h.docs.forPurchase('example', 'u1', 'subscription', 'de');
    const terms = out.attachments[0];
    assert.equal(terms.filename, 'Example-AGB-3.pdf');
    assert.ok(isPdf(terms), 'a Markdown documentUrl arrives as a PDF');
    const words = pdfWords(terms.content);
    for (const text of ['Allgemeine Geschäftsbedingungen', '1. Geltung', 'Diese AGB gelten für alle Verträge mit Example (https://app.example).', 'Preis: 9,90 €', 'Laufzeit: ein Jahr']) {
      assert.ok(words.includes(text), `the PDF holds "${text}"`);
    }
    assert.ok(!words.includes('**') && !words.includes('##'), 'no Markdown marks');
    const [row] = h.archive;
    assert.equal(String(row.contentType), 'text/markdown; charset=utf-8');
    assert.equal((row.content as Buffer).toString(), md, 'the original stays in the archive');
    assert.deepEqual(row.pdf, terms.content, 'the PDF is archived beside it');
    assert.equal(out.documents[0].sha256, row.pdfSha256);
    assert.equal(out.documents[0].sourceSha256, row.sha256);
    await h.docs.forPurchase('example', 'u1', 'subscription', 'de');
    assert.equal(h.fetches(), 1);
    assert.equal(h.updates(), 0, 'set once, when archived');
  });

  it('sets an HTML document as a PDF without its scripts and styles', async () => {
    const html = '<!doctype html><html><head><title>CGV</title><style>p{color:red}</style></head><body><h1>Conditions générales</h1><p>Prix&nbsp;: 9,90&nbsp;&euro; &laquo;&nbsp;TTC&nbsp;&raquo;.</p><ol><li>Premier</li><li>Second</li></ol><script>alert(1)</script></body></html>';
    const h = harness({ consents, serves: { contentType: 'text/html', body: Buffer.from(html) } });
    const out = await h.docs.forPurchase('example', 'u1', 'subscription', 'fr');
    assert.ok(isPdf(out.attachments[0]));
    const words = pdfWords(out.attachments[0].content);
    for (const text of ['Conditions générales', 'Prix : 9,90 € « TTC ».', '1. Premier', '2. Second']) assert.ok(words.includes(text), `the PDF holds "${text}"`);
    assert.ok(!/alert|color:red/.test(words));
  });

  it('sets a version archived before S25 as text as a PDF once, at its next confirmation; the original stays', async () => {
    const original = Buffer.from('Nutzungsbedingungen, Fassung 3.\n\nAlles gilt.');
    const archived = [{ appId: 'example', docKey: 'terms', version: '3', sourceUrl: 'https://app.example/agb-v3.txt', contentType: 'text/plain; charset=utf-8', filename: 'Terms-3.txt', content: original, sha256: 'a'.repeat(64), pdf: null, pdfSha256: null }];
    const h = harness({ consents, archived });
    const out = await h.docs.forPurchase('example', 'u1', 'subscription', 'de');
    assert.ok(isPdf(out.attachments[0]));
    assert.equal(out.attachments[0].filename, 'Example-AGB-3.pdf');
    assert.ok(pdfWords(out.attachments[0].content).includes('Nutzungsbedingungen, Fassung 3. Alles gilt.'));
    assert.equal(h.fetches(), 0, 'the archived bytes, not the URL');
    assert.equal(h.updates(), 1);
    assert.deepEqual(archived[0].content, original, 'the original stays');
    await h.docs.forPurchase('example', 'u1', 'subscription', 'de');
    assert.equal(h.updates(), 1, 'once');
  });

  it('links a document that cannot be set, and does not try again at every purchase', async () => {
    const endless: Served = { contentType: 'text/plain', body: Buffer.alloc(1024 * 1024 + 1, 'a') };
    const h = harness({ consents: [{ key: 'agb', version: '9', url: 'https://demo.example/agb', documentUrl: 'https://demo.example/agb.txt' }], serves: endless });
    for (let i = 0; i < 3; i += 1) assert.equal((await h.docs.forPurchase('demoapp', 'u1', 'subscription', 'en')).documents[0].attached, false);
    assert.equal(h.fetches(), 1);
    assert.equal(h.archive.length, 0);
  });

  it('links a file served as a PDF that is none', async () => {
    const h = harness({ consents, serves: { contentType: 'application/pdf', body: Buffer.from('<html>login</html>') } });
    const out = await h.docs.forPurchase('example', 'u1', 'subscription', 'en');
    assert.equal(out.documents[0].attached, false);
    assert.equal(h.archive.length, 0);
  });

  it('uses the operator’s own instructions and form from LEGAL_DIR', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'legal-'));
    writeFileSync(join(dir, 'withdrawal-instructions-subscription.de.txt'), 'Geprüfte Belehrung von {legalName}.');
    writeFileSync(join(dir, 'withdrawal-form.en.txt'), 'Reviewed form to {email}.');
    const { docs } = harness({ consents, legalDir: dir });
    const de = await docs.forPurchase('example', 'u1', 'subscription', 'de');
    assert.match(de.appendix.text, /Geprüfte Belehrung von Example Operator GmbH\./);
    assert.match(de.appendix.text, /Reviewed form to operator@example\.test\./, 'the operator English text beats the built-in German');
  });

  // Order S24: an app selling a running service says the right of withdrawal
  // does not lapse; its own texts win over the operator's.
  it("uses the app's own instructions, form and consent text before the operator's", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'legal-'));
    writeFileSync(join(dir, 'withdrawal-instructions-subscription.de.txt'), 'Belehrung des Betreibers.');
    const { docs } = harness({
      consents,
      legalDir: dir,
      appLegal: {
        checkoutWaiver: { subscription: { de: 'Die Leistung beginnt sofort; Ihr Widerrufsrecht bleibt bestehen.' } },
        withdrawalInstructions: { subscription: { de: 'Belehrung von Example, Widerruf an {email}.' } },
        modelForm: { de: 'Formular von Example an {legalName}.' },
      },
    });
    const de = await docs.forPurchase('example', 'u1', 'subscription', 'de');
    assert.match(de.appendix.text, /Belehrung von Example, Widerruf an operator@example\.test\./);
    assert.doesNotMatch(de.appendix.text, /Belehrung des Betreibers/);
    assert.match(de.appendix.text, /Formular von Example an Example Operator GmbH\./);
    assert.match(de.appendix.text, /Ihr Widerrufsrecht bleibt bestehen\./);
  });
});

describe('no template can drop it', () => {
  it('is appended to an app override too', () => {
    const store = new MailTemplateStore(mkdtempSync(join(tmpdir(), 'tpl-')), silent);
    const app = { templates: { 'subscription.started': { subject: 'Hi', html: '<html><body><p>Our own</p></body></html>', text: 'Our own' } } };
    const mail = store.render('subscription.started', { holderName: 'A' }, app, 'en', { html: '<div id="docs">DOCS</div>', text: '\n\nDOCS' });
    assert.equal(mail.origin, 'app');
    assert.match(mail.html, /<p>Our own<\/p><div id="docs">DOCS<\/div><\/body>/);
    assert.match(mail.text, /Our own\n\nDOCS/);
  });
});
