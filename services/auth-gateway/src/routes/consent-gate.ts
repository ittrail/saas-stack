import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type {
  AuthProvider,
  ConsentDecision,
  ConsentDocument,
  RedisClient,
  ThemeConfig,
} from '@saas-stack/shared';
import {
  appMcpNames,
  consentFormValue,
  mcpClaimants,
  mcpResourceOwner,
  mcpScopeOwner,
  resolveLegalUrls,
} from '@saas-stack/shared';
import { pathSegment } from '../http/path-segment.js';
import type { AuthGatewayConfig } from '../config.js';
import { appSignIn } from '../services/app-sign-ins.js';
import type { ConsentStore } from '../services/consent-store.js';
import {
  GATE_PASS_SECONDS,
  checkAuthorizationRequest,
  gatePassKey,
  isDocumentClientId,
  type CimdClients,
} from '../services/cimd-clients.js';
import { markDcrClientActive } from '../services/dcr-janitor.js';
import { renderAccountSelector, resolveLocale } from '../templates/account-selector.js';
import {
  renderConsentDeclined,
  renderConsentError,
  renderConsentGate,
  t as gateText,
} from '../templates/consent-gate.js';

/**
 * The consent gate, as a state machine over Keycloak's authorization endpoint.
 *
 * The gateway already stood between an app and Keycloak here — the account
 * selector parks the original query in Redis, probes Keycloak with
 * `prompt=none` on its own public client, and sends the browser on with the
 * original parameters once its page is done. The gate is the same machine with
 * one more station on it, and the account selector now runs inside it rather
 * than beside it.
 *
 * The shape of a sign-in, in the worst case (a brand-new user):
 *
 *   /auth ──▶ probe (prompt=none)          "is anybody signed in?"     no
 *         ──▶ Keycloak login, UNDER THE APP'S OWN CLIENT, returning here
 *         ──▶ probe again                                              yes: sub
 *         ──▶ the gate page, or straight on if nothing is outstanding
 *         ──▶ Keycloak with the ORIGINAL parameters ──▶ the app's own callback
 *
 * and in the common one (a signed-in user with nothing outstanding) it is the
 * two hops the account selector already cost. The extra hops are paid only on
 * a sign-in that was going to show a login form anyway.
 *
 * TWO THINGS THAT LOOK LIKE MISTAKES AND ARE NOT:
 *
 *   1. The authorization code Keycloak delivers to `/api/v1/_gate/return` is
 *      DISCARDED. It is issued for the app's confidential client, whose secret
 *      this gateway does not hold, and redeeming it would consume the code the
 *      app is waiting for. The gateway learns who signed in from its own probe
 *      instead, and the app is given a FRESH code by the final hop — which is
 *      also why a user who spends four minutes reading the terms does not come
 *      back to an expired code.
 *   2. The login hop runs under the APP'S client rather than the gateway's own
 *      public one, even though the gateway's would need no redirect-URI
 *      registration. The stack's login theme brands itself from
 *      `client.clientId`; under the gateway's client every user would see the
 *      wrong product's logo on the page where they type their password.
 */

const SESSION_CHECK_CLIENT_ID = 'auth-gateway-session-check';

/**
 * How long a parked flow lives, refreshed at every step.
 *
 * It has to outlast Keycloak's own login form, not just the reading of two
 * documents. The realm keeps a login alive for `accessCodeLifespanLogin`
 * (30 minutes by default) and, when that runs out, RESTARTS it from the
 * original request -- same redirect URI, same `state`. At 15 minutes a person
 * who took twenty to find their password came back to a flow that no longer
 * existed. An hour covers the realm's default twice over; beyond it, a login
 * that returns to a dead flow starts the sign-in again at the app
 * (`deadFlow`, docs/authentication.md).
 */
const FLOW_TTL = 3600;

/**
 * A sign-in the gate restarted at the app, for the next probe of that app in
 * this browser: its "continue as you, or somebody else?" is pointless to a
 * person who typed their password seconds ago, so it is skipped once.
 */
const RESUME_COOKIE_PREFIX = 'sg_resume_';
const RESUME_TTL = 300;

/**
 * What a `state` names: `<flowId>`, or on the login hop `<flowId>.<appId>`
 * (and `.mcp` for an MCP flow).
 *
 * The login hop is the one a person can sit on for as long as they like, and
 * the flow may be gone by the time Keycloak hands it back. The app id is what
 * lets the gate send them somewhere useful then. It is a hint and nothing
 * more: it is read only to look a registered app up by id, never to decide
 * anything about the flow, which is still found by its id and bound by its
 * cookie. App ids have no dots (`[a-z0-9-]`), so the split is unambiguous.
 */
interface FlowRef {
  flowId: string;
  appId?: string;
  mcp: boolean;
}

function parseFlowRef(value: string | undefined): FlowRef | null {
  if (!value) return null;
  const [flowId, appId, kind, ...rest] = value.split('.');
  if (!/^[0-9a-f-]{36}$/i.test(flowId) || rest.length > 0) return null;
  if (appId === undefined) return { flowId, mcp: false };
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(appId) || (kind !== undefined && kind !== 'mcp')) {
    return { flowId, mcp: false };
  }
  return { flowId, appId, mcp: kind === 'mcp' };
}

function loginState(flowId: string, flow: { appId: string; mcp?: boolean }): string {
  return `${flowId}.${flow.appId}${flow.mcp ? '.mcp' : ''}`;
}

/** The app id the admin portal signs in under -- a platform surface, deliberately no registered app. */
const PORTAL_APP_ID = 'admin-portal';

/** The stack's own colours, for any page that has no app's. */
const STACK_THEME: ThemeConfig = { primaryColor: '#ffffff', backgroundColor: '#1b1f22' };

/** An absolute http(s) URL, or nothing; the registration validated it once already. */
function httpUrl(value: unknown): string | undefined {
  return typeof value === 'string' && /^https?:\/\/[^\s/?#]+/i.test(value) ? value : undefined;
}

/** An app's domain as a link: a bare host becomes its https root. */
function domainHome(domain: unknown): string | undefined {
  if (typeof domain !== 'string' || domain === '') return undefined;
  if (/^https?:\/\//i.test(domain)) return httpUrl(domain);
  return /^[a-z0-9.-]+(?::\d+)?$/i.test(domain) ? `https://${domain}/` : undefined;
}

/**
 * THE FLOW IS BOUND TO THE BROWSER THAT STARTED IT (audit F-08).
 *
 * The flow id is a random UUID, but it travels in URLs — `?flow=`, the
 * `state` of every Keycloak hop — and a URL is a bearer secret only until it
 * is in a history, a screenshot, a proxy log or a Referer. Anyone holding a
 * flow id could record an acceptance in the victim's name, with their own IP
 * and user agent as the evidence, or post a decline and end every SSO session
 * the victim has. So the flow carries a second secret that never leaves the
 * browser: a cookie set at `/auth`, scoped to the gate's own paths, that
 * every later step has to present. The POST additionally carries a token
 * derived from it, so a form is only ever accepted from the page the gateway
 * rendered.
 */
const GATE_COOKIE_PREFIX = 'sg_';

function gateCookieName(flowId: string): string {
  return `${GATE_COOKIE_PREFIX}${flowId}`;
}

function readCookie(request: FastifyRequest, name: string): string | undefined {
  const header = request.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

/** The form's own token: derived from the secret, never the secret itself. */
function csrfToken(secret: string): string {
  return crypto.createHash('sha256').update(`csrf:${secret}`).digest('hex');
}

function timingSafeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/** One sign-in, parked in Redis while it goes round Keycloak. */
interface GateFlow {
  appId: string;
  realm: string;
  originalQuery: string;
  /**
   * An MCP sign-in (docs/mcp.md, "MCP sign-ins pass the consent gate"): entered at
   * `/api/v1/_mcp/realms/:realm/auth` by a dynamically registered client or
   * one that signs in by its metadata document. Its
   * login hop runs under the app's own client, its errors carry `iss`, and
   * its account switch comes back to the MCP gate. Everything else — the
   * gate, membership, `acceptNewUsers` — is the same machine.
   */
  mcp?: boolean;
  /** What the browser's cookie must equal. Random, per flow. */
  secret: string;
  /** How many times we have sent this flow to a login form. Loop fuse. */
  loginHops: number;
  /** How many times we have probed. Loop fuse. */
  probeHops: number;
  userId?: string;
  userName?: string;
  userEmail?: string;
  /**
   * The documents the gate asked about, IN THE ORDER THEY WERE SHOWN, kept so
   * the POST records exactly those and nothing the page did not carry. This is
   * also what makes the required/optional split enforceable server-side: the
   * browser does not get to say which of them it was allowed to skip.
   */
  pending?: ConsentDocument[];
}

interface Presentation {
  appName: string;
  theme: ThemeConfig;
}

/** What the gate reads of an app's platform record. */
export interface AppRecord {
  displayName?: string;
  acceptNewUsers?: boolean;
  /** Where the app starts a sign-in (OpenID Connect Core § 4); declared as `auth.initiateLoginUri`. */
  initiateLoginUri?: string;
  domain?: string;
}

export interface ConsentGateDeps {
  config: AuthGatewayConfig;
  authProvider: AuthProvider;
  redis: RedisClient;
  consent: ConsentStore | null;
  keycloakBase: string;
  keycloakPublicBase: string;
  gatewayPublicUrl: string;
  sharedRealmName?: string;
  /** Injected by the tests; the platform's own `fetch` otherwise. */
  fetch?: typeof globalThis.fetch;
  /**
   * The platform's record of an app, from the `apps` table: its registered
   * name, whether it still takes newcomers, the address where it starts a
   * sign-in of its own (`auth.initiateLoginUri`) and its domain. `null` for
   * an id that is no registered app -- the admin portal signs in as one.
   */
  appRecord?: (appId: string) => Promise<AppRecord | null>;
  /**
   * Every ACTIVE app that declared an `mcp` block: which resource it serves
   * and which scopes are its own. The MCP gate resolves the app a sign-in is
   * for from these. Throws when the list cannot be read; the gate then fails
   * closed.
   */
  mcpApps?: () => Promise<McpApp[]>;
  /** The client metadata documents that may sign in; none when not given. */
  cimdClients?: CimdClients;
}

/** An app that is an MCP server, as far as the MCP gate needs to know it. */
export interface McpApp {
  appId: string;
  resourceUrl: string;
  /** The names of the app's declared MCP scopes. */
  scopes: string[];
  /** `mcp.dcr.enabled`: the app takes MCP clients nobody set up for it. */
  openToStrangers: boolean;
}

/**
 * Where Traefik asks whether a request may go on to Keycloak's authorization
 * endpoint (deploy/compose.yaml, the `keycloak-authorize` router).
 */
export const KEYCLOAK_EDGE_PATH = '/api/v1/_edge/keycloak-auth';

/** The largest form Traefik forwards with the question (`maxBodySize`). */
const EDGE_BODY_LIMIT = 65_536;

/** How long an app's name and colours are remembered between sign-ins (audit F-25). */
const PRESENTATION_TTL_MS = 60_000;

export function gateReturnUri(gatewayPublicUrl: string): string {
  return `${gatewayPublicUrl.replace(/\/+$/, '')}/api/v1/_gate/return`;
}

/**
 * The apps an MCP sign-in can be for, from the register, oldest first: the
 * active ones that declare MCP, each with the scopes that are its own.
 *
 * A name two apps declare belongs to one of them (`mcpScopeOwner`), and so
 * does a resource. Registering refuses a second one now; a record from before
 * that must neither lead a sign-in to the wrong app's documents nor stop the
 * owner's sign-ins as "another app's scopes".
 */
export function mcpAppsFrom(
  rows: ReadonlyArray<{ appId: string; config: unknown; status: string; deletedAt: Date | null }>,
): McpApp[] {
  const claimants = mcpClaimants(rows);
  return rows.flatMap((row) => {
    const { appId, resourceUrl, scopes } = appMcpNames(row);
    if (row.status !== 'active' || row.deletedAt || resourceUrl === undefined) return [];
    if (mcpResourceOwner(claimants, resourceUrl) !== appId) return [];
    const { mcp } = row.config as { mcp: { dcr?: { enabled?: unknown } } };
    return [{
      appId,
      resourceUrl,
      scopes: scopes.filter((scope) => mcpScopeOwner(claimants, scope) === appId),
      openToStrangers: mcp.dcr?.enabled === true,
    }];
  });
}

/**
 * Which app an MCP authorization request is for.
 *
 * The `resource` parameter first — MCP clients must send it (RFC 8707) and it
 * names the app's resource server exactly — with a trailing slash ignored on
 * either side, because clients disagree about whether `…/mcp` and `…/mcp/`
 * are the same resource. Failing that, the first requested scope that is one
 * of an app's declared MCP scopes. Failing both, no app: a request that
 * names no app cannot be for an app's resource, and the caller shows its
 * error page rather than guessing.
 */
export function resolveMcpApp(apps: McpApp[], resource: string | null, scope: string | null): McpApp | null {
  const bare = (url: string) => url.replace(/\/+$/, '');
  if (resource) {
    const byResource = apps.find((app) => bare(app.resourceUrl) === bare(resource));
    if (byResource) return byResource;
  }
  for (const requested of (scope ?? '').split(/\s+/).filter(Boolean)) {
    const byScope = apps.find((app) => app.scopes.includes(requested));
    if (byScope) return byScope;
  }
  return null;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The URI with its port removed, when its host is a loopback address; null otherwise. */
function loopbackWithoutPort(uri: string): string | null {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return null;
  }
  if (!LOOPBACK_HOSTS.has(url.hostname)) return null;
  url.port = '';
  return url.toString();
}

/**
 * Does a redirect URI registered on a client admit the one a request names?
 *
 * Keycloak's own matching rules, which is what makes the gate agree with what
 * the client is really allowed: an exact match; a registered value ending in
 * `*` matched as a prefix; and a loopback redirect — `localhost`,
 * `127.0.0.1`, `[::1]` — on ANY port, because a native client (Claude Code,
 * an IDE) listens on whatever port it was given (RFC 8252 § 7.3). Scheme, host
 * and path still have to match.
 */
export function redirectUriMatches(registered: string, requested: string): boolean {
  const matches = (r: string, q: string) =>
    r === q || (r.endsWith('*') && q.startsWith(r.slice(0, -1)));
  if (matches(registered, requested)) return true;
  const r = loopbackWithoutPort(registered);
  const q = loopbackWithoutPort(requested);
  return r !== null && q !== null && matches(r, q);
}

export function consentGateRoutes(deps: ConsentGateDeps) {
  const {
    config,
    authProvider,
    redis,
    consent,
    keycloakBase,
    keycloakPublicBase,
    gatewayPublicUrl,
  } = deps;

  const sessionCheckCallback = `${gatewayPublicUrl}/api/v1/_session-check/callback`;
  const returnUri = gateReturnUri(gatewayPublicUrl);
  const consentUrl = `${gatewayPublicUrl}/api/v1/_consent`;
  const accountSelectorEnabled = config.ACCOUNT_SELECTOR_ENABLED;
  const cimd: CimdClients = deps.cimdClients ?? { enabled: false, ids: new Set(), hosts: [] };
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const appRecord = deps.appRecord ?? (async () => null);
  // A cookie marked Secure never travels over plain http, which is what a
  // laptop stack (localtest.me:8080) runs on; anything else is https.
  const secureCookies = gatewayPublicUrl.startsWith('https://');
  // The imprint and privacy links every page here carries. The admin portal
  // is served on the Keycloak hostname, so its own legal pages are the
  // default when the operator has not pointed BRAND_*_URL elsewhere.
  const legal = resolveLegalUrls(config, keycloakPublicBase);

  function keycloakAuthUrl(realm: string, params: URLSearchParams): string {
    const url = new URL(`${keycloakPublicBase}/realms/${pathSegment(realm)}/protocol/openid-connect/auth`);
    for (const [k, v] of params) url.searchParams.set(k, v);
    return url.toString();
  }

  async function loadFlow(id: string | undefined): Promise<GateFlow | null> {
    if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return null;
    try {
      const raw = await redis.get(`gate:${id}`);
      return raw ? (JSON.parse(raw) as GateFlow) : null;
    } catch {
      return null;
    }
  }

  /**
   * The flow, only if THIS browser started it.
   *
   * A flow whose cookie is missing or wrong is treated as no flow at all:
   * the same answer an expired one gets (`deadFlow`), so a holder of a leaked
   * id learns nothing about whether it was ever valid.
   */
  async function loadBoundFlow(request: FastifyRequest, id: string | undefined): Promise<GateFlow | null> {
    const flow = await loadFlow(id);
    if (!flow) return null;
    const presented = readCookie(request, gateCookieName(id!));
    if (!presented || !timingSafeEqual(presented, flow.secret)) {
      request.log.warn({ appId: flow.appId }, 'Consent flow: the request did not come from the browser that started it');
      return null;
    }
    return flow;
  }

  async function saveFlow(id: string, flow: GateFlow): Promise<void> {
    await redis.set(`gate:${id}`, JSON.stringify(flow), FLOW_TTL);
  }

  /** The cookie that binds a flow to a browser; scoped to the gate's own paths. */
  function setGateCookie(reply: FastifyReply, flowId: string, secret: string): void {
    reply.header(
      'set-cookie',
      `${gateCookieName(flowId)}=${secret}; Path=/api/v1/; Max-Age=${FLOW_TTL}; HttpOnly; SameSite=Lax${secureCookies ? '; Secure' : ''}`,
    );
  }

  /** The flow is over; the cookie goes with it. */
  function clearGateCookie(reply: FastifyReply, flowId: string): void {
    reply.header(
      'set-cookie',
      `${gateCookieName(flowId)}=; Path=/api/v1/; Max-Age=0; HttpOnly; SameSite=Lax${secureCookies ? '; Secure' : ''}`,
    );
  }

  function setResumeCookie(reply: FastifyReply, appId: string): void {
    reply.header(
      'set-cookie',
      `${RESUME_COOKIE_PREFIX}${appId}=1; Path=/api/v1/; Max-Age=${RESUME_TTL}; HttpOnly; SameSite=Lax${secureCookies ? '; Secure' : ''}`,
    );
  }

  /** Whether the gate restarted this app's sign-in in this browser; used up by asking. */
  function takeResume(request: FastifyRequest, reply: FastifyReply, appId: string): boolean {
    if (readCookie(request, `${RESUME_COOKIE_PREFIX}${appId}`) !== '1') return false;
    reply.header(
      'set-cookie',
      `${RESUME_COOKIE_PREFIX}${appId}=; Path=/api/v1/; Max-Age=0; HttpOnly; SameSite=Lax${secureCookies ? '; Secure' : ''}`,
    );
    return true;
  }

  /**
   * The app's name and colours, for every page this file renders.
   *
   * Remembered for a minute per app: the theme is read from Keycloak's admin
   * API, and reading it on every unauthenticated hit of `/auth` made that
   * endpoint a cheap way to load Keycloak (audit F-25).
   */
  const presentations = new Map<string, { at: number; value: Presentation }>();
  async function presentation(appId: string): Promise<Presentation> {
    const cached = presentations.get(appId);
    if (cached && Date.now() - cached.at < PRESENTATION_TTL_MS) return cached.value;

    // The name, in order: what the app's theme says; failing that, the name
    // the app registered under; failing that -- an id that is no registered
    // app, which is how the admin portal signs in -- the platform's own. The
    // raw id is never shown: a customer following "Manage subscription" to
    // the hosted plan page was asked to choose an account "to continue to
    // admin-portal".
    let appName = '';
    let theme: ThemeConfig = { ...STACK_THEME };
    try {
      const fetched = await authProvider.getTheme(appId);
      theme = { ...theme, ...fetched };
      if (fetched.displayName) appName = fetched.displayName;
    } catch {
      // No such client at all: the stack's own colours, not an error.
    }
    if (!appName) {
      try {
        appName = (await appRecord(appId))?.displayName ?? '';
      } catch {
        // The record is a nicety here; the platform name below always exists.
      }
    }
    if (!appName) appName = config.SHARED_REALM_DISPLAY_NAME;
    const value = { appName, theme };
    presentations.set(appId, { at: Date.now(), value });
    return value;
  }

  /**
   * The app whose name and look a flow's pages wear: its own, unless the
   * flow is a platform surface's — no app record behind it, which is how the
   * admin portal signs in — on its way to an app.
   *
   * A customer who follows an app's "Manage subscription" link to the hosted
   * plan page signs in to the portal's client, and the portal names the app
   * in that request as `referrer=<appId>-app` (admin-portal/app-referrer.js,
   * Keycloak's own convention). The login page then wears the app's look
   * (branding.ftl), and so do the selector and the consent pages here. Only a
   * registered app counts, and only the look changes: the documents asked for
   * stay the portal's own.
   */
  async function lookOf(flow: GateFlow): Promise<string> {
    if (flow.mcp) return flow.appId;
    const referred = /^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)-app$/.exec(new URLSearchParams(flow.originalQuery).get('referrer') ?? '');
    if (!referred || referred[1] === flow.appId) return flow.appId;
    try {
      if ((await appRecord(flow.appId)) !== null) return flow.appId;
      return (await appRecord(referred[1])) !== null ? referred[1] : flow.appId;
    } catch {
      return flow.appId;
    }
  }

  /** The stack's own name and colours, for a page that belongs to no app. */
  function platformPresentation(): Presentation {
    return { appName: config.SHARED_REALM_DISPLAY_NAME, theme: { ...STACK_THEME } };
  }

  /**
   * A request for a flow that is gone -- expired, or not this browser's
   * (docs/authentication.md).
   *
   * `restart` is passed by the login return alone, and only when Keycloak
   * handed back a code: somebody has just signed in, so the app they were
   * signing in to starts its sign-in again, and the probe of that new flow
   * finishes it from the session the login created. Nothing here reads or
   * touches the parked flow. The one redirect goes to the address a
   * REGISTERED app declared, looked up by id -- never to anything the request
   * names, because `/_gate/return` is in every app client's redirect URIs and
   * so also where a logout may land with a `state` of the caller's choosing.
   *
   * Everything else gets the gate's error page: themed as the app when the id
   * names a registered one, the platform's otherwise, with a way back when the
   * app has one. Never JSON -- a person reads this, in a browser, mid-sign-in.
   */
  async function deadFlow(
    request: FastifyRequest,
    reply: FastifyReply,
    ref: FlowRef | null,
    restart = false,
  ): Promise<void> {
    let record: AppRecord | null = null;
    if (ref?.appId) {
      try {
        record = await appRecord(ref.appId);
      } catch (err) {
        request.log.warn({ err, appId: ref.appId }, 'Consent flow: no app record for an expired flow');
      }
    }
    // An MCP client holds the PKCE verifier of its sign-in; only the client
    // can start one again, so the web app's address would be the wrong door.
    // The stack's own portal is no registered app and has no record to
    // declare an address in; it signs in at /auth/login on the Keycloak
    // hostname it is served from (admin-portal/server.js), the same origin
    // `legal` above already relies on.
    const startOver = ref?.mcp
      ? undefined
      : ref?.appId === PORTAL_APP_ID
        ? `${keycloakPublicBase}/auth/login`
        : httpUrl(record?.initiateLoginUri);
    if (restart && ref?.appId && startOver) {
      request.log.info({ appId: ref.appId }, 'Consent flow: a login came back to an expired flow; the sign-in starts again at the app');
      clearGateCookie(reply, ref.flowId);
      setResumeCookie(reply, ref.appId);
      reply.redirect(startOver, 303);
      return;
    }
    // Keycloak is asked for a theme only for an id with a platform record
    // behind it: a made-up id must not become a Keycloak call (audit F-25).
    const view = record && ref?.appId ? await presentation(ref.appId) : platformPresentation();
    html(
      reply,
      (nonce) => renderConsentError({
        appName: view.appName,
        theme: view.theme,
        platformName: config.SHARED_REALM_DISPLAY_NAME,
        legal,
        locale: resolveLocale(request.headers['accept-language']),
        retryUrl: startOver ?? (ref?.mcp ? undefined : domainHome(record?.domain)),
        nonce,
      }),
      400,
    );
  }

  /**
   * Send a page, with a Content-Security-Policy of its own (audit F-24).
   *
   * Helmet's CSP is off for the service, because the OIDC proxy relays
   * Keycloak's own responses. These pages are the gateway's, so they carry a
   * policy: no scripts but the ones the page renders, identified by a
   * per-response nonce made here and handed to `render`; inline styles,
   * because the theme's colours and the app's own stylesheet are inlined;
   * images from anywhere an app might host a logo; never framed.
   *
   * Deliberately NO `form-action`. Chromium enforces it on the redirect that
   * follows a form submission, and the gate's answer to its own form IS a
   * redirect — to Keycloak, or to the app's callback with access_denied — so
   * `form-action 'self'` blocked every accept and every decline in Chrome.
   * The form's action is a server-side constant on this origin regardless.
   */
  /**
   * A flow's page language: the app's `ui_locales` from the original request,
   * then the browser's. Without the first, an app that asked for German got a
   * German login screen and an English consent page whenever the browser said
   * English.
   */
  function flowLocale(request: FastifyRequest, flow: GateFlow): string {
    return resolveLocale(request.headers['accept-language'], new URLSearchParams(flow.originalQuery).get('ui_locales'));
  }

  function html(reply: FastifyReply, render: (nonce: string) => string, status = 200): void {
    const nonce = crypto.randomBytes(16).toString('base64url');
    const body = render(nonce);
    reply
      .status(status)
      .header('content-type', 'text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .header(
        'content-security-policy',
        "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; " +
          "img-src https: http: data:; style-src 'unsafe-inline'; " +
          `script-src 'nonce-${nonce}'`,
      )
      .send(body);
  }

  /**
   * Does this redirect URI actually belong to the client that asked?
   *
   * The gate is the one place in the sign-in that redirects a browser to a URL
   * taken from a query string, and Keycloak — which normally does that
   * checking — is not in the loop on the error paths. Without this the gate
   * would be an open redirect: `?redirect_uri=https://evil.example` and the
   * gateway would hand the browser over on a decline.
   *
   * And the client has to be THIS app's. In shared-realm mode every app's
   * client is in one realm, so a `client_id` naming another app's client
   * with that app's callback would otherwise end a flow for app A on app B's
   * registered URL, carrying an attacker-chosen error (audit F-22).
   *
   * Keycloak's own matching rules, which is what makes this agree with what
   * the app is really allowed — see `redirectUriMatches`.
   *
   * An MCP flow's client is a dynamically registered one, never the app's
   * own: the MCP gate refused every registered app's first-party client at
   * the door, so the client is checked for the redirect alone.
   */
  async function redirectUriIsRegistered(
    flow: GateFlow,
    clientId: string | null,
    redirectUri: string | null,
  ): Promise<boolean> {
    if (!clientId || !redirectUri) return false;
    if (!flow.mcp && clientId !== `${flow.appId}-app`) return false;
    try {
      const client = await authProvider.getClient(flow.appId, clientId);
      return (client.redirectUris ?? []).some((registered) => redirectUriMatches(registered, redirectUri));
    } catch {
      return false;
    }
  }

  /**
   * Hand the app a standard OIDC error and stop.
   *
   * This is what Keycloak itself does when a user declines its terms page, so
   * it is the behaviour every OIDC library on this stack already handles and
   * it needs no app code at all. It cannot loop: the app receives a terminal
   * error, not a redirect back into the flow.
   *
   * When the redirect URI does not check out there is nowhere safe to send
   * them, so they get the page instead. A decline must never end on a blank
   * screen, and it must never end at an attacker's URL either.
   */
  async function errorToApp(
    request: FastifyRequest,
    reply: FastifyReply,
    flow: GateFlow,
    error: string,
    description: string,
    kind: 'declined' | 'error' = 'error',
  ): Promise<void> {
    const params = new URLSearchParams(flow.originalQuery);
    const redirectUri = params.get('redirect_uri');
    const clientId = params.get('client_id');

    if (await redirectUriIsRegistered(flow, clientId, redirectUri)) {
      const url = new URL(redirectUri!);
      url.searchParams.set('error', error);
      url.searchParams.set('error_description', description);
      const state = params.get('state');
      if (state) url.searchParams.set('state', state);
      // An MCP client checks the issuer of every authorization response it
      // gets (RFC 9207) — Keycloak's own responses carry it, so the gate's
      // must too, or a strict client reads a decline as an attack.
      if (flow.mcp) url.searchParams.set('iss', `${keycloakPublicBase}/realms/${flow.realm}`);
      reply.redirect(url.toString(), 302);
      return;
    }

    const locale = flowLocale(request, flow);
    const view = await presentation(await lookOf(flow));
    const data = {
      appName: view.appName,
      theme: view.theme,
      platformName: config.SHARED_REALM_DISPLAY_NAME,
      legal,
      locale,
    };
    html(reply, (nonce) => (kind === 'declined' ? renderConsentDeclined({ ...data, nonce }) : renderConsentError({ ...data, nonce })));
  }

  /**
   * The stack's own "this could not be finished" page. The gate fails closed.
   *
   * Without an app it is the platform's page and asks Keycloak for nothing: a
   * refusal must not cost an admin call, and it has to work while Keycloak
   * does not.
   */
  async function errorPage(
    request: FastifyRequest,
    reply: FastifyReply,
    appId: string,
  ): Promise<void> {
    const locale = resolveLocale(request.headers['accept-language']);
    const view = appId ? await presentation(appId) : platformPresentation();
    html(
      reply,
      (nonce) => renderConsentError({
        appName: view.appName,
        theme: view.theme,
        platformName: config.SHARED_REALM_DISPLAY_NAME,
        legal,
        locale,
        nonce,
      }),
      403,
    );
  }

  /**
   * The answer to an authorization request no client writes: 400, with OAuth's
   * own word for it, because whoever reads this page is building that client.
   */
  function malformedPage(request: FastifyRequest, reply: FastifyReply, detail: string): void {
    const view = platformPresentation();
    html(
      reply,
      (nonce) => renderConsentError({
        appName: view.appName,
        theme: view.theme,
        platformName: config.SHARED_REALM_DISPLAY_NAME,
        legal,
        locale: resolveLocale(request.headers['accept-language']),
        detail: `invalid_request: ${detail}`,
        nonce,
      }),
      400,
    );
  }

  function probeRedirect(reply: FastifyReply, flow: GateFlow, flowId: string): void {
    const params = new URLSearchParams({
      client_id: SESSION_CHECK_CLIENT_ID,
      redirect_uri: sessionCheckCallback,
      response_type: 'code',
      scope: 'openid',
      prompt: 'none',
      state: flowId,
    });
    reply.redirect(keycloakAuthUrl(flow.realm, params), 302);
  }

  /** The clients known to carry the return URL, as `<realm>/<clientId>`. */
  const returnUriRegistered = new Set<string>();
  const roleScopeNarrowed = new Set<string>();

  /**
   * Make sure the client a login hop names accepts the gate's return URL.
   *
   * The gateway registers it on every client when it starts, and on every
   * client it writes afterwards. The admin portal writes its own client when
   * IT starts -- on a first installation, after the gateway -- and Keycloak
   * refused the portal's first sign-in ("Invalid parameter: redirect_uri")
   * until the gateway restarted. So the first login hop for a client checks
   * it, once per client and process.
   *
   * Only the app's own client, `<app>-app`: the set the start-up pass covers,
   * never another one a query string names. A client that is not there, or a
   * failure, is not remembered, and the hop goes ahead: Keycloak's refusal is
   * then no worse than before.
   */
  async function ensureReturnUriOn(
    request: FastifyRequest,
    flow: GateFlow,
    clientId: string | null,
  ): Promise<void> {
    if (clientId !== `${flow.appId}-app`) return;
    const key = `${flow.realm}/${clientId}`;
    // The role scope the start-up pass narrows, for the same late client
    // (`ensureNarrowRoleScope`). Best effort, once per client and process.
    if (authProvider.ensureNarrowRoleScopeOn && !roleScopeNarrowed.has(key)) {
      try {
        if (await authProvider.ensureNarrowRoleScopeOn(flow.realm, clientId)) roleScopeNarrowed.add(key);
      } catch (err) {
        request.log.warn({ err, appId: flow.appId }, 'Could not narrow the role scope of the client');
      }
    }
    if (!authProvider.ensureConsentRedirectUriOn) return;
    if (returnUriRegistered.has(key)) return;
    try {
      if (await authProvider.ensureConsentRedirectUriOn(flow.realm, clientId, returnUri)) {
        returnUriRegistered.add(key);
      }
    } catch (err) {
      request.log.warn({ err, appId: flow.appId }, 'Could not check the gate return URI on the client');
    }
  }

  /**
   * Send them to a login form, under the app's own client, returning here.
   *
   * An MCP flow cannot reuse the client's parameters for this hop: the
   * client is a dynamically registered one, and the gate's return URL is not
   * among its redirect URIs. So the hop is built from nothing under the
   * APP's client — which also brands the login page as the app, correctly,
   * since that is what the person is signing in to — and carries over only
   * what shapes the login page itself. The code that comes back is discarded
   * like any other (see the top of this file).
   */
  async function loginRedirect(
    request: FastifyRequest,
    reply: FastifyReply,
    flow: GateFlow,
    flowId: string,
  ): Promise<void> {
    await ensureReturnUriOn(
      request,
      flow,
      flow.mcp ? `${flow.appId}-app` : new URLSearchParams(flow.originalQuery).get('client_id'),
    );
    if (flow.mcp) {
      const original = new URLSearchParams(flow.originalQuery);
      const params = new URLSearchParams({
        client_id: `${flow.appId}-app`,
        response_type: 'code',
        scope: 'openid',
        redirect_uri: returnUri,
        state: loginState(flowId, flow),
      });
      const prompt = mcpLoginPrompt(original);
      if (prompt) params.set('prompt', prompt);
      for (const key of ['ui_locales', 'login_hint', 'kc_idp_hint']) {
        const value = original.get(key);
        if (value) params.set(key, value);
      }
      reply.redirect(keycloakAuthUrl(flow.realm, params), 302);
      return;
    }
    const params = new URLSearchParams(flow.originalQuery);
    params.set('redirect_uri', returnUri);
    // This answer is for the gate, which reads a code in the query of a GET.
    // The app gets its own from the last hop, the way it asked for.
    params.delete('response_mode');
    params.set('response_type', 'code');
    // Named with its app: Keycloak may hand this state back long after the
    // flow is gone (see FLOW_TTL), and the app is then the only way on.
    params.set('state', loginState(flowId, flow));
    reply.redirect(keycloakAuthUrl(flow.realm, params), 302);
  }

  /**
   * The `prompt` an MCP flow's login hop has to carry, if any.
   *
   * THE FINAL HOP MUST NOT BE ABLE TO SIGN IN ANYBODY NEW. It goes to
   * Keycloak with the client's own parameters, after the gate has approved
   * whoever holds the session; a `prompt=login`, `prompt=create` or `max_age`
   * still in them would put a login or registration form in front of the
   * person there, and whoever signed in on it would get a code without ever
   * meeting the gate. So each of them is honoured HERE, on the login hop the
   * gate returns from — `max_age` by a fresh login, which satisfies any age —
   * and dropped from the final hop by `continueRedirect`.
   */
  function mcpLoginPrompt(original: URLSearchParams): 'login' | 'create' | null {
    const prompts = promptList(original);
    if (prompts.includes('create')) return 'create';
    if (prompts.includes('login') || original.has('max_age')) return 'login';
    return null;
  }

  /** `prompt` is a list, to Keycloak as in the specification: `login consent` asks for a login too. */
  function promptList(params: URLSearchParams): string[] {
    return (params.get('prompt') ?? '').split(/\s+/).filter(Boolean);
  }

  /**
   * On to Keycloak with the app's own parameters, and out to the app.
   *
   * `prompt=login`, `prompt=create` and `max_age` are dropped once this flow
   * has driven a login of its own: they have already been honoured, and leaving
   * them in would ask for the password, or for another new account, a second
   * time on the way back from the gate.
   */
  async function continueRedirect(request: FastifyRequest, reply: FastifyReply, flow: GateFlow): Promise<void> {
    const params = new URLSearchParams(flow.originalQuery);
    if (flow.loginHops > 0) {
      const rest = promptList(params).filter((p) => p !== 'login' && p !== 'create');
      if (rest.length > 0) params.set('prompt', rest.join(' '));
      else params.delete('prompt');
      params.delete('max_age');
    }
    const url = keycloakAuthUrl(flow.realm, params);
    if (!(await letThrough(request, flow, url))) {
      await errorPage(request, reply, flow.appId);
      return;
    }
    reply.redirect(url, 302);
  }

  /**
   * Note that this gate let exactly this request through, when its client is
   * the app's own or one that signs in by a metadata document.
   *
   * Either id is public, so anybody can write a link that goes straight to
   * Keycloak's authorization endpoint and skips the gate. The question Traefik
   * asks there (KEYCLOAK_EDGE_PATH) is answered by this note, once. The app's
   * own is this app's: at another one's door it met the wrong documents.
   *
   * False when a document's could not be written: the request would only come
   * back here, again and again. An app's goes on without: the question is then
   * answered for want of Redis (`edge`).
   */
  async function letThrough(request: FastifyRequest, flow: GateFlow, url: string): Promise<boolean> {
    const params = new URL(url).searchParams;
    const clientId = params.get('client_id') ?? '';
    if (flow.mcp ? !cimd.ids.has(clientId) : !consent || clientId !== `${flow.appId}-app`) return true;
    try {
      await redis.set(gatePassKey(flow.realm, params), '1', GATE_PASS_SECONDS);
      return true;
    } catch (err) {
      request.log.error({ err, appId: flow.appId }, 'Consent flow: the gate could not note that it let the request through');
      return !flow.mcp;
    }
  }

  /** Where an MCP client is steered to authorize, for one realm. */
  function mcpGateUrl(realm: string, params: URLSearchParams): string {
    return `${gatewayPublicUrl}/api/v1/_mcp/realms/${encodeURIComponent(realm)}/auth?${params.toString()}`;
  }

  /** The app's own front door on this gateway, which starts a gated flow. */
  function appGateUrl(appId: string, params: URLSearchParams): string {
    return `${gatewayPublicUrl}/api/v1/${encodeURIComponent(appId)}/protocol/openid-connect/auth?${params.toString()}`;
  }

  /**
   * Membership is decided HERE, on the way out to the app.
   *
   * `app_access_<app>` -- the marker that makes a person a member of an app
   * for the hosted plan page, the user directory, the GDPR fan-out and the
   * per-app listings -- used to be stamped by the gateway's token proxy
   * alone. The discovery document hands apps Keycloak's own token endpoint,
   * so that proxy sees no exchange from any app that follows discovery, and a
   * person who signed up on the login page and accepted the gate belonged to
   * nothing. Completing the gate IS completing a sign-in to the app, so the
   * marker is written here; the token proxy keeps its own copy for the apps
   * that still exchange through it.
   *
   * The same moment enforces the operator's "accept new users" switch: a
   * person without the marker for an app that closed registration is turned
   * away before Keycloak ever issues the app a code.
   */
  async function admitToApp(request: FastifyRequest, reply: FastifyReply, flow: GateFlow): Promise<boolean> {
    if (!flow.userId) return true;

    // Membership is of REGISTERED apps. The admin portal signs in as a client
    // with no app record behind it, and a customer who opened the hosted plan
    // page must not turn up in the directory as a member of "admin-portal".
    let record: { acceptNewUsers?: boolean } | null;
    try {
      record = await appRecord(flow.appId);
    } catch {
      record = null;
    }
    if (record === null) return true;

    const tenantId = deps.sharedRealmName ?? flow.appId;
    const marker = `app_access_${flow.appId}`;
    let attrs: Record<string, string>;
    try {
      attrs = await authProvider.getUserAttributes(tenantId, flow.userId);
    } catch (err) {
      request.log.warn({ err, appId: flow.appId }, 'Could not read the user\'s app markers; admitting without one');
      return true;
    }
    if (attrs[marker]) return true;

    if (record.acceptNewUsers === false) {
      const view = await presentation(flow.appId);
      const locale = flowLocale(request, flow);
      html(
        reply,
        (nonce) => renderConsentError({
          appName: view.appName,
          theme: view.theme,
          platformName: config.SHARED_REALM_DISPLAY_NAME,
          legal,
          locale,
          reason: gateText('registrationClosed', locale),
          nonce,
        }),
        403,
      );
      return false;
    }

    try {
      await authProvider.setUserAttributes(tenantId, flow.userId, { [marker]: '1' });
    } catch (err) {
      request.log.warn({ err, appId: flow.appId }, 'Could not stamp the app membership marker');
    }
    return true;
  }

  /**
   * Admission, and for an MCP sign-in, a note that its registered client is
   * in use.
   *
   * The note is what keeps the DCR janitor from deleting a client that was
   * used once, briefly: its online session is gone within the hour, and the
   * janitor would otherwise see nothing. It never decides a sign-in — a
   * Redis that cannot take it is logged and the sign-in goes on.
   */
  async function admit(request: FastifyRequest, reply: FastifyReply, flow: GateFlow): Promise<boolean> {
    if (!(await admitToApp(request, reply, flow))) return false;
    if (flow.mcp) {
      const clientId = new URLSearchParams(flow.originalQuery).get('client_id');
      // The register is of clients that registered themselves; one that has a
      // document is shared by everybody and never cleaned up for want of use.
      if (clientId && !isDocumentClientId(clientId)) {
        try {
          await markDcrClientActive(redis, clientId);
        } catch (err) {
          request.log.warn({ err, appId: flow.appId }, 'Could not record the MCP client as in use');
        }
      }
    }
    return true;
  }

  /** The account selector, unchanged in behaviour, now fed from the flow. */
  async function renderSelector(
    request: FastifyRequest,
    reply: FastifyReply,
    flow: GateFlow,
  ): Promise<void> {
    const view = await presentation(await lookOf(flow));
    const originalParams = new URLSearchParams(flow.originalQuery);
    const switchParams = new URLSearchParams(flow.originalQuery);
    switchParams.set('prompt', 'login');
    const continueUrl = keycloakAuthUrl(flow.realm, originalParams);
    if (!(await letThrough(request, flow, continueUrl))) {
      await errorPage(request, reply, flow.appId);
      return;
    }

    html(
      reply,
      (nonce) => renderAccountSelector({
        userName: flow.userName ?? '',
        userEmail: flow.userEmail ?? '',
        appName: view.appName,
        theme: view.theme,
        continueUrl,
        // A switch comes back through the gate, never straight to Keycloak:
        // the person who signs in instead has to meet the gate too, and
        // Keycloak alone would hand the client a code for them without it.
        // That held for MCP flows from the start and was an open door on the
        // first-party path, where the app redeems its code at Keycloak's own
        // token endpoint and the gateway's second check never runs.
        switchUrl: flow.mcp
          ? mcpGateUrl(flow.realm, switchParams)
          : appGateUrl(flow.appId, switchParams),
        platformName: config.SHARED_REALM_DISPLAY_NAME,
        legal,
        locale: flowLocale(request, flow),
        nonce,
      }),
    );
  }

  /**
   * Start a sign-in.
   *
   * Called by the app's `/auth` proxy route. Returns true when the flow has
   * been taken over, false when the caller should just forward to Keycloak
   * (nothing to gate, no selector, or Redis is down — a stack that cannot park
   * a flow must still be able to sign people in).
   *
   * AN MCP FLOW NEVER RETURNS FALSE. Forwarding it ungated is exactly what
   * the MCP gate exists to stop, so a Redis that cannot park it ends on the
   * error page instead: an MCP client retries, a first-party sign-in page
   * that never loads does not.
   */
  async function startFlow(
    request: FastifyRequest,
    reply: FastifyReply,
    appId: string,
    realm: string,
    queryString: string,
    options: { mcp?: boolean } = {},
  ): Promise<boolean> {
    const mcp = options.mcp === true;
    if (!consent && !accountSelectorEnabled && !mcp) return false;

    const secret = crypto.randomBytes(32).toString('hex');
    const flow: GateFlow = { appId, realm, originalQuery: queryString, secret, loginHops: 0, probeHops: 0 };
    if (mcp) flow.mcp = true;
    const flowId = crypto.randomUUID();
    try {
      await saveFlow(flowId, flow);
    } catch (err) {
      if (!mcp) return false;
      request.log.error({ err, appId }, 'MCP sign-in: the flow could not be parked; refusing rather than forwarding it ungated');
      await errorPage(request, reply, appId);
      return true;
    }

    // The browser that started the flow is the only one that may finish it.
    setGateCookie(reply, flowId, secret);

    // `prompt=login` means the app wants a password typed. Probing for a
    // session first would be a wasted round trip, so go straight to the login
    // form — and come back here afterwards, which is the part that matters.
    // So does `prompt=create`, or the new person would never meet the gate. An
    // MCP flow also goes there for `max_age`, which must be honoured before the
    // gate rather than after it (`mcpLoginPrompt`).
    const original = new URLSearchParams(queryString);
    if (['login', 'create'].includes(original.get('prompt') ?? '') || (mcp && mcpLoginPrompt(original) !== null)) {
      flow.loginHops = 1;
      await saveFlow(flowId, flow);
      await loginRedirect(request, reply, flow, flowId);
      return true;
    }

    probeRedirect(reply, flow, flowId);
    return true;
  }

  const plugin = async function plugin(fastify: FastifyInstance): Promise<void> {
    // The decline/accept form posts urlencoded. Parsed as a raw string, the
    // same way the token proxy takes its body.
    fastify.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string' },
      (_req, body, done) => { done(null, body); },
    );

    // ── The probe comes back ────────────────────────────────────────────────
    fastify.get('/api/v1/_session-check/callback', async (request, reply) => {
      const query = request.query as Record<string, string>;
      const ref = parseFlowRef(query.state);
      const flow = ref ? await loadBoundFlow(request, ref.flowId) : null;
      if (!flow || !ref) {
        // Never a restart from here: the probe follows /auth at once, so a
        // dead probe is a browser that does not keep the gate's cookie, and a
        // restart would only bring it back to this line, forever.
        await deadFlow(request, reply, ref);
        return;
      }
      const flowId = ref.flowId;
      const originalParams = new URLSearchParams(flow.originalQuery);
      const silent = originalParams.get('prompt') === 'none';

      // ── Nobody is signed in ──
      if (query.error || !query.code) {
        if (silent) {
          // Exactly what prompt=none is for. The app asked whether it could be
          // done without a page, and it cannot.
          await errorToApp(request, reply, flow, 'login_required', 'no active session');
          return;
        }
        if (flow.loginHops >= 1) {
          // We have already sent them to a login form once in this flow and
          // they came back with no session. Sending them again is a loop.
          request.log.warn({ appId: flow.appId }, 'Consent flow: no session after a login hop');
          await errorPage(request, reply, flow.appId);
          return;
        }
        flow.loginHops += 1;
        await saveFlow(flowId, flow);
        await loginRedirect(request, reply, flow, flowId);
        return;
      }

      // ── Somebody is. Find out who. ──
      let userId: string;
      try {
        const tokenRes = await fetchImpl(
          `${keycloakBase}/realms/${pathSegment(flow.realm)}/protocol/openid-connect/token`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              grant_type: 'authorization_code',
              client_id: SESSION_CHECK_CLIENT_ID,
              code: query.code,
              redirect_uri: sessionCheckCallback,
            }).toString(),
            signal: AbortSignal.timeout(15_000),
          },
        );
        if (!tokenRes.ok) throw new Error(`token endpoint ${tokenRes.status}`);
        const tokenData = (await tokenRes.json()) as Record<string, unknown>;
        const idToken = tokenData.id_token;
        if (typeof idToken !== 'string') throw new Error('no id_token');
        // Safe to read without verifying: this gateway fetched it from its own
        // Keycloak over the internal network in this request. It is not
        // attacker-controlled. Never do this to a client-supplied token.
        const payload = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString()) as Record<
          string,
          unknown
        >;
        userId = typeof payload.sub === 'string' ? payload.sub : '';
        flow.userName =
          [payload.given_name, payload.family_name].filter(Boolean).join(' ') ||
          (payload.name as string) ||
          (payload.preferred_username as string) ||
          '';
        flow.userEmail = (payload.email as string) || '';
      } catch (err) {
        request.log.warn({ err, appId: flow.appId }, 'Consent flow: could not identify the session');
        userId = '';
      }

      if (!userId) {
        // We know somebody is signed in and not who. The gate cannot be
        // evaluated, so it FAILS CLOSED rather than waving the sign-in
        // through: not knowing whether consent exists is not the same as
        // knowing it does.
        if (consent) {
          await errorPage(request, reply, flow.appId);
          return;
        }
        if (!(await admit(request, reply, flow))) return;
        await continueRedirect(request, reply, flow);
        return;
      }

      flow.userId = userId;
      // A sign-in the gate itself restarted after a login (deadFlow): the
      // person typed their password moments ago, in the flow that died.
      const resumed = takeResume(request, reply, flow.appId);

      // ── The gate ──
      if (consent) {
        let outstanding: ConsentDocument[];
        try {
          const docs = await consent.documentsFor(flow.appId);
          outstanding = await consent.outstanding(userId, docs);
        } catch (err) {
          request.log.error({ err, appId: flow.appId }, 'Consent lookup failed; refusing the sign-in');
          await errorPage(request, reply, flow.appId);
          return;
        }

        if (outstanding.length > 0) {
          if (silent) {
            await errorToApp(
              request,
              reply,
              flow,
              'consent_required',
              'terms acceptance is outstanding',
            );
            return;
          }
          flow.pending = outstanding;
          await saveFlow(flowId, flow);
          reply.redirect(`${consentUrl}?flow=${flowId}`, 302);
          return;
        }
      }

      // ── Nothing outstanding ──
      await saveFlow(flowId, flow);

      // The selector asks "continue as you, or somebody else?", which is only
      // a question worth asking when the session was already there. A user who
      // just typed their password in this very flow is not confused about who
      // they are -- nor is one whose login the gate restarted (`resumed`).
      if (accountSelectorEnabled && flow.loginHops === 0 && !resumed && !originalParams.has('prompt')) {
        if (!(await admit(request, reply, flow))) return;
        await renderSelector(request, reply, flow);
        return;
      }
      if (!(await admit(request, reply, flow))) return;
      await continueRedirect(request, reply, flow);
    });

    // ── Keycloak hands a fresh login back ───────────────────────────────────
    fastify.get('/api/v1/_gate/return', async (request, reply) => {
      const query = request.query as Record<string, string>;
      const ref = parseFlowRef(query.state);
      const flow = ref ? await loadBoundFlow(request, ref.flowId) : null;
      if (!flow || !ref) {
        // The login form outlived the flow (FLOW_TTL). A code means somebody
        // signed in just now: start their sign-in again at the app rather
        // than leave them here.
        await deadFlow(request, reply, ref, Boolean(query.code) && !query.error);
        return;
      }
      const flowId = ref.flowId;

      if (query.error) {
        // Keycloak refused or the user cancelled. Pass it on verbatim; it is
        // the app's own error to handle.
        await errorToApp(
          request,
          reply,
          flow,
          query.error,
          query.error_description ?? 'authentication did not complete',
        );
        return;
      }

      // The code goes in the bin — see the note at the top of this file.
      if (flow.probeHops >= 2) {
        request.log.warn({ appId: flow.appId }, 'Consent flow: too many probes');
        await errorPage(request, reply, flow.appId);
        return;
      }
      flow.probeHops += 1;
      await saveFlow(flowId, flow);
      probeRedirect(reply, flow, flowId);
    });

    // ── The gate page ───────────────────────────────────────────────────────
    fastify.get('/api/v1/_consent', async (request, reply) => {
      const query = request.query as Record<string, string>;
      const flowId = query.flow;
      const flow = await loadBoundFlow(request, flowId);
      if (!flow?.pending?.length || !flow.userId) {
        // The platform's page, not the app's: the flow is all this request
        // names, and a flow that is not this browser's tells it nothing.
        await deadFlow(request, reply, null);
        return;
      }
      const view = await presentation(await lookOf(flow));
      const documents = flow.pending;
      html(
        reply,
        (nonce) => renderConsentGate({
          documents,
          appName: view.appName,
          theme: view.theme,
          platformName: config.SHARED_REALM_DISPLAY_NAME,
          legal,
          locale: flowLocale(request, flow),
          actionUrl: consentUrl,
          flowId,
          csrfToken: csrfToken(flow.secret),
          nonce,
        }),
      );
    });

    // ── Accept, or decline ──────────────────────────────────────────────────
    fastify.post('/api/v1/_consent', async (request, reply) => {
      const form = new URLSearchParams(typeof request.body === 'string' ? request.body : '');
      const flowId = form.get('flow') ?? '';
      const flow = await loadBoundFlow(request, flowId);
      if (!flow?.pending?.length || !flow.userId || !consent) {
        await deadFlow(request, reply, null);
        return;
      }
      // The page the gateway rendered carries this; a form from anywhere
      // else does not.
      const presentedToken = form.get('csrf') ?? '';
      if (!timingSafeEqual(presentedToken, csrfToken(flow.secret))) {
        request.log.warn({ appId: flow.appId }, 'Consent flow: the form did not come from the page the gateway rendered');
        await deadFlow(request, reply, null);
        return;
      }

      const ctx = {
        appId: flow.appId,
        locale: flowLocale(request, flow),
        userAgent: request.headers['user-agent'],
        ip: request.ip,
      };

      if (form.get('decision') === 'decline') {
        // Record it. A decline is a decision, not the absence of one, and an
        // account that exists with nothing accepted against it should be able
        // to say why.
        await consent.record(
          flow.userId,
          flow.pending.map((document) => ({ document, decision: 'declined' as ConsentDecision })),
          ctx,
        );
        // They authenticated, so they are holding a single-sign-on session
        // that every other app on the stack would honour. End it.
        await authProvider.endUserSessions?.(flow.appId, flow.userId);
        await redis.del(`gate:${flowId}`);
        clearGateCookie(reply, flowId);
        await errorToApp(request, reply, flow, 'access_denied', 'consent_declined', 'declined');
        return;
      }

      // Every REQUIRED document asked about has to come back ticked. Checked
      // here and not only in the browser: the page's JavaScript is a nicety,
      // and a client that posts whatever it likes is gated exactly as hard.
      //
      // An OPTIONAL document is a different question, and the answer is
      // recorded either way. An unticked marketing consent is not a failure to
      // submit the form, it is a refusal, and "they were asked and said no" is
      // a materially different fact from "nobody ever asked" — which is the
      // whole reason an optional document is shown rather than skipped.
      const ticked = new Set(form.getAll('accept'));
      const decisions = flow.pending.map((document) => ({
        document,
        decision: (ticked.has(consentFormValue(document))
          ? 'accepted'
          : 'declined') as ConsentDecision,
      }));
      const missingRequired = decisions.filter(
        (d) => d.document.required && d.decision !== 'accepted',
      );
      if (missingRequired.length > 0) {
        reply.redirect(`${consentUrl}?flow=${flowId}`, 302);
        return;
      }

      await consent.record(flow.userId, decisions, ctx);
      await redis.del(`gate:${flowId}`);
      clearGateCookie(reply, flowId);
      if (!(await admit(request, reply, flow))) return;
      await continueRedirect(request, reply, flow);
    });

    // ── The MCP gate ────────────────────────────────────────────────────────
    //
    // Where the path-insertion discovery documents send an MCP client's
    // browser (docs/mcp.md, "MCP sign-ins pass the consent gate"). The same machine as the
    // first-party `/auth`, entered with the app resolved from the request
    // rather than from the path — the client is a stranger that registered
    // itself, and the only thing that says which app it wants is what it asks
    // for.
    //
    // Everything that stops a request here stops it on the stack's own error
    // page, before a flow exists: nothing is known about the client yet that
    // would make its redirect URI safe to use.
    fastify.get<{ Params: { realm: string } }>('/api/v1/_mcp/realms/:realm/auth', async (request, reply) => {
      const { realm } = request.params;
      if (!deps.sharedRealmName || realm !== deps.sharedRealmName) {
        reply.status(404).send({ error: 'not_found' });
        return;
      }
      const queryString = request.url.split('?')[1] ?? '';
      const params = new URLSearchParams(queryString);

      // A document that is not listed, or a request no client writes: refused
      // here as Traefik's question would refuse it, before a flow exists. It
      // also rules out a parameter given twice, of which this gate would read
      // one and what is behind it maybe the other.
      const asked = checkAuthorizationRequest(cimd, { method: request.method, uri: request.url });
      if (asked.verdict === 'malformed') {
        request.log.warn({ reason: asked.reason }, 'MCP sign-in refused: malformed');
        malformedPage(request, reply, asked.reason);
        return;
      }
      if (asked.verdict === 'refused') {
        request.log.warn({ clientId: params.get('client_id'), reason: asked.reason }, 'MCP sign-in refused');
        await errorPage(request, reply, '');
        return;
      }

      // No gate built: nothing to ask, and discovery does not steer anybody
      // here in that case either. Keycloak, exactly as asked.
      if (!consent) {
        reply.redirect(keycloakAuthUrl(realm, params), 302);
        return;
      }

      // A request object or a pushed request carries its parameters where
      // the gate cannot read them, and Keycloak prefers those to the query.
      // The gate would then be asking about one app while Keycloak issued a
      // token for another.
      if (params.has('request') || params.has('request_uri')) {
        request.log.warn('MCP sign-in refused: a request object or pushed request hides what is asked for');
        await errorPage(request, reply, '');
        return;
      }

      let apps: McpApp[];
      try {
        apps = await (deps.mcpApps ?? (async () => []))();
      } catch (err) {
        request.log.error({ err }, 'MCP sign-in refused: the apps could not be read');
        await errorPage(request, reply, '');
        return;
      }
      const app = resolveMcpApp(apps, params.get('resource'), params.get('scope'));
      if (!app) {
        request.log.warn({ resource: params.get('resource') }, 'MCP sign-in refused: the request names no app');
        await errorPage(request, reply, '');
        return;
      }

      // One app's gate for one app's scopes. A request mixing in another
      // app's MCP scopes would get that app's audience in its token after the
      // person accepted only this app's documents.
      const requested = (params.get('scope') ?? '').split(/\s+/).filter(Boolean);
      const foreign = requested.filter((scope) =>
        apps.some((other) => other.appId !== app.appId && other.scopes.includes(scope)),
      );
      if (foreign.length > 0) {
        request.log.warn({ appId: app.appId, foreign }, 'MCP sign-in refused: it asks for another app\'s scopes');
        await errorPage(request, reply, app.appId);
        return;
      }

      // A registered app's own client signs in through its own gate, under
      // its own documents; through this one it would be gated by whichever
      // app the request happened to name.
      const clientId = params.get('client_id') ?? '';
      const firstParty = /^(.+)-app$/.exec(clientId);
      let firstPartyApp: unknown = null;
      if (firstParty) {
        try {
          firstPartyApp = await appRecord(firstParty[1]);
        } catch {
          firstPartyApp = {}; // unknown is refused: fail closed
        }
      }
      if (!clientId || firstPartyApp !== null) {
        request.log.warn({ appId: app.appId, clientId }, 'MCP sign-in refused: not a dynamically registered client');
        await errorPage(request, reply, app.appId);
        return;
      }

      // The app's opt-in to clients nobody set up covers these as well: a
      // document is another way to be such a client, not another kind of one.
      if (asked.verdict === 'listed' && !app.openToStrangers) {
        request.log.warn({ appId: app.appId, clientId }, 'MCP sign-in refused: the app does not take clients it does not know (mcp.dcr.enabled)');
        await errorPage(request, reply, app.appId);
        return;
      }

      await startFlow(request, reply, app.appId, realm, queryString, { mcp: true });
    });
  };

  /**
   * The answer for a request that names no metadata document: an app's own
   * sign-in needs a pass from the gate, every other client's does not.
   *
   * The apps' sign-ins do not depend on Redis, here as at the gate
   * (`startFlow`). Without it the gate cannot park one and sends it straight
   * back, so what Redis cannot answer, or cannot keep, goes on to Keycloak.
   */
  async function appMayPass(request: FastifyRequest, reply: FastifyReply, uri: string, realm: string): Promise<void> {
    const body = typeof request.body === 'string' ? request.body : undefined;
    const signIn = appSignIn({ uri, body }, { realm, returnUri });
    if (!signIn) {
      reply.status(204).send();
      return;
    }
    const { appId, params } = signIn;
    if (signIn.hidden) {
      request.log.warn({ appId }, 'Sign-in refused before Keycloak: a request object hides what is asked for');
      await errorPage(request, reply, '');
      return;
    }
    let passed: boolean;
    try {
      const pass = gatePassKey(realm, params);
      passed = await redis.delIfValue(pass, '1');
      if (!passed) await redis.set(`${pass}:sent-to-gate`, '1', 60);
    } catch (err) {
      request.log.error({ err, appId }, 'Whether a sign-in passed the gate could not be looked up; letting it through');
      passed = true;
    }
    if (passed) {
      reply.status(204).send();
      return;
    }
    // A silent check in a frame of the app's page: the gate's cookie does not
    // travel there, and a page of ours would be seen by nobody. The app gets
    // the answer that makes it start a sign-in people can see.
    if (params.get('prompt') === 'none' && request.headers['sec-fetch-dest'] === 'iframe') {
      const flow: GateFlow = { appId, realm, originalQuery: params.toString(), secret: '', loginHops: 0, probeHops: 0 };
      await errorToApp(request, reply, flow, 'login_required', 'a silent sign-in starts at the gateway');
      return;
    }
    reply.redirect(appGateUrl(appId, params), 303);
  }

  const edge = async (fastify: FastifyInstance): Promise<void> => {
    // ── May this request go on to Keycloak? ─────────────────────────────────
    //
    // Traefik asks before it passes anything to an authorization endpoint
    // (docs/mcp.md, "Client ID Metadata Documents"). A 2xx lets the request
    // through; any other answer goes to the browser as it is. For a metadata
    // document the realm is not read: Keycloak's policy exists in the shared
    // realm only, and one spelled some other way must not be a way around the
    // question.
    //
    // A plugin of its own, on a port of its own (index.ts): it needs nothing
    // of Keycloak, so it answers from the first second of a start, while the
    // rest of this service still waits for Keycloak and says so by not
    // listening. Every sign-in to Keycloak hangs on it.
    fastify.removeAllContentTypeParsers();
    fastify.addContentTypeParser('*', { parseAs: 'string' }, (_req, body, done) => { done(null, body); });
    fastify.all(KEYCLOAK_EDGE_PATH, { bodyLimit: EDGE_BODY_LIMIT }, async (request, reply) => {
      const method = request.headers['x-forwarded-method'];
      const uri = request.headers['x-forwarded-uri'];
      if (typeof method !== 'string' || typeof uri !== 'string') {
        malformedPage(request, reply, 'no forwarded request to judge');
        return;
      }
      const asked = checkAuthorizationRequest(cimd, {
        method,
        uri,
        body: typeof request.body === 'string' ? request.body : undefined,
        contentType: request.headers['content-type'],
      });
      if (asked.verdict === 'malformed') {
        request.log.warn({ reason: asked.reason }, 'Authorization request refused before Keycloak: malformed');
        malformedPage(request, reply, asked.reason);
        return;
      }
      if (asked.verdict === 'refused') {
        request.log.warn({ reason: asked.reason }, 'Authorization request refused before Keycloak');
        await errorPage(request, reply, '');
        return;
      }
      if (!consent || !deps.sharedRealmName) {
        reply.status(204).send();
        return;
      }
      if (asked.verdict === 'pass') {
        await appMayPass(request, reply, uri, deps.sharedRealmName);
        return;
      }
      let passed: boolean;
      try {
        passed = await redis.delIfValue(gatePassKey(deps.sharedRealmName, asked.params), '1');
      } catch (err) {
        request.log.error({ err }, 'MCP sign-in refused: whether it passed the gate could not be looked up');
        await errorPage(request, reply, '');
        return;
      }
      if (passed) reply.status(204).send();
      else reply.redirect(mcpGateUrl(deps.sharedRealmName, asked.params), 302);
    });
  };

  return { plugin, edge, startFlow };
}
