import { baseStyles } from '../styles';
import { t, displayName } from '../i18n';
import {
  getConfig, getTiers, getSubscription, getEntitlement, isLoading, subscribe, setSubscription,
  type SubscriptionData,
} from '../store';
import {
  cancelSubscription, revertCancelSubscription,
  pauseSubscription, resumeSubscription, fetchBillingPortalUrl,
} from '../api';
import { showErrorModal, showConfirmModal } from '../error-modal';
import { escapeHtml, sanitizeUrl } from '../util';

/**
 * THE SUBSCRIPTION ITSELF — everything a customer can do to the plan they
 * already have, as opposed to the catalogue of plans they could move to.
 *
 * `saas-account` shows a plan and offers Cancel. `saas-pricing` offers a
 * change. Between them four things had no UI anywhere in this library, even
 * though PayGate has answered for all four for as long as the widgets have
 * existed:
 *
 *   - **When the next charge lands.** `currentPeriodEnd` was rendered in
 *     exactly one place — inside the alert that appears after a cancellation.
 *     A customer who was happily paying could not find out when they next
 *     would be.
 *   - **Pause and resume.** `/subscription/pause` and `/subscription/resume`
 *     had API wrappers in `api.ts` that nothing called.
 *   - **Un-cancel.** Reachable, but only from inside `saas-account`.
 *   - **The payment method.** The provider's billing portal had no browser
 *     route at all until `POST /public/v1/:appId/billing-portal`; the only
 *     doors to it needed an API key.
 *
 * It is one element rather than four so that the states stay mutually
 * exclusive: a paused subscription must not offer Cancel beside Resume, and a
 * subscription already scheduled to end must offer Keep rather than Cancel
 * again.
 */
export class SaasSubscription extends HTMLElement {
  private shadow: ShadowRoot;
  private unsubscribe?: () => void;
  /** The one in-flight mutation, if any. Keyed so the right button spins. */
  private busy: '' | 'cancel' | 'revert' | 'pause' | 'resume' | 'portal' = '';
  private portalMessage = '';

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
   * The tier's own display name, in the reader's locale — not its key. An
   * UNLISTED tier is not in the catalogue the page loads (order S9); its name
   * comes with the customer's entitlement instead.
   */
  private tierLabel(tierKey: string): string {
    const tier = getTiers().find((c) => c.config_key === tierKey);
    const fallback = tierKey.charAt(0).toUpperCase() + tierKey.slice(1);
    if (tier) return displayName(tier.display_name, fallback);
    const info = getEntitlement()?.tierInfo;
    return info?.key === tierKey ? displayName(info.displayName, fallback) : fallback;
  }

  private render() {
    const config = getConfig();

    if (isLoading()) {
      this.shadow.innerHTML = `
        <style>${baseStyles}</style>
        <div class="section">
          <h1>${t('plan.title')}</h1>
          <p class="text-muted">${t('plan.subtitle')}</p>
        </div>
        <div class="spinner-container"><div class="spinner spinner-lg"></div></div>
      `;
      return;
    }

    const sub = getSubscription();
    const entitlement = getEntitlement();
    // What the customer HAS, from every source: a store subscription or a
    // tier bought for good is not on the subscription row's own terms.
    const tier = entitlement?.tier || sub?.tier || 'free';
    const lifetime = entitlement?.lifetime === true;
    const store = entitlement && (entitlement.source === 'apple' || entitlement.source === 'google')
      ? entitlement.sources.find((s) => s.source === entitlement.source) ?? null
      : null;
    const status = sub?.status || 'none';
    const cancelAtPeriodEnd = sub?.cancelAtPeriodEnd === true;
    const live = Boolean(sub?.providerSubscriptionId);
    const paused = status === 'paused';
    const locale = config?.locale || 'en';

    const billingCycle = sub?.billing_cycle || sub?.billingCycle || null;
    const cycleLabel = billingCycle === 'yearly' || billingCycle === 'annual'
      ? t('status.annual')
      : billingCycle === 'monthly' ? t('status.monthly') : '';

    const statusLabel = lifetime
      ? t('plan.lifetime')
      : store
        ? t('plan.managedBy', { store: store.storeName || '' })
        : paused
      ? t('status.paused')
      : cancelAtPeriodEnd
        ? t('status.cancelling')
        : status === 'active'
          ? t('status.active')
          : status === 'none' ? t('status.free') : status;

    const statusBadge = lifetime || store
      ? 'badge-active'
      : paused || cancelAtPeriodEnd || tier === 'free'
        ? 'badge-free'
        : 'badge-active';

    // The period end reads as two different facts depending on whether the
    // subscription is going to survive it, so it is labelled differently: a
    // live subscription RENEWS on that date, a cancelling one ENDS on it — and
    // the cancelling case is already stated, in full, by the alert below.
    const periodEnd = sub?.currentPeriodEnd as string | null | undefined;
    let periodEndFormatted = '';
    if (periodEnd) {
      periodEndFormatted = new Date(periodEnd).toLocaleDateString(locale, {
        year: 'numeric', month: 'long', day: 'numeric',
      });
    }
    const renewsRow = (live && !cancelAtPeriodEnd && !paused && periodEndFormatted)
      ? `<tr>
           <td style="color:var(--saas-text-muted);">${t('plan.renewsOn')}</td>
           <td style="color:var(--saas-white);" data-testid="renews-on">${escapeHtml(periodEndFormatted)}</td>
         </tr>`
      : '';

    const cycleRow = cycleLabel
      ? `<tr>
           <td style="color:var(--saas-text-muted);">${t('plan.billingCycle')}</td>
           <td style="color:var(--saas-white);" data-testid="billing-cycle">${escapeHtml(cycleLabel)}</td>
         </tr>`
      : '';

    const cancelPendingHtml = cancelAtPeriodEnd ? `
      <div class="alert" style="background:#451a03;border:1px solid #92400e;color:#fbbf24;margin-top:1rem;" data-testid="cancel-pending">
        ${t('cancel.pending')} <strong>${escapeHtml(periodEndFormatted)}</strong>.
      </div>` : '';

    const portalNote = this.portalMessage
      ? `<p class="text-sm text-muted" style="margin-top:0.75rem;" data-testid="portal-note">${escapeHtml(this.portalMessage)}</p>`
      : '';

    const spin = (key: string, label: string) =>
      this.busy === key ? '<span class="spinner spinner-sm" style="display:inline-block;vertical-align:middle;"></span>' : label;

    const buttons: string[] = [];

    // A store subscription is changed and cancelled in the store and nowhere
    // else (order S18): one button, to that store's page, and nothing of
    // Stripe's beside it.
    if (store) {
      if (store.manageUrl) {
        buttons.push(
          `<a href="${escapeHtml(sanitizeUrl(store.manageUrl, '#'))}" class="btn btn-sm btn-primary" part="button button-primary" target="_blank" rel="noopener" data-testid="manage-in-store">${escapeHtml(t('btn.manageInStore', { store: store.storeName || '' }))}</a>`,
        );
      }
    } else {
    // Change plan. An anchor rather than a button: on the stack's hosted page
    // it is a jump to the catalogue further down the same page, and in an app
    // it is that app's own pricing route.
    buttons.push(
      `<a href="${escapeHtml(sanitizeUrl(config?.changePlanUrl, '#plans'))}" class="btn btn-sm btn-primary" part="button button-primary" data-testid="change-plan">${t('btn.changePlan')}</a>`,
    );

    // The payment method. Offered whenever there is a provider customer to
    // have one — which includes a customer whose subscription has since
    // lapsed, because their card and their past invoices are still theirs.
    if (sub?.providerCustomerId) {
      buttons.push(
        `<button class="btn btn-sm btn-outline" part="button" id="portal-btn" data-testid="payment-method" ${this.busy ? 'disabled' : ''}>${spin('portal', t('btn.paymentMethod'))}</button>`,
      );
    }

    if (live && cancelAtPeriodEnd) {
      buttons.push(
        `<button class="btn btn-sm btn-primary" part="button button-primary" id="revert-btn" data-testid="revert-cancel" ${this.busy ? 'disabled' : ''}>${spin('revert', t('cancel.revert'))}</button>`,
      );
    } else if (live && paused) {
      buttons.push(
        `<button class="btn btn-sm btn-primary" part="button button-primary" id="resume-btn" data-testid="resume" ${this.busy ? 'disabled' : ''}>${spin('resume', t('btn.resume'))}</button>`,
      );
    } else if (live) {
      buttons.push(
        `<button class="btn btn-sm btn-outline" part="button" id="pause-btn" data-testid="pause" ${this.busy ? 'disabled' : ''}>${spin('pause', t('btn.pause'))}</button>`,
      );
      buttons.push(
        `<button class="btn btn-sm btn-danger" part="button" id="cancel-btn" data-testid="cancel" ${this.busy ? 'disabled' : ''}>${spin('cancel', t('btn.cancel'))}</button>`,
      );
    }
    }

    this.shadow.innerHTML = `
      <style>${baseStyles}
        .actions { margin-top: 1.25rem; display: flex; gap: 0.5rem; flex-wrap: wrap; align-items: center; }
        .plan-name { font-size: 1.6rem; font-weight: 700; color: var(--saas-white); }
      </style>
      <div class="section">
        <h1>${t('plan.title')}</h1>
        <p class="text-muted">${t('plan.subtitle')}</p>
      </div>

      <div class="card section" part="card">
        <div class="plan-name" data-testid="current-tier" data-tier="${escapeHtml(tier)}">
          ${escapeHtml(this.tierLabel(tier))}
          <span class="badge ${statusBadge}" data-testid="plan-status">${escapeHtml(statusLabel)}</span>
        </div>
        ${lifetime ? `<p class="text-muted" style="margin-top:0.75rem;" data-testid="lifetime-note">${escapeHtml(t('pricing.lifetimeNote'))}</p>` : `<table style="margin-top:0.75rem;">
          ${store ? '' : cycleRow}
          ${store ? '' : renewsRow}
        </table>`}
        ${cancelPendingHtml}
        <div class="actions">${buttons.join('')}</div>
        ${portalNote}
      </div>
    `;

    this.shadow.getElementById('cancel-btn')?.addEventListener('click', () => this.handleCancel());
    this.shadow.getElementById('revert-btn')?.addEventListener('click', () => this.run('revert', () => revertCancelSubscription(this.appId())));
    this.shadow.getElementById('pause-btn')?.addEventListener('click', () => this.handlePause());
    this.shadow.getElementById('resume-btn')?.addEventListener('click', () => this.run('resume', () => resumeSubscription(this.appId())));
    this.shadow.getElementById('portal-btn')?.addEventListener('click', () => this.handlePortal());
  }

  private appId(): string {
    return getConfig()?.appId ?? '';
  }

  /**
   * Run one subscription mutation and adopt whatever came back.
   *
   * The response body IS the new subscription record, so the store is updated
   * from the server's answer rather than from an optimistic guess about what
   * the operation did — a pause that the provider refused must not leave the
   * page claiming the subscription is paused.
   */
  private async run(
    key: 'cancel' | 'revert' | 'pause' | 'resume',
    call: () => Promise<{ data: unknown }>,
  ): Promise<void> {
    if (this.busy) return;
    this.busy = key;
    this.portalMessage = '';
    this.render();

    try {
      const res = await call();
      const data = res.data as SubscriptionData;
      setSubscription(data);
      document.dispatchEvent(new CustomEvent('saas-subscription-changed', {
        detail: { tier: data?.tier, status: data?.status },
      }));
    } catch (err) {
      console.error(`[SaasStack] Subscription ${key} error:`, err);
      showErrorModal();
    } finally {
      this.busy = '';
      this.render();
    }
  }

  private async handleCancel(): Promise<void> {
    try {
      await showConfirmModal({
        title: t('confirm.cancelTitle'),
        message: t('confirm.cancelMessage'),
        confirmLabel: t('confirm.yes'),
        cancelLabel: t('confirm.no'),
        danger: true,
      });
    } catch {
      return; // dismissed
    }
    await this.run('cancel', () => cancelSubscription(this.appId()));
  }

  private async handlePause(): Promise<void> {
    try {
      await showConfirmModal({
        title: t('confirm.pauseTitle'),
        message: t('confirm.pauseMessage'),
        confirmLabel: t('confirm.yes'),
        cancelLabel: t('confirm.no'),
      });
    } catch {
      return; // dismissed
    }
    await this.run('pause', () => pauseSubscription(this.appId()));
  }

  /**
   * Hand the customer over to the provider's own billing portal.
   *
   * `portal_url: null` is a 200 and means "not a customer yet" — a state to
   * say out loud, not an error modal. Anything else is a real failure.
   */
  private async handlePortal(): Promise<void> {
    if (this.busy) return;
    this.busy = 'portal';
    this.portalMessage = '';
    this.render();

    try {
      const res = await fetchBillingPortalUrl(this.appId());
      const url = res.data?.portal_url;
      if (url) {
        window.location.href = url;
        return; // leaving the page; do not clear the spinner behind us
      }
      this.portalMessage = t('plan.noPaymentMethod');
    } catch (err) {
      console.error('[SaasStack] Billing portal error:', err);
      showErrorModal();
    } finally {
      this.busy = '';
      this.render();
    }
  }
}
