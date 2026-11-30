/**
 * Order S24: where each language's legal wording of an app comes from.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isLegalTextUrl, legalTextSources } from '../src/app-legal.js';

describe("an app's legal text", () => {
  it('per language is the text itself', () => {
    assert.deepEqual(legalTextSources({ de: 'Widerruf …', en: 'Withdrawal …' }), { de: { text: 'Widerruf …' }, en: { text: 'Withdrawal …' } });
  });

  it('one https URL serves every language, {lang} filled in', () => {
    const out = legalTextSources('https://app.example/legal/waiver-{lang}.txt');
    assert.equal(out.fr?.url, 'https://app.example/legal/waiver-fr.txt');
    assert.equal(Object.keys(out).length, 4);
  });

  it('a language may name a URL of its own', () => {
    assert.deepEqual(legalTextSources({ de: 'https://app.example/de.txt', en: 'Plain text' }), { de: { url: 'https://app.example/de.txt' }, en: { text: 'Plain text' } });
  });

  it('a single string that is not an https URL serves nothing', () => {
    assert.deepEqual(legalTextSources('http://app.example/x.txt'), {});
    assert.deepEqual(legalTextSources(undefined), {});
    assert.equal(isLegalTextUrl('https://a.example/x y'), false);
  });
});
