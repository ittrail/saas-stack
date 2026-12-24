// ── The order page (order S21) ──────────────────────────────────────────────
//
// THE BUTTON THAT MAKES THE CONTRACT. Under § 312j BGB / § 8 FAGG (CJEU
// C-249/21) only the words on the order button count, and they must name the
// obligation to pay. Stripe's subscription checkout says "Subscribe" and
// cannot be made to say anything else, so PayGate hands every Stripe checkout
// out as THIS page: what is being bought, for how much including tax, for
// how long and how it renews, the terms and the withdrawal notice — and a
// button reading "Zahlungspflichtig bestellen". The press is recorded by
// PayGate (`POST /internal/orders/:id/confirm`); only then does the browser
// go on to Stripe, which takes the payment.
//
//     GET  /order/:orderId     the summary (?lang=en|de|fr|es)
//     POST /order/:orderId     the button
//
// No sign-in: the order id is an unguessable UUID handed to the person who
// started the checkout, the page shows nothing that is not on Stripe's own
// page, and the button only ever leads to that same Stripe page.

const { escapeHtml } = require('./util');
const { themeColors, themeVars, isLightColor, FOOTER_STRINGS } = require('./plan');
const { resolveLanguage, LANGUAGES } = require('./cancel');
const { clientIp } = require('./visitor-limit');
const { appStylesheet } = require('./app-css');

const T = {
  title: { en: 'Your order', de: 'Ihre Bestellung', fr: 'Votre commande', es: 'Su pedido' },
  item: { en: 'Plan', de: 'Tarif', fr: 'Formule', es: 'Plan' },
  credits: { en: 'Credit pack', de: 'Guthabenpaket', fr: 'Pack de crédits', es: 'Paquete de créditos' },
  price: { en: 'Price', de: 'Preis', fr: 'Prix', es: 'Precio' },
  perMonth: { en: 'per month', de: 'pro Monat', fr: 'par mois', es: 'al mes' },
  perYear: { en: 'per year', de: 'pro Jahr', fr: 'par an', es: 'al año' },
  once: { en: 'one-time payment', de: 'einmalige Zahlung', fr: 'paiement unique', es: 'pago único' },
  inclVat: { en: 'incl. VAT', de: 'inkl. MwSt.', fr: 'TVA incluse', es: 'IVA incluido' },
  exclVat: { en: 'plus VAT', de: 'zzgl. MwSt.', fr: 'hors TVA', es: 'más IVA' },
  term: { en: 'Term', de: 'Laufzeit', fr: 'Durée', es: 'Duración' },
  termMonth: {
    en: 'One month, renewing automatically every month until you cancel. You can cancel at any time with effect from the end of the current month.',
    de: 'Ein Monat, verlängert sich automatisch jeden Monat, bis Sie kündigen. Sie können jederzeit zum Ende des laufenden Monats kündigen.',
    fr: 'Un mois, renouvelé automatiquement chaque mois jusqu’à résiliation. Vous pouvez résilier à tout moment pour la fin du mois en cours.',
    es: 'Un mes, que se renueva automáticamente cada mes hasta que cancele. Puede cancelar en cualquier momento con efecto al final del mes en curso.',
  },
  termYear: {
    en: 'One year, renewing automatically every year until you cancel. You can cancel at any time with effect from the end of the current year; we remind you before each renewal.',
    de: 'Ein Jahr, verlängert sich automatisch jedes Jahr, bis Sie kündigen. Sie können jederzeit zum Ende des laufenden Jahres kündigen; vor jeder Verlängerung erinnern wir Sie.',
    fr: 'Un an, renouvelé automatiquement chaque année jusqu’à résiliation. Vous pouvez résilier à tout moment pour la fin de l’année en cours ; nous vous le rappelons avant chaque renouvellement.',
    es: 'Un año, que se renueva automáticamente cada año hasta que cancele. Puede cancelar en cualquier momento con efecto al final del año en curso; le avisamos antes de cada renovación.',
  },
  termOnce: {
    en: 'Paid once. Nothing renews.', de: 'Einmal bezahlt. Es verlängert sich nichts.',
    fr: 'Payé une seule fois. Rien n’est renouvelé.', es: 'Se paga una vez. No se renueva nada.',
  },
  cancelHere: { en: 'Cancel contracts here', de: 'Verträge hier kündigen', fr: 'Résilier un contrat ici', es: 'Cancelar contratos aquí' },
  includes: { en: 'Includes', de: 'Enthält', fr: 'Comprend', es: 'Incluye' },
  terms: {
    en: 'By ordering you accept the {link}.', de: 'Mit der Bestellung akzeptieren Sie die {link}.',
    fr: 'En commandant, vous acceptez les {link}.', es: 'Al realizar el pedido acepta las {link}.',
  },
  termsLink: { en: 'Terms of Service', de: 'Nutzungsbedingungen', fr: 'conditions d’utilisation', es: 'condiciones de uso' },
  withdrawal: { en: 'Right of withdrawal', de: 'Widerrufsrecht', fr: 'Droit de rétractation', es: 'Derecho de desistimiento' },
  // The law's own words in German; the same meaning in the others.
  button: {
    en: 'Order with obligation to pay', de: 'Zahlungspflichtig bestellen',
    fr: 'Commander avec obligation de paiement', es: 'Pedido con obligación de pago',
  },
  next: {
    en: 'You then pay securely with our payment provider Stripe.',
    de: 'Anschließend bezahlen Sie sicher bei unserem Zahlungsdienstleister Stripe.',
    fr: 'Vous payez ensuite en toute sécurité auprès de notre prestataire de paiement Stripe.',
    es: 'A continuación pagará de forma segura con nuestro proveedor de pagos Stripe.',
  },
  back: { en: 'Back', de: 'Zurück', fr: 'Retour', es: 'Volver' },
  expired: {
    en: 'This order has expired. Please start again.', de: 'Diese Bestellung ist abgelaufen. Bitte beginnen Sie erneut.',
    fr: 'Cette commande a expiré. Veuillez recommencer.', es: 'Este pedido ha caducado. Vuelva a empezar.',
  },
  // A plan change (2026-10-25): a running subscription onto another tier or
  // cycle, charged or credited at once from the provider's preview.
  previous: { en: 'Until now', de: 'Bisher', fr: 'Jusqu’à présent', es: 'Hasta ahora' },
  monthly: { en: 'monthly', de: 'monatlich', fr: 'mensuel', es: 'mensual' },
  yearly: { en: 'yearly', de: 'jährlich', fr: 'annuel', es: 'anual' },
  dueNow: { en: 'Due today', de: 'Heute fällig', fr: 'À payer aujourd’hui', es: 'A pagar hoy' },
  dueNowNote: {
    en: 'the difference for the rest of your current period', de: 'Differenz für den Rest Ihres laufenden Zeitraums',
    fr: 'la différence pour le reste de votre période en cours', es: 'la diferencia por el resto de su periodo en curso',
  },
  credit: { en: 'Credit', de: 'Gutschrift', fr: 'Avoir', es: 'Abono' },
  creditNote: {
    en: 'set against your next invoices', de: 'wird mit Ihren nächsten Rechnungen verrechnet',
    fr: 'déduit de vos prochaines factures', es: 'se descontará de sus próximas facturas',
  },
  nextBilling: { en: 'Next billing', de: 'Nächste Abrechnung', fr: 'Prochaine facturation', es: 'Próxima facturación' },
  nextChange: {
    en: 'The amount due today is charged at once to the payment method on file.',
    de: 'Der heute fällige Betrag wird sofort von Ihrem hinterlegten Zahlungsmittel abgebucht.',
    fr: 'Le montant dû aujourd’hui est prélevé immédiatement sur votre moyen de paiement enregistré.',
    es: 'El importe de hoy se carga de inmediato en su método de pago registrado.',
  },
  nextCredit: { en: 'Nothing is charged today.', de: 'Heute wird nichts abgebucht.', fr: 'Rien n’est prélevé aujourd’hui.', es: 'Hoy no se cobra nada.' },
  failed: {
    en: 'The change could not be made, and your plan is unchanged. Please check your payment method under Payment method & invoices on your plan page, or try again later.',
    de: 'Der Wechsel konnte nicht ausgeführt werden, Ihr Tarif ist unverändert. Bitte prüfen Sie Ihr Zahlungsmittel unter „Zahlungsmittel & Rechnungen“ auf Ihrer Tarifseite oder versuchen Sie es später erneut.',
    fr: 'Le changement n’a pas pu être effectué et votre formule est inchangée. Vérifiez votre moyen de paiement sous « Moyen de paiement et factures » sur votre page de formule, ou réessayez plus tard.',
    es: 'No se ha podido realizar el cambio y su plan no ha cambiado. Compruebe su método de pago en «Método de pago y facturas» en su página del plan o inténtelo más tarde.',
  },
  done: { en: 'This change has been made.', de: 'Dieser Wechsel wurde ausgeführt.', fr: 'Ce changement a été effectué.', es: 'Este cambio se ha realizado.' },
  planLink: { en: 'Your plan', de: 'Zum Tarif', fr: 'Votre formule', es: 'Su plan' },
  restart: { en: 'Start again', de: 'Neu starten', fr: 'Recommencer', es: 'Empezar de nuevo' },
  endsSub: {
    en: 'Your running subscription ({plan}) ends with this purchase.', de: 'Ihr laufendes Abo ({plan}) endet mit diesem Kauf.',
    fr: 'Votre abonnement en cours ({plan}) prend fin avec cet achat.', es: 'Su suscripción en curso ({plan}) finaliza con esta compra.',
  },
  refund: {
    en: 'The unused rest of its paid term, {amount}, is refunded to your original payment method.',
    de: 'Der nicht genutzte Rest seiner bezahlten Laufzeit, {amount}, wird auf Ihr ursprüngliches Zahlungsmittel erstattet.',
    fr: 'Le reste non utilisé de sa durée payée, {amount}, est remboursé sur votre moyen de paiement d’origine.',
    es: 'El resto no utilizado de su periodo pagado, {amount}, se reembolsa en su método de pago original.',
  },
  storeKeeps: {
    en: 'Your subscription through {store} is not ended by this purchase. Please cancel it in {store}.',
    de: 'Ihr Abo über {store} wird durch diesen Kauf nicht beendet. Bitte kündigen Sie es in {store}.',
    fr: 'Votre abonnement via {store} n’est pas résilié par cet achat. Veuillez le résilier dans {store}.',
    es: 'Su suscripción a través de {store} no finaliza con esta compra. Cancélela en {store}.',
  },
  unavailable: {
    en: 'This order cannot be shown just now. Please try again in a moment.',
    de: 'Diese Bestellung kann gerade nicht angezeigt werden. Bitte versuchen Sie es gleich noch einmal.',
    fr: 'Cette commande ne peut pas être affichée pour le moment. Veuillez réessayer dans un instant.',
    es: 'Este pedido no se puede mostrar en este momento. Vuelva a intentarlo en un instante.',
  },
  notFound: { en: 'No such order.', de: 'Diese Bestellung gibt es nicht.', fr: 'Cette commande n’existe pas.', es: 'Este pedido no existe.' },
  error: {
    en: 'The order could not be continued just now. Please try again.', de: 'Die Bestellung konnte gerade nicht fortgesetzt werden. Bitte versuchen Sie es erneut.',
    fr: 'La commande n’a pas pu être poursuivie. Veuillez réessayer.', es: 'No se ha podido continuar el pedido. Inténtelo de nuevo.',
  },
};

function t(key, lang, params = {}) {
  const table = T[key] || {};
  let text = table[lang] || table.en || key;
  for (const [k, v] of Object.entries(params)) text = text.split(`{${k}}`).join(v);
  return text;
}

const INTL = { en: 'en-GB', de: 'de-DE', fr: 'fr-FR', es: 'es-ES' };

function money(amount, currency, lang) {
  const value = Number.parseFloat(amount);
  if (!Number.isFinite(value) || !currency) return amount ? `${amount} ${currency || ''}`.trim() : '';
  try {
    return new Intl.NumberFormat(INTL[lang], { style: 'currency', currency }).format(value);
  } catch {
    return `${amount} ${currency}`;
  }
}

function longDate(iso, lang) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat(INTL[lang], { day: 'numeric', month: 'long', year: 'numeric' }).format(d);
}

/** Where a plan change starts again: the portal's order step for the same tier and cycle. */
function restartUrl(order) {
  const q = new URLSearchParams({ tier: order.tier || '', cycle: order.billingCycle === 'yearly' ? 'yearly' : 'monthly' });
  return `/apps/${encodeURIComponent(order.appId)}/order?${q.toString()}`;
}

function localized(map, lang, fallback) {
  if (!map || typeof map !== 'object') return fallback;
  return map[lang] || map.en || Object.values(map)[0] || fallback;
}

/** Render a Stripe-style `[text](url)` link in the withdrawal notice as a link, the rest escaped. */
function linkify(text, { newTab = false } = {}) {
  return escapeHtml(text).replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_m, label, url) => `<a href="${url}" rel="noopener"${newTab ? ' target="_blank"' : ''}>${label}</a>`);
}

function orderPage({ lang, appName, theme, legalUrls, legalName, platformName, order, error, quote }) {
  const { bg, primary } = themeColors(theme);
  const light = isLightColor(bg);
  const ink = light ? '17,24,39' : '255,255,255';
  const name = localized(order.itemName, lang, order.tier || '');
  const isChange = order.kind === 'change';
  const recurring = order.kind === 'subscription' || isChange;
  const cycleLabel = recurring
    ? (order.billingCycle === 'yearly' ? t('perYear', lang) : t('perMonth', lang))
    : t('once', lang);
  const term = recurring
    ? (order.billingCycle === 'yearly' ? t('termYear', lang) : t('termMonth', lang))
    : t('termOnce', lang);
  // A change: what it charges or credits today, from the provider's preview.
  const due = isChange && order.dueNow !== null && order.dueNow !== undefined ? Number(order.dueNow) : null;
  const made = isChange && Boolean(order.confirmedAt);
  const previousName = isChange ? localized(order.previousItemName, lang, order.previousTier || '') : '';
  const changeRows = isChange ? [
    previousName ? `<dt>${escapeHtml(t('previous', lang))}</dt><dd data-testid="order-previous">${escapeHtml(previousName)}${order.previousCycle ? ` (${escapeHtml(t(order.previousCycle === 'yearly' ? 'yearly' : 'monthly', lang))})` : ''}</dd>` : '',
    due !== null && due < 0
      ? `<dt>${escapeHtml(t('credit', lang))}</dt><dd data-testid="order-due"><span class="price">${escapeHtml(money(String(-due), order.currency, lang))}</span> <span class="note">${escapeHtml(t('creditNote', lang))}</span></dd>`
      : due !== null
        ? `<dt>${escapeHtml(t('dueNow', lang))}</dt><dd data-testid="order-due"><span class="price">${escapeHtml(money(String(due), order.currency, lang))}</span> <span class="note">${escapeHtml(t('dueNowNote', lang))}</span></dd>`
        : '',
    order.nextBillingAt ? `<dt>${escapeHtml(t('nextBilling', lang))}</dt><dd data-testid="order-next">${escapeHtml(longDate(order.nextBillingAt, lang))}</dd>` : '',
  ].join('') : '';
  // A one-time purchase that replaces a running subscription (S10/S23).
  const switchNote = order.kind === 'one_time' && quote
    ? [
      quote.subscription ? `${escapeHtml(t('endsSub', lang, { plan: quote.subscription.planName || quote.subscription.tier }))}${quote.subscription.refund ? ` ${escapeHtml(t('refund', lang, { amount: money(quote.subscription.refund.amount, quote.subscription.refund.currency, lang) }))}` : ''}` : '',
      quote.store ? escapeHtml(t('storeKeeps', lang, { store: quote.store.storeName })) : '',
    ].filter(Boolean).map((p) => `<p>${p}</p>`).join('')
    : '';
  const problem = order.expired && !made
    ? `${escapeHtml(t('expired', lang))}${isChange ? ` <a href="${escapeHtml(restartUrl(order))}">${escapeHtml(t('restart', lang))}</a>` : ''}`
    : isChange && order.failure && !made
      // Never the provider's own words: they may name prices and ids.
      ? `${escapeHtml(t('failed', lang))} <a href="/apps/${encodeURIComponent(order.appId)}/plan">${escapeHtml(t('planLink', lang))}</a>`
      : error ? escapeHtml(t('error', lang)) : '';
  const features = (order.features || [])
    .map((f) => localized(f, lang, ''))
    .filter(Boolean);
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

  const blocked = (order.expired && !made) || error;
  return `<!DOCTYPE html>
<html lang="${lang}" data-ss-portal-page="order">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(t('title', lang))} — ${escapeHtml(appName)}</title>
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
header .langs a { color: rgba(${ink}, 0.6); text-decoration: none; margin-left: 0.35rem; font-size: 0.8rem; }
header .langs strong { margin-left: 0.35rem; font-size: 0.8rem; }
main { max-width: 36rem; margin: 2rem auto 3rem; padding: 0 1.25rem; }
h1 { font-size: 1.5rem; margin: 0 0 1rem; color: ${light ? '#111827' : '#fff'}; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 0.5rem 1rem; margin: 0 0 1.25rem; }
dt { color: rgba(${ink}, 0.6); } dd { margin: 0; }
.price { font-size: 1.25rem; font-weight: 700; color: ${light ? '#111827' : '#fff'}; }
ul { margin: 0.25rem 0 0; padding-left: 1.2rem; }
.box { padding: 0.9rem 1rem; border-radius: 8px; background: rgba(${ink}, 0.05); border: 1px solid rgba(${ink}, 0.12); margin: 1rem 0; font-size: 0.92rem; }
.box h2 { font-size: 0.95rem; margin: 0 0 0.35rem; }
a { color: ${escapeHtml(primary)}; }
.btn { display: inline-block; margin-top: 1.25rem; padding: 0.8rem 1.6rem; border-radius: 6px; border: 0; cursor: pointer;
  font: inherit; font-weight: 700; font-size: 1.05rem; background: ${escapeHtml(primary)}; color: #fff; }
.note { font-size: 0.85rem; color: rgba(${ink}, 0.6); margin-top: 0.5rem; }
.errors { padding: 0.8rem 1rem; border-radius: 6px; background: #451a03; color: #fbbf24; margin: 1rem 0; }
footer { text-align: center; padding: 1.5rem; font-size: 0.75rem; color: rgba(${ink}, 0.45); border-top: 1px solid rgba(${ink}, 0.08); }
footer a { color: rgba(${ink}, 0.6); text-decoration: none; }
.done { padding: 0.8rem 1rem; border-radius: 6px; background: rgba(5,150,105,0.15); border: 1px solid rgba(5,150,105,0.5); margin: 1rem 0; }
</style>
${appStylesheet(theme)}
</head>
<body class="ss-portal-page ss-portal-page-order" data-stack-order-page="1" data-order-kind="${escapeHtml(order.kind)}">
<header>
  ${theme.logoUrl
    // A logo that does not load is dropped rather than shown as a broken-image
    // icon.
    ? `<img src="${escapeHtml(theme.logoUrl)}" alt="" onerror="this.remove()">`
    : ''}
  <div class="name">${escapeHtml(appName)}</div>
  <div class="langs">${switcher}</div>
</header>
<main>
<h1>${escapeHtml(t('title', lang))}</h1>
${problem ? `<div class="errors" role="alert" data-testid="order-error">${problem}</div>` : ''}
${made ? `<div class="done" data-testid="order-done">${escapeHtml(t('done', lang))} <a href="/apps/${encodeURIComponent(order.appId)}/plan">${escapeHtml(t('planLink', lang))}</a></div>` : ''}
<dl data-testid="order-summary">
  <dt>${escapeHtml(order.kind === 'credits' ? t('credits', lang) : t('item', lang))}</dt>
  <dd><strong>${escapeHtml(name)}</strong>${features.length ? `<ul>${features.map((f) => `<li>${escapeHtml(f)}</li>`).join('')}</ul>` : ''}</dd>
  <dt>${escapeHtml(t('price', lang))}</dt>
  <dd><span class="price" data-testid="order-price">${escapeHtml(money(order.amount, order.currency, lang))}</span>
    ${escapeHtml(cycleLabel)}, ${escapeHtml(order.taxInclusive ? t('inclVat', lang) : t('exclVat', lang))}</dd>
  ${changeRows}
  <dt>${escapeHtml(t('term', lang))}</dt>
  <dd>${escapeHtml(term)}${/^https?:\/\//i.test(order.cancelPageUrl || '') ? ` <a href="${escapeHtml(order.cancelPageUrl)}" rel="noopener">${escapeHtml(t('cancelHere', lang))}</a>` : ''}</dd>
</dl>
${order.termsLine
    // The app's own terms line (order S24), as the provider's page shows it.
    ? `<p>${linkify(order.termsLine, { newTab: true })}</p>`
    : /^https?:\/\//i.test(order.termsUrl || '') ? `<p>${t('terms', lang, { link: `<a href="${escapeHtml(order.termsUrl)}" rel="noopener" target="_blank">${escapeHtml(t('termsLink', lang))}</a>` })}</p>` : ''}
${switchNote ? `<div class="box" data-testid="order-switch">${switchNote}</div>` : ''}
<div class="box"><h2>${escapeHtml(t('withdrawal', lang))}</h2>${linkify(order.waiver || '')}</div>
${(order.expired && !made) || made ? '' : `<form method="post" action="/order/${encodeURIComponent(order.id)}">
  <input type="hidden" name="lang" value="${lang}">
  <button type="submit" class="btn" data-testid="order-confirm">${escapeHtml(t('button', lang))}</button>
  <p class="note">${escapeHtml(isChange ? t(due !== null && due <= 0 ? 'nextCredit' : 'nextChange', lang) : t('next', lang))}</p>
</form>`}
${/^https?:\/\//i.test(order.cancelUrl || '') ? `<p><a href="${escapeHtml(order.cancelUrl)}">${escapeHtml(t('back', lang))}</a></p>` : ''}
</main>
<footer>
  <div>${escapeHtml(platformName || '')}${legalName ? ` &middot; ${escapeHtml(legalName)}` : ''}</div>
  <div>${footerLinks}</div>
</footer>
</body>
</html>`;
}

function registerOrderRoutes(app, deps) {
  const { paygateApi, authGatewayApi, platformApi, brandName, legalName, legalUrls } = deps;

  async function load(orderId) {
    const res = await paygateApi('GET', `/internal/orders/${encodeURIComponent(orderId)}`);
    if (!res.ok && res.status !== 404) throw new Error(`PayGate answered ${res.status}`);
    if (!res.ok || !res.data?.data) return null;
    const order = res.data.data;
    const [appRes, themeRes] = await Promise.all([
      // The application's name and colours: the order is PayGate's, and goes on without them.
      platformApi('GET', `/api/v1/apps/${encodeURIComponent(order.appId)}`, undefined, { timeoutMs: 3_000 }).catch(() => null),
      authGatewayApi('GET', `/api/v1/${encodeURIComponent(order.appId)}/theme`, undefined, { timeoutMs: 3_000 }).catch(() => null),
    ]);
    const theme = (themeRes?.ok && (themeRes.data?.data || themeRes.data)) || {};
    const appName = theme.displayName || (appRes?.ok && appRes.data?.displayName) || order.appId;
    // What buying once does to what runs now (S23), said before the button.
    let quote = null;
    if (order.kind === 'one_time' && !order.confirmedAt && order.userId) {
      const q = await paygateApi('GET', `/api/v1/${encodeURIComponent(order.appId)}/users/${encodeURIComponent(order.userId)}/one-time-quote`).catch(() => null);
      quote = (q && q.ok && q.data && q.data.data) || null;
    }
    return { order, theme, appName, quote };
  }

  /** The order of the page, or null once the visitor has been told why there is none. */
  async function orderFor(req, res) {
    const lang = resolveLanguage((req.body && req.body.lang) || req.query.lang, req.get('accept-language'));
    let loaded = null;
    try {
      loaded = await load(req.params.orderId);
    } catch (err) {
      console.error('[order] No order to show:', err.message);
      res.status(503).set('Retry-After', '60').send(escapeHtml(t('unavailable', lang)));
      return null;
    }
    if (!loaded) res.status(404).send(escapeHtml(t('notFound', lang)));
    return loaded;
  }

  function langFor(req, order) {
    const explicit = String((req.body && req.body.lang) || req.query.lang || '').toLowerCase();
    if (LANGUAGES.includes(explicit)) return explicit;
    const fromOrder = String(order.locale || '').toLowerCase().split(/[-_]/)[0];
    if (LANGUAGES.includes(fromOrder)) return fromOrder;
    return resolveLanguage('', req.get('accept-language'));
  }

  function render(res, status, req, loaded, error) {
    const lang = langFor(req, loaded.order);
    res.status(status).set('Cache-Control', 'no-store').send(orderPage({
      lang, appName: loaded.appName, theme: loaded.theme, legalUrls, legalName, platformName: brandName, order: loaded.order, error, quote: loaded.quote,
    }));
  }

  app.get('/order/:orderId', async (req, res) => {
    const loaded = await orderFor(req, res);
    if (!loaded) return;
    render(res, 200, req, loaded);
  });

  app.post('/order/:orderId', async (req, res) => {
    const loaded = await orderFor(req, res);
    if (!loaded) return;
    let result;
    try {
      result = await paygateApi('POST', `/internal/orders/${encodeURIComponent(req.params.orderId)}/confirm`, { clientIp: clientIp(req) });
    } catch (err) {
      result = { ok: false, data: { message: err.message } };
    }
    const data = result.ok ? result.data?.data : null;
    if (data && data.url && /^https:\/\//.test(data.url)) {
      return res.redirect(303, data.url);
    }
    if (data && data.expired) {
      loaded.order.expired = true;
      return render(res, 410, req, loaded);
    }
    // A plan change the provider refused: the subscription is as it was.
    if (data && data.failed) {
      loaded.order.failure = String(data.failed);
      return render(res, 409, req, loaded);
    }
    console.error('[order] PayGate refused an order confirmation:', result.status, JSON.stringify(result.data || {}).slice(0, 300));
    render(res, 502, req, loaded, true);
  });
}

module.exports = { registerOrderRoutes, orderPage, ORDER_STRINGS: T };
