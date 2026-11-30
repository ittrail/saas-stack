import crypto from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { billingConfig, checkoutOrders } from '@saas-stack/db';
import type { PaygateDb } from '@saas-stack/db';
import type { BillingProvider, CheckoutResult, Logger } from '@saas-stack/shared';
import type { CheckoutLegalTexts } from './checkout-legal-texts.js';
import { declaredAmounts, priceIdsOf } from './tier-pricing.js';
import { cancelPageUrl } from './purchase-guard.js';

/**
 * THE BUTTON THAT CONCLUDES THE CONTRACT (order S21: § 312j BGB, § 8 FAGG,
 * CJEU C-249/21).
 *
 * The law looks at the button alone: it has to name the obligation to pay —
 * "zahlungspflichtig bestellen", "kaufen". Stripe's subscription checkout
 * labels it "Subscribe" and cannot be told otherwise (`submit_type` accepts
 * only `auto` and `subscribe` in subscription mode — tried against the API on
 * 2026-10-23, `pay` is refused). So every Stripe checkout the stack creates
 * is handed back as the stack's ORDER PAGE instead of Stripe's URL: a summary
 * of what is being bought (plan, price with tax, term, renewal, terms,
 * withdrawal notice) and a button reading "order with obligation to pay".
 * Pressing it is recorded here — the moment the contract was made — and only
 * then is the browser sent to Stripe, which takes the payment.
 *
 * `CHECKOUT_ORDER_PAGE=false` hands out Stripe's URL directly again. Whether
 * the wording suffices is the operator's call after legal review.
 */

export type OrderKind = 'subscription' | 'one_time' | 'credits' | 'change';

/**
 * How long an order for a plan change may be confirmed. Its amount is a
 * preview computed for one moment; half an hour later the customer is shown
 * a fresh one rather than charged for a moment long past.
 */
export const CHANGE_ORDER_TTL_MS = 30 * 60 * 1000;

/** What a confirmed change order needs from the rest of PayGate (wired in index.ts). */
export interface ChangeOrderDeps {
  /** Make the change, prorated at once for `prorationDate`. Throws what the provider refused. */
  change(input: { appId: string; userId: string; tier: string; billingCycle: 'monthly' | 'yearly'; prorationDate: number }): Promise<void>;
  /** The order confirmation with the contract documents (S22). Never throws. */
  confirmed(input: {
    orderId: string; appId: string; userId: string; tier: string; previousTier: string | null;
    billingCycle: 'monthly' | 'yearly'; amount: string | null; dueNow: string | null; currency: string | null;
    nextBillingAt: Date | null;
  }): Promise<void>;
}

export interface ChangeOrderInput {
  appId: string;
  userId: string;
  tier: string;
  billingCycle: 'monthly' | 'yearly';
  previousTier: string;
  previousCycle: string | null;
  /** The provider subscription being changed, and the price it moves onto. */
  subscriptionId: string;
  priceId: string;
  locale?: string;
  termsUrl?: string;
  /** Where the customer goes once the change is made: the plan page. */
  doneUrl: string;
  cancelUrl?: string;
}

export interface OrderInput {
  appId: string;
  userId: string;
  kind: OrderKind;
  tier?: string;
  /** The price the checkout sells; resolves a credit pack's name and amount. */
  priceId?: string;
  billingCycle?: 'monthly' | 'yearly';
  locale?: string;
  termsUrl?: string;
  cancelUrl?: string;
}

export interface OrderView {
  id: string;
  appId: string;
  /** Internal route only (platform key): what the order page asks PayGate about this customer. */
  userId: string;
  kind: OrderKind;
  tier: string | null;
  itemName: Record<string, string> | null;
  features: Array<Record<string, string>>;
  billingCycle: string | null;
  /** The new recurring price (or the one-time price), in major units. */
  amount: string | null;
  /** A change only: what it invoices at once (negative: credited), and when it bills next. */
  dueNow: string | null;
  nextBillingAt: string | null;
  previousTier: string | null;
  previousCycle: string | null;
  previousItemName: Record<string, string> | null;
  /** A change only: why the provider refused it the last time it was confirmed. */
  failure: string | null;
  currency: string | null;
  taxInclusive: boolean;
  locale: string | null;
  termsUrl: string | null;
  cancelUrl: string | null;
  cancelPageUrl: string | null;
  waiver: string;
  /** The app's own terms line with its link (order S24), or null: the page keeps its own sentence. */
  termsLine: string | null;
  expired: boolean;
  confirmedAt: string | null;
}

export class CheckoutOrderService {
  constructor(
    private readonly db: PaygateDb,
    private readonly options: {
      enabled: boolean;
      portalUrl: string | undefined;
      taxBehavior: 'inclusive' | 'exclusive';
      legalTexts: CheckoutLegalTexts;
      /** Plan changes through the order page; without it there are none (`createChange` refuses). */
      changes?: ChangeOrderDeps;
    },
    private readonly logger: Logger,
  ) {}

  get enabled(): boolean {
    return this.options.enabled && Boolean(this.options.portalUrl);
  }

  /**
   * The portal's order step for an app (`/apps/<appId>/order`), when every
   * purchase AND every plan change goes through the order page. The pricing
   * widget sends its buttons there when this is set (billing config
   * `orderUrl`), and changes plans in place, as before, when it is not.
   */
  orderStepUrl(appId: string, provider: BillingProvider): string | null {
    if (!this.enabled || !this.options.changes || !provider.previewSubscriptionChange) return null;
    return `${this.options.portalUrl!.replace(/\/$/, '')}/apps/${encodeURIComponent(appId)}/order`;
  }

  /**
   * The checkout result an app or a browser is given: the order page in
   * place of the provider's page. The provider's URL stays on the row and is
   * released by `confirm` only.
   */
  async wrap(input: OrderInput, result: CheckoutResult): Promise<CheckoutResult & { orderId?: string }> {
    if (!this.enabled || !result.checkoutUrl) return result;
    const item = await this.describe(input);
    const [row] = await this.db
      .insert(checkoutOrders)
      .values({
        appId: input.appId,
        userId: input.userId,
        kind: input.kind,
        tier: input.tier ?? null,
        creditPack: item.creditPack ?? null,
        billingCycle: input.kind === 'subscription' ? (input.billingCycle ?? 'monthly') : null,
        amountValue: item.amount ?? null,
        amountCurrency: item.currency ?? null,
        locale: input.locale ?? null,
        termsUrl: input.termsUrl ?? null,
        providerSessionId: result.checkoutId,
        providerSessionUrl: result.checkoutUrl,
        cancelUrl: input.cancelUrl ?? null,
        expiresAt: result.expiresAt ? new Date(result.expiresAt) : null,
      })
      .returning({ id: checkoutOrders.id });
    const base = this.options.portalUrl!.replace(/\/$/, '');
    return { ...result, checkoutUrl: `${base}/order/${row.id}`, orderId: row.id };
  }

  async view(id: string, now: Date = new Date()): Promise<OrderView | null> {
    const row = await this.row(id);
    if (!row) return null;
    const name = await this.itemName(row.appId, row.tier ? 'tier' : 'credit_pack', row.tier ?? row.creditPack);
    const previous = row.kind === 'change' && row.previousTier ? await this.itemName(row.appId, 'tier', row.previousTier) : null;
    // The app's own wording first (order S24), as on the provider's page.
    const legal = await this.options.legalTexts.forApp(row.appId);
    return {
      id: row.id,
      appId: row.appId,
      userId: row.userId,
      kind: row.kind as OrderKind,
      tier: row.tier,
      itemName: name.displayName,
      features: name.features,
      billingCycle: row.billingCycle,
      amount: row.amountValue,
      currency: row.amountCurrency,
      dueNow: row.dueNow ?? null,
      nextBillingAt: row.nextBillingAt?.toISOString() ?? null,
      previousTier: row.previousTier ?? null,
      previousCycle: row.previousCycle ?? null,
      previousItemName: previous?.displayName ?? null,
      failure: row.failure ?? null,
      taxInclusive: this.options.taxBehavior === 'inclusive',
      locale: row.locale,
      termsUrl: row.termsUrl,
      cancelUrl: row.cancelUrl,
      cancelPageUrl: row.kind === 'subscription' || row.kind === 'change' ? cancelPageUrl(this.options.portalUrl, row.appId) ?? null : null,
      waiver: legal.waiver(row.kind === 'subscription' || row.kind === 'change' ? 'subscription' : 'payment', row.locale ?? undefined),
      termsLine: row.termsUrl ? legal.ownTermsLine(row.termsUrl, row.locale ?? undefined) ?? null : null,
      expired: Boolean(row.expiresAt && row.expiresAt.getTime() <= now.getTime()),
      confirmedAt: row.confirmedAt?.toISOString() ?? null,
    };
  }

  /**
   * "Order with obligation to pay" was pressed. Records the first press (the
   * contract's moment) and releases the provider's page. An expired one
   * releases nothing: the provider would refuse the payment anyway.
   */
  async confirm(id: string, clientIp: string | undefined, now: Date = new Date()): Promise<{ url: string } | { expired: true } | { failed: string } | null> {
    const row = await this.row(id);
    if (!row) return null;
    if (row.kind === 'change') {
      // A change already made goes on to the plan page however late the
      // second press comes; only an unmade one expires.
      if (!row.confirmedAt && row.expiresAt && row.expiresAt.getTime() <= now.getTime()) return { expired: true };
      return this.confirmChange(row, clientIp, now);
    }
    if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) return { expired: true };
    if (!row.confirmedAt) {
      await this.db
        .update(checkoutOrders)
        .set({
          confirmedAt: now,
          confirmedIpHash: clientIp ? crypto.createHash('sha256').update(clientIp).digest('hex') : null,
        })
        .where(and(eq(checkoutOrders.id, id), isNull(checkoutOrders.confirmedAt)));
      this.logger.info({ orderId: id, appId: row.appId, kind: row.kind, tier: row.tier }, 'Order confirmed with obligation to pay');
    }
    return { url: row.providerSessionUrl };
  }

  /**
   * An order for moving a running subscription onto another tier or cycle.
   *
   * The provider's preview is taken now, for a fixed moment, and frozen on the
   * order: the page shows what the change charges today and when it bills
   * next, and the change made on confirmation uses the same moment, so the
   * customer is charged what they were shown.
   */
  async createChange(input: ChangeOrderInput, provider: BillingProvider, now: Date = new Date()): Promise<{ checkoutUrl: string; orderId: string }> {
    if (!this.enabled || !this.options.changes || !provider.previewSubscriptionChange) {
      throw new Error('Plan changes through the order page are not available on this stack');
    }
    const preview = await provider.previewSubscriptionChange(input.subscriptionId, input.priceId, {
      prorationDate: Math.floor(now.getTime() / 1000),
    });
    const item = await this.describe({ appId: input.appId, userId: input.userId, kind: 'subscription', tier: input.tier, billingCycle: input.billingCycle });
    const [row] = await this.db
      .insert(checkoutOrders)
      .values({
        appId: input.appId,
        userId: input.userId,
        kind: 'change',
        tier: input.tier,
        billingCycle: input.billingCycle,
        amountValue: item.amount ?? null,
        amountCurrency: preview.currency || item.currency || null,
        locale: input.locale ?? null,
        termsUrl: input.termsUrl ?? null,
        providerSessionId: input.subscriptionId,
        providerSessionUrl: input.doneUrl,
        cancelUrl: input.cancelUrl ?? null,
        expiresAt: new Date(now.getTime() + CHANGE_ORDER_TTL_MS),
        previousTier: input.previousTier,
        previousCycle: input.previousCycle,
        prorationDate: new Date(preview.prorationDate * 1000),
        dueNow: preview.dueNow,
        nextBillingAt: preview.nextBillingAt ? new Date(preview.nextBillingAt) : null,
      })
      .returning({ id: checkoutOrders.id });
    const base = this.options.portalUrl!.replace(/\/$/, '');
    return { checkoutUrl: `${base}/order/${row.id}`, orderId: row.id };
  }

  /**
   * "Zahlungspflichtig bestellen" on a change: the press is claimed once, the
   * change is made, the confirmation goes out. A change the provider refuses
   * (a declined card for the difference) gives the press back, keeps the
   * reason for the page, and leaves the subscription as it was. A second
   * press of a change already made goes on to the plan page.
   */
  private async confirmChange(
    row: typeof checkoutOrders.$inferSelect,
    clientIp: string | undefined,
    now: Date,
  ): Promise<{ url: string } | { failed: string }> {
    const changes = this.options.changes;
    if (!changes || !row.tier || !row.prorationDate) return { failed: 'This change can no longer be made here.' };
    const claimed = await this.db
      .update(checkoutOrders)
      .set({
        confirmedAt: now,
        confirmedIpHash: clientIp ? crypto.createHash('sha256').update(clientIp).digest('hex') : null,
        failure: null,
      })
      .where(and(eq(checkoutOrders.id, row.id), isNull(checkoutOrders.confirmedAt)))
      .returning({ id: checkoutOrders.id });
    if (claimed.length === 0) return { url: row.providerSessionUrl };

    const billingCycle = row.billingCycle === 'yearly' ? 'yearly' : 'monthly';
    try {
      await changes.change({
        appId: row.appId,
        userId: row.userId,
        tier: row.tier,
        billingCycle,
        prorationDate: Math.floor(row.prorationDate.getTime() / 1000),
      });
    } catch (err) {
      const failure = err instanceof Error ? err.message : String(err);
      await this.db
        .update(checkoutOrders)
        .set({ confirmedAt: null, confirmedIpHash: null, failure })
        .where(eq(checkoutOrders.id, row.id));
      this.logger.warn({ err, orderId: row.id, appId: row.appId, tier: row.tier }, 'A confirmed plan change was refused by the provider; the subscription is unchanged');
      return { failed: failure };
    }
    this.logger.info({ orderId: row.id, appId: row.appId, tier: row.tier, billingCycle, previousTier: row.previousTier }, 'Plan change ordered with obligation to pay and made');
    await changes.confirmed({
      orderId: row.id,
      appId: row.appId,
      userId: row.userId,
      tier: row.tier,
      previousTier: row.previousTier,
      billingCycle,
      amount: row.amountValue,
      dueNow: row.dueNow,
      currency: row.amountCurrency,
      nextBillingAt: row.nextBillingAt,
    });
    return { url: row.providerSessionUrl };
  }

  private async row(id: string) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null;
    const rows = await this.db.select().from(checkoutOrders).where(eq(checkoutOrders.id, id)).limit(1);
    return rows[0] ?? null;
  }

  /** What is being bought and for how much, from the app's own catalogue. */
  private async describe(input: OrderInput): Promise<{ amount?: string; currency?: string; creditPack?: string }> {
    try {
      if (input.kind === 'credits') {
        if (!input.priceId) return {};
        const packs = await this.db
          .select({ configKey: billingConfig.configKey, configData: billingConfig.configData, providerPriceIds: billingConfig.providerPriceIds })
          .from(billingConfig)
          .where(and(eq(billingConfig.appId, input.appId), eq(billingConfig.configType, 'credit_pack')));
        const pack = packs.find((p) => Object.values(priceIdsOf(p.providerPriceIds)).includes(input.priceId!));
        const data = (pack?.configData ?? {}) as { price?: string; currency?: string };
        return { creditPack: pack?.configKey, amount: data.price, currency: data.currency ?? 'EUR' };
      }
      if (!input.tier) return {};
      const rows = await this.db
        .select({ configData: billingConfig.configData })
        .from(billingConfig)
        .where(and(eq(billingConfig.appId, input.appId), eq(billingConfig.configType, 'tier'), eq(billingConfig.configKey, input.tier)))
        .limit(1);
      const amounts = declaredAmounts(rows[0]?.configData);
      const amount = input.kind === 'one_time' ? amounts.once : input.billingCycle === 'yearly' ? amounts.yearly : amounts.monthly;
      return { amount, currency: (rows[0]?.configData as { currency?: string } | undefined)?.currency ?? 'EUR' };
    } catch (err) {
      this.logger.warn({ err, appId: input.appId }, 'Could not describe the item of an order; the page shows it without an amount');
      return {};
    }
  }

  private async itemName(appId: string, configType: string, key: string | null): Promise<{ displayName: Record<string, string> | null; features: Array<Record<string, string>> }> {
    if (!key) return { displayName: null, features: [] };
    const rows = await this.db
      .select({ displayName: billingConfig.displayName, configData: billingConfig.configData })
      .from(billingConfig)
      .where(and(eq(billingConfig.appId, appId), eq(billingConfig.configType, configType), eq(billingConfig.configKey, key)))
      .limit(1);
    const features = ((rows[0]?.configData as { features?: Array<Record<string, string>> } | undefined)?.features) ?? [];
    return { displayName: (rows[0]?.displayName as Record<string, string> | null) ?? { en: key }, features };
  }
}
