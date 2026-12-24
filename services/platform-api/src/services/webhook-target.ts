import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Agent, request } from 'undici';
import { AppError, ValidationError, outboundHeaders, refuseBlockedPort, refuseEncoded } from '@saas-stack/shared';

/**
 * Where an app's GDPR webhook may be sent, and how it is reached.
 *
 * The URLs are written by whoever holds an app's key, and the platform calls
 * them from INSIDE the stack's network with a signed body — which makes them
 * the one place an outsider can make the platform connect somewhere of their
 * choosing (SSRF, audit F-06). Four things close that, and a fifth
 * bounds what its answer can do:
 *
 *   1. The hostname must not be internal by name, and every address it
 *      resolves to must be public — loopback, RFC 1918, link-local (the cloud
 *      metadata address lives there), CGNAT, ULA and the IPv4-mapped and
 *      NAT64 spellings of all of them are refused.
 *   2. The connection goes to the ADDRESS that was checked. `fetch` resolves
 *      the name again when it connects, and a name that answered a public
 *      address to the check and a private one to the connect — DNS rebinding
 *      — would pass. The socket is therefore opened with a lookup that only
 *      knows the vetted addresses; TLS still verifies the certificate against
 *      the hostname, because SNI and the URL are unchanged.
 *   3. Redirects are not followed. A 307 from the app's URL to
 *      http://auth-gateway:3000/ would otherwise be followed with the signed
 *      body, and the export path would return what came back.
 *   4. The port is not one that belongs to another protocol, such as mail.
 *   5. The answer is read as it was sent: no decoder runs over it, and where
 *      its content matters a compressed one is refused. What is read of it has
 *      a limit.
 *
 * `allowPrivate` is the local testbed's escape hatch (GDPR_WEBHOOK_ALLOW_PRIVATE):
 * every *.localtest.me name resolves to 127.0.0.1, so a laptop stack could
 * never place a real webhook call without it. The pin and the redirect
 * refusal apply either way.
 */

export interface WebhookTarget {
  url: URL;
  /** The addresses the hostname resolved to at check time; the only ones the socket may reach. */
  addresses: Array<{ address: string; family: 4 | 6 }>;
}

export class WebhookRedirectError extends AppError {
  constructor(label: string, status: number, location: string | null) {
    super(
      `${label} answered ${status} with a redirect${location ? ` to ${location}` : ''}; the platform does not follow ` +
        'redirects on a signed webhook. Point the URL at the endpoint itself.',
      502,
      'GDPR_WEBHOOK_REDIRECT',
    );
    this.name = 'WebhookRedirectError';
  }
}

export { isPrivateAddress } from '@saas-stack/shared';
import { isPrivateAddress } from '@saas-stack/shared';

/**
 * Validate a webhook URL and resolve it ONCE. The addresses come back so
 * that the connection can be pinned to them.
 */
export async function resolveWebhookTarget(
  rawUrl: string,
  label: string,
  options: { allowPrivate: boolean },
): Promise<WebhookTarget> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new ValidationError(`${label} is not a valid URL`);
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ValidationError(`${label} must use http(s)`);
  }
  if (url.username || url.password) {
    throw new ValidationError(`${label} must not carry credentials`);
  }
  refuseBlockedPort(url, label);

  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!options.allowPrivate) {
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.arpa')) {
      throw new ValidationError(`${label} points at a disallowed host`);
    }
  }

  let addresses: Array<{ address: string; family: 4 | 6 }>;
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

  return { url, addresses };
}

export interface WebhookResponse {
  status: number;
  ok: boolean;
  body: string;
}

/** What is read of a confirmation: its status counts, and the start of the body is for the log. */
const CONFIRMATION_BYTES = 64 * 1024;

/**
 * POST to a resolved target, connected to the vetted addresses only, with no
 * redirect followed and no decoder run. The response body is read here, before the agent that
 * carried it is closed.
 */
export async function callWebhook(
  target: WebhookTarget,
  label: string,
  init: {
    headers: Record<string, string>;
    body: string;
    timeoutMs: number;
    /** The answer is needed in full, up to this many bytes; a larger one fails. Unset: only its start is read. */
    wholeUpTo?: number;
  },
): Promise<WebhookResponse> {
  const vetted = target.addresses;
  // Node's `net.connect` calls `lookup(hostname, options, callback)` and,
  // with autoSelectFamily, asks for `all` — both shapes are answered from the
  // list that was checked, so no name is ever resolved a second time.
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

  const agent = new Agent({
    connect: {
      lookup: lookupPinned as unknown as import('node:net').LookupFunction,
      timeout: init.timeoutMs,
    },
  });
  try {
    const res = await request(target.url, {
      method: 'POST',
      headers: outboundHeaders(init.headers),
      body: init.body,
      dispatcher: agent,
      signal: AbortSignal.timeout(init.timeoutMs),
    });
    const status = res.statusCode;
    if (status >= 300 && status < 400) {
      throw new WebhookRedirectError(label, status, [res.headers.location ?? null].flat()[0]);
    }
    const ok = status >= 200 && status < 300;
    try {
      refuseEncoded(label, res.headers, 'GDPR_WEBHOOK_ENCODED');
    } catch (err) {
      // A confirmation is its status. Its body would only have gone to the log.
      if (init.wholeUpTo === undefined) return { status, ok, body: '' };
      throw err;
    }
    const limit = init.wholeUpTo ?? CONFIRMATION_BYTES;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of res.body as AsyncIterable<Buffer>) {
      chunks.push(chunk);
      size += chunk.byteLength;
      if (size <= limit) continue;
      if (init.wholeUpTo !== undefined) {
        throw new AppError(`${label} answered with more than ${limit} bytes`, 502, 'GDPR_WEBHOOK_TOO_LARGE');
      }
      break;
    }
    const body = Buffer.concat(chunks).subarray(0, limit).toString('utf8');
    return { status, ok, body };
  } finally {
    // Not close(): that waits for the end of an answer refused halfway.
    await agent.destroy();
  }
}
