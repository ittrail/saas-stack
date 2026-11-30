// Split out of server.js, which had grown past 2000 lines. The sections were
// already marked there; this module is one of them, moved verbatim.

const { decodeJwtPayload, isExpiring } = require('@saas-stack/oidc');

const { KEYCLOAK_URL, REALM, BOOTSTRAP_SUPER_ADMIN_EMAIL } = require('./config');
const { layout } = require('./views');
const { oidc } = require('./oidc');

function ensureFreshToken(req, res, next) {
  if (!req.session.accessToken || !req.session.refreshToken) return next();
  // Reading the ACCESS token's expiry, not trusting its claims: this asks how
  // long a token we are merely carrying has left, and decides nothing.
  const payload = decodeJwtPayload(req.session.accessToken);
  if (!payload) return next();
  if (!isExpiring(payload, 30)) return next();

  (async () => {
    try {
      const tokens = await oidc.refresh(req.session.refreshToken);
      req.session.accessToken = tokens.access_token;
      req.session.refreshToken = tokens.refresh_token;
      // Keycloak issues a fresh ID token on refresh; keeping it means logout
      // can still name the session it is ending.
      if (tokens.id_token) req.session.idToken = tokens.id_token;
      console.log('[auth] Refreshed access token');
    } catch (err) {
      // The realm ANSWERED and refused (an expired or already-used refresh
      // token): the session is over, so end it here rather than letting every
      // subsequent API call fail one at a time. A transport failure with no
      // answer is a different thing — carry on with the token we have.
      if (err.status !== undefined) {
        console.error('[auth] Token refresh failed:', err.oauthError || err.message);
        req.session.destroy(() => {});
        // Back to where they were, in the app's look (app-referrer.js), not
        // to the hub.
        return res.redirect(loginUrlFor(req));
      }
      console.error('[auth] Token refresh error:', err.message);
    }
    next();
  })();
}

/**
 * Where to send a signed-out visitor so that, once signed in, they land on
 * the page they asked for. A customer following "Manage subscription" from
 * their app arrives at /apps/<id>/plan signed out, and used to be dropped on
 * the hub after the round trip. Only a same-origin path is carried, and only
 * as a hint: /auth/login validates it again before storing it.
 *
 * A form that was POSTED is not where to come back to: after the sign-in the
 * browser GETs `next`, and a POST-only route answered Express' bare "Cannot
 * GET" (the plan page's "Payment method & invoices" with an expired session,
 * 2026-10-25). Such a request goes back to the page the form was on, its
 * same-origin Referer, and to the hub without one.
 */
function loginUrlFor(req) {
  const wanted = req.method === 'GET' || req.method === 'HEAD' ? (req.originalUrl || '') : refererPath(req);
  return /^\/(?!\/)[^\s]*$/.test(wanted) && !wanted.startsWith('/auth/')
    ? `/auth/login?next=${encodeURIComponent(wanted)}`
    : '/auth/login';
}

/** The path of a same-origin Referer, or '' for none or another origin. */
function refererPath(req) {
  const ref = typeof req.get === 'function' ? req.get('referer') : undefined;
  if (!ref) return '';
  try {
    const url = new URL(ref);
    return url.host === req.get('host') ? `${url.pathname}${url.search}` : '';
  } catch {
    return '';
  }
}

function requireAuth(req, res, next) {
  if (!req.session.user) return res.redirect(loginUrlFor(req));
  ensureFreshToken(req, res, next);
}

function requireSuperAdmin(req, res, next) {
  if (!req.session.user) return res.redirect(loginUrlFor(req));
  if (!req.session.isSuperAdmin) {
    return res.status(403).send(layout('Forbidden', '<div class="alert alert-error">You do not have super admin access.</div>', req.session.user));
  }
  ensureFreshToken(req, res, next);
}

async function checkSuperAdminStatus(userId, adminToken, userEmail, emailVerified) {
  const headers = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };

  // Check if user has super-admin role
  const roleMappingsRes = await fetch(
    `${KEYCLOAK_URL}/admin/realms/${REALM}/users/${userId}/role-mappings/realm`,
    { headers },
  );
  const roleMappings = await roleMappingsRes.json();
  const hasSuperAdmin = Array.isArray(roleMappings) && roleMappings.some(r => r.name === 'super-admin');

  if (hasSuperAdmin) return true;

  // Check if anyone has super-admin role
  const roleUsersRes = await fetch(
    `${KEYCLOAK_URL}/admin/realms/${REALM}/roles/super-admin/users`,
    { headers },
  );
  const roleUsers = await roleUsersRes.json();

  if (Array.isArray(roleUsers) && roleUsers.length === 0) {
    // Nobody is super admin yet. Only auto-assign to the pre-configured bootstrap
    // email (and only if verified) — otherwise any first visitor could claim it.
    const email = (userEmail || '').trim().toLowerCase();
    if (!BOOTSTRAP_SUPER_ADMIN_EMAIL || emailVerified !== true || email !== BOOTSTRAP_SUPER_ADMIN_EMAIL) {
      console.warn(
        `[auth] Not auto-assigning super-admin for ${userId}. ` +
        `Set BOOTSTRAP_SUPER_ADMIN_EMAIL (currently ${BOOTSTRAP_SUPER_ADMIN_EMAIL ? 'set' : 'unset'}) ` +
        `and sign in with that verified email, or assign the 'super-admin' realm role manually in Keycloak.`,
      );
      return false;
    }
    console.log(`[auth] Bootstrap super-admin ${userId} (${email}) — assigning super-admin role`);

    // Fetch the role representation
    const roleRes = await fetch(
      `${KEYCLOAK_URL}/admin/realms/${REALM}/roles/super-admin`,
      { headers },
    );
    const roleRep = await roleRes.json();

    await fetch(
      `${KEYCLOAK_URL}/admin/realms/${REALM}/users/${userId}/role-mappings/realm`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify([roleRep]),
      },
    );
    return true;
  }

  return false;
}

module.exports = {
  ensureFreshToken,
  loginUrlFor,
  requireAuth,
  requireSuperAdmin,
  checkSuperAdminStatus,
};
