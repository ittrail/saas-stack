// An app's own stylesheet on the portal's pages for its customers: the
// hosted plan page and the order page.
//
// The same rules as the auth-gateway's pages (services/auth-gateway/src/
// templates/app-branding.ts), the login theme (branding.ftl) and the account
// console (saas-stack-account.js); test/app-css.test.js holds the copies to the
// same examples. An app may restyle anything and load nothing: @import and the
// functions that name a file, url(), src(), image() and image-set(), are taken
// out however they are written, so no stylesheet can send what is shown or
// typed here anywhere else, and the old script-bearing properties go with them. The CSS is written into a <style> on
// the server, so a `<` must not survive either: `</style>` would end the
// stylesheet and start markup. Inside a CSS string, the escape `\3c ` reads as
// the same character.
//
// Every page carries the same hooks, and they are a contract (docs/auth-gateway-api.md § 11.5):
// `html[data-ss-portal-page="plan"|"order"]`, `body.ss-portal-page`,
// `body.ss-portal-page-<page>`. They are not the gateway pages'
// `data-ss-page`: a stylesheet written for those (a white card on the login's
// background) must not land on these pages unasked.

function safeCustomCss(css) {
  if (typeof css !== 'string' || !css.trim()) return '';
  // CSS lets an escape stand for any character: `\75 rl(` is `url(`. Escaped
  // letters are written out first, so that what follows sees every name.
  const letter = /\\(?:(0{0,3}(?:4[1-9a-f]|5[0-9a]|6[1-9a-f]|7[0-9a])(?![0-9a-f])|0{4}(?:4[1-9a-f]|5[0-9a]|6[1-9a-f]|7[0-9a]))(?:\r\n|[ \t\r\n\f])?|([g-z]))/gi;
  for (let round = 0, before = null; css !== before; round += 1) {
    if (round > 10) return '';
    before = css;
    css = css.replace(letter, (_escape, hex, char) => char || String.fromCharCode(Number.parseInt(hex, 16)));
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

/** The app's stylesheet, last in the head so it overrides the page's own. */
function appStylesheet(theme) {
  const css = safeCustomCss(theme && theme.customCss);
  return css ? `<style data-app-css>\n${css}\n</style>` : '';
}

module.exports = { safeCustomCss, appStylesheet };
