/**
 * An app's own document is set as a PDF beside the service, not in its way:
 * whatever the document is, every other request goes on, and the conversion
 * ends in a known time.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { convertDocument, MAX_TEXT_BYTES } from '../src/services/document-conversion.js';
import { pdfWords } from './pdf-text.js';

const options = { title: 'Terms' };

/** The longest the event loop stood still while `work` ran. */
async function longestPause(work: () => Promise<unknown>): Promise<number> {
  let last = performance.now();
  let longest = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
  }, 10);
  try { await work(); } finally { clearInterval(timer); }
  return longest;
}

describe('a document set as a PDF', () => {
  it('is the document', async () => {
    const pdf = await convertDocument('text/html; charset=utf-8', Buffer.from('<h1>Terms</h1><p>Pay on time.</p>'), options);
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
    assert.match(pdfWords(pdf), /Pay on time/);
  });

  for (const [what, piece] of Object.entries({ comments: '<!--', elements: '<nav ', tags: '<a', spaces: ' ' })) {
    it(`does not hold up the service, and is given up in time (${what} without end)`, async () => {
      const body = Buffer.from(`<p>x${piece.repeat(Math.floor((MAX_TEXT_BYTES - 100) / piece.length))}y</p>`);
      const pause = await longestPause(() => convertDocument('text/html', body, options, { timeMs: 1500 }).then(() => undefined, (err: Error) => {
        assert.match(err.message, /took longer/);
      }));
      assert.ok(pause < 1000, `stood still for ${pause} ms`);
    });
  }

  it('is refused when it is far longer than any terms are', async () => {
    await assert.rejects(convertDocument('text/plain', Buffer.alloc(MAX_TEXT_BYTES + 1, 'a'), options), /at most/);
  });

  it('says why when there is nothing to set', async () => {
    await assert.rejects(convertDocument('text/html', Buffer.from('<script>1</script>'), options), /without any text/);
  });
});
