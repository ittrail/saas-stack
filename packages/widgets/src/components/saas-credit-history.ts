import { baseStyles } from '../styles';
import { t } from '../i18n';
import { getConfig } from '../store';
import { fetchCreditHistory } from '../api';
import { escapeHtml } from '../util';

interface CreditTxn {
  id: string;
  creditTypeId: string | null;
  balanceCategory: string | null;
  type: string;
  amount: number;
  balanceAfter: number;
  reason: string | null;
  createdAt: string;
}

interface Pagination {
  page: number;
  perPage: number;
  total: number;
  totalPages: number;
}

export class SaasCreditHistory extends HTMLElement {
  private shadow: ShadowRoot;
  private items: CreditTxn[] = [];
  private pagination: Pagination = { page: 1, perPage: 10, total: 0, totalPages: 0 };
  private loading = true;

  constructor() {
    super();
    this.shadow = this.attachShadow({ mode: 'open' });
  }

  connectedCallback() {
    this.render();
    this.loadData(1);
  }

  private async loadData(page: number) {
    const config = getConfig();
    if (!config?.userToken) return;

    this.loading = true;
    this.render();

    try {
      const res = await fetchCreditHistory(config.appId, page);
      const body = res as unknown as { data: CreditTxn[]; pagination: Pagination };
      this.items = body.data || [];
      this.pagination = body.pagination || this.pagination;
    } catch (err) {
      console.error('[SaasStack] Failed to load credit history:', err);
      this.items = [];
    } finally {
      this.loading = false;
      this.render();
    }
  }

  private render() {
    const locale = getConfig()?.locale || 'en';
    const dateFmt = locale === 'de' ? 'de-DE' : 'en-US';

    const rows = this.items.map(tx => {
      const date = new Date(tx.createdAt).toLocaleDateString(dateFmt, {
        year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
      });
      const amountColor = tx.amount >= 0 ? 'var(--saas-success)' : 'var(--saas-danger)';
      const amountPrefix = tx.amount >= 0 ? '+' : '';
      return `
        <tr>
          <td>${date}</td>
          <td>${escapeHtml(tx.type)}</td>
          <td>${escapeHtml(tx.creditTypeId) || '\u2014'}</td>
          <td>${escapeHtml(tx.balanceCategory) || '\u2014'}</td>
          <td style="color:${amountColor};font-weight:600;">${amountPrefix}${tx.amount.toLocaleString()}</td>
          <td style="color:var(--saas-white);">${tx.balanceAfter.toLocaleString()}</td>
          <td class="text-muted">${escapeHtml(tx.reason) || '\u2014'}</td>
        </tr>
      `;
    }).join('');

    const { page, totalPages } = this.pagination;

    this.shadow.innerHTML = `
      <style>${baseStyles}
        .pagination { display: flex; justify-content: center; align-items: center; gap: 1rem; margin-top: 1rem; }
        .pagination button { background: var(--saas-card-bg); border: 1px solid var(--saas-border); color: var(--saas-text); padding: 0.4rem 0.8rem; border-radius: 6px; cursor: pointer; font-size: 0.85rem; font-family: inherit; }
        .pagination button:hover:not(:disabled) { border-color: var(--saas-primary); color: var(--saas-primary); }
        .pagination button:disabled { opacity: 0.3; cursor: not-allowed; }
        .pagination .page-info { color: var(--saas-text-muted); font-size: 0.85rem; }
      </style>
      <div class="card" part="card">
        <h2>${t('history.title')}</h2>
        ${this.loading ? `
          <div class="spinner-container"><div class="spinner"></div></div>
        ` : this.items.length === 0 ? `
          <p class="text-muted text-sm">${t('history.empty')}</p>
        ` : `
          <table>
            <thead>
              <tr>
                <th>${t('history.date')}</th>
                <th>${t('history.type')}</th>
                <th>${t('history.creditType')}</th>
                <th>${t('history.category')}</th>
                <th>${t('history.amount')}</th>
                <th>${t('history.balance')}</th>
                <th>${t('history.reason')}</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
          ${totalPages > 1 ? `
            <div class="pagination">
              <button id="prev-btn" ${page <= 1 ? 'disabled' : ''}>${t('pagination.prev')}</button>
              <span class="page-info">${t('pagination.page')} ${page} ${t('pagination.of')} ${totalPages}</span>
              <button id="next-btn" ${page >= totalPages ? 'disabled' : ''}>${t('pagination.next')}</button>
            </div>
          ` : ''}
        `}
      </div>
    `;

    this.shadow.getElementById('prev-btn')?.addEventListener('click', () => this.loadData(page - 1));
    this.shadow.getElementById('next-btn')?.addEventListener('click', () => this.loadData(page + 1));
  }
}
