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
 * An app's customCss as every page of the stack admits it: it may restyle
 * anything and load nothing. @import and the functions that name a file, url(),
 * src(), image() and image-set(), are taken out however they are written, and
 * the old script-bearing properties go with them. The portal's app-css.js, the
 * login theme (branding.ftl) and the account console have the same rule; keep
 * the four alike.
 *
 * Unlike in the theme it is written into the page on the server, inside a
 * <style>, so a `<` must not survive either: `</style>` would end the
 * stylesheet and start markup. CSS has no use for `<` outside a string, and
 * inside one the escape `\3c ` reads as the same character.
 */
export function safeCustomCss(customCss: string | undefined): string {
  if (typeof customCss !== 'string' || !customCss.trim()) return '';
  let css = customCss;
  // CSS lets an escape stand for any character: `\75 rl(` is `url(`. Escaped
  // letters are written out first, so that what follows sees every name.
  const letter = /\\(?:(0{0,3}(?:4[1-9a-f]|5[0-9a]|6[1-9a-f]|7[0-9a])(?![0-9a-f])|0{4}(?:4[1-9a-f]|5[0-9a]|6[1-9a-f]|7[0-9a]))(?:\r\n|[ \t\r\n\f])?|([g-z]))/gi;
  for (let round = 0, before = ''; css !== before; round += 1) {
    if (round > 10) return '';
    before = css;
    css = css.replace(letter, (_escape: string, hex: string | undefined, char: string | undefined) => char || String.fromCharCode(Number.parseInt(hex ?? '', 16)));
  }
  return css
    .replace(/@import/gi, '@x-removed')
    .replace(/url\s*\([^)]*\)?/gi, 'none')
    .replace(/(?:src|image(?:(?:-|\\-|\\0{0,4}2d(?:\r\n|[ \t\r\n\f])?)set)?)\(/gi, '-x-removed(')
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
