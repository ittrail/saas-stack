// ── Sign in with Apple (order S19) ──────────────────────────────────────────
//
// Apple requires it (App Store rule 4.8) of an app that offers Google, and
// the stack offers Google. Keycloak has no Apple provider of its own, and its
// generic OIDC provider meets Apple on everything but three points, each
// closed here without a Keycloak extension:
//
//   1. THE CLIENT SECRET IS A SIGNED, EXPIRING JWT. Apple wants an ES256 JWT
//      signed with the developer's key (iss = Team ID, sub = Services ID,
//      aud = https://appleid.apple.com), valid for at most six months. The
//      portal mints one when the provider is saved and a daily timer replaces
//      it well before it runs out (`rotateAppleSecret`); the key, Team ID and
//      Key ID ride in the provider's own config for that.
//   2. NAME AND E-MAIL COME BACK AS A FORM POST. Asking Apple for `email`
//      requires `response_mode=form_post` — added to the authorization URL,
//      which Keycloak extends with its own parameters — and Apple then POSTs
//      the code to the broker endpoint, which in Keycloak 26.7 answers GET
//      only. So the portal takes exactly that POST (a Traefik route sends
//      `POST /realms/*/broker/apple/endpoint` here) and answers 303 to the
//      SAME URL with `code` and `state` as query parameters: the browser
//      repeats it as a GET, Keycloak handles it as from any provider, and the
//      redirect_uri it exchanges the code with is unchanged.
//   3. THERE IS NO USERINFO ENDPOINT: everything is in the ID token, so
//      `disableUserInfo` is on.
//
// Realm-wide like every social login (docs/authentication.md, "Identity providers"): it appears on every
// app's login page at once.

const crypto = require('crypto');
const { escapeHtml } = require('./util');

const APPLE_ISSUER = 'https://appleid.apple.com';
const SECRET_LIFETIME_DAYS = 180; // Apple's maximum is six months
const RENEW_BEFORE_DAYS = 60;

function b64url(input) {
  return Buffer.from(input).toString('base64url');
}

/** The client secret Apple wants: an ES256 JWT, signed with the .p8 key. */
function mintAppleClientSecret({ teamId, keyId, servicesId, privateKey }, now = new Date(), lifetimeDays = SECRET_LIFETIME_DAYS) {
  const iat = Math.floor(now.getTime() / 1000);
  const exp = iat + lifetimeDays * 86_400;
  const header = b64url(JSON.stringify({ alg: 'ES256', kid: keyId, typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iss: teamId, iat, exp, aud: APPLE_ISSUER, sub: servicesId }));
  const signature = crypto.sign('sha256', Buffer.from(`${header}.${payload}`), {
    key: crypto.createPrivateKey(privateKey),
    dsaEncoding: 'ieee-p1363', // JOSE wants r||s, not DER
  });
  return { secret: `${header}.${payload}.${b64url(signature)}`, expiresAt: new Date(exp * 1000) };
}

function validateAppleForm(form, { requireKey }) {
  const servicesId = String(form.servicesId || '').trim();
  const teamId = String(form.teamId || '').trim();
  const keyId = String(form.keyId || '').trim();
  const privateKey = String(form.privateKey || '').trim();
  const errors = [];
  if (!/^[A-Za-z0-9.-]{3,200}$/.test(servicesId)) errors.push('Services ID looks wrong (e.g. com.example.signin).');
  if (!/^[A-Z0-9]{10}$/.test(teamId)) errors.push('Team ID is 10 characters.');
  if (!/^[A-Z0-9]{10}$/.test(keyId)) errors.push('Key ID is 10 characters.');
  if (requireKey || privateKey) {
    try {
      const key = crypto.createPrivateKey(privateKey);
      if (key.asymmetricKeyType !== 'ec') errors.push('The key is not an EC (.p8) key.');
    } catch {
      errors.push('The private key does not read as a .p8 (PKCS#8 PEM) key.');
    }
  }
  return { servicesId, teamId, keyId, privateKey, errors };
}

/** The provider as Keycloak's admin API takes it. */
function appleIdpBody({ servicesId, teamId, keyId, privateKey }, now = new Date(), current = null) {
  const { secret, expiresAt } = mintAppleClientSecret({ teamId, keyId, servicesId, privateKey }, now);
  return {
    ...(current || {}),
    alias: 'apple',
    displayName: 'Apple',
    providerId: 'oidc',
    enabled: current ? current.enabled !== false : true,
    trustEmail: true,
    storeToken: false,
    addReadTokenRoleOnCreate: false,
    firstBrokerLoginFlowAlias: 'first broker login',
    config: {
      ...((current && current.config) || {}),
      clientId: servicesId,
      clientSecret: secret,
      clientAuthMethod: 'client_secret_post',
      authorizationUrl: `${APPLE_ISSUER}/auth/authorize?response_mode=form_post`,
      tokenUrl: `${APPLE_ISSUER}/auth/token`,
      jwksUrl: `${APPLE_ISSUER}/auth/keys`,
      useJwksUrl: 'true',
      validateSignature: 'true',
      issuer: APPLE_ISSUER,
      defaultScope: 'openid name email',
      disableUserInfo: 'true',
      syncMode: 'IMPORT',
      appleTeamId: teamId,
      appleKeyId: keyId,
      applePrivateKey: privateKey,
      appleSecretExpiresAt: expiresAt.toISOString(),
    },
  };
}

/** Replace the client secret when it runs out within RENEW_BEFORE_DAYS. Returns whether it did. */
async function rotateAppleSecret(keycloakIdpApi, now = new Date(), logger = console) {
  const current = await keycloakIdpApi('GET', '/apple');
  if (!current.ok || !current.data) return false;
  const cfg = current.data.config || {};
  const expires = Date.parse(cfg.appleSecretExpiresAt || '');
  if (Number.isFinite(expires) && expires - now.getTime() > RENEW_BEFORE_DAYS * 86_400_000) return false;
  if (!cfg.applePrivateKey || !cfg.appleTeamId || !cfg.appleKeyId || !cfg.clientId) {
    logger.error('[apple] cannot renew the Sign in with Apple client secret: key, Team ID or Key ID missing from the provider');
    return false;
  }
  const body = appleIdpBody({
    servicesId: cfg.clientId, teamId: cfg.appleTeamId, keyId: cfg.appleKeyId, privateKey: cfg.applePrivateKey,
  }, now, current.data);
  const result = await keycloakIdpApi('PUT', '/apple', body);
  if (!result.ok) {
    logger.error(`[apple] renewing the Sign in with Apple client secret failed: ${result.status}`);
    return false;
  }
  logger.log(`[apple] renewed the Sign in with Apple client secret until ${body.config.appleSecretExpiresAt}`);
  return true;
}

function appleCard({ existing, redirectBase }) {
  const redirectUri = `${redirectBase}/apple/endpoint`;
  const cfg = (existing && existing.config) || {};
  const enabled = existing && existing.enabled !== false;
  const field = (name, label, value, extra = '') => `
              <div class="form-group">
                <label>${label}</label>
                <input type="text" name="${name}" value="${escapeHtml(value || '')}" ${extra}>
              </div>`;
  return `
          <div class="card" data-testid="idp-apple">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.75rem;">
              <h3>Apple</h3>
              <span class="badge ${existing ? (enabled ? 'badge-active' : 'badge-free') : 'badge-free'}">${existing ? (enabled ? 'Enabled' : 'Disabled') : 'Not Configured'}</span>
            </div>
            <div class="form-group">
              <label>Return URL (enter under the Services ID in Apple's developer account)</label>
              <input type="text" value="${escapeHtml(redirectUri)}" readonly onclick="this.select()" style="cursor:pointer;">
            </div>
            ${existing && cfg.appleSecretExpiresAt ? `<p class="text-sm text-muted" data-testid="idp-apple-expiry">Client secret valid until ${escapeHtml(cfg.appleSecretExpiresAt.slice(0, 10))}; renewed automatically.</p>` : ''}
            <form method="POST" action="/settings/identity-providers/apple">
              <input type="hidden" name="action" value="${existing ? 'update' : 'create'}">
              ${field('servicesId', 'Services ID', cfg.clientId, 'required placeholder="com.example.signin"')}
              ${field('teamId', 'Team ID', cfg.appleTeamId, 'required placeholder="ABCDE12345"')}
              ${field('keyId', 'Key ID', cfg.appleKeyId, 'required placeholder="XYZ9876543"')}
              <div class="form-group">
                <label>Private key (.p8)</label>
                <textarea name="privateKey" rows="4" ${existing ? 'placeholder="Paste a new key to replace the stored one"' : 'required placeholder="-----BEGIN PRIVATE KEY-----"'}></textarea>
              </div>
              <button type="submit" class="btn btn-sm btn-primary" style="width:100%;">${existing ? 'Update' : 'Configure'}</button>
            </form>
            ${existing ? `
            <div style="display:flex;gap:0.5rem;margin-top:0.5rem;">
              <form method="POST" action="/settings/identity-providers/apple" style="flex:1;">
                <input type="hidden" name="action" value="${enabled ? 'disable' : 'enable'}">
                <button type="submit" class="btn btn-sm ${enabled ? 'btn-warning' : 'btn-success'}" style="width:100%;">${enabled ? 'Disable' : 'Enable'}</button>
              </form>
              <form method="POST" action="/settings/identity-providers/apple" style="flex:1;" onsubmit="return confirm('Delete Sign in with Apple?');">
                <input type="hidden" name="action" value="delete">
                <button type="submit" class="btn btn-sm btn-danger" style="width:100%;">Delete</button>
              </form>
            </div>` : ''}
            <p class="text-sm text-muted mt">Services ID, key (with Sign in with Apple enabled) and Team ID from <a href="https://developer.apple.com/account/resources/identifiers/list/serviceId" target="_blank">Apple Developer</a>.</p>
          </div>`;
}

/** Where Apple's own page posts to; see registerAppleSignInRoutes. */
const APPLE_CALLBACK_PATH = /^\/realms\/[^/]+\/broker\/apple\/endpoint\/?$/;

/**
 * The broker callback bridge: Apple's form POST, answered with a GET of the
 * same URL. Only the parameters Keycloak reads are carried; Apple's one-off
 * `user` JSON (the name, on the first authorization only) is not.
 */
function appleCallbackBridge(req, res) {
  const params = new URLSearchParams();
  for (const key of ['state', 'code', 'error', 'error_description']) {
    const value = req.body && req.body[key];
    if (typeof value === 'string' && value.length > 0 && value.length < 4096) params.set(key, value);
  }
  if (!params.has('state')) return res.status(400).send('Missing state');
  res.set('Cache-Control', 'no-store');
  return res.redirect(303, `/realms/${encodeURIComponent(req.params.realm)}/broker/apple/endpoint?${params.toString()}`);
}

function registerAppleSignInRoutes(app, { keycloakIdpApi, requireSuperAdmin }) {
  app.post('/realms/:realm/broker/apple/endpoint', appleCallbackBridge); // APPLE_CALLBACK_PATH

  app.post('/settings/identity-providers/apple', requireSuperAdmin, async (req, res) => {
    const form = req.body || {};
    const action = form.action;
    try {
      if (action === 'create' || action === 'update') {
        const current = action === 'update' ? await keycloakIdpApi('GET', '/apple') : null;
        const stored = current && current.ok ? current.data : null;
        const parsed = validateAppleForm(form, { requireKey: action === 'create' });
        const privateKey = parsed.privateKey || (stored && stored.config && stored.config.applePrivateKey) || '';
        if (parsed.errors.length || !privateKey) {
          req.session.flash = { type: 'warning', message: parsed.errors.join(' ') || 'A private key is required.' };
          return res.redirect('/settings/identity-providers');
        }
        const body = appleIdpBody({ ...parsed, privateKey }, new Date(), stored);
        const result = stored ? await keycloakIdpApi('PUT', '/apple', body) : await keycloakIdpApi('POST', '', body);
        req.session.flash = result.ok || result.status === 201
          ? { type: 'success', message: `Sign in with Apple ${stored ? 'updated' : 'configured'}; client secret valid until ${body.config.appleSecretExpiresAt.slice(0, 10)}.` }
          : { type: 'warning', message: `Failed to save Sign in with Apple: ${String(result.data?.errorMessage || result.data?.error || result.status)}` };
      } else if (action === 'enable' || action === 'disable') {
        const current = await keycloakIdpApi('GET', '/apple');
        if (current.ok) await keycloakIdpApi('PUT', '/apple', { ...current.data, enabled: action === 'enable' });
        req.session.flash = { type: 'success', message: `Sign in with Apple ${action}d.` };
      } else if (action === 'delete') {
        await keycloakIdpApi('DELETE', '/apple');
        req.session.flash = { type: 'success', message: 'Sign in with Apple removed.' };
      }
    } catch (err) {
      req.session.flash = { type: 'warning', message: `Error: ${err.message}` };
    }
    res.redirect('/settings/identity-providers');
  });

  // The secret runs out after six months; renew it daily when it is within
  // two months of that. Unref'd: the timer never keeps the process alive.
  const tick = () => rotateAppleSecret(keycloakIdpApi).catch((err) => console.error('[apple] rotation failed:', err.message));
  setTimeout(tick, 60_000).unref?.();
  setInterval(tick, 24 * 60 * 60 * 1000).unref?.();
}

module.exports = {
  APPLE_ISSUER,
  mintAppleClientSecret,
  appleIdpBody,
  validateAppleForm,
  rotateAppleSecret,
  appleCard,
  appleCallbackBridge,
  APPLE_CALLBACK_PATH,
  registerAppleSignInRoutes,
};
