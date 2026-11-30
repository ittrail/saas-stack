// What the portal does with a sign-in callback that did not complete.
//
// Until 2026-10-25 every such callback ended on "Invalid auth callback. Try
// again", which told nobody anything — least of all the person whose
// verification mail had continued the login in a second tab, so that one tab
// came back with an error and the other with a login this one no longer knew.
// Now:
//
//   - someone who is signed in already (the other tab finished first) simply
//     goes on to where they were heading;
//   - everyone else is told what most likely happened, with a link that
//     starts a fresh sign-in.

const { escapeHtml } = require('./util');

const SIGN_IN_AGAIN = '<a href="/auth/login" class="btn btn-sm btn-primary" style="margin-left:.5rem;">Sign in again</a>';

/**
 * `{ redirect }` or `{ status, message }` for a callback that threw `err`.
 * `session` is the request's session; `returnTo` is consumed when it is used.
 */
function callbackFailure(err, session) {
  const code = err && err.code;
  if (code !== 'invalid_state' && code !== 'authorization_error') return null;

  if (session && session.user) {
    const returnTo = session.returnTo;
    delete session.returnTo;
    return { redirect: returnTo || (session.isSuperAdmin ? '/dashboard' : '/') };
  }

  if (code === 'authorization_error') {
    const cancelled = err.oauthError === 'access_denied';
    return {
      status: 400,
      message: cancelled
        ? `The sign-in was cancelled. ${SIGN_IN_AGAIN}`
        : 'This sign-in has expired or was finished somewhere else. If you continued it in another tab — '
          + `from a verification email, for example — carry on there. ${SIGN_IN_AGAIN}`
          + (err.oauthError ? ` <span class="text-sm text-muted">(${escapeHtml(String(err.oauthError))})</span>` : ''),
    };
  }
  return {
    status: 400,
    message: 'This sign-in link is no longer valid: it was used already, has expired, or belongs to a sign-in '
      + `started in another tab or browser. ${SIGN_IN_AGAIN}`,
  };
}

module.exports = { callbackFailure };
