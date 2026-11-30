/**
 * Order S3: the stack's mail in four languages, from every layer — the files
 * shipped in the image, an app's override, and the built-in last resort.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { join } from 'node:path';
import { mkdtempSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {
  MailTemplateStore, MAIL_TEMPLATE_KEYS, MAIL_LOCALES, normalizeMailLocale, overridePart,
} from '../src/mail-templates.js';

const silent = { info() {}, warn() {}, error() {}, debug() {} } as never;
const REPO_TEMPLATES = join(import.meta.dirname, '..', '..', '..', 'mail-templates');

const sample = {
  holderName: 'Ada', brandName: 'Demo App', appName: 'Demo App', planName: 'Alles', previousPlanName: 'Plus',
  amountDisplay: '49,99 €', amount: '49.99', currency: 'EUR', paidAmount: '49.99', periodEnd: '23. Oktober 2027',
  receivedAt: '23. Oktober 2026, 14:05 UTC', daysRemaining: 14, yearly: true, billingCycle: 'yearly',
  manageUrl: 'https://auth.example/apps/demoapp/plan', cancelUrl: 'https://auth.example/apps/demoapp/cancel',
  portalUrl: 'https://demoapp.example', supportEmail: 'help@demoapp.example', licenseKey: 'KEY', expiresAt: 'x', graceUntil: 'y',
  contracts: [{ planName: 'Alles', endsAt: '23. Oktober 2027' }], storeContracts: [], notFound: false,
  credits: [{ amount: 10, name: 'Credits' }], legalName: 'Example Operator GmbH', legalAddressLines: ['Street 1'],
};

function storeWith(files: Record<string, string>): MailTemplateStore {
  const dir = mkdtempSync(join(tmpdir(), 'mailtpl-'));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  return new MailTemplateStore(dir, silent);
}

describe('the language a tag names', () => {
  it('reduces a region to its language and refuses the ones the mail does not ship in', () => {
    assert.equal(normalizeMailLocale('de-AT'), 'de');
    assert.equal(normalizeMailLocale('fr_CA'), 'fr');
    assert.equal(normalizeMailLocale('ES'), 'es');
    assert.equal(normalizeMailLocale('it'), null);
    assert.equal(normalizeMailLocale(''), null);
    assert.equal(normalizeMailLocale(undefined), null);
  });
});

describe('the files shipped in the image', () => {
  const store = new MailTemplateStore(REPO_TEMPLATES, silent);

  for (const lang of MAIL_LOCALES) {
    it(`render every key in ${lang} from the defaults layer, never the built-in`, () => {
      for (const key of MAIL_TEMPLATE_KEYS) {
        const mail = store.render(key, sample, undefined, lang);
        assert.equal(mail.origin, 'defaults', `${key}/${lang} fell back to ${mail.origin}`);
        assert.ok(mail.subject && mail.html && mail.text, `${key}/${lang}`);
        assert.match(mail.html, new RegExp(`<html lang="${lang}"`), `${key}/${lang} layout lang`);
      }
    });
  }

  it('ship a German, French and Spanish file for every part of every key, and for the layout', () => {
    const files = new Set(readdirSync(REPO_TEMPLATES));
    for (const lang of ['de', 'fr', 'es']) {
      for (const key of MAIL_TEMPLATE_KEYS) {
        for (const part of ['subject.txt', 'html', 'txt']) {
          assert.ok(files.has(`${key}.${lang}.${part}`), `${key}.${lang}.${part}`);
        }
      }
      assert.ok(files.has(`_layout.${lang}.html`) && files.has(`_layout.${lang}.txt`), `_layout.${lang}`);
    }
  });

  it('the renewal reminder says what silence means (KSchG § 6 Abs. 1 Z 2) and that cancelling is free until then, in every language', () => {
    const marks: Record<string, [RegExp, RegExp]> = {
      en: [/silence counts as agreement/, /cancel free of charge/],
      de: [/Schweigen gilt als Zustimmung/, /kostenlos kündigen/],
      fr: [/silence vaut acceptation/, /sans frais/],
      es: [/silencio se considerará aceptación/, /sin coste/],
    };
    for (const [lang, [silence, free]] of Object.entries(marks)) {
      for (const st of [store, new MailTemplateStore(mkdtempSync(join(tmpdir(), 'empty-')), silent)]) {
        const mail = st.render('subscription.renewal_upcoming', sample, undefined, lang as never);
        assert.match(mail.text, silence, `${lang} text`);
        assert.match(mail.text, free, `${lang} text`);
      }
    }
  });

  // Order S23: buying once while a subscription runs. The confirmation names
  // what went back to the card — or, for a store subscription, that it keeps
  // running and is cancelled in the store. Without either, it says neither.
  it('the lifetime confirmation names a refund, or the store subscription that keeps running, in every language', () => {
    const marks: Record<string, [RegExp, RegExp]> = {
      en: [/39,99 €.*refunded to your original payment method/s, /cancel it in App Store.*1 May 2027/s],
      de: [/39,99 €.*ursprüngliches Zahlungsmittel erstattet/s, /kündigen Sie es in App Store.*1 May 2027/s],
      fr: [/39,99 €.*remboursée sur votre moyen de paiement d'origine/s, /résiliez-le dans App Store.*1 May 2027/s],
      es: [/39,99 €.*reembolsado a su medio de pago original/s, /cancélela en App Store.*1 May 2027/s],
    };
    const shipped = store;
    for (const [lang, [refunded, storeLine]] of Object.entries(marks)) {
      for (const st of [shipped, new MailTemplateStore(mkdtempSync(join(tmpdir(), 'empty-')), silent)]) {
        const withRefund = st.render('purchase.lifetime', { ...sample, refundDisplay: '39,99 €' }, undefined, lang as never);
        assert.match(withRefund.text, refunded, `${lang} refund text`);
        assert.match(withRefund.html, /39,99 €/, `${lang} refund html`);
        const withStore = st.render('purchase.lifetime', { ...sample, storeName: 'App Store', storeUntil: '1 May 2027' }, undefined, lang as never);
        assert.match(withStore.text, storeLine, `${lang} store text`);
        const plain = st.render('purchase.lifetime', sample, undefined, lang as never);
        assert.doesNotMatch(plain.text, /39,99|App Store/, `${lang} says neither without either`);
      }
    }
  });

  it('the release mail names who released the licence, in every language, shipped and built-in', () => {
    const marks: Record<string, [RegExp, RegExp]> = {
      en: [/Released by: you\./, /Released by: the operator\./],
      de: [/Freigegeben durch: Sie\./, /Freigegeben durch: den Betreiber\./],
      fr: [/Libérée par : vous\./, /Libérée par : l'opérateur\./],
      es: [/Liberada por: usted\./, /Liberada por: el operador\./],
    };
    for (const [lang, [byHolder, byOperator]] of Object.entries(marks)) {
      for (const st of [store, new MailTemplateStore(mkdtempSync(join(tmpdir(), 'empty-')), silent)]) {
        const holder = st.render('license.released', { ...sample, releasedByOperator: false }, undefined, lang as never);
        const operator = st.render('license.released', { ...sample, releasedByOperator: true }, undefined, lang as never);
        assert.match(holder.text.replace(/\s+/g, ' '), byHolder, `${lang} holder text`);
        assert.match(operator.text.replace(/\s+/g, ' '), byOperator, `${lang} operator text`);
        assert.match(holder.html, byHolder, `${lang} holder html`);
      }
    }
  });

  // Ruling 9: a release names the installation it moves to. The mail names it
  // by its first six characters and says the old one is done; an open
  // (operator) release keeps the open wording.
  it('the release mail names the target installation when there is one, in every language, shipped and built-in', () => {
    const marks: Record<string, { moved: RegExp; gone: RegExp; open: RegExp; subject: RegExp }> = {
      en: { moved: /now bound to installation bbbbbb…/, gone: /previous installation cannot use it any more/, open: /next installation that renews it takes it over/, subject: /moved/ },
      de: { moved: /jetzt an die Installation bbbbbb… gebunden/, gone: /bisherige Installation kann sie nicht mehr verwenden/, open: /nächste Installation, die sie erneuert, übernimmt sie/, subject: /umgezogen/ },
      fr: { moved: /désormais liée à l'installation bbbbbb…/, gone: /installation précédente ne peut plus l'utiliser/, open: /prochaine installation qui la renouvelle la reprend/, subject: /transférée/ },
      es: { moved: /ahora vinculada a la instalación bbbbbb…/, gone: /instalación anterior ya no puede usarla/, open: /próxima instalación que la renueve la asume/, subject: /trasladada/ },
    };
    for (const [lang, m] of Object.entries(marks)) {
      for (const st of [store, new MailTemplateStore(mkdtempSync(join(tmpdir(), 'empty-')), silent)]) {
        const moved = st.render('license.released', { ...sample, releasedByOperator: false, targetPrefix: 'bbbbbb' }, undefined, lang as never);
        const flat = moved.text.replace(/\s+/g, ' ');
        assert.match(flat, m.moved, `${lang} moved text (${moved.origin})`);
        assert.match(flat, m.gone, `${lang} moved text (${moved.origin})`);
        assert.doesNotMatch(flat, m.open, `${lang} a move does not read as an open release`);
        assert.match(moved.html, m.moved, `${lang} moved html`);
        assert.match(moved.subject, m.subject, `${lang} moved subject`);
        const open = st.render('license.released', { ...sample, releasedByOperator: true, targetPrefix: '' }, undefined, lang as never);
        assert.match(open.text.replace(/\s+/g, ' '), m.open, `${lang} open text`);
        assert.doesNotMatch(open.text, /bbbbbb/, `${lang} open names no target`);
        assert.doesNotMatch(open.subject, m.subject, `${lang} open subject`);
      }
    }
  });

  // A refusal can come from a renewal that named no installation at all (an
  // older Example, an unreadable id file), and a copy of the key needs a remedy.
  it('the bound-elsewhere mail fits a renewal without an installation id and says to contact support, in every language, shipped and built-in', () => {
    const marks: Record<string, [RegExp, RegExp, RegExp]> = {
      en: [/did not say which it is/, /installation's id/, /copy of your licence key: contact support\./],
      de: [/nicht angegeben hat, welche sie ist/, /ID dieser Installation/, /Kopie Ihres Lizenzschlüssels: Wenden Sie sich an den Support\./],
      fr: [/n'a pas indiqué laquelle elle est/, /identifiant de cette installation/, /copie de votre clé de licence : contactez le support\./],
      es: [/no indicó cuál es/, /identificador de esa instalación/, /copia de su clave de licencia: póngase en contacto con el soporte\./],
    };
    for (const [lang, [noId, withId, support]] of Object.entries(marks)) {
      for (const st of [store, new MailTemplateStore(mkdtempSync(join(tmpdir(), 'empty-')), silent)]) {
        const mail = st.render('license.bound_elsewhere', { ...sample, boundSince: '1 June 2026' }, undefined, lang as never);
        const flat = mail.text.replace(/\s+/g, ' ');
        for (const mark of [noId, withId, support]) assert.match(flat, mark, `${lang} text (${mail.origin})`);
        assert.match(mail.html, support, `${lang} html (${mail.origin})`);
        assert.match(flat, /1 June 2026/, `${lang} names the binding date`);
      }
    }
  });

  it('a German mail is German', () => {
    const mail = store.render('subscription.cancel_scheduled', sample, undefined, 'de');
    assert.match(mail.subject, /Abo|gekündigt|verlängert/i);
  });
});

describe('a language file missing from a mounted directory', () => {
  it('falls back to the unsuffixed (English) file for that part only', () => {
    const store = storeWith({
      'payment.failed.subject.txt': 'Payment failed',
      'payment.failed.html': '<p>EN {{amountDisplay}}</p>',
      'payment.failed.txt': 'EN {{amountDisplay}}',
      'payment.failed.de.subject.txt': 'Zahlung fehlgeschlagen',
    });
    const mail = store.render('payment.failed', sample, undefined, 'de');
    assert.equal(mail.subject, 'Zahlung fehlgeschlagen');
    assert.match(mail.text, /^EN 49,99 €/);
  });
});

describe("an app's override", () => {
  const store = storeWith({});

  it('as one string applies in every language, as before', () => {
    const app = { templates: { 'subscription.started': { subject: 'Welcome aboard' } } };
    assert.equal(store.render('subscription.started', sample, app, 'fr').subject, 'Welcome aboard');
  });

  it('as a per-language map applies in its languages, and leaves the others to the stack', () => {
    const app = { templates: { 'subscription.started': { subject: { de: 'Willkommen bei Demo App' } } } };
    const de = store.render('subscription.started', sample, app, 'de');
    assert.equal(de.subject, 'Willkommen bei Demo App');
    assert.equal(de.origin, 'app');
    const es = store.render('subscription.started', sample, app, 'es');
    assert.notEqual(es.origin, 'app');
    assert.equal(es.subject, 'Su suscripción está activa');
  });

  it('a part in one language only', () => {
    assert.equal(overridePart({ de: 'x' }, 'de'), 'x');
    assert.equal(overridePart({ de: 'x' }, 'en'), undefined);
    assert.equal(overridePart('all', 'es'), 'all');
  });
});

describe('the built-in last resort', () => {
  it('speaks all four languages when the directory is empty', () => {
    const store = storeWith({});
    assert.equal(store.render('subscription.ended', sample, undefined, 'de').subject, 'Ihr Abo ist beendet');
    assert.equal(store.render('subscription.ended', sample, undefined, 'fr').subject, 'Votre abonnement a pris fin');
    assert.equal(store.render('subscription.ended', sample, undefined, 'es').subject, 'Su suscripción ha finalizado');
    // With nothing on disk the defaults layer is assembled from the built-in.
    const de = store.render('subscription.ended', sample, undefined, 'de');
    assert.match(de.text, /^Hallo Ada,/);
  });
});
