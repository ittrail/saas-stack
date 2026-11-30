import type { LegalUrls, ThemeConfig } from '@saas-stack/shared';
import { LOGO_CSS, appStylesheet, bodyOpenTag, htmlOpenTag, logoCircle, logoFallbackScript } from './app-branding.js';

interface AccountSelectorData {
  userName: string;
  userEmail: string;
  appName: string;
  theme: ThemeConfig;
  continueUrl: string;
  switchUrl: string;
  platformName: string;
  locale: string;
  /**
   * The operator's imprint and privacy notice. Configuration, never a string
   * in this file: the page used to link a hard-coded operator's site, which
   * made every other operator's stack point its users at somebody else's
   * imprint. Resolved by `resolveLegalUrls` from BRAND_*_URL, defaulting to
   * the admin portal's own legal pages.
   */
  legal: LegalUrls;
  /** The per-response CSP nonce of the page's one script, the logo fallback. */
  nonce: string;
}

type Strings = Record<string, Record<string, string>>;

const strings: Strings = {
  'chooseAccount': {
    en: 'Choose an account',
    de: 'Konto auswählen',
    fr: 'Choisir un compte',
    it: 'Scegli un account',
    es: 'Elige una cuenta',
    'pt-BR': 'Escolha uma conta',
    nl: 'Kies een account',
    da: 'Vælg en konto',
    no: 'Velg en konto',
    sv: 'Välj ett konto',
    pl: 'Wybierz konto',
    ru: 'Выберите аккаунт',
    ko: '계정 선택',
    ja: 'アカウントを選択',
    'zh-CN': '选择账户',
    tr: 'Bir hesap seçin',
    vi: 'Chọn tài khoản',
    el: 'Επιλέξτε λογαριασμό',
    cs: 'Vyberte účet',
    sk: 'Vyberte účet',
    hu: 'Válasszon fiókot',
    ro: 'Alegeți un cont',
  },
  'continueAs': {
    en: 'Continue as',
    de: 'Weiter als',
    fr: 'Continuer en tant que',
    it: 'Continua come',
    es: 'Continuar como',
    'pt-BR': 'Continuar como',
    nl: 'Doorgaan als',
    da: 'Fortsæt som',
    no: 'Fortsett som',
    sv: 'Fortsätt som',
    pl: 'Kontynuuj jako',
    ru: 'Продолжить как',
    ko: '다음으로 계속',
    ja: '次のユーザーとして続行',
    'zh-CN': '继续使用',
    tr: 'Olarak devam et',
    vi: 'Tiếp tục với',
    el: 'Συνέχεια ως',
    cs: 'Pokračovat jako',
    sk: 'Pokračovať ako',
    hu: 'Folytatás mint',
    ro: 'Continuați ca',
  },
  'useDifferentAccount': {
    en: 'Use a different account',
    de: 'Anderes Konto verwenden',
    fr: 'Utiliser un autre compte',
    it: 'Usa un altro account',
    es: 'Usar otra cuenta',
    'pt-BR': 'Usar outra conta',
    nl: 'Ander account gebruiken',
    da: 'Brug en anden konto',
    no: 'Bruk en annen konto',
    sv: 'Använd ett annat konto',
    pl: 'Użyj innego konta',
    ru: 'Использовать другой аккаунт',
    ko: '다른 계정 사용',
    ja: '別のアカウントを使用',
    'zh-CN': '使用其他账户',
    tr: 'Farklı bir hesap kullan',
    vi: 'Sử dụng tài khoản khác',
    el: 'Χρήση άλλου λογαριασμού',
    cs: 'Použít jiný účet',
    sk: 'Použiť iný účet',
    hu: 'Másik fiók használata',
    ro: 'Folosiți un alt cont',
  },
  'poweredBy': {
    en: 'Powered by',
    de: 'Bereitgestellt von',
    fr: 'Propulsé par',
    it: 'Offerto da',
    es: 'Proporcionado por',
    'pt-BR': 'Fornecido por',
    nl: 'Mogelijk gemaakt door',
    da: 'Drevet af',
    no: 'Drevet av',
    sv: 'Drivs av',
    pl: 'Obsługiwane przez',
    ru: 'Работает на',
    ko: '제공',
    ja: '提供',
    'zh-CN': '技术支持',
    tr: 'Altyapı',
    vi: 'Cung cấp bởi',
    el: 'Με την υποστήριξη',
    cs: 'Zajišťuje',
    sk: 'Zabezpečuje',
    hu: 'Üzemelteti',
    ro: 'Oferit de',
  },
  'legalNotice': {
    en: 'Legal Notice',
    de: 'Impressum',
    fr: 'Mentions légales',
    it: 'Note legali',
    es: 'Aviso legal',
    'pt-BR': 'Aviso legal',
    nl: 'Juridische kennisgeving',
    da: 'Juridisk meddelelse',
    no: 'Juridisk merknad',
    sv: 'Juridiskt meddelande',
    pl: 'Informacja prawna',
    ru: 'Правовая информация',
    ko: '법적 고지',
    ja: '法的通知',
    'zh-CN': '法律声明',
    tr: 'Yasal bildirim',
    vi: 'Thông báo pháp lý',
    el: 'Νομική γνωστοποίηση',
    cs: 'Právní upozornění',
    sk: 'Právne upozornenie',
    hu: 'Jogi nyilatkozat',
    ro: 'Notificare juridică',
  },
  'privacyPolicy': {
    en: 'Privacy Policy',
    de: 'Datenschutz',
    fr: 'Politique de confidentialité',
    it: 'Informativa sulla privacy',
    es: 'Política de privacidad',
    'pt-BR': 'Política de privacidade',
    nl: 'Privacybeleid',
    da: 'Privatlivspolitik',
    no: 'Personvernerklæring',
    sv: 'Integritetspolicy',
    pl: 'Polityka prywatności',
    ru: 'Политика конфиденциальности',
    ko: '개인정보 처리방침',
    ja: 'プライバシーポリシー',
    'zh-CN': '隐私政策',
    tr: 'Gizlilik politikası',
    vi: 'Chính sách bảo mật',
    el: 'Πολιτική απορρήτου',
    cs: 'Zásady ochrany osobních údajů',
    sk: 'Zásady ochrany osobných údajov',
    hu: 'Adatvédelmi irányelvek',
    ro: 'Politica de confidențialitate',
  },
  'toSignInTo': {
    en: 'to continue to',
    de: 'um fortzufahren mit',
    fr: 'pour continuer vers',
    it: 'per continuare su',
    es: 'para continuar a',
    'pt-BR': 'para continuar em',
    nl: 'om door te gaan naar',
    da: 'for at fortsætte til',
    no: 'for å fortsette til',
    sv: 'för att fortsätta till',
    pl: 'aby kontynuować do',
    ru: 'чтобы продолжить в',
    ko: '계속하려면',
    ja: 'に続行',
    'zh-CN': '以继续使用',
    tr: 'devam etmek için',
    vi: 'để tiếp tục đến',
    el: 'για να συνεχίσετε στο',
    cs: 'pro pokračování na',
    sk: 'pre pokračovanie na',
    hu: 'a folytatáshoz',
    ro: 'pentru a continua la',
  },
};

function t(key: string, locale: string): string {
  return strings[key]?.[locale] || strings[key]?.['en'] || key;
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function getInitials(name: string, email: string): string {
  if (name && name.trim()) {
    const parts = name.trim().split(/\s+/);
    if (parts.length >= 2) {
      return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
    }
    return parts[0][0].toUpperCase();
  }
  return email[0].toUpperCase();
}

/** One language tag against the translations: exact, then zh-/pt- variants, then the base language. */
function matchLocale(lang: string): string | undefined {
  const supported = new Set(Object.keys(strings['chooseAccount']));
  if (supported.has(lang)) return lang;
  if (lang.startsWith('zh-') && supported.has('zh-CN')) return 'zh-CN';
  if (lang.startsWith('pt-') && supported.has('pt-BR')) return 'pt-BR';
  const base = lang.split('-')[0];
  return supported.has(base) ? base : undefined;
}

/**
 * The page's language. The app's `ui_locales` first, when the flow carries
 * one — it is what the app asked Keycloak for, so the login screen and these
 * pages agree — then the browser's Accept-Language, then English.
 */
function resolveLocale(acceptLanguage: string | undefined, uiLocales?: string | null): string {
  for (const tag of (uiLocales ?? '').split(/\s+/).filter(Boolean)) {
    const hit = matchLocale(tag);
    if (hit) return hit;
  }
  if (!acceptLanguage) return 'en';

  // Parse Accept-Language header
  const entries = acceptLanguage.split(',').map((part) => {
    const [lang, qPart] = part.trim().split(';');
    const q = qPart ? parseFloat(qPart.replace('q=', '')) : 1;
    return { lang: lang.trim(), q };
  }).sort((a, b) => b.q - a.q);

  for (const { lang } of entries) {
    const hit = matchLocale(lang);
    if (hit) return hit;
  }

  return 'en';
}

export { resolveLocale };

/**
 * The imprint and privacy links, in the reader's language.
 *
 * Shared with the consent gate, which is the same page family: a sign-in
 * interstitial that names nobody is exactly what a phishing page looks like.
 * A link whose URL is unknown is left out rather than rendered broken.
 */
export function legalFooter(legal: LegalUrls, locale: string): string {
  const links: string[] = [];
  if (legal.imprint) {
    links.push(`<a href="${escapeHtml(legal.imprint)}" target="_blank" rel="noopener">${t('legalNotice', locale)}</a>`);
  }
  if (legal.privacy) {
    links.push(`<a href="${escapeHtml(legal.privacy)}" target="_blank" rel="noopener">${t('privacyPolicy', locale)}</a>`);
  }
  if (links.length === 0) return '';
  return `  <div class="legal-footer">
    ${links.join('\n    <span class="legal-sep">&middot;</span>\n    ')}
  </div>`;
}

export function renderAccountSelector(data: AccountSelectorData): string {
  const {
    userName,
    userEmail,
    appName,
    theme,
    continueUrl,
    switchUrl,
    platformName,
    locale,
    legal,
    nonce,
  } = data;

  const safeName = escapeHtml(userName);
  const safeEmail = escapeHtml(userEmail);
  const safeAppName = escapeHtml(appName);
  const safePlatformName = escapeHtml(platformName);
  const initials = escapeHtml(getInitials(userName, userEmail));
  const safeContinueUrl = escapeHtml(continueUrl);
  const safeSwitchUrl = escapeHtml(switchUrl);

  const brandBg = escapeHtml(theme.backgroundColor || '#1b1f22');
  const brandPrimary = escapeHtml(theme.primaryColor || '#ffffff');
  // The accent. Stored and typed since the theme API existed and rendered
  // nowhere until now; this page and the login screen are the two places the
  // rest of the theme is applied, so it is applied in both.
  const brandSecondary = escapeHtml(theme.secondaryColor || '#ffffff');
  // Same: a URL rather than a colour, so it goes in the document head. The
  // theme API validates it as a URL before storing it, and escapeHtml stops
  // an attribute break regardless.
  const faviconUrl = theme.faviconUrl ? escapeHtml(theme.faviconUrl) : '';

  return `<!DOCTYPE html>
${htmlOpenTag(locale, 'account-selector')}
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${t('chooseAccount', locale)} — ${safeAppName}</title>
${faviconUrl ? `<link rel="icon" href="${faviconUrl}">` : ''}
<style>
*,*::before,*::after{box-sizing:border-box}
html,body{
  margin:0;padding:0;
  min-height:100vh;
  background:${brandBg};
  font-family:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;
  font-weight:300;
  font-size:1rem;
  line-height:1.65;
  color:#fff;
}
body{
  display:flex;
  flex-direction:column;
  align-items:center;
  justify-content:center;
  position:relative;
}
body::before{
  content:'';
  position:fixed;
  inset:0;
  background-image:
    linear-gradient(to top,rgba(19,21,25,.5),rgba(19,21,25,.5)),
    url("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAHklEQVQIW2NkYPj/n4EBBRgZGRkZkAVQBDAMIFMAADqLA3kQbLVLAAAAAElFTkSuQmCC");
  background-size:auto,4px 4px;
  z-index:0;
  pointer-events:none;
}
body>*{position:relative;z-index:1}

.container{
  width:100%;
  max-width:28rem;
  padding:0 1.5rem;
  text-align:center;
}

/* Header / Logo */
.logo-wrap{
  display:flex;
  flex-direction:column;
  align-items:center;
  margin-bottom:1.5rem;
}
.logo-circle{
  width:5.5rem;
  height:5.5rem;
  border:solid 1px #fff;
  border-radius:50%;
  display:flex;
  align-items:center;
  justify-content:center;
  overflow:hidden;
  margin-bottom:0;
}
.logo-circle img{
  width:60%;height:60%;
  object-fit:contain;
}
.logo-line{
  width:1px;height:.5rem;
  background:#fff;
}
.app-name{
  font-weight:600;
  font-size:1rem;
  letter-spacing:.2rem;
  text-transform:uppercase;
  margin-top:0;
  color:#fff;
}

/* Heading */
h1{
  font-weight:300;
  font-size:1.1rem;
  letter-spacing:0;
  text-transform:none;
  color:rgba(255,255,255,.7);
  margin:0 0 .25rem 0;
}
.subtitle{
  font-size:.85rem;
  color:rgba(255,255,255,.45);
  margin-bottom:1.75rem;
}

/* Account card */
.account-card{
  display:flex;
  align-items:center;
  gap:1rem;
  background:rgba(255,255,255,.05);
  border:solid 1px rgba(255,255,255,.12);
  border-radius:8px;
  padding:1rem 1.25rem;
  cursor:pointer;
  transition:background .2s,border-color .2s;
  text-decoration:none;
  color:#fff;
  text-align:left;
}
.account-card:hover{
  background:rgba(255,255,255,.1);
  border-color:rgba(255,255,255,.25);
}
.avatar{
  width:3rem;height:3rem;
  border-radius:50%;
  background:${brandPrimary};
  color:${brandBg};
  display:flex;
  align-items:center;
  justify-content:center;
  font-weight:600;
  font-size:1.1rem;
  flex-shrink:0;
  letter-spacing:.05rem;
}
.account-info{
  flex:1;
  min-width:0;
}
.account-name{
  font-weight:600;
  font-size:.95rem;
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
}
.account-email{
  font-size:.8rem;
  color:rgba(255,255,255,.5);
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
}
.chevron{
  flex-shrink:0;
  opacity:.4;
  transition:opacity .2s;
}
.account-card:hover .chevron{opacity:.8}

/* Different account link */
.switch-link{
  display:block;
  margin-top:1rem;
  padding:.85rem;
  color:rgba(255,255,255,.6);
  font-size:.85rem;
  text-decoration:none;
  border:solid 1px rgba(255,255,255,.08);
  border-radius:8px;
  transition:background .2s,color .2s,border-color .2s;
}
.switch-link:hover{
  background:rgba(255,255,255,.05);
  border-color:${brandSecondary};
  color:${brandSecondary};
}
.account-card:focus-visible,.switch-link:focus-visible{
  outline:2px solid ${brandSecondary};
  outline-offset:2px;
}

/* Footer */
.powered-by{
  font-size:.7rem;
  color:rgba(255,255,255,.3);
  text-transform:uppercase;
  letter-spacing:.15rem;
  margin-top:2.5rem;
}
.legal-footer{
  font-size:.75rem;
  color:rgba(255,255,255,.3);
  margin-top:1.5rem;
  padding-top:1rem;
  border-top:solid 1px rgba(255,255,255,.08);
}
.legal-footer a{
  color:rgba(255,255,255,.45);
  text-decoration:none;
  transition:color .2s;
}
.legal-footer a:hover{color:#fff}
.legal-sep{
  margin:0 .5rem;
  color:rgba(255,255,255,.2);
}

@media(max-width:480px){
  .logo-circle{width:4.5rem;height:4.5rem}
  .container{padding:0 1rem}
  .account-card{padding:.85rem 1rem;gap:.75rem}
  .avatar{width:2.5rem;height:2.5rem;font-size:.95rem}
}
${LOGO_CSS}
</style>
${appStylesheet(theme)}
</head>
${bodyOpenTag('account-selector')}
<div class="container">
  <div class="logo-wrap">
    ${logoCircle(theme.logoUrl, appName)}
    <div class="logo-line"></div>
    <div class="app-name">${safeAppName}</div>
  </div>

  <h1>${t('chooseAccount', locale)}</h1>
  <div class="subtitle">${t('toSignInTo', locale)} ${safeAppName}</div>

  <a href="${safeContinueUrl}" class="account-card">
    <div class="avatar">${initials}</div>
    <div class="account-info">
      <div class="account-name">${safeName || safeEmail}</div>
      ${safeName ? `<div class="account-email">${safeEmail}</div>` : ''}
    </div>
    <svg class="chevron" width="20" height="20" viewBox="0 0 20 20" fill="none"><path d="M7.5 4L13.5 10L7.5 16" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
  </a>

  <a href="${safeSwitchUrl}" class="switch-link">${t('useDifferentAccount', locale)}</a>

  <div class="powered-by">${t('poweredBy', locale)} ${safePlatformName}</div>

${legalFooter(legal, locale)}
</div>
${logoFallbackScript(nonce)}
</body>
</html>`;
}
