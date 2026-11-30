// An app's own stylesheet on the portal's pages for its customers: the
// hosted plan page and the order page.
//
// The same rules as the auth-gateway's pages (services/auth-gateway/src/
// templates/app-branding.ts) and the login theme (branding.ftl): an app may
// restyle anything and load nothing. @import and url() are stripped, so no
// stylesheet can send what is shown or typed here anywhere else, and the old
// script-bearing properties go with them. The CSS is written into a <style> on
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
  return css
    .replace(/@import[^;]*;?/gi, '')
    .replace(/url\s*\([^)]*\)/gi, 'none')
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
