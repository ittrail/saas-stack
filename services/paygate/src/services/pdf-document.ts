import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import PDFDocument from 'pdfkit';

/**
 * EVERY FILE A CUSTOMER MAIL CARRIES IS A PDF (order S25).
 *
 * The stack sets its own documents — the withdrawal instructions and model
 * form of a contract confirmation — and the terms an app delivers as text,
 * Markdown or HTML, as A4 PDFs here, without any outside service. The font
 * (Source Sans 3, SIL Open Font License, `fonts/OFL.txt`) is embedded, so the
 * file looks the same everywhere and covers German, English, French and
 * Spanish with their quotes and dashes („“ « » – €). pdfkit writes the text
 * with a ToUnicode map: it can be selected, copied and searched — no image.
 */

export type PdfBlock =
  | { kind: 'title'; text: string }
  | { kind: 'heading'; text: string }
  | { kind: 'paragraph'; text: string; spacious?: boolean }
  | { kind: 'item'; text: string; marker: string; depth?: number }
  | { kind: 'rule' }
  | { kind: 'pageBreak' };

export interface PdfOptions {
  /** The document title the viewer shows (PDF metadata). */
  title: string;
  /** BCP 47 language of the text, for screen readers; unset when unknown (an app's own document). */
  lang?: string;
  /** A line at the foot of every page, beside the page number. */
  footer?: string;
  author?: string;
}

// __dirname is src/services in the tests and dist/services in the image;
// the fonts sit beside both, in services/paygate/fonts.
const FONT_DIR = resolve(__dirname, '../../fonts');
let fonts: { regular: Buffer; semibold: Buffer } | null = null;
function loadFonts() {
  fonts ??= {
    regular: readFileSync(resolve(FONT_DIR, 'SourceSans3-Regular.ttf')),
    semibold: readFileSync(resolve(FONT_DIR, 'SourceSans3-SemiBold.ttf')),
  };
  return fonts;
}

const MARGIN = 64;
const BODY = 10.5;
const INK = '#1f2937';
const MUTED = '#6b7280';

/** Tabs and control characters have no glyph; they would print as boxes. */
function clean(text: string): string {
  // eslint-disable-next-line no-control-regex -- removing control characters is the point
  return text.replace(/\t/g, '    ').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f\u00ad]/g, '');
}

export function renderPdf(blocks: PdfBlock[], opts: PdfOptions): Promise<Buffer> {
  const { regular, semibold } = loadFonts();
  const doc = new PDFDocument({
    size: 'A4',
    margins: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN },
    bufferPages: true,
    displayTitle: true,
    ...(opts.lang ? { lang: opts.lang } : {}),
    info: { Title: opts.title, Author: opts.author ?? '', Creator: 'saas-stack paygate', Producer: 'saas-stack paygate' },
  });
  doc.registerFont('regular', regular);
  doc.registerFont('semibold', semibold);

  const chunks: Buffer[] = [];
  doc.on('data', (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<Buffer>((resolveDone, reject) => {
    doc.on('end', () => resolveDone(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const left = doc.page.margins.left;
  const width = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const bottom = () => doc.page.height - doc.page.margins.bottom;
  // A heading or a list marker never stays alone at the foot of a page.
  const keepRoom = (lines: number) => {
    if (doc.y + lines * doc.currentLineHeight(true) > bottom()) doc.addPage();
  };

  doc.fillColor(INK);
  blocks.forEach((block, i) => {
    switch (block.kind) {
      case 'title':
        doc.font('semibold').fontSize(17);
        keepRoom(4);
        if (i > 0 && doc.y > doc.page.margins.top) doc.moveDown(0.6);
        doc.text(clean(block.text), left, doc.y, { width, paragraphGap: 10 });
        break;
      case 'heading':
        doc.font('semibold').fontSize(12.5);
        keepRoom(4);
        if (doc.y > doc.page.margins.top) doc.moveDown(0.4);
        doc.text(clean(block.text), left, doc.y, { width, paragraphGap: 5 });
        break;
      case 'paragraph':
        doc.font('regular').fontSize(BODY);
        doc.text(clean(block.text), left, doc.y, { width, lineGap: 1.5, paragraphGap: block.spacious ? 16 : 7 });
        break;
      case 'item': {
        doc.font('regular').fontSize(BODY);
        keepRoom(1);
        const indent = 16 * (block.depth ?? 0);
        const y = doc.y;
        doc.text(block.marker, left + indent, y, { width: 16, lineBreak: false });
        doc.text(clean(block.text), left + indent + 16, y, { width: width - indent - 16, lineGap: 1.5, paragraphGap: 4 });
        break;
      }
      case 'rule':
        doc.moveDown(0.3);
        doc.moveTo(left, doc.y).lineTo(left + width, doc.y).lineWidth(0.5).strokeColor('#d1d5db').stroke();
        doc.moveDown(0.6);
        break;
      case 'pageBreak':
        doc.addPage();
        break;
    }
  });

  // The foot of every page: the footer line and "n / m". It sits in the bottom
  // margin, which pdfkit would answer with a new page — so the margin is
  // lifted while it is written.
  const range = doc.bufferedPageRange();
  for (let p = range.start; p < range.start + range.count; p++) {
    doc.switchToPage(p);
    const saved = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    const y = doc.page.height - MARGIN / 2 - 6;
    doc.font('regular').fontSize(8).fillColor(MUTED);
    if (opts.footer) doc.text(clean(opts.footer), left, y, { width: width - 60, lineBreak: false, ellipsis: true });
    doc.text(`${p - range.start + 1} / ${range.count}`, left + width - 60, y, { width: 60, align: 'right', lineBreak: false });
    doc.page.margins.bottom = saved;
  }
  doc.end();
  return done;
}

/**
 * Plain text as blocks: a blank line starts a paragraph, a single newline
 * stays a line break. With `subheadings`, a paragraph of one short line
 * without closing punctuation ("Folgen des Widerrufs") is set as a heading.
 */
export function textBlocks(text: string, opts: { subheadings?: boolean; spacious?: boolean } = {}): PdfBlock[] {
  return clean(text).split(/\n\s*\n/).map((p) => p.replace(/\s+$/g, '').replace(/^\n+/, '')).filter((p) => p.trim())
    .flatMap((p): PdfBlock[] => {
      if (opts.subheadings && !p.includes('\n') && p.length <= 60 && !/[.:;,!?)]$/.test(p.trim())) {
        return [{ kind: 'heading', text: p.trim() }];
      }
      if (opts.spacious) return p.split('\n').filter((l) => l.trim()).map((l) => ({ kind: 'paragraph', text: l, spacious: true }));
      return [{ kind: 'paragraph', text: p }];
    });
}

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', shy: '', ndash: '–', mdash: '—', hellip: '…',
  euro: '€', copy: '©', reg: '®', trade: '™', sect: '§', para: '¶', deg: '°', times: '×', middot: '·', bull: '•',
  laquo: '«', raquo: '»', bdquo: '„', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', sbquo: '‚',
  auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', szlig: 'ß',
  eacute: 'é', egrave: 'è', ecirc: 'ê', euml: 'ë', agrave: 'à', acirc: 'â', aacute: 'á', ccedil: 'ç',
  icirc: 'î', iuml: 'ï', iacute: 'í', ocirc: 'ô', oacute: 'ó', ucirc: 'û', ugrave: 'ù', uacute: 'ú',
  oelig: 'œ', aelig: 'æ', ntilde: 'ñ', Eacute: 'É', Egrave: 'È', Agrave: 'À', Aacute: 'Á', Ccedil: 'Ç',
  Iacute: 'Í', Oacute: 'Ó', Uacute: 'Ú', Ntilde: 'Ñ', iquest: '¿', iexcl: '¡', ordm: 'º', ordf: 'ª',
  thinsp: '\u2009', ensp: '\u2002', emsp: '\u2003', zwnj: '', zwj: '',
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name] ?? whole;
  });
}

/** Markdown inline marks reduced to their text; a link keeps its address. */
function inlineMarkdown(s: string): string {
  return decodeEntities(s
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g, (_, text: string, url: string) => (text.trim() === url ? url : `${text} (${url})`))
    .replace(/<(https?:\/\/[^>\s]+|mailto:[^>\s]+)>/g, '$1')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '$2')
    .replace(/(^|[^\w*])\*(?=\S)([^*]*?\S)\*/g, '$1$2')
    .replace(/(^|[^\w])_(?=\S)([^_]*?\S)_(?!\w)/g, '$1$2')
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '$1')
    .replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, '$1'));
}

/** CommonMark's block structure, as far as terms and policies use it. */
export function markdownBlocks(md: string): PdfBlock[] {
  const lines = clean(md).replace(/^\ufeff/, '').split('\n');
  const blocks: PdfBlock[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) blocks.push({ kind: 'paragraph', text: inlineMarkdown(para.join('')).trim() });
    para = [];
  };
  let fence: string | null = null;
  let code: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence !== null) {
      if (line.trim().startsWith(fence)) {
        blocks.push({ kind: 'paragraph', text: code.join('\n') });
        fence = null;
        code = [];
      } else code.push(line);
      continue;
    }
    const fenceOpen = /^\s*(```|~~~)/.exec(line);
    if (fenceOpen) { flush(); fence = fenceOpen[1]; continue; }
    if (!line.trim()) { flush(); continue; }
    const atx = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (atx) {
      flush();
      blocks.push({ kind: atx[1].length === 1 ? 'title' : 'heading', text: inlineMarkdown(atx[2]) });
      continue;
    }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line) && !(para.length && /^\s*-+\s*$/.test(line))) {
      flush();
      blocks.push({ kind: 'rule' });
      continue;
    }
    const setext = para.length ? /^\s{0,3}(=+|-+)\s*$/.exec(line) : null;
    if (setext) {
      const text = inlineMarkdown(para.join('')).trim();
      para = [];
      blocks.push({ kind: setext[1][0] === '=' ? 'title' : 'heading', text });
      continue;
    }
    if (/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line)) continue; // a table's rule
    const item = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/.exec(line);
    if (item) {
      flush();
      const marker = /\d/.test(item[2]) ? `${item[2].replace(')', '.')}` : '•';
      blocks.push({ kind: 'item', marker, depth: Math.min(4, Math.floor(item[1].replace(/\t/g, '    ').length / 2)), text: inlineMarkdown(item[3]) });
      continue;
    }
    const quoted = line.replace(/^\s{0,3}>\s?/, '');
    const row = /^\s*\|.*\|\s*$/.test(quoted);
    const cells = row ? quoted.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim()).join(' · ') : quoted;
    // A continuation line of a list item belongs to it.
    const last = blocks[blocks.length - 1];
    if (!para.length && last?.kind === 'item' && /^\s{2,}\S/.test(line) && lines[i - 1]?.trim()) {
      last.text += ` ${inlineMarkdown(cells.trim())}`;
      continue;
    }
    // A hard break (two spaces or a backslash at the end) keeps the newline; so does a table row.
    const hard = row || / {2,}$|\\$/.test(cells);
    para.push(cells.replace(/ {2,}$|\\$/, '').trim() + (hard ? '\n' : ' '));
  }
  if (fence !== null && code.length) blocks.push({ kind: 'paragraph', text: code.join('\n') });
  flush();
  return blocks;
}

const BLOCK_TAGS = new Set([
  'p', 'div', 'section', 'article', 'header', 'footer', 'main', 'nav', 'aside', 'blockquote', 'pre', 'address',
  'ul', 'ol', 'dl', 'dt', 'dd', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'figure', 'figcaption', 'form', 'fieldset', 'details', 'summary',
]);

/**
 * HTML as blocks: headings, paragraphs and list items; links keep their
 * address. A web page's <main> is the document when it has one \u2014 the site's
 * header, menus and footer are not part of the terms \u2014 and navigation and
 * buttons never are.
 */
export function htmlBlocks(html: string): PdfBlock[] {
  let source = clean(html).replace(/^\ufeff/, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|template|svg|head|iframe|object|nav|button|dialog)\b[\s\S]*?<\/\1\s*>/gi, '');
  const body = /<body\b[^>]*>([\s\S]*?)(<\/body\s*>|$)/i.exec(source);
  if (body) source = body[1];
  const main = /<main\b[^>]*>([\s\S]*?)<\/main\s*>/i.exec(source);
  if (main) source = main[1];

  const blocks: PdfBlock[] = [];
  let buf = '';
  let target: 'paragraph' | 'title' | 'heading' | 'item' = 'paragraph';
  let marker = '•';
  let pre = 0;
  const lists: Array<{ ordered: boolean; n: number }> = [];
  const links: string[] = [];
  const flush = () => {
    const text = decodeEntities(buf).replace(/[ \t\u00a0]*\n[ \t\u00a0]*/g, '\n').replace(/^\s+|\s+$/g, '');
    if (text) {
      if (target === 'item') blocks.push({ kind: 'item', text, marker, depth: Math.max(0, lists.length - 1) });
      else blocks.push({ kind: target, text } as PdfBlock);
    }
    buf = '';
    target = 'paragraph';
  };

  const token = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>|([^<]+)|</g;
  let m: RegExpExecArray | null;
  while ((m = token.exec(source))) {
    if (m[4] !== undefined || m[0] === '<') {
      const text = m[4] ?? '<';
      buf += pre ? text : text.replace(/\s+/g, ' ');
      continue;
    }
    const closing = m[1] === '/';
    const tag = m[2].toLowerCase();
    if (tag === 'br') { buf += '\n'; continue; }
    if (tag === 'hr') { flush(); blocks.push({ kind: 'rule' }); continue; }
    if (/^h[1-6]$/.test(tag)) {
      flush();
      if (!closing) target = tag === 'h1' ? 'title' : 'heading';
      continue;
    }
    if (tag === 'li') {
      flush();
      if (!closing) {
        const list = lists[lists.length - 1];
        target = 'item';
        marker = list?.ordered ? `${++list.n}.` : '•';
      }
      continue;
    }
    if (tag === 'ul' || tag === 'ol') {
      flush();
      if (closing) lists.pop();
      else {
        const start = /\bstart\s*=\s*["']?(\d+)/i.exec(m[3]);
        lists.push({ ordered: tag === 'ol', n: start ? Number(start[1]) - 1 : 0 });
      }
      continue;
    }
    if (tag === 'pre') pre += closing ? -1 : 1;
    if (tag === 'td' || tag === 'th') { if (!closing && !/(^|\n)\s*$/.test(buf)) buf += ' · '; continue; }
    if (tag === 'a') {
      if (!closing) {
        const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(m[3]);
        const url = decodeEntities(href?.[1] ?? href?.[2] ?? href?.[3] ?? '');
        links.push(/^(https?:|mailto:)/i.test(url) ? url : '');
        links.push(String(buf.length));
      } else {
        const at = Number(links.pop() ?? 0);
        const url = links.pop() ?? '';
        const shown = decodeEntities(buf.slice(at)).trim();
        if (url && shown && shown !== url && shown !== url.replace(/^mailto:/i, '')) buf += ` (${url.replace(/^mailto:/i, '')})`;
      }
      continue;
    }
    if (BLOCK_TAGS.has(tag)) {
      // A <div> inside a list item still belongs to the item.
      if (target === 'item' && (tag === 'p' || tag === 'div')) { if (buf.trim()) buf += '\n'; continue; }
      flush();
    }
  }
  flush();
  return blocks;
}

/** The blocks of a document the app delivered, by its content type. */
export function documentBlocks(contentType: string, body: Buffer): PdfBlock[] {
  const type = contentType.split(';')[0].trim().toLowerCase();
  const text = new TextDecoder('utf-8').decode(body);
  if (type === 'text/markdown') return markdownBlocks(text);
  if (type === 'text/html') return htmlBlocks(text);
  return textBlocks(text);
}
