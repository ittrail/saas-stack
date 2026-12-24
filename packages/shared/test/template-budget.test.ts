/** Whatever a template says, rendering it is a small, known amount of work. */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { Logger } from '../src/logger.js';
import { MailTemplateStore, renderTemplate } from '../src/mail-templates.js';

const lines = ['Street 1', '1010 Vienna', 'Austria'];
const nested = (name: string, depth: number, inner = '') => `{{#${name}}}`.repeat(depth) + inner + `{{/${name}}}`.repeat(depth);

describe('rendering a template', () => {
  it('stops at a list that is opened inside itself', () => {
    assert.throws(() => renderTemplate(nested('lines', 12), { lines }, 'text'), /inside itself/);
    assert.throws(() => renderTemplate('{{#lines}}{{#name}}{{#lines}}x{{/lines}}{{/name}}{{/lines}}', { lines, name: 'n' }, 'text'), /inside itself/);
  });

  it('stops when the lists multiply', () => {
    const names = Array.from({ length: 12 }, (_, i) => `list${i}`);
    const vars = Object.fromEntries(names.map((n) => [n, lines]));
    const template = names.map((n) => `{{#${n}}}`).join('') + 'x' + [...names].reverse().map((n) => `{{/${n}}}`).join('');
    const started = Date.now();
    assert.throws(() => renderTemplate(template, vars, 'text'), /too much/);
    assert.ok(Date.now() - started < 2000);
  });

  it('stops when the text grows beyond a mail', () => {
    assert.throws(() => renderTemplate('{{long}}'.repeat(2000), { long: 'x'.repeat(4000) }, 'text'), /too much/);
  });

  it('stops at sections opened without end', () => {
    assert.throws(() => renderTemplate(nested('a', 5000), { a: 'yes' }, 'text'), /too much/);
  });

  it('goes on for what a mail needs', () => {
    const contracts = Array.from({ length: 50 }, (_, i) => ({ planName: `Plan ${i}`, keepUrl: 'u' }));
    const out = renderTemplate('{{#contracts}}{{planName}}{{#keepUrl}} {{keepUrl}}{{/keepUrl}}{{#lines}} {{.}}{{/lines}}\n{{/contracts}}{{#lines}}{{.}}{{/lines}}', { contracts, lines }, 'text');
    assert.equal(out.split('\n').length, 51);
    assert.equal(renderTemplate('{{#a}}{{^b}}x{{/b}}{{/a}}{{#a}}y{{/a}}', { a: 'yes' }, 'text'), 'xy');
  });

  it('leaves the mail to the stack\'s own wording when an app\'s is too much', () => {
    const dir = mkdtempSync(join(tmpdir(), 'templates-'));
    for (const [suffix, text] of Object.entries({ '.subject.txt': 'Failed', '.html': '<p>stack</p>', '.txt': 'stack' })) writeFileSync(join(dir, `payment.failed${suffix}`), text);
    const errors: unknown[] = [];
    const store = new MailTemplateStore(dir, { warn() {}, error: (e: unknown) => errors.push(e) } as unknown as Logger);
    const mail = store.render('payment.failed', { lines }, { templates: { 'payment.failed': { text: nested('lines', 12, 'x') } } });
    assert.equal(mail.origin, 'defaults');
    assert.equal(mail.text, 'stack');
    assert.equal(errors.length, 1);
  });
});
