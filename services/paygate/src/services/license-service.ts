import { eq, and, gt, isNull, sql } from 'drizzle-orm';
import { licenses, apps, subscriptions } from '@saas-stack/db';
import type { PaygateDb, PlatformDb } from '@saas-stack/db';
import { ProviderError, decodeLicense } from '@saas-stack/shared';
import type { Entitlements, Logger } from '@saas-stack/shared';
import { decideRenewal, boundElsewhereDedupeKey, decideRelease } from './license-binding.js';
import { licenseEntitlements, type AppLicensingConfig } from './license-plans.js';
import type { PaygateConfig } from '../config.js';
import type { NotificationService } from './notification-service.js';
import { dateVars } from './notification-service.js';

/**
 * Licence issuance, following the subscription.
 *
 * paygate decides what a licence SAYS — who holds it, which plan, when the
 * period ends, how long the grace runs and what the plan is worth — and
 * platform-api signs it, because that is where the root and the app keys live.
 * No private key material passes through this service.
 */

export interface LicenseRecord {
  appId: string;
  userId: string;
  holder: string;
  plan: string;
  license: string;
  entitlements: Entitlements;
  issuedAt: string;
  expiresAt: string;
  graceUntil: string;
  deliveredTo: string | null;
  deliveredAt: string | null;
  /** The installation the licence is bound to, once its first renewal named one. */
  clusterId: string | null;
  clusterBoundAt: string | null;
  /** The installation the last release freed. */
  previousClusterId: string | null;
}

/** How often a release re-reads and re-decides after losing its write to a concurrent one. */
const RELEASE_ATTEMPTS = 3;

export type ReleaseResult =
  /** `clusterId` is the installation it moved to, or null for an open (operator) release. */
  | { status: 'released'; previousClusterId: string; clusterId: string | null }
  | { status: 'not_bound' }
  | { status: 'already_bound_there' }
  | { status: 'too_soon'; nextAllowedAt: string }
  | { status: 'no_license' }
  /** A holder release without a target; refused before any read or write. */
  | { status: 'target_required' }
  /** Every attempt lost to a concurrent release. */
  | { status: 'release_conflict' };

/** The `cluster_id` claim in a stored key, or null when it has none or is unreadable. */
function keyClusterId(license: string): string | null {
  try {
    return decodeLicense(license).lic.cluster_id ?? null;
  } catch {
    return null;
  }
}

interface IssueInput {
  appId: string;
  userId: string;
  plan: string;
  /** End of the paid period. Licences are never issued without one. */
  currentPeriodEnd: Date | null;
}

/** Grace is expressed in months, so it lands on the same day of a later month. */
function addMonths(from: Date, months: number): Date {
  const out = new Date(from.getTime());
  const day = out.getUTCDate();
  out.setUTCMonth(out.getUTCMonth() + months);
  // Rolling 31 January forward by one month must not land in March.
  if (out.getUTCDate() < day) out.setUTCDate(0);
  return out;
}

export class LicenseService {
  constructor(
    private readonly db: PaygateDb,
    private readonly platformDb: PlatformDb,
    private readonly config: PaygateConfig,
    private readonly notifications: NotificationService,
    private readonly logger: Logger,
  ) {}

  /**
   * Issue or re-issue the licence for one app/user pair, and mail it.
   *
   * Called whenever a paid subscription becomes or stays active, so a renewal
   * simply overwrites the row with a later `expires_at`. It never throws into
   * the webhook path: a licence that could not be minted must not turn a
   * successful payment into a failed webhook the provider then retries
   * forever. The problem is logged, and the next renewal issues again.
   */
  async issueForSubscription(input: IssueInput): Promise<LicenseRecord | null> {
    try {
      return await this.issue(input);
    } catch (err) {
      this.logger.error(
        { err, appId: input.appId, userId: input.userId, plan: input.plan },
        'Failed to issue a licence; the subscription itself is unaffected',
      );
      return null;
    }
  }

  /**
   * Issue a licence the operator decided on by hand, with an end it chose
   * (the route bounds it). Unlike the webhook path it lets a failure throw:
   * the operator is there to read it. Null when the app does not license the
   * plan.
   */
  async issueByOperator(input: { appId: string; userId: string; plan: string; expiresAt: Date }): Promise<LicenseRecord | null> {
    return this.issue({ appId: input.appId, userId: input.userId, plan: input.plan, currentPeriodEnd: input.expiresAt });
  }

  private async issue(input: IssueInput): Promise<LicenseRecord | null> {
    if (!input.currentPeriodEnd) {
      // No period end means no expiry, and a licence with no expiry is a
      // perpetual one. Never issue one by accident.
      this.logger.warn(
        { appId: input.appId, userId: input.userId },
        'Subscription has no current period end; no licence issued',
      );
      return null;
    }

    const licensingConfig = await this.getAppLicensingConfig(input.appId);

    // Only a plan the app lists under `licensing.plans` is licensed. A listed
    // plan with nothing configured carries `{}` — absent, empty and zero all
    // mean unlimited to the verifier, and inventing a cap here would silently
    // restrict a customer nobody decided to restrict.
    const entitlements = licenseEntitlements(licensingConfig, input.plan);
    if (entitlements === null) {
      this.logger.debug(
        { appId: input.appId, userId: input.userId, plan: input.plan },
        'Plan is not licensed by this app; no licence issued',
      );
      return null;
    }

    const graceMonths = licensingConfig.graceMonths ?? this.config.LICENSE_GRACE_MONTHS;
    const expiresAt = input.currentPeriodEnd;
    const graceUntil = addMonths(expiresAt, graceMonths);

    const holder = await this.resolveHolder(input.appId, input.userId);

    // Read before the upsert overwrites it: whether a licence already exists
    // is what decides between "here is your key" and "here is the replacement".
    const previous = await this.getCurrent(input.appId, input.userId);

    const signed = await this.signLicense({
      app_id: input.appId,
      // Carried in the signed payload so the licence can identify its own
      // subscription later. It is what makes the renewal endpoint possible
      // for a self-hosted holder, who has no app id and no API key.
      holder_id: input.userId,
      holder: holder.name,
      plan: input.plan,
      expires_at: expiresAt.toISOString(),
      grace_until: graceUntil.toISOString(),
      entitlements,
      // A re-issue keeps the binding: a licence moved to a new period is
      // still the same installation's.
      cluster_id: previous?.clusterId ?? undefined,
    });

    const issuedAt = new Date(signed.issued_at);

    const record = {
      appId: input.appId,
      userId: input.userId,
      holder: holder.name,
      plan: input.plan,
      licenseKey: signed.license,
      entitlements,
      issuedAt,
      expiresAt,
      graceUntil,
      updatedAt: new Date(),
    };

    await this.db
      .insert(licenses)
      .values(record)
      .onConflictDoUpdate({
        target: [licenses.appId, licenses.userId],
        set: {
          holder: record.holder,
          plan: record.plan,
          licenseKey: record.licenseKey,
          entitlements: record.entitlements,
          issuedAt: record.issuedAt,
          expiresAt: record.expiresAt,
          graceUntil: record.graceUntil,
          updatedAt: record.updatedAt,
          // Deliberately NOT the cluster columns: a re-issue never unbinds.
        },
      });

    const delivery = await this.deliver(
      holder.email,
      holder.name,
      input,
      signed.license,
      expiresAt,
      graceUntil,
      previous !== null,
    );

    this.logger.info(
      { appId: input.appId, userId: input.userId, plan: input.plan, expiresAt, graceUntil, delivered: delivery !== null },
      'Licence issued',
    );

    return {
      appId: input.appId,
      userId: input.userId,
      holder: holder.name,
      plan: input.plan,
      license: signed.license,
      entitlements,
      issuedAt: issuedAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
      graceUntil: graceUntil.toISOString(),
      deliveredTo: delivery ? holder.email : null,
      deliveredAt: delivery ? delivery.toISOString() : null,
      clusterId: previous?.clusterId ?? null,
      clusterBoundAt: previous?.clusterBoundAt ?? null,
      previousClusterId: previous?.previousClusterId ?? null,
    };
  }

  /** The licence currently in force, or null. Never a stale or future one. */
  /**
   * End a licence now, because the payment behind it came back.
   *
   * Sets `expires_at` and `grace_until` to the moment of withdrawal, so the
   * key can no longer be fetched as current, the reminder sweeps no longer
   * warn about it, and the next issuance starts from nothing. The row itself
   * is kept: it is the record that a licence was issued and then withdrawn.
   *
   * What this cannot do is recall a licence string the customer already
   * holds — it is verified offline against the expiry signed into it, and
   * stays valid until that date. That is the nature of an offline licence,
   * and the reason grace periods are short.
   *
   * Never throws into the webhook path.
   */
  async withdraw(appId: string, userId: string, reason: string): Promise<boolean> {
    try {
      const now = new Date();
      const rows = await this.db
        .update(licenses)
        .set({ expiresAt: now, graceUntil: now, updatedAt: now })
        .where(and(eq(licenses.appId, appId), eq(licenses.userId, userId), gt(licenses.graceUntil, now)))
        .returning({ id: licenses.id, plan: licenses.plan });
      if (rows.length > 0) {
        this.logger.warn({ appId, userId, plan: rows[0].plan, reason }, 'Licence withdrawn');
      }
      return rows.length > 0;
    } catch (err) {
      this.logger.error({ err, appId, userId, reason }, 'Could not withdraw the licence');
      return false;
    }
  }

  async getCurrent(appId: string, userId: string): Promise<LicenseRecord | null> {
    const rows = await this.db
      .select()
      .from(licenses)
      .where(and(eq(licenses.appId, appId), eq(licenses.userId, userId)))
      .limit(1);

    if (rows.length === 0) return null;
    const row = rows[0];

    return {
      appId: row.appId,
      userId: row.userId,
      holder: row.holder,
      plan: row.plan,
      license: row.licenseKey,
      entitlements: (row.entitlements ?? {}) as Entitlements,
      issuedAt: row.issuedAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
      graceUntil: row.graceUntil.toISOString(),
      deliveredTo: row.deliveredTo,
      deliveredAt: row.deliveredAt ? row.deliveredAt.toISOString() : null,
      clusterId: row.clusterId,
      clusterBoundAt: row.clusterBoundAt ? row.clusterBoundAt.toISOString() : null,
      previousClusterId: row.previousClusterId,
    };
  }

  /**
   * Exchange a licence for the current one, with the licence as the credential.
   *
   * A customer running the software on their own hardware is not a registered
   * app on this stack. They have no app id, no API key and no admin key — the
   * one thing they hold is the licence we issued them, so that is what
   * authenticates them. Nothing new has to be distributed, stored or rotated
   * on their side.
   *
   * An EXPIRED licence still works here, and must: a signature does not care
   * about expiry, and expiry is precisely the moment a renewal needs
   * collecting. What is checked is that the subscription is still paid.
   *
   * Replay is not a meaningful risk — whoever presents a licence gets back the
   * licence for the holder they already hold one for — and nothing about that
   * holder is disclosed beyond what the licence itself already says.
   */
  async renewFromLicense(
    presented: string,
    clusterId?: string,
  ): Promise<
    | { status: 'ok'; license: LicenseRecord }
    | { status: 'invalid'; reason: string }
    | { status: 'no_current_license'; reason: string }
    | { status: 'bound_elsewhere'; reason: string }
  > {
    const verified = await this.verifyLicense(presented);
    if (!verified.valid) {
      return { status: 'invalid', reason: verified.reason };
    }

    const { app_id: appId, holder_id: holderId } = verified.payload;
    if (!holderId) {
      // Licences issued before holder_id existed cannot name their own
      // subscription. Say so plainly rather than pretending to look.
      return {
        status: 'invalid',
        reason: 'Licence carries no holder id and cannot be renewed automatically',
      };
    }

    const subs = await this.db
      .select({ tier: subscriptions.tier, status: subscriptions.status })
      .from(subscriptions)
      .where(and(eq(subscriptions.appId, appId), eq(subscriptions.userId, holderId)))
      .limit(1);

    const sub = subs[0];
    if (!sub || sub.tier === 'free' || (sub.status !== 'active' && sub.status !== 'trialing')) {
      return {
        status: 'no_current_license',
        reason: 'The subscription for this licence is no longer active',
      };
    }

    // A bind can lose its race, or a re-sign can lose to a re-issue: in both
    // the row is read again and decided again, which is what ends the loser
    // at `bound_elsewhere`.
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await this.getCurrent(appId, holderId);
      if (!current) {
        return { status: 'no_current_license', reason: 'No licence has been issued for this holder' };
      }

      const decision = decideRenewal(
        {
          clusterId: current.clusterId,
          previousClusterId: current.previousClusterId,
          keyClusterId: keyClusterId(current.license),
        },
        clusterId,
      );

      switch (decision) {
        case 'as_today':
        case 'current':
          return { status: 'ok', license: current };

        case 'bound_elsewhere':
          this.notifyBoundElsewhere(current);
          return {
            status: 'bound_elsewhere',
            reason: 'The licence is bound to another installation',
          };

        case 'bind': {
          if (clusterId === undefined) throw new Error('decideRenewal returned bind without a cluster id');
          // ONE conditional statement: of two installations racing for an
          // unbound licence exactly one gets a row back.
          const claimed = await this.db
            .update(licenses)
            .set({ clusterId, clusterBoundAt: new Date() })
            .where(
              and(
                eq(licenses.appId, appId),
                eq(licenses.userId, holderId),
                isNull(licenses.clusterId),
                // True for a NULL previous id as well, unlike <>.
                sql`${licenses.previousClusterId} IS DISTINCT FROM ${clusterId}`,
              ),
            )
            .returning({ id: licenses.id });
          if (claimed.length === 0) continue;

          this.logger.info({ appId, userId: holderId, clusterId }, 'Licence bound to an installation');
          const signed = await this.resign({ ...current, clusterId: clusterId ?? null }, clusterId);
          if (signed) return { status: 'ok', license: signed };
          continue;
        }

        case 'resign': {
          const signed = await this.resign(current, clusterId);
          if (signed) return { status: 'ok', license: signed };
          continue;
        }
      }
    }

    throw new ProviderError('paygate', 'The licence changed under the renewal; try again', 503);
  }

  /**
   * Sign the same licence again, now carrying the cluster claim, and store it.
   * The write only lands on the key it was signed from, so a concurrent
   * re-issue is never overwritten by an older period; null then, and the
   * caller reads again.
   */
  private async resign(current: LicenseRecord, clusterId: string | undefined): Promise<LicenseRecord | null> {
    const signed = await this.signLicense({
      app_id: current.appId,
      holder_id: current.userId,
      holder: current.holder,
      plan: current.plan,
      expires_at: current.expiresAt,
      grace_until: current.graceUntil,
      entitlements: current.entitlements,
      cluster_id: clusterId,
    });
    const issuedAt = new Date(signed.issued_at);
    const stored = await this.db
      .update(licenses)
      .set({ licenseKey: signed.license, issuedAt, updatedAt: new Date() })
      .where(
        and(
          eq(licenses.appId, current.appId),
          eq(licenses.userId, current.userId),
          eq(licenses.licenseKey, current.license),
        ),
      )
      .returning({ id: licenses.id });
    if (stored.length === 0) return null;
    return { ...current, license: signed.license, issuedAt: issuedAt.toISOString() };
  }

  /**
   * Move a licence off the installation it is bound to.
   *
   * With a `targetClusterId` (Ruling 9; required for a holder, here and in the
   * route) ONE conditional write binds the licence straight to the target:
   * `previous_cluster_id` becomes the old binding, `cluster_id` the target,
   * and the target's next renewal re-signs the key (`resign`). The licence is
   * never open in between, so a copy of an old key cannot win a race for it.
   *
   * Without a target (the operator only, deliberately) the licence is left
   * unbound and the next installation that renews takes it over.
   *
   * Either way the freed cluster is remembered and may not bind again until
   * the next release. A holder may release once in seven days; the operator
   * is not limited. A target equal to the current binding changes nothing and
   * is answered `already_bound_there` without using up the window.
   *
   * Serialisation: the write's WHERE names the `cluster_id` the decision was
   * made on. If a concurrent release moved the licence in between, the write
   * matches no row and the row is read and decided again (at most
   * RELEASE_ATTEMPTS times, then `release_conflict`). So the second of two
   * holder releases ends at `too_soon` (or `already_bound_there`), never as a
   * second move that skips the window.
   */
  async release(
    appId: string,
    userId: string,
    by: 'holder' | 'operator',
    targetClusterId?: string,
  ): Promise<ReleaseResult> {
    // An open release is the operator's alone: any copy of an old key could
    // win the race to bind an unbound licence.
    if (by === 'holder' && targetClusterId === undefined) return { status: 'target_required' };

    for (let attempt = 0; attempt < RELEASE_ATTEMPTS; attempt++) {
      const rows = await this.db
        .select({
          plan: licenses.plan,
          clusterId: licenses.clusterId,
          clusterReleasedAt: licenses.clusterReleasedAt,
        })
        .from(licenses)
        .where(and(eq(licenses.appId, appId), eq(licenses.userId, userId)))
        .limit(1);
      const row = rows[0];
      if (!row) return { status: 'no_license' };

      const now = new Date();
      const decision = decideRelease(row, by, targetClusterId, now);
      switch (decision.action) {
        case 'not_bound':
          return { status: 'not_bound' };
        case 'already_bound_there':
          return { status: 'already_bound_there' };
        case 'too_soon':
          return { status: 'too_soon', nextAllowedAt: decision.nextAllowedAt.toISOString() };
        case 'release':
          break;
      }
      // 'release' means the row is bound.
      const readClusterId = row.clusterId as string;

      const freed = await this.db
        .update(licenses)
        .set({
          // Every SET expression reads the OLD row, so this is the binding being left.
          previousClusterId: sql`${licenses.clusterId}`,
          clusterId: targetClusterId ?? null,
          clusterBoundAt: targetClusterId ? now : null,
          clusterReleasedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(licenses.appId, appId),
            eq(licenses.userId, userId),
            // The state the decision was made on; a concurrent move fails this.
            eq(licenses.clusterId, readClusterId),
          ),
        )
        .returning({ previousClusterId: licenses.previousClusterId });
      const previousClusterId = freed[0]?.previousClusterId;
      if (!previousClusterId) continue; // lost the race: read and decide again

      this.logger.info(
        { appId, userId, by, previousClusterId, clusterId: targetClusterId ?? null },
        targetClusterId ? 'Licence moved to another installation' : 'Licence released from its installation',
      );
      await this.notifyReleased(appId, userId, row.plan, by, now, targetClusterId);
      return { status: 'released', previousClusterId, clusterId: targetClusterId ?? null };
    }
    this.logger.warn({ appId, userId, by }, 'Licence release kept losing to concurrent releases');
    return { status: 'release_conflict' };
  }

  /** Tell the holder their licence was released or moved. Best effort; never throws. */
  private async notifyReleased(
    appId: string,
    userId: string,
    plan: string,
    by: 'holder' | 'operator',
    releasedAt: Date,
    targetClusterId: string | undefined,
  ): Promise<void> {
    try {
      await this.notifications.notify({
        key: 'license.released',
        appId,
        userId,
        dedupeKey: `license_released_${releasedAt.toISOString()}`,
        // The templates word "you" / "the operator" per language, and name the
        // target by its first six characters when there is one ('' = an open
        // release, which keeps the open wording).
        vars: {
          planName: await this.notifications.planDisplayName(appId, plan),
          releasedByOperator: by === 'operator',
          targetPrefix: targetClusterId ? targetClusterId.slice(0, 6) : '',
        },
      });
    } catch (err) {
      this.logger.warn({ err, appId, userId }, 'Could not mail the licence-released notice');
    }
  }

  /**
   * Tell the holder that another installation presented their licence, at
   * most once per holder per day (the cluster id is client-chosen, so keying
   * on it would let a copy of the key buy one mail per invented id). Only a
   * BOUND licence is mailed: the mail says "bound since", and a released one
   * has no such date.
   *
   * Fire and forget: the send is started and NOT awaited, so the 409 never
   * waits on a slow or hung mail relay. Never throws; a failed send is logged.
   */
  private notifyBoundElsewhere(current: LicenseRecord): void {
    if (!current.clusterBoundAt) return;
    const boundSince = new Date(current.clusterBoundAt);
    const send = async () => {
      await this.notifications.notify({
        key: 'license.bound_elsewhere',
        appId: current.appId,
        userId: current.userId,
        dedupeKey: boundElsewhereDedupeKey(new Date()),
        vars: {
          planName: await this.notifications.planDisplayName(current.appId, current.plan),
          ...dateVars('boundSince', boundSince),
        },
      });
    };
    void send().catch((err) => {
      this.logger.warn({ err, appId: current.appId, userId: current.userId }, 'Could not mail the bound-elsewhere notice');
    });
  }

  /**
   * The chain check lives in platform-api because that is where the roots are.
   * Paygate holds no key material of any kind.
   */
  private async verifyLicense(
    license: string,
  ): Promise<{ valid: true; payload: { app_id: string; holder_id?: string } } | { valid: false; reason: string }> {
    let res: Response;
    try {
      res = await fetch(`${this.config.PLATFORM_API_URL}/internal/licenses/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.config.PLATFORM_ADMIN_KEY}`,
        },
        body: JSON.stringify({ license }),
      });
    } catch (err) {
      throw new ProviderError('platform-api', err instanceof Error ? err.message : 'Verification failed', 502);
    }

    if (!res.ok) {
      throw new ProviderError('platform-api', `Licence verification returned ${res.status}`, 502);
    }

    const body = (await res.json()) as {
      valid: boolean;
      reason?: string;
      lic_payload?: { app_id: string; holder_id?: string };
    };

    if (!body.valid || !body.lic_payload) {
      return { valid: false, reason: body.reason ?? 'Licence did not verify' };
    }

    return { valid: true, payload: body.lic_payload };
  }

  private async getAppLicensingConfig(appId: string): Promise<AppLicensingConfig> {
    const rows = await this.platformDb
      .select({ config: apps.config })
      .from(apps)
      .where(eq(apps.appId, appId))
      .limit(1);

    const config = rows[0]?.config as { licensing?: AppLicensingConfig } | null;
    return config?.licensing ?? {};
  }

  /**
   * Who the licence is made out to.
   *
   * The name on a licence should be the customer's, so it is read from the
   * identity the stack already holds. When that lookup fails the licence is
   * still issued, made out to the user id — an unnamed licence beats a missing
   * one — and there is then no address to mail it to, which the caller records
   * honestly rather than papering over.
   */
  private async resolveHolder(appId: string, userId: string): Promise<{ name: string; email: string | null }> {
    try {
      const res = await fetch(`${this.config.AUTH_GATEWAY_URL}/api/v1/${appId}/users/${userId}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${this.config.PLATFORM_ADMIN_KEY}` },
      });

      if (!res.ok) throw new Error(`auth-gateway returned ${res.status}`);

      const body = (await res.json()) as {
        data?: { email?: string; firstName?: string; lastName?: string };
      };
      const user = body.data ?? {};
      const fullName = [user.firstName, user.lastName].filter(Boolean).join(' ').trim();

      return { name: fullName || user.email || userId, email: user.email ?? null };
    } catch (err) {
      this.logger.warn(
        { err, appId, userId },
        'Could not resolve the licence holder from the auth gateway; issuing to the user id',
      );
      return { name: userId, email: null };
    }
  }

  private async signLicense(body: {
    app_id: string;
    holder_id: string;
    holder: string;
    plan: string;
    expires_at: string;
    grace_until: string;
    entitlements: Entitlements;
    /** The installation the licence is bound to; signed into the key when set. */
    cluster_id?: string;
  }): Promise<{ license: string; issued_at: string }> {
    const res = await fetch(`${this.config.PLATFORM_API_URL}/internal/licenses/issue`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.config.PLATFORM_ADMIN_KEY}`,
      },
      body: JSON.stringify(body),
    });

    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new ProviderError(
        'platform-api',
        (data.message as string) ?? `Licence signing returned ${res.status}`,
        res.status >= 500 ? 502 : res.status,
      );
    }

    return data as unknown as { license: string; issued_at: string };
  }

  /**
   * Mail the licence, through the stack's template catalogue.
   *
   * `license.issued` the first time, `license.renewed` when a licence for this
   * app/user pair already existed — the same event, but the second one has to
   * say "replace what you have" rather than "here is your key", or a customer
   * who already installed one has no idea whether to act.
   *
   * The dedupe key is the expiry: re-issuing the same period (a webhook the
   * provider retried, or an update that changed nothing) mails once, and the
   * next renewal, which moves the expiry, mails again.
   *
   * Returns the delivery time, or null when nothing was actually sent.
   */
  private async deliver(
    email: string | null,
    holder: string,
    input: IssueInput,
    license: string,
    expiresAt: Date,
    graceUntil: Date,
    isRenewal: boolean,
  ): Promise<Date | null> {
    if (!email) return null;

    const result = await this.notifications.notify({
      key: isRenewal ? 'license.renewed' : 'license.issued',
      appId: input.appId,
      userId: input.userId,
      dedupeKey: `license_${expiresAt.toISOString()}`,
      recipient: { name: holder, email },
      vars: {
        planName: await this.notifications.planDisplayName(input.appId, input.plan),
        licenseKey: license,
        ...dateVars('expiresAt', expiresAt),
        ...dateVars('graceUntil', graceUntil),
      },
    });

    if (result !== 'sent') {
      this.logger.warn(
        { appId: input.appId, userId: input.userId, to: email, result },
        'Licence issued but not emailed. It remains available from the fetch endpoint.',
      );
      return null;
    }

    const deliveredAt = new Date();
    await this.db
      .update(licenses)
      .set({ deliveredTo: email, deliveredAt })
      .where(and(eq(licenses.appId, input.appId), eq(licenses.userId, input.userId)));

    return deliveredAt;
  }
}
