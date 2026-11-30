/**
 * Order S5: the reminder before a subscription renews — when it is owed, and
 * the per-app setting it is owed under.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_RENEWAL_REMINDER, renewalReminderDue, renewalReminderSettings } from '../src/services/reminder-service.js';
import { cancelPageUrl } from '../src/services/purchase-guard.js';

const now = new Date('2026-10-23T12:00:00Z');
const inDays = (d: number) => new Date(now.getTime() + d * 86_400_000);
const yearly = { billingCycle: 'yearly', status: 'active', cancelAtPeriodEnd: false, providerSubscriptionId: 'sub_1', currentPeriodEnd: inDays(10) };

describe('the setting', () => {
  it('defaults to 14 days for yearly and off for monthly', () => {
    assert.deepEqual(renewalReminderSettings({ tierAfterRegistration: 'free' }), { yearlyDays: 14, monthlyDays: 0 });
    assert.deepEqual(DEFAULT_RENEWAL_REMINDER, { yearlyDays: 14, monthlyDays: 0 });
  });
  it('takes what the app declared, 0 included', () => {
    assert.deepEqual(renewalReminderSettings({ renewalReminder: { yearlyDays: 30, monthlyDays: 3 } }), { yearlyDays: 30, monthlyDays: 3 });
    assert.deepEqual(renewalReminderSettings({ renewalReminder: { yearlyDays: 0 } }), { yearlyDays: 0, monthlyDays: 0 });
  });
});

describe('a reminder is owed', () => {
  const settings = { yearlyDays: 14, monthlyDays: 0 };

  it('for a yearly subscription renewing within 14 days', () => {
    assert.equal(renewalReminderDue(yearly, settings, now), true);
    assert.equal(renewalReminderDue({ ...yearly, currentPeriodEnd: inDays(14) }, settings, now), true);
  });
  it('not yet for one renewing later', () => {
    assert.equal(renewalReminderDue({ ...yearly, currentPeriodEnd: inDays(15) }, settings, now), false);
  });
  it('not for a monthly one by default, and when the app asks for it', () => {
    const monthly = { ...yearly, billingCycle: 'monthly', currentPeriodEnd: inDays(2) };
    assert.equal(renewalReminderDue(monthly, settings, now), false);
    assert.equal(renewalReminderDue(monthly, { yearlyDays: 14, monthlyDays: 3 }, now), true);
  });
  it('never for a subscription that will not renew', () => {
    assert.equal(renewalReminderDue({ ...yearly, cancelAtPeriodEnd: true }, settings, now), false);
    assert.equal(renewalReminderDue({ ...yearly, status: 'paused' }, settings, now), false);
    assert.equal(renewalReminderDue({ ...yearly, providerSubscriptionId: null }, settings, now), false);
    assert.equal(renewalReminderDue({ ...yearly, currentPeriodEnd: inDays(-1) }, settings, now), false);
  });
});

describe('the cancellation page link', () => {
  it('is the app\'s page on the portal', () => {
    assert.equal(cancelPageUrl('https://auth.example/', 'demoapp'), 'https://auth.example/apps/demoapp/cancel');
    assert.equal(cancelPageUrl('', 'x'), undefined);
  });
});
