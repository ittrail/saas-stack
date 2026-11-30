/**
 * Order S24: an app's own legal wording at the checkout — the withdrawal
 * notice above Pay, the terms line, and the withdrawal instructions and model
 * form of the contract confirmation. The app's text wins, then the operator's
 * file in LEGAL_DIR, then the built-in wording.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { AppLegalConfig, Logger } from '@saas-stack/shared';
import { CheckoutLegalTexts } from '../src/services/checkout-legal-texts.js';
import { StripeAdapter } from '../src/adapters/stripe/index.js';

const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent; } } as unknown as Logger;

function operatorDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'legal-'));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  return dir;
}

function texts(legal: AppLegalConfig | undefined, opts: { files?: Record<string, string>; pages?: Record<string, string> } = {}) {
  const fetched: string[] = [];
  const t = new CheckoutLegalTexts(opts.files ? operatorDir(opts.files) : undefined, silent, {
    legalOf: async (appId) => (appId === 'demoapp' ? legal : undefined),
    fetchText: async (url) => {
      fetched.push(url);
      const page = opts.pages?.[url];
      if (page === undefined) throw new Error('404');
      return page;
    },
  });
  return { t, fetched };
}

describe("an app's checkout wording", () => {
  it("wins over the operator's file and the built-in, in the reader's language", async () => {
    const { t } = texts({ checkoutWaiver: { subscription: { de: 'Ihr Widerrufsrecht erlischt nicht mit dem Beginn der Leistung.' } } },
      { files: { 'checkout-waiver-subscription.de.txt': 'Text des Betreibers.' } });
    const view = await t.forApp('demoapp');
    assert.equal(view.waiver('subscription', 'de'), 'Ihr Widerrufsrecht erlischt nicht mit dem Beginn der Leistung.');
    // A kind the app did not write keeps the built-in.
    assert.match(view.waiver('payment', 'de'), /digitalen Inhalte sofort/);
  });

  it("in English before the operator's file in another language: it is the app's own reviewed text", async () => {
    const { t } = texts({ checkoutWaiver: { subscription: { en: 'App wording.' } } }, { files: { 'checkout-waiver-subscription.fr.txt': 'Texte de l’opérateur.' } });
    assert.equal((await t.forApp('demoapp')).waiver('subscription', 'fr'), 'App wording.');
  });

  it('another app on the same stack keeps the operator wording', async () => {
    const { t } = texts({ checkoutWaiver: { subscription: { de: 'Nur für Demo App.' } } }, { files: { 'checkout-waiver-subscription.de.txt': 'Text des Betreibers.' } });
    assert.equal((await t.forApp('example')).waiver('subscription', 'de'), 'Text des Betreibers.');
    assert.equal((await t.forApp(undefined)).waiver('subscription', 'de'), 'Text des Betreibers.');
  });

  it('comes from one https URL per language, fetched once and cached', async () => {
    const { t, fetched } = texts({ checkoutWaiver: { payment: 'https://demoapp.test/legal/waiver-{lang}.txt' } }, {
      pages: { 'https://demoapp.test/legal/waiver-de.txt': 'Abgerufener\nText.', 'https://demoapp.test/legal/waiver-en.txt': 'Fetched text.' },
    });
    const view = await t.forApp('demoapp');
    assert.equal(view.waiver('payment', 'de'), 'Abgerufener Text.');
    // No Spanish page: the app's English, before anything else.
    assert.equal(view.waiver('payment', 'es'), 'Fetched text.');
    const count = fetched.length;
    await t.forApp('demoapp');
    assert.equal(fetched.length, count, 'fetched again within the cache');
  });

  it('falls back when its page cannot be fetched, or says what Stripe would refuse', async () => {
    const { t } = texts({
      checkoutWaiver: { subscription: 'https://demoapp.test/missing-{lang}.txt', payment: { en: 'https://demoapp.test/long.txt' } },
      termsLine: { en: 'https://demoapp.test/terms.txt' },
    }, { pages: { 'https://demoapp.test/long.txt': 'x'.repeat(1201), 'https://demoapp.test/terms.txt': 'I agree to the terms.' } });
    const view = await t.forApp('demoapp');
    assert.match(view.waiver('subscription', 'en'), /14-day right of withdrawal/);
    assert.match(view.waiver('payment', 'en'), /digital content/);
    assert.match(view.termsAcceptance('https://demoapp.test/agb', 'en'), /\[Terms of Service\]\(https:\/\/demoapp\.test\/agb\)/);
  });

  it('a terms line links the terms where it says {url}', async () => {
    const { t } = texts({ termsLine: { de: 'Ich habe die [AGB]({url}) gelesen und akzeptiere sie.' } });
    assert.equal((await t.forApp('demoapp')).termsAcceptance('https://demoapp.test/agb', 'de'), 'Ich habe die [AGB](https://demoapp.test/agb) gelesen und akzeptiere sie.');
  });

  it("the contract confirmation's withdrawal instructions and model form, line breaks kept", async () => {
    const { t } = texts({
      withdrawalInstructions: { subscription: { de: 'Widerrufsbelehrung\n\nAbsatz zwei.' } },
      modelForm: { en: 'To {legalName}:\nI hereby withdraw.' },
    }, { files: { 'withdrawal-form.de.txt': 'Formular des Betreibers.' } });
    const view = await t.forApp('demoapp');
    assert.equal(view.document('withdrawal-instructions-subscription', 'de'), 'Widerrufsbelehrung\n\nAbsatz zwei.');
    assert.equal(view.document('withdrawal-instructions-payment', 'de'), undefined, 'neither the app nor the operator wrote one: the built-in is the caller\'s');
    assert.equal(view.document('withdrawal-form', 'de'), 'To {legalName}:\nI hereby withdraw.');
  });
});

describe('the Stripe checkout of an app with its own wording', () => {
  it('shows the app wording above Pay and beside the terms checkbox', async () => {
    const { t } = texts({
      checkoutWaiver: { subscription: { de: 'Demo App: Ihr Widerrufsrecht bleibt bestehen.' } },
      termsLine: { de: 'Ich akzeptiere die [AGB von Demo App]({url}).' },
    });
    const posted: URLSearchParams[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      posted.push(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''));
      return new Response(JSON.stringify({ id: 'cs_1', url: 'https://checkout.stripe.test/cs_1' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
    try {
      const stripe = new StripeAdapter({ secretKey: 'sk', webhookSecret: 'wh', termsUrl: 'https://operator.test/terms', legalTexts: t }, silent);
      await stripe.createCheckoutSession({
        items: [{ priceId: 'price_1', quantity: 1 }],
        successUrl: 'https://demoapp.test/ok',
        locale: 'de',
        termsUrl: 'https://demoapp.test/agb',
        metadata: { app_id: 'demoapp', user_id: 'u1', checkout_type: 'subscription', tier_key: 'alles' },
      });
    } finally {
      globalThis.fetch = original;
    }
    const form = posted[0];
    assert.equal(form.get('custom_text[submit][message]'), 'Demo App: Ihr Widerrufsrecht bleibt bestehen.');
    assert.equal(form.get('custom_text[terms_of_service_acceptance][message]'), 'Ich akzeptiere die [AGB von Demo App](https://demoapp.test/agb).');
  });
});
