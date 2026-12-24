import { lookup } from 'node:dns/promises';
import { isIP, type LookupFunction } from 'node:net';
import { Agent, request, type Dispatcher } from 'undici';
import { AppError, ValidationError } from './errors.js';

/**
 * EVERY CALL THE STACK MAKES TO AN ADDRESS SOMEBODY ELSE WROTE.
 *
 * An app declares URLs — its GDPR webhooks, its entitlement webhook, the
 * documents its terms are made of — and the stack calls them from INSIDE its
 * own network. That makes each one a way to point the stack at its own
 * database or the cloud metadata service (SSRF). The rules, moved here from
 * platform-api's GDPR webhooks so paygate's calls keep them too:
 *
 *   1. the hostname must not be internal by name, and every address it
 *      resolves to must be public — loopback, RFC 1918, link-local, CGNAT,
 *      ULA, multicast and every IPv6 spelling of an IPv4 one are refused;
 *   2. the socket goes to the ADDRESS that was checked (no second lookup that
 *      DNS rebinding could answer differently); TLS still verifies the name;
 *   3. a redirect is never followed;
 *   4. the port is not one that belongs to another protocol (`refuseBlockedPort`);
 *   5. the answer is read as it was sent. `fetch` runs the decoders the answer's
 *      own Content-Encoding names; `request` runs none, and a compressed answer
 *      is refused (`refuseEncoded`).
 *
 * `allowPrivate` is the laptop stack's escape hatch only.
 */

export interface OutboundTarget {
  url: URL;
  /** The addresses the hostname resolved to at check time; the only ones the socket may reach. */
  addresses: Array<{ address: string; family: 4 | 6 }>;
}

export class OutboundRedirectError extends AppError {
  constructor(label: string, status: number, location: string | null) {
    super(
      `${label} answered ${status} with a redirect${location ? ` to ${location}` : ''}; redirects are not followed. Point the URL at the resource itself.`,
      502,
      'OUTBOUND_REDIRECT',
    );
    this.name = 'OutboundRedirectError';
  }
}

/** The answer came compressed, although the request asked for `identity`. */
export class OutboundEncodedError extends AppError {
  constructor(label: string, encoding: string, code = 'OUTBOUND_ENCODED') {
    super(
      `${label} answered with a compressed body (Content-Encoding: ${encoding.slice(0, 40)}) although the request says ` +
        'Accept-Encoding: identity. Send the answer uncompressed.',
      502,
      code,
    );
    this.name = 'OutboundEncodedError';
  }
}

/** The headers every outbound request carries unless the caller sets its own. */
const OUTBOUND_HEADERS = { accept: '*/*', 'accept-encoding': 'identity', 'user-agent': 'undici' };

/** The caller's headers as they are spelled, and the defaults it does not name in any spelling. */
export function outboundHeaders(own: Record<string, string> = {}): Record<string, string> {
  const named = new Set(Object.keys(own).map((name) => name.toLowerCase()));
  return { ...Object.fromEntries(Object.entries(OUTBOUND_HEADERS).filter(([name]) => !named.has(name))), ...own };
}

/** Throws when the answer's headers say that its body is encoded in any way. */
export function refuseEncoded(label: string, headers: Dispatcher.ResponseData['headers'], code?: string): void {
  const encoding = String(headers['content-encoding'] ?? '').trim();
  if (encoding && encoding.toLowerCase() !== 'identity') throw new OutboundEncodedError(label, encoding, code);
}

function isPrivateIPv4(ip: string): boolean {
  const o = ip.split('.').map(Number);
  if (o.length !== 4 || o.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  return (
    o[0] === 0 ||
    o[0] === 10 ||
    o[0] === 127 ||
    (o[0] === 100 && o[1] >= 64 && o[1] <= 127) || // CGNAT
    (o[0] === 169 && o[1] === 254) || // link-local, incl. cloud metadata
    (o[0] === 172 && o[1] >= 16 && o[1] <= 31) ||
    (o[0] === 192 && o[1] === 168) ||
    (o[0] === 192 && o[1] === 0 && o[2] === 0) || // IETF protocol assignments
    (o[0] === 198 && (o[1] === 18 || o[1] === 19)) || // benchmarking
    o[0] >= 224 // multicast + reserved + broadcast
  );
}

/** The eight 16-bit groups of an IPv6 address, or null when it is not one. */
function ipv6Groups(ip: string): number[] | null {
  let text = ip.replace(/^\[|\]$/g, '');
  const zone = text.indexOf('%');
  if (zone !== -1) text = text.slice(0, zone);
  // An embedded dotted quad (::ffff:127.0.0.1) becomes its two hex groups.
  const dotted = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const o = dotted[2].split('.').map(Number);
    if (o.length !== 4 || o.some((n) => n > 255)) return null;
    text = `${dotted[1]}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string) => (part === '' ? [] : part.split(':').map((g) => parseInt(g, 16)));
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  if ([...head, ...tail].some((g) => Number.isNaN(g) || g < 0 || g > 0xffff)) return null;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

function ipv4FromGroups(hi: number, lo: number): string {
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

/** Loopback, private, link-local, CGNAT, ULA — in IPv4, IPv6 and every IPv6 spelling of an IPv4 address. */
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) return isPrivateIPv4(ip);
  const g = ipv6Groups(ip);
  if (!g) return true; // not an address at all: never connect to it
  const zeroThrough = (n: number) => g.slice(0, n).every((x) => x === 0);
  if (zeroThrough(8)) return true; // ::
  if (zeroThrough(7) && g[7] === 1) return true; // ::1
  if (zeroThrough(5) && g[5] === 0xffff) return isPrivateIPv4(ipv4FromGroups(g[6], g[7])); // ::ffff:a.b.c.d, hex or dotted
  if (zeroThrough(6)) return isPrivateIPv4(ipv4FromGroups(g[6], g[7])); // ::a.b.c.d (deprecated compatible form)
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return isPrivateIPv4(ipv4FromGroups(g[6], g[7])); // NAT64 64:ff9b::/96
  }
  if (g[0] === 0x2002) return isPrivateIPv4(ipv4FromGroups(g[1], g[2])); // 6to4
  if ((g[0] & 0xffc0) === 0xfe80) return true; // link-local
  if ((g[0] & 0xfe00) === 0xfc00) return true; // unique local
  if ((g[0] & 0xff00) === 0xff00) return true; // multicast
  return false;
}

/**
 * The ports `fetch` never connects to: mail, shells, chat and the like, where an
 * HTTP request would be read as something else (https://fetch.spec.whatwg.org/#port-blocking).
 * `request` has no such list, so the stack brings the same one.
 */
const BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111,
  113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548,
  554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665,
  6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

/** Throws when the URL names a port that is no web server's. */
export function refuseBlockedPort(url: URL, label: string): void {
  if (BLOCKED_PORTS.has(Number(url.port))) {
    throw new ValidationError(`${label} uses port ${url.port}, which belongs to another protocol than HTTP`);
  }
}

/**
 * The addresses of a host, looked up ONCE, so that the connection can be
 * pinned to them. Unless `allowPrivate`, a host that is internal by name or
 * has an address that is not public is refused.
 */
export async function resolveHost(
  hostname: string,
  label: string,
  options: { allowPrivate: boolean },
): Promise<OutboundTarget['addresses']> {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!options.allowPrivate) {
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.arpa')) {
      throw new ValidationError(`${label} points at a disallowed host`);
    }
  }
  let addresses: OutboundTarget['addresses'];
  const literal = isIP(host);
  if (literal) {
    addresses = [{ address: host, family: literal as 4 | 6 }];
  } else {
    try {
      const found = await lookup(host, { all: true, verbatim: true });
      addresses = found.map((a) => ({ address: a.address, family: a.family as 4 | 6 }));
    } catch {
      throw new ValidationError(`${label} hostname does not resolve`);
    }
    if (addresses.length === 0) throw new ValidationError(`${label} hostname does not resolve`);
  }
  if (!options.allowPrivate) {
    for (const { address } of addresses) {
      if (isPrivateAddress(address)) {
        throw new ValidationError(`${label} resolves to a disallowed (private) address`);
      }
    }
  }
  return addresses;
}

/** A `lookup` for a socket that knows the vetted addresses and asks nobody. */
export function pinnedLookup(vetted: OutboundTarget['addresses']): LookupFunction {
  const lookupPinned = (
    _hostname: string,
    opts: { all?: boolean; family?: number } | undefined,
    callback: (...args: unknown[]) => void,
  ) => {
    const wanted = opts?.family && opts.family !== 0 ? vetted.filter((a) => a.family === opts.family) : vetted;
    const list = wanted.length > 0 ? wanted : vetted;
    if (opts?.all) callback(null, list.map((a) => ({ address: a.address, family: a.family })));
    else callback(null, list[0].address, list[0].family);
  };
  return lookupPinned as unknown as LookupFunction;
}

/** Validate a URL and resolve it ONCE; the addresses come back so the connection can be pinned to them. */
export async function resolveOutboundTarget(
  rawUrl: string,
  label: string,
  options: { allowPrivate: boolean; httpsOnly?: boolean },
): Promise<OutboundTarget> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new ValidationError(`${label} is not a valid URL`);
  }
  if (url.protocol !== 'https:' && (options.httpsOnly || url.protocol !== 'http:')) {
    throw new ValidationError(`${label} must use ${options.httpsOnly ? 'https' : 'http(s)'}`);
  }
  if (url.username || url.password) {
    throw new ValidationError(`${label} must not carry credentials`);
  }
  refuseBlockedPort(url, label);
  return { url, addresses: await resolveHost(url.hostname, label, options) };
}

export interface OutboundResponse {
  status: number;
  ok: boolean;
  contentType: string | null;
  body: Buffer;
}

/** The first value of a response header, or null. */
function header(headers: Dispatcher.ResponseData['headers'], name: string): string | null {
  const value = headers[name];
  return (Array.isArray(value) ? value[0] : value) ?? null;
}

/**
 * One request to a resolved target, connected to the vetted addresses only,
 * no redirect followed, no decoder run, the body read up to `maxBytes` (a
 * larger one fails).
 */
export async function outboundRequest(
  target: OutboundTarget,
  label: string,
  init: { method?: Dispatcher.HttpMethod; headers?: Record<string, string>; body?: string; timeoutMs: number; maxBytes?: number },
): Promise<OutboundResponse> {
  const agent = new Agent({
    connect: { lookup: pinnedLookup(target.addresses), timeout: init.timeoutMs },
  });
  try {
    const res = await request(target.url, {
      method: init.method ?? 'GET',
      headers: outboundHeaders(init.headers),
      body: init.body,
      dispatcher: agent,
      signal: AbortSignal.timeout(init.timeoutMs),
    });
    const status = res.statusCode;
    if (status >= 300 && status < 400) {
      throw new OutboundRedirectError(label, status, header(res.headers, 'location'));
    }
    refuseEncoded(label, res.headers);
    const max = init.maxBytes ?? 10 * 1024 * 1024;
    const declared = Number(header(res.headers, 'content-length') ?? '0');
    if (declared > max) throw new AppError(`${label} is larger than ${max} bytes`, 502, 'OUTBOUND_TOO_LARGE');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of res.body as AsyncIterable<Buffer>) {
      size += chunk.byteLength;
      if (size > max) throw new AppError(`${label} is larger than ${max} bytes`, 502, 'OUTBOUND_TOO_LARGE');
      chunks.push(chunk);
    }
    return { status, ok: status >= 200 && status < 300, contentType: header(res.headers, 'content-type'), body: Buffer.concat(chunks) };
  } finally {
    // Not close(): that waits for the end of an answer refused halfway.
    await agent.destroy();
  }
}
