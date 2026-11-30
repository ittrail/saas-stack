/**
 * Reads the text back out of a PDF the way a viewer's "select and copy" does:
 * through each font's ToUnicode map. A PDF whose text is an image, or whose
 * font lacks the map, reads back empty — which is what the S25 tests guard.
 * Enough PDF for pdfkit's output (no object streams), not a general parser.
 */
import zlib from 'node:zlib';

function unhex(hex: string): string {
  const clean = hex.replace(/\s+/g, '');
  let out = '';
  for (let i = 0; i + 4 <= clean.length; i += 4) out += String.fromCharCode(parseInt(clean.slice(i, i + 4), 16));
  return out;
}

function parseCmap(cmap: string): Map<number, string> {
  const map = new Map<number, string>();
  for (const block of cmap.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const [, src, dst] of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F\s]+)>/g)) map.set(parseInt(src, 16), unhex(dst));
  }
  // A ligature maps to several characters, written with a space: <0066 0074> is "ft".
  for (const block of cmap.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const [, lo, hi, rest] of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(\[[^\]]*\]|<[0-9a-fA-F\s]+>)/g)) {
      const start = parseInt(lo, 16);
      const end = parseInt(hi, 16);
      if (rest.startsWith('[')) {
        [...rest.matchAll(/<([0-9a-fA-F\s]*)>/g)].forEach((d, i) => map.set(start + i, unhex(d[1])));
      } else {
        const base = unhex(rest.slice(1, -1));
        for (let c = start; c <= end; c++) map.set(c, base.slice(0, -1) + String.fromCharCode(base.charCodeAt(base.length - 1) + (c - start)));
      }
    }
  }
  return map;
}

export function pdfText(pdf: Buffer): string {
  const raw = pdf.toString('latin1');
  const objects = new Map<number, { dict: string; stream: string | null }>();
  for (const m of raw.matchAll(/(\d+) 0 obj\s*([\s\S]*?)endobj/g)) {
    const body = m[2];
    const s = /stream\r?\n([\s\S]*?)\r?\nendstream/.exec(body);
    let stream: string | null = null;
    if (s) {
      const bytes = Buffer.from(s[1], 'latin1');
      stream = (/\/FlateDecode/.test(body.slice(0, s.index)) ? zlib.inflateSync(bytes) : bytes).toString('latin1');
    }
    objects.set(Number(m[1]), { dict: s ? body.slice(0, s.index) : body, stream });
  }
  const toUnicode = new Map<string, Map<number, string>>();
  for (const { dict } of objects.values()) {
    for (const fonts of dict.matchAll(/\/Font\s*<<([\s\S]*?)>>/g)) {
      for (const [, name, id] of fonts[1].matchAll(/\/(\w+)\s+(\d+)\s+0\s+R/g)) {
        const font = objects.get(Number(id));
        const ref = font && /\/ToUnicode\s+(\d+)\s+0\s+R/.exec(font.dict);
        const cmap = ref && objects.get(Number(ref[1]))?.stream;
        if (cmap) toUnicode.set(name, parseCmap(cmap));
      }
    }
  }
  let text = '';
  for (const { stream } of objects.values()) {
    if (!stream || !/\bBT\b/.test(stream)) continue;
    let map: Map<number, string> | undefined;
    for (const op of stream.matchAll(/\/(\w+)\s+[\d.]+\s+Tf|\[((?:[^\]])*)\]\s*TJ|<([0-9a-fA-F]*)>\s*Tj|\bET\b/g)) {
      if (op[1]) map = toUnicode.get(op[1]);
      else if (op[0] === 'ET') text += '\n';
      else {
        const hexes = op[2] !== undefined ? [...op[2].matchAll(/<([0-9a-fA-F]*)>/g)].map((h) => h[1]) : [op[3]];
        for (const hex of hexes) {
          for (let i = 0; i + 4 <= hex.length; i += 4) text += map?.get(parseInt(hex.slice(i, i + 4), 16)) ?? '';
        }
      }
    }
  }
  return text;
}

/** The text with every run of white space as one space, for phrase matching across line breaks. */
export function pdfWords(pdf: Buffer): string {
  return pdfText(pdf).replace(/\s+/g, ' ');
}
