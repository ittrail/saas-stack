/**
 * The answer of an address somebody else wrote is read as it was sent. Which
 * decoder runs over it is not that somebody's choice: the stack asks for an
 * uncompressed answer and refuses any other one before its body is looked at.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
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

  it('sends a header of the caller in place of the default, in any spelling', async () => {
    answer = (_req, res) => { res.end(); };
    await send({ headers: { Accept: 'text/markdown', 'USER-AGENT': 'stack' } });
    const names = (seen?.rawHeaders ?? []).filter((_, i) => i % 2 === 0);
    assert.deepEqual(names.filter((n) => /^(accept|user-agent)$/i.test(n)).sort(), ['Accept', 'USER-AGENT']);
    assert.deepEqual([seen?.headers.accept, seen?.headers['user-agent'], seen?.headers['accept-encoding']], ['text/markdown', 'stack', 'identity']);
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

describe('the port of an outbound address', () => {
  const resolve = (url: string, allowPrivate = false) => resolveOutboundTarget(url, 'documentUrl', { allowPrivate });

  it('is refused exactly where fetch refuses it', async () => {
    const { badPortsSet } = createRequire(import.meta.url)('undici/lib/web/fetch/constants.js') as { badPortsSet: Set<string> };
    const refused: string[] = [];
    for (let port = 1; port <= 65_535; port += 1) {
      await resolve(`https://192.0.2.1:${port}/doc`).catch(() => refused.push(String(port)));
    }
    assert.deepEqual(refused, [...badPortsSet]);
  });

  it('is one a web server uses', async () => {
    for (const url of ['http://192.0.2.1/', 'https://192.0.2.1/', 'http://192.0.2.1:80/', 'https://192.0.2.1:443/', 'https://192.0.2.1:8443/', 'http://[2001:db8::1]:3000/']) {
      assert.equal((await resolve(url)).url.href, new URL(url).href);
    }
    for (const allowPrivate of [false, true]) {
      await assert.rejects(resolve('http://192.0.2.1:25/', allowPrivate), { statusCode: 400, message: /documentUrl uses port 25/ });
    }
  });
});
