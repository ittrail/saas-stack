import crypto from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { cancellationRequests, entitlementGrants } from '@saas-stack/db';
import type { PaygateDb } from '@saas-stack/db';
import { asciiMailDomain, checkRateLimit, mailAddressSpellings } from '@saas-stack/shared';
import type { BillingProvider, Logger, RateLimitConfig, RedisClient } from '@saas-stack/shared';
import type { PaygateConfig } from '../config.js';
import type { SubscriptionService } from './subscription-service.js';
import type { NotificationService } from './notification-service.js';
import { hasLiveProviderSubscription, planPageUrl } from './purchase-guard.js';
import { storeDisplayName, storeManageUrl } from './store-links.js';

/**
 * THE CANCELLATION BUTTON (§ 312k BGB), paygate's half.
 *
 * A consumer who can sign a contract online must be able to end it online, on
 * a page reachable without signing in, by giving their name, their address,
 * the contract and the kind of cancellation, and confirming with a button
 * labelled "jetzt kündigen". They get a confirmation in text form AT ONCE:
 * what was cancelled, when the cancellation was received, and when the
 * contract ends. The portal renders the page (`admin-portal/cancel.js`); this
 * is what happens when the button is pressed:
 *
 *   1. the request is recorded — the row is the proof of receipt;
 *   2. the account is looked up BY THE ADDRESS, among this app's users only;
 *   3. every live Stripe subscription of that account in this app is
 *      cancelled to the end of its term through the ordinary SubscriptionService
 *      path (the provider's own `updated` event and mail follow as for any
 *      cancellation, and S11's German monthly notice applies there too);
 *      App Store / Google Play subscriptions cannot be cancelled by anyone but
 *      the store, so the mail says where;
 *   4. the confirmation goes to the address that was typed, in the language of
 *      the page — whatever was found, so the page itself never has to say
 *      whether an account exists. An address no account of the app has gets
 *      the stack's own fixed text without the name and the reason that were
 *      typed in, and only a few times a day: the page is public, and such a
 *      mail reaches somebody who may never have heard of the app. The record
 *      and the operator's note always hold everything;
 *   5. the operator is told whenever a person has to look: nothing was found,
 *      the cancellation is extraordinary (a reason to review), a store is
 *      involved, or the provider refused.
 *
 * An extraordinary cancellation is processed like an ordinary one — the
 * contract ends at the end of the term at the latest — and its reason goes
 * to the operator, who may end it earlier.
 *
 * A stranger who knows an address can cancel that person's plan. That is the
 * law's trade-off, not an oversight: the confirmation reaches the account's
 * owner at once, and until the term ends they keep the plan with one click on
 * the plan page (the mail links it).
 */

const A_DAY = 86_400;
/** Confirmations to addresses no account has, per address and per app. */
const MAILS_PER_ADDRESS: RateLimitConfig = { keyPrefix: 'cancellation-mail:to', maxRequests: 3, windowSeconds: A_DAY };
const MAILS_PER_APP: RateLimitConfig = { keyPrefix: 'cancellation-mail:app', maxRequests: 100, windowSeconds: A_DAY };

export interface CancellationInput {
  name: string;
  email: string;
  kind: 'ordinary' | 'extraordinary';
  reason?: string;
  contractRef?: string;
  locale?: string;
}

export type CancellationOutcome = 'cancelled' | 'already_cancelled' | 'store_managed' | 'not_found' | 'failed';

export interface CancellationResult {
  id: string;
  receivedAt: string;
  outcome: CancellationOutcome;
}

/** How the account behind an address is found. Narrow so a test can stub it. */
export interface AccountDirectory {
  findByEmail(appId: string, email: string): Promise<{ userId: string } | null>;
}

/** The app-scoped user listing on the gateway, filtered to an EXACT address. */
export class GatewayAccountDirectory implements AccountDirectory {
  constructor(
    private readonly gatewayUrl: string,
    private readonly platformKey: string,
    private readonly logger: Logger,
  ) {}

  async findByEmail(appId: string, email: string): Promise<{ userId: string } | null> {
    for (const spelling of mailAddressSpellings(email)) {
      const hit = await this.findExactly(appId, spelling);
      if (hit) return hit;
    }
    return null;
  }

  private async findExactly(appId: string, wanted: string): Promise<{ userId: string } | null> {
    const url = `${this.gatewayUrl}/api/v1/${encodeURIComponent(appId)}/users?email=${encodeURIComponent(wanted)}&perPage=20`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${this.platformKey}` } });
    if (!res.ok) {
      this.logger.error({ appId, status: res.status }, 'The account lookup for a cancellation failed');
      throw new Error(`auth-gateway returned ${res.status}`);
    }
    const body = (await res.json()) as { data?: Array<{ userId?: string; email?: string }> };
    // Keycloak's `email` filter matches substrings; only the exact address counts.
    const hit = (body.data ?? []).find((u) => (u.email ?? '').trim().toLowerCase() === wanted);
    return hit?.userId ? { userId: hit.userId } : null;
  }
}

export class CancellationService {
  constructor(
    private readonly db: PaygateDb,
    private readonly subscriptions: SubscriptionService,
    private readonly billingProvider: BillingProvider,
    private readonly notifications: NotificationService,
    private readonly directory: AccountDirectory,
    private readonly config: Pick<PaygateConfig, 'PORTAL_PUBLIC_URL' | 'BRAND_EMAIL'> & { CANCELLATION_NOTIFY_EMAIL?: string },
    private readonly logger: Logger,
    private readonly redis: RedisClient,
  ) {}

  async cancel(appId: string, input: CancellationInput, now: Date = new Date()): Promise<CancellationResult> {
    const email = input.email.trim();
    const contracts: Array<{ planName: unknown; endsAtIso: string | null; tier: string; providerSubscriptionId: string }> = [];
    const storeContracts: Array<{ planName: unknown; storeName: string; manageUrl: string; tier: string }> = [];
    let outcome: CancellationOutcome = 'not_found';
    let userId: string | null = null;
    let error: string | undefined;

    try {
      const account = await this.directory.findByEmail(appId, email);
      userId = account?.userId ?? null;

      if (userId) {
        const sub = await this.subscriptions.getSubscription(appId, userId);
        if (hasLiveProviderSubscription(sub)) {
          const already = sub.cancelAtPeriodEnd;
          const after = already ? sub : await this.subscriptions.cancel(appId, userId, 'end_of_period', this.billingProvider);
          contracts.push({
            planName: await this.notifications.planDisplayName(appId, after.tier),
            endsAtIso: after.deNoticeEnd ?? after.currentPeriodEnd,
            tier: after.tier,
            providerSubscriptionId: after.providerSubscriptionId ?? '',
          });
          outcome = already ? 'already_cancelled' : 'cancelled';
        }

        const storeGrants = await this.db
          .select({ source: entitlementGrants.source, tier: entitlementGrants.tier, productId: entitlementGrants.productId })
          .from(entitlementGrants)
          .where(and(
            eq(entitlementGrants.appId, appId),
            eq(entitlementGrants.userId, userId),
            eq(entitlementGrants.kind, 'subscription'),
            inArray(entitlementGrants.source, ['apple', 'google']),
            inArray(entitlementGrants.status, ['active', 'grace', 'billing_retry']),
          ));
        for (const grant of storeGrants) {
          storeContracts.push({
            planName: await this.notifications.planDisplayName(appId, grant.tier),
            storeName: storeDisplayName(grant.source),
            manageUrl: storeManageUrl(grant.source, { productId: grant.productId }),
            tier: grant.tier,
          });
        }
        if (storeContracts.length > 0 && contracts.length === 0) outcome = 'store_managed';
      }
    } catch (err) {
      outcome = 'failed';
      error = err instanceof Error ? err.message : String(err);
      this.logger.error({ err, appId }, 'A cancellation could not be carried out; the operator is told');
    }

    const [row] = await this.db
      .insert(cancellationRequests)
      .values({
        appId,
        receivedAt: now,
        name: input.name.trim(),
        email,
        kind: input.kind,
        reason: input.reason?.trim() || null,
        contractRef: input.contractRef?.trim() || null,
        locale: input.locale ?? null,
        userId,
        outcome,
        details: {
          contracts: contracts.map((c) => ({ tier: c.tier, endsAt: c.endsAtIso, providerSubscriptionId: c.providerSubscriptionId })),
          storeContracts: storeContracts.map((c) => ({ tier: c.tier, store: c.storeName })),
          ...(error ? { error } : {}),
        },
      })
      .returning({ id: cancellationRequests.id });

    // The confirmation, to the address that was typed, at once. `userId` is
    // the account's when there is one; otherwise the request's own id stands
    // in, because a mail must be keyed to someone and nobody else exists.
    const known = userId !== null;
    const name = known ? input.name.trim() : '';
    const written = known || (await this.mayWriteToStranger(appId, email));
    if (written) await this.notifications.notify({
      key: 'subscription.cancellation_received',
      appId,
      userId: userId ?? row.id,
      dedupeKey: `cancellation_${row.id}`,
      recipient: { name, email },
      ...(known ? {} : { toStranger: true }),
      locale: input.locale,
      vars: {
        holderName: name,
        email,
        receivedAtIso: now.toISOString(),
        receivedAt: now.toISOString(),
        extraordinary: input.kind === 'extraordinary',
        reason: known ? input.reason?.trim() ?? '' : '',
        contracts: contracts.map((c) => ({ planName: c.planName, endsAt: c.endsAtIso ?? '', endsAtIso: c.endsAtIso ?? undefined })),
        storeContracts: storeContracts.map(({ planName, storeName, manageUrl }) => ({ planName, storeName, manageUrl })),
        notFound: contracts.length === 0 && storeContracts.length === 0,
        // Somebody else may have typed this address: the owner keeps the
        // plan from here until the term ends.
        keepUrl: planPageUrl(this.config.PORTAL_PUBLIC_URL || undefined, appId) ?? '',
      },
    });

    if (outcome !== 'cancelled' && outcome !== 'already_cancelled' || input.kind === 'extraordinary' || storeContracts.length > 0) {
      await this.notifyOperator(appId, row.id, now, input, outcome, contracts.length, storeContracts.length, known, written, error);
    }

    this.logger.info({ appId, requestId: row.id, outcome, kind: input.kind, contracts: contracts.length, storeContracts: storeContracts.length }, 'Cancellation received');
    return { id: row.id, receivedAt: now.toISOString(), outcome };
  }

  /**
   * Whether an address no account has gets another confirmation today. While
   * nothing can be counted it does: a missing confirmation is the worse error.
   */
  private async mayWriteToStranger(appId: string, email: string): Promise<boolean> {
    const address = crypto.createHash('sha256').update(asciiMailDomain(email).toLowerCase()).digest('hex');
    try {
      const allowed = (await checkRateLimit(this.redis, MAILS_PER_ADDRESS, address)).allowed
        && (await checkRateLimit(this.redis, MAILS_PER_APP, appId)).allowed;
      if (!allowed) this.logger.warn({ appId }, 'A cancellation for an address without an account is recorded; no further confirmation goes to it today');
      return allowed;
    } catch (err) {
      this.logger.error({ err, appId }, 'The confirmations of cancellations cannot be counted (Redis down?)');
      return true;
    }
  }

  private async notifyOperator(
    appId: string, requestId: string, now: Date, input: CancellationInput,
    outcome: CancellationOutcome, contracts: number, storeContracts: number, known: boolean, written: boolean, error?: string,
  ): Promise<void> {
    const to = this.config.CANCELLATION_NOTIFY_EMAIL || this.config.BRAND_EMAIL;
    if (!to) {
      this.logger.warn({ appId, requestId, outcome }, 'A cancellation needs a look but neither CANCELLATION_NOTIFY_EMAIL nor BRAND_EMAIL is set');
      return;
    }
    const why = [
      outcome === 'not_found' ? 'no running contract was found for this address' : '',
      outcome === 'failed' ? `it could not be carried out (${error ?? 'unknown error'})` : '',
      input.kind === 'extraordinary' ? 'it is an EXTRAORDINARY cancellation — review the reason' : '',
      storeContracts > 0 ? 'a subscription is managed by an app store and must be cancelled there' : '',
    ].filter(Boolean);
    const text = [
      `A cancellation for ${appId} was received through the stack's cancellation page and needs a look:`,
      ...why.map((w) => `  - ${w}`),
      '',
      `Request:    ${requestId}`,
      `Received:   ${now.toISOString()}`,
      `Name:       ${input.name}`,
      `Address:    ${input.email}`,
      `Kind:       ${input.kind}`,
      `Reason:     ${input.reason ?? ''}`,
      `Contract:   ${input.contractRef ?? ''}`,
      `Outcome:    ${outcome} (${contracts} Stripe subscription(s) cancelled to the end of the term, ${storeContracts} store subscription(s))`,
      '',
      known
        ? 'The customer has been sent the confirmation already.'
        : written
          ? 'No account has this address. It has been sent a confirmation of receipt that repeats neither the name nor the reason.'
          : 'No account has this address, and it has not been written to: the confirmations to such addresses are used up for today.',
    ].join('\n');
    await this.notifications.notifyOperator(to, `[${appId}] Cancellation needs a look: ${outcome}`, text);
  }
}
