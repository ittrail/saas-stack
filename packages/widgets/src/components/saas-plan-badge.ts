import { baseStyles } from '../styles';
import { t } from '../i18n';
import { getSubscription, isLoading, subscribe } from '../store';
import { escapeHtml } from '../util';

export class SaasPlanBadge extends HTMLElement {
  private shadow: ShadowRoot;
  private unsubscribe?: () => void;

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

  private render() {
    const hostStyles = `
        :host { display: inline-block; }
        .plan-badge { font-size: 2rem; font-weight: 700; color: var(--saas-white); }
    `;

    if (isLoading()) {
      this.shadow.innerHTML = `
        <style>${baseStyles}${hostStyles}</style>
        <div class="spinner-inline"><div class="spinner spinner-sm"></div></div>
      `;
      return;
    }

    const sub = getSubscription();
    const tier = sub?.tier || 'free';
    const tierName = tier.charAt(0).toUpperCase() + tier.slice(1);
    const status = sub?.status || 'none';
    const billingCycle = sub?.billing_cycle || sub?.billingCycle || null;
    const cancelAtPeriodEnd = sub?.cancelAtPeriodEnd === true;
    const tierBadge = cancelAtPeriodEnd ? 'badge-free' : (tier === 'free' ? 'badge-free' : 'badge-active');
    const statusLabel = cancelAtPeriodEnd
      ? t('status.cancelling')
      : (status === 'active' ? t('status.active') : (status === 'none' ? t('status.free') : status));
    const cycleBadge = billingCycle === 'yearly' || billingCycle === 'annual'
      ? `<span class="badge badge-annual">${t('status.annual')}</span>` : '';

    this.shadow.innerHTML = `
      <style>${baseStyles}${hostStyles}</style>
      <div class="plan-badge">${escapeHtml(tierName)} <span class="badge ${tierBadge}">${escapeHtml(statusLabel)}</span>${cycleBadge}</div>
    `;
  }
}
