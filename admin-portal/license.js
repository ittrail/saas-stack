// ── Where a licence is bound, and moving it (cluster milestone 0, S4) ───────
//
// A licence is bound by PayGate to the first installation that renews it. This
// is the portal's half: the HOLDER sees where it is bound on a page themed as
// the app and can release it ("Move to a new installation"); the SUPER-ADMIN
// can release any binding from the user directory.
//
//     GET  /apps/:appId/license            the holder's page
//     GET  /apps/:appId/license/release    the confirmation (7-day rule)
//     POST /apps/:appId/license/release    release it (by: 'holder')
//     GET  /users/:userId/apps/:appId/license/release   operator confirmation
//     POST /users/:userId/apps/:appId/license/release   release it (by: 'operator')
//
// The holder routes act ONLY on the signed-in session's own `sub`: they take
// no user id from the URL, the query or the body. The 7-day rule and the
// operator's bypass are PayGate's; the portal only says `by` correctly. The
// POSTs rely on the same protection as the portal's other forms (a SameSite=lax
// session cookie, server.js); there is no per-form token anywhere in the portal.
//
// A release names the installation the licence moves to (Ruling 9): the
// holder MUST enter the new installation's id, so the licence is never left
// open for a copy of an old key to bind first. The operator may leave it empty
// on purpose (the next installation that renews takes it). The id is checked
// here, with PayGate's pattern, before PayGate is called at all.

const { escapeHtml } = require('./util');
const { themeColors, themeVars, isLightColor, FOOTER_STRINGS } = require('./plan');
const { resolveLanguage } = require('./cancel');
const { appStylesheet } = require('./app-css');

// English and German; any other language reads English.
const T = {
  title: { en: 'Licence', de: 'Lizenz' },
  plan: { en: 'Plan', de: 'Tarif' },
  expires: { en: 'Valid until', de: 'Gültig bis' },
  grace: { en: 'Grace period until', de: 'Kulanzfrist bis' },
  binding: { en: 'Installation', de: 'Installation' },
  bound: { en: 'Bound to installation {id}… since {date}', de: 'Gebunden an Installation {id}… seit {date}' },
  unbound: { en: 'Not bound to an installation', de: 'An keine Installation gebunden' },
  move: { en: 'Move to a new installation', de: 'Auf neue Installation umziehen' },
  back: { en: 'Back', de: 'Zurück' },
  confirmTitle: { en: 'Move to a new installation', de: 'Auf neue Installation umziehen' },
  confirmRule: {
    en: 'This moves the licence from installation {id}… to the installation whose id you enter below. That installation takes it over at its next daily check, and the old one cannot use it any more. You can move a licence once every 7 days.',
    de: 'Dies zieht die Lizenz von Installation {id}… auf die Installation um, deren ID Sie unten eingeben. Diese übernimmt sie bei ihrer nächsten täglichen Prüfung, und die alte kann sie nicht mehr verwenden. Eine Lizenz kann nur alle 7 Tage umgezogen werden.',
  },
  confirmOld: {
    en: 'The old installation keeps running unlicensed after its cached key expires.',
    de: 'Die alte Installation läuft ohne Lizenz weiter, sobald ihr zwischengespeicherter Schlüssel abläuft.',
  },
  targetLabel: { en: 'Installation id of the new installation', de: 'Installations-ID der neuen Installation' },
  targetHelp: {
    en: 'Where to find it: in the new installation\'s file {file}, in its startup log line {log}, or in the notice the new installation shows. 26 characters, the letters a–z and the digits 2–7.',
    de: 'Wo Sie sie finden: in der Datei {file} der neuen Installation, in ihrer Startprotokoll-Zeile {log} oder im Hinweis, den die neue Installation anzeigt. 26 Zeichen, die Buchstaben a–z und die Ziffern 2–7.',
  },
  badTarget: {
    en: 'Enter the installation id of the new installation: 26 characters, the letters a–z and the digits 2–7.',
    de: 'Geben Sie die Installations-ID der neuen Installation ein: 26 Zeichen, die Buchstaben a–z und die Ziffern 2–7.',
  },
  confirmButton: { en: 'Move the licence', de: 'Lizenz umziehen' },
  released: {
    en: 'The licence is now bound to installation {id}…. It takes the licence over at its next daily check.',
    de: 'Die Lizenz ist jetzt an Installation {id}… gebunden. Sie übernimmt die Lizenz bei ihrer nächsten täglichen Prüfung.',
  },
  alreadyThere: {
    en: 'The licence is already bound to installation {id}…; nothing changed.',
    de: 'Die Lizenz ist bereits an Installation {id}… gebunden; es hat sich nichts geändert.',
  },
  releaseConflict: {
    en: 'The licence was just moved by another request. Reload the page and check where it is bound now.',
    de: 'Die Lizenz wurde gerade durch eine andere Anfrage umgezogen. Laden Sie die Seite neu und prüfen Sie, wo sie jetzt gebunden ist.',
  },
  notBound: { en: 'The licence was not bound to an installation; nothing to release.', de: 'Die Lizenz war an keine Installation gebunden; es gibt nichts freizugeben.' },
  tooSoon: { en: 'A licence can be moved once every 7 days. The next move is possible from {date}.', de: 'Eine Lizenz kann nur alle 7 Tage umgezogen werden. Der nächste Umzug ist ab {date} möglich.' },
  failed: { en: 'The licence could not be released just now. Try again in a moment.', de: 'Die Lizenz konnte gerade nicht freigegeben werden. Versuchen Sie es gleich noch einmal.' },
  unavailable: { en: 'The licence could not be read just now. Try again in a moment.', de: 'Die Lizenz konnte gerade nicht gelesen werden. Versuchen Sie es gleich noch einmal.' },
  none: { en: 'There is no licence here.', de: 'Hier gibt es keine Lizenz.' },
};

function t(key, lang, vars = {}) {
  const table = T[key];
  const text = (table && (table[lang] || table.en)) || key;
  return text.replace(/\{(\w+)\}/g, (_, k) => (k in vars ? vars[k] : ''));
}

const shortId = (clusterId) => String(clusterId || '').slice(0, 6);

// PayGate's pattern for a cluster id (services/paygate/src/services/license-binding.ts).
const CLUSTER_ID_RE = /^[a-z2-7]{26}$/;

/** What was typed, trimmed and lower-cased (base32 does not care about case). */
const typedClusterId = (raw) => String(raw == null ? '' : raw).trim().toLowerCase();

function day(value) {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? '—' : new Date(ms).toISOString().slice(0, 10);
}

/** The themed document shared by the holder's pages. `body` is trusted HTML. */
function shell({ title, appName, theme, lang, body, platformName, legalName, legalUrls }) {
  const { bg, primary } = themeColors(theme);
  const light = isLightColor(bg);
  const ink = light ? '17,24,39' : '255,255,255';
  const footerLinks = [
    ['legalNotice', legalUrls && legalUrls.imprint],
    ['privacyPolicy', legalUrls && legalUrls.privacy],
    ['terms', legalUrls && legalUrls.terms],
  ]
    .filter(([, url]) => url)
    .map(([key, url]) => `<a href="${escapeHtml(url)}" rel="noopener">${escapeHtml(FOOTER_STRINGS[key][lang] || FOOTER_STRINGS[key].en)}</a>`)
    .join(' &middot; ');
  return `<!DOCTYPE html>
<html lang="${escapeHtml(lang)}" data-ss-portal-page="license">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)} — ${escapeHtml(appName)}</title>
${theme.faviconUrl ? `<link rel="icon" href="${escapeHtml(theme.faviconUrl)}">` : ''}
<style>
:root {${themeVars(theme)}
}
*,*::before,*::after { box-sizing: border-box; }
html, body { margin: 0; padding: 0; min-height: 100vh; background: ${escapeHtml(bg)}; color: rgba(${ink}, 0.85);
  font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; line-height: 1.55; }
header { display: flex; align-items: center; gap: 0.85rem; padding: 1rem 1.5rem; border-bottom: 1px solid rgba(${ink}, 0.1); }
header .name { font-weight: 600; letter-spacing: 0.1rem; text-transform: uppercase; font-size: 0.85rem; flex: 1; }
header img { height: 2rem; }
main { max-width: 36rem; margin: 2rem auto 3rem; padding: 0 1.25rem; }
h1 { font-size: 1.5rem; margin: 0 0 1rem; color: ${light ? '#111827' : '#fff'}; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 0.5rem 1rem; margin: 0 0 1.25rem; }
dt { color: rgba(${ink}, 0.6); } dd { margin: 0; }
.box { padding: 0.9rem 1rem; border-radius: 8px; background: rgba(${ink}, 0.05); border: 1px solid rgba(${ink}, 0.12); margin: 1rem 0; font-size: 0.92rem; }
a { color: ${escapeHtml(primary)}; }
.btn { display: inline-block; margin-top: 1rem; padding: 0.7rem 1.4rem; border-radius: 6px; border: 0; cursor: pointer;
  font: inherit; font-weight: 700; background: ${escapeHtml(primary)}; color: #fff; }
.alert { padding: 0.8rem 1rem; border-radius: 6px; margin: 1rem 0; background: rgba(${ink}, 0.07); border: 1px solid rgba(${ink}, 0.2); }
label { font-weight: 600; }
input[type=text] { font: inherit; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; margin-top: 0.35rem; padding: 0.55rem 0.7rem;
  width: 100%; max-width: 24rem; border-radius: 6px; border: 1px solid rgba(${ink}, 0.25); background: rgba(${ink}, 0.04); color: inherit; }
.help { font-size: 0.85rem; color: rgba(${ink}, 0.6); }
footer { text-align: center; padding: 1.5rem; font-size: 0.75rem; color: rgba(${ink}, 0.45); border-top: 1px solid rgba(${ink}, 0.08); }
footer a { color: rgba(${ink}, 0.6); text-decoration: none; }
</style>
${appStylesheet(theme)}
</head>
<body class="ss-portal-page ss-portal-page-license" data-stack-license-page="1">
<header>
  ${theme.logoUrl ? `<img src="${escapeHtml(theme.logoUrl)}" alt="" onerror="this.remove()">` : ''}
  <div class="name">${escapeHtml(appName)}</div>
</header>
<main>
${body}
</main>
<footer>
  <div>${escapeHtml(platformName || '')}${legalName ? ` &middot; ${escapeHtml(legalName)}` : ''}</div>
  <div>${footerLinks}</div>
</footer>
</body>
</html>`;
}

/** The holder's page: plan, expiry, grace, and where the licence is bound. */
function licensePage({ appId, license, lang = 'en', flash = '', ...chrome }) {
  const bound = Boolean(license.cluster_id);
  const bindingLine = bound
    ? t('bound', lang, { id: `<code>${escapeHtml(shortId(license.cluster_id))}</code>`, date: escapeHtml(day(license.cluster_bound_at)) })
    : t('unbound', lang);
  const body = `
${flash ? `<div class="alert" role="status" data-testid="license-flash">${escapeHtml(flash)}</div>` : ''}
<h1>${escapeHtml(t('title', lang))}</h1>
<dl data-testid="license-summary">
  <dt>${escapeHtml(t('plan', lang))}</dt><dd data-testid="license-plan">${escapeHtml(license.plan || '—')}</dd>
  <dt>${escapeHtml(t('expires', lang))}</dt><dd data-testid="license-expires">${escapeHtml(day(license.expires_at))}</dd>
  <dt>${escapeHtml(t('grace', lang))}</dt><dd data-testid="license-grace">${escapeHtml(day(license.grace_until))}</dd>
  <dt>${escapeHtml(t('binding', lang))}</dt><dd data-testid="license-binding">${bindingLine}</dd>
</dl>
${bound ? `<a class="btn" href="/apps/${encodeURIComponent(appId)}/license/release?lang=${encodeURIComponent(lang)}" data-testid="license-move">${escapeHtml(t('move', lang))}</a>` : ''}
<p><a href="/apps/${encodeURIComponent(appId)}/plan">&larr; ${escapeHtml(t('back', lang))}</a></p>`;
  return shell({ title: t('title', lang), lang, body, ...chrome });
}

/**
 * The holder's confirmation: the new installation's id (required), the 7-day
 * rule and what happens to the old installation.
 */
function releaseConfirmPage({ appId, license, lang = 'en', error = '', ...chrome }) {
  const help = t('targetHelp', lang, { file: '<code>/data/cluster/id</code>', log: '<code>cluster_id=</code>' });
  const body = `
<h1>${escapeHtml(t('confirmTitle', lang))}</h1>
${error ? `<div class="alert" role="alert" data-testid="release-error">${escapeHtml(error)}</div>` : ''}
<div class="box" data-testid="release-rule">
  <p>${t('confirmRule', lang, { id: `<code>${escapeHtml(shortId(license.cluster_id))}</code>` })}</p>
  <p>${escapeHtml(t('confirmOld', lang))}</p>
</div>
<form method="post" action="/apps/${encodeURIComponent(appId)}/license/release">
  <input type="hidden" name="lang" value="${escapeHtml(lang)}">
  <p><label for="cluster_id">${escapeHtml(t('targetLabel', lang))}</label><br>
  <input id="cluster_id" name="cluster_id" type="text" required pattern="[a-z2-7]{26}" minlength="26" maxlength="26" autocomplete="off" spellcheck="false" size="30" data-testid="release-target"></p>
  <p class="help">${help}</p>
  <button type="submit" class="btn" data-testid="release-confirm">${escapeHtml(t('confirmButton', lang))}</button>
</form>
<p><a href="/apps/${encodeURIComponent(appId)}/license?lang=${encodeURIComponent(lang)}">&larr; ${escapeHtml(t('back', lang))}</a></p>`;
  return shell({ title: t('confirmTitle', lang), lang, body, ...chrome });
}

/** The operator's confirmation, in the directory's look (no 7-day rule applies). */
function operatorReleasePage({ user, appId, appName, license, flash = '' }) {
  const email = escapeHtml(user.email || user.userId);
  const back = `/users/${encodeURIComponent(user.userId)}`;
  return `
    ${flash}
    <div class="section" style="max-width:640px;">
      <h1 data-testid="license-release-title">Release licence binding</h1>
      <p class="text-muted"><a href="${back}">&larr; Back to ${email}</a></p>
      <div class="card">
        <form method="POST" action="/users/${encodeURIComponent(user.userId)}/apps/${encodeURIComponent(appId)}/license/release">
          <p>Release the licence of <strong>${email}</strong> in <strong>${escapeHtml(appName || appId)}</strong> from installation <code>${escapeHtml(shortId(license.cluster_id))}</code>&hellip;, bound since ${escapeHtml(day(license.cluster_bound_at))}.</p>
          <p><label for="cluster_id">Installation id of the new installation (optional)</label><br>
          <input id="cluster_id" name="cluster_id" type="text" pattern="[a-z2-7]{26}" maxlength="26" autocomplete="off" spellcheck="false" size="30" data-testid="license-release-target"></p>
          <p class="text-muted text-sm">With an id, the licence is bound to that installation at once and the old one cannot use it any more; the new one collects it at its next renewal. The id is in the new installation's <code>/data/cluster/id</code>, its startup log line <code>cluster_id=</code>, or the notice it shows. Or leave empty to release without a target (the next installation that renews takes it).</p>
          <p class="text-muted text-sm">The holder's 7-day limit does not apply to you. The old installation keeps running unlicensed after its cached key expires.</p>
          <div style="display:flex;gap:0.75rem;margin-top:1rem;">
            <button type="submit" class="btn btn-primary" data-testid="license-release-confirm">Release the binding</button>
            <a class="btn btn-outline" href="${back}">Do nothing</a>
          </div>
        </form>
      </div>
    </div>`;
}

function registerLicenseRoutes(app, deps) {
  const {
    paygateApi, authGatewayApi, platformApi, requireAuth, requireSuperAdmin, layout, renderFlash,
    platformName, legalName, legalUrls,
  } = deps;

  const licencePath = (appId, userId) => `/api/v1/${encodeURIComponent(appId)}/users/${encodeURIComponent(userId)}/license`;

  async function readLicense(appId, userId) {
    const res = await paygateApi('GET', licencePath(appId, userId));
    if (!res.ok && res.status !== 404) throw Object.assign(new Error(t('unavailable', 'en')), { code: 'LICENCE_UNREADABLE' });
    return res.ok && res.data && res.data.data ? res.data.data : null;
  }

  async function chromeFor(appId) {
    const [appRes, themeRes] = await Promise.all([
      platformApi('GET', `/api/v1/apps/${encodeURIComponent(appId)}`).catch(() => null),
      authGatewayApi('GET', `/api/v1/${encodeURIComponent(appId)}/theme`).catch(() => null),
    ]);
    const theme = (themeRes && themeRes.ok && (themeRes.data?.data || themeRes.data)) || {};
    const appName = theme.displayName || (appRes && appRes.ok && appRes.data?.displayName) || appId;
    return { appName, theme, platformName, legalName, legalUrls };
  }

  const langOf = (req) => resolveLanguage(req.query && req.query.lang, req.get ? req.get('accept-language') : '');
  const nothing = (req, res, lang) => chromeFor(req.params.appId).then((chrome) => res.status(404).send(
    shell({ title: t('title', lang), lang, body: `<h1>${escapeHtml(t('title', lang))}</h1><p>${escapeHtml(t('none', lang))}</p>`, ...chrome }),
  ));

  /** The holder's page without a licence to show: PayGate gave no answer, or something broke. */
  const failed = (req, res, lang, err) => {
    const unread = err.code === 'LICENCE_UNREADABLE';
    return res.status(unread ? 503 : 500).send(layout(
      'Licence', `<div class="alert alert-error">${escapeHtml(unread ? t('unavailable', lang) : err.message)}</div>`, req.session.user,
    ));
  };

  // ── The holder: the session's own `sub`, nothing from the request ─────────
  app.get('/apps/:appId/license', requireAuth, async (req, res) => {
    const lang = langOf(req);
    try {
      const license = await readLicense(req.params.appId, req.session.user.sub);
      if (!license) return await nothing(req, res, lang);
      const chrome = await chromeFor(req.params.appId);
      const flash = req.session.licenseFlash || '';
      delete req.session.licenseFlash;
      return res.send(licensePage({ appId: req.params.appId, license, lang, flash, ...chrome }));
    } catch (err) {
      console.error('[license] page error:', err);
      return failed(req, res, lang, err);
    }
  });

  app.get('/apps/:appId/license/release', requireAuth, async (req, res) => {
    const lang = langOf(req);
    // Why the last POST was refused (a missing or malformed id), shown once.
    const error = req.session.licenseReleaseError || '';
    delete req.session.licenseReleaseError;
    try {
      const license = await readLicense(req.params.appId, req.session.user.sub);
      if (!license) return await nothing(req, res, lang);
      if (!license.cluster_id) return res.redirect(`/apps/${encodeURIComponent(req.params.appId)}/license?lang=${encodeURIComponent(lang)}`);
      const chrome = await chromeFor(req.params.appId);
      return res.send(releaseConfirmPage({ appId: req.params.appId, license, lang, error, ...chrome }));
    } catch (err) {
      console.error('[license] confirm error:', err);
      return failed(req, res, lang, err);
    }
  });

  app.post('/apps/:appId/license/release', requireAuth, async (req, res) => {
    const { appId } = req.params;
    const lang = resolveLanguage(req.body && req.body.lang, req.get ? req.get('accept-language') : '');
    const target = typedClusterId(req.body && req.body.cluster_id);
    if (!CLUSTER_ID_RE.test(target)) {
      // Refused here, before PayGate is asked anything: a holder release must
      // name the installation it moves to.
      req.session.licenseReleaseError = t('badTarget', lang);
      return res.redirect(`/apps/${encodeURIComponent(appId)}/license/release?lang=${encodeURIComponent(lang)}`);
    }
    let message;
    try {
      const result = await paygateApi('POST', `${licencePath(appId, req.session.user.sub)}/release`, { by: 'holder', cluster_id: target });
      if (result.ok && result.data?.data?.released) message = t('released', lang, { id: shortId(target) });
      else if (result.ok) message = t('notBound', lang);
      else if (result.status === 409 && result.data?.error === 'RELEASE_TOO_SOON') {
        message = t('tooSoon', lang, { date: day(result.data.next_allowed_at) });
      } else if (result.status === 409 && result.data?.error === 'ALREADY_BOUND_THERE') {
        message = t('alreadyThere', lang, { id: shortId(target) });
      } else if (result.status === 409 && result.data?.error === 'RELEASE_CONFLICT') {
        message = t('releaseConflict', lang);
      } else if (result.status === 404) return await nothing(req, res, lang);
      else message = t('failed', lang);
    } catch (err) {
      console.error('[license] release error:', err);
      message = t('failed', lang);
    }
    req.session.licenseFlash = message;
    return res.redirect(`/apps/${encodeURIComponent(appId)}/license?lang=${encodeURIComponent(lang)}`);
  });

  // ── The operator ──────────────────────────────────────────────────────────
  app.get('/users/:userId/apps/:appId/license/release', requireSuperAdmin, async (req, res) => {
    const { userId, appId } = req.params;
    const back = `/users/${encodeURIComponent(userId)}`;
    try {
      const [license, userRes, chrome] = await Promise.all([
        readLicense(appId, userId),
        authGatewayApi('GET', `/internal/users/${encodeURIComponent(userId)}`),
        chromeFor(appId),
      ]);
      if (!license || !license.cluster_id) {
        req.session.flash = { type: 'warning', message: 'That licence is not bound to an installation.' };
        return res.redirect(back);
      }
      const user = { userId, ...((userRes.ok && userRes.data?.data) || {}) };
      return res.send(layout(
        'Release licence binding',
        operatorReleasePage({ user, appId, appName: chrome.appName, license, flash: renderFlash(res.locals.flash) }),
        req.session.user,
      ));
    } catch (err) {
      req.session.flash = { type: 'warning', message: err.message };
      return res.redirect(back);
    }
  });

  app.post('/users/:userId/apps/:appId/license/release', requireSuperAdmin, async (req, res) => {
    const { userId, appId } = req.params;
    // Optional for the operator: empty is the open release, on purpose.
    const target = typedClusterId(req.body && req.body.cluster_id);
    if (target && !CLUSTER_ID_RE.test(target)) {
      req.session.flash = { type: 'warning', message: 'The installation id must be 26 characters, the letters a–z and the digits 2–7, or empty. Nothing was released.' };
      return res.redirect(`/users/${encodeURIComponent(userId)}/apps/${encodeURIComponent(appId)}/license/release`);
    }
    try {
      const body = target ? { by: 'operator', cluster_id: target } : { by: 'operator' };
      const result = await paygateApi('POST', `${licencePath(appId, userId)}/release`, body);
      if (result.ok && result.data?.data?.released) {
        req.session.flash = {
          type: 'success',
          message: target
            ? `The licence is now bound to installation ${shortId(target)}…; it takes the licence over at its next renewal, and the old installation cannot use it any more.`
            : 'The licence binding is released; the next installation that renews it takes it over.',
        };
      } else if (result.ok) {
        req.session.flash = { type: 'warning', message: 'The licence was not bound; nothing to release.' };
      } else if (result.status === 409 && result.data?.error === 'ALREADY_BOUND_THERE') {
        req.session.flash = { type: 'warning', message: `The licence is already bound to installation ${shortId(target)}…; nothing changed.` };
      } else if (result.status === 409 && result.data?.error === 'RELEASE_CONFLICT') {
        req.session.flash = { type: 'warning', message: t('releaseConflict', 'en') };
      } else {
        const msg = result.data?.message || result.data?.error?.message || `paygate answered ${result.status}`;
        req.session.flash = { type: 'warning', message: `Release failed: ${msg}` };
      }
    } catch (err) {
      req.session.flash = { type: 'warning', message: `Release failed: ${err.message}` };
    }
    return res.redirect(`/users/${encodeURIComponent(userId)}`);
  });
}

module.exports = { registerLicenseRoutes, licensePage, releaseConfirmPage, operatorReleasePage, LICENSE_STRINGS: T };
