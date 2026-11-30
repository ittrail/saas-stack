import { baseStyles } from '../styles';
import { t, displayName } from '../i18n';
import { getConfig, getTiers, getSubscription, subscribe } from '../store';
import {
  catalogueCards, priceText, priceHtml, featuresHtml, cycleRowHtml, cardTitle, defaultCycle,
  type Cycle,
} from '../pricing-variants';
import { escapeHtml } from '../util';

/**
 * One tier's card, for a page that lays out its own catalogue:
 * `<saas-pricing-card tier="alles" billing-cycle="annual">`, or
 * `variant="once"` for the tier's one-time card.
 *
 * The same variants and the same `part` names as `<saas-pricing>`. It used to
 * read "Free" for a tier sold only by the year (no monthly price), and put a
 * per-month figure with no unit in the headline of the yearly view.
 */
export class SaasPricingCard extends HTMLElement {
  private shadow: ShadowRoot;
  private unsubscribe?: () => void;

  constructor() {
    super();
    this.shadow = this.attachShadow({ mode: 'open' });
  }

  static get observedAttributes() {
    return ['tier', 'featured', 'billing-cycle', 'variant'];
  }

  connectedCallback() {
    this.render();
    this.unsubscribe = subscribe(() => this.render());
  }

  disconnectedCallback() {
    this.unsubscribe?.();
  }

  attributeChangedCallback() {
    if (this.isConnected) this.render();
  }

  private render() {
    const tierKey = this.getAttribute('tier');
    if (!tierKey) { this.shadow.innerHTML = ''; return; }

    const tier = getTiers().find(t => t.config_key === tierKey);
    if (!tier) { this.shadow.innerHTML = ''; return; }

    const wantOnce = this.getAttribute('variant') === 'once';
    const cards = catalogueCards([tier]);
    const card = cards.find((c) => (c.kind === 'once') === wantOnce) ?? cards[0];
    if (!card) { this.shadow.innerHTML = ''; return; }

    const sub = getSubscription();
    const isCurrent = sub?.tier === tierKey && card.kind !== 'once';
    // `featured` on the element still wins — a page may want to emphasise a
    // different plan than the catalogue does — but the fallback is the app's
    // own declaration rather than the literal key 'pro'.
    const isFeatured = this.hasAttribute('featured') || (tier.config_data ?? {}).featured === true;

    const asked: Cycle = this.getAttribute('billing-cycle') === 'annual' || this.getAttribute('billing-cycle') === 'yearly'
      ? 'annual' : 'monthly';
    const shown: Cycle = card.cycles.includes(asked) ? asked : defaultCycle(card);

    const locale = getConfig()?.locale || 'en';
    const name = displayName(tier.display_name, tierKey);

    const classes = ['pricing-card', isCurrent ? 'current' : (isFeatured ? 'featured' : ''), card.kind === 'once' ? 'once' : '']
      .filter(Boolean).join(' ');
    const parts = ['card', isCurrent ? 'card-current' : '', isFeatured ? 'card-featured' : '', card.kind === 'once' ? 'card-once' : '']
      .filter(Boolean).join(' ');

    this.shadow.innerHTML = `
      <style>${baseStyles}</style>
      <div class="${classes}" part="${parts}" data-kind="${card.kind}">
        <h3 part="tier-name">${escapeHtml(cardTitle(card, name))}${isCurrent ? ` <span class="badge badge-active">${t('pricing.current')}</span>` : ''}</h3>
        ${cycleRowHtml(card, shown, false)}
        ${priceHtml(priceText(card, shown, locale), card.kind === 'subscription' ? shown : card.kind)}
        ${featuresHtml(tier, locale)}
      </div>
    `;
  }
}
