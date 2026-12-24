// ── Suspending a user (docs/operations.md) ─────────────────────────────
//
// The operator's answer to an abusive account, on both user pages the portal
// has: the app-scoped one (`/apps/:appId/users/:userId`, next to Delete) and
// the directory's (`/users/:userId`, where a bare Disable toggle used to be).
//
// ONE implementation behind both: platform-api's `/api/v1/users/:id/suspend`,
// which has the gateway disable the account, record who, when and why, end
// every session and revoke every offline token — and then tells every app the
// person uses. The portal only renders and posts; plain server-side forms and
// a post-redirect-get flash, like every other control here.
//
// Deliberately separate from a plain DISABLED account (enabled=false with no
// record): that is what the old toggle, or somebody in the Keycloak console,
// left behind. It ended no session and told no app, and the page says so.

const { escapeHtml } = require('./util');

const MAX_REASON = 500;
const USER_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const APP_ID_RE = /^[a-z0-9][a-z0-9-]{0,48}[a-z0-9]$/;

/** A date and time, or an em dash. Never "Invalid Date". */
function when(value) {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString();
}

/** One line, for a tooltip or a log: when, by whom, why. Unescaped. */
function suspensionSummary(s) {
  return `Suspended ${when(s.at)} by ${s.by || 'unknown'}${s.reason ? ` — ${s.reason}` : ' — no reason given'}`;
}

/**
 * The status of an account, in one badge. A suspension first — it is the
 * one an operator is looking for — then a plain disable, then unverified.
 */
function statusBadge(user) {
  if (user.suspension) {
    return `<span class="badge badge-suspended" title="${escapeHtml(suspensionSummary(user.suspension))}" data-testid="badge-suspended">Suspended</span>`;
  }
  if (user.enabled === false) return '<span class="badge badge-admin" title="Disabled, not suspended: no record of who or why">Disabled</span>';
  if (user.emailVerified === false) return '<span class="badge badge-annual">Unverified</span>';
  return '<span class="badge badge-active">Active</span>';
}

/** The badge with when, by whom and why under it — for a row in a list. */
function statusCell(user) {
  if (!user.suspension) return statusBadge(user);
  const s = user.suspension;
  const reason = s.reason ? (s.reason.length > 60 ? `${s.reason.slice(0, 59)}…` : s.reason) : 'no reason given';
  return `${statusBadge(user)}
    <div class="text-sm text-muted" style="margin-top:0.25rem;">${escapeHtml(when(s.at))} by ${escapeHtml(s.by || 'unknown')}<br>${escapeHtml(reason)}</div>`;
}

/** The banner at the top of a suspended account's page. Nothing for any other. */
function suspensionBanner(user) {
  if (!user || !user.suspension) return '';
  const s = user.suspension;
  return `
    <div class="alert alert-error" data-testid="suspension-banner" style="font-size:1rem;">
      <strong style="letter-spacing:1px;">SUSPENDED</strong> since ${escapeHtml(when(s.at))} by ${escapeHtml(s.by || 'unknown')}.<br>
      Reason: ${s.reason ? escapeHtml(s.reason) : '<em>none given</em>'}<br>
      <span class="text-sm">The account cannot sign in to any app on this stack; its sessions and offline tokens were ended when it was suspended.</span>
    </div>`;
}

/**
 * Why this account may not be suspended from here, or null. The gateway
 * refuses the same cases (and every super-admin); this only spares the
 * operator a form that could never work.
 */
function protectedReason(target, sessionUser, bootstrapEmail) {
  if (!target) return null;
  const email = String(target.email || '').trim().toLowerCase();
  const own = sessionUser && (
    (sessionUser.sub && sessionUser.sub === target.userId) ||
    (email && String(sessionUser.email || '').trim().toLowerCase() === email)
  );
  if (own) return 'This is your own account. You cannot suspend yourself.';
  if (bootstrapEmail && email === String(bootstrapEmail).trim().toLowerCase()) {
    return 'This is the stack\'s bootstrap super-admin. It cannot be suspended.';
  }
  return null;
}

/**
 * The card. Three states: suspended (lift it), protected (say why not), and
 * everything else (suspend, with an optional reason). An account that is
 * merely disabled is told apart and offered both.
 *
 * `actionBase` is the page's own path; the forms post to `<actionBase>/suspend`
 * and `<actionBase>/unsuspend` and come back to it.
 */
function suspensionCard({ user, actionBase, protectedNote, stateUnknown }) {
  const base = escapeHtml(actionBase);
  if (user && user.suspension) {
    const s = user.suspension;
    return `
      <div class="card" data-testid="suspension-card">
        <h3 style="color:#fca5a5;">Suspended</h3>
        <table class="text-sm">
          <tr><td style="color:#6b7280;width:70px;">Since</td><td>${escapeHtml(when(s.at))}</td></tr>
          <tr><td style="color:#6b7280;">By</td><td>${escapeHtml(s.by || 'unknown')}</td></tr>
          <tr><td style="color:#6b7280;">Reason</td><td>${s.reason ? escapeHtml(s.reason) : '<span class="text-muted">none given</span>'}</td></tr>
        </table>
        <p class="text-muted text-sm mt">Lifting it enables the account again and tells every app the person uses. Suspending again (below) re-sends the notice to any app that did not confirm.</p>
        <form method="POST" action="${base}/unsuspend">
          <button type="submit" class="btn btn-sm btn-success btn-block" data-testid="user-unsuspend">Lift suspension</button>
        </form>
        <form method="POST" action="${base}/suspend" style="margin-top:0.5rem;">
          <button type="submit" class="btn btn-sm btn-outline btn-block" data-testid="user-resuspend">Suspend again (retry the apps)</button>
        </form>
      </div>`;
  }

  if (protectedNote) {
    return `
      <div class="card" data-testid="suspension-card">
        <h3 style="color:#9ca3af;">Suspend user</h3>
        <p class="text-muted text-sm" data-testid="suspension-protected">${escapeHtml(protectedNote)}</p>
      </div>`;
  }

  const disabled = user && user.enabled === false;
  return `
    <div class="card" data-testid="suspension-card">
      <h3 style="color:#fca5a5;">Suspend user</h3>
      <p class="text-muted text-sm">
        Disables the account for every app on this stack, ends every session, revokes its offline
        tokens and consents, and tells every app the person uses so it can end its own sessions.
        The account is kept &mdash; and with it any Google or Microsoft link &mdash; so signing in
        again is refused instead of creating a new account. Reversible.
      </p>
      ${disabled ? `<p class="text-sm" style="color:#fcd34d;" data-testid="suspension-disabled-note">
        This account is <strong>disabled but not suspended</strong>: nobody recorded who or why, its
        offline tokens may still be valid and no app was told. Suspend it to finish the job, or re-enable it.</p>` : ''}
      ${stateUnknown ? '<p class="text-sm" style="color:#fcd34d;">The directory could not be read just now, so whether this account is already suspended is not known.</p>' : ''}
      <form method="POST" action="${base}/suspend">
        <div class="form-group">
          <label for="suspension-reason">Reason (optional, shown to the operators and sent to the apps)</label>
          <textarea id="suspension-reason" name="reason" maxlength="${MAX_REASON}" rows="2" placeholder="e.g. phishing page imitating a bank" data-testid="suspension-reason"></textarea>
        </div>
        <button type="submit" class="btn btn-sm btn-danger btn-block" data-testid="user-suspend">Suspend user</button>
      </form>
      ${disabled ? `<form method="POST" action="${base}/unsuspend" style="margin-top:0.5rem;">
        <button type="submit" class="btn btn-sm btn-outline btn-block" data-testid="user-reenable">Re-enable instead</button>
      </form>` : ''}
    </div>`;
}

/** On the form that deletes an account: a suspended one goes only when the operator says so. */
function deleteSuspendedField(user) {
  if (!user || !user.suspension) return '';
  return `
    <div class="form-group">
      <label><input type="checkbox" name="evenIfSuspended" value="true" required style="width:auto;" data-testid="delete-even-if-suspended">
        This account is suspended. Without it the suspension is gone and the person can register again. Delete it all the same.</label>
    </div>`;
}

/** The order to platform-api that goes with it. */
const deletionOrder = (form) => (form.evenIfSuspended === 'true' ? { evenIfSuspended: true } : undefined);

/** The reason from the form: trimmed and cut to what the platform accepts. */
function parseReason(value) {
  return String(value ?? '').trim().slice(0, MAX_REASON);
}

const OUTCOME_LABELS = {
  confirmed: 'confirmed',
  not_configured: 'not notified (declares no suspendUserUrl)',
  failed: 'did NOT confirm',
  unreachable: 'did NOT confirm (unreachable)',
  unknown_app: 'no longer registered',
};

/**
 * The flash after a suspension or a lift, from platform-api's answer. Every
 * app is named with what it made of the news; one that did not confirm turns
 * the flash into a warning that says the account stays suspended and how to
 * retry. One line for each thing to say; the page escapes the text (renderFlash).
 */
function suspensionFlash(result, lifting) {
  const verb = lifting ? 'Suspension not lifted' : 'Not suspended';
  if (!result || !result.ok) {
    const d = (result && result.data) || {};
    const msg = d.message || (d.error && d.error.message) || (typeof d.error === 'string' ? d.error : '') ||
      `platform-api answered ${result ? result.status : 'nothing'}`;
    return { type: 'warning', message: `${verb}: ${msg}` };
  }
  const d = result.data || {};
  const who = d.email || d.userId || 'The account';
  const apps = Array.isArray(d.apps) ? d.apps : [];
  const unconfirmed = Array.isArray(d.unconfirmed) ? d.unconfirmed : [];
  const kc = d.keycloak || {};
  const kcWarnings = Array.isArray(kc.warnings) ? kc.warnings : [];

  let headline;
  if (lifting) {
    headline = `Suspension lifted: ${who} can sign in again.`;
  } else {
    const sessions = kc.sessionsEnded === null || kc.sessionsEnded === undefined ? 'its sessions' : `${kc.sessionsEnded} session${kc.sessionsEnded === 1 ? '' : 's'}`;
    const revoked = Array.isArray(kc.consentsRevoked) ? kc.consentsRevoked.length : 0;
    headline = `${who} is suspended: disabled, ${sessions} ended, ${revoked} consent${revoked === 1 ? '' : 's'} and offline token${revoked === 1 ? '' : 's'} revoked.`;
  }

  const appLine = apps.length === 0
    ? 'The account belongs to no app, so no app was told.'
    : `Apps: ${apps.map((a) => {
        const label = OUTCOME_LABELS[a.outcome] || a.outcome;
        const status = a.status && a.outcome !== 'confirmed' ? ` (${a.status})` : '';
        return `${a.appId} ${label}${status}`;
      }).join('; ')}.`;

  const problems = [];
  if (unconfirmed.length > 0) {
    problems.push(
      `${unconfirmed.join(', ')} did not confirm. ` +
        (lifting
          ? 'The account is enabled regardless; lift it again to re-send the notice.'
          : 'The account stays suspended regardless; suspend again to re-send the notice.'),
    );
  }
  problems.push(...kcWarnings);

  return {
    type: problems.length > 0 ? 'warning' : 'success',
    message: [headline, appLine, ...problems].join('\n'),
  };
}

/**
 * The four POST routes: suspend and lift, from each of the two user pages.
 * Dependencies are handed in so the handlers can be tested without a stack.
 */
function registerSuspensionRoutes(app, { platformApi, requireSuperAdmin }) {
  function handler(lifting, backTo) {
    return async (req, res) => {
      const { userId, appId } = req.params;
      if (!USER_ID_RE.test(userId || '') || (appId !== undefined && !APP_ID_RE.test(appId))) {
        req.session.flash = { type: 'warning', message: 'No such user.' };
        return res.redirect(appId !== undefined ? '/apps' : '/users');
      }
      const back = backTo(req.params);
      const sessionUser = req.session.user || {};
      const actor = String(sessionUser.email || '').trim();
      if (!actor) {
        req.session.flash = { type: 'warning', message: 'Your session carries no email address, so the suspension could not say who did it. Sign in again.' };
        return res.redirect(back);
      }
      if (!lifting && sessionUser.sub && sessionUser.sub === userId) {
        req.session.flash = { type: 'warning', message: 'Not suspended: you cannot suspend your own account.' };
        return res.redirect(back);
      }
      try {
        const result = await platformApi(
          'POST',
          `/api/v1/users/${encodeURIComponent(userId)}/${lifting ? 'unsuspend' : 'suspend'}`,
          lifting ? { actor } : { actor, reason: parseReason(req.body && req.body.reason) },
        );
        req.session.flash = suspensionFlash(result, lifting);
      } catch (err) {
        req.session.flash = { type: 'warning', message: `${lifting ? 'Suspension not lifted' : 'Not suspended'}: ${err.message}` };
      }
      return res.redirect(back);
    };
  }

  const directoryPage = (p) => `/users/${encodeURIComponent(p.userId)}`;
  const appUserPage = (p) => `/apps/${encodeURIComponent(p.appId)}/users/${encodeURIComponent(p.userId)}`;

  app.post('/users/:userId/suspend', requireSuperAdmin, handler(false, directoryPage));
  app.post('/users/:userId/unsuspend', requireSuperAdmin, handler(true, directoryPage));
  app.post('/apps/:appId/users/:userId/suspend', requireSuperAdmin, handler(false, appUserPage));
  app.post('/apps/:appId/users/:userId/unsuspend', requireSuperAdmin, handler(true, appUserPage));
}

module.exports = {
  statusBadge,
  statusCell,
  suspensionBanner,
  suspensionCard,
  deleteSuspendedField,
  deletionOrder,
  suspensionFlash,
  suspensionSummary,
  protectedReason,
  parseReason,
  registerSuspensionRoutes,
  MAX_REASON,
};
