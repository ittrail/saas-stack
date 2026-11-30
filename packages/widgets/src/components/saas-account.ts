import { baseStyles } from '../styles';
import { t } from '../i18n';
import { getConfig, getSubscription, getCredits, isLoading, subscribe, setSubscription } from '../store';
import { cancelSubscription, revertCancelSubscription, updateProfile, fetchProfile } from '../api';
import { showErrorModal, showConfirmModal } from '../error-modal';
import { parseJwt, escapeHtml, sanitizeUrl } from '../util';

export class SaasAccount extends HTMLElement {
  private shadow: ShadowRoot;
  private unsubscribe?: () => void;
  private editing = false;
  private saving = false;
  private savedMessage = false;
  private profileOverride: Record<string, unknown> | null = null;

  constructor() {
    super();
    this.shadow = this.attachShadow({ mode: 'open' });
  }

  connectedCallback() {
    this.render();
    this.unsubscribe = subscribe(() => {
      if (!this.editing && !this.saving) this.render();
    });
    this.loadProfile();
  }

  private async loadProfile() {
    const config = getConfig();
    if (!config?.authGatewayUrl) return;
    try {
      const res = await fetchProfile();
      const p = res.data as Record<string, unknown>;
      this.profileOverride = {
        email: p.email,
        given_name: p.firstName,
        family_name: p.lastName,
        name: [p.firstName, p.lastName].filter(Boolean).join(' ') || undefined,
        email_verified: p.emailVerified,
        sub: p.userId,
      };
      this.render();
    } catch {
      // Fallback to JWT data
    }
  }

  disconnectedCallback() {
    this.unsubscribe?.();
  }

  private render() {
    if (isLoading()) {
      this.shadow.innerHTML = `
        <style>${baseStyles}</style>
        <div class="section">
          <h1>${t('account.title')}</h1>
          <p class="text-muted">${t('account.subtitle')}</p>
        </div>
        <div class="spinner-container"><div class="spinner spinner-lg"></div></div>
      `;
      return;
    }

    const config = getConfig();
    const sub = getSubscription();
    const credits = getCredits();

    // Decode user info from JWT, override with API data if available
    let user: Record<string, unknown> = {};
    if (config?.userToken) {
      user = parseJwt(config.userToken) || {};
    }
    if (this.profileOverride) {
      user = { ...user, ...this.profileOverride };
    }

    const tier = sub?.tier || 'free';
    const tierName = tier.charAt(0).toUpperCase() + tier.slice(1);
    const status = sub?.status || 'none';
    const billingCycle = sub?.billing_cycle || sub?.billingCycle || null;
    const statusLabel = status === 'active' ? t('status.active') : (status === 'none' ? t('status.free') : status);
    const cycleLabel = billingCycle === 'yearly' || billingCycle === 'annual'
      ? ` (${t('status.annual')})`
      : billingCycle === 'monthly' ? ` (${t('status.monthly')})` : '';

    const creditTypes = credits?.creditTypes || [];
    const creditRows = creditTypes.map(ct =>
      `<tr><td style="color:var(--saas-text-muted);">${escapeHtml(ct.creditTypeId)}</td><td style="color:var(--saas-white);font-weight:600;">${(ct.totalBalance || 0).toLocaleString()}</td></tr>`
    ).join('');

    const cancelAtPeriodEnd = sub?.cancelAtPeriodEnd === true;
    const periodEnd = sub?.currentPeriodEnd as string | null | undefined;
    const showCancel = status === 'active' && tier !== 'free' && !cancelAtPeriodEnd;
    const showRevert = status === 'active' && cancelAtPeriodEnd;

    // The period end, formatted in the reader's OWN locale.
    //
    // This used to be `locale === 'de' ? 'de-DE' : 'en-US'` — twenty of the
    // twenty-two languages this library ships got an American date. The BCP-47
    // tags in the locale table are exactly what `toLocaleDateString` takes, so
    // there is nothing to map.
    const locale = config?.locale || 'en';
    let periodEndFormatted = '';
    if (periodEnd) {
      periodEndFormatted = new Date(periodEnd).toLocaleDateString(locale, {
        year: 'numeric', month: 'long', day: 'numeric',
      });
    }

    // WHEN THE NEXT CHARGE LANDS.
    //
    // `currentPeriodEnd` has always come back from the subscription endpoint
    // and was rendered in exactly one place: inside the alert that appears
    // AFTER someone cancels. So the one date a paying customer wants — when
    // am I next billed — was visible only once they had decided to stop
    // paying. It belongs on the plan itself.
    const renewsHtml = (!cancelAtPeriodEnd && periodEndFormatted && sub?.providerSubscriptionId)
      ? `<tr><td style="color:var(--saas-text-muted);">${t('plan.renewsOn')}</td><td style="color:var(--saas-white);">${escapeHtml(periodEndFormatted)}</td></tr>`
      : '';

    const cancelPendingHtml = showRevert ? `
      <div class="alert" style="background:#451a03;border:1px solid #92400e;color:#fbbf24;margin-top:1rem;">
        ${t('cancel.pending')} <strong>${periodEndFormatted}</strong>.
        <button class="btn btn-sm btn-primary" part="button button-primary" id="revert-btn" style="margin-left:0.75rem;">${t('cancel.revert')}</button>
      </div>
    ` : '';

    const canEdit = !!config?.authGatewayUrl;
    const email = (user.email as string) || '';
    const firstName = (user.given_name as string) || '';
    const lastName = (user.family_name as string) || '';
    const displayName = (user.name as string) || (user.preferred_username as string) || '\u2014';

    // Where "Change plan" goes. Hardcoding `/pricing` assumed the embedder
    // was an app that had put its plans there; the stack's own hosted plan
    // page is not at that path on any host, and neither is every app's.
    // Sanitised because it is a config value being written into an href.
    const changePlanUrl = sanitizeUrl(config?.changePlanUrl, '/pricing');

    const savedHtml = this.savedMessage ? `<span style="color:#4ade80;font-size:0.85rem;margin-left:0.75rem;">${t('account.saved')}</span>` : '';

    let profileHtml: string;
    if (this.editing) {
      profileHtml = `
        <div class="card section" part="card">
          <div style="display:flex;align-items:center;justify-content:space-between;">
            <h2>${t('account.profile')}</h2>
          </div>
          <div style="display:flex;flex-direction:column;gap:0.75rem;margin-top:0.5rem;">
            <div>
              <label style="display:block;font-size:0.8rem;color:var(--saas-text-muted);margin-bottom:0.25rem;">${t('account.email')}</label>
              <input type="email" id="edit-email" value="${this.escapeAttr(email)}" style="width:100%;padding:0.5rem 0.75rem;background:var(--saas-card-bg);border:1px solid var(--saas-border);border-radius:6px;color:var(--saas-white);font-size:0.9rem;font-family:inherit;" />
            </div>
            <div style="display:flex;gap:0.75rem;">
              <div style="flex:1;">
                <label style="display:block;font-size:0.8rem;color:var(--saas-text-muted);margin-bottom:0.25rem;">${t('account.firstName')}</label>
                <input type="text" id="edit-firstName" value="${this.escapeAttr(firstName)}" style="width:100%;padding:0.5rem 0.75rem;background:var(--saas-card-bg);border:1px solid var(--saas-border);border-radius:6px;color:var(--saas-white);font-size:0.9rem;font-family:inherit;" />
              </div>
              <div style="flex:1;">
                <label style="display:block;font-size:0.8rem;color:var(--saas-text-muted);margin-bottom:0.25rem;">${t('account.lastName')}</label>
                <input type="text" id="edit-lastName" value="${this.escapeAttr(lastName)}" style="width:100%;padding:0.5rem 0.75rem;background:var(--saas-card-bg);border:1px solid var(--saas-border);border-radius:6px;color:var(--saas-white);font-size:0.9rem;font-family:inherit;" />
              </div>
            </div>
          </div>
          <div style="margin-top:1rem;display:flex;gap:0.5rem;">
            <button class="btn btn-sm btn-primary" part="button button-primary" id="save-profile-btn" ${this.saving ? 'disabled' : ''}>${this.saving ? t('account.saving') : t('account.save')}</button>
            <button class="btn btn-sm btn-outline" part="button" id="cancel-edit-btn" ${this.saving ? 'disabled' : ''}>${t('account.cancel')}</button>
          </div>
        </div>`;
    } else {
      profileHtml = `
        <div class="card section" part="card">
          <div style="display:flex;align-items:center;justify-content:space-between;">
            <h2>${t('account.profile')}${savedHtml}</h2>
            ${canEdit ? `<button class="btn btn-sm btn-outline" part="button" id="edit-profile-btn">${t('account.edit')}</button>` : ''}
          </div>
          <table>
            <tr><td style="width:150px;color:var(--saas-text-muted);">${t('account.email')}</td><td style="color:var(--saas-white);">${escapeHtml(email) || '\u2014'}</td></tr>
            <tr><td style="color:var(--saas-text-muted);">${t('account.name')}</td><td style="color:var(--saas-white);">${escapeHtml(displayName)}</td></tr>
            <tr><td style="color:var(--saas-text-muted);">${t('account.userId')}</td><td><code style="font-size:0.8rem;color:var(--saas-text-muted);">${escapeHtml((user.sub as string) || '\u2014')}</code></td></tr>
            <tr><td style="color:var(--saas-text-muted);">${t('account.emailVerified')}</td><td style="color:var(--saas-white);">${user.email_verified ? t('account.yes') : t('account.no')}</td></tr>
          </table>
        </div>`;
    }

    this.shadow.innerHTML = `
      <style>${baseStyles}</style>
      <div class="section">
        <h1>${t('account.title')}</h1>
        <p class="text-muted">${t('account.subtitle')}</p>
      </div>

      ${profileHtml}

      <div class="card section" part="card">
        <h2>${t('account.subscription')}</h2>
        <table>
          <tr><td style="width:150px;color:var(--saas-text-muted);">${t('account.plan')}</td><td style="color:var(--saas-white);">${escapeHtml(tierName)}${cycleLabel} <span class="badge ${cancelAtPeriodEnd ? 'badge-free' : 'badge-active'}">${cancelAtPeriodEnd ? t('status.cancelling') : escapeHtml(statusLabel)}</span></td></tr>
          ${renewsHtml}
          ${creditRows}
        </table>
        ${cancelPendingHtml}
        <div style="margin-top:1rem;">
          <a href="${escapeHtml(changePlanUrl)}" class="btn btn-sm btn-outline" part="button">${t('btn.changePlan')}</a>
          ${showCancel ? `<button class="btn btn-sm btn-danger" part="button" id="cancel-btn" style="margin-left:0.5rem;">${t('btn.cancel')}</button>` : ''}
        </div>
      </div>
    `;

    // Wire up event listeners
    this.shadow.getElementById('edit-profile-btn')?.addEventListener('click', () => {
      this.editing = true;
      this.savedMessage = false;
      this.render();
    });

    this.shadow.getElementById('cancel-edit-btn')?.addEventListener('click', () => {
      this.editing = false;
      this.render();
    });

    this.shadow.getElementById('save-profile-btn')?.addEventListener('click', () => this.handleSaveProfile());

    this.shadow.getElementById('cancel-btn')?.addEventListener('click', () => this.handleCancel());
    this.shadow.getElementById('revert-btn')?.addEventListener('click', () => this.handleRevert());
  }

  private escapeAttr(s: string): string {
    return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  private async handleSaveProfile() {
    if (this.saving) return;

    // Read input values BEFORE re-rendering (render rebuilds DOM with original values)
    const emailInput = this.shadow.getElementById('edit-email') as HTMLInputElement | null;
    const firstNameInput = this.shadow.getElementById('edit-firstName') as HTMLInputElement | null;
    const lastNameInput = this.shadow.getElementById('edit-lastName') as HTMLInputElement | null;

    const data: { email?: string; firstName?: string; lastName?: string } = {};
    if (emailInput) data.email = emailInput.value.trim();
    if (firstNameInput) data.firstName = firstNameInput.value.trim();
    if (lastNameInput) data.lastName = lastNameInput.value.trim();

    this.saving = true;
    this.render();

    try {
      const res = await updateProfile(data);
      const updated = res.data as Record<string, unknown>;
      this.profileOverride = {
        email: updated.email,
        given_name: updated.firstName,
        family_name: updated.lastName,
        name: [updated.firstName, updated.lastName].filter(Boolean).join(' ') || undefined,
        email_verified: updated.emailVerified,
        // Kept, or the "User ID" row reads "—" until the next reload.
        sub: updated.userId ?? this.profileOverride?.sub,
      };
      this.editing = false;
      this.savedMessage = true;
      // Clear "saved" message after 3 seconds
      setTimeout(() => {
        this.savedMessage = false;
        this.render();
      }, 3000);
    } catch (err) {
      console.error('[SaasStack] Profile update error:', err);
      showErrorModal((err as Error).message);
    } finally {
      this.saving = false;
      this.render();
    }
  }

  private cancelling = false;
  private reverting = false;

  private async handleRevert() {
    if (this.reverting) return;
    const config = getConfig();
    if (!config) return;

    this.reverting = true;
    const revertBtn = this.shadow.getElementById('revert-btn') as HTMLButtonElement | null;
    if (revertBtn) {
      revertBtn.disabled = true;
      revertBtn.textContent = '...';
    }

    try {
      const res = await revertCancelSubscription(config.appId);
      const data = res.data as Record<string, unknown>;
      setSubscription(data as import('../store').SubscriptionData);
      document.dispatchEvent(new CustomEvent('saas-subscription-changed', {
        detail: { tier: data.tier, status: data.status },
      }));
    } catch (err) {
      console.error('[SaasStack] Revert cancel error:', err);
      showErrorModal();
    } finally {
      this.reverting = false;
    }
  }

  private async handleCancel() {
    if (this.cancelling) return;
    const config = getConfig();
    if (!config) return;

    try {
      await showConfirmModal({
        title: t('confirm.cancelTitle'),
        message: t('confirm.cancelMessage'),
        confirmLabel: t('confirm.yes'),
        cancelLabel: t('confirm.no'),
        danger: true,
      });
    } catch {
      return; // user dismissed
    }

    this.cancelling = true;
    const cancelBtn = this.shadow.getElementById('cancel-btn') as HTMLButtonElement | null;
    if (cancelBtn) {
      cancelBtn.disabled = true;
      cancelBtn.textContent = '...';
    }

    try {
      const res = await cancelSubscription(config.appId);
      const data = res.data as Record<string, unknown>;
      setSubscription(data as import('../store').SubscriptionData);
      document.dispatchEvent(new CustomEvent('saas-subscription-changed', {
        detail: { tier: data.tier, status: data.status },
      }));
    } catch (err) {
      console.error('[SaasStack] Cancel error:', err);
      showErrorModal();
    } finally {
      this.cancelling = false;
    }
  }
}
