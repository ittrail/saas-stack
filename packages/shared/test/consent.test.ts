/**
 * The canonical consent list keeps what the contract confirmation needs.
 *
 * `documentUrl` (order S22) is the file the stack attaches to a purchase
 * confirmation. It used to be dropped here, the one place every declared
 * list passes through, so no app's terms were ever attached.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { normalizeAppConsents } from '../src/consent.js';

describe('normalizing an app consent declaration', () => {
  it('keeps documentUrl on a consents entry, trimmed', () => {
    const out = normalizeAppConsents(
      [{ key: 'terms', version: '1', url: 'https://app.example/terms/', documentUrl: ' https://app.example/terms.pdf ' }],
      undefined,
    );
    assert.deepEqual(out, [{ key: 'terms', version: '1', url: 'https://app.example/terms/', title: {}, required: true, documentUrl: 'https://app.example/terms.pdf' }]);
  });

  it('keeps documentUrl from the terms shorthand', () => {
    const out = normalizeAppConsents(undefined, { version: '2', url: 'https://app.example/t', documentUrl: 'https://app.example/t.md' });
    assert.equal(out?.[0].documentUrl, 'https://app.example/t.md');
  });

  it('leaves out a documentUrl that is empty or not https', () => {
    const out = normalizeAppConsents(
      [
        { key: 'terms', version: '1', url: 'https://a.example/t', documentUrl: '   ' },
        { key: 'dpa', version: '1', url: 'https://a.example/d', documentUrl: 'http://a.example/d.pdf' },
        { key: 'news', version: '1', url: 'https://a.example/n' },
      ],
      undefined,
    );
    assert.ok(out?.every((c) => !('documentUrl' in c)), JSON.stringify(out));
  });
});
