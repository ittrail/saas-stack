import { test } from 'node:test';
import assert from 'node:assert/strict';

import { setConfig, type SaasConfig } from '../src/store';
import { invoiceDescription, invoiceStatus } from '../src/invoice-labels';
import { TRANSLATIONS, SUPPORTED_LOCALES, t } from '../src/i18n';

function useLocale(locale: string): void {
  setConfig({ paygateUrl: '', appId: 'test', userToken: null, locale, successUrl: '' } as SaasConfig);
}

test('invoice descriptions and statuses are translated, unknown ones stay as written', () => {
  useLocale('de');
  assert.equal(invoiceDescription('Subscription payment'), 'Abo-Zahlung');
  assert.equal(invoiceDescription('One-time purchase'), 'Einmalkauf');
  assert.equal(invoiceDescription('Credit pack purchase'), 'Guthabenkauf');
  assert.equal(invoiceDescription('Payment failed'), 'Zahlung fehlgeschlagen');
  assert.equal(invoiceDescription('Payment refunded'), 'Zahlung erstattet');
  assert.equal(invoiceDescription('Payment partially refunded'), 'Zahlung teilweise erstattet');
  assert.equal(invoiceDescription('Payment disputed (open)'), 'Zahlung angefochten (Offen)');
  assert.equal(invoiceDescription('Goodwill credit, ticket 4711'), 'Goodwill credit, ticket 4711');
  assert.equal(invoiceDescription(null), '');
  assert.equal(invoiceStatus('completed'), 'Abgeschlossen');
  assert.equal(invoiceStatus('pending'), 'Ausstehend');
  assert.equal(invoiceStatus('failed'), 'Fehlgeschlagen');
  assert.equal(invoiceStatus('refunded'), 'Erstattet');
  assert.equal(invoiceStatus('something_new'), 'something_new');
  useLocale('en');
  assert.equal(invoiceDescription('Subscription payment'), 'Subscription payment');
  assert.equal(invoiceStatus('completed'), 'Completed');
});

test('a value containing "$" is interpolated as written', () => {
  useLocale('en');
  assert.equal(t('invoices.desc.disputed', { status: "$4.17 $& $'" }), "Payment disputed ($4.17 $& $')");
});

test('every key is translated into every locale', () => {
  assert.equal(SUPPORTED_LOCALES.length, 22);
  for (const [key, row] of Object.entries(TRANSLATIONS)) {
    for (const locale of SUPPORTED_LOCALES) {
      assert.ok(typeof row[locale] === 'string' && row[locale].trim() !== '', `${key} has no ${locale} text`);
    }
    assert.deepEqual(Object.keys(row).sort(), [...SUPPORTED_LOCALES].sort(), `${key} has a locale the table does not`);
  }
});
