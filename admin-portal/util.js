// Split out of server.js, which had grown past 2000 lines. The sections were
// already marked there; this module is one of them, moved verbatim.

// ── Utilities ───────────────────────────────────────────────────────────────
//
// `parseJwt` used to live here: a base64 decode of a token's payload, used to
// read the ID TOKEN on the OAuth callback, which is to say used to decide who
// the user was without checking a signature. `@saas-stack/oidc` verifies ID
// tokens now, and exports `decodeJwtPayload` for the one honest use of an
// unverified read — asking an access token this app is merely carrying how
// long it has left.

async function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * A link to an address that an app declared. Only a web address becomes a
 * link: a `javascript:` one would run on this origin when it is clicked.
 * Anything else is shown as the text it is.
 */
function webLink(url, label) {
  return /^https?:\/\//i.test(String(url))
    ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener">${escapeHtml(label)}</a>`
    : escapeHtml(url);
}

module.exports = { sleep, escapeHtml, webLink };
