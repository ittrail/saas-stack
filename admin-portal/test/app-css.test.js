/**
 * An app's stylesheet restyles a page and loads nothing.
 *
 * The rule stands in four places, because four programs write the page: here,
 * the login theme, the account console and the auth-gateway's own pages
 * (services/auth-gateway/src/templates/app-branding.ts). The two in the theme
 * are read from their files and held to the same examples.
 */

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { describe, it } = require('node:test');
const { safeCustomCss, appStylesheet } = require('../app-css');

const THEME = join(__dirname, '..', '..', 'keycloak', 'themes', 'saas-stack');

/** The function `name` of a script, by its indentation. */
function fromFile(path, name) {
  const source = readFileSync(join(THEME, path), 'utf8').replace(/\r\n/g, '\n');
  const found = new RegExp(`^( *)function ${name}\\(css\\) \\{\\n[\\s\\S]*?\\n\\1\\}$`, 'm').exec(source);
  assert.ok(found, `${name} in ${path}`);
  return new Function(`${found[0]}\nreturn ${name};`)();
}

const COPIES = {
  'the portal': safeCustomCss,
  'the login theme': fromFile('login/branding.ftl', 'safeCss'),
  'the account console': fromFile('account/resources/js/saas-stack-account.js', 'safeCss'),
};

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
function loads(css) {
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

for (const [where, filter] of Object.entries(COPIES)) {
  describe(`an app's stylesheet in ${where}`, () => {
    it('loads nothing, however that is written', () => {
      for (const css of LOADS) {
        assert.notDeepEqual(loads(css), [], `the example loads: ${css}`);
        assert.deepEqual(loads(filter(css)), [], `${css}  ->  ${filter(css)}`);
      }
      assert.deepEqual(loads(filter(LOADS.join('\n'))), []);
      for (const css of HARMLESS) {
        assert.deepEqual(loads(css), [], css);
        assert.deepEqual(loads(filter(css)), [], `${css}  ->  ${filter(css)}`);
      }
    });

    it('is otherwise left as it is', () => {
      for (const css of KEPT) assert.equal(filter(css), css);
    });

    it('keeps the rules around what is taken out', () => {
      assert.match(filter(`@import "${U}";\n.a{color:red}`), /;\n\.a\{color:red\}$/);
      assert.equal(filter(`.a{background:url(${U}) no-repeat;color:red}`), '.a{background:none no-repeat;color:red}');
      assert.equal(filter('.\\61 {color:r\\65 d}'), '.a{color:red}');
    });

    it('is read in no time, and dropped when it hides behind too many backslashes', () => {
      const started = Date.now();
      for (const css of ['\\'.repeat(50_000), 'url('.repeat(12_500), '@import'.repeat(7_000), '\\75 '.repeat(12_500), 'image'.repeat(10_000)]) {
        assert.deepEqual(loads(filter(css)), []);
      }
      assert.equal(filter(`${'\\'.repeat(100)}75rl(${U})`), '');
      assert.ok(Date.now() - started < 1000, `${Date.now() - started} ms`);
    });

    it('is nothing for anything but text', () => {
      for (const css of [undefined, null, 5, {}, '']) assert.equal(filter(css), '');
    });
  });
}

describe('an app\'s stylesheet in a page', () => {
  it('cannot end its style element', () => {
    const html = appStylesheet({ customCss: 'a{content:"</style><script>alert(1)</script>"}\\</style>' });
    assert.equal(html.match(/<\/style/g).length, 1);
    assert.doesNotMatch(html, /<script/);
    assert.equal(appStylesheet({ customCss: '  ' }), '');
    assert.equal(appStylesheet(undefined), '');
  });
});
