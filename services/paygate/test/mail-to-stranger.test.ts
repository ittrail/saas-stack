/**
 * A mail to somebody of whom nothing is known is the stack's own, word for
 * word: no app and no visitor has a say in it.
 *
 * Needs a Postgres it may create databases on: PAYGATE_TEST_DATABASE_URL.
 */
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { apps } from '@saas-stack/db';
import { MailTemplateStore } from '@saas-stack/shared';
import type { Mail, Mailer } from '@saas-stack/shared';
import { AppMailerRegistry } from '../src/services/app-mailer-registry.js';
import { NotificationService } from '../src/services/notification-service.js';
import { createTestDatabase, createTestPlatformDatabase, NEEDS_DATABASE } from './support/database.js';
import { recordingLogger } from './support/stack.js';

const KEY = 'subscription.cancellation_received' as const;

describe('a mail to an address no account has', NEEDS_DATABASE, () => {
  let billing: Awaited<ReturnType<typeof createTestDatabase>>;
  let platform: Awaited<ReturnType<typeof createTestPlatformDatabase>>;
  let notifications: NotificationService;
  const sent: Mail[] = [];
  let log: unknown[] = [];

  before(async () => {
    billing = await createTestDatabase();
    platform = await createTestPlatformDatabase();
    await platform.db.insert(apps).values({
      appId: 'demo', displayName: 'APPWORDS name',
      config: {
        email: {
          fromName: 'APPWORDS sender', brandName: 'APPWORDS brand', supportEmail: 'appwords@example.com', replyTo: 'appwords@example.com',
          templates: { [KEY]: { subject: 'APPWORDS', html: '<p>APPWORDS</p>', text: 'APPWORDS' } },
        },
        theme: { supportEmail: 'appwords@example.com' },
      },
    });
    const { logger, lines } = recordingLogger();
    log = lines;
    const mailer: Mailer = { configured: true, send: async (mail) => void sent.push(mail) };
    notifications = new NotificationService(
      billing.db, platform.db, {
        BRAND_NAME: 'The Stack', BRAND_LEGAL_NAME: 'The Operator', BRAND_ADDRESS: 'Street 1\\n1010 Vienna', BRAND_EMAIL: 'ops@example.com', BRAND_PHONE: '',
        BRAND_REGISTER: '', BRAND_VAT_ID: '', BRAND_REPRESENTATIVE: '', BRAND_IMPRINT_URL: '', BRAND_PRIVACY_URL: '', BRAND_TERMS_URL: '',
      } as never,
      new AppMailerRegistry(mailer, '', logger), new MailTemplateStore(resolve(__dirname, '../../../mail-templates'), logger), logger,
    );
  });
  after(async () => {
    await billing.close();
    await platform.close();
  });

  const vars = { receivedAtIso: '2026-12-23T10:00:00.000Z', receivedAt: 'x', extraordinary: false, reason: '', contracts: [], storeContracts: [], notFound: true };
  let n = 0;
  const notify = (over: Record<string, unknown>) => notifications.notify({
    key: KEY, appId: 'demo', userId: '00000000-0000-4000-8000-000000000001', dedupeKey: `c${(n += 1)}`,
    recipient: { name: '', email: 'somebody@example.org' }, vars, ...over,
  });

  for (const locale of ['en', 'de', 'fr', 'es']) {
    it(`is written by the stack alone, and reads well without a name (${locale})`, async () => {
      sent.length = 0;
      assert.equal(await notify({ toStranger: true, locale }), 'sent', JSON.stringify(log.at(-1)));
      const [mail] = sent;
      assert.doesNotMatch(JSON.stringify(mail), /appwords/i);
      assert.match(mail.html!, /The Stack/);
      assert.match(mail.text, /somebody@example\.org/);
      assert.doesNotMatch(mail.text, /(Hello|Guten Tag|Bonjour|Hola)\s*:?\s+,|Name: *\n|Nombre: *\n|Nom : *\n/);
      assert.match(mail.text, /^(Hello,|Guten Tag,|Bonjour,|Hola:)\r?\n/);
    });
  }

  it('leaves the wording to the app for its own customers', async () => {
    sent.length = 0;
    await notify({ recipient: { name: 'Ada', email: 'ada@example.org' }, locale: 'en' });
    assert.equal(sent[0].text, 'APPWORDS');
    assert.equal(sent[0].fromName, 'APPWORDS sender');
  });
});
