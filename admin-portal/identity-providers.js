// Split out of server.js (the "Identity Provider Management" section), so the
// bodies it sends to Keycloak can be tested without a stack.
//
// The social logins are REALM-wide: one list, on every app's login page.
// Each provider is written through Keycloak's admin API as a whole
// representation, so every change here is read-modify-write -- Keycloak hands
// the client secret back masked (`**********`) and keeps the stored one when
// it gets the mask back, which is what lets an update that does not change
// the secret leave it alone.

const { escapeHtml } = require('./util');
const { appleCard } = require('./apple-signin');

/**
 * The account chooser. Without `prompt=select_account` on the provider,
 * Google and Microsoft hand back whichever account the browser is signed
 * into, silently -- so a person who signs out of an app and wants to come back
 * as somebody else never can. Keycloak forwards the provider's configured
 * `prompt` on its redirect to the provider.
 */
const ACCOUNT_CHOOSER_PROMPT = 'select_account';

const IDP_DEFINITIONS = [
  {
    alias: 'google',
    displayName: 'Google',
    providerId: 'google',
    defaultScope: 'openid profile email',
    consoleUrl: 'https://console.cloud.google.com/apis/credentials',
    consoleName: 'Google Cloud Console',
    accountChooser: true,
  },
  {
    alias: 'facebook',
    displayName: 'Facebook',
    providerId: 'facebook',
    defaultScope: 'email public_profile',
    consoleUrl: 'https://developers.facebook.com/apps/',
    consoleName: 'Meta Developer Portal',
  },
  {
    alias: 'microsoft',
    displayName: 'Microsoft',
    providerId: 'microsoft',
    // Keycloak's Microsoft provider reads the profile from Graph /me, which
    // needs User.Read. The app's own tenant has it consented anyway, so only
    // an account from ANOTHER organisation fails without it ("Insufficient
    // privileges", 2026-10-25).
    defaultScope: 'openid profile email User.Read',
    requiredScope: 'User.Read',
    consoleUrl: 'https://portal.azure.com/#blade/Microsoft_AAD_RegisteredApps',
    consoleName: 'Azure App Registrations',
    accountChooser: true,
  },
  {
    alias: 'github',
    displayName: 'GitHub',
    providerId: 'github',
    defaultScope: 'user:email',
    consoleUrl: 'https://github.com/settings/developers',
    consoleName: 'GitHub Developer Settings',
  },
];

/** Whether the form asked for the chooser. An unticked checkbox sends nothing, so the hidden field says the control was there. */
function chooserRequested(form) {
  if (!form || form.accountChooserField !== '1') return undefined;
  return form.accountChooser === 'on' || form.accountChooser === '1' || form.accountChooser === 'true';
}

/** A new provider, as Keycloak's admin API takes it. The chooser is on unless the form turned it off. */
function createIdpBody(def, form) {
  const config = {
    clientId: form.clientId,
    clientSecret: form.clientSecret,
    defaultScope: def.defaultScope,
  };
  if (def.accountChooser && chooserRequested(form) !== false) {
    config.prompt = ACCOUNT_CHOOSER_PROMPT;
  }
  return {
    alias: def.alias,
    displayName: def.displayName,
    providerId: def.providerId,
    enabled: true,
    // Any Microsoft organisation can enter any address for its accounts, so a
    // new one confirms its address by mail.
    trustEmail: def.providerId !== 'microsoft',
    storeToken: false,
    addReadTokenRoleOnCreate: false,
    firstBrokerLoginFlowAlias: 'first broker login',
    config,
  };
}

/**
 * An existing provider with the form applied: the client id, a new secret
 * only when one was typed (the masked one Keycloak returned stays otherwise,
 * and Keycloak keeps the stored secret for it), and the chooser. Unticking
 * the chooser removes only OUR prompt; a different one an operator set in
 * Keycloak itself is left as it is.
 */
function updateIdpBody(current, def, form) {
  const updated = { ...current, config: { ...(current.config || {}), clientId: form.clientId } };
  if (form.clientSecret) updated.config.clientSecret = form.clientSecret;
  if (def.requiredScope) {
    const scopes = String(updated.config.defaultScope || def.defaultScope).split(/\s+/).filter(Boolean);
    if (!scopes.some((s) => s.toLowerCase() === def.requiredScope.toLowerCase())) {
      updated.config.defaultScope = [...scopes, def.requiredScope].join(' ');
    }
  }
  const wanted = def.accountChooser ? chooserRequested(form) : undefined;
  if (wanted === true) {
    updated.config.prompt = ACCOUNT_CHOOSER_PROMPT;
  } else if (wanted === false && updated.config.prompt === ACCOUNT_CHOOSER_PROMPT) {
    delete updated.config.prompt;
  }
  return updated;
}

function chooserControl(def, checked) {
  if (!def.accountChooser) return '';
  return `
              <input type="hidden" name="accountChooserField" value="1">
              <div class="form-group">
                <label style="display:flex;gap:0.5rem;align-items:center;font-weight:normal;">
                  <input type="checkbox" data-testid="idp-${escapeHtml(def.alias)}-account-chooser" name="accountChooser" value="on"${checked ? ' checked' : ''} style="width:auto;">
                  Always show ${escapeHtml(def.displayName)}'s account chooser
                </label>
                <p class="text-sm text-muted" style="margin-top:0.25rem;">Without it ${escapeHtml(def.displayName)} signs people in with whichever account the browser already uses, so nobody can switch to another account after signing out. Sent as <code>prompt=${ACCOUNT_CHOOSER_PROMPT}</code>.</p>
              </div>`;
}

function identityProvidersPage({ idps, flash, redirectBase }) {
  const idpMap = {};
  for (const idp of idps) idpMap[idp.alias] = idp;

  const cards = IDP_DEFINITIONS.map(def => {
    const existing = idpMap[def.alias];
    const redirectUri = `${redirectBase}/${def.alias}/endpoint`;

    if (existing) {
      const enabled = existing.enabled !== false;
      const prompt = existing.config?.prompt || '';
      return `
          <div class="card">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.75rem;">
              <h3>${escapeHtml(def.displayName)}</h3>
              <span class="badge ${enabled ? 'badge-active' : 'badge-free'}">${enabled ? 'Enabled' : 'Disabled'}</span>
            </div>
            <div class="form-group">
              <label>Redirect URI</label>
              <input type="text" value="${escapeHtml(redirectUri)}" readonly onclick="this.select()" style="cursor:pointer;">
            </div>
            ${def.accountChooser || prompt ? `<p class="text-sm text-muted" data-testid="idp-${escapeHtml(def.alias)}-prompt">Prompt: <code>${prompt ? escapeHtml(prompt) : 'none'}</code></p>` : ''}
            <form method="POST" action="/settings/identity-providers/${escapeHtml(def.alias)}">
              <input type="hidden" name="action" value="update">
              <div class="form-group">
                <label>Client ID</label>
                <input type="text" name="clientId" value="${escapeHtml(existing.config?.clientId || '')}" required>
              </div>
              <div class="form-group">
                <label>Client Secret</label>
                <input type="password" name="clientSecret" placeholder="Enter new secret to change">
              </div>
              ${chooserControl(def, prompt === ACCOUNT_CHOOSER_PROMPT)}
              <button type="submit" class="btn btn-sm btn-primary" style="margin-bottom:0.5rem;width:100%;">Update</button>
            </form>
            <div style="display:flex;gap:0.5rem;">
              <form method="POST" action="/settings/identity-providers/${escapeHtml(def.alias)}" style="flex:1;">
                <input type="hidden" name="action" value="${enabled ? 'disable' : 'enable'}">
                <button type="submit" class="btn btn-sm ${enabled ? 'btn-warning' : 'btn-success'}" style="width:100%;">${enabled ? 'Disable' : 'Enable'}</button>
              </form>
              <form method="POST" action="/settings/identity-providers/${escapeHtml(def.alias)}" style="flex:1;" onsubmit="return confirm('Delete ${escapeHtml(def.displayName)} identity provider?');">
                <input type="hidden" name="action" value="delete">
                <button type="submit" class="btn btn-sm btn-danger" style="width:100%;">Delete</button>
              </form>
            </div>
          </div>`;
    }
    return `
          <div class="card">
            <h3 style="margin-bottom:0.75rem;">${escapeHtml(def.displayName)} <span class="badge badge-free">Not Configured</span></h3>
            <div class="form-group">
              <label>Redirect URI</label>
              <input type="text" value="${escapeHtml(redirectUri)}" readonly onclick="this.select()" style="cursor:pointer;">
            </div>
            <form method="POST" action="/settings/identity-providers/${escapeHtml(def.alias)}">
              <input type="hidden" name="action" value="create">
              <div class="form-group">
                <label>Client ID</label>
                <input type="text" name="clientId" required placeholder="Enter client ID">
              </div>
              <div class="form-group">
                <label>Client Secret</label>
                <input type="password" name="clientSecret" required placeholder="Enter client secret">
              </div>
              ${chooserControl(def, true)}
              <button type="submit" class="btn btn-sm btn-primary" style="width:100%;">Configure</button>
            </form>
            <p class="text-sm text-muted mt">Get credentials from <a href="${escapeHtml(def.consoleUrl)}" target="_blank">${escapeHtml(def.consoleName)}</a></p>
          </div>`;
  }).join('');

  return `
      ${flash}
      <div class="section">
        <h1>Identity Providers</h1>
        <p class="text-muted">Manage social login providers for the shared realm. These apply to all apps.</p>
      </div>
      <div class="alert alert-info">
        <strong>Redirect URI pattern:</strong> <code>${escapeHtml(redirectBase)}/{provider}/endpoint</code><br>
        <span class="text-sm">Use this when configuring OAuth apps in each provider's developer console.</span>
      </div>
      <div class="grid-2">
        ${cards}
        ${appleCard({ existing: idpMap.apple, redirectBase })}
      </div>`;
}

/**
 * The page and its one POST route. Dependencies are handed in so the
 * handlers can be tested without a stack.
 */
function registerIdentityProviderRoutes(app, { keycloakIdpApi, requireSuperAdmin, layout, renderFlash, redirectBase }) {
  app.get('/settings/identity-providers', requireSuperAdmin, async (req, res) => {
    try {
      const idpRes = await keycloakIdpApi('GET', '');
      const idps = idpRes.ok ? (idpRes.data || []) : [];
      const content = identityProvidersPage({ idps, flash: renderFlash(res.locals.flash), redirectBase });
      res.send(layout('Identity Providers', content, req.session.user));
    } catch (err) {
      console.error('IDP settings error:', err);
      res.send(layout('Identity Providers', `<div class="alert alert-error">Failed to load identity providers: ${escapeHtml(err.message)}</div>`, req.session.user));
    }
  });

  app.post('/settings/identity-providers/:alias', requireSuperAdmin, async (req, res) => {
    const { alias } = req.params;
    const form = req.body || {};
    const { action } = form;

    const def = IDP_DEFINITIONS.find(d => d.alias === alias);
    if (!def) {
      req.session.flash = { type: 'warning', message: 'Unknown identity provider.' };
      return res.redirect('/settings/identity-providers');
    }

    try {
      if (action === 'create') {
        const result = await keycloakIdpApi('POST', '', createIdpBody(def, form));
        if (result.ok || result.status === 201) {
          req.session.flash = { type: 'success', message: `${def.displayName} identity provider configured.` };
        } else {
          const msg = result.data?.errorMessage || result.data?.error || 'Unknown error';
          req.session.flash = { type: 'warning', message: `Failed to create ${def.displayName}: ${msg}` };
        }
      } else if (action === 'update') {
        const current = await keycloakIdpApi('GET', `/${alias}`);
        if (!current.ok) {
          req.session.flash = { type: 'warning', message: `${def.displayName} not found.` };
          return res.redirect('/settings/identity-providers');
        }
        const result = await keycloakIdpApi('PUT', `/${alias}`, updateIdpBody(current.data, def, form));
        if (result.ok) {
          req.session.flash = { type: 'success', message: `${def.displayName} updated.` };
        } else {
          const msg = result.data?.errorMessage || result.data?.error || 'Unknown error';
          req.session.flash = { type: 'warning', message: `Failed to update ${def.displayName}: ${msg}` };
        }
      } else if (action === 'enable' || action === 'disable') {
        const current = await keycloakIdpApi('GET', `/${alias}`);
        if (!current.ok) {
          req.session.flash = { type: 'warning', message: `${def.displayName} not found.` };
          return res.redirect('/settings/identity-providers');
        }
        const updated = { ...current.data, enabled: action === 'enable' };
        const result = await keycloakIdpApi('PUT', `/${alias}`, updated);
        if (result.ok) {
          req.session.flash = { type: 'success', message: `${def.displayName} ${action}d.` };
        } else {
          const msg = result.data?.errorMessage || result.data?.error || 'Unknown error';
          req.session.flash = { type: 'warning', message: `Failed to ${action} ${def.displayName}: ${msg}` };
        }
      } else if (action === 'delete') {
        const result = await keycloakIdpApi('DELETE', `/${alias}`);
        if (result.ok || result.status === 204) {
          req.session.flash = { type: 'success', message: `${def.displayName} identity provider removed.` };
        } else {
          const msg = result.data?.errorMessage || result.data?.error || 'Unknown error';
          req.session.flash = { type: 'warning', message: `Failed to delete ${def.displayName}: ${msg}` };
        }
      }
    } catch (err) {
      console.error('IDP action error:', err);
      req.session.flash = { type: 'warning', message: `Error: ${err.message}` };
    }

    res.redirect('/settings/identity-providers');
  });
}

module.exports = {
  ACCOUNT_CHOOSER_PROMPT,
  IDP_DEFINITIONS,
  createIdpBody,
  updateIdpBody,
  identityProvidersPage,
  registerIdentityProviderRoutes,
};
