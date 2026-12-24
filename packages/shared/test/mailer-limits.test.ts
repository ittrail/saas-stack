/**
 * The other end of an SMTP conversation may be anybody's server. What it says
 * is short, and the whole conversation ends in a known time, whatever it does.
 */
import assert from 'node:assert/strict';
import net from 'node:net';
import { describe, it } from 'node:test';
import type { Logger } from '../src/logger.js';
import { createMailer } from '../src/mailer.js';

const silent = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;
const MAIL = { to: 'somebody@example.org', subject: 's', text: 't' };

/** A server that does what the test says with each connection. */
async function withServer(talk: (socket: net.Socket) => void, run: (port: number) => Promise<void>): Promise<void> {
  const open = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    open.add(socket);
    socket.on('error', () => {});
    talk(socket);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  try {
    await run((server.address() as net.AddressInfo).port);
  } finally {
    for (const socket of open) socket.destroy();
    await new Promise<void>((done) => server.close(() => done()));
  }
}
const mailer = (port: number, limits = {}) =>
  createMailer({ host: '127.0.0.1', port, secure: false, requireTls: false, from: 'a@example.com' }, silent, limits);

describe('a mail server\'s reply', () => {
  it('is refused once it is longer than any reply is', async () => {
    let sent = 0;
    await withServer((socket) => {
      const line = `250-${'x'.repeat(996)}\r\n`;
      const more = () => {
        while (sent < 20_000_000 && !socket.destroyed) { sent += line.length; if (!socket.write(line)) { socket.once('drain', more); return; } }
      };
      more();
    }, async (port) => {
      await assert.rejects(mailer(port).send(MAIL), /too long/);
    });
    assert.ok(sent < 20_000_000, 'the connection was cut');
  });

  it('is refused when it is one line without an end', async () => {
    await withServer((socket) => socket.write('x'.repeat(200_000)), async (port) => {
      await assert.rejects(mailer(port).send(MAIL), /too long/);
    });
  });

  it('is read whole when it comes in pieces, and quoted in part when it refuses', async () => {
    await withServer((socket) => {
      socket.write('220 relay.test ESMTP\r\n');
      socket.once('data', () => {
        for (const [i, piece] of ['250-relay.test\r', '\n250-SIZE 1000\r\n25', '0 8BITMIME', '\r\n'].entries()) setTimeout(() => socket.write(piece), 10 * i);
        socket.once('data', () => socket.write(`550 ${'no '.repeat(5000)}\r\n`));
      });
    }, async (port) => {
      await assert.rejects(mailer(port).send(MAIL), (err: Error) => /MAIL FROM failed: 550 no/.test(err.message) && err.message.length < 700);
    });
  });
});

describe('a conversation with a mail server', () => {
  it('ends in a known time, however steadily the server goes on', async () => {
    await withServer((socket) => {
      const timer = setInterval(() => socket.write('220-wait\r\n'), 20);
      socket.on('close', () => clearInterval(timer));
    }, async (port) => {
      const started = Date.now();
      await assert.rejects(mailer(port, { totalMs: 300 }).send(MAIL), /took longer/);
      assert.ok(Date.now() - started < 5000);
    });
  });

  it('ends when the server says nothing', async () => {
    await withServer(() => {}, async (port) => {
      await assert.rejects(mailer(port, { idleMs: 100 }).send(MAIL), /timeout/);
    });
  });

  it('ends while the change to TLS is not finished', async () => {
    await withServer((socket) => {
      socket.write('220 relay.test\r\n');
      let n = 0;
      socket.on('data', () => { n += 1; if (n === 1) socket.write('250-relay.test\r\n250 STARTTLS\r\n'); else if (n === 2) socket.write('220 go\r\n'); });
    }, async (port) => {
      await assert.rejects(mailer(port, { totalMs: 400 }).send(MAIL), /took longer/);
    });
    await withServer((socket) => {
      socket.write('220 relay.test\r\n');
      let n = 0;
      socket.on('data', () => { n += 1; if (n === 1) socket.write('250-relay.test\r\n250 STARTTLS\r\n'); else if (n === 2) socket.write('220 go\r\n'); else socket.destroy(); });
    }, async (port) => {
      await assert.rejects(mailer(port, { totalMs: 5000 }).send(MAIL), (err: Error) => !/took longer/.test(err.message));
    });
  });
});
