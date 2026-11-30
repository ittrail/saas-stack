/**
 * The mailer never talks in the clear unless told to (audit F-11).
 *
 * With `secure: false` the client sends EHLO and, if the relay offers
 * STARTTLS, upgrades. An on-path attacker who strips the STARTTLS capability
 * used to get the AUTH LOGIN credentials and the whole message in plaintext.
 * A relay that does not offer STARTTLS is now refused — before AUTH, before
 * MAIL FROM — unless `requireTls: false` says this is a relay that is
 * trusted in the clear (MailHog on a laptop).
 */
import assert from 'node:assert/strict';
import net from 'node:net';
import { describe, it } from 'node:test';
import type { Logger } from '../src/logger.js';
import { createMailer, SmtpTlsRequiredError } from '../src/mailer.js';

const silentLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as Logger;

/** A relay that speaks just enough SMTP, and never offers STARTTLS. */
function plaintextRelay() {
  const received: string[] = [];
  const server = net.createServer((socket) => {
    // The client tears the socket down right after QUIT; a reset here is
    // the relay's problem to ignore, not the test's to crash on.
    socket.on('error', () => {});
    socket.write('220 relay.test ESMTP\r\n');
    // The message after DATA arrives in as many chunks as the client likes;
    // it ends at the lone dot, and nothing is answered before that.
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
      else if (line.startsWith('AUTH')) socket.write('334 VXNlcm5hbWU6\r\n');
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

const mail = { to: 'to@example.test', subject: 'hi', text: 'hello' };

describe('a relay that does not offer STARTTLS', () => {
  it('is refused before any credential or message is sent', async () => {
    const relay = plaintextRelay();
    await relay.start();
    try {
      const mailer = createMailer(
        { host: '127.0.0.1', port: relay.port, secure: false, user: 'u', password: 'p', from: 'from@example.test' },
        silentLogger,
      );
      await assert.rejects(mailer.send(mail), SmtpTlsRequiredError);
      assert.ok(relay.received.some((l) => l.startsWith('EHLO')));
      assert.equal(relay.received.some((l) => l.startsWith('AUTH') || l.startsWith('MAIL FROM')), false);
    } finally {
      await relay.stop();
    }
  });

  it('is used when requireTls is explicitly false', async () => {
    const relay = plaintextRelay();
    await relay.start();
    try {
      const mailer = createMailer(
        { host: '127.0.0.1', port: relay.port, secure: false, requireTls: false, from: 'from@example.test' },
        silentLogger,
      );
      await mailer.send(mail);
      assert.ok(relay.received.some((l) => l.startsWith('MAIL FROM:<from@example.test>')));
      assert.ok(relay.received.some((l) => l.startsWith('RCPT TO:<to@example.test>')));
    } finally {
      await relay.stop();
    }
  });

  it('refuses an address that could smuggle an envelope command', async () => {
    const mailer = createMailer({ host: '127.0.0.1', port: 1, secure: false, requireTls: false, from: 'from@example.test' }, silentLogger);
    await assert.rejects(mailer.send({ ...mail, to: 'to@example.test>\r\nRCPT TO:<x@evil.test' }), /recipient address/);
  });
});

describe('a mail with attachments (order S22)', () => {
  it('is multipart/mixed around the alternative body, each file base64 with its name', async () => {
    const { buildMessage } = await import('../src/mailer.js');
    const raw = buildMessage(
      {
        to: 'ada@example.org', subject: 'Ihr Abo ist aktiv', text: 'Hallo', html: '<p>Hallo</p>',
        attachments: [
          { filename: 'Nutzungsbedingungen-für-Demo-App.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF-1.4 x') },
          { filename: 'evil"\r\nX-Header: 1.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF-1.7 Widerrufsformular') },
        ],
      },
      { address: 'noreply@example.org' },
      '<id@x>',
    );
    const [head] = raw.split('\r\n\r\n');
    assert.match(head, /Content-Type: multipart\/mixed; boundary="=_saas_stack_mixed_/);
    assert.match(raw, /Content-Type: multipart\/alternative; boundary=/);
    assert.match(raw, /Content-Disposition: attachment; filename="Nutzungsbedingungen-f_r-Demo-App\.pdf"; filename\*=UTF-8''Nutzungsbedingungen-f%C3%BCr-Demo-App\.pdf/);
    assert.ok(raw.includes(Buffer.from('%PDF-1.4 x').toString('base64')));
    assert.doesNotMatch(raw, /\r\nX-Header: 1/, 'a file name cannot add a header');
  });

  it('carries PDFs only (order S25)', async () => {
    const { buildMessage } = await import('../src/mailer.js');
    const text = { filename: 'Widerrufsformular.txt', contentType: 'text/plain; charset=utf-8', content: Buffer.from('Formular') };
    assert.throws(
      () => buildMessage({ to: 'a@b.c', subject: 's', text: 't', attachments: [text as never] }, { address: 'n@b.c' }, '<id@x>'),
      /PDFs only/,
    );
  });

  it('without attachments stays exactly what it was', async () => {
    const { buildMessage } = await import('../src/mailer.js');
    const raw = buildMessage({ to: 'a@b.c', subject: 's', text: 't', html: '<p>t</p>' }, { address: 'n@b.c' }, '<id@x>');
    assert.match(raw.split('\r\n\r\n')[0], /Content-Type: multipart\/alternative/);
    assert.doesNotMatch(raw, /multipart\/mixed/);
  });
});
