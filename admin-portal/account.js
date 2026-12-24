// The signed-in person's OWN account, on the stack: what the stack holds
// about them across every app, a copy of it, and the way out.
//
// Keycloak's account console covers the identity — password, sessions,
// devices, linked providers. What it cannot do is reach past the identity:
// its "Delete account" runs Keycloak's own required action, which removes
// the Keycloak user AND NOTHING ELSE, leaving every app's data, the billing
// rows and the consent records behind under an id nobody can resolve any
// more (docs/authentication.md, "Data export and deletion"). The login theme's delete-account-confirm.ftl therefore
// sends the person here, and this page runs the Platform API's real erasure —
// every app's deleteUserUrl, PayGate's erasure, the consent erasure, then the
// identity — for the session's own `sub` and no other.
//
// Why the portal server and not a user-token route on platform-api: the
// erasure is behind PLATFORM_ADMIN_KEY, a stack-wide credential that must
// never reach a browser. This server already holds it for the operator
// screens, and it knows who is asking from the OIDC session it verified
// itself. The scope check is one line — the id comes from the session, never
// from the request — and the same page serves the Art. 20 copy the same way.

const { escapeHtml } = require('./util');
const { layout, renderFlash } = require('./views');
const { requireAuth } = require('./auth');
const { platformApi, authGatewayApi, paygateApi, EVERY_APP_MS } = require('./api');
const { ACCOUNT_CONSOLE_URL, BRAND_NAME } = require('./config');
const { resolveLanguage } = require('./cancel');

// ── The deletion pages in four languages (order S20) ────────────────────────
//
// An app that lets people sign up must let them start deleting the account
// from inside it (App Store rule 5.1.1(v)); `deleteAccountUrl()` in every SDK
// links HERE, with `?app=<appId>` so the page can send the person back, and
// `?lang=`. The page is the stack's cross-app erasure, never Keycloak's
// identity-only `delete_account` (see the top of this file).
const D = {
  title: { en: 'Delete your account', de: 'Konto löschen', fr: 'Supprimer votre compte', es: 'Eliminar su cuenta' },
  irreversible: { en: 'This cannot be undone.', de: 'Das kann nicht rückgängig gemacht werden.', fr: 'Cette action est irréversible.', es: 'Esta acción no se puede deshacer.' },
  intro: { en: 'Deleting {email} will, in this order:', de: 'Das Löschen von {email} bewirkt in dieser Reihenfolge:', fr: 'La suppression de {email} entraîne, dans cet ordre :', es: 'Eliminar {email} supone, en este orden:' },
  noApps: {
    en: 'Remove your sign-in. You have not used any application, so there is no application data to remove.',
    de: 'Ihre Anmeldung wird entfernt. Sie haben keine Anwendung genutzt, daher gibt es keine Anwendungsdaten zu löschen.',
    fr: 'Votre identifiant est supprimé. Vous n’avez utilisé aucune application, il n’y a donc aucune donnée d’application à supprimer.',
    es: 'Se elimina su acceso. No ha utilizado ninguna aplicación, así que no hay datos de aplicaciones que borrar.',
  },
  askApps: { en: 'Ask {apps} to delete everything stored about you.', de: '{apps} werden aufgefordert, alles über Sie Gespeicherte zu löschen.', fr: '{apps} sont invitées à supprimer tout ce qui est enregistré à votre sujet.', es: 'Se pide a {apps} que borren todo lo almacenado sobre usted.' },
  cancelSubs: {
    en: 'Cancel your subscriptions ({apps}) and erase your billing records, keeping invoices only as tax law requires and without your name or address.',
    de: 'Ihre Abonnements ({apps}) werden beendet und Ihre Abrechnungsdaten gelöscht; Rechnungen bleiben nur so lange, wie das Steuerrecht es verlangt, und ohne Ihren Namen oder Ihre Anschrift.',
    fr: 'Vos abonnements ({apps}) sont résiliés et vos données de facturation effacées ; les factures ne sont conservées que le temps exigé par le droit fiscal, sans votre nom ni votre adresse.',
    es: 'Se cancelan sus suscripciones ({apps}) y se borran sus datos de facturación; las facturas solo se conservan el tiempo que exige la ley fiscal y sin su nombre ni su dirección.',
  },
  eraseBilling: {
    en: 'Erase your billing records, keeping invoices only as tax law requires and without your name or address.',
    de: 'Ihre Abrechnungsdaten werden gelöscht; Rechnungen bleiben nur so lange, wie das Steuerrecht es verlangt, und ohne Ihren Namen oder Ihre Anschrift.',
    fr: 'Vos données de facturation sont effacées ; les factures ne sont conservées que le temps exigé par le droit fiscal, sans votre nom ni votre adresse.',
    es: 'Se borran sus datos de facturación; las facturas solo se conservan el tiempo que exige la ley fiscal y sin su nombre ni su dirección.',
  },
  eraseConsents: { en: 'Erase your consent records.', de: 'Ihre Einwilligungsnachweise werden gelöscht.', fr: 'Vos enregistrements de consentement sont effacés.', es: 'Se borran sus registros de consentimiento.' },
  deleteSignIn: { en: 'Delete your sign-in. You will be signed out everywhere.', de: 'Ihre Anmeldung wird gelöscht. Sie werden überall abgemeldet.', fr: 'Votre identifiant est supprimé. Vous serez déconnecté partout.', es: 'Se elimina su acceso. Se cerrará su sesión en todas partes.' },
  typeEmail: { en: 'Type your email address to confirm', de: 'Geben Sie zur Bestätigung Ihre E-Mail-Adresse ein', fr: 'Saisissez votre adresse e-mail pour confirmer', es: 'Escriba su dirección de correo electrónico para confirmar' },
  confirm: { en: 'Delete my account permanently', de: 'Konto endgültig löschen', fr: 'Supprimer définitivement mon compte', es: 'Eliminar mi cuenta definitivamente' },
  keep: { en: 'Keep my account', de: 'Konto behalten', fr: 'Conserver mon compte', es: 'Conservar mi cuenta' },
  mismatch: { en: 'The address you typed does not match your account. Nothing was deleted.', de: 'Die eingegebene Adresse passt nicht zu Ihrem Konto. Es wurde nichts gelöscht.', fr: 'L’adresse saisie ne correspond pas à votre compte. Rien n’a été supprimé.', es: 'La dirección escrita no coincide con su cuenta. No se ha borrado nada.' },
  notDeleted: { en: 'Your account was NOT deleted: {reason} Nothing is half-done; you can try again.', de: 'Ihr Konto wurde NICHT gelöscht: {reason} Nichts ist halb erledigt; Sie können es erneut versuchen.', fr: 'Votre compte n’a PAS été supprimé : {reason} Rien n’est fait à moitié ; vous pouvez réessayer.', es: 'Su cuenta NO se ha eliminado: {reason} Nada ha quedado a medias; puede intentarlo de nuevo.' },
  unreadable: {
    en: 'Your account could not be read just now.',
    de: 'Ihr Konto konnte gerade nicht gelesen werden.',
    fr: 'Votre compte n’a pas pu être lu pour le moment.',
    es: 'Su cuenta no se ha podido leer en este momento.',
  },
  doneTitle: { en: 'Your account has been deleted', de: 'Ihr Konto wurde gelöscht', fr: 'Votre compte a été supprimé', es: 'Su cuenta se ha eliminado' },
  doneText: { en: 'Your sign-in is gone and you have been signed out everywhere.', de: 'Ihre Anmeldung ist gelöscht, und Sie wurden überall abgemeldet.', fr: 'Votre identifiant a été supprimé et vous avez été déconnecté partout.', es: 'Su acceso se ha eliminado y se ha cerrado su sesión en todas partes.' },
  unconfirmed: {
    en: 'Not confirmed yet: {apps}. Data about you may still be stored there; the operator of this site can ask again.',
    de: 'Noch nicht bestätigt: {apps}. Dort können noch Daten über Sie gespeichert sein; der Betreiber dieser Seite kann die Löschung erneut anfordern.',
    fr: 'Pas encore confirmé : {apps}. Des données à votre sujet peuvent encore y être enregistrées ; l’exploitant de ce site peut renouveler la demande.',
    es: 'Aún sin confirmar: {apps}. Allí pueden quedar datos sobre usted; el operador de este sitio puede volver a pedir su eliminación.',
  },
  doneInvoices: { en: 'Invoices that tax law requires us to keep were retained without your name or address.', de: 'Rechnungen, die wir nach Steuerrecht aufbewahren müssen, bleiben ohne Ihren Namen oder Ihre Anschrift erhalten.', fr: 'Les factures que le droit fiscal nous oblige à conserver ont été gardées sans votre nom ni votre adresse.', es: 'Las facturas que la ley fiscal nos obliga a conservar se han guardado sin su nombre ni su dirección.' },
  backTo: { en: 'Back to {app}', de: 'Zurück zu {app}', fr: 'Retour à {app}', es: 'Volver a {app}' },
};

function d(key, lang, params = {}) {
  let text = (D[key] && (D[key][lang] || D[key].en)) || key;
  for (const [k, v] of Object.entries(params)) text = text.split(`{${k}}`).join(v);
  return text;
}

/** Where "keep" and "back" go: the app the person came from, when it has a home. */
function appHome(me, appId) {
  const record = appId ? me.apps.find((a) => a.appId === appId) : null;
  return record && record.domain ? { name: record.displayName || record.appId, url: `https://${record.domain}` } : null;
}

/** The two query parameters the deep link carries, kept across the POST and the redirect. */
function deleteQuery(lang, appId) {
  const params = new URLSearchParams();
  if (lang && lang !== 'en') params.set('lang', lang);
  if (appId) params.set('app', appId);
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

function accountPage({ user, memberOf, appNames, perApp, flash }) {
  const rows = perApp.map((e) => {
    const sub = e.subscription;
    const tier = sub ? escapeHtml(String(sub.tier || 'free')) : '&mdash;';
    const status = sub ? escapeHtml(String(sub.status || '')) : '';
    return `<tr>
      <td style="color:#fff;">${escapeHtml(appNames.get(e.appId) || e.appId)}</td>
      <td>${tier}${status ? ` <span class="text-muted text-sm">(${status})</span>` : ''}</td>
      <td><a class="btn btn-sm btn-outline" href="/apps/${escapeHtml(e.appId)}/plan">Manage plan</a></td>
    </tr>`;
  }).join('');

  return `
    ${flash}
    <div class="section">
      <h1 data-testid="account-email">${escapeHtml(user.email || '')}</h1>
      <p class="text-muted">Your account on ${escapeHtml(BRAND_NAME)}, everywhere it exists.</p>
    </div>

    <div class="grid-2 section">
      <div class="card">
        <h3>Sign-in and security</h3>
        <p class="text-muted text-sm">Password, passkeys, second factors, signed-in devices and linked sign-in providers live in the account console.</p>
        <a class="btn btn-sm btn-outline" href="${escapeHtml(ACCOUNT_CONSOLE_URL)}">Open the account console</a>
      </div>
      <div class="card">
        <h3>Your applications</h3>
        ${perApp.length === 0
          ? '<p class="text-muted text-sm">You have not signed in to any application yet.</p>'
          : `<table data-testid="account-apps"><thead><tr><th>Application</th><th>Plan</th><th></th></tr></thead><tbody>${rows}</tbody></table>`}
      </div>
    </div>

    <div class="grid-2 section">
      <div class="card">
        <h3 style="color:#60a5fa;">A copy of your data</h3>
        <p class="text-muted text-sm">
          Everything the platform and each application hold about you &mdash; your identity, what each
          application stores, your subscriptions, invoices and credits, and every consent you gave &mdash;
          as one JSON file (Art. 20 GDPR).
        </p>
        ${memberOf.length === 0
          ? '<p class="text-muted text-sm">There is nothing to export until you have used an application.</p>'
          : `<form method="POST" action="/account/export"><button type="submit" class="btn btn-sm btn-primary" data-testid="account-export">Download my data</button></form>`}
      </div>
      <div class="card">
        <h3 style="color:#fca5a5;">Delete your account</h3>
        <p class="text-muted text-sm">
          Removes your data from every application you use, cancels any subscription, erases your
          billing and consent records, and then deletes your sign-in. Invoices are kept for as long as
          tax law requires, with your name and address removed. This cannot be undone.
        </p>
        <a class="btn btn-sm btn-danger" href="/account/delete" data-testid="account-delete">Delete my account&hellip;</a>
      </div>
    </div>`;
}

function deletePage({ user, memberOf, appNames, perApp, flash, lang = 'en', appId = '', home = null }) {
  const live = perApp.filter((e) => e.subscription && e.subscription.providerSubscriptionId);
  const names = (list) => list.map((a) => `<strong>${escapeHtml(appNames.get(a) || a)}</strong>`).join(', ');
  return `
    ${flash}
    <div class="section" style="max-width:640px;">
      <h1>${escapeHtml(d('title', lang))}</h1>
      <div class="alert alert-error" style="margin:1rem 0;">${escapeHtml(d('irreversible', lang))}</div>
      <div class="card">
        <p>${d('intro', lang, { email: `<strong>${escapeHtml(user.email || '')}</strong>` })}</p>
        <ol style="margin:0.75rem 0 0.75rem 1.25rem;line-height:1.7;">
          ${memberOf.length === 0
            ? `<li>${escapeHtml(d('noApps', lang))}</li>`
            : `<li>${d('askApps', lang, { apps: names(memberOf) })}</li>
               <li>${live.length > 0 ? d('cancelSubs', lang, { apps: live.map((e) => escapeHtml(appNames.get(e.appId) || e.appId)).join(', ') }) : escapeHtml(d('eraseBilling', lang))}</li>
               <li>${escapeHtml(d('eraseConsents', lang))}</li>
               <li>${escapeHtml(d('deleteSignIn', lang))}</li>`}
        </ol>
        <form method="POST" action="/account/delete" style="margin-top:1rem;">
          <input type="hidden" name="lang" value="${escapeHtml(lang)}">
          <input type="hidden" name="app" value="${escapeHtml(appId)}">
          <div class="form-group">
            <label for="confirm">${escapeHtml(d('typeEmail', lang))}</label>
            <input type="text" id="confirm" name="confirm" autocomplete="off" required placeholder="${escapeHtml(user.email || '')}">
          </div>
          <div style="display:flex;gap:0.75rem;flex-wrap:wrap;">
            <button type="submit" class="btn btn-danger" data-testid="account-delete-confirm">${escapeHtml(d('confirm', lang))}</button>
            <a class="btn btn-outline" href="${escapeHtml(home ? home.url : '/account')}">${escapeHtml(d('keep', lang))}</a>
          </div>
        </form>
      </div>
    </div>`;
}

function deletedPage(result, lang = 'en', home = null) {
  const apps = Array.isArray(result?.apps) ? result.apps : [];
  const unconfirmed = Array.isArray(result?.unconfirmed) ? result.unconfirmed : [];
  return `
    <div class="section" style="max-width:640px;">
      <h1 data-testid="account-deleted">${escapeHtml(d('doneTitle', lang))}</h1>
      <div class="card">
        <p>${escapeHtml(d('doneText', lang))}</p>
        ${apps.length > 0
          ? `<ul style="margin:0.75rem 0 0 1.25rem;line-height:1.7;">${apps.map((a) => `<li>${escapeHtml(a.appId)}: ${escapeHtml(String(a.appDeletion || ''))}</li>`).join('')}</ul>`
          : ''}
        ${unconfirmed.length > 0
          ? `<div class="alert alert-warning" style="margin-top:1rem;" data-testid="account-unconfirmed">${escapeHtml(d('unconfirmed', lang, { apps: unconfirmed.join(', ') }))}</div>`
          : ''}
        <p class="text-muted text-sm" style="margin-top:1rem;">${escapeHtml(d('doneInvoices', lang))}</p>
        ${home ? `<p style="margin-top:1rem;"><a class="btn btn-outline" href="${escapeHtml(home.url)}">${escapeHtml(d('backTo', lang, { app: home.name }))}</a></p>` : ''}
      </div>
    </div>`;
}

/**
 * What the stack holds about the session's own person, per app. Without an
 * answer about the apps it throws: an empty list means "has never used one",
 * and a deletion believes it and removes the sign-in alone.
 */
async function whoAmI(userId) {
  const [appsRes, meRes] = await Promise.all([
    platformApi('GET', '/api/v1/apps'),
    authGatewayApi('GET', `/internal/users/${encodeURIComponent(userId)}`),
  ]);
  if (!meRes.ok) {
    console.error(`[account] The user lookup for ${userId} answered ${meRes.status}`);
    throw Object.assign(new Error(d('unreadable', 'en')), { code: 'ACCOUNT_UNREADABLE' });
  }
  const apps = appsRes.ok ? (appsRes.data?.apps || []) : [];
  const appNames = new Map(apps.map((a) => [a.appId, a.displayName || a.appId]));
  const memberOf = meRes.data?.data?.apps || [];
  const perApp = await Promise.all(memberOf.map(async (appId) => {
    const subRes = await paygateApi('GET', `/api/v1/${encodeURIComponent(appId)}/users/${encodeURIComponent(userId)}/subscription`);
    return { appId, subscription: subRes.ok ? (subRes.data?.data || null) : null };
  }));
  return { apps, appNames, memberOf, perApp };
}

const unreadable = (err) => err.code === 'ACCOUNT_UNREADABLE';
const reasonIn = (err, lang) => (unreadable(err) ? d('unreadable', lang) : err.message);

function registerAccountRoutes(app) {
  app.get('/account', requireAuth, async (req, res) => {
    const user = req.session.user;
    try {
      const me = await whoAmI(user.sub);
      res.send(layout('Your account', accountPage({ user, ...me, flash: renderFlash(res.locals.flash) }), user));
    } catch (err) {
      console.error('[account] page error:', err);
      const text = unreadable(err) ? `${err.message} Please try again in a moment.` : `Your account could not be loaded: ${err.message}`;
      res.status(unreadable(err) ? 503 : 500).send(layout('Your account', `<div class="alert alert-error">${escapeHtml(text)}</div>`, user));
    }
  });

  // Art. 20: the platform-api export, for the session's own id. The route is
  // app-scoped in its path and user-scoped in what it returns (every app the
  // person is in), so any app they belong to serves as the path element.
  app.post('/account/export', requireAuth, async (req, res) => {
    const user = req.session.user;
    try {
      const me = await whoAmI(user.sub);
      const via = me.memberOf[0];
      if (!via) {
        req.session.flash = { type: 'warning', message: 'There is nothing to export until you have used an application.' };
        return res.redirect('/account');
      }
      const result = await platformApi('POST', `/api/v1/apps/${encodeURIComponent(via)}/users/${encodeURIComponent(user.sub)}/export`, undefined, { timeoutMs: EVERY_APP_MS });
      if (!result.ok) {
        req.session.flash = { type: 'warning', message: `The export failed: ${result.data?.message || result.data?.error?.message || `platform-api answered ${result.status}`}` };
        return res.redirect('/account');
      }
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', `attachment; filename="my-data-${user.sub}.json"`);
      res.send(JSON.stringify(result.data, null, 2));
    } catch (err) {
      req.session.flash = { type: 'warning', message: `The export failed: ${err.message}` };
      res.redirect('/account');
    }
  });

  // The deep link apps put in their account settings (deleteAccountUrl()):
  // signed out, the sign-in brings the person straight back here, with
  // `?app=` and `?lang=` intact (requireAuth keeps the whole path).
  app.get('/account/delete', requireAuth, async (req, res) => {
    const user = req.session.user;
    const lang = resolveLanguage(req.query.lang, req.get('accept-language'));
    const appId = /^[a-z0-9-]{1,50}$/.test(String(req.query.app || '')) ? String(req.query.app) : '';
    try {
      const me = await whoAmI(user.sub);
      res.send(layout(d('title', lang), deletePage({
        user, ...me, flash: renderFlash(res.locals.flash), lang, appId, home: appHome(me, appId),
      }), user, { lang }));
    } catch (err) {
      res.status(unreadable(err) ? 503 : 500).send(layout(d('title', lang), `<div class="alert alert-error">${escapeHtml(reasonIn(err, lang))}</div>`, user, { lang }));
    }
  });

  // Art. 17, for the session's own id and no other: the id never comes from
  // the request. The confirmation is the typed address, so a stray click on a
  // stale tab cannot do it.
  app.post('/account/delete', requireAuth, async (req, res) => {
    const user = req.session.user;
    const lang = resolveLanguage(req.body?.lang, req.get('accept-language'));
    const appId = /^[a-z0-9-]{1,50}$/.test(String(req.body?.app || '')) ? String(req.body.app) : '';
    const back = `/account/delete${deleteQuery(lang, appId)}`;
    const typed = String(req.body?.confirm || '').trim().toLowerCase();
    if (!user.email || typed !== String(user.email).toLowerCase()) {
      req.session.flash = { type: 'warning', message: d('mismatch', lang) };
      return res.redirect(back);
    }
    try {
      const me = await whoAmI(user.sub);
      // The webhook-first erasure, across every app. It is addressed through
      // one of the person's apps; who is in none is erased through any.
      const via = me.memberOf[0] ?? me.apps[0]?.appId;
      if (!via) throw new Error('no application is registered on this stack, so the identity cannot be addressed');
      const result = await platformApi('POST', `/api/v1/apps/${encodeURIComponent(via)}/users/${encodeURIComponent(user.sub)}/delete`, undefined, { timeoutMs: EVERY_APP_MS });
      if (!result.ok) {
        const msg = result.data?.message || result.data?.error?.message || `the platform answered ${result.status}`;
        req.session.flash = { type: 'warning', message: d('notDeleted', lang, { reason: msg }) };
        return res.redirect(back);
      }
      console.warn(`[account] ${user.sub} deleted their own account`);
      const page = layout(d('doneTitle', lang), deletedPage(result.data, lang, appHome(me, appId)), null, { lang });
      req.session.destroy(() => res.send(page));
    } catch (err) {
      req.session.flash = { type: 'warning', message: d('notDeleted', lang, { reason: reasonIn(err, lang) }) };
      res.redirect(back);
    }
  });
}

module.exports = { registerAccountRoutes, deletePage, deletedPage, DELETE_STRINGS: D };
