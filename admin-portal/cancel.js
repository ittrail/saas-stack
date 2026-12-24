// ── The cancellation page (§ 312k BGB) ──────────────────────────────────────
//
// THE "KÜNDIGUNGSBUTTON". A consumer in Germany who could sign a contract
// online must be able to end it online: from a button labelled "Verträge hier
// kündigen" to a page that asks for nothing a stranger could not give — the
// kind of cancellation, their name, the address they are known by, the
// contract — and a confirmation page whose button reads "jetzt kündigen".
// No sign-in. Pressing it is the cancellation; a confirmation in text form
// follows at once, and the confirmation page can be saved.
//
//     GET  /apps/:appId/cancel            the form (?lang=en|de|fr|es)
//     POST /apps/:appId/cancel            the summary with "jetzt kündigen"
//     POST /apps/:appId/cancel/confirm    the cancellation
//
// The work is PayGate's (`POST /internal/apps/:appId/cancellations`, the
// platform key): it finds the account by address, cancels to the end of the
// term, records the request and mails the confirmation. This page never says
// what was found — the third page reads the same for an address with a plan,
// one without, and one nobody has ever registered — so it cannot be used to
// ask the stack who its customers are.
//
// The summary carries the form's content in a signed token (HMAC with the
// session secret, 30 minutes), so the confirm step needs no session and
// cannot be fed a payload the summary did not show. Both POSTs are rate
// limited per client address.

const crypto = require('crypto');
const { escapeHtml } = require('./util');
const { createRateLimiter, visitorKey } = require('./visitor-limit');
const { themeColors, themeVars, isLightColor, FOOTER_STRINGS } = require('./plan');

const LANGUAGES = ['en', 'de', 'fr', 'es'];
const TOKEN_TTL_MS = 30 * 60 * 1000;

const T = {
  title: { en: 'Cancel a contract', de: 'Vertrag kündigen', fr: 'Résilier un contrat', es: 'Cancelar un contrato' },
  intro: {
    en: 'Cancel your {app} contract here. You do not need to sign in. We will confirm your cancellation by email straight away.',
    de: 'Hier kündigen Sie Ihren Vertrag mit {app}. Sie müssen sich dafür nicht anmelden. Wir bestätigen Ihre Kündigung sofort per E-Mail.',
    fr: 'Résiliez ici votre contrat {app}. Vous n’avez pas besoin de vous connecter. Nous vous confirmerons immédiatement la résiliation par e-mail.',
    es: 'Cancele aquí su contrato de {app}. No necesita iniciar sesión. Le confirmaremos la cancelación por correo electrónico de inmediato.',
  },
  kind: { en: 'Type of cancellation', de: 'Art der Kündigung', fr: 'Type de résiliation', es: 'Tipo de cancelación' },
  ordinary: {
    en: 'Ordinary cancellation, at the end of the current term',
    de: 'Ordentliche Kündigung zum Ende der Laufzeit',
    fr: 'Résiliation ordinaire, à la fin de la période en cours',
    es: 'Cancelación ordinaria, al final del periodo en curso',
  },
  extraordinary: {
    en: 'Extraordinary cancellation for good cause',
    de: 'Außerordentliche Kündigung aus wichtigem Grund',
    fr: 'Résiliation extraordinaire pour motif grave',
    es: 'Cancelación extraordinaria por causa justificada',
  },
  reason: {
    en: 'Reason (required for an extraordinary cancellation)',
    de: 'Grund (für eine außerordentliche Kündigung erforderlich)',
    fr: 'Motif (obligatoire pour une résiliation extraordinaire)',
    es: 'Motivo (obligatorio para una cancelación extraordinaria)',
  },
  name: { en: 'First and last name', de: 'Vor- und Nachname', fr: 'Prénom et nom', es: 'Nombre y apellidos' },
  email: {
    en: 'Email address of your account', de: 'E-Mail-Adresse Ihres Kontos',
    fr: 'Adresse e-mail de votre compte', es: 'Dirección de correo electrónico de su cuenta',
  },
  contract: { en: 'Contract', de: 'Vertrag', fr: 'Contrat', es: 'Contrato' },
  contractName: { en: 'Subscription to {app}', de: 'Abonnement bei {app}', fr: 'Abonnement à {app}', es: 'Suscripción a {app}' },
  contractRef: {
    en: 'Customer or contract number (optional)', de: 'Kunden- oder Vertragsnummer (optional)',
    fr: 'Numéro de client ou de contrat (facultatif)', es: 'Número de cliente o de contrato (opcional)',
  },
  when: { en: 'Cancel as of', de: 'Kündigen zum', fr: 'Résilier à compter du', es: 'Cancelar a partir de' },
  whenValue: {
    en: 'the earliest possible date', de: 'nächstmöglichen Zeitpunkt',
    fr: 'premier terme possible', es: 'la fecha más próxima posible',
  },
  continue: { en: 'Continue', de: 'Weiter', fr: 'Continuer', es: 'Continuar' },
  reviewTitle: {
    en: 'Please check your cancellation', de: 'Bitte prüfen Sie Ihre Kündigung',
    fr: 'Veuillez vérifier votre résiliation', es: 'Compruebe su cancelación',
  },
  reviewIntro: {
    en: 'Your cancellation is sent when you press the button below.',
    de: 'Ihre Kündigung wird abgeschickt, sobald Sie den Knopf unten drücken.',
    fr: 'Votre résiliation est envoyée lorsque vous appuyez sur le bouton ci-dessous.',
    es: 'Su cancelación se envía al pulsar el botón de abajo.',
  },
  // The law fixes the German label; the other languages say the same.
  confirm: { en: 'Cancel now', de: 'jetzt kündigen', fr: 'Résilier maintenant', es: 'Cancelar ahora' },
  edit: { en: 'Change', de: 'Ändern', fr: 'Modifier', es: 'Modificar' },
  doneTitle: {
    en: 'Your cancellation has been received', de: 'Ihre Kündigung ist eingegangen',
    fr: 'Votre résiliation a bien été reçue', es: 'Hemos recibido su cancelación',
  },
  doneText: {
    en: 'We received your cancellation on {at}. We have sent a confirmation to {email}, saying what was cancelled and when it ends. Please keep it.',
    de: 'Ihre Kündigung ist am {at} bei uns eingegangen. Wir haben eine Bestätigung an {email} geschickt, mit dem, was gekündigt wurde, und wann es endet. Bitte bewahren Sie sie auf.',
    fr: 'Nous avons reçu votre résiliation le {at}. Nous avons envoyé une confirmation à {email}, indiquant ce qui a été résilié et à quelle date cela prend fin. Veuillez la conserver.',
    es: 'Hemos recibido su cancelación el {at}. Hemos enviado una confirmación a {email} con lo que se ha cancelado y cuándo finaliza. Consérvela.',
  },
  print: {
    en: 'Print or save this page', de: 'Diese Seite drucken oder speichern',
    fr: 'Imprimer ou enregistrer cette page', es: 'Imprimir o guardar esta página',
  },
  errName: { en: 'Please enter your name.', de: 'Bitte geben Sie Ihren Namen an.', fr: 'Veuillez indiquer votre nom.', es: 'Indique su nombre.' },
  errEmail: {
    en: 'Please enter a valid email address.', de: 'Bitte geben Sie eine gültige E-Mail-Adresse an.',
    fr: 'Veuillez indiquer une adresse e-mail valide.', es: 'Indique una dirección de correo electrónico válida.',
  },
  errReason: {
    en: 'Please state the reason for an extraordinary cancellation.', de: 'Bitte nennen Sie den Grund für die außerordentliche Kündigung.',
    fr: 'Veuillez indiquer le motif de la résiliation extraordinaire.', es: 'Indique el motivo de la cancelación extraordinaria.',
  },
  errExpired: {
    en: 'This page has expired. Please fill in the form again.', de: 'Diese Seite ist abgelaufen. Bitte füllen Sie das Formular erneut aus.',
    fr: 'Cette page a expiré. Veuillez remplir à nouveau le formulaire.', es: 'Esta página ha caducado. Vuelva a rellenar el formulario.',
  },
  errRate: {
    en: 'Too many requests. Please try again in a few minutes.', de: 'Zu viele Anfragen. Bitte versuchen Sie es in einigen Minuten erneut.',
    fr: 'Trop de demandes. Veuillez réessayer dans quelques minutes.', es: 'Demasiadas solicitudes. Inténtelo de nuevo en unos minutos.',
  },
  errSend: {
    en: 'Your cancellation could not be sent just now, so it has NOT been received. Please try again{mail}.',
    de: 'Ihre Kündigung konnte gerade nicht übermittelt werden und ist daher NICHT eingegangen. Bitte versuchen Sie es erneut{mail}.',
    fr: 'Votre résiliation n’a pas pu être transmise et n’a donc PAS été reçue. Veuillez réessayer{mail}.',
    es: 'No se ha podido enviar su cancelación, por lo que NO se ha recibido. Inténtelo de nuevo{mail}.',
  },
  errAddress: {
    en: 'This email address was not accepted, so your cancellation has NOT been received. Please enter another address{mail}.',
    de: 'Diese E-Mail-Adresse wurde nicht angenommen, Ihre Kündigung ist daher NICHT eingegangen. Bitte geben Sie eine andere Adresse an{mail}.',
    fr: 'Cette adresse e-mail n’a pas été acceptée, votre résiliation n’a donc PAS été reçue. Veuillez indiquer une autre adresse{mail}.',
    es: 'No se ha aceptado esta dirección de correo electrónico, por lo que su cancelación NO se ha recibido. Indique otra dirección{mail}.',
  },
  errUnsure: {
    en: 'We received no answer, so it is not certain whether your cancellation has arrived. If it has, the confirmation is on its way by email to {address}. If no email comes within a few minutes, please try again{mail}.',
    de: 'Wir haben keine Antwort erhalten. Es ist daher nicht sicher, ob Ihre Kündigung eingegangen ist. Wenn ja, ist die Bestätigung per E-Mail an {address} unterwegs. Kommt in den nächsten Minuten keine E-Mail, versuchen Sie es bitte erneut{mail}.',
    fr: 'Nous n’avons pas reçu de réponse : il n’est donc pas certain que votre résiliation soit arrivée. Si c’est le cas, la confirmation est en route par e-mail vers {address}. Si aucun e-mail n’arrive dans les prochaines minutes, veuillez réessayer{mail}.',
    es: 'No hemos recibido respuesta, así que no es seguro que su cancelación haya llegado. Si ha llegado, la confirmación va de camino por correo electrónico a {address}. Si en unos minutos no recibe ningún correo, inténtelo de nuevo{mail}.',
  },
  errSendMail: { en: ', or write to {email}', de: ' oder schreiben Sie an {email}', fr: ', ou écrivez à {email}', es: ' o escriba a {email}' },
  unavailable: {
    en: 'This page cannot be shown just now. Please try again in a moment.',
    de: 'Diese Seite kann gerade nicht angezeigt werden. Bitte versuchen Sie es gleich noch einmal.',
    fr: 'Cette page ne peut pas être affichée pour le moment. Veuillez réessayer dans un instant.',
    es: 'Esta página no se puede mostrar en este momento. Vuelva a intentarlo en un instante.',
  },
  notFound: { en: 'No such application.', de: 'Diese Anwendung gibt es nicht.', fr: 'Cette application n’existe pas.', es: 'Esta aplicación no existe.' },
  footerCancel: {
    en: 'Cancel contracts here', de: 'Verträge hier kündigen', fr: 'Résilier un contrat ici', es: 'Cancelar contratos aquí',
  },
};

function t(key, lang, params = {}) {
  const table = T[key] || {};
  let text = table[lang] || table.en || key;
  for (const [k, v] of Object.entries(params)) text = text.split(`{${k}}`).join(v);
  return text;
}

/** `?lang=` first, else the best Accept-Language match among the four, else English. */
function resolveLanguage(queryLang, acceptLanguage) {
  const explicit = String(queryLang || '').trim().toLowerCase();
  if (LANGUAGES.includes(explicit)) return explicit;
  const entries = String(acceptLanguage || '')
    .split(',')
    .map((part) => {
      const [tag, q] = part.trim().split(';');
      const weight = q ? parseFloat(String(q).replace(/^\s*q=/, '')) : 1;
      return { tag: tag.trim().toLowerCase(), weight: Number.isFinite(weight) ? weight : 0 };
    })
    .filter((e) => e.tag)
    .sort((a, b) => b.weight - a.weight);
  for (const { tag } of entries) {
    const base = tag.split('-')[0];
    if (LANGUAGES.includes(base)) return base;
  }
  return 'en';
}

// ── The signed summary ──────────────────────────────────────────────────────

function signToken(secret, payload, now = Date.now()) {
  const body = Buffer.from(JSON.stringify({ ...payload, ts: now })).toString('base64url');
  const mac = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${mac}`;
}

function verifyToken(secret, token, now = Date.now()) {
  const [body, mac] = String(token || '').split('.');
  if (!body || !mac) return null;
  const expected = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
  if (typeof payload.ts !== 'number' || now - payload.ts > TOKEN_TTL_MS || payload.ts - now > 60_000) return null;
  return payload;
}

/** One line of text: a mail repeats it, and its layout is not the sender's to write. */
function oneLine(value, maxLength) {
  return String(value || '').replace(/[\s\p{C}]+/gu, ' ').trim().slice(0, maxLength).trim();
}

/** What the form sent, trimmed, and what is wrong with it (in the page's language). */
function parseForm(body, lang) {
  const form = {
    kind: body.kind === 'extraordinary' ? 'extraordinary' : 'ordinary',
    reason: String(body.reason || '').trim().slice(0, 4000),
    name: oneLine(body.name, 120),
    email: String(body.email || '').trim().slice(0, 320),
    contractRef: oneLine(body.contractRef, 255),
  };
  const errors = [];
  if (!form.name) errors.push(t('errName', lang));
  // Any address a person can have, umlauts included: a stricter rule here would
  // keep somebody from cancelling.
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email)) errors.push(t('errEmail', lang));
  if (form.kind === 'extraordinary' && !form.reason) errors.push(t('errReason', lang));
  return { form, errors };
}

// ── Rate limit ──────────────────────────────────────────────────────────────

// ── Pages ───────────────────────────────────────────────────────────────────

function page({ lang, app, theme, legalUrls, legalName, platformName, body }) {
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
  const switcher = LANGUAGES
    .map((l) => (l === lang ? `<strong>${l.toUpperCase()}</strong>` : `<a href="?lang=${l}">${l.toUpperCase()}</a>`))
    .join(' ');

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(t('title', lang))} — ${escapeHtml(app.name)}</title>
${theme.faviconUrl ? `<link rel="icon" href="${escapeHtml(theme.faviconUrl)}">` : ''}
<style>
:root {${themeVars(theme)}
}
*,*::before,*::after { box-sizing: border-box; }
html, body { margin: 0; padding: 0; min-height: 100vh; background: ${escapeHtml(bg)}; color: rgba(${ink}, 0.85);
  font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; line-height: 1.55; }
header { display: flex; align-items: center; gap: 0.85rem; padding: 1rem 1.5rem; border-bottom: 1px solid rgba(${ink}, 0.1); }
header .name { font-weight: 600; letter-spacing: 0.1rem; text-transform: uppercase; font-size: 0.85rem; flex: 1; }
header .langs { font-size: 0.8rem; } header .langs a { color: rgba(${ink}, 0.6); text-decoration: none; margin-left: 0.35rem; }
header .langs strong { margin-left: 0.35rem; }
header img { height: 2rem; }
main { max-width: 38rem; margin: 2rem auto 3rem; padding: 0 1.25rem; }
h1 { font-size: 1.5rem; margin: 0 0 0.75rem; color: ${light ? '#111827' : '#fff'}; }
label { display: block; font-weight: 600; margin: 1.1rem 0 0.35rem; font-size: 0.95rem; }
input[type=text], input[type=email], textarea { width: 100%; padding: 0.6rem 0.7rem; border-radius: 6px; font: inherit;
  border: 1px solid rgba(${ink}, 0.25); background: rgba(${ink}, 0.04); color: inherit; }
textarea { min-height: 6rem; }
.radio { display: flex; gap: 0.5rem; align-items: flex-start; font-weight: 400; margin: 0.4rem 0; }
.fixed { padding: 0.55rem 0.7rem; border-radius: 6px; background: rgba(${ink}, 0.05); }
.btn { display: inline-block; margin-top: 1.5rem; padding: 0.7rem 1.4rem; border-radius: 6px; border: 0; cursor: pointer;
  font: inherit; font-weight: 600; background: ${escapeHtml(primary)}; color: #fff; text-decoration: none; }
.btn.secondary { background: transparent; color: inherit; border: 1px solid rgba(${ink}, 0.3); margin-left: 0.5rem; }
.errors { padding: 0.8rem 1rem; border-radius: 6px; background: #451a03; color: #fbbf24; margin: 1rem 0; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 0.4rem 1rem; margin: 1rem 0; }
dt { color: rgba(${ink}, 0.6); } dd { margin: 0; word-break: break-word; }
footer { text-align: center; padding: 1.5rem; font-size: 0.75rem; color: rgba(${ink}, 0.45); border-top: 1px solid rgba(${ink}, 0.08); }
footer a { color: rgba(${ink}, 0.6); text-decoration: none; }
@media print { header .langs, .btn { display: none; } }
</style>
</head>
<body data-stack-cancel-page="1">
<header>
  ${theme.logoUrl ? `<img src="${escapeHtml(theme.logoUrl)}" alt="">` : ''}
  <div class="name">${escapeHtml(app.name)}</div>
  <div class="langs">${switcher}</div>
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

function formBody({ lang, app, action, form = {}, errors = [] }) {
  const kind = form.kind === 'extraordinary' ? 'extraordinary' : 'ordinary';
  return `
<h1>${escapeHtml(t('title', lang))}</h1>
<p>${escapeHtml(t('intro', lang, { app: app.name }))}</p>
${errors.length ? `<div class="errors" role="alert" data-testid="cancel-errors">${errors.map(escapeHtml).join('<br>')}</div>` : ''}
<form method="post" action="${escapeHtml(action)}" data-testid="cancel-form">
  <input type="hidden" name="lang" value="${lang}">
  <label>${escapeHtml(t('kind', lang))}</label>
  <label class="radio"><input type="radio" name="kind" value="ordinary"${kind === 'ordinary' ? ' checked' : ''}> ${escapeHtml(t('ordinary', lang))}</label>
  <label class="radio"><input type="radio" name="kind" value="extraordinary"${kind === 'extraordinary' ? ' checked' : ''}> ${escapeHtml(t('extraordinary', lang))}</label>
  <label for="reason">${escapeHtml(t('reason', lang))}</label>
  <textarea id="reason" name="reason" maxlength="4000">${escapeHtml(form.reason || '')}</textarea>
  <label for="name">${escapeHtml(t('name', lang))}</label>
  <input type="text" id="name" name="name" required maxlength="255" autocomplete="name" value="${escapeHtml(form.name || '')}">
  <label for="email">${escapeHtml(t('email', lang))}</label>
  <input type="text" inputmode="email" id="email" name="email" required maxlength="320" autocomplete="email" value="${escapeHtml(form.email || '')}">
  <label>${escapeHtml(t('contract', lang))}</label>
  <div class="fixed">${escapeHtml(t('contractName', lang, { app: app.name }))}</div>
  <label for="contractRef">${escapeHtml(t('contractRef', lang))}</label>
  <input type="text" id="contractRef" name="contractRef" maxlength="255" value="${escapeHtml(form.contractRef || '')}">
  <label>${escapeHtml(t('when', lang))}</label>
  <div class="fixed">${escapeHtml(t('whenValue', lang))}</div>
  <button type="submit" class="btn" data-testid="cancel-continue">${escapeHtml(t('continue', lang))}</button>
</form>`;
}

function reviewBody({ lang, app, action, editUrl, form, token }) {
  const rows = [
    [t('kind', lang), t(form.kind, lang)],
    ...(form.kind === 'extraordinary' ? [[t('reason', lang).replace(/\s*\(.*\)$/, ''), form.reason]] : []),
    [t('name', lang), form.name],
    [t('email', lang), form.email],
    [t('contract', lang), t('contractName', lang, { app: app.name })],
    ...(form.contractRef ? [[t('contractRef', lang).replace(/\s*\(.*\)$/, ''), form.contractRef]] : []),
    [t('when', lang), t('whenValue', lang)],
  ];
  return `
<h1>${escapeHtml(t('reviewTitle', lang))}</h1>
<p>${escapeHtml(t('reviewIntro', lang))}</p>
<dl data-testid="cancel-summary">${rows.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`).join('')}</dl>
<form method="post" action="${escapeHtml(action)}">
  <input type="hidden" name="lang" value="${lang}">
  <input type="hidden" name="token" value="${escapeHtml(token)}">
  <button type="submit" class="btn" data-testid="cancel-confirm">${escapeHtml(t('confirm', lang))}</button>
  <a class="btn secondary" href="${escapeHtml(editUrl)}">${escapeHtml(t('edit', lang))}</a>
</form>`;
}

const INTL = { en: 'en-GB', de: 'de-DE', fr: 'fr-FR', es: 'es-ES' };

function doneBody({ lang, email, receivedAt }) {
  const at = new Date(receivedAt).toLocaleString(INTL[lang], {
    day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC', timeZoneName: 'short',
  });
  return `
<h1 data-testid="cancel-done">${escapeHtml(t('doneTitle', lang))}</h1>
<p>${escapeHtml(t('doneText', lang, { at, email }))}</p>
<button type="button" class="btn" onclick="window.print()">${escapeHtml(t('print', lang))}</button>`;
}

// ── Routes ──────────────────────────────────────────────────────────────────

function registerCancelRoutes(app, deps) {
  const {
    platformApi, authGatewayApi, paygateApi, secret, brandName, brandEmail, legalName, legalUrls,
    allowView = createRateLimiter(60, 60 * 60 * 1000),
    allowConfirm = createRateLimiter(10, 60 * 60 * 1000),
    now = () => Date.now(),
  } = deps;

  async function loadApp(appId) {
    const [appRes, themeRes] = await Promise.all([
      platformApi('GET', `/api/v1/apps/${encodeURIComponent(appId)}`, undefined, { timeoutMs: 5_000 }),
      // The colours: without them the page looks plainer, and that is all.
      authGatewayApi('GET', `/api/v1/${encodeURIComponent(appId)}/theme`, undefined, { timeoutMs: 3_000 }).catch(() => null),
    ]);
    if (!appRes.ok && appRes.status !== 404) throw new Error(`the app lookup answered ${appRes.status}`);
    if (!appRes.ok || !appRes.data || (appRes.data.status && appRes.data.status !== 'active')) return null;
    const theme = (themeRes?.ok && (themeRes.data?.data || themeRes.data)) || {};
    return { app: { id: appId, name: theme.displayName || appRes.data.displayName || appId }, theme };
  }

  function render(res, status, lang, loaded, body) {
    res.status(status).set('Cache-Control', 'no-store').send(page({
      lang, app: loaded.app, theme: loaded.theme, legalUrls, legalName, platformName: brandName, body,
    }));
  }

  /** The app of the page, or null once the visitor has been told why there is none. */
  async function appFor(req, res, lang) {
    let loaded = null;
    try {
      loaded = await loadApp(req.params.appId);
    } catch (err) {
      // A person who wants to cancel must not read that there is nothing to cancel.
      console.error('[cancel] No app to show:', err.message);
      res.status(503).set('Retry-After', '60').send(escapeHtml(t('unavailable', lang)));
      return null;
    }
    if (!loaded) res.status(404).send(escapeHtml(t('notFound', lang)));
    return loaded;
  }

  const base = (appId) => `/apps/${encodeURIComponent(appId)}/cancel`;

  app.get('/apps/:appId/cancel', async (req, res) => {
    const lang = resolveLanguage(req.query.lang, req.get('accept-language'));
    const loaded = await appFor(req, res, lang);
    if (!loaded) return;
    render(res, 200, lang, loaded, formBody({ lang, app: loaded.app, action: base(req.params.appId) }));
  });

  app.post('/apps/:appId/cancel', async (req, res) => {
    const lang = resolveLanguage(req.body.lang, req.get('accept-language'));
    const loaded = await appFor(req, res, lang);
    if (!loaded) return;
    if (!allowView(visitorKey(req))) {
      return render(res, 429, lang, loaded, formBody({ lang, app: loaded.app, action: base(req.params.appId), errors: [t('errRate', lang)] }));
    }
    const { form, errors } = parseForm(req.body, lang);
    if (errors.length) {
      return render(res, 400, lang, loaded, formBody({ lang, app: loaded.app, action: base(req.params.appId), form, errors }));
    }
    const token = signToken(secret, { appId: req.params.appId, lang, ...form }, now());
    render(res, 200, lang, loaded, reviewBody({
      lang, app: loaded.app, form, token,
      action: `${base(req.params.appId)}/confirm`,
      editUrl: `${base(req.params.appId)}?lang=${lang}`,
    }));
  });

  app.post('/apps/:appId/cancel/confirm', async (req, res) => {
    const appId = req.params.appId;
    const lang = resolveLanguage(req.body.lang, req.get('accept-language'));

    const payload = verifyToken(secret, req.body.token, now());
    if (!payload || payload.appId !== appId) {
      const loaded = await appFor(req, res, lang);
      if (!loaded) return;
      return render(res, 400, lang, loaded, formBody({ lang, app: loaded.app, action: base(appId), errors: [t('errExpired', lang)] }));
    }
    // The summary is signed, so its application was there. Who takes the
    // cancellation is PayGate: nothing else has to answer for it to arrive.
    const loaded = (await loadApp(appId).catch(() => null)) || { app: { id: appId, name: appId }, theme: {} };
    const pageLang = LANGUAGES.includes(payload.lang) ? payload.lang : lang;
    if (!allowConfirm(visitorKey(req))) {
      return render(res, 429, pageLang, loaded, reviewBody({
        lang: pageLang, app: loaded.app, form: payload, token: req.body.token,
        action: `${base(appId)}/confirm`, editUrl: `${base(appId)}?lang=${pageLang}`,
      }).replace('<dl', `<div class="errors" role="alert">${escapeHtml(t('errRate', pageLang))}</div><dl`));
    }

    let result;
    try {
      result = await paygateApi('POST', `/internal/apps/${encodeURIComponent(appId)}/cancellations`, {
        name: payload.name,
        email: payload.email,
        kind: payload.kind,
        ...(payload.reason ? { reason: payload.reason } : {}),
        ...(payload.contractRef ? { contractRef: payload.contractRef } : {}),
        locale: pageLang,
      }, { timeoutMs: 30_000 });
    } catch (err) {
      result = { ok: false, status: 0, data: { message: err.message } };
    }
    if (!result.ok) {
      // Refused is NOT received: saying otherwise would be the one lie this page
      // must never tell. Without an answer, or with an error on the way, it may
      // have been: PayGate cancels first and writes the mail after that. The
      // person can press the button again either way.
      const refused = result.status > 0 && result.status < 500;
      console.error('[cancel] paygate refused a cancellation:', result.status, JSON.stringify(result.data).slice(0, 300));
      const mail = brandEmail ? t('errSendMail', pageLang, { email: brandEmail }) : '';
      if (result.status === 400) {
        // Everything else on the form is within PayGate's limits by now, so it is
        // the address. The same button would only be refused again.
        return render(res, 400, pageLang, loaded, formBody({
          lang: pageLang, app: loaded.app, action: base(appId), form: payload, errors: [t('errAddress', pageLang, { mail })],
        }));
      }
      return render(res, 502, pageLang, loaded, reviewBody({
        lang: pageLang, app: loaded.app, form: payload, token: req.body.token,
        action: `${base(appId)}/confirm`, editUrl: `${base(appId)}?lang=${pageLang}`,
      }).replace('<dl', `<div class="errors" role="alert" data-testid="cancel-send-error">${escapeHtml(t(refused ? 'errSend' : 'errUnsure', pageLang, { mail, address: payload.email }))}</div><dl`));
    }
    const receivedAt = result.data?.data?.receivedAt || new Date(now()).toISOString();
    console.log(`[cancel] ${appId}: cancellation ${result.data?.data?.id} received (${result.data?.data?.outcome})`);
    render(res, 200, pageLang, loaded, doneBody({ lang: pageLang, email: payload.email, receivedAt }));
  });
}

module.exports = {
  registerCancelRoutes,
  resolveLanguage,
  signToken,
  verifyToken,
  parseForm,
  CANCEL_STRINGS: T,
  LANGUAGES,
};
