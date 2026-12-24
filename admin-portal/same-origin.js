/**
 * Whatever changes something is sent from the portal's own pages.
 *
 * The session cookie alone cannot say that: it is `SameSite=Lax`, and the apps
 * on the other hosts of the same domain are "same site". A browser says where a
 * request came from, in `Sec-Fetch-Site` or, where it has no such header, in
 * `Origin`, and a page cannot change either. So one rule in front of the routes
 * covers every form, the next one too, and no form carries a token of its own.
 *
 * A request with neither header does not come from a browser, so there is no
 * signed-in person behind it whose cookie it could borrow. It passes, and the
 * route asks for the session as always.
 */

const READS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Is this request from a page of the portal itself (or from no page at all)? */
function fromOwnPage(req, ownOrigin) {
  const site = req.headers['sec-fetch-site'];
  // `none`: the person sent the form again from the address bar or a reload.
  if (site !== undefined) return site === 'same-origin' || site === 'none';
  const { origin } = req.headers;
  if (origin === undefined) return true;
  if (origin === ownOrigin) return true;
  // The host the browser asked for, for a portal that is also reached on
  // another address than PORTAL_URL.
  return /^https?:\/\//.test(origin) && origin.replace(/^https?:\/\//, '') === req.headers.host;
}

/**
 * @param {string} portalUrl The portal's public address.
 * @param {RegExp[]} except Paths where another site posts by design; each of
 *   them checks by its own means that the request belongs to a sign-in.
 */
function sameOriginForms(portalUrl, except, refuse) {
  const ownOrigin = new URL(portalUrl).origin;
  return (req, res, next) => {
    if (READS.has(req.method) || fromOwnPage(req, ownOrigin) || except.some((path) => path.test(req.path))) return next();
    return refuse(req, res);
  };
}

module.exports = { sameOriginForms };
