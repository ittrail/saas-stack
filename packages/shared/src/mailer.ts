import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';
import type { Logger } from './logger.js';
import { asciiMailDomain } from './mail-address.js';
import { pinnedLookup, resolveHost } from './outbound.js';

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
  /**
   * An app wrote this host: reach it at a public address only, and at the one
   * that was checked. The rules are those of every other address an app may
   * write (`outbound.ts`). The operator's own relay is not asked.
   */
  publicOnly?: boolean;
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

/**
 * The other end may be a server an app named. What it says is short, and it
 * is given a known time: `idleMs` between two signs of life, `totalMs` for the
 * whole conversation, from looking up the name to the last reply.
 */
export interface SmtpLimits {
  idleMs?: number;
  totalMs?: number;
}
const IDLE_MS = 20_000;
const TOTAL_MS = 120_000;
/** All a server may have said that nobody has read yet. */
const MAX_UNREAD = 64 * 1024;
/** How much of a refusal is repeated in the error. */
const MAX_QUOTED = 500;

function wrapSocket(socket: net.Socket | tls.TLSSocket, idleMs: number): SmtpSocket {
  /** The line that has not ended yet, the lines of the reply that has not, and the replies nobody has read. */
  let unfinished = '';
  let lines: string[] = [];
  const replies: Array<{ code: number; lines: string[] }> = [];
  let unread = 0;
  let failure: Error | undefined;
  const waiters: Array<{
    resolve: (v: { code: number; lines: string[] }) => void;
    reject: (e: Error) => void;
  }> = [];

  const fail = (err: Error) => {
    failure ??= err;
    while (waiters.length) waiters.shift()!.reject(failure);
  };
  const deliver = () => {
    while (replies.length && waiters.length) {
      const reply = replies.shift()!;
      unread -= reply.lines.reduce((sum, line) => sum + line.length + 2, 0);
      waiters.shift()!.resolve(reply);
    }
  };

  socket.setEncoding('utf8');
  socket.setTimeout(idleMs);
  socket.on('data', (chunk: string) => {
    if (failure) return;
    unread += chunk.length;
    if (unread > MAX_UNREAD) {
      fail(new Error('SMTP reply is too long'));
      socket.destroy();
      return;
    }
    unfinished += chunk;
    if (!chunk.includes('\n')) return;
    const parts = unfinished.split('\r\n');
    unfinished = parts.pop()!;
    for (const line of parts) {
      lines.push(line);
      // An SMTP reply ends with a line whose 4th character is a space; the
      // continuation lines use '-'.
      if (line.length >= 4 && line[3] === ' ') {
        replies.push({ code: parseInt(line.slice(0, 3), 10), lines });
        lines = [];
      }
    }
    deliver();
  });
  socket.on('error', fail);
  socket.on('timeout', () => { fail(new Error('SMTP timeout')); socket.destroy(); });
  socket.on('close', () => fail(new Error('SMTP connection closed unexpectedly')));

  return {
    socket,
    read: () =>
      new Promise((resolve, reject) => {
        if (failure && replies.length === 0) { reject(failure); return; }
        waiters.push({ resolve, reject });
        deliver();
      }),
    write: (line: string) => { socket.write(line + '\r\n'); },
  };
}

/** The addresses a public host was checked at; undefined for one that need not be public. */
async function checkedLookup(config: SmtpConfig): Promise<net.LookupFunction | undefined> {
  if (!config.publicOnly) return undefined;
  try {
    return pinnedLookup(await resolveHost(config.host, `SMTP server ${config.host}`, { allowPrivate: false }));
  } catch (err) {
    throw new Error(
      `${(err as Error).message}. APP_SMTP_ALLOW_PRIVATE=true lets the apps of this stack use mail servers in its own network.`,
      { cause: err },
    );
  }
}

async function connect(config: SmtpConfig, timeoutMs: number): Promise<net.Socket | tls.TLSSocket> {
  const target = { host: config.host, port: config.port, lookup: await checkedLookup(config) };
  return new Promise((resolve, reject) => {
    const socket = config.secure ? tls.connect({ ...target, servername: config.host }) : net.connect(target);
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
    throw new Error(`SMTP ${what} failed: ${reply.lines.join(' ').slice(0, MAX_QUOTED)}`);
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

/**
 * A display name, as one. Anything but plain words is quoted (RFC 5322) or
 * encoded, so nothing in it can be read as an address, or as a second one.
 */
function displayName(value: string): string {
  const encoded = encodeHeaderWord(value);
  if (encoded !== headerValue(value) || /^[A-Za-z0-9 _+-]*$/.test(encoded)) return encoded;
  return `"${encoded.replace(/["\\]/g, '\\$&')}"`;
}

/** `Name <addr>` with the display name quoted or encoded, or the bare address. */
function addressHeader(address: string, name?: string): string {
  const addr = headerValue(address);
  if (!name) return addr;
  return `${displayName(name)} <${addr}>`;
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

export function createMailer(config: Partial<SmtpConfig>, logger: Logger, limits: SmtpLimits = {}): Mailer {
  const configured = Boolean(config.host && config.from);

  return {
    configured,

    async send(mail: Mail): Promise<void> {
      if (!configured) throw new MailerNotConfiguredError();
      const cfg = config as SmtpConfig;
      // The transport says, or TLS is required. paygate reads MAIL_SMTP_REQUIRE_TLS
      // for the stack relay and passes it here; an app's own transport carries
      // its declared `requireTls`. Nothing here consults the environment.
      const requireTls = cfg.requireTls ?? true;

      // Checked before a socket is opened: an address that ends the bracket
      // would smuggle an envelope command, and `headerValue` never saw it.
      const from = envelopeAddress(cfg.from, 'sender');
      const to = envelopeAddress(asciiMailDomain(mail.to), 'recipient');

      const idleMs = limits.idleMs ?? IDLE_MS;
      const totalMs = limits.totalMs ?? TOTAL_MS;
      const opened: net.Socket[] = [];
      let over = false;
      const talk = async (): Promise<void> => {
        const socket = await connect(cfg, idleMs);
        opened.push(socket);
        if (over) { socket.destroy(); return; }
        let conn = wrapSocket(socket, idleMs);

        await expect(conn, [220], 'greeting');
        conn.write('EHLO saas-stack');
        let ehlo = await expect(conn, [250], 'EHLO');

        if (!cfg.secure) {
          const offered = ehlo.some((l) => l.toUpperCase().includes('STARTTLS'));
          if (offered) {
            conn.write('STARTTLS');
            await expect(conn, [220], 'STARTTLS');
            const upgraded = tls.connect({ socket: socket as net.Socket, servername: cfg.host });
            opened.push(upgraded);
            await new Promise<void>((resolve, reject) => {
              upgraded.once('secureConnect', () => resolve());
              upgraded.once('error', reject);
              upgraded.once('close', () => reject(new Error('SMTP connection closed unexpectedly')));
            });
            conn = wrapSocket(upgraded, idleMs);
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

        // RFC 6531: a mailbox name outside ASCII is announced where the relay
        // knows the extension; one that does not decides for itself.
        // eslint-disable-next-line no-control-regex
        const utf8 = /[^\x00-\x7F]/.test(from + to) && ehlo.some((l) => /^250[ -]SMTPUTF8\b/i.test(l));
        conn.write(`MAIL FROM:<${from}>${utf8 ? ' SMTPUTF8' : ''}`);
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
      };

      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          talk(),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error(`The conversation with SMTP server ${cfg.host} took longer than ${totalMs / 1000} s`)), totalMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
        over = true;
        for (const socket of opened) socket.destroy();
      }
    },
  };
}
