// ── The operator's cross-app billing views ──────────────────────────────────
//
// Rendering only, the split `directory.js` follows: `server.js` reads
// PayGate's platform-admin listings (`GET /api/v1/admin/subscriptions` and
// `/admin/transactions`, platform key only) and hands the result here.
//
// WHAT THESE SCREENS ARE FOR. Before them, every answer about money was
// per person (the directory's row: this customer's plan in each app) or
// per app (Apps → app → Users / Transactions, two clicks deep). "How many
// paying customers are there, what do they pay a month, which plans are
// cancelling, where is that Stripe subscription in the stack" had no page —
// it was psql or the provider's own dashboard, which knows nothing about
// apps or users. Now: every subscription on the stack in one table, with the
// person it belongs to (linked to the directory) and the provider's record
// (linked to the provider's dashboard, test or live as the key says), and a
// per-app sum at the top; and the same for the ledger.

const { escapeHtml } = require('./util');

function when(value, withTime) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return withTime ? d.toLocaleString() : d.toLocaleDateString();
}

function money(value, currency) {
  const n = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''));
  if (!Number.isFinite(n)) return '—';
  return `${n.toFixed(2)} ${escapeHtml(currency || '')}`.trim();
}

/**
 * Where the provider's own record of a subscription or customer is. Test and
 * live dashboards are different URLs on both providers, and PayGate says
 * which one its key opens — a link to the live dashboard for a sandbox
 * subscription would answer "no such subscription".
 */
function providerUrl(provider, kind, id) {
  if (!id || !provider) return null;
  if (provider.name === 'stripe') {
    const base = provider.mode === 'live' ? 'https://dashboard.stripe.com' : 'https://dashboard.stripe.com/test';
    return `${base}/${kind === 'customer' ? 'customers' : 'subscriptions'}/${encodeURIComponent(id)}`;
  }
  if (provider.name === 'paddle') {
    const base = provider.mode === 'live' ? 'https://vendors.paddle.com' : 'https://sandbox-vendors.paddle.com';
    return `${base}/${kind === 'customer' ? 'customers-v2' : 'subscriptions-v2'}/${encodeURIComponent(id)}`;
  }
  return null;
}

function providerLink(provider, kind, id) {
  if (!id) return '<span class="text-muted">—</span>';
  const url = providerUrl(provider, kind, id);
  const label = `<code style="font-size:0.8rem;">${escapeHtml(id)}</code>`;
  return url ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener" title="Open in the ${escapeHtml(provider.name)} dashboard (${escapeHtml(provider.mode)})">${label}</a>` : label;
}

function providerBadge(provider) {
  if (!provider) return '';
  const live = provider.mode === 'live';
  return `<span class="badge ${live ? 'badge-active' : 'badge-annual'}" data-testid="provider-mode">${escapeHtml(provider.name)} · ${live ? 'live' : 'test'}</span>`;
}

function userCell(row) {
  const u = row.user;
  const id = row.userId || row.user_id;
  const link = `/users/${escapeHtml(id)}`;
  if (u && u.email) {
    return `<a href="${link}" style="color:#fff;">${escapeHtml(u.email)}</a>${u.name ? `<br><span class="text-sm text-muted">${escapeHtml(u.name)}</span>` : ''}${u.enabled === false ? ' <span class="badge badge-admin">disabled</span>' : ''}`;
  }
  // The gateway no longer knows this id: erased, or the lookup failed. The
  // row is still the row; the id is what there is.
  return `<a href="${link}"><code style="font-size:0.8rem;">${escapeHtml(id)}</code></a>`;
}

function statusBadge(row) {
  const status = String(row.status || '');
  const cls = status === 'active' || status === 'trialing'
    ? 'badge-active'
    : status === 'paused' ? 'badge-annual' : status === 'past_due' ? 'badge-admin' : 'badge-free';
  const cancelling = row.cancelAtPeriodEnd ? ' <span class="badge badge-admin">cancelling</span>' : '';
  return `<span class="badge ${cls}">${escapeHtml(status || '—')}</span>${cancelling}`;
}

function pager(path, query, pagination) {
  const page = pagination.page || 1;
  const totalPages = pagination.totalPages || 1;
  const link = (n, label, disabled) => {
    if (disabled) return `<span class="btn btn-sm btn-outline" style="opacity:0.4;">${label}</span>`;
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v) params.set(k, v);
    params.set('page', String(n));
    return `<a class="btn btn-sm btn-outline" href="${path}?${escapeHtml(params.toString())}">${label}</a>`;
  };
  return `
    <div style="display:flex;gap:0.5rem;align-items:center;justify-content:space-between;">
      <span class="text-muted text-sm" data-testid="overview-total">${pagination.total || 0} row${pagination.total === 1 ? '' : 's'} &mdash; page ${page} of ${Math.max(1, totalPages)}</span>
      <span style="display:flex;gap:0.5rem;">${link(page - 1, '&larr; Previous', page <= 1)}${link(page + 1, 'Next &rarr;', page >= totalPages)}</span>
    </div>`;
}

function appOptions(apps, selected) {
  return apps
    .map((a) => `<option value="${escapeHtml(a.appId)}"${selected === a.appId ? ' selected' : ''}>${escapeHtml(a.displayName || a.appId)}</option>`)
    .join('');
}

// ── Subscriptions ───────────────────────────────────────────────────────────

function summaryTiles(summary, appNames) {
  if (!summary || summary.length === 0) return '';
  const tiles = summary.map((s) => `
    <div class="card" data-testid="summary-tile" data-app="${escapeHtml(s.appId)}">
      <div class="stat-value">${money(s.mrr, s.currency)}</div>
      <div class="stat-label">${escapeHtml(appNames.get(s.appId) || s.appId)} &middot; a month</div>
      <p class="text-sm text-muted" style="margin:0.6rem 0 0;">
        ${s.live} paying${s.cancelling ? `, ${s.cancelling} cancelling` : ''}${s.paused ? `, ${s.paused} paused` : ''} &mdash; ${s.subscriptions} row${s.subscriptions === 1 ? '' : 's'} in all
      </p>
    </div>`).join('');
  return `
    <div class="grid-3 section" style="margin-bottom:1.5rem;">${tiles}</div>
    <p class="text-sm text-muted" style="margin-top:-0.5rem;">
      The monthly figure is the declared plan price of every subscription a provider is still charging for
      (a yearly plan counts a twelfth) &mdash; before tax, coupons and proration. Plans the operator granted
      without payment count nothing.
    </p>`;
}

function subscriptionRow(row, appNames, provider) {
  const cycle = row.billingCycle ? ` <span class="text-sm text-muted">(${escapeHtml(row.billingCycle)})</span>` : '';
  const ends = row.currentPeriodEnd;
  return `
    <tr data-testid="subscription-row">
      <td style="color:#fff;">${escapeHtml(appNames.get(row.appId) || row.appId)}</td>
      <td>${userCell(row)}</td>
      <td>${escapeHtml(String(row.tier || '—'))}${cycle}</td>
      <td>${statusBadge(row)}</td>
      <td class="text-sm">${escapeHtml(when(ends, false))}</td>
      <td>${providerLink(provider, 'subscription', row.providerSubscriptionId)}${row.detachedProviderSubscriptionId ? `<br><span class="text-sm text-muted">ended by a plan change: ${providerLink(provider, 'subscription', row.detachedProviderSubscriptionId)}</span>` : ''}</td>
      <td>${providerLink(provider, 'customer', row.providerCustomerId)}</td>
      <td class="text-sm text-muted">${escapeHtml(when(row.updatedAt, true))}</td>
    </tr>`;
}

function subscriptionsPage({ rows, pagination, summary, apps, query, provider, error }) {
  const appNames = new Map(apps.map((a) => [a.appId, a.displayName || a.appId]));
  if (error) {
    return `<div class="section"><h1>Subscriptions</h1></div><div class="alert alert-error">${escapeHtml(error)}</div>`;
  }
  const statuses = ['active', 'trialing', 'past_due', 'paused', 'cancelled', 'expired'];
  return `
    <div class="section" style="display:flex;justify-content:space-between;align-items:flex-end;gap:1rem;flex-wrap:wrap;">
      <div>
        <h1>Subscriptions</h1>
        <p class="text-muted" style="margin-bottom:0;">Every subscription on this stack, across every app, with the person and the provider's record behind it.</p>
      </div>
      <div>${providerBadge(provider)} <a href="/transactions" class="btn btn-sm btn-outline">Transactions &rarr;</a></div>
    </div>

    ${summaryTiles(summary, appNames)}

    <div class="card">
      <form method="GET" action="/subscriptions" style="display:flex;gap:0.75rem;align-items:flex-end;flex-wrap:wrap;">
        <div class="form-group" style="flex:2;min-width:220px;margin-bottom:0;">
          <label>Search</label>
          <input type="search" name="q" value="${escapeHtml(query.q || '')}" placeholder="email, name, user id, sub_… or cus_…" data-testid="subscription-search">
        </div>
        <div class="form-group" style="flex:1;min-width:150px;margin-bottom:0;">
          <label>App</label>
          <select name="app_id" data-testid="subscription-app-filter"><option value="">Any app</option>${appOptions(apps, query.app_id)}</select>
        </div>
        <div class="form-group" style="flex:1;min-width:130px;margin-bottom:0;">
          <label>Status</label>
          <select name="status"><option value="">Any</option>${statuses.map((s) => `<option value="${s}"${query.status === s ? ' selected' : ''}>${s}</option>`).join('')}</select>
        </div>
        <div class="form-group" style="flex:1;min-width:120px;margin-bottom:0;">
          <label>Tier</label>
          <input type="text" name="tier" value="${escapeHtml(query.tier || '')}" placeholder="pro">
        </div>
        <button type="submit" class="btn btn-sm btn-primary">Filter</button>
      </form>
    </div>

    <div class="card" style="overflow-x:auto;">
      ${rows.length > 0
        ? `<table data-testid="subscriptions-table">
            <thead><tr><th>App</th><th>User</th><th>Tier</th><th>Status</th><th>Period ends</th><th>Provider subscription</th><th>Provider customer</th><th>Updated</th></tr></thead>
            <tbody>${rows.map((r) => subscriptionRow(r, appNames, provider)).join('')}</tbody>
          </table>`
        : '<p class="text-muted">No subscriptions match this filter.</p>'}
    </div>
    ${pager('/subscriptions', { q: query.q, app_id: query.app_id, status: query.status, tier: query.tier }, pagination)}`;
}

// ── Transactions ────────────────────────────────────────────────────────────

function transactionRow(t, appNames, provider) {
  const amount = t.amount ? money(t.amount.value, t.amount.currency) : '—';
  const ref = t.provider_reference;
  const refCell = ref
    ? (provider && provider.name === 'stripe' && /^(in|ch|pi)_/.test(ref)
        ? `<a href="https://dashboard.stripe.com/${provider.mode === 'live' ? '' : 'test/'}${ref.startsWith('in_') ? 'invoices' : 'payments'}/${encodeURIComponent(ref)}" target="_blank" rel="noopener"><code style="font-size:0.8rem;">${escapeHtml(ref)}</code></a>`
        : `<code style="font-size:0.8rem;">${escapeHtml(ref)}</code>`)
    : '<span class="text-muted">—</span>';
  return `
    <tr data-testid="transaction-row">
      <td class="text-sm">${escapeHtml(when(t.created_at, true))}</td>
      <td style="color:#fff;">${escapeHtml(appNames.get(t.app_id) || t.app_id)}</td>
      <td>${userCell(t)}</td>
      <td>${escapeHtml(t.type || '—')}</td>
      <td>${escapeHtml(t.description || '—')}</td>
      <td style="color:#fff;white-space:nowrap;">${amount}</td>
      <td><span class="badge ${t.status === 'completed' || t.status === 'succeeded' ? 'badge-active' : t.status === 'refunded' || t.status === 'disputed' ? 'badge-admin' : 'badge-free'}">${escapeHtml(t.status || '—')}</span></td>
      <td>${refCell}</td>
    </tr>`;
}

function transactionsPage({ rows, pagination, apps, query, provider, error }) {
  const appNames = new Map(apps.map((a) => [a.appId, a.displayName || a.appId]));
  if (error) {
    return `<div class="section"><h1>Transactions</h1></div><div class="alert alert-error">${escapeHtml(error)}</div>`;
  }
  return `
    <div class="section" style="display:flex;justify-content:space-between;align-items:flex-end;gap:1rem;flex-wrap:wrap;">
      <div>
        <h1>Transactions</h1>
        <p class="text-muted" style="margin-bottom:0;">The stack's own ledger of every charge, purchase and refund, across every app. Accounting records: kept through an erasure, without the person.</p>
      </div>
      <div>${providerBadge(provider)} <a href="/subscriptions" class="btn btn-sm btn-outline">Subscriptions &rarr;</a></div>
    </div>

    <div class="card">
      <form method="GET" action="/transactions" style="display:flex;gap:0.75rem;align-items:flex-end;flex-wrap:wrap;">
        <div class="form-group" style="flex:2;min-width:220px;margin-bottom:0;">
          <label>Search</label>
          <input type="search" name="q" value="${escapeHtml(query.q || '')}" placeholder="email, name, user id or provider reference" data-testid="transaction-search">
        </div>
        <div class="form-group" style="flex:1;min-width:150px;margin-bottom:0;">
          <label>App</label>
          <select name="app_id"><option value="">Any app</option>${appOptions(apps, query.app_id)}</select>
        </div>
        <div class="form-group" style="flex:1;min-width:150px;margin-bottom:0;">
          <label>Type</label>
          <input type="text" name="type" value="${escapeHtml(query.type || '')}" placeholder="subscription_payment">
        </div>
        <div class="form-group" style="flex:1;min-width:120px;margin-bottom:0;">
          <label>Status</label>
          <input type="text" name="status" value="${escapeHtml(query.status || '')}" placeholder="completed">
        </div>
        <button type="submit" class="btn btn-sm btn-primary">Filter</button>
      </form>
    </div>

    <div class="card" style="overflow-x:auto;">
      ${rows.length > 0
        ? `<table data-testid="transactions-table">
            <thead><tr><th>Date</th><th>App</th><th>User</th><th>Type</th><th>Description</th><th>Amount</th><th>Status</th><th>Provider reference</th></tr></thead>
            <tbody>${rows.map((t) => transactionRow(t, appNames, provider)).join('')}</tbody>
          </table>`
        : '<p class="text-muted">No transactions match this filter.</p>'}
    </div>
    ${pager('/transactions', { q: query.q, app_id: query.app_id, type: query.type, status: query.status }, pagination)}`;
}

module.exports = { subscriptionsPage, transactionsPage, providerUrl };
