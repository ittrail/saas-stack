/**
 * The hourly sweep serves every app in turn. An app whose mail server takes
 * its time is given so much of it, and the others get their mails.
 *
 * Needs a Postgres it may create databases on: PAYGATE_TEST_DATABASE_URL.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { subscriptions } from '@saas-stack/db';
import { ReminderService } from '../src/services/reminder-service.js';
import { createTestDatabase, NEEDS_DATABASE } from './support/database.js';
import { recordingLogger } from './support/stack.js';

describe('the reminders of one pass', NEEDS_DATABASE, () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  before(async () => { database = await createTestDatabase(); });
  after(() => database.close());

  it('stop for an app that used up its share of the time, until the next pass', async () => {
    const day = 86_400_000;
    const trial = (appId: string) => ({ appId, userId: crypto.randomUUID(), tier: 'pro', status: 'trialing', currentPeriodEnd: new Date(Date.now() + day) });
    await database.db.insert(subscriptions).values([...Array.from({ length: 10 }, () => trial('slow')), trial('quick'), trial('quick')]);

    let clock = 0;
    const asked: string[] = [];
    const notifications = {
      planDisplayName: async () => 'Pro',
      notify: async ({ appId }: { appId: string }) => {
        asked.push(appId);
        clock += appId === 'slow' ? 120_000 : 10;
        return appId === 'slow' ? 'failed' : 'sent';
      },
    };
    const { logger, lines } = recordingLogger();
    const reminders = new ReminderService(
      database.db, { WEBHOOK_PAYLOAD_RETENTION_DAYS: 90, TRIAL_ENDING_DAYS: 3, LICENSE_EXPIRING_DAYS: 14, LICENSE_GRACE_ENDING_DAYS: 14, PORTAL_PUBLIC_URL: '' } as never,
      notifications as never, logger, undefined, undefined, () => clock,
    );
    const count = (appId: string) => asked.filter((a) => a === appId).length;

    assert.equal((await reminders.runOnce())['trial.ending'], 2);
    assert.equal(count('slow'), 3);
    assert.equal(lines.filter((l) => l.level === 'error' && (l.fields as { appId?: string }).appId === 'slow').length, 1);
    await reminders.runOnce();
    assert.equal(count('slow'), 6);
  });
});
