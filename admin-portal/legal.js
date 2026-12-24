// ── The stack's own legal pages ─────────────────────────────────────────────
//
// THE PAGES EVERY OTHER SURFACE LINKS TO. The login theme, the consent gate,
// the account selector, the plan page, this portal's own footer and the mail
// footer all point at an imprint, a privacy notice and the platform terms.
// Until now those had to exist somewhere else — on the operator's marketing
// site, at a URL the operator remembered to set — and the shipped defaults
// pointed at ONE operator's site, which on anybody else's stack sent every
// user to somebody else's imprint. So the stack serves them itself, at
//
//     /legal/terms     /legal/privacy     /legal/imprint
//
// on the auth hostname, in the reader's language (`?lang=` or
// Accept-Language; English, German, French and Spanish ship), from two
// layers:
//
//   1. THE OPERATOR'S OWN WORDING: `<doc>.<lang>.md` in LEGAL_DIR, a directory
//      mounted into the container. Markdown, nothing else. This is the layer
//      a production stack is expected to use.
//   2. THE SHIPPED TEMPLATE in ./legal/, filled in from BRAND_* and the list
//      of applications registered on the stack. A complete, generic set of
//      platform documents for "an identity and billing platform operated by
//      {legal name} that hosts sign-in, consent and subscription management
//      for the applications listed on it" — which is exactly what this stack
//      is and all it is. Outside production the page carries a visible note
//      that it IS the template, so nobody mistakes a draft for legal review.
//
// The Markdown renderer here is deliberately small and deliberately strict:
// headings, paragraphs, lists, emphasis, code spans, links and rules, and
// NOTHING ELSE. Raw HTML in a source file is escaped, not passed through. The
// file is operator-supplied and served to every user of every app on the
// stack, and a template language with a runtime or an HTML pass-through is
// a stored XSS waiting for a careless mount.

const fs = require('fs');
const path = require('path');

const {
  ENVIRONMENT,
  BRAND_NAME,
  BRAND_LEGAL_NAME,
  BRAND_ADDRESS_LINES,
  BRAND_EMAIL,
  BRAND_PHONE,
  BRAND_REGISTER,
  BRAND_VAT_ID,
  BRAND_REPRESENTATIVE,
  BILLING_PROVIDER,
  LEGAL_URLS,
  LEGAL_DIR,
  PORTAL_URL,
  PLATFORM_TERMS_VERSION,
  ACCOUNT_CONSOLE_URL,
} = require('./config');
const { escapeHtml } = require('./util');

/**
 * The three documents, and what each is called in the languages that ship.
 * The names match the headings of the shipped templates and the labels the
 * login theme and the account selector use for the same links.
 */
const DOCUMENTS = {
  terms: {
    en: 'Platform terms',
    de: 'Nutzungsbedingungen der Plattform',
    fr: 'Conditions d’utilisation de la plateforme',
    es: 'Condiciones de uso de la plataforma',
  },
  privacy: {
    en: 'Privacy notice',
    de: 'Datenschutzerklärung',
    fr: 'Politique de confidentialité',
    es: 'Política de privacidad',
  },
  imprint: {
    en: 'Legal notice',
    de: 'Impressum',
    fr: 'Mentions légales',
    es: 'Aviso legal',
  },
};

/**
 * Every language a shipped template exists in, in the order the language
 * switcher lists them. A language here must have all three
 * `legal/<doc>.<lang>.md` files (test/legal-languages.test.js checks it).
 */
const LANGUAGES = ['en', 'de', 'fr', 'es'];

const TEMPLATE_DIR = path.join(__dirname, 'legal');

/** How long a document read off disk is trusted before its mtime is re-checked. */
const CACHE_TTL_MS = 10_000;

const fileCache = new Map();

// ── Language ────────────────────────────────────────────────────────────────

/**
 * Which language to serve: an explicit `?lang=`, else the best Accept-Language
 * match, else English. Only base languages are distinguished — `de-AT` is
 * `de`, `fr-CA` is `fr`, `es-419` is `es` — because the documents ship once
 * per language and a region variant of any of them would be the same text.
 */
function resolveLanguage(queryLang, acceptLanguage) {
  const explicit = String(queryLang || '').trim().toLowerCase();
  if (LANGUAGES.includes(explicit)) return explicit;

  const entries = String(acceptLanguage || '')
    .split(',')
    .map((part) => {
      const [tag, q] = part.trim().split(';');
      const weight = q ? parseFloat(String(q).replace(/^\s*q=/, '')) : 1;
      return { tag: tag.trim().toLowerCase(), weight: Number.isFinite(weight) ? weight : 0 };
    })
    .filter((e) => e.tag)
    .sort((a, b) => b.weight - a.weight);

  for (const { tag } of entries) {
    const base = tag.split('-')[0];
    if (LANGUAGES.includes(base)) return base;
  }
  return 'en';
}

// ── Sources ─────────────────────────────────────────────────────────────────

function readCached(file) {
  const now = Date.now();
  const cached = fileCache.get(file);
  if (cached && now - cached.checkedAt < CACHE_TTL_MS) return cached.content;
  try {
    const stat = fs.statSync(file);
    if (cached && cached.mtimeMs === stat.mtimeMs) {
      cached.checkedAt = now;
      return cached.content;
    }
    const content = fs.readFileSync(file, 'utf8');
    fileCache.set(file, { content, mtimeMs: stat.mtimeMs, checkedAt: now });
    return content;
  } catch {
    fileCache.set(file, { content: null, mtimeMs: 0, checkedAt: now });
    return null;
  }
}

/**
 * The Markdown for one document in one language, and where it came from.
 *
 * The operator's own file wins, in the requested language or — when the
 * operator wrote only one — in English, because the operator's real terms in
 * the wrong language are still the operator's real terms, and the shipped
 * template in the right language is not. Only when the operator has mounted
 * nothing for this document does the template apply.
 */
function loadDocument(doc, lang) {
  const candidates = [
    { file: path.join(LEGAL_DIR, `${doc}.${lang}.md`), origin: 'operator', lang },
    { file: path.join(LEGAL_DIR, `${doc}.en.md`), origin: 'operator', lang: 'en' },
    { file: path.join(TEMPLATE_DIR, `${doc}.${lang}.md`), origin: 'template', lang },
    { file: path.join(TEMPLATE_DIR, `${doc}.en.md`), origin: 'template', lang: 'en' },
  ];
  for (const candidate of candidates) {
    const content = readCached(candidate.file);
    if (content && content.trim()) return { markdown: content, origin: candidate.origin, lang: candidate.lang };
  }
  return null;
}

// ── The template language ───────────────────────────────────────────────────
//
// The same mustache subset `packages/shared/src/mail-templates.ts` uses for
// the mail catalogue — `{{name}}`, `{{#name}}…{{/name}}` (sections, iterating
// arrays), `{{^name}}…{{/name}}` (inverted) — ported rather than imported
// because the portal is plain CommonJS. Values are substituted as TEXT into
// the Markdown source and escaped by the Markdown renderer afterwards, so a
// legal name containing `<` is shown, not interpreted.

function lookup(vars, name) {
  if (name === '.') return vars['.'];
  let current = vars;
  for (const part of name.split('.')) {
    if (current === null || current === undefined || typeof current !== 'object') return undefined;
    current = current[part];
  }
  return current;
}

function truthy(value) {
  if (Array.isArray(value)) return value.length > 0;
  if (value === null || value === undefined || value === false || value === '') return false;
  return true;
}

function stringify(value) {
  if (value === null || value === undefined || value === false) return '';
  return String(value);
}

function fillTemplate(template, vars) {
  const tokens = template.split(/(\{\{[#^/]?\s*[\w.]+\s*\}\})/g);
  let index = 0;
  let scope = vars;

  function walk(stopTag) {
    let out = '';
    while (index < tokens.length) {
      const token = tokens[index];
      index += 1;
      const match = /^\{\{([#^/]?)\s*([\w.]+)\s*\}\}$/.exec(token);
      if (!match) {
        out += token;
        continue;
      }
      const [, sigil, name] = match;
      if (sigil === '/') {
        if (stopTag !== name) throw new Error(`{{/${name}}} closes nothing`);
        return out;
      }
      if (sigil === '#' || sigil === '^') {
        const start = index;
        const value = lookup(scope, name);
        if (sigil === '#' && Array.isArray(value)) {
          let rendered = '';
          const outer = scope;
          for (const item of value) {
            index = start;
            scope = item !== null && typeof item === 'object' ? { ...outer, ...item, '.': item } : { ...outer, '.': item };
            rendered += walk(name);
          }
          scope = outer;
          if (value.length === 0) {
            index = start;
            walk(name);
          }
          out += rendered;
          continue;
        }
        const body = walk(name);
        const shouldRender = sigil === '#' ? truthy(value) : !truthy(value);
        if (shouldRender) out += body;
        continue;
      }
      out += stringify(lookup(scope, name));
    }
    if (stopTag !== null) throw new Error(`{{#${stopTag}}} is never closed`);
    return out;
  }

  return walk(null);
}

// ── Markdown → HTML ─────────────────────────────────────────────────────────

const SAFE_HREF = /^(https?:\/\/|mailto:|\/|#)/i;

/**
 * Inline markup on a line that has ALREADY been HTML-escaped: code spans,
 * bold, italics, links. A link whose target is not http(s), mailto, absolute
 * path or fragment is rendered as text with the URL beside it rather than as
 * a `javascript:` anchor.
 */
function inline(escaped) {
  let text = escaped;
  text = text.replace(/`([^`]+)`/g, '<code>$1</code>');
  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/(^|[^*\w])\*([^*\n]+)\*(?![\w*])/g, '$1<em>$2</em>');
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, label, href) =>
    SAFE_HREF.test(href) ? `<a href="${href}">${label}</a>` : `${label} (${href})`,
  );
  return text;
}

function renderMarkdown(markdown) {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let para = [];
  let list = null;
  let quote = [];

  const flushPara = () => {
    if (para.length === 0) return;
    const html = para
      .map((line) => {
        const hardBreak = /( {2}|\\)$/.test(line);
        const body = inline(escapeHtml(line.replace(/( {2,}|\\)$/, '').trim()));
        return hardBreak ? `${body}<br>` : body;
      })
      .join('\n');
    out.push(`<p>${html}</p>`);
    para = [];
  };
  const flushList = () => {
    if (!list) return;
    out.push(`<${list.type}>${list.items.map((item) => `<li>${item}</li>`).join('')}</${list.type}>`);
    list = null;
  };
  const flushQuote = () => {
    if (quote.length === 0) return;
    out.push(`<blockquote><p>${quote.map((line) => inline(escapeHtml(line))).join('<br>')}</p></blockquote>`);
    quote = [];
  };
  const flushAll = () => {
    flushPara();
    flushList();
    flushQuote();
  };

  for (const raw of lines) {
    const line = raw.replace(/\t/g, '    ');
    let m;

    if (/^\s*$/.test(line)) {
      // A blank line ends a paragraph and a quote. A list survives it, so a
      // template can put a section tag on its own line between two items
      // without splitting the list in two.
      flushPara();
      flushQuote();
      continue;
    }
    if ((m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line))) {
      flushAll();
      const level = m[1].length;
      out.push(`<h${level}>${inline(escapeHtml(m[2]))}</h${level}>`);
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flushAll();
      out.push('<hr>');
      continue;
    }
    if ((m = /^\s*[-*+]\s+(.+)$/.exec(line))) {
      flushPara();
      flushQuote();
      if (list && list.type !== 'ul') flushList();
      if (!list) list = { type: 'ul', items: [] };
      list.items.push(inline(escapeHtml(m[1])));
      continue;
    }
    if ((m = /^\s*\d+[.)]\s+(.+)$/.exec(line))) {
      flushPara();
      flushQuote();
      if (list && list.type !== 'ol') flushList();
      if (!list) list = { type: 'ol', items: [] };
      list.items.push(inline(escapeHtml(m[1])));
      continue;
    }
    if ((m = /^\s*>\s?(.*)$/.exec(line))) {
      flushPara();
      flushList();
      quote.push(m[1]);
      continue;
    }
    if (list && /^\s{2,}\S/.test(line)) {
      // An indented line under a list item continues that item.
      list.items[list.items.length - 1] += ' ' + inline(escapeHtml(line.trim()));
      continue;
    }
    flushList();
    flushQuote();
    para.push(line);
  }
  flushAll();
  return out.join('\n');
}

// ── The page ────────────────────────────────────────────────────────────────

/**
 * A value as words on one line, whatever Markdown would make of it: its
 * punctuation passes through the renderer as private-use characters, which mean
 * nothing there, and `withPunctuation` puts it back into the finished HTML. `:`
 * and `/` stay, because a link is checked for its scheme.
 */
const PUNCTUATION = /[!-.;-@[-`{-~]/g;
const asText = (value) =>
  String(value ?? '')
    .replace(/[\ue000-\uf8ff]/g, '')
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim()
    .replace(PUNCTUATION, (char) => String.fromCharCode(0xe000 + char.charCodeAt(0)));
const withPunctuation = (html) =>
  html.replace(/[\ue021-\ue07e]/g, (char) => escapeHtml(String.fromCharCode(char.charCodeAt(0) - 0xe000)));

/** What the templates can say. Plain text, every one of them (asText). */
function templateVars(apps) {
  const vars = {
    brandName: BRAND_NAME,
    legalName: BRAND_LEGAL_NAME || BRAND_NAME,
    addressInline: BRAND_ADDRESS_LINES.join(', '),
    email: BRAND_EMAIL,
    phone: BRAND_PHONE,
    register: BRAND_REGISTER,
    vatId: BRAND_VAT_ID,
    representative: BRAND_REPRESENTATIVE,
    portalUrl: PORTAL_URL,
    accountUrl: ACCOUNT_CONSOLE_URL,
    imprintUrl: LEGAL_URLS.imprint,
    privacyUrl: LEGAL_URLS.privacy,
    termsUrl: LEGAL_URLS.terms,
    termsVersion: PLATFORM_TERMS_VERSION,
    paymentProvider: BILLING_PROVIDER === 'stripe' ? 'Stripe' : BILLING_PROVIDER === 'paddle' ? 'Paddle' : '',
  };
  return {
    ...Object.fromEntries(Object.entries(vars).map(([name, value]) => [name, asText(value)])),
    address: BRAND_ADDRESS_LINES.map(asText).join('  \n'),
    stripe: BILLING_PROVIDER === 'stripe',
    paddle: BILLING_PROVIDER === 'paddle',
    apps: (apps || []).map((a) => ({
      name: asText(a.displayName || a.appId),
      domain: asText(a.domain),
      url: a.domain ? asText(`https://${a.domain}`) : '',
    })),
  };
}

// Every string the page chrome renders, in every language in LANGUAGES. The
// documents themselves are the Markdown files; these are only what sits
// around them.

const NOTE = {
  en:
    'Template — review before relying on it. This page is the generic document shipped with the ' +
    'stack, filled in from configuration. Mount your own reviewed wording in LEGAL_DIR before ' +
    'going live. This note appears only while ENVIRONMENT is not "production".',
  de:
    'Vorlage — vor Verwendung prüfen. Diese Seite ist das mit dem Stack ausgelieferte generische ' +
    'Dokument, befüllt aus der Konfiguration. Vor dem Produktivbetrieb eigene, geprüfte Texte ' +
    'in LEGAL_DIR einbinden. Dieser Hinweis erscheint nur, solange ENVIRONMENT nicht "production" ist.',
  fr:
    'Modèle — à vérifier avant de s’y fier. Cette page est le document générique livré avec la ' +
    'stack, complété à partir de la configuration. Montez vos propres textes vérifiés dans LEGAL_DIR ' +
    'avant la mise en production. Cet avis n’apparaît que tant que ENVIRONMENT ne vaut pas "production".',
  es:
    'Plantilla — revísela antes de basarse en ella. Esta página es el documento genérico que se ' +
    'entrega con el stack, completado a partir de la configuración. Monte sus propios textos ' +
    'revisados en LEGAL_DIR antes de pasar a producción. Este aviso solo aparece mientras ' +
    'ENVIRONMENT no sea "production".',
};

const LABELS = {
  en: { language: 'Language', other: 'Other documents' },
  de: { language: 'Sprache', other: 'Weitere Dokumente' },
  fr: { language: 'Langue', other: 'Autres documents' },
  es: { language: 'Idioma', other: 'Otros documentos' },
};

/** Shown above an operator file whose sections do not close; `{0}` is the error. */
const TEMPLATE_ERROR = {
  en: 'The document could not be templated ({0}); showing it verbatim.',
  de: 'Das Dokument konnte nicht befüllt werden ({0}); es wird unverändert angezeigt.',
  fr: 'Le document n’a pas pu être complété ({0}) ; il est affiché tel quel.',
  es: 'No se ha podido completar el documento ({0}); se muestra tal cual.',
};

/**
 * Render one legal page's content for `layout()`.
 *
 * Returns null for an unknown document so the route can 404; every known
 * document always renders, because the shipped template is the floor.
 */
function legalPage(doc, lang, apps) {
  const titles = DOCUMENTS[doc];
  if (!titles) return null;

  const source = loadDocument(doc, lang);
  if (!source) return null;

  let body;
  try {
    body = withPunctuation(renderMarkdown(fillTemplate(source.markdown, templateVars(apps))));
  } catch (err) {
    // A template that does not close its sections is the operator's file, not
    // the user's problem. Render it as it is — escaped — rather than nothing.
    const notice = escapeHtml(TEMPLATE_ERROR[lang] || TEMPLATE_ERROR.en).replace('{0}', () => escapeHtml(err.message));
    body = `<div class="alert alert-warning">${notice}</div>` + renderMarkdown(source.markdown);
  }

  const labels = LABELS[lang] || LABELS.en;
  const languageLinks = LANGUAGES.map((l) =>
    l === lang
      ? `<strong>${l.toUpperCase()}</strong>`
      : `<a href="/legal/${doc}?lang=${l}" hreflang="${l}">${l.toUpperCase()}</a>`,
  ).join(' <span class="legal-sep">&middot;</span> ');

  const otherDocs = Object.keys(DOCUMENTS)
    .filter((d) => d !== doc)
    .map((d) => `<a href="/legal/${d}?lang=${lang}">${escapeHtml((DOCUMENTS[d][lang] || DOCUMENTS[d].en))}</a>`)
    .join(' <span class="legal-sep">&middot;</span> ');

  const note =
    source.origin === 'template' && ENVIRONMENT !== 'production'
      ? `<div class="alert alert-warning legal-template-note" data-testid="legal-template-note">${escapeHtml(NOTE[lang] || NOTE.en)}</div>`
      : '';

  const content = `
    <article class="legal" lang="${escapeHtml(source.lang)}" data-legal-doc="${escapeHtml(doc)}" data-legal-origin="${escapeHtml(source.origin)}">
      <div class="legal-toolbar">
        <span class="text-muted text-sm">${escapeHtml(labels.language)}: ${languageLinks}</span>
        <span class="text-muted text-sm">${escapeHtml(labels.other)}: ${otherDocs}</span>
      </div>
      ${note}
      ${body}
    </article>`;

  return {
    title: titles[lang] || titles.en,
    lang: source.lang,
    origin: source.origin,
    content,
  };
}

module.exports = {
  DOCUMENTS,
  LANGUAGES,
  TEMPLATE_DIR,
  NOTE,
  LABELS,
  TEMPLATE_ERROR,
  resolveLanguage,
  legalPage,
  renderMarkdown,
  fillTemplate,
};
