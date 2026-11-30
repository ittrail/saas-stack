// ── Adding an app, and its API keys ─────────────────────────────────────────
//
// docs/onboarding.md. The operator names an app
// on /apps and gets its key; the app registers itself with that key, and until
// it has, it is PENDING: a row and a key, no OIDC client, no billing. paygate
// and the gateway refuse the key of an app that is not active, so the key is a
// registration ticket and nothing more until it is used.
//
// A raw key is shown exactly once, in the response to the POST that made it,
// with `Cache-Control: no-store`. It never passes through the session (which
// a redirect-then-render would need), so it is stored nowhere but in the app.
//
// Every action that takes something away — revoking a key, deleting a pending
// app — goes through a server-rendered confirmation page, like the
// subscription actions in directory.js. Plain forms, no script.

const { escapeHtml } = require('./util');

const APP_ID_RE = /^[a-z0-9][a-z0-9-]{0,48}[a-z0-9]$/;
const KEY_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** The scopes a key can carry, as platform-api's API_KEY_SCOPES enum has them. */
const SCOPES = [
  { key: 'auth', help: 'carried by every app key' },
  { key: 'billing', help: 'plans, checkout, subscriptions (paygate)' },
  { key: 'credits', help: 'credit balance, deduct, history (paygate)' },
  { key: 'register', help: 'the app declares itself on every boot' },
  { key: 'app_admin', help: 'user management within the app' },
];
const SCOPE_KEYS = SCOPES.map((s) => s.key);
const DEFAULT_SCOPES = ['auth', 'billing', 'credits', 'register'];

const code = (s) => `<code style="font-size:0.85rem;color:#fff;">${escapeHtml(s)}</code>`;
const PRE_STYLE = 'background:#16191c;border:1px solid #3a3f44;border-radius:6px;padding:0.9rem 1rem;overflow-x:auto;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:0.8rem;line-height:1.55;color:#e5e7eb;white-space:pre;';

function statusBadge(status) {
  const s = status || 'active';
  const cls = s === 'active' ? 'badge-active' : s === 'pending' ? 'badge-pending' : 'badge-free';
  return `<span class="badge ${cls}" data-testid="app-status">${escapeHtml(s)}</span>`;
}

function formatDate(iso) {
  return iso ? escapeHtml(new Date(iso).toISOString().slice(0, 10)) : '—';
}

/** A date from a form, as the end of that day in UTC; `null` when empty. */
function parseExpiry(raw, errors) {
  const value = String(raw || '').trim();
  if (!value) return null;
  if (!DATE_RE.test(value) || Number.isNaN(Date.parse(`${value}T23:59:59.000Z`))) {
    errors.push('The expiry date is not a date.');
    return null;
  }
  const iso = `${value}T23:59:59.000Z`;
  if (new Date(iso) <= new Date()) errors.push('The expiry date lies in the past.');
  return iso;
}

function asList(value) {
  if (value === undefined || value === null || value === '') return [];
  return Array.isArray(value) ? value.map(String) : [String(value)];
}

// ── Forms ───────────────────────────────────────────────────────────────────

/** The body POST /api/v1/pending-apps takes, from the Add app form. */
function parseNewAppForm(body = {}) {
  const errors = [];
  const displayName = String(body.display_name || '').trim();
  const appId = String(body.app_id || '').trim();
  if (!displayName) errors.push('Give the app a name.');
  if (displayName.length > 255) errors.push('The name is longer than 255 characters.');
  if (appId && !APP_ID_RE.test(appId)) errors.push('The app id takes lowercase letters, digits and inner hyphens, 2 to 50 characters.');
  const expiresAt = parseExpiry(body.expires_at, errors);

  const payload = { display_name: displayName };
  if (appId) payload.app_id = appId;
  if (body.app_admin) payload.scopes = [...DEFAULT_SCOPES, 'app_admin'];
  if (expiresAt) payload.expires_at = expiresAt;
  return { payload, errors };
}

/** The body POST /api/v1/apps/:appId/api-keys takes, from the New key form. */
function parseNewKeyForm(body = {}) {
  const errors = [];
  const name = String(body.name || '').trim();
  if (!name) errors.push('Give the key a name, so you can tell it from the others later.');
  if (name.length > 255) errors.push('The name is longer than 255 characters.');
  const asked = asList(body.scopes);
  const unknown = asked.filter((s) => !SCOPE_KEYS.includes(s));
  if (unknown.length > 0) errors.push(`Unknown scope: ${unknown.join(', ')}.`);
  const scopes = SCOPE_KEYS.filter((s) => asked.includes(s));
  if (scopes.length === 0) errors.push('Choose at least one scope.');
  const expiresAt = parseExpiry(body.expires_at, errors);

  const payload = { name, scopes };
  if (expiresAt) payload.expires_at = expiresAt;
  return { payload, errors };
}

/** What the platform API said, as one escaped sentence. */
function apiError(result, fallback) {
  const d = (result && result.data) || {};
  const message = typeof d.message === 'string' ? d.message : typeof d.error === 'string' ? d.error : '';
  const issues = Array.isArray(d.details?.issues) ? d.details.issues.map((i) => `${i.path}: ${i.message}`).join('; ') : '';
  return escapeHtml([message || fallback, issues].filter(Boolean).join(' — '));
}

// ── Pieces ──────────────────────────────────────────────────────────────────

const dateMin = () => new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

function addAppCard() {
  return `
    <div class="card" data-testid="add-app">
      <h3>Add app</h3>
      <p class="text-muted text-sm">A name is enough. You get the app's key at once. The app then registers itself
        with that key and becomes active. Until then it is pending, and the key can do nothing but that registration.</p>
      <form method="POST" action="/apps">
        <div class="form-group">
          <label for="display_name">App name</label>
          <input id="display_name" name="display_name" required maxlength="255" placeholder="e.g. Demoapp Print">
        </div>
        <details class="mb">
          <summary class="text-sm" style="cursor:pointer;color:#9ca3af;">Advanced</summary>
          <div style="margin-top:0.75rem;">
            <div class="form-group">
              <label for="app_id">App id (optional, derived from the name otherwise, and permanent)</label>
              <input id="app_id" name="app_id" maxlength="50" pattern="[a-z0-9][a-z0-9\\-]*[a-z0-9]" placeholder="demoapp-print">
            </div>
            <div class="form-group">
              <label><input type="checkbox" name="app_admin" value="1" style="width:auto;"> Also allow user management (<code>app_admin</code>)</label>
            </div>
            <div class="form-group">
              <label for="expires_at">Key expires on (optional; never otherwise)</label>
              <input id="expires_at" name="expires_at" type="date" min="${dateMin()}">
            </div>
          </div>
        </details>
        <button type="submit" class="btn btn-sm btn-primary">Add app and create key</button>
      </form>
    </div>`;
}

/**
 * What the app needs: its environment and the one call it makes on every
 * boot. `apiKey` is the raw key on the page that shows it once; elsewhere a
 * placeholder.
 */
function setupBlock({ appId, displayName, apiKey, urls }) {
  const platform = urls.platform || '<platform-api URL>';
  const env = [
    `SAAS_STACK_APP_ID=${appId}`,
    `SAAS_STACK_API_KEY=${apiKey || '<the key shown when it was created>'}`,
    `SAAS_STACK_PLATFORM_URL=${platform}`,
    `SAAS_STACK_PAYGATE_URL=${urls.paygate ? `${urls.paygate}/api/v1/${appId}` : '<paygate URL>/api/v1/' + appId}`,
    `OIDC_ISSUER=${urls.issuer || '<issuer>'}`,
    `OIDC_DISCOVERY_URL=${urls.gateway ? `${urls.gateway}/api/v1/${appId}/.well-known/openid-configuration` : '<auth-gateway URL>/api/v1/' + appId + '/.well-known/openid-configuration'}`,
    `OIDC_CLIENT_ID=${appId}-app`,
    '# OIDC_CLIENT_SECRET: returned by every registration (auth.client.secret)',
  ].join('\n');
  const declaration = JSON.stringify({
    app_id: appId,
    display_name: displayName || appId,
    auth: { redirectUris: ['https://<your-domain>/auth/callback'] },
  }, null, 2).replace(/'/g, "'\\''");
  const curl = [
    `curl -X POST ${platform}/api/v1/apps \\`,
    '  -H "Authorization: Bearer $SAAS_STACK_API_KEY" \\',
    '  -H "Content-Type: application/json" \\',
    `  -d '${declaration}'`,
  ].join('\n');
  return `
    <div data-testid="setup-block">
      <h3>1. The app's environment</h3>
      <pre style="${PRE_STYLE}">${escapeHtml(env)}</pre>
      <h3 class="mt">2. The registration, on every boot</h3>
      <p class="text-sm text-muted">The first call creates the app's OIDC client, its billing and its licence key, and
        this app turns <strong>active</strong>. Every later call converges the declaration and changes nothing else. The SDK
        registrars (<code>packages/oidc</code>, <code>sdk/go</code>, <code>sdk/python</code>, <code>sdk/dotnet</code>)
        make it for you; the full declaration (tiers, terms, GDPR webhooks, MCP, mail) is in the
        <a href="https://ittrail.github.io/saas-stack/onboarding.html">app onboarding guide</a>.
        <code>app_id</code> must be ${code(appId)}: this key can declare no other app.</p>
      <pre style="${PRE_STYLE}">${escapeHtml(curl)}</pre>
      <p class="text-sm text-muted">Sign-in goes through the discovery URL above (the gateway's), never Keycloak's own:
        that is what puts the consent gate in front of the app; see
        <a href="https://ittrail.github.io/saas-stack/authentication.html">authentication and consent</a>.</p>
    </div>`;
}

/** The page that shows a new key, once. */
function keyCreatedPage({ app, key, urls, created }) {
  const scopes = (key.scopes || []).map(escapeHtml).join(', ');
  return `
    <div class="section">
      <h1>${created ? 'App added' : 'Key created'}: ${escapeHtml(app.displayName || app.appId)}</h1>
      <p class="text-muted">App id ${code(app.appId)} ${statusBadge(app.status)}</p>
    </div>
    <div class="alert alert-warning" data-testid="key-once"><strong>Copy the key now.</strong> It is shown on this page
      only and cannot be read again. Lost keys are revoked and replaced, never recovered.</div>
    <div class="card">
      <h3>API key${key.name ? ` “${escapeHtml(key.name)}”` : ''}</h3>
      <pre style="${PRE_STYLE}user-select:all;font-size:0.95rem;" data-testid="raw-key">${escapeHtml(key.apiKey)}</pre>
      <p class="text-sm text-muted mt">Scopes: ${scopes}. ${key.expiresAt ? `Expires ${formatDate(key.expiresAt)}.` : 'Does not expire.'}</p>
    </div>
    ${app.status === 'pending' ? `<div class="card">${setupBlock({ appId: app.appId, displayName: app.displayName, apiKey: key.apiKey, urls })}</div>` : ''}
    <a href="/apps/${encodeURIComponent(app.appId)}" class="btn btn-sm btn-outline">Done — to the app</a>`;
}

function keyStatus(key, now = new Date()) {
  if (key.revokedAt) return `<span class="badge badge-free">revoked ${formatDate(key.revokedAt)}</span>`;
  if (key.expiresAt && new Date(key.expiresAt) < now) return '<span class="badge badge-free">expired</span>';
  return '<span class="badge badge-active">active</span>';
}

const isLive = (key, now = new Date()) => !key.revokedAt && !(key.expiresAt && new Date(key.expiresAt) < now);

/** The keys of one app, with Revoke on each live one and a form for another. */
function apiKeysCard({ appId, keys }) {
  const id = encodeURIComponent(appId);
  const sorted = [...keys].sort((a, b) => Number(isLive(b)) - Number(isLive(a)) || String(b.createdAt).localeCompare(String(a.createdAt)));
  const rows = sorted.map((k) => `
      <tr data-testid="api-key-row"${isLive(k) ? '' : ' style="opacity:0.55;"'}>
        <td style="color:#fff;">${escapeHtml(k.name)}</td>
        <td>${code(`${k.prefix}…`)}</td>
        <td class="text-sm">${(k.scopes || []).map(escapeHtml).join(', ')}</td>
        <td class="text-sm" style="white-space:nowrap;">${formatDate(k.createdAt)}</td>
        <td class="text-sm" style="white-space:nowrap;">${k.lastUsedAt ? formatDate(k.lastUsedAt) : 'never'}</td>
        <td class="text-sm" style="white-space:nowrap;">${k.expiresAt ? formatDate(k.expiresAt) : 'never'}</td>
        <td>${keyStatus(k)}</td>
        <td>${isLive(k) ? `<a href="/apps/${id}/api-keys/${encodeURIComponent(k.keyId)}/revoke" class="btn btn-sm btn-outline">Revoke</a>` : ''}</td>
      </tr>`).join('');
  const checks = SCOPES.map((s) => `
          <label class="text-sm" style="display:inline-flex;gap:0.35rem;align-items:center;margin:0 1rem 0.4rem 0;color:#d1d5db;" title="${escapeHtml(s.help)}">
            <input type="checkbox" name="scopes" value="${s.key}"${DEFAULT_SCOPES.includes(s.key) ? ' checked' : ''} style="width:auto;"> ${s.key}
          </label>`).join('');
  return `
    <div class="card" data-testid="api-keys">
      ${keys.length > 0 ? `
      <table>
        <thead><tr><th>Name</th><th>Key</th><th>Scopes</th><th>Created</th><th>Last used</th><th>Expires</th><th>Status</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table>` : '<p class="text-muted">This app has no keys.</p>'}
      <details class="mt">
        <summary class="text-sm" style="cursor:pointer;color:#9ca3af;">Create another key</summary>
        <form method="POST" action="/apps/${id}/api-keys" style="margin-top:0.75rem;">
          <div class="form-group">
            <label for="key-name">Name</label>
            <input id="key-name" name="name" required maxlength="255" placeholder="e.g. production, staging, CI">
          </div>
          <div class="form-group"><label>Scopes</label>${checks}</div>
          <div class="form-group">
            <label for="key-expires">Expires on (optional; never otherwise)</label>
            <input id="key-expires" name="expires_at" type="date" min="${dateMin()}">
          </div>
          <button type="submit" class="btn btn-sm btn-primary">Create key</button>
        </form>
      </details>
    </div>`;
}

/** The page of an app that has not registered yet. */
function pendingAppPage({ app, keys, urls, flash = '' }) {
  const id = encodeURIComponent(app.appId);
  return `
    <div class="section">
      <h1>${escapeHtml(app.displayName || app.appId)}</h1>
      <p class="text-muted">App id ${code(app.appId)} ${statusBadge(app.status)}</p>
      <a href="/apps" class="btn btn-sm btn-outline">&larr; Back to Apps</a>
    </div>
    ${flash}
    <div class="alert alert-info" data-testid="pending-banner">Waiting for the app's first registration. It was added
      ${formatDate(app.createdAt)}. It has no OIDC client and no billing yet, and its key can do nothing but register it.</div>
    <div class="section">
      <h2>Setup</h2>
      <div class="card">${setupBlock({ appId: app.appId, displayName: app.displayName, urls })}</div>
    </div>
    <div class="section">
      <h2>API keys</h2>
      ${apiKeysCard({ appId: app.appId, keys })}
    </div>
    <div class="section">
      <h2>Delete</h2>
      <div class="card" style="display:flex;justify-content:space-between;align-items:center;gap:1rem;">
        <p class="text-sm" style="margin:0;">No longer needed? Deleting the app removes it and its keys. The app id is free again.</p>
        <a href="/apps/${id}/delete" class="btn btn-sm btn-danger" data-testid="delete-pending">Delete app</a>
      </div>
    </div>`;
}

function confirmPage({ title, body, action, button, back, danger = true }) {
  return `
    <div class="section">
      <h1>${title}</h1>
    </div>
    <div class="card" data-testid="confirm">
      ${body}
      <form method="POST" action="${action}" style="display:flex;gap:0.75rem;margin-top:1rem;">
        <button type="submit" class="btn btn-sm ${danger ? 'btn-danger' : 'btn-primary'}">${button}</button>
        <a href="${back}" class="btn btn-sm btn-outline">Cancel</a>
      </form>
    </div>`;
}

function revokeConfirmPage({ app, key, liveKeys }) {
  const id = encodeURIComponent(app.appId);
  const last = liveKeys === 1 && app.status !== 'pending';
  return confirmPage({
    title: `Revoke key “${escapeHtml(key.name)}”?`,
    body: `
      <p>${code(`${key.prefix}…`)} of ${escapeHtml(app.displayName || app.appId)} (${code(app.appId)}) stops working
        at once, everywhere it is used. This cannot be undone. A new key can be created at any time.</p>
      ${last ? '<div class="alert alert-warning" data-testid="last-key">This is the app\'s last working key. Until you give it a new one, the app cannot register, bill or call the stack at all.</div>' : ''}`,
    action: `/apps/${id}/api-keys/${encodeURIComponent(key.keyId)}/revoke`,
    button: 'Revoke key',
    back: `/apps/${id}`,
  });
}

function deleteConfirmPage({ app, keys }) {
  const id = encodeURIComponent(app.appId);
  return confirmPage({
    title: `Delete ${escapeHtml(app.displayName || app.appId)}?`,
    body: `
      <p>The pending app ${code(app.appId)} and its ${keys.length} key${keys.length === 1 ? '' : 's'} are removed. An app
        that still holds one of them can no longer register. The app id is free again.</p>`,
    action: `/apps/${id}/delete`,
    button: 'Delete app',
    back: `/apps/${id}`,
  });
}

// ── Routes ──────────────────────────────────────────────────────────────────

/**
 * POST /apps, the key routes and the pending app's delete. Dependencies are
 * handed in so the handlers can be tested without a stack.
 */
function registerAppKeyRoutes(app, { platformApi, requireSuperAdmin, layout, urls }) {
  const page = (req, title, content) => layout(title, content, req.session.user);

  const showKey = (req, res, appRecord, key, created) => {
    // The raw key is in this response and nowhere else: not in a cache, not
    // in a back-forward cache, not in the session.
    res.set('Cache-Control', 'no-store');
    res.send(page(req, `Key: ${appRecord.appId}`, keyCreatedPage({ app: appRecord, key, urls, created })));
  };

  async function loadApp(appId) {
    const [appRes, keysRes] = await Promise.all([
      platformApi('GET', `/api/v1/apps/${encodeURIComponent(appId)}`),
      platformApi('GET', `/api/v1/apps/${encodeURIComponent(appId)}/api-keys`),
    ]);
    if (!appRes.ok) return null;
    return { app: appRes.data || {}, keys: keysRes.ok ? (keysRes.data?.apiKeys || []) : [] };
  }

  const validAppId = (req, res) => {
    if (APP_ID_RE.test(req.params.appId || '')) return true;
    req.session.flash = { type: 'warning', message: 'No such app.' };
    res.redirect('/apps');
    return false;
  };

  app.post('/apps', requireSuperAdmin, async (req, res) => {
    const { payload, errors } = parseNewAppForm(req.body);
    if (errors.length > 0) {
      req.session.flash = { type: 'warning', message: `App not added: ${escapeHtml(errors.join(' '))}` };
      return res.redirect('/apps');
    }
    try {
      const result = await platformApi('POST', '/api/v1/pending-apps', payload);
      if (!result.ok) {
        const hint = result.data?.error === 'APP_ID_TAKEN' ? ' Give another one under Advanced.' : '';
        req.session.flash = { type: 'warning', message: `App not added: ${apiError(result, `HTTP ${result.status}`)}${hint}` };
        return res.redirect('/apps');
      }
      const d = result.data;
      return showKey(req, res, { appId: d.appId, displayName: d.displayName, status: d.status }, d, true);
    } catch (err) {
      req.session.flash = { type: 'warning', message: `App not added: ${escapeHtml(err.message)}` };
      return res.redirect('/apps');
    }
  });

  app.post('/apps/:appId/api-keys', requireSuperAdmin, async (req, res) => {
    if (!validAppId(req, res)) return;
    const { appId } = req.params;
    const back = `/apps/${encodeURIComponent(appId)}`;
    const { payload, errors } = parseNewKeyForm(req.body);
    if (errors.length > 0) {
      req.session.flash = { type: 'warning', message: `No key created: ${escapeHtml(errors.join(' '))}` };
      return res.redirect(back);
    }
    try {
      const appRes = await platformApi('GET', `/api/v1/apps/${encodeURIComponent(appId)}`);
      if (!appRes.ok) {
        req.session.flash = { type: 'warning', message: 'No such app.' };
        return res.redirect('/apps');
      }
      const result = await platformApi('POST', `/api/v1/apps/${encodeURIComponent(appId)}/api-keys`, payload);
      if (!result.ok) {
        req.session.flash = { type: 'warning', message: `No key created: ${apiError(result, `HTTP ${result.status}`)}` };
        return res.redirect(back);
      }
      return showKey(req, res, appRes.data, result.data, false);
    } catch (err) {
      req.session.flash = { type: 'warning', message: `No key created: ${escapeHtml(err.message)}` };
      return res.redirect(back);
    }
  });

  async function loadKey(req, res) {
    if (!validAppId(req, res)) return null;
    const { appId, keyId } = req.params;
    const back = `/apps/${encodeURIComponent(appId)}`;
    const loaded = KEY_ID_RE.test(keyId || '') ? await loadApp(appId) : null;
    const key = loaded?.keys.find((k) => k.keyId === keyId);
    if (!loaded || !key || !isLive(key)) {
      req.session.flash = { type: 'warning', message: 'That key is not there, or it no longer works.' };
      res.redirect(loaded ? back : '/apps');
      return null;
    }
    return { ...loaded, key, back };
  }

  app.get('/apps/:appId/api-keys/:keyId/revoke', requireSuperAdmin, async (req, res) => {
    try {
      const loaded = await loadKey(req, res);
      if (!loaded) return;
      const liveKeys = loaded.keys.filter((k) => isLive(k)).length;
      res.send(page(req, 'Revoke key', revokeConfirmPage({ app: loaded.app, key: loaded.key, liveKeys })));
    } catch (err) {
      req.session.flash = { type: 'warning', message: `Could not load the key: ${escapeHtml(err.message)}` };
      res.redirect('/apps');
    }
  });

  app.post('/apps/:appId/api-keys/:keyId/revoke', requireSuperAdmin, async (req, res) => {
    try {
      const loaded = await loadKey(req, res);
      if (!loaded) return;
      const result = await platformApi('DELETE', `/api/v1/apps/${encodeURIComponent(req.params.appId)}/api-keys/${encodeURIComponent(req.params.keyId)}`);
      req.session.flash = result.ok
        ? { type: 'success', message: `Key “${escapeHtml(loaded.key.name)}” (${escapeHtml(loaded.key.prefix)}…) is revoked.` }
        : { type: 'warning', message: `Key not revoked: ${apiError(result, `HTTP ${result.status}`)}` };
      res.redirect(loaded.back);
    } catch (err) {
      req.session.flash = { type: 'warning', message: `Key not revoked: ${escapeHtml(err.message)}` };
      res.redirect(`/apps/${encodeURIComponent(req.params.appId)}`);
    }
  });

  async function loadPending(req, res) {
    if (!validAppId(req, res)) return null;
    const loaded = await loadApp(req.params.appId);
    if (!loaded) {
      req.session.flash = { type: 'warning', message: 'No such app.' };
      res.redirect('/apps');
      return null;
    }
    if (loaded.app.status !== 'pending') {
      // An active app has users, a client and billing; this page does not
      // delete those. The API's soft and hard deletes stay the way to do it.
      req.session.flash = { type: 'warning', message: 'Only a pending app can be deleted here. This one has registered.' };
      res.redirect(`/apps/${encodeURIComponent(req.params.appId)}`);
      return null;
    }
    return loaded;
  }

  app.get('/apps/:appId/delete', requireSuperAdmin, async (req, res) => {
    try {
      const loaded = await loadPending(req, res);
      if (!loaded) return;
      res.send(page(req, 'Delete app', deleteConfirmPage(loaded)));
    } catch (err) {
      req.session.flash = { type: 'warning', message: `Could not load the app: ${escapeHtml(err.message)}` };
      res.redirect('/apps');
    }
  });

  app.post('/apps/:appId/delete', requireSuperAdmin, async (req, res) => {
    try {
      const loaded = await loadPending(req, res);
      if (!loaded) return;
      const result = await platformApi('DELETE', `/api/v1/apps/${encodeURIComponent(req.params.appId)}`);
      if (!result.ok) {
        req.session.flash = { type: 'warning', message: `App not deleted: ${apiError(result, `HTTP ${result.status}`)}` };
        return res.redirect(`/apps/${encodeURIComponent(req.params.appId)}`);
      }
      req.session.flash = { type: 'success', message: `${escapeHtml(loaded.app.displayName || loaded.app.appId)} is deleted, with its keys.` };
      res.redirect('/apps');
    } catch (err) {
      req.session.flash = { type: 'warning', message: `App not deleted: ${escapeHtml(err.message)}` };
      res.redirect(`/apps/${encodeURIComponent(req.params.appId)}`);
    }
  });
}

module.exports = {
  SCOPES,
  DEFAULT_SCOPES,
  statusBadge,
  parseNewAppForm,
  parseNewKeyForm,
  addAppCard,
  setupBlock,
  keyCreatedPage,
  apiKeysCard,
  pendingAppPage,
  revokeConfirmPage,
  deleteConfirmPage,
  registerAppKeyRoutes,
};
