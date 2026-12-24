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

// The rule stands in four places, because four programs write a page an app may
// style: here, the portal, the login theme and the account console. The other
// three are held to these same examples in admin-portal/test/app-css.test.js.

const U = 'https://example.org/x';

/** Each of these loads something when a browser reads it. */
const LOADS = [
  `@import "${U}";`,
  `@IMPORT url(${U});`,
  `@import/**/"${U}" screen;`,
  `@im@import;port "${U}";`,
  `@\\69mport "${U}";`,
  `@\\000069mport "${U}";`,
  `@\\0069 mport "${U}";`,
  `@i\\mport "${U}";`,
  `@\\49\tMPOR\\54\r\n "${U}";`,
  `a{background:url(${U})}`,
  `a{background:URL("${U}")}`,
  `a{background:url(${U}`,
  `a{background:\\75rl(${U})}`,
  `a{background:\\75 rl(${U})}`,
  `a{background:\\000075rl(${U})}`,
  `a{background:u\\rl(${U})}`,
  `a{background:u\\72\\6c(${U})}`,
  `a{background:image-set("${U}" 1x)}`,
  `a{background:-webkit-image-set("${U}" 1x)}`,
  `a{background:image\\-set("${U}" 1x)}`,
  `a{background:image\\2d set("${U}" 1x)}`,
  `a{background:image\\00002dset("${U}" 1x)}`,
  `a{background:im\\61ge-s\\65t("${U}" 1x)}`,
  `a{background:image("${U}")}`,
  `a{background:src("${U}")}`,
  `a{--u:"${U}";background:s\\72 c(var(--u))}`,
  `@font-face{font-family:x;src:url(${U}) format("woff2")}`,
];

/** These load nothing, and do not start to when an escape in them is read. */
const HARMLESS = [
  `a{background:uurl()rl(${U})}`,
  `@\\\\\\69mport "${U}";`,
  `a{background:u\\7\\32 l(${U})}`,
  `a{background:ur\\6\\63 (${U})}`,
  `a{background:\\\\75rl(${U})}`,
  `a{background:image\\\\-set("${U}" 1x)}`,
];

/** What a browser would load from, read as the CSS syntax defines tokens. */
function loads(css: string): string[] {
  const text = css.replace(/\r\n?|\f/g, '\n').replace(/\/\*[\s\S]*?(?:\*\/|$)/g, ' /**/ ');
  // Every escape read, and its characters marked as part of a name.
  const read = text.replace(/\\(?:([0-9a-f]{1,6})[ \t\n]?|([^\n]))/gi, (_m, hex, char) => {
    const value = hex ? String.fromCodePoint(Math.min(Number.parseInt(hex, 16) || 0xfffd, 0x10ffff)) : char;
    return /[a-z0-9-]/i.test(value) ? value : '_';
  });
  return (read.match(/@import(?![\w-])|(?:^|[^\w-])(?:url|src|image|image-set|-webkit-image-set)\(/gi) || []).map((m) => m.toLowerCase());
}

const KEPT = [
  '.btn{color:#fff;background:linear-gradient(90deg,#123456,rgba(0,0,0,.5))}',
  '.quote::before{content:"\\201C";font-family:"Icon Font"}',
  '.icon::before{content:"\\f101"}.md\\:w-1\\/2{width:50%}.\\31 0{margin:0}.\\-{top:0}',
  '@media (min-width:40em) and (prefers-color-scheme:dark){:root{--brand:#fff}}',
  '@font-face{font-family:x;src:local("Arial")}',
  '.image,.src,.url{background-image:none}\n#important{color:red!important}',
];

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

  it('loads nothing, however that is written', () => {
    for (const css of LOADS) {
      assert.notDeepEqual(loads(css), [], `the example loads: ${css}`);
      assert.deepEqual(loads(safeCustomCss(css)), [], `${css}  ->  ${safeCustomCss(css)}`);
    }
    assert.deepEqual(loads(safeCustomCss(LOADS.join('\n'))), []);
    for (const css of HARMLESS) {
      assert.deepEqual(loads(css), [], css);
      assert.deepEqual(loads(safeCustomCss(css)), [], `${css}  ->  ${safeCustomCss(css)}`);
    }
  });

  it('is otherwise left as it is', () => {
    for (const css of KEPT) assert.equal(safeCustomCss(css), css);
  });

  it('keeps the rules around what is taken out', () => {
    assert.match(safeCustomCss(`@import "${U}";\n.a{color:red}`), /;\n\.a\{color:red\}$/);
    assert.equal(safeCustomCss(`.a{background:url(${U}) no-repeat;color:red}`), '.a{background:none no-repeat;color:red}');
    assert.equal(safeCustomCss('.\\61 {color:r\\65 d}'), '.a{color:red}');
  });

  it('is read in no time, and dropped when it hides behind too many backslashes', () => {
    const started = Date.now();
    for (const css of ['\\'.repeat(50_000), 'url('.repeat(12_500), '@import'.repeat(7_000), '\\75 '.repeat(12_500), 'image'.repeat(10_000)]) {
      assert.deepEqual(loads(safeCustomCss(css)), []);
    }
    assert.equal(safeCustomCss(`${'\\'.repeat(100)}75rl(${U})`), '');
    assert.ok(Date.now() - started < 1000, `${Date.now() - started} ms`);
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
