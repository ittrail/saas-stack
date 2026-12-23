/**
 * The portal reads a form as it was sent. The parser runs before the session
 * and every sign-in check, so a compressed one is refused before any decoder
 * gets to see it. No browser compresses a form.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { after, before, describe, it } = require('node:test');
const zlib = require('node:zlib');

process.env.PLATFORM_ADMIN_KEY = 'test-platform-admin-key-0123456789abcdef';
process.env.SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789';
process.env.KEYCLOAK_SVC_CLIENT_ID = 'svc';
process.env.KEYCLOAK_SVC_CLIENT_SECRET = 'svc-secret';
// As the stack runs the portal: what Express says about an error depends on it.
const compose = fs.readFileSync(path.join(__dirname, '../../deploy/compose.yaml'), 'utf8').replace(/\r\n/g, '\n');
const [service] = /\n {2}admin-portal:\n[\s\S]*?\n {4}depends_on:/.exec(compose);
const [, nodeEnv] = /\n {6}NODE_ENV: (\S+)\n/.exec(service) || [];
if (nodeEnv) process.env.NODE_ENV = nodeEnv;
else delete process.env.NODE_ENV;
const { app } = require('../server');

describe('a posted form', () => {
  let server;
  let base;
  before(async () => {
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => { server.close(resolve); });
  });

  const post = (headers, body) => fetch(`${base}/no-such-page`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body,
  });

  it('is read when it is plain', async () => {
    assert.equal((await post({}, 'a=1')).status, 404);
  });

  it('is refused when it is compressed', async () => {
    for (const [coding, body] of [
      ['br', zlib.brotliCompressSync('a=1')], ['gzip', zlib.gzipSync('a=1')], ['deflate', zlib.deflateSync('a=1')], ['br', Buffer.from('not brotli')],
    ]) {
      assert.equal((await post({ 'content-encoding': coding }, body)).status, 415, coding);
    }
  });

  it('is refused without a word about the code behind the page', async () => {
    const page = await (await post({ 'content-encoding': 'br' }, 'x')).text();
    assert.match(page, /Unsupported Media Type/i);
    assert.doesNotMatch(page, /node_modules|\.js:\d/);
  });
});
