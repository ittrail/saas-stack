import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';
import type { Logger } from './logger.js';

/**
 * A minimal SMTP sender.
 *
 * The stack had no mailer before this: the only outgoing mail is Keycloak's,
 * configured on the realm and sent by Keycloak itself, which a service cannot
 * borrow. Rather than take a dependency for one message, this speaks enough
 * SMTP to submit a single plain-text mail to a relay — EHLO, optional STARTTLS,
 * optional AUTH, one recipient.
 *
 * It has since grown the one thing transactional mail cannot do without: a
 * `multipart/alternative` body, so every message carries an HTML part AND a
 * plain-text alternative. Both parts are base64 encoded, which sidesteps the
 * 998-octet line limit and dot-stuffing in one move rather than hoping no
 * template ever produces a long line.
 *
 * With no host configured `send` throws `MailerNotConfiguredError`, and the
 * caller is expected to say so rather than pretend the mail went out.
 */

export class MailerNotConfiguredError extends Error {
  constructor() {
    super('No SMTP host is configured, so no mail was sent');
    this.name = 'MailerNotConfiguredError';
  }
}

/**
 * The relay did not offer STARTTLS and this transport is not allowed to go
 * on without it (audit F-11). Thrown before AUTH and before MAIL FROM, so
 * neither a credential nor a message has left the process in the clear.
 */
export class SmtpTlsRequiredError extends Error {
  constructor(host: string) {
    super(
      `SMTP relay ${host} does not offer STARTTLS; refusing to send credentials and mail in the clear. ` +
        'Use secure: true (implicit TLS, port 465) or a relay that offers STARTTLS. requireTls: false ' +
        '(MAIL_SMTP_REQUIRE_TLS=false for the stack relay) is for a relay on a trusted network only, ' +
        'such as MailHog on a laptop.',
    );
    this.name = 'SmtpTlsRequiredError';
  }
}

export interface SmtpConfig {
  host: string;
  port: number;
  /** true = implicit TLS (465). false = plain, upgraded with STARTTLS. */
  secure: boolean;
  /**
   * With `secure: false`, whether a relay that does not offer STARTTLS is
   * refused. DEFAULTS TO TRUE: opportunistic STARTTLS is what an on-path
   * attacker strips, and what goes over the wire afterwards is the AUTH LOGIN
   * credential and every message. False only for a relay on a trusted
   * network -- MailHog on a laptop. Ignored when `secure` is true.
   */
  requireTls?: boolean;
  user?: string;
  password?: string;
  from: string;
  fromName?: string;
}

/**
 * An address that can go inside `MAIL FROM:<...>` / `RCPT TO:<...>` without
 * ending the bracket or the line, and that is an address at all. Header
 * values are cleaned by `headerValue`; the envelope commands were not.
 */
const ENVELOPE_ADDRESS = /^[^\s<>\r\n,;]+@[^\s<>\r\n,;]+$/;

function envelopeAddress(value: string, what: string): string {
  if (!ENVELOPE_ADDRESS.test(value)) {
    throw new Error(`The ${what} address is not a plain mailbox address: ${JSON.stringify(value.slice(0, 80))}`);
  }
  return value;
}


export interface Mail {
  to: string;
  /** Display name of the recipient, if one is known. */
  toName?: string;
  subject: string;
  /** The plain-text alternative. Always required: a mail with no text part is half a mail. */
  text: string;
  /** The HTML part. When present the message is sent as multipart/alternative. */
  html?: string;
  replyTo?: string;
  /**
   * Display name to send as, overriding the transport's own. An app declares
   * this so its customers see the app's name rather than the platform's --
   * the address stays the transport's, because that is what is authorised to
   * send. Ignored when empty.
   */
  fromName?: string;
  /** Extra headers (e.g. `X-Mail-Template`). Values are stripped of CR/LF. */
  headers?: Record<string, string>;
  /**
   * Files that travel with the mail — the terms a contract confirmation has
   * to put on a durable medium (order S22). With any, the message becomes
   * multipart/mixed around the body it would otherwise be.
   */
  attachments?: MailAttachment[];
}

/**
 * Every file a mail carries is a PDF (order S25): customers open it on any
 * device, print it, and it stays what was sent. Set anything else as a PDF
 * first (paygate's `pdf-document.ts`); `buildMessage` refuses other types.
 */
export interface MailAttachment {
  filename: string;
  contentType: 'application/pdf';
  content: Buffer;
}

export interface Mailer {
  readonly configured: boolean;
  send(mail: Mail): Promise<void>;
}

interface SmtpSocket {
  socket: net.Socket | tls.TLSSocket;
  read(): Promise<{ code: number; lines: string[] }>;
  write(line: string): void;
}

function wrapSocket(socket: net.Socket | tls.TLSSocket, timeoutMs: number): SmtpSocket {
  let buffer = '';
  const waiters: Array<{
    resolve: (v: { code: number; lines: string[] }) => void;
    reject: (e: Error) => void;
  }> = [];

  const flush = () => {
    // An SMTP reply ends with a line whose 4th character is a space; the
    // continuation lines use '-'. Anything shorter is still buffering.
    for (;;) {
      const lines = buffer.split('\r\n');
      let end = -1;
      for (let i = 0; i < lines.length - 1; i++) {
        if (lines[i].length >= 4 && lines[i][3] === ' ') { end = i; break; }
      }
      if (end === -1) return;
      const reply = lines.slice(0, end + 1);
      buffer = lines.slice(end + 1).join('\r\n');
      const waiter = waiters.shift();
      if (!waiter) return;
      waiter.resolve({ code: parseInt(reply[reply.length - 1].slice(0, 3), 10), lines: reply });
    }
  };

  socket.setEncoding('utf8');
  socket.setTimeout(timeoutMs);
  socket.on('data', (chunk: string) => { buffer += chunk; flush(); });
  const fail = (err: Error) => {
    while (waiters.length) waiters.shift()!.reject(err);
  };
  socket.on('error', fail);
  socket.on('timeout', () => { socket.destroy(); fail(new Error('SMTP timeout')); });
  socket.on('close', () => fail(new Error('SMTP connection closed unexpectedly')));

  return {
    socket,
    read: () =>
      new Promise((resolve, reject) => {
        waiters.push({ resolve, reject });
        flush();
      }),
    write: (line: string) => { socket.write(line + '\r\n'); },
  };
}

function connect(config: SmtpConfig, timeoutMs: number): Promise<net.Socket | tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const socket = config.secure
      ? tls.connect({ host: config.host, port: config.port, servername: config.host })
      : net.connect({ host: config.host, port: config.port });
    const onError = (err: Error) => { socket.destroy(); reject(err); };
    socket.once('error', onError);
    socket.setTimeout(timeoutMs, () => onError(new Error('SMTP connect timeout')));
    socket.once(config.secure ? 'secureConnect' : 'connect', () => {
      socket.removeListener('error', onError);
      resolve(socket);
    });
  });
}

async function expect(conn: SmtpSocket, ok: number[], what: string): Promise<string[]> {
  const reply = await conn.read();
  if (!ok.includes(reply.code)) {
    throw new Error(`SMTP ${what} failed: ${reply.lines.join(' ')}`);
  }
  return reply.lines;
}

/**
 * Base64 with CRLF line breaks at 76 characters.
 *
 * Encoding the body rather than sending it 8bit removes two whole classes of
 * corruption at once: a line longer than the 998 octets SMTP allows, and a
 * body line of "." ending DATA early. Nothing in a template has to be careful.
 */
function base64Body(text: string | Buffer): string {
  const b64 = (typeof text === 'string' ? Buffer.from(text, 'utf8') : text).toString('base64');
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76));
  return lines.join('\r\n');
}

function headerValue(value: string): string {
  // Header injection: a newline in a subject would let a caller add headers.
  return value.replace(/[\r\n]+/g, ' ');
}

/**
 * RFC 2047 encoded-word, applied only when the value is not plain ASCII, so a
 * subject line saying "Ihr Abonnement läuft aus" arrives as it was written.
 */
function encodeHeaderWord(value: string): string {
  const clean = headerValue(value);
  // eslint-disable-next-line no-control-regex
  if (!/[^\x00-\x7F]/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

/** `Name <addr>` with the display name encoded, or the bare address. */
function addressHeader(address: string, name?: string): string {
  const addr = headerValue(address);
  if (!name) return addr;
  return `${encodeHeaderWord(name)} <${addr}>`;
}

/**
 * The RFC 5322 message: headers plus either one text part or, when an HTML
 * alternative is supplied, a multipart/alternative with text FIRST — the order
 * is the whole point of the container, since a client shows the last part it
 * understands.
 *
 * Exported so the message can be built and inspected without opening a socket.
 */
export function buildMessage(
  mail: Mail,
  from: { address: string; name?: string },
  messageId: string,
  date: Date = new Date(),
): string {
  const headers: string[] = [
    `From: ${addressHeader(from.address, from.name)}`,
    `To: ${addressHeader(mail.to, mail.toName)}`,
    `Subject: ${encodeHeaderWord(mail.subject)}`,
    `Date: ${date.toUTCString()}`,
    `Message-ID: ${messageId}`,
    'MIME-Version: 1.0',
  ];
  if (mail.replyTo) headers.push(`Reply-To: ${headerValue(mail.replyTo)}`);
  for (const [key, value] of Object.entries(mail.headers ?? {})) {
    headers.push(`${headerValue(key)}: ${headerValue(value)}`);
  }

  const body = bodyEntity(mail);
  const attachments = (mail.attachments ?? []).filter((a) => a && a.filename && a.content !== undefined);
  for (const file of attachments) {
    if (String(file.contentType).split(';')[0].trim().toLowerCase() !== 'application/pdf') {
      throw new Error(`Mail attachments are PDFs only (order S25); refused ${file.contentType || 'a file without a type'}`);
    }
  }
  if (attachments.length === 0) {
    return `${[...headers, ...body.headers].join('\r\n')}\r\n\r\n${body.content}`;
  }

  // multipart/mixed: the body as the first part, then each file.
  const boundary = `=_saas_stack_mixed_${crypto.randomUUID().replace(/-/g, '')}`;
  headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);
  const parts: string[] = [`--${boundary}`, ...body.headers, '', body.content];
  for (const file of attachments) {
    const name = attachmentFilename(file.filename);
    parts.push(
      `--${boundary}`,
      `Content-Type: ${headerValue(file.contentType || 'application/octet-stream')}; ${name.param('name')}`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; ${name.param('filename')}`,
      '',
      base64Body(file.content),
    );
  }
  parts.push(`--${boundary}--`);
  return `${headers.join('\r\n')}\r\n\r\n${parts.join('\r\n')}`;
}

/** The message body as a MIME entity: its own headers and its encoded content. */
function bodyEntity(mail: Mail): { headers: string[]; content: string } {
  if (!mail.html) {
    return {
      headers: ['Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64'],
      content: base64Body(mail.text),
    };
  }
  const boundary = `=_saas_stack_${crypto.randomUUID().replace(/-/g, '')}`;
  const parts = [
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Body(mail.text),
    `--${boundary}`,
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Body(mail.html),
    `--${boundary}--`,
  ];
  return { headers: [`Content-Type: multipart/alternative; boundary="${boundary}"`], content: parts.join('\r\n') };
}

/**
 * A file name as a MIME parameter: quoted ASCII, plus the RFC 2231 form when
 * it is not ASCII ("Nutzungsbedingungen-für-Demo-App.pdf"), and never a quote,
 * a newline or a path.
 */
function attachmentFilename(raw: string): { param: (key: string) => string } {
  const base = raw.replace(/[\r\n"\\/]+/g, '_').trim() || 'attachment';
   
  const ascii = base.replace(/[^\x20-\x7E]/g, '_');
   
  const needsExtended = /[^\x20-\x7E]/.test(base);
  return {
    param: (key) => needsExtended
      ? `${key}="${ascii}"; ${key}*=UTF-8''${encodeURIComponent(base)}`
      : `${key}="${ascii}"`,
  };
}

export function createMailer(config: Partial<SmtpConfig>, logger: Logger): Mailer {
  const configured = Boolean(config.host && config.from);

  return {
    configured,

    async send(mail: Mail): Promise<void> {
      if (!configured) throw new MailerNotConfiguredError();
      const cfg = config as SmtpConfig;
      const timeoutMs = 20000;
      // The transport says, or TLS is required. paygate reads MAIL_SMTP_REQUIRE_TLS
      // for the stack relay and passes it here; an app's own transport carries
      // its declared `requireTls`. Nothing here consults the environment.
      const requireTls = cfg.requireTls ?? true;

      // Checked before a socket is opened: an address that ends the bracket
      // would smuggle an envelope command, and `headerValue` never saw it.
      const from = envelopeAddress(cfg.from, 'sender');
      const to = envelopeAddress(mail.to, 'recipient');

      const socket = await connect(cfg, timeoutMs);
      let conn = wrapSocket(socket, timeoutMs);

      try {
        await expect(conn, [220], 'greeting');
        conn.write('EHLO saas-stack');
        let ehlo = await expect(conn, [250], 'EHLO');

        if (!cfg.secure) {
          const offered = ehlo.some((l) => l.toUpperCase().includes('STARTTLS'));
          if (offered) {
            conn.write('STARTTLS');
            await expect(conn, [220], 'STARTTLS');
            const upgraded = tls.connect({ socket: socket as net.Socket, servername: cfg.host });
            await new Promise<void>((resolve, reject) => {
              upgraded.once('secureConnect', () => resolve());
              upgraded.once('error', reject);
            });
            conn = wrapSocket(upgraded, timeoutMs);
            conn.write('EHLO saas-stack');
            ehlo = await expect(conn, [250], 'EHLO (post-STARTTLS)');
          } else if (requireTls) {
            // Fail CLOSED, and before anything secret is on the wire.
            throw new SmtpTlsRequiredError(cfg.host);
          }
        }

        if (cfg.user) {
          conn.write('AUTH LOGIN');
          await expect(conn, [334], 'AUTH LOGIN');
          conn.write(Buffer.from(cfg.user, 'utf8').toString('base64'));
          await expect(conn, [334], 'AUTH username');
          conn.write(Buffer.from(cfg.password ?? '', 'utf8').toString('base64'));
          await expect(conn, [235], 'AUTH password');
        }

        conn.write(`MAIL FROM:<${from}>`);
        await expect(conn, [250], 'MAIL FROM');
        conn.write(`RCPT TO:<${to}>`);
        await expect(conn, [250, 251], 'RCPT TO');
        conn.write('DATA');
        await expect(conn, [354], 'DATA');

        const messageId = `<${crypto.randomUUID()}@saas-stack>`;
        const message = buildMessage(
          mail,
          { address: cfg.from, name: mail.fromName?.trim() || cfg.fromName },
          messageId,
        );

        conn.write(`${message}\r\n.`);
        await expect(conn, [250], 'message body');

        conn.write('QUIT');
        // The recipient's domain, not the address: a mail log is not a
        // directory of who was written to (audit F-17).
        logger.info(
          { toDomain: to.slice(to.lastIndexOf('@') + 1), messageId, multipart: Boolean(mail.html) },
          'Mail sent',
        );
      } finally {
        conn.socket.destroy();
      }
    },
  };
}
