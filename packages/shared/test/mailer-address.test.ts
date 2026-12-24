/**
 * A mail server that an app named is reached at a public address, and at the
 * one that was looked at. No connection leaves this test: the lookup and the
 * connect are stubs.
 */
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import net from 'node:net';
import { afterEach, describe, it, mock } from 'node:test';
import type { Logger } from '../src/logger.js';
import { createMailer } from '../src/mailer.js';

const silent = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;
const MAIL = { to: 'somebody@example.org', subject: 's', text: 't' };
type Lookup = (host: string, options: { all?: boolean }, done: (err: Error | null, found: unknown, family?: number) => void) => void;

/** Sends through `host` and tells where it would have connected to. */
async function attempt(host: string, options: { publicOnly?: boolean; found?: Array<{ address: string; family: number }> } = {}) {
  const connected: Array<{ host?: string; lookup?: Lookup }> = [];
  mock.method(dns, 'lookup', async () => options.found ?? []);
  mock.method(net, 'connect', (o: { host?: string; lookup?: Lookup }) => { connected.push(o); throw new Error('would connect'); });
  const mailer = createMailer({ host, port: 587, secure: false, from: 'a@example.com', publicOnly: options.publicOnly ?? true }, silent);
  const error = await mailer.send(MAIL).then(() => null, (err: Error) => err);
  return { connected, message: error!.message };
}
afterEach(() => mock.restoreAll());

describe('a mail server named by an app', () => {
  for (const host of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '::1', '[::1]', 'localhost', '2130706433', 'valkey.internal', 'valkey']) {
    it(`is refused at an address of the stack's own network (${host})`, async () => {
      const { connected, message } = await attempt(host, { found: [{ address: '127.0.0.1', family: 4 }] });
      assert.deepEqual(connected, []);
      assert.match(message, /disallowed.*APP_SMTP_ALLOW_PRIVATE/);
    });
  }

  it('is refused when any address of its name is one', async () => {
    const { connected, message } = await attempt('mail.example.com', { found: [{ address: '198.51.100.7', family: 4 }, { address: '172.18.0.4', family: 4 }] });
    assert.deepEqual(connected, []);
    assert.match(message, /disallowed/);
  });

  it('is reached at the addresses that were looked at', async () => {
    const found = [{ address: '198.51.100.7', family: 4 }, { address: '2001:db8::7', family: 6 }];
    const { connected, message } = await attempt('mail.example.com', { found });
    assert.equal(message, 'would connect');
    assert.equal(connected[0].host, 'mail.example.com');
    mock.restoreAll();
    const all = await new Promise((done) => connected[0].lookup!('mail.example.com', { all: true }, (_err, list) => done(list)));
    assert.deepEqual(all, found);
    const one = await new Promise((done) => connected[0].lookup!('mail.example.com', {}, (_err, address, family) => done([address, family])));
    assert.deepEqual(one, ['198.51.100.7', 4]);
  });
});

describe('the relay the operator named', () => {
  it('may stand in the stack\'s own network', async () => {
    assert.equal((await attempt('10.1.2.3', { publicOnly: false })).connected[0].host, '10.1.2.3');
  });
});
