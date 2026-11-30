import { baseStyles } from '../styles';
import { t } from '../i18n';
import { getConfig } from '../store';
import { fetchInvoices, fetchInvoicePdfUrl } from '../api';
import { invoiceDescription, invoiceStatus } from '../invoice-labels';
import { escapeHtml, formatMoney } from '../util';

function formatDate(iso: string, locale: string): string {
  const date = new Date(iso);
  const options: Intl.DateTimeFormatOptions = { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' };
  try {
    return date.toLocaleDateString(locale, options);
  } catch {
    return date.toLocaleDateString('en', options); // a tag this browser cannot read
  }
}

interface Invoice {
  id: string;
  type: string;
  description: string | null;
  amount: { value: string; currency: string } | null;
  credits_affected: number | null;
  status: string;
  provider_reference: string | null;
  created_at: string;
}

interface Pagination {
  page: number;
  perPage: number;
  total: number;
  totalPages: number;
}

export class SaasInvoices extends HTMLElement {
  private shadow: ShadowRoot;
  private items: Invoice[] = [];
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
      const res = await fetchInvoices(config.appId, page);
      const body = res as unknown as { data: Invoice[]; pagination: Pagination };
      this.items = body.data || [];
      this.pagination = body.pagination || this.pagination;
    } catch (err) {
      console.error('[SaasStack] Failed to load invoices:', err);
      this.items = [];
    } finally {
      this.loading = false;
      this.render();
    }
  }

  private async handleDownload(invoiceId: string) {
    const config = getConfig();
    if (!config) return;

    try {
      const pdfUrl = await fetchInvoicePdfUrl(config.appId, invoiceId);
      window.open(pdfUrl, '_blank');
    } catch (err) {
      console.error('[SaasStack] Failed to get invoice PDF:', err);
    }
  }

  private render() {
    const locale = getConfig()?.locale || 'en';

    const rows = this.items.map((inv, idx) => {
      // The reader's own conventions, for every locale the table speaks. It
      // used to be German for `de` and American for everything else.
      const date = formatDate(inv.created_at, locale);

      const amount = inv.amount
        ? formatMoney(inv.amount.value, inv.amount.currency, locale) || `${inv.amount.value} ${inv.amount.currency}`
        : '\u2014';

      const statusClass = inv.status === 'completed' ? 'badge-active'
        : inv.status === 'pending' ? 'badge-annual'
        : 'badge-free';

      const creditsCol = inv.credits_affected != null
        ? inv.credits_affected.toLocaleString()
        : '\u2014';

      const downloadBtn = inv.provider_reference
        ? `<button class="download-btn" data-idx="${idx}">${t('invoices.download')}</button>`
        : '\u2014';

      return `
        <tr>
          <td>${date}</td>
          <td>${escapeHtml(invoiceDescription(inv.description)) || '\u2014'}</td>
          <td style="color:var(--saas-white);font-weight:600;">${escapeHtml(amount)}</td>
          <td>${creditsCol}</td>
          <td><span class="badge ${statusClass}" data-status="${escapeHtml(inv.status)}">${escapeHtml(invoiceStatus(inv.status))}</span></td>
          <td>${downloadBtn}</td>
        </tr>
      `;
    }).join('');

    const { page, totalPages } = this.pagination;

    this.shadow.innerHTML = `
      <style>${baseStyles}
        .download-btn { background: transparent; border: 1px solid var(--saas-border); color: var(--saas-primary); padding: 0.25rem 0.6rem; border-radius: 4px; cursor: pointer; font-size: 0.8rem; font-family: inherit; transition: all 0.2s; }
        .download-btn:hover { background: var(--saas-primary); color: #fff; }
        .pagination { display: flex; justify-content: center; align-items: center; gap: 1rem; margin-top: 1rem; }
        .pagination button { background: var(--saas-card-bg); border: 1px solid var(--saas-border); color: var(--saas-text); padding: 0.4rem 0.8rem; border-radius: 6px; cursor: pointer; font-size: 0.85rem; font-family: inherit; }
        .pagination button:hover:not(:disabled) { border-color: var(--saas-primary); color: var(--saas-primary); }
        .pagination button:disabled { opacity: 0.3; cursor: not-allowed; }
        .pagination .page-info { color: var(--saas-text-muted); font-size: 0.85rem; }
        /* Six columns do not fit a phone: the table scrolls inside its card, not the page. */
        .table-scroll { overflow-x: auto; }
      </style>
      <div class="card" part="card">
        <h2>${t('invoices.title')}</h2>
        ${this.loading ? `
          <div class="spinner-container"><div class="spinner"></div></div>
        ` : this.items.length === 0 ? `
          <p class="text-muted text-sm">${t('invoices.empty')}</p>
        ` : `
          <div class="table-scroll"><table>
            <thead>
              <tr>
                <th>${t('invoices.date')}</th>
                <th>${t('invoices.description')}</th>
                <th>${t('invoices.amount')}</th>
                <th>${t('invoices.credits')}</th>
                <th>${t('invoices.status')}</th>
                <th>${t('invoices.invoice')}</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table></div>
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

    // Bind pagination
    this.shadow.getElementById('prev-btn')?.addEventListener('click', () => this.loadData(page - 1));
    this.shadow.getElementById('next-btn')?.addEventListener('click', () => this.loadData(page + 1));

    // Bind download buttons
    this.shadow.querySelectorAll('.download-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const idx = parseInt((btn as HTMLElement).dataset.idx || '0', 10);
        const inv = this.items[idx];
        if (inv) this.handleDownload(inv.id);
      });
    });
  }
}
