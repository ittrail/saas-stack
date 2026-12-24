import { and, eq, gt, gte, inArray, isNotNull, lt, lte, sql } from 'drizzle-orm';
import { billingConfig, financialTransactions, licenses, subscriptions, webhookEvents } from '@saas-stack/db';
import type { PaygateDb } from '@saas-stack/db';
import type { Logger, MailTemplateKey } from '@saas-stack/shared';
import type { PaygateConfig } from '../config.js';
import { dateVars, daysUntil, type NotificationService, type NotifyInput, type NotifyResult } from './notification-service.js';
import { cancelPageUrl, planPageUrl } from './purchase-guard.js';
import { declaredAmounts } from './tier-pricing.js';

/** Days before a renewal the reminder goes out, per cycle. 0 = no reminder. */
export interface RenewalReminderSettings {
  yearlyDays: number;
  monthlyDays: number;
}

/**
 * Order S5: 14 days before a yearly renewal, nothing before a monthly one,
 * unless the app declared otherwise in `billing.renewalReminder`.
 */
export const DEFAULT_RENEWAL_REMINDER: RenewalReminderSettings = { yearlyDays: 14, monthlyDays: 0 };

export function renewalReminderSettings(settingsConfigData: unknown): RenewalReminderSettings {
  const declared = ((settingsConfigData && typeof settingsConfigData === 'object'
    ? (settingsConfigData as Record<string, unknown>).renewalReminder
    : undefined) ?? {}) as Partial<RenewalReminderSettings>;
  return {
    yearlyDays: typeof declared.yearlyDays === 'number' ? declared.yearlyDays : DEFAULT_RENEWAL_REMINDER.yearlyDays,
    monthlyDays: typeof declared.monthlyDays === 'number' ? declared.monthlyDays : DEFAULT_RENEWAL_REMINDER.monthlyDays,
  };
}

/**
 * Whether a subscription is owed its renewal reminder now: it renews (a live
 * provider subscription, active, not set to end), and the renewal is within
 * the app's days for its cycle. Each TERM is reminded once — the sweep keys
 * the mail on the period end — however often it runs.
 */
export function renewalReminderDue(
  row: { billingCycle: string | null; status: string; cancelAtPeriodEnd: boolean | null; providerSubscriptionId: string | null; currentPeriodEnd: Date | null },
  settings: RenewalReminderSettings,
  now: Date,
): boolean {
  if (!row.providerSubscriptionId || row.status !== 'active' || row.cancelAtPeriodEnd) return false;
  if (!row.currentPeriodEnd || row.currentPeriodEnd.getTime() <= now.getTime()) return false;
  const days = row.billingCycle === 'yearly' ? settings.yearlyDays : row.billingCycle === 'monthly' ? settings.monthlyDays : 0;
  if (days <= 0) return false;
  return row.currentPeriodEnd.getTime() - now.getTime() <= days * 86_400_000;
}

/**
 * The four mails nothing triggers.
 *
 * Fifteen of the nineteen templates answer an event: a payment, a cancellation, a
 * webhook. The other four answer a *deadline* — a trial about to convert, a
 * licence about to expire, a grace period about to run out, a renewal coming
 * up — and no provider sends a webhook for a date arriving. A sweep finds them.
 *
 * Running the sweep hourly is safe because `mail_deliveries` claims each mail
 * against the deadline it warns about: the same trial end, the same expiry,
 * warned about once however many times the sweep sees it.
 *
 * The same sweep is the stack's retention job: provider payloads older than
 * `WEBHOOK_PAYLOAD_RETENTION_DAYS` are blanked (see `sweepPayloadRetention`).
 * One timer, because both are "look at the clock and act", and a second
 * timer would be a second thing to forget to disable on a replica.
 */

/** Never mail more than this many people per template per sweep. */
const BATCH_LIMIT = 500;

/**
 * How long the mails of one app may take in one pass. An app may name its own
 * mail server, and all apps wait in one line: what is left of a slow one's
 * comes with the next pass.
 */
const APP_TIME_MS = 5 * 60_000;

/**
 * What replaces a provider payload once it has outlived its retention.
 *
 * Distinct from the GDPR erasure marker (`erased`) so a reader can tell a
 * routine expiry from a subject's request; both are tested for by key when
 * the sweep picks rows, so neither is redacted twice.
 */
export function retentionMarker(at: Date): Record<string, unknown> {
  return {
    redacted: true,
    redacted_at: at.toISOString(),
    note:
      'The provider payload held personal data and outlived WEBHOOK_PAYLOAD_RETENTION_DAYS. ' +
      'The row is kept as the replay ledger / accounting record; the payload is not.',
  };
}

export class ReminderService {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  /** Milliseconds each app's mails have taken in this pass. */
  private readonly spent = new Map<string, number>();

  constructor(
    private readonly db: PaygateDb,
    private readonly config: PaygateConfig,
    private readonly notifications: NotificationService,
    private readonly logger: Logger,
    /** The entitlement webhooks that failed once and are due again (order S13). */
    private readonly appWebhooks?: { deliverDue(now: Date): Promise<number> },
    /** Google Play acknowledgements and voided purchases (order S17). */
    private readonly stores?: { sweep(now: Date): Promise<{ acknowledged: number; voided: number }> },
    private readonly clock: () => number = Date.now,
  ) {}

  /**
   * Start the sweep. `MAIL_REMINDER_INTERVAL_MINUTES=0` disables it entirely,
   * which is the right setting for a second replica: two of these racing is
   * harmless (the claim decides) but pointless.
   */
  start(): void {
    const minutes = this.config.MAIL_REMINDER_INTERVAL_MINUTES;
    if (minutes <= 0) {
      this.logger.info('Reminder mail sweep is disabled (MAIL_REMINDER_INTERVAL_MINUTES=0)');
      return;
    }

    const intervalMs = minutes * 60_000;
    this.timer = setInterval(() => {
      void this.runOnce();
    }, intervalMs);
    // Do not hold the process open for a reminder sweep.
    this.timer.unref?.();

    this.logger.info({ intervalMinutes: minutes }, 'Reminder mail sweep scheduled');
    // One pass at startup, so a stack that has been down over a weekend does
    // not wait another hour before telling anyone their trial is ending.
    void this.runOnce();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One full pass. Never throws; safe to call from a timer or a test. */
  async runOnce(now: Date = new Date()): Promise<Record<MailTemplateKey | string, number>> {
    if (this.running) {
      this.logger.warn('Reminder sweep is still running; skipping this tick');
      return {};
    }
    this.running = true;
    this.spent.clear();
    try {
      const retention = await this.sweepPayloadRetention(now);
      const sent = {
        'trial.ending': await this.sweepTrialsEnding(now),
        'license.expiring': await this.sweepLicensesExpiring(now),
        'license.grace_ending': await this.sweepGraceEnding(now),
        'subscription.renewal_upcoming': await this.sweepRenewalsUpcoming(now),
        'entitlement_webhooks.delivered': this.appWebhooks ? await this.appWebhooks.deliverDue(now) : 0,
        ...(this.stores ? await this.storeSweep(now) : {}),
        'webhook_payloads.redacted': retention.webhookPayloads,
        'financial_provider_data.redacted': retention.financialProviderData,
      };
      this.logger.info({ sent }, 'Reminder mail sweep finished');
      return sent;
    } catch (err) {
      this.logger.error({ err }, 'Reminder mail sweep failed');
      return {};
    } finally {
      this.running = false;
    }
  }

  /**
   * Blank provider payloads that have outlived WEBHOOK_PAYLOAD_RETENTION_DAYS.
   *
   * `webhook_events.payload` and `financial_transactions.provider_data` are
   * the provider's own copy of a name, an e-mail and a billing address. The
   * event row is the replay guard and the accounting row is the accounting
   * record; neither needs the blob to do its job, and nothing reads it after
   * processing. Rows already blanked — by this sweep or by an Art. 17
   * erasure — are skipped by key, so the marker's own timestamp survives.
   */
  async sweepPayloadRetention(now: Date): Promise<{ webhookPayloads: number; financialProviderData: number }> {
    const cutoff = new Date(now.getTime() - this.config.WEBHOOK_PAYLOAD_RETENTION_DAYS * 86_400_000);
    const marker = retentionMarker(now);

    const events = await this.db
      .update(webhookEvents)
      .set({ payload: marker })
      .where(
        and(
          lt(webhookEvents.createdAt, cutoff),
          sql`NOT (${webhookEvents.payload} ?| array['redacted', 'erased'])`,
        ),
      )
      .returning({ id: webhookEvents.id });

    const transactions = await this.db
      .update(financialTransactions)
      .set({ providerData: marker })
      .where(
        and(
          lt(financialTransactions.createdAt, cutoff),
          isNotNull(financialTransactions.providerData),
          sql`NOT (${financialTransactions.providerData} ?| array['redacted', 'erased'])`,
        ),
      )
      .returning({ id: financialTransactions.id });

    if (events.length > 0 || transactions.length > 0) {
      this.logger.info(
        { webhookPayloads: events.length, financialProviderData: transactions.length, olderThan: cutoff.toISOString() },
        'Redacted provider payloads past their retention',
      );
    }
    return { webhookPayloads: events.length, financialProviderData: transactions.length };
  }

  /** One reminder, unless its app has used up its time in this pass. */
  private async remind(input: NotifyInput): Promise<NotifyResult | 'postponed'> {
    const before = this.spent.get(input.appId) ?? 0;
    if (before >= APP_TIME_MS) return 'postponed';
    const started = this.clock();
    const result = await this.notifications.notify(input);
    const after = before + this.clock() - started;
    this.spent.set(input.appId, after);
    if (after >= APP_TIME_MS) {
      this.logger.error({ appId: input.appId }, "This app's mail server takes too long; the rest of its reminders wait for the next pass");
    }
    return result;
  }

  /** A trial converting to a paid plan within TRIAL_ENDING_DAYS. */
  private async sweepTrialsEnding(now: Date): Promise<number> {
    const horizon = new Date(now.getTime() + this.config.TRIAL_ENDING_DAYS * 86_400_000);

    const rows = await this.db
      .select({
        appId: subscriptions.appId,
        userId: subscriptions.userId,
        tier: subscriptions.tier,
        currentPeriodEnd: subscriptions.currentPeriodEnd,
      })
      .from(subscriptions)
      .where(
        and(
          eq(subscriptions.status, 'trialing'),
          gt(subscriptions.currentPeriodEnd, now),
          lte(subscriptions.currentPeriodEnd, horizon),
        ),
      )
      .limit(BATCH_LIMIT);

    let sent = 0;
    for (const row of rows) {
      const endsAt = row.currentPeriodEnd;
      if (!endsAt) continue;
      const result = await this.remind({
        key: 'trial.ending',
        appId: row.appId,
        userId: row.userId,
        // The deadline itself: a trial whose end date is extended is warned
        // about again, and one that is not is warned about once.
        dedupeKey: `trial_${endsAt.toISOString()}`,
        vars: {
          planName: await this.notifications.planDisplayName(row.appId, row.tier),
          daysRemaining: daysUntil(endsAt, now),
          ...dateVars('periodEnd', endsAt),
        },
      });
      if (result === 'sent') sent += 1;
    }
    return sent;
  }

  private async storeSweep(now: Date): Promise<Record<string, number>> {
    try {
      const out = await this.stores!.sweep(now);
      return { 'google.acknowledged': out.acknowledged, 'google.voided': out.voided };
    } catch (err) {
      this.logger.error({ err }, 'The store sweep failed');
      return {};
    }
  }

  /**
   * Order S5: the reminder before a subscription renews.
   *
   * Consumer law in several member states (and good manners in the rest) owes
   * a customer on a long term a heads-up before it renews and charges again,
   * with the amount, the date, and how to cancel. Stripe can send something
   * like it, but only for the whole account and only in its own words; this
   * one is per app, in the customer's language, with the stack's cancellation
   * page linked. Switch Stripe's own off once this runs (docs/configuration.md § 4.6).
   */
  private async sweepRenewalsUpcoming(now: Date): Promise<number> {
    const settingsRows = await this.db
      .select({ appId: billingConfig.appId, configData: billingConfig.configData })
      .from(billingConfig)
      .where(and(eq(billingConfig.configType, 'settings'), eq(billingConfig.configKey, 'defaults')));
    const byApp = new Map(settingsRows.map((r) => [r.appId, renewalReminderSettings(r.configData)]));
    const maxDays = Math.max(
      DEFAULT_RENEWAL_REMINDER.yearlyDays,
      ...[...byApp.values()].map((s) => Math.max(s.yearlyDays, s.monthlyDays)),
    );
    const horizon = new Date(now.getTime() + maxDays * 86_400_000);

    const rows = await this.db
      .select({
        appId: subscriptions.appId,
        userId: subscriptions.userId,
        tier: subscriptions.tier,
        status: subscriptions.status,
        billingCycle: subscriptions.billingCycle,
        cancelAtPeriodEnd: subscriptions.cancelAtPeriodEnd,
        providerSubscriptionId: subscriptions.providerSubscriptionId,
        currentPeriodEnd: subscriptions.currentPeriodEnd,
      })
      .from(subscriptions)
      .where(
        and(
          isNotNull(subscriptions.providerSubscriptionId),
          eq(subscriptions.status, 'active'),
          inArray(subscriptions.billingCycle, ['monthly', 'yearly']),
          gt(subscriptions.currentPeriodEnd, now),
          lte(subscriptions.currentPeriodEnd, horizon),
        ),
      )
      .limit(BATCH_LIMIT);

    let sent = 0;
    for (const row of rows) {
      const settings = byApp.get(row.appId) ?? DEFAULT_RENEWAL_REMINDER;
      if (!renewalReminderDue(row, settings, now)) continue;
      const endsAt = row.currentPeriodEnd!;

      // What the renewal will charge: the tier's declared amount for the cycle.
      const tierRows = await this.db
        .select({ configData: billingConfig.configData })
        .from(billingConfig)
        .where(and(eq(billingConfig.appId, row.appId), eq(billingConfig.configType, 'tier'), eq(billingConfig.configKey, row.tier)))
        .limit(1);
      const amounts = declaredAmounts(tierRows[0]?.configData);
      const amount = row.billingCycle === 'yearly' ? amounts.yearly : amounts.monthly;
      const currency = (tierRows[0]?.configData as { currency?: string } | undefined)?.currency ?? 'EUR';

      const result = await this.remind({
        key: 'subscription.renewal_upcoming',
        appId: row.appId,
        userId: row.userId,
        // The term itself: a renewal moves the period end, and the next term
        // is reminded again; this one never twice.
        dedupeKey: `renewal_${endsAt.toISOString()}`,
        vars: {
          planName: await this.notifications.planDisplayName(row.appId, row.tier),
          ...(amount ? { amount, currency } : {}),
          billingCycle: row.billingCycle,
          daysRemaining: daysUntil(endsAt, now),
          ...dateVars('periodEnd', endsAt),
          manageUrl: planPageUrl(this.config.PORTAL_PUBLIC_URL || undefined, row.appId) ?? '',
          cancelUrl: cancelPageUrl(this.config.PORTAL_PUBLIC_URL || undefined, row.appId) ?? '',
        },
      });
      if (result === 'sent') sent += 1;
    }
    return sent;
  }

  /** A licence whose `expires_at` is inside LICENSE_EXPIRING_DAYS. */
  private async sweepLicensesExpiring(now: Date): Promise<number> {
    const horizon = new Date(now.getTime() + this.config.LICENSE_EXPIRING_DAYS * 86_400_000);

    const rows = await this.db
      .select({
        appId: licenses.appId,
        userId: licenses.userId,
        holder: licenses.holder,
        plan: licenses.plan,
        expiresAt: licenses.expiresAt,
        graceUntil: licenses.graceUntil,
      })
      .from(licenses)
      .where(and(gt(licenses.expiresAt, now), lte(licenses.expiresAt, horizon)))
      .limit(BATCH_LIMIT);

    let sent = 0;
    for (const row of rows) {
      const result = await this.remind({
        key: 'license.expiring',
        appId: row.appId,
        userId: row.userId,
        dedupeKey: `expiring_${row.expiresAt.toISOString()}`,
        vars: {
          planName: await this.notifications.planDisplayName(row.appId, row.plan),
          daysRemaining: daysUntil(row.expiresAt, now),
          ...dateVars('expiresAt', row.expiresAt),
          ...dateVars('graceUntil', row.graceUntil),
        },
      });
      if (result === 'sent') sent += 1;
    }
    return sent;
  }

  /**
   * The last warning: already expired, still inside its grace, and the grace
   * runs out within LICENSE_GRACE_ENDING_DAYS. After that date the software
   * stops accepting the key, which is the one consequence a customer must not
   * discover by hitting it.
   */
  private async sweepGraceEnding(now: Date): Promise<number> {
    const horizon = new Date(now.getTime() + this.config.LICENSE_GRACE_ENDING_DAYS * 86_400_000);

    const rows = await this.db
      .select({
        appId: licenses.appId,
        userId: licenses.userId,
        plan: licenses.plan,
        expiresAt: licenses.expiresAt,
        graceUntil: licenses.graceUntil,
      })
      .from(licenses)
      .where(
        and(
          lt(licenses.expiresAt, now),
          gte(licenses.graceUntil, now),
          lte(licenses.graceUntil, horizon),
        ),
      )
      .limit(BATCH_LIMIT);

    let sent = 0;
    for (const row of rows) {
      const result = await this.remind({
        key: 'license.grace_ending',
        appId: row.appId,
        userId: row.userId,
        dedupeKey: `grace_${row.graceUntil.toISOString()}`,
        vars: {
          planName: await this.notifications.planDisplayName(row.appId, row.plan),
          daysRemaining: daysUntil(row.graceUntil, now),
          ...dateVars('expiresAt', row.expiresAt),
          ...dateVars('graceUntil', row.graceUntil),
        },
      });
      if (result === 'sent') sent += 1;
    }
    return sent;
  }
}
