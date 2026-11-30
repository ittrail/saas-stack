import { baseStyles } from '../styles';
import { t, displayName } from '../i18n';
import {
  getConfig, getTiers, getSubscription, getEntitlement, getStoreSource, getLifetimeSource, isLoading, subscribe,
  type BillingConfigItem,
} from '../store';
import { checkout, changeSubscription, buyOnce, orderOnce } from '../checkout-api';
import { orderStepUrl, goToOrderStep } from '../order-step';
import {
  catalogueCards, priceText, priceHtml, featuresHtml, cycleRowHtml, cardTitle, defaultCycle, savingPercent,
  type CatalogueCard, type Cycle,
} from '../pricing-variants';
import { escapeHtml } from '../util';

/** What every card of one render needs to know about the customer. */
interface CustomerView {
  currentIdx: number;
  currentTier: string;
  currentCycle: Cycle;
  hasProviderSub: boolean;
}

export class SaasPricing extends HTMLElement {
  private shadow: ShadowRoot;
  private unsubscribe?: () => void;
  /**
   * The cycle each switchable card shows, by tier key, once the customer has
   * flipped its switch (or a deep link set it). There is no global toggle any
   * more: a tier sold both ways has its own switch, and the others have
   * nothing to switch.
   */
  private cycles = new Map<string, Cycle>();
  /** Where the focus goes back after a re-render, so a keyboard user's switch keeps it. */
  private focusAfterRender = '';
  /** The position of a tier bought for good in the sorted catalogue, or -1. */
  private lifetimeIdx = -1;
  /** The store a live store subscription runs through, or ''. */
  private storeName = '';
  /** The deep-linked change has been confirmed, dismissed, or never applied. */
  private preselectDone = false;
  private preselectInit = false;

  constructor() {
    super();
    this.shadow = this.attachShadow({ mode: 'open' });
  }

  connectedCallback() {
    this.render();
    this.unsubscribe = subscribe(() => this.render());
  }

  disconnectedCallback() {
    this.unsubscribe?.();
  }

  /**
   * The catalogue in the order the APP declared it.
   *
   * This used to be a hardcoded `['free','basic','pro','enterprise']` with
   * everything else sorted to 999 — so an app whose plans are `drop`, `pro`
   * and `studio` had two of the three land in the same "unknown" bucket and
   * come out in whatever order Postgres returned the rows in. Convergence now
   * stamps `config_data.sortOrder` with the tier's index in the app's declared
   * list, which is the only place the intended order was ever expressed.
   *
   * A row written before that existed has no `sortOrder`; those keep their
   * arrival order, after everything that has one, rather than being reshuffled
   * against a list of names this library made up.
   */
  private sortTiers(tiers: BillingConfigItem[]): BillingConfigItem[] {
    return tiers
      .map((tier, index) => {
        const declared = (tier.config_data as Record<string, unknown> | null)?.sortOrder;
        return {
          tier,
          index,
          order: typeof declared === 'number' ? declared : Number.POSITIVE_INFINITY,
        };
      })
      .sort((a, b) => (a.order - b.order) || (a.index - b.index))
      .map((entry) => entry.tier);
  }

  private render() {
    if (isLoading()) {
      this.shadow.innerHTML = `
        <style>${baseStyles}</style>
        <div class="section text-center">
          <h1>${t('pricing.title')}</h1>
          <p class="text-muted">${t('pricing.subtitle')}</p>
        </div>
        <div class="spinner-container"><div class="spinner spinner-lg"></div></div>
      `;
      return;
    }

    // An unlisted tier is not on the public price list (order S9). PayGate
    // already leaves it out of the billing config; this keeps it out even if
    // a stack ever sends one.
    const tiers = getTiers().filter((tier) => (tier.config_data as Record<string, unknown> | null)?.listed !== false);
    const sub = getSubscription();
    const entitlement = getEntitlement();
    const currentTier = entitlement?.tier || sub?.tier || 'free';
    // Order S18: a store subscription is changed in the store; the catalogue
    // offers nothing that would start a second subscription through Stripe.
    const store = getStoreSource();
    // Order S10: a tier bought for good — nothing at or below it is for sale.
    const lifetime = getLifetimeSource();
    // The cycle the customer is billed on today, and whether there is a live
    // provider subscription to change. A card for the CURRENT tier used to
    // show "Current Plan" whatever the toggle said, so a monthly customer had
    // no way to move to annual billing from the page at all.
    const rawCycle = String(sub?.billing_cycle || sub?.billingCycle || 'monthly');
    const currentCycle: Cycle = rawCycle === 'yearly' || rawCycle === 'annual' ? 'annual' : 'monthly';
    const hasProviderSub = Boolean(sub?.providerSubscriptionId);

    const sortedTiers = this.sortTiers(tiers);

    const currentIdx = sortedTiers.findIndex(t => t.config_key === currentTier);
    this.lifetimeIdx = lifetime ? sortedTiers.findIndex((t) => t.config_key === lifetime.tier) : -1;
    this.storeName = store?.storeName ?? '';

    // A change the page was deep-linked to (`?tier=&cycle=`): that tier's card
    // is set to its cycle once, and a banner asks for the confirmation.
    const preselect = this.pendingPreselect(sortedTiers, currentTier, currentCycle);
    if (preselect && !this.preselectInit) {
      this.preselectInit = true;
      this.cycles.set(preselect.tier.config_key, preselect.cycle);
    }
    const preselectHtml = preselect ? `
      <div class="alert alert-info preselect" data-testid="preselect">
        <span>${escapeHtml(t('preselect.title', {
          plan: displayName(preselect.tier.display_name, preselect.tier.config_key),
          cycle: t(preselect.cycle === 'annual' ? 'status.annual' : 'status.monthly'),
        }))}</span>
        <span class="preselect-actions">
          <button type="button" class="btn btn-sm btn-primary" part="button button-primary" id="preselect-confirm" data-testid="preselect-confirm">${t('preselect.confirm')}</button>
          <button type="button" class="btn btn-sm btn-outline" part="button" id="preselect-dismiss" data-testid="preselect-dismiss">${t('preselect.dismiss')}</button>
        </span>
      </div>` : '';

    const view: CustomerView = { currentIdx, currentTier, currentCycle, hasProviderSub };
    const cards = catalogueCards(sortedTiers);
    // A saving takes a line under its switch; the other cards then keep that
    // line free, so their prices do not sit higher than the one with a saving.
    const withSaving = cards.some((c) => c.kind === 'subscription' && savingPercent(c.prices.monthly, c.prices.annual) > 0);

    this.shadow.innerHTML = `
      <style>${baseStyles}</style>
      <div class="section text-center">
        <h1>${t('pricing.title')}</h1>
        <p class="text-muted">${t('pricing.subtitle')}</p>
      </div>
      ${preselectHtml}
      ${store ? `<div class="alert alert-info" data-testid="store-note">${escapeHtml(t('pricing.storeNote', { store: store.storeName || '' }))}</div>` : ''}

      <div class="pricing-grid section${withSaving ? ' with-saving' : ''}">
        ${cards.map((card) => this.renderCard(card, view)).join('')}
      </div>

      <div class="alert alert-info">
        ${t('info.howItWorks')}
      </div>
    `;

    // A card's own switch: only that card changes.
    this.shadow.querySelectorAll<HTMLElement>('[data-set-cycle]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tierKey = btn.dataset.tier!;
        const cycle: Cycle = btn.dataset.setCycle === 'annual' ? 'annual' : 'monthly';
        this.cycles.set(tierKey, cycle);
        this.focusAfterRender = `[data-set-cycle="${cycle}"][data-tier="${cssEscape(tierKey)}"]`;
        // A full render, not just the price: the current tier's card offers a
        // change of billing cycle only when it shows the cycle the customer is
        // NOT on.
        this.render();
      });
    });

    // Every buy or change button names its tier and its cycle.
    this.shadow.querySelectorAll<HTMLElement>('.subscribe-link').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.purchase(btn.dataset.tier!, btn.dataset.cycle === 'annual' ? 'annual' : 'monthly');
      });
    });
    this.shadow.querySelectorAll<HTMLElement>('.buy-once').forEach((btn) => {
      btn.addEventListener('click', () => this.purchaseOnce(btn.dataset.tier!));
    });

    if (preselect) {
      this.shadow.getElementById('preselect-confirm')?.addEventListener('click', () => {
        this.preselectDone = true;
        this.purchase(preselect.tier.config_key, preselect.cycle);
        this.render();
      });
      this.shadow.getElementById('preselect-dismiss')?.addEventListener('click', () => {
        this.preselectDone = true;
        this.render();
      });
    }

    if (this.focusAfterRender) {
      (this.shadow.querySelector(this.focusAfterRender) as HTMLElement | null)?.focus();
      this.focusAfterRender = '';
    }
  }

  /**
   * The deep-linked change, when there still is one to offer: the tier is on
   * the list, it is not exactly what the customer already has, and it has not
   * been confirmed or dismissed. A tier sold only by the year is offered
   * yearly whatever the link said.
   */
  private pendingPreselect(
    tiers: BillingConfigItem[],
    currentTier: string,
    currentCycle: Cycle,
  ): { tier: BillingConfigItem; cycle: Cycle } | null {
    if (this.preselectDone) return null;
    const wanted = getConfig()?.preselect;
    if (!wanted?.tier) return null;
    const tier = tiers.find((c) => c.config_key === wanted.tier);
    if (!tier) return null;
    const data = (tier.config_data || {}) as Record<string, unknown>;
    if (!data.monthlyPrice && !data.annualPrice) return null;
    let cycle: Cycle = wanted.cycle === 'yearly' || wanted.cycle === 'annual' ? 'annual' : 'monthly';
    if (!data.monthlyPrice) cycle = 'annual';
    if (!data.annualPrice) cycle = 'monthly';
    if (tier.config_key === currentTier && cycle === currentCycle) return null;
    return { tier, cycle };
  }

  /** The cycle a subscription card shows: the customer's pick, else the cycle they are on, else its first. */
  private shownCycle(card: CatalogueCard, isCurrentTier: boolean, currentCycle: Cycle): Cycle {
    const picked = this.cycles.get(card.tier.config_key);
    if (picked && card.cycles.includes(picked)) return picked;
    if (isCurrentTier && card.cycles.includes(currentCycle)) return currentCycle;
    return defaultCycle(card);
  }

  private renderCard(card: CatalogueCard, view: CustomerView): string {
    const { tier, tierIdx: idx, kind, prices } = card;
    const { currentIdx, currentTier, currentCycle, hasProviderSub } = view;
    const key = escapeHtml(tier.config_key);
    const configData = (tier.config_data || {}) as Record<string, unknown>;
    const locale = getConfig()?.locale || 'en';
    const name = displayName(tier.display_name, tier.config_key);

    const isCurrentTier = currentTier === tier.config_key;
    const isUpgrade = currentIdx >= 0 && idx > currentIdx;
    const isDowngrade = currentIdx >= 0 && idx < currentIdx;
    const onceOnly = Boolean(prices.once) && !prices.monthly && !prices.annual;
    const coveredByLifetime = this.lifetimeIdx >= 0 && idx <= this.lifetimeIdx;
    const lifetimeHere = idx === this.lifetimeIdx;

    // Which of the current tier's cards is THE current one: the one-time card
    // when the tier was bought for good (or is only sold once), its
    // subscription or free card otherwise.
    const currentCardIsOnce = onceOnly || (lifetimeHere && Boolean(prices.once));
    const isCurrent = isCurrentTier && ((kind === 'once') === currentCardIsOnce);
    // Declared by the app, not guessed from the key. Matching the literal
    // 'pro' gave a catalogue without one no featured plan at all, and gave one
    // that happened to contain a 'pro' a featured plan it never asked for.
    // A tier's emphasis goes on its first card, not on its one-time twin.
    const isFeatured = configData.featured === true && (kind !== 'once' || onceOnly);

    const shown = kind === 'subscription' ? this.shownCycle(card, isCurrentTier, currentCycle) : 'monthly';

    const button = (classes: string, label: string, attrs: string) => {
      const primary = classes.includes('btn-primary');
      return `<button type="button" class="btn btn-block ${classes}" part="button${primary ? ' button-primary' : ''}" data-tier="${key}" ${attrs}>${label}</button>`;
    };
    const plate = (label: string, extra = '') =>
      `<span class="btn btn-outline btn-block btn-static${extra}" part="button">${label}</span>`;
    const lifetimeBadge = `<span class="btn btn-outline btn-block btn-static btn-lifetime" part="button" data-testid="lifetime-badge">${t('plan.lifetime')}</span>`;

    let action: string;
    if (coveredByLifetime) {
      // Bought for good: nothing at or below it is for sale, and the badge
      // sits on the card that was bought — the one-time card where there is one.
      action = lifetimeHere && ((kind === 'once') === Boolean(prices.once)) ? lifetimeBadge : '';
    } else if (kind === 'once') {
      // Buying once is offered beside a store subscription too (order S23):
      // it ends nothing in the store, and the page says so before confirming.
      action = button('btn-primary buy-once', t('btn.buyNow'), 'data-testid="buy-once" data-cycle="once"');
    } else if (this.storeName) {
      // Managed through a store: no SUBSCRIPTION starts here.
      action = isCurrent ? plate(t('btn.currentPlan')) : '';
    } else if (kind === 'free') {
      // A tier with no price at all is free: nothing to check out.
      action = plate(isCurrent ? t('btn.currentPlan') : t('pricing.free'));
    } else if (isCurrent) {
      // The same plan on the other billing cycle is a change of the existing
      // subscription, never a second checkout. Shown when the card's switch is
      // on the cycle the customer is NOT on.
      action = hasProviderSub && card.cycles.length > 1 && shown !== currentCycle
        ? button('btn-primary subscribe-link', t(shown === 'annual' ? 'btn.switchAnnual' : 'btn.switchMonthly'), `data-cycle="${shown}" data-cycle-switch="${shown}"`)
        : plate(t('btn.currentPlan'));
    } else if (isDowngrade) {
      action = button('btn-warning subscribe-link', t('btn.downgrade'), `data-cycle="${shown}"`);
    } else {
      action = button('btn-primary subscribe-link', isUpgrade ? t('btn.upgrade') : t('btn.subscribe'), `data-cycle="${shown}"`);
    }

    const classes = ['pricing-card', isCurrent ? 'current' : (isFeatured ? 'featured' : ''), kind === 'once' ? 'once' : '']
      .filter(Boolean).join(' ');
    const parts = ['card', isCurrent ? 'card-current' : '', isFeatured ? 'card-featured' : '', kind === 'once' ? 'card-once' : '']
      .filter(Boolean).join(' ');

    return `
      <div class="${classes}" part="${parts}" data-kind="${kind}" data-card="${key}">
        <h3 part="tier-name">${escapeHtml(cardTitle(card, name))}${isCurrent ? ` <span class="badge badge-active">${t('pricing.current')}</span>` : ''}</h3>
        ${cycleRowHtml(card, shown)}
        ${priceHtml(priceText(card, shown, locale), kind === 'subscription' ? shown : kind)}
        ${featuresHtml(tier, locale)}
        <div class="card-actions">${action}</div>
      </div>
    `;
  }

  /**
   * A subscription bought or changed: through the stack's order step when it
   * has one, so a change gets the order page, the consent and the mail a
   * first purchase gets; directly, as before, on a stack without one.
   */
  private purchase(tierKey: string, cycle: Cycle) {
    const url = orderStepUrl(tierKey, cycle === 'annual' ? 'yearly' : 'monthly');
    if (url) {
      goToOrderStep(url);
      return;
    }
    this.handleCheckout(tierKey, cycle);
  }

  private purchaseOnce(tierKey: string) {
    const url = orderStepUrl(tierKey, 'once');
    if (url) {
      void orderOnce(url);
      return;
    }
    void buyOnce(tierKey);
  }

  /**
   * One button, two entirely different operations (a stack WITHOUT an order
   * step).
   *
   * A customer who already has a subscription at the provider must have that
   * subscription CHANGED. Sending them through checkout instead starts a
   * second subscription beside the first, from a second provider customer
   * carrying the same email, and both bill forever — the stack keeps no
   * record that the first one exists.
   *
   * A fresh checkout is right in exactly one case: there is nothing at the
   * provider to change yet. That is a first purchase, and it is unchanged.
   */
  private handleCheckout(tierKey: string, cycle: Cycle) {
    const sub = getSubscription();
    if (sub?.providerSubscriptionId) {
      changeSubscription(tierKey, cycle);
      return;
    }
    checkout(tierKey, cycle);
  }
}

/** `CSS.escape` where the browser has it; tier keys are plain words anyway. */
function cssEscape(value: string): string {
  return typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(value) : value.replace(/["\\]/g, '\\$&');
}
