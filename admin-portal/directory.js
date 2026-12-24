// ── The cross-app user directory ────────────────────────────────────────────
//
// Rendering only. `server.js` gathers the data and hands it here, the same
// split `views.js` and `plan.js` already follow.
//
// WHAT THIS SCREEN IS FOR, and why it is not the per-app one with a filter
// removed. `/apps/:appId/users` answers "who uses THIS app", and it is right
// to be scoped: it runs on the auth-gateway's app-scoped listing, which
// filters by the `app_access_<appId>` marker precisely so one app's key cannot
// enumerate another app's users. The operator directory uses three
// questions nobody could ask at all:
//
//   - Who is registered on this stack? A person who signed up and never
//     completed a sign-in to anything carries no `app_access_*` marker, so
//     every app-scoped listing on the stack is blind to them. They exist, they
//     have accepted the platform terms, and until now no screen showed them.
//   - Which apps is this person in? Answerable only by opening every app's
//     user list in turn and looking for the same address.
//   - How did they register? Local password, or which identity provider.
//     Nothing rendered it anywhere.
//
// So this screen reads a DIFFERENT, deliberately privileged endpoint — the
// gateway's `/internal/users`, which takes the stack's own PLATFORM_ADMIN_KEY
// and no app's key — rather than relaxing the app-scoped one.

const { escapeHtml } = require('./util');
const { statusBadge, statusCell, suspensionBanner, suspensionCard, deleteSuspendedField } = require('./suspension');

// ── Small shared pieces ─────────────────────────────────────────────────────

/** A date, or an em dash. Never "Invalid Date", which reads like a bug. */
function when(value, withTime) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return withTime ? d.toLocaleString() : d.toLocaleDateString();
}

/**
 * How this person got an account, in one cell.
 *
 * Three states, and the third is the point: `unknown` means the lookup failed,
 * not that they used a password. A directory that renders a failed read as
 * "Password" is a directory that answers an auditor's question wrongly and
 * confidently.
 */
function registrationCell(registration) {
  const reg = registration || {};
  if (reg.method === 'identity-provider') {
    const names = (reg.providers || []).map((p) => escapeHtml(p)).join(', ');
    return `<span class="badge badge-current">${names || 'Identity provider'}</span>`;
  }
  if (reg.method === 'password') return '<span class="badge badge-free">Password</span>';
  return '<span class="text-muted text-sm">unknown</span>';
}

/** App ids as chips, named the way the operator named them. */
function appChips(appIds, appNames) {
  if (!appIds || appIds.length === 0) {
    return '<span class="text-muted text-sm">none yet</span>';
  }
  return appIds
    .map((id) => `<span class="badge badge-free">${escapeHtml(appNames.get(id) || id)}</span>`)
    .join(' ');
}

// ── The list ────────────────────────────────────────────────────────────────

/**
 * One page of the realm's users.
 *
 * Everything on this page comes from ONE gateway call plus the app list.
 * There are deliberately no subscriptions and no consents here: both are
 * per-user lookups against a different service, and putting them in a column
 * would turn a page of 25 rows into 50 extra round trips for information
 * nobody can read 25 of at once. They are on the detail page, which is asked
 * about one person.
 */
function userDirectoryPage({ users, pagination, apps, query, error }) {
  const appNames = new Map(apps.map((a) => [a.appId, a.displayName || a.appId]));

  if (error) {
    return `
      <div class="section">
        <h1>Users</h1>
      </div>
      <div class="alert alert-error">${escapeHtml(error)}</div>`;
  }

  const rows = users
    .map(
      (u) => `
      <tr>
        <td style="color:#fff;"><a href="/users/${escapeHtml(u.userId)}">${escapeHtml(u.email || '—')}</a></td>
        <td>${escapeHtml(((u.firstName || '') + ' ' + (u.lastName || '')).trim() || '—')}</td>
        <td>${registrationCell(u.registration)}</td>
        <td>${appChips(u.apps, appNames)}</td>
        <td data-testid="user-row-status">${statusCell(u)}</td>
        <td class="text-sm">${when(u.createdAt, false)}</td>
        <td><a href="/users/${escapeHtml(u.userId)}" class="btn btn-sm btn-outline" data-testid="user-view">View</a></td>
      </tr>`,
    )
    .join('');

  const appOptions = apps
    .map(
      (a) =>
        `<option value="${escapeHtml(a.appId)}"${query.app === a.appId ? ' selected' : ''}>${escapeHtml(a.displayName || a.appId)}</option>`,
    )
    .join('');

  const page = pagination.page || 1;
  const totalPages = pagination.totalPages || 1;
  const pageLink = (n, label, disabled) => {
    if (disabled) return `<span class="btn btn-sm btn-outline" style="opacity:0.4;">${label}</span>`;
    const params = new URLSearchParams();
    if (query.q) params.set('q', query.q);
    if (query.app) params.set('app', query.app);
    if (query.enabled) params.set('enabled', query.enabled);
    params.set('page', String(n));
    return `<a class="btn btn-sm btn-outline" href="/users?${escapeHtml(params.toString())}">${label}</a>`;
  };

  return `
    <div class="section">
      <h1>Users</h1>
      <p class="text-muted">
        Every account on this stack, across every app &mdash; including the ones that have
        signed into nothing yet, which no per-app user list can show.
      </p>
    </div>

    <div class="card">
      <form method="GET" action="/users" style="display:flex;gap:0.75rem;align-items:flex-end;flex-wrap:wrap;">
        <div class="form-group" style="flex:2;min-width:200px;margin-bottom:0;">
          <label>Search</label>
          <input type="search" name="q" value="${escapeHtml(query.q || '')}" placeholder="email, username or name" data-testid="user-search">
        </div>
        <div class="form-group" style="flex:1;min-width:160px;margin-bottom:0;">
          <label>App</label>
          <select name="app" data-testid="user-app-filter">
            <option value="">Any app</option>
            ${appOptions}
          </select>
        </div>
        <div class="form-group" style="flex:1;min-width:130px;margin-bottom:0;">
          <label>Status</label>
          <select name="enabled">
            <option value=""${!query.enabled ? ' selected' : ''}>Any</option>
            <option value="true"${query.enabled === 'true' ? ' selected' : ''}>Enabled</option>
            <option value="false"${query.enabled === 'false' ? ' selected' : ''}>Disabled</option>
          </select>
        </div>
        <button type="submit" class="btn btn-sm btn-primary">Search</button>
      </form>
    </div>

    <div class="card" style="overflow-x:auto;">
      ${
        users.length > 0
          ? `<table data-testid="user-directory">
              <thead>
                <tr><th>Email</th><th>Name</th><th>Registered via</th><th>Apps</th><th>Status</th><th>Created</th><th></th></tr>
              </thead>
              <tbody>${rows}</tbody>
            </table>`
          : '<p class="text-muted">No users match this search.</p>'
      }
    </div>

    <div style="display:flex;gap:0.5rem;align-items:center;justify-content:space-between;">
      <span class="text-muted text-sm" data-testid="user-directory-total">
        ${pagination.total || 0} user${pagination.total === 1 ? '' : 's'} &mdash; page ${page} of ${totalPages}
      </span>
      <span style="display:flex;gap:0.5rem;">
        ${pageLink(page - 1, '&larr; Previous', page <= 1)}
        ${pageLink(page + 1, 'Next &rarr;', page >= totalPages)}
      </span>
    </div>`;
}

// ── The detail ──────────────────────────────────────────────────────────────

/**
 * The subscription operations the operator has on one row, named the way
 * PayGate's admin routes name them (`subscription/<action>`).
 *
 * Which of them apply is a decision about the ROW, made here once and read
 * by the row, the confirmation page and the route alike, so the three cannot
 * offer different things. A virtual row (PayGate answers a free tier for a
 * person it holds nothing about, with an empty id) carries nothing to act on;
 * neither does a row on a tier nobody pays for that holds no provider
 * subscription — cancelling nothing is not an operation, and a change of plan
 * is the control for those.
 */
const SUBSCRIPTION_ACTIONS = {
  cancel: { label: 'Cancel', title: 'Cancel the plan', cls: 'btn-warning' },
  'revert-cancel': { label: 'Keep plan', title: 'Withdraw the scheduled cancellation', cls: 'btn-success' },
  pause: { label: 'Pause', title: 'Pause collection', cls: 'btn-outline' },
  resume: { label: 'Resume', title: 'Resume collection', cls: 'btn-success' },
};

function subscriptionActionsFor(sub, tierPriced) {
  if (!sub || !sub.id) return [];
  const status = String(sub.status || '');
  if (status === 'cancelled' || status === 'canceled' || status === 'expired') return [];
  if (!sub.providerSubscriptionId && !tierPriced) return [];
  if (status === 'paused') return ['resume'];
  const cancelling = Boolean(sub.cancelAtPeriodEnd || sub.cancel_at_period_end);
  if (cancelling) return ['revert-cancel'];
  return ['cancel', 'pause'];
}

function subscriptionActionButtons(entry, actions) {
  if (actions.length === 0) return '<span class="text-muted text-sm">—</span>';
  return actions
    .map((action) => {
      const def = SUBSCRIPTION_ACTIONS[action];
      const href = `/users/${escapeHtml(entry.userId)}/subscription/${escapeHtml(entry.appId)}/${action}`;
      return `<a class="btn btn-sm ${def.cls}" href="${href}" title="${escapeHtml(def.title)}" data-testid="sub-action-${action}">${escapeHtml(def.label)}</a>`;
    })
    .join(' ');
}

/**
 * Where a licence is bound (cluster milestone 0): "bound since <date>" with the
 * way to release it, or "not bound" (not "yet": after an open release it was
 * bound before). Only the first six characters of the installation id are shown.
 */
function licenceBinding(entry, lic) {
  if (!lic.cluster_id) return '<div class="text-sm text-muted" data-testid="license-binding">not bound</div>';
  const since = escapeHtml(when(lic.cluster_bound_at, false));
  const href = `/users/${escapeHtml(entry.userId)}/apps/${escapeHtml(entry.appId)}/license/release`;
  return `<div class="text-sm text-muted" data-testid="license-binding">bound since ${since} (<code>${escapeHtml(String(lic.cluster_id).slice(0, 6))}</code>&hellip;) <a href="${href}" data-testid="license-release-link">release</a></div>`;
}

/** One app's row in the per-app table: subscription and licence side by side. */
function appRow(entry, appNames, tiersByApp = new Map()) {
  const name = escapeHtml(appNames.get(entry.appId) || entry.appId);
  const sub = entry.subscription;
  const lic = entry.license;
  const tiers = tiersByApp.get(entry.appId) || [];
  const currentTier = sub ? (sub.tier || 'free') : 'free';
  const currentCycle = sub && (sub.billingCycle || sub.billing_cycle) === 'yearly' ? 'yearly' : 'monthly';

  const tier = sub ? (sub.tier || 'free') : '—';
  const status = sub ? (sub.status || 'none') : '—';
  const cycle = sub && (sub.billingCycle || sub.billing_cycle);
  const renews = sub && (sub.currentPeriodEnd || sub.current_period_end);
  const cancelling = sub && (sub.cancelAtPeriodEnd || sub.cancel_at_period_end);
  const tierPriced = Boolean(tiers.find((t) => t.key === currentTier && t.priced));
  const actions = subscriptionActionsFor(sub, tierPriced);

  const licenceCell = lic
    ? `<span class="badge badge-active">${escapeHtml(lic.plan || 'issued')}</span>
       <span class="text-sm text-muted">expires ${escapeHtml(when(lic.expires_at || lic.expiresAt, false))}</span>
       ${licenceBinding(entry, lic)}`
    : '<span class="text-muted text-sm">none</span>';

  const statusBadgeClass = status === 'paused' ? 'badge-annual' : status === 'past_due' ? 'badge-admin' : 'badge-active';

  return `
    <tr data-testid="user-app-row" data-app="${escapeHtml(entry.appId)}">
      <td style="color:#fff;">${name}</td>
      <td>${escapeHtml(String(tier))}${cycle ? ` <span class="text-sm text-muted">(${escapeHtml(String(cycle))})</span>` : ''}</td>
      <td data-testid="sub-status">${status === '—' ? '—' : `<span class="badge ${statusBadgeClass}">${escapeHtml(String(status))}</span>`}${cancelling ? ' <span class="badge badge-admin" data-testid="sub-cancelling">cancelling</span>' : ''}</td>
      <td class="text-sm">${escapeHtml(when(renews, false))}</td>
      <td>${licenceCell}</td>
      <td>${tierChangeForm(entry, tiers, currentTier, currentCycle)}</td>
      <td style="white-space:nowrap;">${subscriptionActionButtons(entry, actions)}</td>
      <td><a class="btn btn-sm btn-outline" href="/apps/${escapeHtml(entry.appId)}/users/${escapeHtml(entry.userId)}">Credits &amp; GDPR</a></td>
    </tr>`;
}

/**
 * The confirmation an operator sees before a subscription operation runs.
 *
 * Server-rendered, the way the account page confirms a deletion: a GET that
 * says what is about to happen to whom, and a POST that does it. No
 * `confirm()` in an inline handler — the page carries no script, and a
 * control that only works with JavaScript is a control that stops working
 * the day the portal gains a content-security policy.
 */
function subscriptionActionPage({ user, appId, appName, action, subscription, flash }) {
  const sub = subscription || {};
  const def = SUBSCRIPTION_ACTIONS[action];
  const email = escapeHtml(user.email || user.userId);
  const app = escapeHtml(appName || appId);
  const periodEnd = when(sub.currentPeriodEnd || sub.current_period_end, false);
  const tier = escapeHtml(String(sub.tier || '—'));
  const provider = sub.providerSubscriptionId
    ? `The provider subscription <code>${escapeHtml(sub.providerSubscriptionId)}</code> is told the same.`
    : 'There is no provider subscription behind this row; only the stack\'s own record changes.';

  let body;
  if (action === 'cancel') {
    body = `
      <p>Cancel the <strong>${tier}</strong> plan of <strong>${email}</strong> in <strong>${app}</strong>.</p>
      <div class="form-group">
        <label style="color:#d1d5db;font-size:0.95rem;"><input type="radio" name="effective" value="end_of_period" checked style="width:auto;margin-right:0.4rem;">
          At the end of the paid period${periodEnd !== '—' ? ` (${escapeHtml(periodEnd)})` : ''} &mdash; the customer keeps what they paid for; no further charge.</label>
        <label style="color:#d1d5db;font-size:0.95rem;margin-top:0.5rem;"><input type="radio" name="effective" value="immediately" style="width:auto;margin-right:0.4rem;">
          Now &mdash; access ends today. The stack refunds nothing by itself; a refund is done at the provider.</label>
      </div>
      <p class="text-muted text-sm">${provider} A cancellation at the end of the period can be withdrawn until then.</p>`;
  } else if (action === 'revert-cancel') {
    body = `
      <p>Withdraw the scheduled cancellation of the <strong>${tier}</strong> plan of <strong>${email}</strong> in <strong>${app}</strong>.</p>
      <p class="text-muted text-sm">The plan renews${periodEnd !== '—' ? ` on ${escapeHtml(periodEnd)}` : ''} as it did before the cancellation. ${provider}</p>`;
  } else if (action === 'pause') {
    body = `
      <p>Pause the <strong>${tier}</strong> plan of <strong>${email}</strong> in <strong>${app}</strong>.</p>
      <p class="text-muted text-sm">Collection stops: the provider raises no invoice while the plan is paused and the row reads <em>paused</em>. Nothing is cancelled &mdash; resume brings it back. ${provider}</p>`;
  } else {
    body = `
      <p>Resume the <strong>${tier}</strong> plan of <strong>${email}</strong> in <strong>${app}</strong>.</p>
      <p class="text-muted text-sm">Collection starts again with the next invoice the provider was going to raise. ${provider}</p>`;
  }

  return `
    ${flash}
    <div class="section" style="max-width:640px;">
      <h1 data-testid="sub-action-title">${escapeHtml(def.title)}</h1>
      <p class="text-muted"><a href="/users/${escapeHtml(user.userId)}">&larr; Back to ${email}</a></p>
      <div class="card">
        <form method="POST" action="/users/${escapeHtml(user.userId)}/subscription/${escapeHtml(appId)}/${action}">
          ${body}
          <div style="display:flex;gap:0.75rem;margin-top:1rem;">
            <button type="submit" class="btn ${def.cls === 'btn-outline' ? 'btn-primary' : def.cls}" data-testid="sub-action-confirm">${escapeHtml(def.label)}</button>
            <a class="btn btn-outline" href="/users/${escapeHtml(user.userId)}">Do nothing</a>
          </div>
        </form>
      </div>
    </div>`;
}

/**
 * The operator's plan control, per app: every tier the app declared --
 * priced or not -- the billing cycle, and, for a move onto a tier nobody
 * pays for, when the customer's provider subscription ends.
 */
function tierChangeForm(entry, tiers, currentTier, currentCycle) {
  if (tiers.length === 0) return '<span class="text-muted text-sm">no catalogue</span>';
  const options = tiers.map((t) => {
    const label = `${t.label}${t.priced ? '' : ' (no price)'}`;
    return `<option value="${escapeHtml(t.key)}"${t.key === currentTier ? ' selected' : ''}>${escapeHtml(label)}</option>`;
  }).join('');
  return `
    <form method="POST" action="/users/${escapeHtml(entry.userId)}/tier" data-testid="user-change-tier" style="display:flex;gap:0.3rem;align-items:center;flex-wrap:wrap;">
      <input type="hidden" name="appId" value="${escapeHtml(entry.appId)}">
      <select name="tier" title="Plan">${options}</select>
      <select name="billing_cycle" title="Billing cycle">
        <option value="monthly"${currentCycle === 'monthly' ? ' selected' : ''}>monthly</option>
        <option value="yearly"${currentCycle === 'yearly' ? ' selected' : ''}>yearly</option>
      </select>
      <select name="effective" title="For a tier without a price: when the paid subscription ends">
        <option value="end_of_period">paid period runs out</option>
        <option value="immediately">end now</option>
      </select>
      <button type="submit" class="btn btn-sm btn-outline">Change</button>
    </form>`;
}

/**
 * One person, everywhere they exist on the stack.
 *
 * The expensive half of the whole feature lives here and only here: one
 * subscription and one licence read PER APP THE USER IS IN — usually one or
 * two, never the size of the realm — issued together, plus a single consent
 * read that is already user-scoped rather than per-app.
 */
function userDetailPage({ user, apps, perApp, consents, consentsCard, accountConsoleUrl, flash, suspensionProtected }) {
  const appNames = new Map(apps.map((a) => [a.appId, a.displayName || a.appId]));
  // Each app's declared catalogue, priced tiers and priceless ones alike, so
  // the operator can move a customer onto any plan the app has.
  const tiersByApp = new Map(apps.map((a) => [
    a.appId,
    ((a.config && a.config.billing && a.config.billing.tiers) || []).map((t) => ({
      key: t.key,
      label: (t.displayName && (t.displayName.en || Object.values(t.displayName)[0])) || t.key,
      priced: Boolean(t.monthlyPrice || t.annualPrice),
    })),
  ]));
  const name = ((user.firstName || '') + ' ' + (user.lastName || '')).trim();
  const reg = user.registration || {};

  const appTable =
    perApp.length > 0
      ? `<table data-testid="user-apps">
          <thead>
            <tr><th>App</th><th>Tier</th><th>Status</th><th>Renews</th><th>Licence</th><th>Change plan</th><th>Subscription</th><th></th></tr>
          </thead>
          <tbody>${perApp.map((e) => appRow(e, appNames, tiersByApp)).join('')}</tbody>
        </table>`
      : `<p class="text-muted">
           This account belongs to no app yet. It exists on the stack &mdash; it has an identity
           and may have accepted the platform terms &mdash; but it has never completed a sign-in
           to an application, so nothing has stamped an <code>app_access_*</code> marker on it.
         </p>`;

  // The GDPR routes are addressed through one app the person is in -- the
  // path needs one -- and act on EVERY app they belong to: platform-api
  // fans the export and the erasure out across the memberships, then erases
  // the billing rows and the consents, then the identity.
  const gdprAppOptions = perApp
    .map((e) => `<option value="${escapeHtml(e.appId)}">${escapeHtml(appNames.get(e.appId) || e.appId)}</option>`)
    .join('');

  const action = (path) => `/users/${escapeHtml(user.userId)}/${path}`;

  return `
    ${flash}
    ${suspensionBanner(user)}
    <div class="section">
      <h1 data-testid="user-email">${escapeHtml(user.email || 'User')}</h1>
      <p class="text-muted">
        ${escapeHtml(name || 'no name on file')} &mdash;
        ID: <code style="font-size:0.8rem;color:#6b7280;">${escapeHtml(user.userId)}</code>
      </p>
      <a href="/users" class="btn btn-sm btn-outline">&larr; Back to Users</a>
    </div>

    <div class="grid-2 section">
      <div class="card">
        <h3>Account</h3>
        <table>
          <tr><td style="color:#6b7280;width:130px;">Status</td><td data-testid="user-status">${statusBadge(user)}</td></tr>
          <tr><td style="color:#6b7280;">Email verified</td><td>${user.emailVerified ? 'yes' : 'no'}</td></tr>
          <tr><td style="color:#6b7280;">Registered</td><td>${escapeHtml(when(user.createdAt, true))}</td></tr>
          <tr><td style="color:#6b7280;">Sessions</td><td data-testid="user-sessions">${user.sessions === null || user.sessions === undefined ? '<span class="text-muted">unknown</span>' : user.sessions}</td></tr>
        </table>
      </div>
      <div class="card">
        <h3>How they registered</h3>
        <p data-testid="user-registration">${registrationCell(reg)}</p>
        <p class="text-sm" style="color:#9ca3af;">
          ${
            reg.method === 'identity-provider'
              ? `Signed up through ${escapeHtml((reg.providers || []).join(', '))}. The stack holds no password for this account &mdash; a reset would do nothing.`
              : reg.method === 'password'
                ? 'A local password on this realm. There is no identity-provider link on the account.'
                : 'The identity-provider links for this account could not be read just now, so this is not an answer &mdash; try again in a moment.'
          }
        </p>
      </div>
    </div>

    <div class="section">
      <h2>Apps, subscriptions and licences</h2>
      <div class="card" style="overflow-x:auto;">${appTable}</div>
    </div>

    <div class="section">
      <h2>Consent</h2>
      <div class="card" data-testid="user-consents">${consentsCard(consents)}</div>
    </div>

    <div class="section">
      <h2>Management</h2>
      <div class="grid-3">
        ${suspensionCard({ user, actionBase: `/users/${user.userId}`, protectedNote: suspensionProtected })}

        <div class="card">
          <h3 style="color:#60a5fa;">Password reset</h3>
          <p class="text-muted text-sm">
            Mails the user a reset link (Keycloak's own UPDATE_PASSWORD action). It sets no
            password here and shows nobody one.
          </p>
          <form method="POST" action="${action('reset-password')}">
            <button type="submit" class="btn btn-sm btn-primary btn-block" data-testid="user-reset-password">Send reset email</button>
          </form>
        </div>

        <div class="card">
          <h3 style="color:#60a5fa;">Email verification</h3>
          <p class="text-muted text-sm">
            Re-sends the VERIFY_EMAIL action mail. Useful when the first one never arrived.
          </p>
          <form method="POST" action="${action('verify-email')}">
            <button type="submit" class="btn btn-sm btn-primary btn-block" data-testid="user-verify-email">Resend verification</button>
          </form>
        </div>
      </div>

      <div class="grid-2 mt">
        <div class="card">
          <h3 style="color:#fcd34d;">End all sessions</h3>
          <p class="text-muted text-sm">
            Signs the account out everywhere on the stack &mdash; single sign-on included, which
            is the half an app's own logout cannot reach.
          </p>
          <form method="POST" action="${action('logout')}">
            <button type="submit" class="btn btn-sm btn-warning btn-block" data-testid="user-logout">End sessions</button>
          </form>
        </div>
        <div class="card">
          <h3>Account console</h3>
          <p class="text-muted text-sm">
            What the user sees of their own account &mdash; devices, linked providers, MFA. The
            operator cannot act on their behalf here; this is the surface, for reference.
          </p>
          <a class="btn btn-sm btn-outline btn-block" href="${escapeHtml(accountConsoleUrl)}" target="_blank" rel="noopener">Open account console</a>
        </div>
      </div>
    </div>

    <div class="section">
      <h2>GDPR</h2>
      ${
        perApp.length === 0
          ? `<div class="card"><p class="text-muted">
               Export and erasure are addressed through an app the person is in, and this account
               is in none: there is no app data, no billing row and no per-app consent to act on.
               The person can delete the identity itself from their own account page.
             </p></div>`
          : `<div class="grid-2">
              <div class="card">
                <h3 style="color:#60a5fa;">Export data (Art. 20)</h3>
                <p class="text-muted text-sm">Identity, every app's data, billing and every consent, as JSON. The app chosen is only the address.</p>
                <form method="POST" action="${action('gdpr-export')}">
                  <div class="form-group"><label>App</label><select name="appId" required>${gdprAppOptions}</select></div>
                  <button type="submit" class="btn btn-sm btn-primary btn-block">Export</button>
                </form>
              </div>
              <div class="card">
                <h3 style="color:#fca5a5;">Erase (Art. 17)</h3>
                <p class="text-muted text-sm">Calls every app's deleteUserUrl, cancels live subscriptions and clears the PayGate rows, erases the consents, then removes the identity. Cannot be undone.</p>
                <form method="POST" action="${action('gdpr-delete')}" onsubmit="return confirm('PERMANENTLY DELETE this user and all their data for the selected app?\\n\\nThis action CANNOT be undone.');">
                  <div class="form-group"><label>App</label><select name="appId" required>${gdprAppOptions}</select></div>
                  ${deleteSuspendedField(user)}
                  <button type="submit" class="btn btn-sm btn-danger btn-block">Erase</button>
                </form>
              </div>
            </div>`
      }
    </div>`;
}

module.exports = {
  userDirectoryPage,
  userDetailPage,
  subscriptionActionPage,
  subscriptionActionsFor,
  SUBSCRIPTION_ACTIONS,
};
