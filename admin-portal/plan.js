// ── The hosted "manage my plan" page ────────────────────────────────────────
//
// THE LAST THING EVERY NEW APP HAD TO BUILD FOR ITSELF.
//
// The stack has answered every billing question a customer can ask since
// PayGate existed — the tier they are on, when it renews, the catalogue they
// could move to, cancel, un-cancel, pause, resume, invoices, credits, the
// provider's own billing portal. What it never had was a PAGE. Every app that
// wanted its customers to see any of it had to build one: a route, a layout, a
// session, a token, and enough of an OIDC flow to get that token — for a page
// that would then look and behave exactly like the same page in every other
// app on the stack.
//
// So the stack serves it. This module renders it, and that has one consequence
// worth saying plainly: THE ADMIN PORTAL IS NO LONGER ONLY AN OPERATOR UI. It
// already held the end-user OIDC session, already served the end-user app hub,
// and already published the branding the Keycloak login and account themes
// read. It is the stack's web surface for end users, and this is the second
// end-user thing on it.
//
// Two decisions worth knowing before reading the code:
//
//   1. **The widgets are embedded, not reimplemented.** `packages/widgets`
//      already speaks every one of these endpoints, with its 22-locale table,
//      its consent modal, its plan-change logic and the guard that stops an
//      upgrade opening a second subscription. Re-rendering that server-side
//      would have produced a second implementation of the same behaviour
//      against the same API, and the two would have disagreed within a
//      release. PayGate already serves the bundle at
//      `/static/saas-stack-widgets.js`. The page loads it through the
//      portal's own origin (widgets-bundle.js), because the edge allows
//      scripts from 'self' only. And the widgets already call
//      `/public/v1/...` with a user token from a browser — which is precisely
//      what this page needs to do.
//
//      What is rendered HERE is only what a browser cannot be handed by a
//      widget: the document, the app's theme, and the shell around it.
//
//   2. **The theme is the one the branding endpoints already serve.** Same
//      `ThemeConfig` the Keycloak login page and the account console read, from
//      the same auth-gateway route the portal's own `/branding/:clientId`
//      already proxies. An app that has themed its login screen has themed
//      this page, with nothing further to do.

const { escapeHtml } = require('./util');
const { appStylesheet } = require('./app-css');

/**
 * The footer labels, in the languages the widget bundle's own table speaks
 * (plus the account selector's). The page picks its locale IN THE BROWSER
 * from that bundle (see `planPage`), so the labels are shipped as a table
 * too and chosen by the same locale, rather than negotiated here in English
 * and left that way for a German reader.
 *
 * The page's one other server-rendered label, the licence link, rides on the
 * same table and the same `data-i18n-footer` attribute: the script fills every
 * such element in the document, not only the footer's.
 */
const FOOTER_STRINGS = {
  // The link to /apps/<appId>/license, shown only to a licence holder. Other
  // languages fall back to English.
  licence: { en: 'Licence', de: 'Lizenz', fr: 'Licence', es: 'Licencia' },
  // The stack's public cancellation page (§ 312k BGB). German law fixes the
  // label; the other languages fall back to English where none is given.
  cancelContracts: {
    en: 'Cancel contracts here', de: 'Verträge hier kündigen', fr: 'Résilier un contrat ici', es: 'Cancelar contratos aquí',
  },
  legalNotice: {
    en: 'Legal notice', de: 'Impressum', fr: 'Mentions légales', it: 'Note legali',
    es: 'Aviso legal', pt: 'Aviso legal', 'pt-BR': 'Aviso legal', nl: 'Juridische kennisgeving',
    da: 'Juridisk meddelelse', no: 'Juridisk merknad', sv: 'Juridiskt meddelande',
    pl: 'Informacja prawna', ru: 'Правовая информация', ko: '법적 고지', ja: '法的通知',
    'zh-Hans': '法律声明', 'zh-TW': '法律聲明', 'zh-CN': '法律声明', tr: 'Yasal bildirim',
    vi: 'Thông báo pháp lý', el: 'Νομική γνωστοποίηση', cs: 'Právní upozornění',
    sk: 'Právne upozornenie', hu: 'Jogi nyilatkozat', ro: 'Notificare juridică',
    ar: 'إشعار قانوني', hi: 'कानूनी सूचना', id: 'Pemberitahuan hukum',
  },
  privacyPolicy: {
    en: 'Privacy', de: 'Datenschutz', fr: 'Confidentialité', it: 'Privacy', es: 'Privacidad',
    pt: 'Privacidade', 'pt-BR': 'Privacidade', nl: 'Privacy', da: 'Privatliv', no: 'Personvern',
    sv: 'Integritet', pl: 'Prywatność', ru: 'Конфиденциальность', ko: '개인정보 처리방침',
    ja: 'プライバシー', 'zh-Hans': '隐私', 'zh-TW': '隱私', 'zh-CN': '隐私', tr: 'Gizlilik',
    vi: 'Quyền riêng tư', el: 'Απόρρητο', cs: 'Ochrana osobních údajů', sk: 'Ochrana osobných údajov',
    hu: 'Adatvédelem', ro: 'Confidențialitate', ar: 'الخصوصية', hi: 'गोपनीयता', id: 'Privasi',
  },
  terms: {
    en: 'Terms', de: 'Nutzungsbedingungen', fr: 'Conditions', it: 'Termini', es: 'Términos',
    pt: 'Termos', 'pt-BR': 'Termos', nl: 'Voorwaarden', da: 'Vilkår', no: 'Vilkår', sv: 'Villkor',
    pl: 'Warunki', ru: 'Условия', ko: '이용약관', ja: '利用規約', 'zh-Hans': '条款', 'zh-TW': '條款',
    'zh-CN': '条款', tr: 'Koşullar', vi: 'Điều khoản', el: 'Όροι', cs: 'Podmínky', sk: 'Podmienky',
    hu: 'Feltételek', ro: 'Termeni', ar: 'الشروط', hi: 'शर्तें', id: 'Ketentuan',
  },
};

/**
 * Is a colour light enough to need dark text on it?
 *
 * An app's `backgroundColor` may be anything — the stack's own default is
 * near-black, but the onboarding guide's worked example is `#F9FAFB`. A page that
 * assumed dark would put white-on-white in front of half the tenants, so the
 * token set is chosen from the actual luminance of the declared colour.
 *
 * Only hex is parsed. The theme API also accepts `rgb()`, `hsl()` and named
 * colours; anything not hex falls through to the dark set, which is the
 * stack's own default and the value every app that has not set one has.
 */
function isLightColor(color) {
  if (typeof color !== 'string') return false;
  const hex = color.trim().replace(/^#/, '');
  const full = hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return false;
  const r = parseInt(full.slice(0, 2), 16) / 255;
  const g = parseInt(full.slice(2, 4), 16) / 255;
  const b = parseInt(full.slice(4, 6), 16) / 255;
  const lin = (c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  const luminance = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  return luminance > 0.5;
}

// The forms packages/shared/src/theme.ts takes (`cssColor`).
const CSS_COLOR = /^(?:#[0-9a-f]{3,8}|(?:rgb|hsl)a?\([0-9.,%\s/]+\)|[a-z]{1,30})$/i;

/**
 * The two colours an app declares, or the stack's own. They go into a <style>
 * block, so whatever is not a colour is left out here too, however it got into
 * the record.
 */
function themeColors(theme) {
  const color = (value, own) => (typeof value === 'string' && value.length <= 64 && CSS_COLOR.test(value) ? value : own);
  return { bg: color(theme.backgroundColor, '#1b1f22'), primary: color(theme.primaryColor, '#4F46E5') };
}

/**
 * The widgets' CSS custom properties, filled in from the app's theme.
 *
 * The widget stylesheet reads every colour it uses through
 * `var(--saas-theme-*, <default>)`, and custom properties cross a shadow
 * boundary by inheritance — so setting them on `:root` here themes every
 * component on the page without touching one of them.
 *
 * Only `primaryColor` and `backgroundColor` are declared by an app. The rest
 * are derived as translucent layers over whichever ground it chose, so a
 * tenant gets a coherent page from the two colours they actually set rather
 * than a themed button on the stack's own grey.
 */
function themeVars(theme) {
  const { bg, primary } = themeColors(theme);
  const light = isLightColor(bg);

  const ink = light ? '17,24,39' : '255,255,255';
  return `
  --saas-theme-primary: ${primary};
  --saas-theme-primary-hover: ${primary};
  --saas-theme-bg: ${bg};
  --saas-theme-card-bg: rgba(${ink}, 0.05);
  --saas-theme-border: rgba(${ink}, 0.14);
  --saas-theme-text: rgba(${ink}, 0.82);
  --saas-theme-text-muted: rgba(${ink}, 0.5);
  --saas-theme-text-light: rgba(${ink}, 0.66);
  --saas-theme-white: ${light ? '#111827' : '#ffffff'};`;
}

/**
 * The page.
 *
 * `userToken` is the customer's own Keycloak access token, written into the
 * document exactly as `test-app` and every documented integration does it —
 * that is the widget contract, and the token is the same one their browser
 * would hold on the app's own site. It reaches PayGate over CORS from this
 * origin, which is already on PayGate's allowlist because the portal is served
 * on the same hostname as Keycloak.
 *
 * The locale is picked IN THE BROWSER, from `navigator.languages` against the
 * bundle's own `SUPPORTED_LOCALES`. That is deliberate: the alternative was to
 * negotiate Accept-Language here, which would mean this file carrying its own
 * list of the 22 languages the table has and getting it wrong the first time
 * one is added. The document's `lang` is corrected to the chosen locale for
 * the same reason.
 */
function planPage(opts) {
  const {
    appId, appName, appDomain, theme, portalUrl, paygateUrl, authGatewayUrl, hasCredits, brandEmail,
    userToken, checkoutConfig, platformName, brandUrl, legalName, legalUrls,
    // What the portal's own billing-portal route said on its way back here:
    // 'none' (not a paying customer yet) or 'error'. Empty otherwise.
    portalNotice = '',
    // True when the signed-in person holds a licence in this app: the page then
    // links to /apps/<appId>/license. Plain HTML, outside the inline script.
    hasLicense = false,
  } = opts;
  const planPath = `/apps/${encodeURIComponent(appId)}/plan`;

  const planUrl = `${portalUrl}/apps/${encodeURIComponent(appId)}/plan`;
  const logoUrl = theme.logoUrl ? escapeHtml(theme.logoUrl) : '';
  const faviconUrl = theme.faviconUrl ? escapeHtml(theme.faviconUrl) : '';
  const safeAppName = escapeHtml(appName);
  const { bg, primary } = themeColors(theme);
  const light = isLightColor(bg);
  const ink = light ? '17,24,39' : '255,255,255';

  // Values go into the <script> below as JSON, never as bare text: a display
  // name with an apostrophe would end the string literal, a `</script>` inside
  // one would end the element, and U+2028/U+2029 are ordinary characters to
  // JSON but line terminators to a JavaScript parser.
  const json = (v) => JSON.stringify(v === undefined ? null : v)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

  const appLink = appDomain
    ? `<a class="back-link" href="https://${escapeHtml(appDomain)}">&larr; <span data-i18n="plan.backTo"></span> ${safeAppName}</a>`
    : '';

  // "Payment method & invoices": the provider's own portal, opened by THIS
  // server with the platform key (`POST /apps/:appId/billing-portal`) rather
  // than by the widget from the browser — so it works whether or not the
  // stack has named the portal's client to PayGate, and returns here. The
  // label is filled from the widget bundle's own locale table below.
  const portalNoticeKey = portalNotice === 'none' ? 'plan.noPaymentMethod' : portalNotice === 'error' ? 'error.generic' : '';
  const portalControl = `
  <form method="post" action="${escapeHtml(portalUrl)}/apps/${encodeURIComponent(appId)}/billing-portal" class="portal-control" data-testid="portal-control">
    <button type="submit" class="portal-btn" data-i18n="plan.paymentMethodInvoices">Payment method &amp; invoices</button>
    ${portalNoticeKey ? `<p class="portal-note" data-i18n="${portalNoticeKey}" data-testid="portal-notice"></p>` : ''}
  </form>`;

  return `<!DOCTYPE html>
<html lang="en" data-ss-portal-page="plan">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${safeAppName}</title>
${faviconUrl ? `<link rel="icon" href="${faviconUrl}">` : ''}
<style>
:root {${themeVars(theme)}
}
*,*::before,*::after { box-sizing: border-box; }
html, body {
  margin: 0; padding: 0; min-height: 100vh;
  background: ${escapeHtml(bg)};
  color: rgba(${ink}, 0.82);
  font-family: 'Source Sans Pro', system-ui, -apple-system, BlinkMacSystemFont, sans-serif;
  line-height: 1.6;
}
header {
  display: flex; align-items: center; gap: 0.85rem;
  padding: 1rem 2rem;
  border-bottom: 1px solid rgba(${ink}, 0.1);
}
.logo {
  width: 2.25rem; height: 2.25rem; border-radius: 50%;
  border: 1px solid rgba(${ink}, 0.3);
  display: flex; align-items: center; justify-content: center;
  overflow: hidden; flex-shrink: 0; font-weight: 600;
  color: ${light ? '#111827' : '#fff'};
}
.logo img { width: 62%; height: 62%; object-fit: contain; }
.app-name {
  font-weight: 600; letter-spacing: 0.12rem; text-transform: uppercase;
  font-size: 0.85rem; color: ${light ? '#111827' : '#fff'};
}
header .spacer { flex: 1; }
header a, .back-link {
  color: rgba(${ink}, 0.6); font-size: 0.85rem; text-decoration: none;
}
header a:hover, .back-link:hover { color: ${light ? '#111827' : '#fff'}; }
main { max-width: 62rem; margin: 2rem auto 4rem; padding: 0 1.5rem; }
.crumbs { margin-bottom: 1.5rem; font-size: 0.85rem; }
#plans { scroll-margin-top: 1.5rem; }
.stack-note {
  padding: 1rem 1.25rem; border-radius: 8px; margin-bottom: 1.5rem;
  background: rgba(${ink}, 0.05); border: 1px solid rgba(${ink}, 0.14);
  font-size: 0.9rem; color: rgba(${ink}, 0.7);
}
.portal-control { margin: 0 0 1.5rem; }
.portal-btn {
  font: inherit; font-size: 0.9rem; cursor: pointer;
  padding: 0.5rem 1rem; border-radius: 6px;
  background: transparent; color: rgba(${ink}, 0.82);
  border: 1px solid rgba(${ink}, 0.3);
}
.portal-btn:hover { border-color: ${primary}; color: ${light ? '#111827' : '#fff'}; }
.portal-note { margin: 0.6rem 0 0; font-size: 0.85rem; color: rgba(${ink}, 0.6); }
footer {
  text-align: center; padding: 2rem;
  color: rgba(${ink}, 0.35); font-size: 0.75rem;
  border-top: 1px solid rgba(${ink}, 0.08);
}
footer a { color: rgba(${ink}, 0.5); text-decoration: none; }
footer a:hover { color: ${light ? '#111827' : '#fff'}; }
footer .legal-sep { margin: 0 0.4rem; color: rgba(${ink}, 0.25); }
@media (max-width: 640px) { header { padding: 0.85rem 1rem; } main { padding: 0 1rem; } }
</style>
${appStylesheet(theme)}
</head>
<body class="ss-portal-page ss-portal-page-plan" data-app-id="${escapeHtml(appId)}" data-stack-plan-page="1">
<header>
  <div class="logo">${logoUrl
    // A logo that does not load gives way to the initial, as on the gateway
    // pages, instead of a broken-image icon.
    ? `<img src="${logoUrl}" alt="" data-initial="${safeAppName.slice(0, 1)}" onerror="this.parentNode.textContent=this.dataset.initial">`
    : safeAppName.slice(0, 1)}</div>
  <div class="app-name" data-testid="app-name">${safeAppName}</div>
  <div class="spacer"></div>
  <a href="${escapeHtml(portalUrl)}/" class="home-link" aria-label="Home" title="Home"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/><path d="M10 21v-6h4v6"/></svg></a>
</header>

<main>
  <div class="crumbs">${appLink}</div>

  <saas-subscription></saas-subscription>
${portalControl}
${hasLicense ? `  <p class="license-link"><a href="${escapeHtml(portalUrl)}/apps/${encodeURIComponent(appId)}/license" data-i18n-footer="licence" data-testid="license-link">${escapeHtml(FOOTER_STRINGS.licence.en)}</a></p>
` : ''}  <div id="plans">
    <saas-pricing></saas-pricing>
  </div>

${hasCredits ? '<saas-credits></saas-credits>' : ''}
  <saas-invoices></saas-invoices>
  ${hasCredits ? '<saas-credit-history></saas-credit-history>' : ''}
</main>

<footer>
  <div>${brandUrl
    ? `Powered by <a href="${escapeHtml(brandUrl)}" rel="noopener">${escapeHtml(platformName)}</a>`
    : `Powered by ${escapeHtml(platformName)}`}${legalName ? `<span class="legal-sep">&middot;</span>${escapeHtml(legalName)}` : ''}</div>
  <div class="legal-links" data-testid="legal-links"><a href="${escapeHtml(portalUrl)}/apps/${encodeURIComponent(appId)}/cancel" data-i18n-footer="cancelContracts" data-testid="cancel-link" rel="noopener">${escapeHtml(FOOTER_STRINGS.cancelContracts.en)}</a><span class="legal-sep">&middot;</span>${[
    ['legalNotice', legalUrls && legalUrls.imprint],
    ['privacyPolicy', legalUrls && legalUrls.privacy],
    ['terms', legalUrls && legalUrls.terms],
  ]
    .filter(([, url]) => url)
    .map(([key, url]) => `<a href="${escapeHtml(url)}" data-i18n-footer="${key}" rel="noopener">${escapeHtml(FOOTER_STRINGS[key].en)}</a>`)
    .join('<span class="legal-sep">&middot;</span>')}</div>
</footer>

<script src="/static/saas-stack-widgets.js"></script>
<script>
(function () {
  // The app's own ?locale= first (it knows what its customer reads), then
  // the browser's.
  var params = new URLSearchParams(window.location.search);
  var wanted = params.get('locale');
  var locale = SaasStack.pickLocale((wanted ? [wanted] : []).concat(navigator.languages || [navigator.language]));
  document.documentElement.lang = locale;

  // The chrome outside the widgets, in the same table. Only once init has
  // set the locale: SaasStack.t() reads it from there, and before init it
  // answered in English on every page whatever the reader's language was.
  function chrome() {
  var backTo = document.querySelector('[data-i18n="plan.backTo"]');
  if (backTo) backTo.textContent = SaasStack.t('plan.backTo');
  // The portal control and its notice, same table, same reason.
  document.querySelectorAll('.portal-control [data-i18n]').forEach(function (el) {
    var text = SaasStack.t(el.getAttribute('data-i18n'));
    if (text) el.textContent = text;
  });
  document.title = SaasStack.t('plan.title') + ' \\u2014 ' + ${json(appName)};

  // The legal links in the footer, from the same locale. English is in the
  // markup already, so a reader with scripts off still gets a working footer.
  var footerStrings = ${json(FOOTER_STRINGS)};
  var footerLinks = document.querySelectorAll('[data-i18n-footer]');
  for (var i = 0; i < footerLinks.length; i++) {
    var table = footerStrings[footerLinks[i].getAttribute('data-i18n-footer')] || {};
    footerLinks[i].textContent = table[locale] || table[locale.split('-')[0]] || table.en;
  }
  }

  // A change deep-linked from a refused checkout (409 already_subscribed
  // carries this page with ?tier=&cycle=): offered for confirmation above the
  // catalogue, never applied without it.
  var preselect = params.get('tier') ? { tier: params.get('tier'), cycle: params.get('cycle') || undefined } : null;
  if (preselect) {
    document.addEventListener('saas-init-ready', function () {
      var plans = document.getElementById('plans');
      if (plans && plans.scrollIntoView) plans.scrollIntoView();
    });
  }

  SaasStack.init({
    paygateUrl: ${json(paygateUrl)},
    authGatewayUrl: ${json(authGatewayUrl)},
    appId: ${json(appId)},
    userToken: ${json(userToken)},
    locale: locale,
    checkout: ${JSON.stringify(checkoutConfig)},
    // Back to this page either way. A checkout that succeeds should land on
    // the plan it just bought, not on a page the app happens to own.
    successUrl: ${json(planUrl + '?checkout=success')},
    cancelUrl: ${json(planUrl + '?checkout=cancel')},
    // "Change plan" is the catalogue further down this same page, not the
    // hardcoded /pricing the account widget used to assume.
    changePlanUrl: '#plans',
    preselect: preselect,
    theme: { primaryColor: ${json(theme.primaryColor ? primary : null)} },
    supportEmail: ${json(theme.supportEmail || brandEmail || null)},
    // The token is the portal session's, so an expired one is re-minted by
    // signing in again HERE rather than anywhere in the app -- and the
    // sign-in brings the customer back to this page, not to the hub.
    onTokenExpired: function () { window.location.href = ${json(portalUrl + '/auth/login?next=' + encodeURIComponent(planPath))}; },
  });
  chrome();
})();
</script>
</body>
</html>`;
}

/**
 * What the page says when it cannot be served.
 *
 * Rendered in the portal's own chrome rather than the app's, because the two
 * reasons it happens — the app is not configured for a browser-side PayGate,
 * or the reader is not a user of this app — are both the operator's business
 * and neither is worth theming.
 */
function planUnavailable(reason) {
  return `<div class="alert alert-warning">${escapeHtml(reason)}</div>`;
}

module.exports = { planPage, planUnavailable, isLightColor, themeColors, themeVars, FOOTER_STRINGS };
