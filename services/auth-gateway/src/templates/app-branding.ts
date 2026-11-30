import type { ThemeConfig } from '@saas-stack/shared';

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/**
 * What the gateway's own pages — the account selector and the consent gate's
 * three pages — take from an app's theme besides its colours: the logo, with
 * a fallback when it does not load, and the app's own `customCss`, so these
 * pages look like the app's login screen instead of breaking from it.
 *
 * Every page carries the same hooks for that stylesheet, and they are a
 * contract (docs/auth-gateway-api.md § 11.5): `html[data-ss-page]` names the page, `body.ss-page`
 * marks every one of them, and the class names on the elements below stay as
 * they are.
 */

/** The page names `html[data-ss-page]` carries. */
export type GatewayPage = 'account-selector' | 'consent' | 'consent-declined' | 'consent-error';

/** The opening tag every gateway page starts with: language and page name for the app's CSS. */
export function htmlOpenTag(locale: string, page: GatewayPage): string {
  return `<html lang="${escapeHtml(locale)}" data-ss-page="${page}">`;
}

/** The body tag: one class for every gateway page, one for this page. */
export function bodyOpenTag(page: GatewayPage): string {
  return `<body class="ss-page ss-page-${page}">`;
}

/**
 * An app's customCss as the login theme admits it (branding.ftl's safeCss):
 * no @import, no url() — so nothing is fetched from anywhere — and none of the
 * old script-bearing properties. Unlike there it is written into the page on
 * the server, inside a <style>, so a `<` must not survive either: `</style>`
 * would end the stylesheet and start markup. CSS has no use for `<` outside a
 * string, and inside one the escape `\3c ` reads as the same character.
 */
export function safeCustomCss(css: string | undefined): string {
  if (typeof css !== 'string' || !css.trim()) return '';
  return css
    .replace(/@import[^;]*;?/gi, '')
    .replace(/url\s*\([^)]*\)/gi, 'none')
    .replace(/expression\s*\(/gi, 'none(')
    .replace(/-moz-binding\s*:/gi, '-x-removed:')
    .replace(/behavior\s*:/gi, '-x-removed:')
    .replace(/</g, '\\3c ');
}

/** The app's stylesheet, last in the head so it can override the stack's. */
export function appStylesheet(theme: ThemeConfig): string {
  const css = safeCustomCss(theme.customCss);
  return css ? `<style data-app-css>\n${css}\n</style>` : '';
}

/** The logo circle's own rules: the initial shows until a logo has loaded. */
export const LOGO_CSS =
  '.logo-circle .logo-initial{font-weight:600;font-size:1.5rem}' +
  '.logo-circle.has-logo .logo-initial{display:none}';

/**
 * The logo, or the app name's first letter. With a logo the letter is in the
 * markup too, hidden, and comes back when the image fails — a logo URL that
 * answers 401 or 404 used to leave a broken-image icon in the middle of the
 * page.
 */
export function logoCircle(logoUrl: string | undefined, appName: string): string {
  const initial = `<span class="logo-initial">${escapeHtml(appName.trim()[0] ?? '')}</span>`;
  if (!logoUrl) return `<div class="logo-circle">${initial}</div>`;
  return `<div class="logo-circle has-logo">${initial}<img src="${escapeHtml(logoUrl)}" alt=""></div>`;
}

/**
 * Drops a logo that did not load and shows the initial instead. Runs at the
 * end of the body, so an image that failed before it ran is caught by
 * `complete` with no natural width.
 */
export function logoFallbackScript(nonce: string): string {
  return `<script nonce="${escapeHtml(nonce)}">
(function(){var img=document.querySelector('.logo-circle.has-logo img');if(!img)return;
function fail(){var c=img.parentNode;if(c)c.classList.remove('has-logo');img.remove();}
if(img.complete&&!img.naturalWidth)fail();else img.addEventListener('error',fail);})();
</script>`;
}
