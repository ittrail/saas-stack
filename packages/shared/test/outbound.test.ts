/**
 * The answer of an address somebody else wrote is read as it was sent. Which
 * decoder runs over it is not that somebody's choice: the stack asks for an
 * uncompressed answer and refuses any other one before its body is looked at.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import zlib from 'node:zlib';
import { outboundRequest, resolveOutboundTarget } from '../src/outbound.js';

type Answer = (req: http.IncomingMessage, res: http.ServerResponse) => void;

describe('an outbound request', () => {
  let answer: Answer = (_req, res) => { res.end(); };
  let seen: http.IncomingMessage | null = null;
  const server = http.createServer((req, res) => {
    seen = req;
    req.resume();
    req.on('end', () => answer(req, res));
  });
  let url = '';
  before(async () => {
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/doc`;
  });
  after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => { server.close(resolve); });
  });
  beforeEach(() => { seen = null; });

  const send = async (init: Partial<Parameters<typeof outboundRequest>[2]> = {}) =>
    outboundRequest(await resolveOutboundTarget(url, 'documentUrl', { allowPrivate: true }), 'documentUrl', { timeoutMs: 5_000, ...init });

  it('asks for an uncompressed answer and hands over status, type and bytes', async () => {
    answer = (_req, res) => { res.writeHead(200, { 'content-type': 'text/markdown' }); res.end('# Terms\nä'); };
    const res = await send({ method: 'POST', headers: { 'X-Signature': 'sig' }, body: '{}' });
    assert.deepEqual(
      { status: res.status, ok: res.ok, contentType: res.contentType, body: res.body.toString('utf8') },
      { status: 200, ok: true, contentType: 'text/markdown', body: '# Terms\nä' },
    );
    assert.equal(seen?.method, 'POST');
    assert.equal(seen?.headers['accept-encoding'], 'identity');
    assert.equal(seen?.headers['x-signature'], 'sig');
    assert.equal(seen?.headers['content-length'], '2');
  });

  it('hands over an error status as it is', async () => {
    answer = (_req, res) => { res.writeHead(503); res.end('later'); };
    const res = await send();
    assert.deepEqual([res.status, res.ok, res.contentType, res.body.toString()], [503, false, null, 'later']);
  });

  for (const [coding, encode] of [
    ['br', zlib.brotliCompressSync], ['gzip', zlib.gzipSync], ['deflate', zlib.deflateSync], ['br, br', zlib.brotliCompressSync],
  ] as const) {
    it(`refuses an answer sent as "${coding}"`, async () => {
      answer = (_req, res) => { res.writeHead(200, { 'content-encoding': coding }); res.end(encode('hello')); };
      await assert.rejects(send(), { code: 'OUTBOUND_ENCODED', statusCode: 502, message: /documentUrl answered with a compressed body/ });
    });
  }

  it('takes "identity" for what it is', async () => {
    answer = (_req, res) => { res.writeHead(200, { 'content-encoding': 'identity' }); res.end('hello'); };
    assert.equal((await send()).body.toString(), 'hello');
  });

  it('refuses a redirect, and one with a body that never ends does not hold it up', async () => {
    answer = (_req, res) => { res.writeHead(307, { location: 'http://127.0.0.1:1/x' }); res.write('x'.repeat(200_000)); };
    await assert.rejects(send(), { code: 'OUTBOUND_REDIRECT' });
  });

  it('refuses a body over the limit, declared or not', async () => {
    answer = (_req, res) => { res.writeHead(200, { 'content-length': '500000' }); res.write('x'.repeat(200_000)); };
    await assert.rejects(send({ maxBytes: 1_000 }), { code: 'OUTBOUND_TOO_LARGE' });
    answer = (_req, res) => { res.writeHead(200); res.write('x'.repeat(200_000)); };
    await assert.rejects(send({ maxBytes: 1_000 }), { code: 'OUTBOUND_TOO_LARGE' });
  });

  it('gives up on an address that does not answer in time', async () => {
    answer = () => { /* nothing */ };
    await assert.rejects(send({ timeoutMs: 300 }), /timeout/i);
    answer = (_req, res) => { res.writeHead(200); res.write('part'); };
    await assert.rejects(send({ timeoutMs: 300 }), /timeout/i);
  });
});
