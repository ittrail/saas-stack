/**
 * The gateway's own pages — the account selector and the consent gate — wear
 * the app's look: its stylesheet with the same safeguards the login theme
 * applies, stable hooks for it, a logo that falls back to the app's initial
 * when it does not load, and the language the app asked for.
 *
 *   npm test --workspace=services/auth-gateway
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { appStylesheet, logoCircle, logoFallbackScript, safeCustomCss } from '../src/templates/app-branding.js';
import { renderAccountSelector, resolveLocale } from '../src/templates/account-selector.js';
import { renderConsentError } from '../src/templates/consent-gate.js';

const legal = { imprint: 'https://op.test/imprint', privacy: 'https://op.test/privacy', terms: 'https://op.test/terms' };

describe("an app's stylesheet on the gateway's pages", () => {
  it('fetches nothing and cannot leave its <style>', () => {
    const css = safeCustomCss(
      '@import "https://x.test/a.css"; body{background:url(https://x.test/p.png)} .a{content:"</style><script>alert(1)</script>"} .b{behavior:url(x.htc)}',
    );
    assert.doesNotMatch(css, /@import/);
    assert.doesNotMatch(css, /url\(/);
    assert.doesNotMatch(css, /</, 'no < survives, so no </style>');
    assert.match(css, /\\3c \/style>/, 'inside a string it reads as the same character');
    assert.doesNotMatch(css, /behavior\s*:/);
  });

  it('is left out when the app has none', () => {
    assert.equal(appStylesheet({}), '');
    assert.equal(appStylesheet({ customCss: '   ' }), '');
    assert.equal(appStylesheet({ customCss: 'h1{color:red}' }), '<style data-app-css>\nh1{color:red}\n</style>');
  });
});

describe('the logo', () => {
  it('keeps the initial in the markup, hidden, and the script brings it back when the image fails', () => {
    assert.equal(
      logoCircle('https://app.test/logo.webp', 'Demo App'),
      '<div class="logo-circle has-logo"><span class="logo-initial">D</span><img src="https://app.test/logo.webp" alt=""></div>',
    );
    assert.equal(logoCircle(undefined, 'Demo App'), '<div class="logo-circle"><span class="logo-initial">D</span></div>');
    const script = logoFallbackScript('n0nce');
    assert.match(script, /^<script nonce="n0nce">/);
    assert.match(script, /img\.complete&&!img\.naturalWidth/, 'an image that failed before the script ran is caught too');
  });
});

describe('the account selector', () => {
  const page = renderAccountSelector({
    userName: 'Max Mustermann', userEmail: 'm@x.test', appName: 'Demo App',
    theme: { logoUrl: 'https://demoapp.test/m.webp', customCss: '.account-card{border-radius:2rem}' },
    continueUrl: 'https://kc.test/auth', switchUrl: 'https://gw.test/switch', platformName: 'Example Stack',
    locale: 'de', legal, nonce: 'abc',
  });

  it('names itself for the app stylesheet and carries the app stylesheet after the stack one', () => {
    assert.match(page, /<html lang="de" data-ss-page="account-selector">/);
    assert.match(page, /<body class="ss-page ss-page-account-selector">/);
    const stack = page.indexOf('</style>');
    const app = page.indexOf('<style data-app-css>');
    assert.ok(app > stack, 'the app stylesheet comes last, so it can override the stack');
    assert.match(page, /\.account-card\{border-radius:2rem\}/);
  });

  it('has the logo with its fallback, under the page nonce', () => {
    assert.match(page, /class="logo-circle has-logo"/);
    assert.match(page, /<script nonce="abc">/);
  });
});

describe('the consent pages', () => {
  it('carry the same hooks, the app stylesheet and the logo fallback', () => {
    const page = renderConsentError({
      appName: 'Demo App', theme: { customCss: '.btn{font-weight:700}', logoUrl: 'https://demoapp.test/m.webp' },
      platformName: 'Example Stack', locale: 'fr', legal, nonce: 'xyz',
    });
    assert.match(page, /<html lang="fr" data-ss-page="consent-error">/);
    assert.match(page, /<body class="ss-page ss-page-consent-error">/);
    assert.match(page, /<style data-app-css>\n\.btn\{font-weight:700\}/);
    assert.match(page, /<script nonce="xyz">/);
  });
});

describe("the pages' language", () => {
  it("is the app's ui_locales first, then the browser's", () => {
    assert.equal(resolveLocale('en-US,en;q=0.9', 'de'), 'de');
    assert.equal(resolveLocale('en-US', 'xx de-AT'), 'de', 'the first supported one, matched by base language');
    assert.equal(resolveLocale('fr-FR', 'xx'), 'fr', 'nothing usable in ui_locales: the browser decides');
    assert.equal(resolveLocale(undefined, undefined), 'en');
  });
});
