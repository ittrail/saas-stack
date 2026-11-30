/**
 * Order S3: which language a customer's mail is in, and that what the mail
 * prints — dates, money, plan names — is in that language too.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  NotificationService, LocalizedName, localizeVars, humanDate, humanMoney,
} from '../src/services/notification-service.js';
import type { CustomerSettingsService } from '../src/services/customer-settings.js';

function service(remembered: string | null): NotificationService {
  const settings = { locale: async () => remembered } as unknown as CustomerSettingsService;
  return new NotificationService(
    {} as never, {} as never, {} as never, {} as never, {} as never,
    { info() {}, warn() {}, error() {}, debug() {} } as never,
    settings,
  );
}
const who = { appId: 'demoapp', userId: 'u1' };

describe('the language a mail is written in', () => {
  it('is the page the person is on, first', async () => {
    assert.equal(await service('de').mailLocale({ ...who, locale: 'fr-FR' }, { name: 'x', email: 'x', locale: 'es' }, {}), 'fr');
  });
  it('then the language of their checkout', async () => {
    assert.equal(await service('de-AT').mailLocale(who, { name: 'x', email: 'x', locale: 'es' }, { defaultLocale: 'fr' }), 'de');
  });
  it('then the locale on their account', async () => {
    assert.equal(await service(null).mailLocale(who, { name: 'x', email: 'x', locale: 'es' }, { defaultLocale: 'fr' }), 'es');
  });
  it("then the app's default", async () => {
    assert.equal(await service(null).mailLocale(who, { name: 'x', email: 'x' }, { defaultLocale: 'fr' }), 'fr');
  });
  it('and English last', async () => {
    assert.equal(await service(null).mailLocale(who, { name: 'x', email: 'x' }, {}), 'en');
  });
  it('skips a language the mail does not ship in rather than settling for English early', async () => {
    assert.equal(await service('it').mailLocale(who, { name: 'x', email: 'x', locale: 'de' }, {}), 'de');
  });
});

describe('what the mail prints', () => {
  const end = new Date('2027-10-23T00:00:00Z');

  it('dates in the language (humanDate used to be fixed en-GB)', () => {
    assert.equal(humanDate(end, 'en'), '23 October 2027');
    assert.equal(humanDate(end, 'de'), '23. Oktober 2027');
    assert.equal(humanDate(end, 'fr'), '23 octobre 2027');
    assert.equal(humanDate(end, 'es'), '23 de octubre de 2027');
  });

  it('money in the language', () => {
    assert.equal(humanMoney('49.99', 'EUR', 'de').replace(/\s/g, ' '), '49,99 €');
    assert.equal(humanMoney('49.99', 'EUR', 'en'), '€49.99');
  });

  it('re-renders every <x>Iso date, resolves plan names, adds amountDisplay and yearly', () => {
    const vars = localizeVars({
      planName: new LocalizedName({ en: 'Everything', de: 'Alles' }, 'alles'),
      periodEnd: '23 October 2027', periodEndIso: end.toISOString(),
      amount: '49.99', currency: 'EUR', billingCycle: 'yearly',
      contracts: [{ planName: new LocalizedName({ en: 'Everything', de: 'Alles' }, 'alles'), endsAt: 'x', endsAtIso: end.toISOString() }],
    }, 'de');
    assert.equal(vars.planName, 'Alles');
    assert.equal(vars.periodEnd, '23. Oktober 2027');
    assert.equal(String(vars.amountDisplay).replace(/\s/g, ' '), '49,99 €');
    assert.equal(vars.yearly, true);
    const [contract] = vars.contracts as Array<Record<string, unknown>>;
    assert.equal(contract.planName, 'Alles');
    assert.equal(contract.endsAt, '23. Oktober 2027');
  });

  it('a plan name falls back to English, then any language, then the key', () => {
    assert.equal(new LocalizedName({ en: 'Pro' }, 'pro').in('fr'), 'Pro');
    assert.equal(new LocalizedName({ de: 'Profi' }, 'pro').in('fr'), 'Profi');
    assert.equal(new LocalizedName(null, 'pro').in('es'), 'pro');
    assert.equal(`${new LocalizedName({ en: 'Pro', de: 'Profi' }, 'pro')}`, 'Pro');
  });

  it('receivedAt carries the time', () => {
    const vars = localizeVars({ receivedAtIso: '2026-10-23T14:05:00Z' }, 'de');
    assert.match(String(vars.receivedAt), /23\. Oktober 2026.*14:05/);
  });
});
