import { baseStyles } from '../styles';
import { t, displayName } from '../i18n';
import { getConfig, getCredits, getCreditPacks, isLoading, subscribe, type BillingConfigItem } from '../store';
import { buyCredits } from '../checkout-api';
import { escapeHtml, formatMoney, configCurrency } from '../util';

export class SaasCredits extends HTMLElement {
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
    if (isLoading()) {
      this.shadow.innerHTML = `
        <style>${baseStyles}</style>
        <div class="section">
          <h1>${t('credits.title')}</h1>
          <p class="text-muted">${t('credits.subtitle')}</p>
        </div>
        <div class="spinner-container"><div class="spinner spinner-lg"></div></div>
      `;
      return;
    }

    const credits = getCredits();
    const creditTypes = credits?.creditTypes || [];
    const packs = getCreditPacks();

    const creditTypeRows = creditTypes.map(ct => `
      <tr>
        <td style="color:var(--saas-white);">${escapeHtml(ct.creditTypeId)}</td>
        <td style="color:var(--saas-white);">${(ct.giftedBalance || 0).toLocaleString()}</td>
        <td style="color:var(--saas-white);">${(ct.tierBalance || 0).toLocaleString()}</td>
        <td style="color:var(--saas-white);">${(ct.boughtBalance || 0).toLocaleString()}</td>
        <td style="color:var(--saas-white);font-weight:700;">${(ct.totalBalance || 0).toLocaleString()}</td>
      </tr>
    `).join('');

    // Group packs by category from config_data
    const packsByCategory: Record<string, BillingConfigItem[]> = { basic: [], premium: [], combo: [] };
    for (const pack of packs) {
      const cat = (pack.config_data?.category as string) || 'other';
      if (!packsByCategory[cat]) packsByCategory[cat] = [];
      packsByCategory[cat].push(pack);
    }

    const categoryLabels: Record<string, string> = {
      basic: t('credits.basic'),
      premium: t('credits.premium'),
      combo: t('credits.combo'),
    };

    const packSections = Object.entries(packsByCategory)
      .filter(([, items]) => items.length > 0)
      .map(([cat, items]) => this.renderPackSection(categoryLabels[cat] || cat, items))
      .join('');

    this.shadow.innerHTML = `
      <style>${baseStyles}</style>
      <div class="section">
        <h1>${t('credits.title')}</h1>
        <p class="text-muted">${t('credits.subtitle')}</p>
      </div>

      <div class="card section" part="card">
        <h2>${t('credits.balances')}</h2>
        ${creditTypes.length > 0 ? `
          <table>
            <thead>
              <tr>
                <th>${t('table.creditType')}</th>
                <th>${t('table.gifted')}</th>
                <th>${t('table.tier')}</th>
                <th>${t('table.bought')}</th>
                <th>${t('table.total')}</th>
              </tr>
            </thead>
            <tbody>${creditTypeRows}</tbody>
          </table>
        ` : `<p class="text-muted text-sm">${t('credits.noTypes')}</p>`}
      </div>

      <div class="section">
        <h2>${t('credits.buyPacks')}</h2>
        ${packSections}
      </div>

      <div class="alert alert-info">
        ${t('info.usageOrder')}
      </div>
    `;

    // Bind buy buttons
    this.shadow.querySelectorAll('.buy-pack-btn').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        const packKey = (e.currentTarget as HTMLElement).dataset.pack!;
        this.handleBuy(packKey);
      });
    });
  }

  private renderPackSection(title: string, packs: BillingConfigItem[]): string {
    const locale = getConfig()?.locale || 'en';
    return `
      <h3 style="margin-top:1.5rem;margin-bottom:0.75rem;">${escapeHtml(title)}</h3>
      <div class="grid-3">
        ${packs.map(p => {
          const name = displayName(p.display_name, p.config_key);
          const configData = p.config_data as Record<string, unknown>;
          const desc = (configData.description as Record<string, string>)?.[locale]
            || (configData.description as string)
            || '';
          const price = configData.price as string || '';
          // The pack's own declared currency, like the tiers above it.
          const priceText = escapeHtml(formatMoney(price, configCurrency(configData), locale));
          return `
            <div class="credit-pack">
              <div class="amount">${escapeHtml(name)}</div>
              <div class="pack-desc">${escapeHtml(desc)}</div>
              <div class="price">${priceText}</div>
              <button class="btn btn-primary btn-sm buy-pack-btn" part="button button-primary" data-pack="${escapeHtml(p.config_key)}">${t('btn.buyNow')}</button>
            </div>
          `;
        }).join('')}
      </div>
    `;
  }

  private handleBuy(packKey: string) {
    buyCredits(packKey);
  }
}
