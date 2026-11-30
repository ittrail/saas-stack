// ── The sign-in policy card ─────────────────────────────────────────────────
//
// Rendering and form parsing for the one realm-wide security setting an
// operator used to need Keycloak's admin console for: the password policy,
// whether a second factor is asked, the lockout rule and the session
// lifetimes. `server.js` reads and writes them through the auth-gateway's
// `/internal/realm/policy` (platform key only), which is what writes the
// realm — the portal itself never touches Keycloak for this.

const { escapeHtml } = require('./util');

const NUMBER_FIELDS = {
  // form name → [block, field, min, max]
  minLength: ['password', 'minLength', 0, 256],
  maxLength: ['password', 'maxLength', 0, 1024],
  digits: ['password', 'digits', 0, 64],
  upperCase: ['password', 'upperCase', 0, 64],
  lowerCase: ['password', 'lowerCase', 0, 64],
  specialChars: ['password', 'specialChars', 0, 64],
  history: ['password', 'history', 0, 100],
  expiryDays: ['password', 'expiryDays', 0, 3650],
  failureFactor: ['bruteForce', 'failureFactor', 1, 1000],
  waitIncrementMinutes: ['bruteForce', 'waitIncrementSeconds', 1, 1440],
  maxFailureWaitMinutes: ['bruteForce', 'maxFailureWaitSeconds', 1, 10080],
  maxDeltaTimeHours: ['bruteForce', 'maxDeltaTimeSeconds', 1, 720],
  idleMinutes: ['sessions', 'idleSeconds', 1, 43200],
  maxHours: ['sessions', 'maxSeconds', 1, 8760],
};
const SCALE = { waitIncrementMinutes: 60, maxFailureWaitMinutes: 60, maxDeltaTimeHours: 3600, idleMinutes: 60, maxHours: 3600 };

/**
 * The form → the gateway's update. Every block is sent, because the form
 * shows every block; a number left blank is "no such rule" for the password
 * terms, and refused for the lockout and session numbers (a realm has to
 * carry some value there).
 */
function parsePolicyForm(body) {
  const update = { password: {}, bruteForce: {}, sessions: {} };
  const errors = [];
  for (const [name, [block, field, min, max]] of Object.entries(NUMBER_FIELDS)) {
    const raw = String(body[name] ?? '').trim();
    if (raw === '') {
      if (block !== 'password') errors.push(`${name} is required`);
      continue;
    }
    const n = Number.parseInt(raw, 10);
    if (!Number.isFinite(n) || n < min || n > max) {
      errors.push(`${name} must be a whole number between ${min} and ${max}`);
      continue;
    }
    const scaled = n * (SCALE[name] || 1);
    if (block === 'password' && scaled === 0) continue;
    update[block][field] = scaled;
  }
  update.password.notUsername = body.notUsername === 'true';
  update.password.notEmail = body.notEmail === 'true';
  update.bruteForce.enabled = body.bruteForceEnabled === 'true';
  update.bruteForce.permanentLockout = body.permanentLockout === 'true';
  const mfa = String(body.mfa || '');
  if (['off', 'optional', 'required'].includes(mfa)) update.mfa = mfa;
  else errors.push('mfa must be off, optional or required');
  return { update, errors };
}

function num(v, scale = 1) {
  if (v === undefined || v === null || v === '') return '';
  return String(Math.round(Number(v) / scale));
}

function signInPolicyCard(policy, error) {
  if (error) {
    return `<div class="card"><p class="text-muted">The sign-in policy could not be read: ${escapeHtml(error)}</p></div>`;
  }
  const p = policy.password || {};
  const b = policy.bruteForce || {};
  const s = policy.sessions || {};
  const mfa = policy.mfa || 'optional';
  const numberInput = (name, value, placeholder, min = 0) =>
    `<input type="number" name="${name}" value="${escapeHtml(value)}" min="${min}" placeholder="${escapeHtml(placeholder)}" data-testid="policy-${name}">`;
  const checkbox = (name, checked, label) =>
    `<label style="color:#d1d5db;font-size:0.9rem;display:block;margin-top:0.4rem;"><input type="checkbox" name="${name}" value="true"${checked ? ' checked' : ''} style="width:auto;margin-right:0.4rem;" data-testid="policy-${name}"> ${label}</label>`;
  const radio = (value, label, hint) =>
    `<label style="color:#d1d5db;font-size:0.9rem;display:block;margin-top:0.4rem;"><input type="radio" name="mfa" value="${value}"${mfa === value ? ' checked' : ''} style="width:auto;margin-right:0.4rem;" data-testid="policy-mfa-${value}"> <strong>${label}</strong> <span class="text-muted">&mdash; ${hint}</span></label>`;

  return `
    <div class="card" data-testid="sign-in-policy">
      <form method="POST" action="/settings/sign-in-policy">
        <h3>Passwords</h3>
        <p class="text-sm text-muted">A blank field is no rule. Applies to new passwords; nobody is signed out.</p>
        <div class="grid-3">
          <div class="form-group"><label>Minimum length</label>${numberInput('minLength', num(p.minLength), 'e.g. 12')}</div>
          <div class="form-group"><label>Maximum length</label>${numberInput('maxLength', num(p.maxLength), 'none')}</div>
          <div class="form-group"><label>Digits, at least</label>${numberInput('digits', num(p.digits), '0')}</div>
          <div class="form-group"><label>Upper-case letters, at least</label>${numberInput('upperCase', num(p.upperCase), '0')}</div>
          <div class="form-group"><label>Lower-case letters, at least</label>${numberInput('lowerCase', num(p.lowerCase), '0')}</div>
          <div class="form-group"><label>Special characters, at least</label>${numberInput('specialChars', num(p.specialChars), '0')}</div>
          <div class="form-group"><label>Not one of the last … passwords</label>${numberInput('history', num(p.history), 'no history')}</div>
          <div class="form-group"><label>Must be changed after … days</label>${numberInput('expiryDays', num(p.expiryDays), 'never')}</div>
        </div>
        ${checkbox('notUsername', p.notUsername, 'May not be the username')}
        ${checkbox('notEmail', p.notEmail, 'May not be the e-mail address')}

        <h3 style="margin-top:1.5rem;">Second factor</h3>
        ${radio('off', 'Off', 'never asked; the account console offers no authenticator')}
        ${radio('optional', 'Optional', 'asked of everyone who set an authenticator up in their account console')}
        ${radio('required', 'Required', 'everyone; an account without an authenticator sets one up at its next sign-in')}

        <h3 style="margin-top:1.5rem;">Failed sign-ins</h3>
        ${checkbox('bruteForceEnabled', b.enabled, 'Lock an account after repeated failures')}
        <div class="grid-3" style="margin-top:0.75rem;">
          <div class="form-group"><label>Failures before a lockout</label>${numberInput('failureFactor', num(b.failureFactor), '5', 1)}</div>
          <div class="form-group"><label>Each lockout longer by (minutes)</label>${numberInput('waitIncrementMinutes', num(b.waitIncrementSeconds, 60), '1', 1)}</div>
          <div class="form-group"><label>Longest lockout (minutes)</label>${numberInput('maxFailureWaitMinutes', num(b.maxFailureWaitSeconds, 60), '15', 1)}</div>
          <div class="form-group"><label>Failures forgotten after (hours)</label>${numberInput('maxDeltaTimeHours', num(b.maxDeltaTimeSeconds, 3600), '12', 1)}</div>
        </div>
        ${checkbox('permanentLockout', b.permanentLockout, 'Lock permanently instead (an operator re-enables the account here)')}

        <h3 style="margin-top:1.5rem;">Sessions</h3>
        <div class="grid-2">
          <div class="form-group"><label>Signed out after … minutes without activity</label>${numberInput('idleMinutes', num(s.idleSeconds, 60), '30', 1)}</div>
          <div class="form-group"><label>…and after … hours in any case</label>${numberInput('maxHours', num(s.maxSeconds, 3600), '10', 1)}</div>
        </div>

        <button type="submit" class="btn btn-primary" data-testid="policy-save">Save sign-in policy</button>
      </form>
    </div>`;
}

module.exports = { signInPolicyCard, parsePolicyForm };
