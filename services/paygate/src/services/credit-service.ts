import { eq, and, desc, sql, gte, lte, gt, isNotNull, isNull, or } from 'drizzle-orm';
import { creditBalances, creditTransactions, giftedCredits, billingConfig } from '@saas-stack/db';
import { InsufficientCreditsError, ConflictError } from '@saas-stack/shared';
import type { PaygateDb } from '@saas-stack/db';
import type { Logger } from '@saas-stack/shared';

export interface CreditTypeBalance {
  creditTypeId: string;
  tierBalance: number;
  boughtBalance: number;
  giftedBalance: number;
  totalBalance: number;
  lastRefreshAt: string | null;
}

export interface MultiTypeBalance {
  appId: string;
  userId: string;
  creditTypes: CreditTypeBalance[];
}

export interface CreditTransaction {
  id: string;
  appId: string;
  userId: string;
  creditTypeId: string | null;
  balanceCategory: string | null;
  type: string;
  amount: number;
  balanceAfter: number;
  reason: string | null;
  idempotencyKey: string | null;
  providerReference: string | null;
  createdAt: string;
}

export interface CreditHistoryOptions {
  page: number;
  perPage: number;
  type?: string;
  creditTypeId?: string;
  startDate?: string;
  endDate?: string;
}

/** What a tier declares about one credit type. */
export interface TierCredit {
  id: string;
  addOnSubscription?: number;
  monthlyReload?: number;
  monthlyCap?: number;
  annualReload?: number;
  annualCap?: number;
}

/** The part of a span that lies after `at`, 0–1. */
function shareLeft(at: Date, from: Date, until: Date): number {
  const span = until.getTime() - from.getTime();
  if (span <= 0) return 0;
  return Math.min(1, Math.max(0, (until.getTime() - at.getTime()) / span));
}

/** Postgres unique-violation (SQLSTATE 23505), possibly wrapped by the driver/ORM. */
function isUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; cause?: { code?: string } };
  return e.code === '23505' || e.cause?.code === '23505';
}

/**
 * The ledger's entries under one idempotency key. A key belongs to one app,
 * one customer and one kind of entry, so what an app calls its deduction can
 * never stand for a purchase, or for anybody else's deduction.
 */
const underKey = (appId: string, userId: string, type: string, key: string) => and(
  eq(creditTransactions.appId, appId),
  eq(creditTransactions.userId, userId),
  eq(creditTransactions.type, type),
  eq(creditTransactions.idempotencyKey, key),
);

export class CreditService {
  constructor(
    private readonly db: PaygateDb,
    private readonly logger: Logger,
  ) {}

  async getBalance(appId: string, userId: string, creditTypeId?: string): Promise<MultiTypeBalance> {
    // Get all configured credit types for this app
    const creditTypeConfigs = await this.db
      .select({ configKey: billingConfig.configKey })
      .from(billingConfig)
      .where(
        and(
          eq(billingConfig.appId, appId),
          eq(billingConfig.configType, 'credit_type'),
        ),
      );

    const creditTypeIds = creditTypeId
      ? [creditTypeId]
      : creditTypeConfigs.map((c) => c.configKey);

    // If no credit types configured, return empty
    if (creditTypeIds.length === 0) {
      return { appId, userId, creditTypes: [] };
    }

    const result: CreditTypeBalance[] = [];

    for (const ctId of creditTypeIds) {
      // Ensure balance row exists
      await this.db
        .insert(creditBalances)
        .values({ appId, userId, creditTypeId: ctId, tierBalance: 0, boughtBalance: 0 })
        .onConflictDoNothing();

      // Fetch balance row
      const rows = await this.db
        .select()
        .from(creditBalances)
        .where(
          and(
            eq(creditBalances.appId, appId),
            eq(creditBalances.userId, userId),
            eq(creditBalances.creditTypeId, ctId),
          ),
        )
        .limit(1);

      const row = rows[0];

      // Calculate gifted balance (non-expired, remaining > 0)
      const giftedResult = await this.db
        .select({ total: sql<number>`COALESCE(SUM(${giftedCredits.remaining}), 0)::int` })
        .from(giftedCredits)
        .where(
          and(
            eq(giftedCredits.appId, appId),
            eq(giftedCredits.userId, userId),
            eq(giftedCredits.creditTypeId, ctId),
            gt(giftedCredits.remaining, 0),
            or(
              isNull(giftedCredits.expiresAt),
              gt(giftedCredits.expiresAt, new Date()),
            ),
          ),
        );

      const giftedBalance = giftedResult[0]?.total ?? 0;
      const tierBalance = row?.tierBalance ?? 0;
      const boughtBalance = row?.boughtBalance ?? 0;

      result.push({
        creditTypeId: ctId,
        tierBalance,
        boughtBalance,
        giftedBalance,
        totalBalance: tierBalance + boughtBalance + giftedBalance,
        lastRefreshAt: row?.lastRefreshAt?.toISOString() ?? null,
      });
    }

    return { appId, userId, creditTypes: result };
  }

  /**
   * With an `idempotencyKey` the credits are taken once per key. The same key
   * with another amount or credit type is refused: answering it as done would
   * tell the app that credits were taken which were not.
   */
  async deductCredits(
    appId: string,
    userId: string,
    creditTypeId: string,
    amount: number,
    reason: string,
    idempotencyKey?: string,
  ): Promise<MultiTypeBalance> {
    if (amount <= 0) {
      throw new ConflictError('Deduction amount must be positive');
    }

    // The whole read→decide→write→audit sequence runs in ONE transaction so
    // the FOR UPDATE locks are held until commit and balance + audit rows
    // can never diverge. Requests with the same key wait for each other, so
    // the second one always sees what the first one wrote.
    await this.db.transaction(async (tx) => {
      if (idempotencyKey) {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([appId, userId, idempotencyKey])}, 0))`);
        const existing = await tx
          .select({ amount: creditTransactions.amount, creditTypeId: creditTransactions.creditTypeId })
          .from(creditTransactions)
          .where(underKey(appId, userId, 'deduction', idempotencyKey));

        if (existing.length > 0) {
          const taken = existing.reduce((sum, entry) => sum - entry.amount, 0);
          if (taken !== amount || existing.some((entry) => entry.creditTypeId !== creditTypeId)) {
            throw new ConflictError('This idempotency_key was used for a deduction of another amount or credit type');
          }
          this.logger.info({ idempotencyKey }, 'Idempotent deduction already processed');
          return;
        }
      }

      // Ensure balance row exists
      await tx
        .insert(creditBalances)
        .values({ appId, userId, creditTypeId, tierBalance: 0, boughtBalance: 0 })
        .onConflictDoNothing();

      // Lock gifted credits (earliest expiry first) + the balance row, and
      // compute total availability under those locks.
      const result = await tx.execute(sql`
        WITH locked_gifts AS (
          SELECT id, remaining, expires_at
          FROM gifted_credits
          WHERE app_id = ${appId}
            AND user_id = ${userId}::uuid
            AND credit_type_id = ${creditTypeId}
            AND remaining > 0
            AND (expires_at IS NULL OR expires_at > NOW())
          ORDER BY expires_at ASC NULLS LAST, created_at ASC
          FOR UPDATE
        ),
        locked_balance AS (
          SELECT tier_balance, bought_balance
          FROM credit_balances
          WHERE app_id = ${appId}
            AND user_id = ${userId}::uuid
            AND credit_type_id = ${creditTypeId}
          FOR UPDATE
        )
        SELECT
          COALESCE((SELECT SUM(remaining) FROM locked_gifts), 0)::int AS gifted_total,
          COALESCE((SELECT tier_balance FROM locked_balance), 0) AS tier_bal,
          COALESCE((SELECT bought_balance FROM locked_balance), 0) AS bought_bal
      `);

      const rows = result as unknown as Array<{
        gifted_total: number;
        tier_bal: number;
        bought_bal: number;
      }>;

      const { gifted_total, tier_bal, bought_bal } = rows[0];
      const totalAvailable = gifted_total + tier_bal + bought_bal;

      if (totalAvailable < amount) {
        // Throwing rolls the transaction back (including the ensure-row insert).
        throw new InsufficientCreditsError(totalAvailable, amount);
      }

      // Calculate deduction distribution: gifted → tier → bought
      let remaining = amount;
      let fromGifted = 0;
      let fromTier = 0;
      let fromBought = 0;

      if (remaining > 0 && gifted_total > 0) {
        fromGifted = Math.min(remaining, gifted_total);
        remaining -= fromGifted;
      }

      if (remaining > 0 && tier_bal > 0) {
        fromTier = Math.min(remaining, tier_bal);
        remaining -= fromTier;
      }

      if (remaining > 0 && bought_bal > 0) {
        fromBought = Math.min(remaining, bought_bal);
        // Nothing reads `remaining` after the last bucket, but the three
        // decrements are deliberately symmetric: dropping this one would make
        // adding a fourth bucket a silent bug.
        // eslint-disable-next-line no-useless-assignment
        remaining -= fromBought;
      }

      // Apply gifted deductions row by row (earliest expiry first); the rows
      // are already locked by the CTE above, so this read is stable.
      if (fromGifted > 0) {
        let giftedRemaining = fromGifted;
        const giftRows = await tx
          .select({ id: giftedCredits.id, remaining: giftedCredits.remaining })
          .from(giftedCredits)
          .where(
            and(
              eq(giftedCredits.appId, appId),
              eq(giftedCredits.userId, userId),
              eq(giftedCredits.creditTypeId, creditTypeId),
              gt(giftedCredits.remaining, 0),
              or(
                isNull(giftedCredits.expiresAt),
                gt(giftedCredits.expiresAt, new Date()),
              ),
            ),
          )
          .orderBy(sql`expires_at ASC NULLS LAST`, giftedCredits.createdAt);

        for (const gift of giftRows) {
          if (giftedRemaining <= 0) break;
          const deductFromThis = Math.min(giftedRemaining, gift.remaining);
          await tx
            .update(giftedCredits)
            .set({ remaining: gift.remaining - deductFromThis })
            .where(eq(giftedCredits.id, gift.id));
          giftedRemaining -= deductFromThis;
        }
      }

      // Apply tier + bought deductions
      if (fromTier > 0 || fromBought > 0) {
        await tx
          .update(creditBalances)
          .set({
            tierBalance: sql`${creditBalances.tierBalance} - ${fromTier}`,
            boughtBalance: sql`${creditBalances.boughtBalance} - ${fromBought}`,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(creditBalances.appId, appId),
              eq(creditBalances.userId, userId),
              eq(creditBalances.creditTypeId, creditTypeId),
            ),
          );
      }

      // Calculate new total balance after deduction
      const newTotalBalance = (gifted_total - fromGifted) + (tier_bal - fromTier) + (bought_bal - fromBought);

      // Insert transaction records for each category touched
      const txnValues: Array<{
        appId: string;
        userId: string;
        creditTypeId: string;
        balanceCategory: string;
        type: string;
        amount: number;
        balanceAfter: number;
        reason: string;
        idempotencyKey: string | null;
      }> = [];

      if (fromGifted > 0) {
        txnValues.push({
          appId, userId, creditTypeId,
          balanceCategory: 'gifted',
          type: 'deduction',
          amount: -fromGifted,
          balanceAfter: newTotalBalance,
          reason,
          idempotencyKey: idempotencyKey ?? null,
        });
      }

      if (fromTier > 0) {
        txnValues.push({
          appId, userId, creditTypeId,
          balanceCategory: 'tier',
          type: 'deduction',
          amount: -fromTier,
          balanceAfter: newTotalBalance,
          reason,
          idempotencyKey: idempotencyKey ?? null,
        });
      }

      if (fromBought > 0) {
        txnValues.push({
          appId, userId, creditTypeId,
          balanceCategory: 'bought',
          type: 'deduction',
          amount: -fromBought,
          balanceAfter: newTotalBalance,
          reason,
          idempotencyKey: idempotencyKey ?? null,
        });
      }

      for (const txn of txnValues) {
        await tx.insert(creditTransactions).values(txn);
      }
    });

    return this.getBalance(appId, userId, creditTypeId);
  }

  /**
   * THE CREDITS OF A PLAN ARE SETTLED LIKE ITS PRICE.
   *
   * A billing period brings the plan's credits once. A plan changed inside
   * the period is prorated by the provider: the unused part of the old plan is
   * credited, the new plan is charged for the days left. The credits follow
   * the same sum, so changing back and forth ends where it began. What the old
   * plan gives back is taken from the balance; what was already spent of it is
   * owed and comes off the next credits.
   *
   * Every event about the subscription may call this with what it knows; a
   * period or a plan already settled is left as it is.
   *
   * `paid`: the caller holds the payment for this period. Without it a new
   * period of a known subscription waits: it begins before it is charged.
   */
  async settlePlanCredits(appId: string, userId: string, input: {
    subscriptionId: string;
    tier: string;
    billingCycle: 'monthly' | 'yearly';
    start: Date;
    end: Date;
    at: Date;
    paid: boolean;
    credits: TierCredit[];
  }): Promise<void> {
    const { subscriptionId, tier, billingCycle: cycle, start, end, at, paid, credits } = input;
    // The old plan may have brought a type the new one does not.
    const known = await this.db
      .select({ id: creditBalances.creditTypeId })
      .from(creditBalances)
      .where(and(eq(creditBalances.appId, appId), eq(creditBalances.userId, userId), isNotNull(creditBalances.planPeriod)));
    const types = new Set([...credits.map((c) => c.id), ...known.map((k) => k.id)]);

    for (const creditTypeId of types) {
      const plan = credits.find((c) => c.id === creditTypeId);
      const reload = (cycle === 'yearly' ? plan?.annualReload : plan?.monthlyReload) ?? 0;
      const cap = cycle === 'yearly' ? plan?.annualCap : plan?.monthlyCap;

      await this.db.transaction(async (tx) => {
        const mine = and(eq(creditBalances.appId, appId), eq(creditBalances.userId, userId), eq(creditBalances.creditTypeId, creditTypeId));
        await tx.insert(creditBalances).values({ appId, userId, creditTypeId, tierBalance: 0, boughtBalance: 0 }).onConflictDoNothing();
        const [row] = await tx.select().from(creditBalances).where(mine).for('update');
        const last = row.planPeriod;
        const same = last?.subscription === subscriptionId;
        const opens = !same || start.getTime() > Date.parse(last.start);
        if (same && opens && !paid) return;
        if (same && !opens && (start.getTime() < Date.parse(last.start) || (last.tier === tier && last.cycle === cycle))) return;

        const from = opens ? start : new Date(Math.min(Math.max(at.getTime(), Date.parse(last!.from)), end.getTime()));
        const granted = opens ? reload : Math.floor(reload * shareLeft(from, start, end));
        const back = same ? Math.ceil(last.granted * shareLeft(from, new Date(last.from), new Date(last.until))) : 0;
        const settled = row.tierBalance + granted - back - (last?.owed ?? 0);
        const limit = cap && cap > 0 ? cap : opens && reload > 0 ? reload : Infinity;
        const tierBalance = Math.min(Math.max(settled, 0), limit);

        await tx
          .update(creditBalances)
          .set({
            tierBalance,
            planPeriod: {
              subscription: subscriptionId, tier, cycle, start: start.toISOString(), from: from.toISOString(), until: end.toISOString(),
              granted, owed: Math.max(0, -settled),
            },
            ...(opens && reload > 0 ? { lastRefreshAt: new Date() } : {}),
            updatedAt: new Date(),
          })
          .where(mine);

        if (tierBalance !== row.tierBalance) {
          await tx.insert(creditTransactions).values({
            appId, userId, creditTypeId,
            balanceCategory: 'tier',
            type: 'tier_reload',
            amount: tierBalance - row.tierBalance,
            balanceAfter: tierBalance,
            reason: opens ? 'Subscription credit reload' : 'Credits settled for a plan change',
          });
        }
        this.logger.info({ appId, userId, creditTypeId, tier, cycle, opens, granted, back, tierBalance }, 'Plan credits settled');
      });
    }
  }

  async addBoughtCredits(
    appId: string,
    userId: string,
    creditTypeId: string,
    amount: number,
    reason: string,
    providerReference?: string,
    idempotencyKey?: string,
  ): Promise<MultiTypeBalance> {
    if (amount <= 0) {
      throw new ConflictError('Credit amount must be positive');
    }

    // Balance update + audit row commit atomically; the optional idempotency
    // key (derived from the provider transaction id for webhook grants) makes
    // duplicate logical payments — distinct provider event ids for the same
    // charge — grant exactly once.
    try {
      await this.db.transaction(async (tx) => {
        if (idempotencyKey) {
          const existing = await tx
            .select({ id: creditTransactions.id })
            .from(creditTransactions)
            .where(underKey(appId, userId, 'purchase', idempotencyKey))
            .limit(1);

          if (existing.length > 0) {
            this.logger.info({ idempotencyKey }, 'Idempotent credit grant already processed');
            return;
          }
        }

        // Ensure balance row exists
        await tx
          .insert(creditBalances)
          .values({ appId, userId, creditTypeId, tierBalance: 0, boughtBalance: 0 })
          .onConflictDoNothing();

        const updated = await tx
          .update(creditBalances)
          .set({
            boughtBalance: sql`${creditBalances.boughtBalance} + ${amount}`,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(creditBalances.appId, appId),
              eq(creditBalances.userId, userId),
              eq(creditBalances.creditTypeId, creditTypeId),
            ),
          )
          .returning({
            tierBalance: creditBalances.tierBalance,
            boughtBalance: creditBalances.boughtBalance,
          });

        const giftedResult = await tx
          .select({ total: sql<number>`COALESCE(SUM(${giftedCredits.remaining}), 0)::int` })
          .from(giftedCredits)
          .where(
            and(
              eq(giftedCredits.appId, appId),
              eq(giftedCredits.userId, userId),
              eq(giftedCredits.creditTypeId, creditTypeId),
              gt(giftedCredits.remaining, 0),
              or(
                isNull(giftedCredits.expiresAt),
                gt(giftedCredits.expiresAt, new Date()),
              ),
            ),
          );

        const totalAfter =
          (updated[0]?.tierBalance ?? 0) +
          (updated[0]?.boughtBalance ?? 0) +
          (giftedResult[0]?.total ?? 0);

        await tx.insert(creditTransactions).values({
          appId,
          userId,
          creditTypeId,
          balanceCategory: 'bought',
          type: 'purchase',
          amount,
          balanceAfter: totalAfter,
          reason,
          idempotencyKey: idempotencyKey ?? null,
          providerReference: providerReference ?? null,
        });
      });
    } catch (err) {
      if (idempotencyKey && isUniqueViolation(err)) {
        this.logger.info({ idempotencyKey }, 'Concurrent idempotent credit grant, treating as processed');
      } else {
        throw err;
      }
    }

    return this.getBalance(appId, userId, creditTypeId);
  }

  /** With an `idempotencyKey` the credits are granted once per key. */
  async addTierCredits(
    appId: string,
    userId: string,
    creditTypeId: string,
    amount: number,
    reason: string,
    idempotencyKey?: string,
  ): Promise<MultiTypeBalance> {
    if (amount <= 0) {
      throw new ConflictError('Credit amount must be positive');
    }

    const before = await this.getBalance(appId, userId, creditTypeId);
    await this.db.transaction(async (tx) => {
      // The ledger row first: its key decides whether anything is granted.
      const [entry] = await tx
        .insert(creditTransactions)
        .values({
          appId,
          userId,
          creditTypeId,
          balanceCategory: 'tier',
          type: 'subscription_refresh',
          amount,
          balanceAfter: (before.creditTypes[0]?.totalBalance ?? 0) + amount,
          reason,
          idempotencyKey: idempotencyKey ?? null,
        })
        .onConflictDoNothing({
          target: [creditTransactions.appId, creditTransactions.userId, creditTransactions.type, creditTransactions.idempotencyKey, creditTransactions.balanceCategory],
        })
        .returning({ id: creditTransactions.id });
      if (!entry) return;

      await tx
        .update(creditBalances)
        .set({
          tierBalance: sql`${creditBalances.tierBalance} + ${amount}`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(creditBalances.appId, appId),
            eq(creditBalances.userId, userId),
            eq(creditBalances.creditTypeId, creditTypeId),
          ),
        );
    });

    return this.getBalance(appId, userId, creditTypeId);
  }

  async addGiftedCredits(
    appId: string,
    userId: string,
    creditTypeId: string,
    amount: number,
    description: string,
    reason: string,
    expiresAt?: Date | null,
    giftedBy?: string,
  ): Promise<{ giftedCredit: { id: string }; balance: MultiTypeBalance }> {
    if (amount <= 0) {
      throw new ConflictError('Gift amount must be positive');
    }

    const [inserted] = await this.db
      .insert(giftedCredits)
      .values({
        appId,
        userId,
        creditTypeId,
        originalAmount: amount,
        remaining: amount,
        description,
        reason,
        expiresAt: expiresAt ?? null,
        giftedBy: giftedBy ?? null,
      })
      .returning({ id: giftedCredits.id });

    const balance = await this.getBalance(appId, userId, creditTypeId);
    const totalAfter = balance.creditTypes[0]?.totalBalance ?? 0;

    await this.db.insert(creditTransactions).values({
      appId,
      userId,
      creditTypeId,
      balanceCategory: 'gifted',
      type: 'gift',
      amount,
      balanceAfter: totalAfter,
      reason: description,
    });

    return { giftedCredit: { id: inserted.id }, balance };
  }

  /** What one payment granted, from the ledger. */
  async creditsBoughtWith(appId: string, userId: string, providerReference: string): Promise<Array<{ id: string; amount: number }>> {
    const rows = await this.db
      .select({ id: creditTransactions.creditTypeId, amount: creditTransactions.amount })
      .from(creditTransactions)
      .where(and(
        eq(creditTransactions.appId, appId),
        eq(creditTransactions.userId, userId),
        eq(creditTransactions.type, 'purchase'),
        eq(creditTransactions.providerReference, providerReference),
      ));
    return rows.flatMap((r) => (r.id ? [{ id: r.id, amount: r.amount }] : []));
  }

  /**
   * Take back credits a refunded or charged-back purchase granted.
   *
   * Removes up to `amount` from the BOUGHT balance and never below zero: what
   * the customer already spent is gone and cannot be re-collected, so the
   * ledger records what was actually withdrawn, not what was asked for. Tier
   * and gifted balances are untouched — they were never paid for by this
   * charge. Idempotent on `idempotencyKey` like every other write here.
   *
   * Returns how many credits were withdrawn.
   */
  async revokeBoughtCredits(
    appId: string,
    userId: string,
    creditTypeId: string,
    amount: number,
    reason: string,
    providerReference?: string,
    idempotencyKey?: string,
  ): Promise<number> {
    if (amount <= 0) return 0;

    let withdrawn = 0;
    try {
      await this.db.transaction(async (tx) => {
        if (idempotencyKey) {
          const existing = await tx
            .select({ amount: creditTransactions.amount })
            .from(creditTransactions)
            .where(underKey(appId, userId, 'refund', idempotencyKey))
            .limit(1);
          if (existing.length > 0) {
            this.logger.info({ idempotencyKey }, 'Idempotent credit revocation already processed');
            withdrawn = Math.abs(existing[0].amount);
            return;
          }
        }

        await tx
          .insert(creditBalances)
          .values({ appId, userId, creditTypeId, tierBalance: 0, boughtBalance: 0 })
          .onConflictDoNothing();

        const locked = await tx.execute(sql`
          SELECT tier_balance, bought_balance
          FROM credit_balances
          WHERE app_id = ${appId} AND user_id = ${userId}::uuid AND credit_type_id = ${creditTypeId}
          FOR UPDATE
        `);
        const row = (locked as unknown as Array<{ tier_balance: number; bought_balance: number }>)[0];
        const bought = Number(row?.bought_balance ?? 0);
        const tier = Number(row?.tier_balance ?? 0);
        withdrawn = Math.min(amount, bought);

        if (withdrawn > 0) {
          await tx
            .update(creditBalances)
            .set({ boughtBalance: sql`${creditBalances.boughtBalance} - ${withdrawn}`, updatedAt: new Date() })
            .where(
              and(
                eq(creditBalances.appId, appId),
                eq(creditBalances.userId, userId),
                eq(creditBalances.creditTypeId, creditTypeId),
              ),
            );
        }

        const giftedResult = await tx
          .select({ total: sql<number>`COALESCE(SUM(${giftedCredits.remaining}), 0)::int` })
          .from(giftedCredits)
          .where(
            and(
              eq(giftedCredits.appId, appId),
              eq(giftedCredits.userId, userId),
              eq(giftedCredits.creditTypeId, creditTypeId),
              gt(giftedCredits.remaining, 0),
              or(isNull(giftedCredits.expiresAt), gt(giftedCredits.expiresAt, new Date())),
            ),
          );

        // Recorded even when nothing could be withdrawn: the ledger then shows
        // the refund arrived and the credits were already spent.
        await tx.insert(creditTransactions).values({
          appId,
          userId,
          creditTypeId,
          balanceCategory: 'bought',
          type: 'refund',
          amount: -withdrawn,
          balanceAfter: tier + (bought - withdrawn) + (giftedResult[0]?.total ?? 0),
          reason,
          idempotencyKey: idempotencyKey ?? null,
          providerReference: providerReference ?? null,
        });
      });
    } catch (err) {
      if (idempotencyKey && isUniqueViolation(err)) {
        this.logger.info({ idempotencyKey }, 'Concurrent idempotent credit revocation, treating as processed');
      } else {
        throw err;
      }
    }

    return withdrawn;
  }

  /**
   * The credits a tier brings when it starts, and its cap. `startKey` names
   * the start — the subscription and the tier — which brings them once.
   */
  async handleTierChange(
    appId: string,
    userId: string,
    newTierConfig: { credits?: TierCredit[] },
    billingCycle: 'monthly' | 'yearly',
    startKey: string,
  ): Promise<void> {
    const credits = newTierConfig.credits ?? [];

    for (const credit of credits) {
      // Add initial credits if addOnSubscription > 0
      if (credit.addOnSubscription && credit.addOnSubscription > 0) {
        await this.addTierCredits(
          appId, userId, credit.id, credit.addOnSubscription,
          'Initial subscription credits',
          `start_${startKey}_${credit.id}`,
        );
      }

      // Apply cap based on billing cycle
      const cap = billingCycle === 'yearly' ? credit.annualCap : credit.monthlyCap;
      if (cap !== undefined && cap > 0) {
        // Get current tier balance and cap it
        const current = await this.db
          .select({ tierBalance: creditBalances.tierBalance })
          .from(creditBalances)
          .where(
            and(
              eq(creditBalances.appId, appId),
              eq(creditBalances.userId, userId),
              eq(creditBalances.creditTypeId, credit.id),
            ),
          )
          .limit(1);

        const currentTier = current[0]?.tierBalance ?? 0;
        if (currentTier > cap) {
          await this.db
            .update(creditBalances)
            .set({ tierBalance: cap, updatedAt: new Date() })
            .where(
              and(
                eq(creditBalances.appId, appId),
                eq(creditBalances.userId, userId),
                eq(creditBalances.creditTypeId, credit.id),
              ),
            );
        }
      }
    }
  }

  async getHistory(
    appId: string,
    userId: string,
    options: CreditHistoryOptions,
  ): Promise<{ items: CreditTransaction[]; total: number; page: number; perPage: number; totalPages: number }> {
    const { page, perPage, type, creditTypeId, startDate, endDate } = options;
    const offset = (page - 1) * perPage;

    const conditions = [
      eq(creditTransactions.appId, appId),
      eq(creditTransactions.userId, userId),
    ];

    if (type) {
      conditions.push(eq(creditTransactions.type, type));
    }
    if (creditTypeId) {
      conditions.push(eq(creditTransactions.creditTypeId, creditTypeId));
    }
    if (startDate) {
      conditions.push(gte(creditTransactions.createdAt, new Date(startDate)));
    }
    if (endDate) {
      conditions.push(lte(creditTransactions.createdAt, new Date(endDate)));
    }

    const whereClause = and(...conditions);

    const [items, countResult] = await Promise.all([
      this.db
        .select()
        .from(creditTransactions)
        .where(whereClause)
        .orderBy(desc(creditTransactions.createdAt))
        .limit(perPage)
        .offset(offset),
      this.db
        .select({ count: sql<number>`count(*)::int` })
        .from(creditTransactions)
        .where(whereClause),
    ]);

    const total = countResult[0]?.count ?? 0;

    return {
      items: items.map((row) => ({
        id: row.id,
        appId: row.appId,
        userId: row.userId,
        creditTypeId: row.creditTypeId,
        balanceCategory: row.balanceCategory,
        type: row.type,
        amount: row.amount,
        balanceAfter: row.balanceAfter,
        reason: row.reason,
        idempotencyKey: row.idempotencyKey,
        providerReference: row.providerReference,
        createdAt: row.createdAt.toISOString(),
      })),
      total,
      page,
      perPage,
      totalPages: Math.ceil(total / perPage),
    };
  }

  async cleanupExpiredGifts(appId?: string): Promise<number> {
    const conditions = [
      or(
        eq(giftedCredits.remaining, 0),
        and(
          sql`${giftedCredits.expiresAt} IS NOT NULL`,
          sql`${giftedCredits.expiresAt} < NOW()`,
        ),
      ),
    ];

    if (appId) {
      conditions.push(eq(giftedCredits.appId, appId));
    }

    const deleted = await this.db
      .delete(giftedCredits)
      .where(and(...conditions))
      .returning({ id: giftedCredits.id });

    return deleted.length;
  }
}
