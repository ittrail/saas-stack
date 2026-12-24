import { createHash } from 'node:crypto';
import type { Logger } from '@saas-stack/shared';

/**
 * Which OAuth Client ID Metadata Documents may sign in (docs/mcp.md, "Client
 * ID Metadata Documents").
 *
 * With CIMD a client's `client_id` is the https URL of a document that
 * describes it, and Keycloak fetches that document when the client first asks
 * for an authorization. Two things about Keycloak's side of it (26.8, an
 * experimental feature) decide what this file does:
 *
 *   1. Its policy trusts HOSTS, not documents, and it keeps a client row for
 *      every URL it ever accepted, for good (keycloak/keycloak#50532). On a
 *      host that serves the same document at many paths, anyone could fill
 *      the realm with rows.
 *   2. It creates the row on an unauthenticated GET, before a login page.
 *
 * So the exact URLs are listed here, and a request for any other document on
 * the same hosts never reaches Keycloak: Traefik asks the gateway about every
 * request to the realm's authorization endpoint, and the gateway decides with
 * `checkAuthorizationRequest`. The list also bounds the server-side fetch: the
 * only addresses Keycloak is ever sent to are the ones written down here.
 */

/**
 * The documents of the MCP clients the stack knows, as their vendors publish
 * them (checked 2026-12-22):
 *
 *   - Claude on the web, desktop and mobile, and its variant with a key of its
 *     own, for servers that offer `private_key_jwt`
 *     (https://claude.com/docs/connectors/building/authentication);
 *   - Claude Code (the same page);
 *   - ChatGPT (https://developers.openai.com/apps-sdk/build/auth). It names
 *     this one, stable document only to a server that returns `iss` with
 *     every authorization response (RFC 9207), as this stack does; to any
 *     other it names one document per connector;
 *   - Codex, with one stable document under the same condition as ChatGPT
 *     (openai/codex, `rmcp-client/src/oauth_client_registration.rs`);
 *   - VS Code (`authClientIdMetadataUrl` in the product.json it ships) and its
 *     Insiders build;
 *   - Zed (zed-industries/zed, `context_server/src/oauth.rs`);
 *   - OpenCode (anomalyco/opencode, `core/src/mcp/oauth.ts`).
 *
 * A client that supports CIMD stops registering dynamically as soon as the
 * server offers CIMD, so one that is missing here cannot sign in at all until
 * it is added: MCP_CIMD_CLIENT_IDS, or this list. That is why the native
 * clients are on it, which could register before.
 */
export const MCP_CIMD_DEFAULT_CLIENT_IDS: readonly string[] = [
  'https://claude.ai/oauth/mcp-oauth-client-metadata',
  'https://claude.ai/oauth/mcp-oauth-client-metadata/confidential_client',
  'https://claude.ai/oauth/claude-code-client-metadata',
  'https://chatgpt.com/oauth/client.json',
  'https://chatgpt.com/oauth/codex/client.json',
  'https://vscode.dev/oauth/client-metadata.json',
  'https://insiders.vscode.dev/oauth/client-metadata.json',
  'https://zed.dev/oauth/client-metadata.json',
  'https://opencode.ai/oauth/opencode/client.json',
];

/**
 * The hosts the URIs INSIDE a listed document may name — redirects, logo,
 * terms, keys — beside the document's own: Keycloak refuses a document that
 * names any other. Whole vendor domains, because a vendor that moves its logo
 * to another of its hosts must not lock its users out.
 */
export const MCP_CIMD_DOCUMENT_HOSTS: readonly string[] = [
  'localhost',
  '127.0.0.1',
  '*.claude.ai',
  '*.claude.com',
  '*.anthropic.com',
  '*.chatgpt.com',
  '*.openai.com',
  '*.oaistatic.com',
  '*.vscode.dev',
  '*.visualstudio.com',
  '*.zed.dev',
  '*.opencode.ai',
];

export interface CimdClients {
  /**
   * `MCP_CIMD_ENABLED`, until `CimdWatch` has to take it back. Off, no document
   * is accepted, listed or not. Everything that holds this object reads it
   * anew, so switching it off counts everywhere at once.
   */
  enabled: boolean;
  /** Every accepted `client_id`, to be compared as a string and nothing else. */
  ids: ReadonlySet<string>;
  /** The hosts of `ids`: what Keycloak's own policy is given. */
  hosts: readonly string[];
}

export function cimdClients(enabled: boolean, extraIds: readonly string[]): CimdClients {
  const ids = new Set([...MCP_CIMD_DEFAULT_CLIENT_IDS, ...extraIds]);
  return { enabled, ids, hosts: [...new Set([...ids].map((id) => new URL(id).hostname))] };
}

/**
 * Why a URL cannot be listed, or null when it can.
 *
 * What is listed is compared as a string, so it has to be spelled the one way
 * Keycloak accepts: https, a public host name in lower case, a path, and
 * nothing else — no port, query, fragment, credentials, dot segment or escape.
 */
export function cimdClientIdProblem(id: string): string | null {
  const match = /^https:\/\/([a-z0-9.-]+)(\/[A-Za-z0-9._~/-]*)$/.exec(id);
  if (!match) return 'is not a plain https URL with a host in lower case and a path';
  const [, host, path] = match;
  if (path === '/') return 'has no path';
  if (path.split('/').some((segment) => segment === '.' || segment === '..')) return 'has a dot segment';
  if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(host)) return 'names no public host';
  return null;
}

/**
 * The operator's own entries that can be used; the others are named in the log
 * and left out. Not a reason to stop: every sign-in to Keycloak waits for this
 * service, and one mistyped entry must not end them all.
 */
export function usableClientIds(ids: readonly string[], logger: Logger): string[] {
  return ids.filter((id) => {
    const problem = cimdClientIdProblem(id);
    if (problem) logger.error({ entry: id }, `MCP_CIMD_CLIENT_IDS: an entry is left out, because it ${problem}`);
    return problem === null;
  });
}

/**
 * - `pass`: no client metadata document is involved; Keycloak decides alone.
 * - `listed`: the one client asked for is a listed document.
 * - `refused`: a document that is not listed, or one asked for in a way no
 *   client asks.
 * - `malformed`: no request a client writes; what it asks for is not guessed at.
 */
export type AuthorizationVerdict =
  | { verdict: 'pass' }
  | { verdict: 'listed'; clientId: string; params: URLSearchParams }
  | { verdict: 'refused'; reason: string }
  | { verdict: 'malformed'; reason: string };

const PLAIN_FORM = /^application\/x-www-form-urlencoded\s*(?:;\s*charset="?utf-8"?\s*)?$/i;

/**
 * One `name=value` of a query as clients write it: a name of ordinary
 * characters, then printable ASCII without `;` and `#`, every `%` with its two
 * digits. An empty one, as in `a=1&&b=2`, is skipped here and by Keycloak.
 */
const PLAIN_PARAMETER = /^([A-Za-z0-9._~-]+)(?:=(?:%[0-9A-Fa-f]{2}|(?![%;#])[!-~])*)?$/;

/** The one parameter OAuth lets a client repeat (RFC 8707). */
const REPEATABLE = 'resource';

/**
 * What is wrong with the raw parameters of an authorization request, or null
 * when they are written the way every client writes them.
 *
 * KEYCLOAK DOES NOT READ A QUERY THE WAY THIS SERVICE DOES. Its parser drops
 * equals signs in front of a name, splits at `;`, stops at `#` and at some
 * thousandth parameter, and compares names without regard to case, so
 * `?=client_id=...` names a client there and none here. A list of such
 * spellings is never complete. This says what a query may look like instead,
 * and in that form there is one way to read it.
 *
 * `raws` are the query and the posted form. Between them they name exactly one
 * client, which Keycloak insists on anyway, and nothing twice, which OAuth
 * forbids (RFC 6749, section 3.1).
 */
function malformedParameters(raws: readonly string[]): string | null {
  const seen = new Set<string>();
  let clients = 0;
  for (const raw of raws) {
    for (const segment of raw.split('&')) {
      if (segment === '') continue;
      const name = PLAIN_PARAMETER.exec(segment)?.[1];
      if (name === undefined) return 'the parameters are not plain name=value pairs';
      if (name === 'client_id') clients += 1;
      const key = name.toLowerCase();
      if (seen.has(key) && key !== REPEATABLE) return 'a parameter is given more than once';
      seen.add(key);
    }
  }
  return clients === 1 ? null : 'client_id is missing';
}

/**
 * Judge a request on its way to Keycloak's authorization endpoint.
 *
 * On the raw query, every parameter of it: a proxy's own query matcher drops
 * what it cannot parse, so a rule in one could be told another client than
 * Keycloak sees.
 *
 * A posted form counts like the query, and only one that Keycloak decodes the
 * same way: it honours the character set a form names, and in another one the
 * same bytes can spell another client_id.
 *
 * Refusing a document covers the listed hosts only. An operator may have
 * clients of their own whose id is a URL on another host, and Keycloak's policy
 * does not know those hosts, so it never fetches anything for them.
 */
export function checkAuthorizationRequest(
  clients: CimdClients,
  request: { method: string; uri: string; body?: string; contentType?: string },
): AuthorizationVerdict {
  const body = request.body ?? '';
  if (body && !PLAIN_FORM.test(request.contentType ?? '')) {
    return { verdict: 'malformed', reason: 'the posted request is no plain form' };
  }
  const at = request.uri.indexOf('?');
  const query = at === -1 ? '' : request.uri.slice(at + 1);
  const problem = malformedParameters([query, body]);
  if (problem) return { verdict: 'malformed', reason: problem };

  const params = new URLSearchParams(query);
  const clientId = params.get('client_id') ?? new URLSearchParams(body).get('client_id') ?? '';
  if (namesNoDocument(clients, clientId)) return { verdict: 'pass' };
  // A form would have to be judged, sent through the consent gate and posted
  // again; no MCP client opens a browser on one.
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return { verdict: 'refused', reason: 'a client metadata document in a posted authorization request' };
  }
  if (!clients.enabled) return { verdict: 'refused', reason: 'client metadata documents are switched off' };
  if (!clients.ids.has(clientId)) return { verdict: 'refused', reason: 'a client metadata document that is not listed' };
  return { verdict: 'listed', clientId, params };
}

/** Whether Keycloak would certainly not take this id for a document on a listed host. */
function namesNoDocument(clients: CimdClients, clientId: string): boolean {
  if (!/https:/i.test(clientId)) return true;
  const authority = /^https:\/\/([a-z0-9.-]+)(?::\d{1,5})?(?:[/?#]|$)/i.exec(clientId);
  return authority !== null && !clients.hosts.includes(authority[1].toLowerCase());
}

/** Is this the id of a client that signs in by a metadata document, listed or not? */
export function isDocumentClientId(clientId: string): boolean {
  return /^https:\/\//i.test(clientId);
}

/** How long a pass is good for: the redirect to Keycloak, or a person on the account selector. */
export const GATE_PASS_SECONDS = 600;

/**
 * The Redis key under which the consent gate notes that it let exactly this
 * request through. Named by what is asked for, so nothing has to be added to
 * the client's own parameters, and hashed because they hold its `state`.
 */
export function gatePassKey(realm: string, params: URLSearchParams): string {
  const asked = [...params].map(([key, value]) => JSON.stringify([key, value])).sort();
  return `gate-pass:${createHash('sha256').update(JSON.stringify([realm, asked])).digest('hex')}`;
}
