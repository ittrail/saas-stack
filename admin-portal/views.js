// Split out of server.js, which had grown past 2000 lines. The sections were
// already marked there; this module is one of them, moved verbatim.

const { BRAND_NAME, BRAND_URL, BRAND_LEGAL_NAME, ACCOUNT_CONSOLE_URL, LEGAL_URLS } = require('./config');
const { escapeHtml, webLink } = require('./util');

// ── HTML Templates ──────────────────────────────────────────────────────────
const CSS = `
* { margin: 0; padding: 0; box-sizing: border-box; }
body { font-family: 'Source Sans Pro', -apple-system, BlinkMacSystemFont, sans-serif; background: #1b1f22; color: #d1d5db; min-height: 100vh; }
a { color: #818cf8; text-decoration: none; }
a:hover { color: #a5b4fc; }

nav { display: flex; justify-content: space-between; align-items: center; padding: 0.875rem 2rem; background: #16191c; border-bottom: 1px solid #2a2e33; }
.nav-brand { font-size: 1.2rem; font-weight: 700; color: #fff; letter-spacing: 0.5px; }
.nav-links { display: flex; gap: 1.25rem; align-items: center; }
.nav-links a { color: #9ca3af; font-size: 0.9rem; transition: color 0.2s; }
.nav-links a:hover { color: #fff; }

main { max-width: 960px; margin: 2rem auto; padding: 0 1.5rem; }
h1 { font-size: 2rem; font-weight: 700; color: #fff; margin-bottom: 0.5rem; }
h2 { font-size: 1.4rem; font-weight: 600; color: #fff; margin-bottom: 0.75rem; }
h3 { font-size: 1.1rem; font-weight: 600; color: #fff; margin-bottom: 0.5rem; }
p { line-height: 1.6; margin-bottom: 1rem; }

.hero { text-align: center; padding: 5rem 1rem 3rem; }
.hero h1 { font-size: 2.75rem; margin-bottom: 0.75rem; }
.hero p { font-size: 1.1rem; max-width: 550px; margin: 0 auto 2rem; color: #9ca3af; }

.btn { display: inline-block; padding: 0.7rem 1.4rem; border-radius: 6px; font-size: 0.9rem; font-weight: 600; cursor: pointer; border: none; transition: all 0.2s; text-align: center; color: #fff; }
.btn-primary { background: #4F46E5; color: #fff; }
.btn-primary:hover { background: #4338CA; color: #fff; }
.btn-outline { background: transparent; color: #e5e7eb; border: 1px solid #3a3f44; }
.btn-outline:hover { border-color: #4F46E5; color: #4F46E5; }
.btn-sm { padding: 0.5rem 1rem; font-size: 0.85rem; }
.btn-danger { background: #DC2626; color: #fff; }
.btn-danger:hover { background: #B91C1C; }
.btn-success { background: #059669; color: #fff; }
.btn-success:hover { background: #047857; }
.btn-warning { background: #D97706; color: #fff; }
.btn-warning:hover { background: #B45309; }
.btn-block { display: block; width: 100%; }

.card { background: #2a2e33; border: 1px solid #3a3f44; border-radius: 8px; padding: 1.5rem; margin-bottom: 1rem; }
.grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 1rem; }
.grid-3 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 1.25rem; }
@media (max-width: 768px) { .grid-2, .grid-3 { grid-template-columns: 1fr; } }

.stat-value { font-size: 2rem; font-weight: 700; color: #fff; }
.stat-label { font-size: 0.8rem; color: #6b7280; text-transform: uppercase; letter-spacing: 1px; margin-top: 0.25rem; }

.badge { display: inline-block; padding: 0.2rem 0.6rem; border-radius: 99px; font-size: 0.7rem; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; vertical-align: middle; margin-left: 0.5rem; }
.badge-free { background: #374151; color: #9ca3af; }
.badge-active { background: #064e3b; color: #34d399; }
.badge-current { background: #1e3a5f; color: #60a5fa; }
.badge-admin { background: #7f1d1d; color: #fca5a5; }
.badge-annual { background: #3b0764; color: #c084fc; }
.badge-suspended { background: #dc2626; color: #fff; }
.badge-pending { background: #422006; color: #fcd34d; }

.alert { padding: 1rem 1.25rem; border-radius: 8px; margin-bottom: 1.25rem; font-size: 0.9rem; line-height: 1.5; }
.alert-info { background: #172554; border: 1px solid #1e40af; color: #93c5fd; }
.alert-success { background: #052e16; border: 1px solid #16a34a; color: #86efac; }
.alert-warning { background: #422006; border: 1px solid #d97706; color: #fcd34d; }
.alert-error { background: #450a0a; border: 1px solid #dc2626; color: #fca5a5; }

.section { margin-bottom: 2.5rem; }
.mb { margin-bottom: 1rem; }
.mt { margin-top: 1rem; }
.text-muted { color: #6b7280; }
.text-center { text-align: center; }
.text-sm { font-size: 0.85rem; }

table { width: 100%; border-collapse: collapse; }
th { text-align: left; padding: 0.6rem 0.75rem; font-size: 0.75rem; color: #6b7280; text-transform: uppercase; letter-spacing: 0.5px; border-bottom: 1px solid #3a3f44; }
td { padding: 0.6rem 0.75rem; border-bottom: 1px solid #2a2e33; font-size: 0.9rem; }

footer { text-align: center; padding: 2rem; color: #4b5563; font-size: 0.8rem; border-top: 1px solid #2a2e33; margin-top: 3rem; line-height: 1.8; }
footer .legal-links a { color: #6b7280; }
footer .legal-links a:hover { color: #d1d5db; }
footer .legal-sep { margin: 0 0.4rem; color: #374151; }

/* The legal pages: a readable column of prose in the portal's own chrome. */
.legal { max-width: 46rem; margin: 0 auto; }
.legal h1 { font-size: 1.9rem; margin: 0.5rem 0 1.25rem; }
.legal h2 { font-size: 1.25rem; margin: 2rem 0 0.6rem; }
.legal h3 { font-size: 1.02rem; margin: 1.4rem 0 0.4rem; color: #e5e7eb; }
.legal p, .legal li { color: #c7cbd1; line-height: 1.7; }
.legal ul, .legal ol { margin: 0 0 1rem 1.4rem; }
.legal li { margin-bottom: 0.3rem; }
.legal a { text-decoration: underline; text-underline-offset: 2px; word-break: break-word; }
.legal code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9em; background: #16191c; padding: 0.05rem 0.3rem; border-radius: 4px; }
.legal hr { border: 0; border-top: 1px solid #2a2e33; margin: 2rem 0; }
.legal blockquote { border-left: 3px solid #3a3f44; margin: 1rem 0; padding: 0.5rem 1rem; color: #9ca3af; }
.legal-toolbar { display: flex; justify-content: space-between; gap: 1rem; flex-wrap: wrap; margin-bottom: 1.5rem; }
.legal-toolbar a { color: #9ca3af; }
.legal-toolbar a:hover { color: #fff; }
.legal-template-note { font-size: 0.85rem; }

.form-group { margin-bottom: 1rem; }
.form-group label { display: block; font-size: 0.85rem; color: #9ca3af; margin-bottom: 0.3rem; }
.form-group select, .form-group input, .form-group textarea { width: 100%; padding: 0.5rem 0.75rem; background: #1b1f22; border: 1px solid #3a3f44; border-radius: 6px; color: #fff; font-size: 0.9rem; }
.form-group select:focus, .form-group input:focus, .form-group textarea:focus { outline: none; border-color: #4F46E5; }
.form-group textarea { resize: vertical; min-height: 60px; }
`;

/**
 * The navigation bar.
 *
 * A signed-in ordinary user used to get a bar with the brand name in it and
 * NOTHING ELSE — no account, no home, not even a way to log out. They could
 * reach the hub only by typing the URL and could not sign out at all without
 * clearing a cookie. That is the whole reason the account console looked
 * missing: it was there, at /realms/<realm>/account, with no link to it
 * anywhere in the product.
 *
 * Account goes to Keycloak's console (ACCOUNT_CONSOLE_URL), which is on this
 * same hostname, so it reads as one product rather than a redirect somewhere
 * else. Admins get the same link — an admin has a password to change too.
 */
function layout(title, content, user, options = {}) {
  const brand = escapeHtml(BRAND_NAME);
  const lang = /^[a-z]{2}(-[A-Za-z]{2,4})?$/.test(options.lang || '') ? options.lang : 'en';
  // Two doors: the console (Keycloak: password, devices, providers) and the
  // stack's own page (every app, a copy of the data, deletion).
  const accountLink = `<a href="/account">Your account</a><a href="${escapeHtml(ACCOUNT_CONSOLE_URL)}">Security</a>`;
  const logoutLink = `<a href="/auth/logout" class="btn btn-sm btn-outline">Logout</a>`;

  let nav;
  if (user && user.isSuperAdmin) {
    nav = `
    <nav>
      <div class="nav-brand">${brand} <span class="badge badge-admin">ADMIN</span></div>
      <div class="nav-links">
        <a href="/dashboard">Dashboard</a>
        <a href="/apps">Apps</a>
        <a href="/users">Users</a>
        <a href="/subscriptions">Subscriptions</a>
        <a href="/transactions">Transactions</a>
        <a href="/settings">Settings</a>
        ${accountLink}
        ${logoutLink}
      </div>
    </nav>`;
  } else if (user) {
    nav = `
    <nav>
      <div class="nav-brand">${brand}</div>
      <div class="nav-links">
        <a href="/">Apps</a>
        ${accountLink}
        ${logoutLink}
      </div>
    </nav>`;
  } else {
    nav = `
    <nav>
      <div class="nav-brand">${brand}</div>
      <div class="nav-links">
        <a href="/auth/login" class="btn btn-sm btn-outline">Login</a>
      </div>
    </nav>`;
  }

  return `<!DOCTYPE html>
<html lang="${escapeHtml(lang)}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} - ${brand}</title>
<style>${CSS}</style>
</head><body>
${nav}
<main>${content}</main>
${legalFooter()}
</body></html>`;
}

/**
 * The footer of every portal page: who operates the stack, and the links an
 * EU service provider has to offer on every page — the imprint, the privacy
 * notice and the terms. The name is BRAND_LEGAL_NAME (the entity), not
 * BRAND_NAME (the product); the URLs are LEGAL_URLS, which default to this
 * portal's own /legal pages.
 */
function legalFooter() {
  const powered = BRAND_URL
    ? `Powered by <a href="${escapeHtml(BRAND_URL)}">${escapeHtml(BRAND_NAME)}</a>`
    : `Powered by ${escapeHtml(BRAND_NAME)}`;
  const operator = BRAND_LEGAL_NAME ? `<span class="legal-operator">${escapeHtml(BRAND_LEGAL_NAME)}</span>` : '';
  const links = [
    ['Legal notice', LEGAL_URLS.imprint],
    ['Privacy', LEGAL_URLS.privacy],
    ['Terms', LEGAL_URLS.terms],
  ]
    .filter(([, url]) => url)
    .map(([label, url]) => `<a href="${escapeHtml(url)}">${label}</a>`)
    .join('<span class="legal-sep">&middot;</span>');
  return `<footer>
  <div>${powered}${operator ? `<span class="legal-sep">&middot;</span>${operator}` : ''}</div>
  <div class="legal-links" data-testid="legal-links">${links}</div>
</footer>`;
}

/**
 * The message after an action (`req.session.flash`). It is TEXT, and this is
 * the one place that escapes it: a message often repeats what an app or
 * another service answered. A line break in it is a line break on the page.
 */
function renderFlash(flash) {
  if (!flash) return '';
  const lines = String(flash.message).split('\n').map(escapeHtml);
  return `<div class="alert alert-${escapeHtml(flash.type)}">${lines.join('<br>')}</div>`;
}

/**
 * What an app's mail settings are, and WHICH server its mail leaves through.
 *
 * The password is deliberately absent and cannot be shown: the platform API
 * redacts it before this page ever sees the record. An operator needs the host
 * and the from-address to debug a delivery problem; the credential itself is
 * of no use on a screen and every use to somebody reading over a shoulder.
 */
function appMailCard(email) {
  if (!email) {
    return `
      <p class="text-sm" style="color:#9ca3af;">
        No per-app mail settings. This app uses the stack's templates, sender name and relay.
      </p>`;
  }

  const smtp = email.smtp;
  const row = (label, value) =>
    `<tr><td style="color:#6b7280;width:170px;">${escapeHtml(label)}</td><td style="color:#fff;">${value}</td></tr>`;
  const text = (v) =>
    v === undefined || v === null || v === ''
      ? '<span class="text-muted">Not set</span>'
      : `<code style="font-size:0.85rem;">${escapeHtml(String(v))}</code>`;

  const overridden = Object.keys(email.templates || {});

  const transport = smtp
    ? `
      ${row('Transport', '<span class="badge badge-active">This app\'s own server</span>')}
      ${row('Host', text(smtp.host))}
      ${row('Port', text(smtp.port))}
      ${row('TLS', smtp.secure ? '<code style="font-size:0.85rem;">implicit (465)</code>' : '<code style="font-size:0.85rem;">STARTTLS when offered</code>')}
      ${row('Username', text(smtp.user))}
      ${row('Password', smtp.password ? '<span class="badge badge-active">Stored, encrypted</span>' : '<span class="badge badge-free">None</span>')}
      ${row('From address', text(smtp.from))}
      ${row('From name', text(smtp.fromName || email.fromName))}`
    : `
      ${row('Transport', '<span class="badge badge-free">The stack\'s relay</span>')}
      ${row('From address', '<span class="text-muted">The stack\'s MAIL_FROM</span>')}
      ${row('From name', text(email.fromName))}`;

  const note = smtp
    ? `<p class="text-sm" style="color:#6b7280;margin-top:1rem;">
         This app's mail is submitted through its own server, so it aligns with its own
         SPF, DKIM and DMARC records. If that server refuses a message the mail is
         <strong>not</strong> re-sent through the stack's relay — that would send from this
         app's address through a server not authorised for its domain. Keycloak's own mail
         (password reset, email verification) still comes from the stack either way.
       </p>`
    : '';

  return `
    <table>
      ${transport}
      ${row('Reply-To', text(email.replyTo))}
      ${row('Brand name', text(email.brandName))}
      ${row('Support email', text(email.supportEmail))}
      ${row(
        'Overridden templates',
        overridden.length
          ? overridden.map((k) => `<code style="font-size:0.85rem;">${escapeHtml(k)}</code>`).join(' ')
          : '<span class="text-muted">None — all from the stack defaults</span>',
      )}
    </table>
    ${note}`;
}

// What an operator needs to see without opening the Keycloak console: whether
// the app is an MCP server at all, which resource its tokens are bound to,
// which scopes a client may ask for, and whether strangers can register.
function mcpCard(appId, mcp) {
  if (!mcp) {
    return `
      <p class="text-sm" style="color:#9ca3af;margin-bottom:0.75rem;">
        This app is not a Model Context Protocol server. Add an <code>mcp</code> block
        when onboarding, or POST one to
        <code>/internal/tenants/${escapeHtml(appId)}/mcp</code> on the auth gateway.
      </p>`;
  }

  const dcrOn = mcp.dcr && mcp.dcr.enabled;
  const scopes = (mcp.scopes || [])
    .map((sc) => `<code style="font-size:0.85rem;">${escapeHtml(sc.name)}</code>`)
    .join(' ');

  return `
    <table>
      <tr>
        <td style="color:#6b7280;width:200px;">Resource</td>
        <td style="color:#fff;"><code style="font-size:0.85rem;">${escapeHtml(mcp.resourceUrl || '')}</code></td>
      </tr>
      <tr>
        <td style="color:#6b7280;">Scopes</td>
        <td style="color:#fff;">${scopes || '<span class="text-muted">none</span>'}</td>
      </tr>
      <tr>
        <td style="color:#6b7280;">Dynamic client registration</td>
        <td>
          <span class="badge ${dcrOn ? 'badge-active' : 'badge-free'}">${dcrOn ? 'Open' : 'Closed'}</span>
          ${dcrOn && mcp.dcr.maxClients ? `<span class="text-sm" style="color:#9ca3af;">&nbsp;max ${Number(mcp.dcr.maxClients)}</span>` : ''}
        </td>
      </tr>
    </table>
    <div style="margin-top:1rem;padding-top:1rem;border-top:1px solid #3a3f44;display:flex;gap:0.5rem;align-items:center;">
      <form method="POST" action="/apps/${escapeHtml(appId)}/mcp/${dcrOn ? 'revoke' : 'enable'}">
        <button type="submit" class="btn btn-sm ${dcrOn ? 'btn-warning' : 'btn-success'}">
          ${dcrOn ? 'Revoke MCP authorization' : 'Enable MCP authorization'}
        </button>
      </form>
      <span class="text-sm" style="color:#9ca3af;">
        ${dcrOn
          ? 'Revoking deletes the scopes, so no client can obtain a token for this resource any more, and closes registration.'
          : 'Enabling registers the scopes and opens anonymous registration under policy.'}
      </span>
    </div>
    <p class="text-sm" style="color:#6b7280;margin-top:0.75rem;">
      Keycloak does not mark dynamically registered clients in a queryable way, so
      they cannot be counted here. Revocation does not depend on identifying them:
      removing the scopes withdraws the audience from every token, existing ones
      included, within one access-token lifetime.
    </p>`;
}

// The values an operator has to carry OUT of the stack: the licence roots'
// public halves, which get baked into every app's build so a licence verifies
// offline. Ship the whole LIST — that is what makes rotating a root free later,
// because every binary already trusts the one you switch to.
//
// Private halves never appear here. The export action hands out the ENCRYPTED
// envelope and only after the licence root password has been typed again.
function licenseRootsCard(roots, error, keyAccess) {
  if (error) {
    return `
      <div class="card">
        <div class="alert alert-warning" style="margin-bottom:0;">
          Could not read the licence roots: ${escapeHtml(error)}
        </div>
      </div>`;
  }

  const list = Array.isArray(roots) ? roots : [];
  const envRoot = list.find(r => r.source === 'env');
  const trusted = list.filter(r => !r.revoked_at);

  const rows = list.map(root => {
    const isEnv = root.source === 'env';
    const revoked = Boolean(root.revoked_at);
    const active = root.active === true;
    // Whether it signs RIGHT NOW, which for an operator-supplied root is not
    // the same question as `active` — the env var wins over the column. The
    // API resolves it; `active` is the fallback for an older platform-api that
    // does not send the field.
    const signs = root.signing === undefined ? active : root.signing === true;

    let badge;
    if (revoked) badge = '<span class="badge badge-admin">Revoked for signing</span>';
    else if (isEnv && signs) badge = '<span class="badge badge-active">Operator env — signs</span>';
    else if (isEnv) badge = '<span class="badge badge-current">Operator env</span>';
    else if (signs) badge = '<span class="badge badge-active">Active — signs</span>';
    else badge = '<span class="badge badge-free">Trusted</span>';

    const actions = [];
    if (!isEnv && !revoked && !active && root.has_stored_key) {
      actions.push(`
        <form method="POST" action="/settings/license-roots/${escapeHtml(root.root_id)}/activate" style="display:inline;"
              onsubmit="return confirm('Sign every new licence with this root from now on? Licences already issued keep working.');">
          <button type="submit" class="btn btn-sm btn-success">Activate</button>
        </form>`);
    }
    // NOT `!active`: an operator-supplied root is never marked active and the
    // button was therefore offered for it — the one root revocation cannot
    // touch, because LICENSE_ROOT_PRIVATE_KEY is read from the environment on
    // every call and outranks anything recorded here. Clicking it used to
    // write `revoked_at`, badge the root "Revoked for signing", and change
    // nothing whatsoever about what signed the next licence. platform-api now
    // refuses the call; the button goes with it, and the reason is on screen.
    if (!revoked && !signs) {
      actions.push(`
        <form method="POST" action="/settings/license-roots/${escapeHtml(root.root_id)}/revoke" style="display:inline;"
              onsubmit="return confirm('Stop this root signing new licences? Licences ALREADY signed by it are not affected and keep working — this is not a recall.');">
          <button type="submit" class="btn btn-sm btn-warning">Revoke</button>
        </form>`);
    }
    if (root.has_stored_key) {
      actions.push(`
        <a href="/settings/license-roots/${escapeHtml(root.root_id)}/export" class="btn btn-sm btn-outline">Export key</a>`);
    }
    actions.push(`
      <a href="/settings/license-root-public-key?root_id=${escapeHtml(root.root_id)}" class="btn btn-sm btn-outline" download>Public key</a>`);

    // WHERE THE OFF-DATABASE COPY WENT.
    //
    // `exported_to` is the path LICENSE_ROOT_EXPORT_DIR was written to when the
    // root was created, and it is the answer to "where is my backup?". It was
    // stored and served by the API and rendered by nothing, so the only way to
    // find it was to query platform_db by hand. A backup nobody can locate is
    // not a backup.
    //
    // Blank is NOT proof there is no file: writing it is best-effort and a
    // failure is logged and swallowed, so blank means "no path recorded" and
    // has to say so rather than implying anything about the disk.
    const exportCell = root.exported_to
      ? `<code style="font-size:0.75rem;color:#9ca3af;word-break:break-all;">${escapeHtml(root.exported_to)}</code>`
      : '<span style="color:#6b7280;">Not recorded</span>';

    // Created / activated / retired: when this root started signing and when it
    // stopped. Served by the API since roots shipped and shown nowhere.
    const dates = [`Created ${escapeHtml((root.created_at || '').slice(0, 10))}`];
    if (root.activated_at) dates.push(`Activated ${escapeHtml(String(root.activated_at).slice(0, 10))}`);
    if (root.retired_at) dates.push(`Retired ${escapeHtml(String(root.retired_at).slice(0, 10))}`);
    if (root.revoked_at) dates.push(`Revoked ${escapeHtml(String(root.revoked_at).slice(0, 10))}`);

    return `
      <tr>
        <td style="color:#fff;">${escapeHtml(root.label || '—')}</td>
        <td style="word-break:break-all;"><code style="font-size:0.78rem;color:#9ca3af;">${escapeHtml(root.public_key)}</code></td>
        <td style="white-space:nowrap;">${badge}</td>
        <td style="color:#6b7280;font-size:0.8rem;">${dates.join('<br>')}</td>
        <td style="font-size:0.8rem;">${exportCell}</td>
        <td style="white-space:nowrap;"><div style="display:flex;gap:0.4rem;align-items:center;">${actions.join('')}</div></td>
      </tr>`;
  }).join('');

  // THE FAILURE THAT USED TO SHOW AS "No roots yet."
  //
  // Change LICENSE_ROOT_PASSWORD and every root and every app signing key
  // becomes unopenable — but the rows are public material, so listing them
  // still works, platform-api still answers 200, and this card rendered
  // normally. An operator's first sign of trouble was a 503 at a customer's
  // checkout. platform-api now reports whether the sealed halves actually
  // open, and it is the first thing on this card when they do not.
  let accessBanner = '';
  if (keyAccess && keyAccess.status === 'unreadable') {
    accessBanner = `
      <div class="alert alert-error" style="margin-bottom:1rem;">
        <strong>The licence signing keys cannot be opened.</strong><br>
        ${escapeHtml(keyAccess.message || 'The configured password does not open the stored roots.')}
        <br><br>
        No licence can be issued or renewed until the password that sealed these keys is put
        back. There is no way to re-key them without it — a password that cannot open them
        cannot re-seal them either.
      </div>`;
  } else if (keyAccess && keyAccess.status === 'not_configured') {
    accessBanner = `
      <div class="alert alert-warning" style="margin-bottom:1rem;">
        <strong>Licensing is not configured.</strong>
        ${escapeHtml(keyAccess.message || '')}
      </div>`;
  }

  return `
    <div class="card">
      ${accessBanner}
      <table>
        <thead><tr><th>Root</th><th>Public key (base64)</th><th>Status</th><th>Lifecycle</th><th>Exported to</th><th>Actions</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="6" class="text-muted">No roots yet.</td></tr>'}</tbody>
      </table>

      <div style="margin-top:1rem;padding-top:1rem;border-top:1px solid #3a3f44;display:flex;gap:0.75rem;align-items:center;flex-wrap:wrap;">
        <a href="/settings/license-root-public-key" class="btn btn-sm btn-primary" download>Download all trusted public keys</a>
        <form method="POST" action="/settings/license-roots" style="display:inline-flex;gap:0.4rem;align-items:center;">
          <!--
            A TEXT FIELD, not a hidden empty one. The API takes an optional
            label and the roots table has a column for it, but this form used to
            post the empty string, so every root created from here rendered as
            an em dash forever and the only way to name one was to call the API
            by hand. Blank is still allowed -- the label is optional -- it just
            is no longer forced.
          -->
          <input type="text" name="label" maxlength="100" placeholder="Label (optional), e.g. 2026 root"
                 style="font-size:0.85rem;padding:0.3rem 0.5rem;width:16rem;">
          <button type="submit" class="btn btn-sm btn-outline">Create another root</button>
        </form>
        <span class="text-sm" style="color:#9ca3af;">
          ${trusted.length} trusted root${trusted.length === 1 ? '' : 's'}. Bake the whole
          list into each app's build, not just the active one — that is what lets a root be
          replaced later without rebuilding and redistributing every binary.
        </span>
      </div>

      <div class="alert alert-warning" style="margin-top:1rem;">
        <strong>Revoking is an issuing control, not a recall.</strong> It stops a root
        signing new licences. Licences <em>already</em> signed by it keep working, and
        nothing can change that: they are verified offline against the root list baked into
        a shipped binary, and there is nowhere to send a revocation. To stop a customer
        using the software you have to stop reissuing their licence and wait for it to
        expire.
      </div>

      <p class="text-sm" style="color:#6b7280;margin-top:0.75rem;">
        Private halves are sealed with <code>LICENSE_ROOT_PASSWORD</code> (scrypt →
        AES-256-GCM) and are never returned in the clear. <strong>Lose that password and
        every root is lost</strong>, and with it the ability to issue any licence a shipped
        binary will accept. Back it up somewhere other than the database backup.
        ${envRoot
          ? '<br>One root comes from <code>LICENSE_ROOT_PRIVATE_KEY</code>. While that variable is set it signs everything, and both activation and <em>revocation</em> here are refused — a column cannot outrank an environment variable, so recording a revocation would badge it revoked while it went on signing. Unset the variable and restart platform-api to manage it from here. Its private half is not in the database, so back up whatever holds that value.'
          : ''}
      </p>
    </div>`;
}

// Export re-prompts. Being logged into this portal is not authorisation to walk
// off with the key that mints every licence the stack will ever issue, so the
// licence root password is typed again and checked against the stored key.
function licenseRootExportForm(root, error) {
  return `
    <div class="section">
      <h1>Export a licence root key</h1>
      <p class="text-muted">${escapeHtml(root.label || root.root_id)}</p>
    </div>
    ${error ? `<div class="alert alert-error">${escapeHtml(error)}</div>` : ''}
    <div class="card">
      <table>
        <tr><td style="color:#6b7280;width:180px;">Root id</td><td style="color:#fff;"><code style="font-size:0.85rem;">${escapeHtml(root.root_id)}</code></td></tr>
        <tr><td style="color:#6b7280;">Public key</td><td style="color:#fff;word-break:break-all;"><code style="font-size:0.85rem;">${escapeHtml(root.public_key)}</code></td></tr>
      </table>
      <form method="POST" action="/settings/license-roots/${escapeHtml(root.root_id)}/export" style="margin-top:1rem;">
        <div class="form-group">
          <label>LICENSE_ROOT_PASSWORD</label>
          <input type="password" name="password" required autocomplete="off" placeholder="The password the roots were sealed with">
        </div>
        <button type="submit" class="btn btn-primary">Download encrypted private key</button>
        <a href="/settings" class="btn btn-outline">Cancel</a>
      </form>
      <p class="text-sm" style="color:#6b7280;margin-top:1rem;">
        The file you get back is still <strong>encrypted</strong> — the same envelope that
        is in the database. It opens only with this password, which is never written into
        the file and never returned by any endpoint. Store the two apart: together they are
        simply the signing key.
      </p>
    </div>`;
}

// ── Consent ─────────────────────────────────────────────────────────────────
//
// The two questions a Keycloak user attribute could never answer: WHICH
// DOCUMENT, at which version, and WHO has agreed to it. Both are rendered from
// platform-api's consent routes; nothing here reads Keycloak.

/**
 * What this app asks its users to accept, and how that has gone.
 *
 * An app declares a LIST — its terms, a processing agreement, a marketing
 * consent — so this renders one block per document IN THE ORDER THEY ARE
 * PRESENTED, after the platform's own, which is stack-owned and appears on
 * every app's gate whether the app declares anything or not.
 */
function appTermsCard(appId, declared, documents) {
  const list = Array.isArray(documents) ? documents : documents ? [documents] : [];

  if (list.length === 0) {
    return `
      <p class="text-sm" style="color:#9ca3af;">
        This app asks for no documents of its own, so its users accept the
        <strong>platform</strong> terms alone. To add some, declare a
        <code>consents</code> list — or the single-document <code>terms</code> shorthand — in the
        app's registration payload. There is no page for the app to build and nothing to switch
        on here.
      </p>`;
  }

  const row = (label, value) =>
    `<tr><td style="color:#6b7280;width:170px;">${escapeHtml(label)}</td><td style="color:#fff;">${value}</td></tr>`;
  const code = (v) => `<code style="font-size:0.85rem;">${escapeHtml(String(v))}</code>`;

  const blocks = list
    .map((document, i) => {
      const titles = Object.keys(document.title || {});
      if (!document.source) {
        return `
          <div class="alert alert-error">
            This app declares <strong>${escapeHtml(document.key || '?')}</strong> at version
            ${code(document.version || '?')}, but no such document is recorded. Its users are not
            being asked for it. Re-register the app.
          </div>`;
      }
      return `
        <h3 style="margin:${i === 0 ? '0' : '1.75rem'} 0 .5rem 0;font-size:0.95rem;color:#fff;">
          ${i + 1}. ${code(document.key)}
          ${document.required
            ? '<span class="badge badge-active">Required</span>'
            : '<span class="badge badge-free">Optional</span>'}
        </h3>
        <table>
          ${row('Version', code(document.version))}
          ${row('Document', webLink(document.url, document.url))}
          ${row('Declared by', document.source === 'app'
            ? '<span class="badge badge-active">The app itself</span>'
            : '<span class="badge badge-free">The stack default</span>')}
          ${row('First recorded', code(new Date(document.firstSeenAt).toISOString().slice(0, 19).replace('T', ' ')))}
          ${row('Headings', titles.length ? titles.map(code).join(' ') : '<span class="text-muted">None — the app\'s name is used</span>')}
          ${row('Accepted by', `<span class="badge badge-active">${document.acceptedCount} user${document.acceptedCount === 1 ? '' : 's'}</span>`)}
          ${row('Declined by', document.declinedCount
            ? `<span class="badge badge-warning">${document.declinedCount}</span>`
            : '<span class="text-muted">Nobody</span>')}
        </table>`;
    })
    .join('');

  return `${blocks}
    <p class="text-sm" style="color:#6b7280;margin-top:1rem;">
      Each document has its own key, its own version and its own record. A version is a promise:
      the text behind it never changes. Editing one without raising its version is refused at
      registration, because every consent already recorded names that version and would stop
      meaning what it said. Raising a version asks every user again — for that document only —
      and leaves all the older records exactly as they are. Dropping a document from the
      declaration stops it being asked and deletes nothing.
    </p>`;
}

/** Every consent one user has given — the audit view. */
function userConsentsCard(consents) {
  if (!consents || consents.length === 0) {
    return `
      <p class="text-sm" style="color:#9ca3af;">
        Nothing recorded. Either this account predates the consent gate and has not signed in
        since, or no terms are configured on this stack.
      </p>`;
  }

  const rows = consents
    .map((c) => {
      const when = new Date(c.acceptedAt).toISOString().slice(0, 19).replace('T', ' ');
      const scope = c.scope === 'platform'
        ? '<span class="badge badge-active">Platform</span>'
        : `<code style="font-size:0.85rem;">${escapeHtml(c.scope)}</code>`;
      // WHICH document, not only which app: an app asking for terms and a DPA
      // produces two rows that are otherwise identical.
      const key = `<code style="font-size:0.85rem;">${escapeHtml(c.documentKey || 'terms')}</code>`;
      const decision = c.decision === 'accepted'
        ? '<span class="badge badge-active">Accepted</span>'
        : '<span class="badge badge-warning">Declined</span>';
      const doc = c.document
        ? webLink(c.document.url, 'document')
        : '<span class="text-muted">—</span>';
      return `<tr>
        <td>${scope}</td>
        <td>${key}</td>
        <td><code style="font-size:0.85rem;">${escapeHtml(c.documentVersion)}</code></td>
        <td>${decision}</td>
        <td style="color:#9ca3af;">${escapeHtml(when)}</td>
        <td style="color:#9ca3af;">${escapeHtml(c.appId || '—')}</td>
        <td style="color:#9ca3af;">${escapeHtml(c.locale || '—')}</td>
        <td>${doc}</td>
      </tr>`;
    })
    .join('');

  return `
    <table>
      <thead><tr><th>Scope</th><th>Document</th><th>Version</th><th>Decision</th><th>When (UTC)</th><th>Asked by</th><th>Language</th><th></th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <p class="text-sm" style="color:#6b7280;margin-top:1rem;">
      Append-only. A newer version does not replace an older record — what this person accepted,
      and when, stays answerable for every version they have ever seen. Erasing the account
      deletes these rows and keeps only an anonymous count that names no user, no app and no time
      of day.
    </p>`;
}

module.exports = {
  CSS,
  layout,
  renderFlash,
  mcpCard,
  appMailCard,
  appTermsCard,
  userConsentsCard,
  licenseRootsCard,
  licenseRootExportForm,
};
