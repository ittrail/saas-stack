import { createHmac } from 'node:crypto';
import { and, eq, isNull, lte } from 'drizzle-orm';
import { apps, appWebhookOutbox, billingConfig } from '@saas-stack/db';
import type { PaygateDb, PlatformDb } from '@saas-stack/db';
import { outboundRequest, resolveOutboundTarget } from '@saas-stack/shared';
import type { Logger } from '@saas-stack/shared';
import type { EntitlementService } from './entitlement-service.js';

/**
 * THE APP IS TOLD WHEN AN ENTITLEMENT CHANGES (order S13), so it need not ask.
 *
 * An app that declares `billing.entitlementWebhookUrl` gets
 *
 *     POST <url>
 *     X-Event: entitlement.changed
 *     X-Timestamp: <unix seconds>
 *     X-Signature: sha256=<hex HMAC-SHA256(gdpr.webhookSecret, `${timestamp}.${body}`)>
 *     {"event":"entitlement.changed","appId","userId","entitlement":{…},"occurredAt"}
 *
 * — the same signature as its GDPR webhooks, with the same secret. The body
 * carries the entitlement AS IT IS WHEN DELIVERED, not as it was when the
 * change happened: a retry an hour later must not tell the app something
 * that has since stopped being true. So the app treats every call as "fetch
 * the current state", which also makes it safe to receive twice.
 *
 * Every change is queued in `app_webhook_outbox` (one pending row per user —
 * a burst of provider events is one call), delivered at once, and retried by
 * the reminder sweep with backoff for 24 hours. The target must resolve to a
 * public address and may not redirect (the outbound rules of the GDPR
 * webhooks). No secret declared: nothing is sent, said once in the log.
 */

const GIVE_UP_AFTER_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 10_000;

export function signEntitlementWebhook(secret: string, timestamp: string, body: string): string {
  return 'sha256=' + createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

/** Minutes until the next attempt after `attempts` failures: 1, 2, 4 … capped at six hours. */
export function backoffMinutes(attempts: number): number {
  return Math.min(2 ** Math.max(0, attempts - 1), 360);
}

export class AppWebhookService {
  private readonly warnedNoSecret = new Set<string>();

  constructor(
    private readonly db: PaygateDb,
    private readonly platformDb: PlatformDb,
    private readonly entitlements: EntitlementService,
    private readonly logger: Logger,
    private readonly options: { allowPrivate?: boolean; send?: typeof defaultSend } = {},
  ) {}

  /** Something about this user's entitlement may have changed. Never throws, never blocks the caller. */
  entitlementChanged(appId: string, userId: string): void {
    void this.enqueue(appId, userId).catch((err) => {
      this.logger.error({ err, appId, userId }, 'Could not queue the entitlement webhook');
    });
  }

  private async enqueue(appId: string, userId: string): Promise<void> {
    const target = await this.target(appId);
    if (!target) return;
    const pending = await this.db
      .select({ id: appWebhookOutbox.id })
      .from(appWebhookOutbox)
      .where(and(
        eq(appWebhookOutbox.appId, appId),
        eq(appWebhookOutbox.userId, userId),
        eq(appWebhookOutbox.event, 'entitlement.changed'),
        isNull(appWebhookOutbox.deliveredAt),
        isNull(appWebhookOutbox.gaveUpAt),
      ))
      .limit(1);
    if (pending.length > 0) return; // the pending call will carry the latest state
    const [row] = await this.db
      .insert(appWebhookOutbox)
      .values({ appId, userId, event: 'entitlement.changed', payload: { occurredAt: new Date().toISOString() } })
      .returning();
    await this.deliver(row);
  }

  /** The sweep's half: every pending call whose time has come. */
  async deliverDue(now: Date = new Date()): Promise<number> {
    const rows = await this.db
      .select()
      .from(appWebhookOutbox)
      .where(and(isNull(appWebhookOutbox.deliveredAt), isNull(appWebhookOutbox.gaveUpAt), lte(appWebhookOutbox.nextAttemptAt, now)))
      .limit(100);
    let delivered = 0;
    for (const row of rows) {
      if (await this.deliver(row, now)) delivered += 1;
    }
    return delivered;
  }

  private async deliver(row: typeof appWebhookOutbox.$inferSelect, now: Date = new Date()): Promise<boolean> {
    const target = await this.target(row.appId);
    if (!target || !row.userId) {
      await this.db.update(appWebhookOutbox).set({ gaveUpAt: now, lastError: 'no webhook url or secret any more' }).where(eq(appWebhookOutbox.id, row.id));
      return false;
    }
    let error: string | undefined;
    try {
      const entitlement = await this.entitlements.get(row.appId, row.userId);
      const body = JSON.stringify({
        event: row.event,
        appId: row.appId,
        userId: row.userId,
        entitlement,
        occurredAt: (row.payload as { occurredAt?: string }).occurredAt ?? row.createdAt.toISOString(),
      });
      const timestamp = String(Math.floor(now.getTime() / 1000));
      const status = await (this.options.send ?? defaultSend)(target.url, {
        'Content-Type': 'application/json',
        'X-Event': row.event,
        'X-Delivery': row.id,
        'X-Timestamp': timestamp,
        'X-Signature': signEntitlementWebhook(target.secret, timestamp, body),
      }, body, Boolean(this.options.allowPrivate));
      if (status >= 200 && status < 300) {
        await this.db.update(appWebhookOutbox).set({ deliveredAt: now, attempts: row.attempts + 1, lastError: null }).where(eq(appWebhookOutbox.id, row.id));
        return true;
      }
      error = `answered ${status}`;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    const attempts = row.attempts + 1;
    const giveUp = now.getTime() - row.createdAt.getTime() >= GIVE_UP_AFTER_MS;
    await this.db
      .update(appWebhookOutbox)
      .set({
        attempts,
        lastError: (error ?? 'unknown').slice(0, 1000),
        nextAttemptAt: new Date(now.getTime() + backoffMinutes(attempts) * 60_000),
        ...(giveUp ? { gaveUpAt: now } : {}),
      })
      .where(eq(appWebhookOutbox.id, row.id));
    (giveUp ? this.logger.error : this.logger.warn).call(
      this.logger,
      { appId: row.appId, userId: row.userId, attempts, error },
      giveUp ? 'The entitlement webhook was given up on after 24 hours' : 'The entitlement webhook failed; it is retried',
    );
    return false;
  }

  /** Where and with what secret, or nothing when the app declared no URL or has no secret. */
  private async target(appId: string): Promise<{ url: string; secret: string } | null> {
    const settings = await this.db
      .select({ configData: billingConfig.configData })
      .from(billingConfig)
      .where(and(eq(billingConfig.appId, appId), eq(billingConfig.configType, 'settings'), eq(billingConfig.configKey, 'defaults')))
      .limit(1);
    const url = (settings[0]?.configData as { entitlementWebhookUrl?: string } | undefined)?.entitlementWebhookUrl;
    if (!url) return null;
    const rows = await this.platformDb.select({ config: apps.config }).from(apps).where(eq(apps.appId, appId)).limit(1);
    const secret = (rows[0]?.config as { gdpr?: { webhookSecret?: string } } | null)?.gdpr?.webhookSecret;
    if (!secret) {
      if (!this.warnedNoSecret.has(appId)) {
        this.warnedNoSecret.add(appId);
        this.logger.warn({ appId }, 'billing.entitlementWebhookUrl is declared but the app has no gdpr.webhookSecret to sign with; nothing is sent');
      }
      return null;
    }
    return { url, secret };
  }
}

/** POST under the outbound rules: public address, pinned, no redirect. */
async function defaultSend(url: string, headers: Record<string, string>, body: string, allowPrivate: boolean): Promise<number> {
  const target = await resolveOutboundTarget(url, 'billing.entitlementWebhookUrl', { allowPrivate });
  const res = await outboundRequest(target, 'billing.entitlementWebhookUrl', { method: 'POST', headers, body, timeoutMs: TIMEOUT_MS, maxBytes: 64 * 1024 });
  return res.status;
}
