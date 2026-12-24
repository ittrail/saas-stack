/*
 * SaaS Stack account console — branding.
 *
 * The console is a compiled React application, so this file deliberately
 * touches nothing React owns. It sets four things on the document and then
 * gets out of the way:
 *
 *   1. the PatternFly dark-theme class, unconditionally;
 *   2. the browser tab's title and icon;
 *   3. the --brand-* custom properties the stylesheet reads;
 *   4. --saas-stack-brand-name, the operator's name, which the stylesheet
 *      draws as the masthead's wordmark beside the logo circle.
 *
 * It is the account-console counterpart of the login theme's branding.ftl and
 * fetches the same two endpoints, which are served by the admin portal on the
 * SAME ORIGIN as this page: Traefik gives Keycloak /realms, /resources and
 * /js on auth.<BASE_DOMAIN> and the portal everything else. No CORS, no
 * configuration, no second hostname to keep in step.
 */

// ── 1. Dark, always ─────────────────────────────────────────────────────────
//
// theme.properties points the parent's prefers-color-scheme toggle at a class
// nothing styles, so this is the only thing that puts the console into
// PatternFly's dark palette. The stylesheet has already repainted that palette
// on :root, so this is not what makes the page dark — it is what makes the
// component-level rules PatternFly gates on `.pf-v5-theme-dark` agree with it.
document.documentElement.classList.add('pf-v5-theme-dark');

// ── 2. Who this stack belongs to ────────────────────────────────────────────
//
// The tab names the app a visit came from when there is one, else the
// operator. The two fetches below race, so each records only its own name
// and the title is decided here — it used to be whichever answered last.
let platformName = '';
let appName = '';
function setTitle() {
  const name = appName || platformName;
  if (name) document.title = `Account — ${name}`;
}

// The operator's own logo (BRAND_LOGO_URL) in place of the theme's neutral mark. The
// console draws its masthead after this script has run, so the image is awaited: an
// observer sets it as soon as the masthead's <img> exists and stops then, or after 10 s.
// Like the wordmark below, it is the operator's even on a visit an app referred.
function showPlatformLogo(url) {
  if (!url) return;
  const apply = () => {
    const img = document.querySelector('.pf-v5-c-masthead__brand img');
    if (!img) return false;
    img.src = url;
    return true;
  };
  if (apply()) return;
  const observer = new MutationObserver(() => {
    if (apply()) observer.disconnect();
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
  setTimeout(() => observer.disconnect(), 10000);
}

// The wordmark is the OPERATOR'S name even on a visit an app referred: this
// is the platform's account, shared by every app on it, and the console's own
// "Back to <app>" link already names the app. It travels as a CSS string, so
// control characters are dropped and JSON.stringify supplies the quoting —
// its escapes for `"` and `\` are CSS's too, so the value cannot end the
// string early.
fetch('/platform-info')
  .then((r) => (r.ok ? r.json() : {}))
  .then((p) => {
    showPlatformLogo(safeUrl(p.brandLogoUrl));
    const raw = p.brandName || p.brandLegalName;
    if (typeof raw !== 'string') return;
    const name = Array.from(raw)
      .filter((ch) => ch >= ' ' && ch !== '\u007f')
      .join('')
      .trim();
    if (!name) return;
    platformName = name;
    setTitle();
    document.documentElement.style.setProperty('--saas-stack-brand-name', JSON.stringify(name));
  })
  .catch(() => {});

// ── 3. Per-app branding ─────────────────────────────────────────────────────
//
// An app sends its users here with ?referrer=<clientId>, which is Keycloak's
// own convention — the console reads the same parameter to draw its "Back to
// <app>" link. Reusing it means the page a user lands on is coloured like the
// app they came from, with no new parameter for an app to learn.
//
// With no referrer there is nothing to brand for: this is the shared account
// surface of the whole stack, and the stylesheet's stack-wide defaults are the
// honest answer.
const referrer = new URLSearchParams(window.location.search).get('referrer');

// The same rules as the login theme's branding.ftl: a URL is used only when
// it is http(s), a data: image or a path on this origin, and custom CSS may
// restyle but not load: @import, url(), src(), image() and image-set() are
// taken out however they are written, so no stylesheet an app supplies can
// carry data off this page.
function safeUrl(u) {
  if (typeof u !== 'string') return null;
  const v = u.trim();
  if (/^https?:\/\//i.test(v) || /^data:image\//i.test(v) || /^\/(?!\/)/.test(v)) return v;
  return null;
}
function safeCss(css) {
  if (typeof css !== 'string') return '';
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
    .replace(/behavior\s*:/gi, '-x-removed:');
}

if (referrer) {
  fetch(`/branding/${encodeURIComponent(referrer)}`)
    .then((r) => (r.ok ? r.json() : {}))
    .then((b) => {
      if (!b || typeof b !== 'object') return;
      const root = document.documentElement;

      // The same four fields the login page applies, applied the same way.
      if (b.primaryColor) root.style.setProperty('--brand-primary', b.primaryColor);
      if (b.secondaryColor) root.style.setProperty('--brand-secondary', b.secondaryColor);
      if (b.backgroundColor) root.style.setProperty('--brand-bg', b.backgroundColor);

      // The favicon is a URL, not a colour, so it cannot go through a custom
      // property; it is checked above and only ever used as an href.
      const favicon = safeUrl(b.faviconUrl);
      if (favicon) {
        let icon = document.querySelector('link[rel="icon"]');
        if (!icon) {
          icon = document.createElement('link');
          icon.rel = 'icon';
          document.head.appendChild(icon);
        }
        icon.removeAttribute('type');
        icon.href = favicon;
      }

      if (typeof b.displayName === 'string' && b.displayName.trim()) {
        appName = b.displayName.trim();
        setTitle();
      }

      // customCss last, so an app can override anything above it.
      const css = safeCss(b.customCss);
      if (css) {
        const style = document.createElement('style');
        style.textContent = css;
        document.head.appendChild(style);
      }
    })
    .catch(() => {});
}
