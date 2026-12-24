/**
 * The TLS requirement travels with the transport.
 *
 * `createMailer` refuses a relay that offers no STARTTLS unless the transport
 * says `requireTls: false`. paygate builds two kinds of transport: the stack's
 * own relay from MAIL_SMTP_*, and an app's declared `email.smtp` block through
 * AppMailerRegistry. Both used to drop the flag on the floor — the registry
 * never passed `smtp.requireTls`, and the config never read
 * MAIL_SMTP_REQUIRE_TLS at all, leaving the shared library to peek at
 * process.env as a stopgap. An app that declared `requireTls: false` for a
 * relay on its own network therefore had its mail refused.
 */
import assert from 'node:assert/strict';
import net from 'node:net';
import { describe, it } from 'node:test';
import type { Logger, Mailer } from '@saas-stack/shared';
import { SmtpTlsRequiredError } from '@saas-stack/shared';
import { AppMailerRegistry } from '../src/services/app-mailer-registry.js';
import { resolveMailConfig, type PaygateConfig } from '../src/config.js';

const silentLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as Logger;

/** A relay that speaks just enough SMTP, and never offers STARTTLS. */
function plaintextRelay() {
  const received: string[] = [];
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.write('220 relay.test ESMTP\r\n');
    let inData = false;
    let data = '';
    socket.on('data', (chunk) => {
      const line = chunk.toString('utf8');
      if (inData) {
        data += line;
        if (data.endsWith('\r\n.\r\n')) {
          inData = false;
          received.push('<message>');
          socket.write('250 queued\r\n');
        }
        return;
      }
      received.push(line.trim());
      if (line.startsWith('EHLO')) socket.write('250-relay.test\r\n250-SIZE 1000000\r\n250 8BITMIME\r\n');
      else if (line.startsWith('MAIL FROM')) socket.write('250 ok\r\n');
      else if (line.startsWith('RCPT TO')) socket.write('250 ok\r\n');
      else if (line.startsWith('DATA')) { inData = true; data = ''; socket.write('354 go\r\n'); }
      else if (line.startsWith('QUIT')) { socket.write('221 bye\r\n'); socket.end(); }
      else socket.write('250 ok\r\n');
    });
  });
  return {
    received,
    port: 0,
    async start() {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      this.port = (server.address() as { port: number }).port;
    },
    async stop() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const neverUsed = { send: async () => { throw new Error('the stack mailer must not be used for an app that declared its own'); } } as unknown as Mailer;
const mail = { to: 'to@example.test', subject: 'hi', text: 'hello' };

describe("an app's declared transport", () => {
  it('reaches a plaintext relay when the app said requireTls: false', async () => {
    const relay = plaintextRelay();
    await relay.start();
    try {
      const registry = new AppMailerRegistry(neverUsed, '', silentLogger, { allowPrivate: true });
      const resolved = registry.resolve('app-a', {
        host: '127.0.0.1', port: relay.port, secure: false, requireTls: false, from: 'app@example.test',
      });
      assert.equal(resolved.kind, 'app');
      if (resolved.kind !== 'app') return;
      await resolved.mailer.send(mail);
      assert.ok(relay.received.some((l) => l.startsWith('MAIL FROM:<app@example.test>')));
    } finally {
      await relay.stop();
    }
  });

  it('is reached at a public address only, unless the operator allows others', async () => {
    const resolved = new AppMailerRegistry(neverUsed, '', silentLogger).resolve('app-c', {
      host: '127.0.0.1', port: 25, secure: false, requireTls: false, from: 'app@example.test',
    });
    assert.equal(resolved.kind, 'app');
    if (resolved.kind !== 'app') return;
    await assert.rejects(resolved.mailer.send(mail), /disallowed.*APP_SMTP_ALLOW_PRIVATE/);
  });

  it('is refused at a plaintext relay when the app did not say so, whatever the stack relay allows', async () => {
    const relay = plaintextRelay();
    await relay.start();
    const before = process.env.MAIL_SMTP_REQUIRE_TLS;
    // The operator's laptop stack allows a plaintext STACK relay (MailHog).
    // That decision is the operator's and must not leak into an app's own
    // transport, which is reached across the internet.
    process.env.MAIL_SMTP_REQUIRE_TLS = 'false';
    try {
      const registry = new AppMailerRegistry(neverUsed, '', silentLogger, { allowPrivate: true });
      const resolved = registry.resolve('app-b', {
        host: '127.0.0.1', port: relay.port, secure: false, from: 'app@example.test',
      });
      assert.equal(resolved.kind, 'app');
      if (resolved.kind !== 'app') return;
      await assert.rejects(resolved.mailer.send(mail), SmtpTlsRequiredError);
    } finally {
      if (before === undefined) delete process.env.MAIL_SMTP_REQUIRE_TLS;
      else process.env.MAIL_SMTP_REQUIRE_TLS = before;
      await relay.stop();
    }
  });
});

describe('the stack relay', () => {
  const base = {
    MAIL_SMTP_HOST: 'mailhog', MAIL_SMTP_PORT: 1025, MAIL_SMTP_SECURE: false, MAIL_SMTP_USER: '',
    MAIL_SMTP_PASSWORD: '', MAIL_FROM: 'no-reply@example.test', MAIL_FROM_NAME: '', BRAND_NAME: 'Stack',
  };

  it('carries MAIL_SMTP_REQUIRE_TLS=false explicitly into the transport', () => {
    const cfg = resolveMailConfig({ ...base, MAIL_SMTP_REQUIRE_TLS: false } as unknown as PaygateConfig);
    assert.equal(cfg.requireTls, false);
  });

  it('requires TLS when the operator said nothing', () => {
    const cfg = resolveMailConfig({ ...base, MAIL_SMTP_REQUIRE_TLS: true } as unknown as PaygateConfig);
    assert.equal(cfg.requireTls, true);
  });
});
