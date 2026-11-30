/**
 * Order S25: the stack sets text, Markdown and HTML as A4 PDFs itself — its
 * own font embedded, the text selectable — so every mail attachment is a PDF.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { htmlBlocks, markdownBlocks, renderPdf, textBlocks } from '../src/services/pdf-document.js';
import { pdfText, pdfWords } from './pdf-text.js';

describe('the PDF', () => {
  it('is A4, embeds its font, reads back as text, and numbers its pages', async () => {
    const long = Array.from({ length: 50 }, (_, i) => `Absatz ${i + 1}: „Anführung“ – « guillemets » – 9,90 €. `.repeat(5));
    const pdf = await renderPdf([{ kind: 'title', text: 'Bedingungen' }, ...textBlocks(long.join('\n\n'))], { title: 'AGB', lang: 'de-DE', footer: 'Demo App GmbH' });
    assert.equal(pdf.subarray(0, 5).toString('latin1'), '%PDF-');
    const raw = pdf.toString('latin1');
    assert.match(raw, /\/MediaBox \[0 0 595\.28 841\.89\]/);
    assert.match(raw, /\/FontFile2 /);
    assert.match(raw, /\/Lang \(de-DE\)/);
    const pages = raw.match(/\/Type \/Page\b/g)!.length;
    assert.ok(pages > 1);
    const text = pdfText(pdf);
    assert.ok(text.includes(`${pages} / ${pages}`), 'the last page says so');
    assert.ok(pdfWords(pdf).includes('Absatz 50: „Anführung“ – « guillemets » – 9,90 €.'));
  });
});

describe('Markdown', () => {
  it('keeps headings, lists, links and table rows, drops the marks', () => {
    const blocks = markdownBlocks('# Titel\n\nText mit **fett**, _kursiv_ und [Link](https://x.example).\nWeiter im Absatz.\n\n## Teil\n\n1. eins\n2) zwei\n   - drin\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n---\n\nEnde\\\nneue Zeile');
    assert.deepEqual(blocks, [
      { kind: 'title', text: 'Titel' },
      { kind: 'paragraph', text: 'Text mit fett, kursiv und Link (https://x.example). Weiter im Absatz.' },
      { kind: 'heading', text: 'Teil' },
      { kind: 'item', marker: '1.', depth: 0, text: 'eins' },
      { kind: 'item', marker: '2.', depth: 0, text: 'zwei' },
      { kind: 'item', marker: '•', depth: 1, text: 'drin' },
      { kind: 'paragraph', text: 'A · B\n1 · 2' },
      { kind: 'rule' },
      { kind: 'paragraph', text: 'Ende\nneue Zeile' },
    ]);
  });

  it('keeps snake_case words and a setext heading', () => {
    assert.deepEqual(markdownBlocks('Section\n=======\n\nuse some_file_name here'), [
      { kind: 'title', text: 'Section' },
      { kind: 'paragraph', text: 'use some_file_name here' },
    ]);
  });
});

describe('HTML', () => {
  it('reads the body only, decodes entities, numbers ordered lists and keeps link addresses', () => {
    const blocks = htmlBlocks('<html><head><title>T</title><style>b{}</style></head><body><h1>Titre</h1><p>A&nbsp;&amp;&#160;B &#8211; &euro;<br>line</p><ol start="3"><li>three</li><li><p>four</p></li></ol><ul><li>see <a href="https://x.example/a">here</a></li><li><a href="mailto:a@x.example">a@x.example</a></li></ul><script>evil()</script><table><tr><td>a</td><td>b</td></tr></table></body></html>');
    assert.deepEqual(blocks, [
      { kind: 'title', text: 'Titre' },
      { kind: 'paragraph', text: 'A & B – €\nline' },
      { kind: 'item', marker: '3.', depth: 0, text: 'three' },
      { kind: 'item', marker: '4.', depth: 0, text: 'four' },
      { kind: 'item', marker: '•', depth: 0, text: 'see here (https://x.example/a)' },
      { kind: 'item', marker: '•', depth: 0, text: 'a@x.example' },
      { kind: 'paragraph', text: 'a · b' },
    ]);
  });

  it("takes a web page's <main> without the site's header, menus, buttons and footer", () => {
    const page = '<body><header><a href="/">site</a><nav><a href="/pricing">Pricing</a></nav><button>Menu</button></header><main><nav>On this page</nav><h1>Terms</h1><p>Clause.</p></main><footer>© site</footer></body>';
    assert.deepEqual(htmlBlocks(page), [{ kind: 'title', text: 'Terms' }, { kind: 'paragraph', text: 'Clause.' }]);
  });
});

describe('plain text', () => {
  it('splits paragraphs, and with subheadings sets a short line without closing punctuation as a heading', () => {
    assert.deepEqual(textBlocks('Erster Absatz.\nZweite Zeile.\n\nFolgen des Widerrufs\n\nZweiter Absatz.', { subheadings: true }), [
      { kind: 'paragraph', text: 'Erster Absatz.\nZweite Zeile.' },
      { kind: 'heading', text: 'Folgen des Widerrufs' },
      { kind: 'paragraph', text: 'Zweiter Absatz.' },
    ]);
  });
});
