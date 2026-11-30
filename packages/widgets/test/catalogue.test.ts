import { test } from 'node:test';
import assert from 'node:assert/strict';

import { setConfig, type BillingConfigItem, type SaasConfig } from '../src/store';
import { catalogueCards, savingPercent, priceText, tierPrices } from '../src/pricing-variants';
import { buildOrderStepUrl } from '../src/order-step';
import { TRANSLATIONS, t } from '../src/i18n';

function useLocale(locale: string): void {
  setConfig({ paygateUrl: '', appId: 'test', userToken: null, locale, successUrl: '' } as SaasConfig);
}

function tier(key: string, data: Record<string, unknown>): BillingConfigItem {
  return {
    config_type: 'tier',
    config_key: key,
    display_name: { en: key.charAt(0).toUpperCase() + key.slice(1) },
    billing_name: null,
    config_data: { currency: 'EUR', ...data },
    provider_price_ids: null,
    active: true,
  };
}

/** Demo App's declaration, as the operator described it. */
const DEMOAPP = [
  tier('gratis', {}),
  tier('plus', { annualPrice: '9.99' }),
  tier('alles', { monthlyPrice: '5.99', annualPrice: '49.99', oneTimePrice: '99.99' }),
];

/** Intl writes a no-break space between amount and symbol (`\s` matches it); compare words, not spaces. */
const plain = (s: string) => s.replace(/\s/g, ' ');

test('the saving is computed from the declared prices, rounded down', () => {
  assert.equal(savingPercent('5.99', '49.99'), 30);
  // 1 − 96/120 is 0.19999… in floating point; computed in cents it is 20.
  assert.equal(savingPercent('10', '96'), 20);
  assert.equal(savingPercent('10', '120'), 0, 'no saving when the year costs twelve months');
  assert.equal(savingPercent('10', '130'), 0, 'never a negative saving');
  assert.equal(savingPercent(null, '49.99'), 0);
  assert.equal(savingPercent('5.99', null), 0);
  assert.equal(savingPercent('abc', '49.99'), 0);
});

test('one card per product variant, in the declared order', () => {
  const cards = catalogueCards(DEMOAPP);
  assert.deepEqual(
    cards.map((c) => [c.tier.config_key, c.kind, c.cycles.join('+')]),
    [
      ['gratis', 'free', ''],
      ['plus', 'subscription', 'annual'],
      ['alles', 'subscription', 'monthly+annual'],
      ['alles', 'once', ''],
    ],
  );
  assert.deepEqual(cards.map((c) => c.tierIdx), [0, 1, 2, 2]);
});

test('a tier sold only once is that one card, and a monthly-only tier has no yearly side', () => {
  const cards = catalogueCards([tier('forever', { oneTimePrice: '199' }), tier('basic', { monthlyPrice: '3' })]);
  assert.deepEqual(cards.map((c) => [c.tier.config_key, c.kind, c.cycles.join('+')]), [
    ['forever', 'once', ''],
    ['basic', 'subscription', 'monthly'],
  ]);
});

test('an empty price string is no price', () => {
  assert.deepEqual(tierPrices({ monthlyPrice: '', annualPrice: '  ', oneTimePrice: undefined }), {
    monthly: null, annual: null, once: null,
  });
});

test('prices read with their unit, in the reader\'s language', () => {
  useLocale('de');
  const [gratis, plus, alles, allesOnce] = catalogueCards(DEMOAPP);

  const free = priceText(gratis, 'monthly', 'de');
  assert.equal(free.amount, 'Kostenlos');
  assert.equal(free.unit, '');

  const plusYear = priceText(plus, 'annual', 'de');
  assert.equal(plain(plusYear.amount), '9,99 €');
  assert.equal(plusYear.unit, '/ Jahr');
  assert.equal(plain(plusYear.sub), '≈ 0,83 € / Monat');

  const allesYear = priceText(alles, 'annual', 'de');
  assert.equal(plain(allesYear.amount), '49,99 €', 'the yearly side shows the amount actually billed');
  assert.equal(allesYear.unit, '/ Jahr');
  assert.equal(plain(allesYear.sub), '≈ 4,17 € / Monat');

  const allesMonth = priceText(alles, 'monthly', 'de');
  assert.equal(plain(allesMonth.amount), '5,99 €');
  assert.equal(allesMonth.unit, '/ Monat');

  const once = priceText(allesOnce, 'monthly', 'de');
  assert.equal(plain(once.amount), '99,99 €');
  assert.equal(once.unit, 'einmalig');
  assert.equal(t('pricing.onceTitle', { plan: 'Alles' }), 'Alles einmalig');

  useLocale('en');
  assert.equal(plain(priceText(alles, 'annual', 'en').amount), '€49.99');
  assert.equal(priceText(alles, 'annual', 'en').unit, '/ year');
  assert.equal(t('pricing.save', { percent: '30' }), 'Save 30%');
});

test('the order step names exactly the purchase', () => {
  const base = 'https://auth.example.com/apps/demoapp/order';
  assert.equal(buildOrderStepUrl(base, 'alles', 'yearly'), `${base}?tier=alles&cycle=yearly`);
  assert.equal(buildOrderStepUrl(base, 'alles', 'monthly'), `${base}?tier=alles&cycle=monthly`);
  assert.equal(buildOrderStepUrl(base, 'alles', 'once'), `${base}?tier=alles&cycle=once`);
  assert.equal(buildOrderStepUrl(`${base}?ref=x`, 'plus', 'yearly'), `${base}?ref=x&tier=plus&cycle=yearly`);
  assert.equal(buildOrderStepUrl(base, 'a b&c', 'once'), `${base}?tier=a+b%26c&cycle=once`);
  assert.equal(buildOrderStepUrl('', 'alles', 'yearly'), null, 'no order step on a legacy stack');
  assert.equal(buildOrderStepUrl(null, 'alles', 'yearly'), null);
  assert.equal(buildOrderStepUrl('javascript:alert(1)', 'alles', 'yearly'), null);
  assert.equal(buildOrderStepUrl('not a url', 'alles', 'yearly'), null);
});

test('a price containing "$" is interpolated as written', () => {
  useLocale('en');
  assert.equal(t('pricing.perMonthApprox', { price: "$4.17 $& $'" }), "≈ $4.17 $& $' / month");
});

test('the fixed "Save ~17%" is gone from the table', () => {
  assert.equal(TRANSLATIONS['toggle.save'], undefined);
});
