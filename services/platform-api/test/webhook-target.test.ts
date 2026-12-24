/**
 * The answer of an app's webhook is read as it was sent: which decoder runs
 * over it is not the app's choice (packages/shared/test/outbound.test.ts has
 * the same for the stack's other calls to addresses an app wrote).
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import zlib from 'node:zlib';
import { postSignedWebhook } from '../src/services/app-webhook.js';
import { callWebhook, resolveWebhookTarget } from '../src/services/webhook-target.js';

describe('a call to an app\'s webhook', () => {
  let answer: (res: http.ServerResponse) => void = (res) => { res.end(); };
  let headers: http.IncomingHttpHeaders = {};
  const server = http.createServer((req, res) => {
    headers = req.headers;
    req.resume();
    req.on('end', () => answer(res));
  });
  let url = '';
  before(async () => {
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/export`;
  });
  after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => { server.close(resolve); });
  });
  const send = async (timeoutMs = 5_000, wholeUpTo?: number) =>
    postSignedWebhook(await resolveWebhookTarget(url, 'exportUserDataUrl', { allowPrivate: true }), 'exportUserDataUrl', 'secret', '{"userId":"u1"}', timeoutMs, wholeUpTo);

  it('asks for an uncompressed answer and reads it', async () => {
    answer = (res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"name":"Jörg"}'); };
    assert.deepEqual(await send(), { status: 200, ok: true, body: '{"name":"Jörg"}' });
    assert.equal(headers['accept-encoding'], 'identity');
    assert.equal(headers['content-type'], 'application/json');
    assert.match(String(headers['x-signature']), /^sha256=[0-9a-f]{64}$/);
    answer = (res) => { res.writeHead(204); res.end(); };
    assert.deepEqual(await send(), { status: 204, ok: true, body: '' });
  });

  it('sends a header of the caller in place of the default, in any spelling', async () => {
    answer = (res) => { res.end(); };
    const target = await resolveWebhookTarget(url, 'exportUserDataUrl', { allowPrivate: true });
    await callWebhook(target, 'exportUserDataUrl', { headers: { Accept: 'application/json' }, body: '{}', timeoutMs: 5_000 });
    assert.equal(headers.accept, 'application/json');
    assert.equal(headers['accept-encoding'], 'identity');
  });

  it('refuses a compressed answer where the answer is what it needs, and takes a confirmation by its status', async () => {
    for (const [coding, encode] of [['br', zlib.brotliCompressSync], ['gzip', zlib.gzipSync]] as const) {
      answer = (res) => { res.writeHead(200, { 'content-encoding': coding }); res.end(encode('{}')); };
      await assert.rejects(send(5_000, 1_000), { code: 'GDPR_WEBHOOK_ENCODED', statusCode: 502, message: /exportUserDataUrl answered with a compressed body/ });
      assert.deepEqual(await send(), { status: 200, ok: true, body: '' });
      answer = (res) => { res.writeHead(500, { 'content-encoding': coding }); res.end(encode('{}')); };
      assert.deepEqual(await send(), { status: 500, ok: false, body: '' });
    }
  });

  it('refuses a redirect, and one with a body that never ends does not hold it up', async () => {
    answer = (res) => { res.writeHead(302, { location: 'http://127.0.0.1:1/x' }); res.write('x'.repeat(200_000)); };
    await assert.rejects(send(), { code: 'GDPR_WEBHOOK_REDIRECT' });
  });

  it('reads the start of a confirmation and leaves the rest', async () => {
    answer = (res) => { res.writeHead(200); res.write('x'.repeat(200_000)); /* and never ends */ };
    const res = await send();
    assert.deepEqual([res.status, res.ok, res.body.length], [200, true, 64 * 1024]);
  });

  it('takes an answer it needs whole up to the given size, and no larger one', async () => {
    answer = (res) => { res.writeHead(200); res.write('x'.repeat(60_000)); res.end('y'.repeat(40_000)); };
    assert.equal((await send(5_000, 100_000)).body.length, 100_000);
    await assert.rejects(send(5_000, 99_999), { code: 'GDPR_WEBHOOK_TOO_LARGE', statusCode: 502 });
    answer = (res) => { res.writeHead(200); res.write('x'.repeat(200_000)); };
    await assert.rejects(send(5_000, 99_999), { code: 'GDPR_WEBHOOK_TOO_LARGE' });
  });

  it('gives up on an app that does not answer in time', async () => {
    answer = () => { /* nothing */ };
    await assert.rejects(send(300), /timeout/i);
  });
});

describe('the port of an app\'s webhook', () => {
  const resolve = (url: string, allowPrivate = false) => resolveWebhookTarget(url, 'exportUserDataUrl', { allowPrivate });

  it('is one a web server uses', async () => {
    for (const url of ['http://192.0.2.1/', 'https://192.0.2.1/', 'http://192.0.2.1:80/', 'https://192.0.2.1:443/', 'https://192.0.2.1:8443/', 'http://[2001:db8::1]:3000/']) {
      assert.equal((await resolve(url)).url.href, new URL(url).href);
    }
    for (const port of [22, 25, 465, 587, 6667]) {
      for (const allowPrivate of [false, true]) {
        await assert.rejects(resolve(`http://192.0.2.1:${port}/`, allowPrivate), { statusCode: 400, message: new RegExp(`exportUserDataUrl uses port ${port}`) });
      }
    }
  });
});
