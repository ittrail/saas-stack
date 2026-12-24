/**
 * End-to-end proof that an MCP sign-in meets the consent gate
 * (docs/mcp.md), driven the way an MCP client drives it.
 *
 *   npm run test:mcp-oauth
 *
 * The operator's rule: THE CONSENT GATE IS NEVER BYPASSED. A person who has
 * not accepted the platform's and the app's current documents is shown the
 * gate inside the OAuth sign-in, exactly as a browser sign-in shows it.
 *
 * What it proves, in order:
 *
 *   1. DISCOVERY STEERS. The app's protected-resource metadata names the realm
 *      issuer; the RFC 8414 path-insertion document for that issuer keeps the
 *      issuer (so a strict client accepts it) and names the gateway's MCP gate
 *      as the authorization endpoint. `master` is not served, and the
 *      realm-path document every app's OIDC library reads is unchanged.
 *   2. REGISTRATION IS OPEN AND BOUNDED. A public client with a loopback
 *      redirect registers anonymously and comes back consent-gated with PKCE
 *      S256 configured; a client whose redirect URI is on an untrusted host
 *      (`https://evil.example/cb`) is refused — Trusted Hosts was narrowed,
 *      not deleted — and the registered client cannot authorize without PKCE.
 *      The clients the stack knows register with what each of them says about
 *      itself, whether metadata documents are on or off.
 *   3. THE GATE APPEARS. A fresh user with the platform's and the app's
 *      documents outstanding authorizes with PKCE and `resource`: the login
 *      page is the app's, the gate page follows, and only after accepting it
 *      and Keycloak's own consent screen does the client's loopback redirect
 *      receive a code — with the issuer as `iss` (RFC 9207). No server listens
 *      there; the browser's request to it is what is captured.
 *   4. THE TOKEN IS THE APP'S. Redeemed with the verifier, the access token
 *      carries the app's resource in `aud`, the requested scopes, the user's
 *      `email`, and `typ: Bearer`.
 *   5. THE LOCK AGREES. platform-api's consent status for the user, incomplete
 *      before, is complete after.
 *   6. THE APP ACCEPTS IT. With EXAMPLE_URL set, `tools/call list_sites` on the
 *      app's `/mcp` succeeds with the token.
 *   7. DECLINING DOES NOT AUTHORIZE. A second fresh user declines the gate; the
 *      client's redirect gets `error=access_denied` and `iss`, and no code.
 *   9. THE REAL CLIENT METADATA DOCUMENTS SIGN IN, AND NO OTHERS. The documents
 *      on the stack's list, as their vendors serve them today, go through
 *      discovery, the gate, Keycloak's consent screen and back to the redirect
 *      in the document. The public clients redeem their code and refresh the
 *      token; for the two that sign with a private key
 *      only the vendor has, the suite ends at the code and checks that nobody
 *      else can redeem it. Sent straight to Keycloak they come back to the
 *      gate. Made-up documents, on the vendors' hosts and elsewhere, leave no
 *      client in the realm, however the request is written.
 *
 * Everything it creates — the users, their consent records, the registered
 * clients — is removed afterwards. The clients Keycloak made from the vendors'
 * documents stay: there is one of each for the whole realm.
 *
 * Needs: the dev stack up (`docker_compose_pkg_dev`) and
 * `npx playwright install chromium` once. Unless MCP_APP_ID names an app with
 * an `mcp` block, the suite registers one for the run (two scopes, open
 * registration) and removes it afterwards.
 *
 *   EXAMPLE_URL   the app's base URL; its RFC 9728 metadata is read and its
 *                 /mcp called. Without it the resource is MCP_RESOURCE, or the
 *                 registered app's own `mcp.resourceUrl`, and step 6 is skipped.
 *   MCP_APP_ID    the app to authorize for (default: one registered for the run).
 *   EXPECT_CIMD   `on` (default), `off` for a stack with MCP_CIMD_ENABLED=false,
 *                 `skip` where Keycloak or this machine has no internet.
 *   SHOTS_DIR     a folder for a screenshot of each document's consent screen.
 */

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import type { Browser, BrowserContext, Page, Request } from 'playwright';

import { registerFixtureApp, removeFixtureApp } from './lib/fixture-app.js';
import { queryPlatformDb } from './lib/platform-db.js';

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// ── Configuration ──────────────────────────────────────────────────────────

function envFileDefaults(): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    const raw = readFileSync(resolve(ROOT, 'docker_compose_pkg_dev/.env'), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
      if (m) out[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
    }
  } catch {
    // Not there — every value must then come from the environment.
  }
  return out;
}

const FILE_ENV = envFileDefaults();

function setting(name: string, fallback?: string): string {
  const value = process.env[name] ?? FILE_ENV[name] ?? fallback;
  if (value === undefined || value === '') {
    throw new Error(`${name} is not set (and not in docker_compose_pkg_dev/.env)`);
  }
  return value;
}

const BASE_DOMAIN = setting('BASE_DOMAIN', 'saas.localtest.me');
const PORT = process.env.STACK_PORT ?? '8080';
const HOST = (sub: string) => `http://${sub}.${BASE_DOMAIN}:${PORT}`;

const KEYCLOAK_URL = process.env.KEYCLOAK_PUBLIC_URL ?? `http://auth.${BASE_DOMAIN}:${PORT}`;
const AUTH_GATEWAY_URL = process.env.AUTH_GATEWAY_URL ?? HOST('auth-gw.saas-stack');
const PLATFORM_API_URL = process.env.PLATFORM_API_URL ?? HOST('platform.saas-stack');
const REALM = process.env.KEYCLOAK_REALM ?? 'saas-stack';
/** Unset, the suite registers the app for the run (lib/fixture-app.ts). */
const OWN_APP = !process.env.MCP_APP_ID;
const APP_ID = process.env.MCP_APP_ID ?? `mcp-oauth-${Date.now().toString(36)}`;
const EXAMPLE_URL = process.env.EXAMPLE_URL?.replace(/\/+$/, '');

const ADMIN_KEY = setting('PLATFORM_ADMIN_KEY');
const KC_CLIENT_ID = setting('KEYCLOAK_SVC_CLIENT_ID', 'saas-stack-svc');
const KC_CLIENT_SECRET = setting('KEYCLOAK_SVC_CLIENT_SECRET');
const AUTH_GW_CONTAINER = process.env.AUTH_GW_CONTAINER ?? 'docker_compose_pkg_dev-auth-gateway-1';
const PG_CONTAINER = process.env.PG_CONTAINER ?? 'docker_compose_pkg_dev-postgres-1';
const PG_USER = setting('POSTGRES_USER');
const PG_PASSWORD = setting('POSTGRES_PASSWORD');

const EXPECT_CIMD = process.env.EXPECT_CIMD ?? 'on';
const SHOTS_DIR = process.env.SHOTS_DIR;

const HEADLESS = process.env.HEADED !== '1';
const PASSWORD = 'e2e-Mcp-Gate-7!';
const stamp = Date.now();

/**
 * The client's loopback callback. Nothing listens on it: the browser's request
 * to it is captured, which is all a native MCP client's listener would see.
 */
const CALLBACK_PORT = 40_000 + Math.floor(Math.random() * 20_000);
const CALLBACK = `http://localhost:${CALLBACK_PORT}/callback`;

// ── Reporting ──────────────────────────────────────────────────────────────

const failures: string[] = [];
let checks = 0;

function check(ok: boolean, what: string, detail?: unknown): void {
  checks += 1;
  if (ok) {
    console.log(`  ok   ${what}`);
  } else {
    const extra = detail === undefined ? '' : ` — ${String(JSON.stringify(detail)).slice(0, 400)}`;
    console.log(`  FAIL ${what}${extra}`);
    failures.push(what);
  }
}

function require_(condition: boolean, message: string, detail?: unknown): void {
  if (!condition) {
    throw new Error(`${message}${detail === undefined ? '' : ` — ${JSON.stringify(detail).slice(0, 600)}`}`);
  }
}

// ── HTTP ───────────────────────────────────────────────────────────────────

interface Json {
  status: number;
  body: Record<string, unknown>;
}

async function call(method: string, url: string, init: { body?: unknown; headers?: Record<string, string> } = {}): Promise<Json> {
  const res = await fetch(url, {
    method,
    headers: {
      ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(init.headers ?? {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const raw = await res.text();
  try {
    return { status: res.status, body: raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {} };
  } catch {
    return { status: res.status, body: { raw: raw.slice(0, 400) } };
  }
}

/** A call with the stack's platform admin key. */
function admin(method: string, url: string, body?: unknown): Promise<Json> {
  return call(method, url, { body, headers: { Authorization: `Bearer ${ADMIN_KEY}` } });
}

/**
 * One admin-API GET against Keycloak, from inside the compose network, with
 * the stack's own service account — Keycloak's admin API is deliberately not
 * published through Traefik. Null when it cannot be asked.
 */
async function keycloakGet(path: string): Promise<unknown | null> {
  const script = `
    const base = process.env.KEYCLOAK_BASE_URL || 'http://keycloak:8080';
    (async () => {
      const tokenRes = await fetch(base + '/realms/master/protocol/openid-connect/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: ${JSON.stringify(KC_CLIENT_ID)},
          client_secret: ${JSON.stringify(KC_CLIENT_SECRET)},
        }),
      });
      if (!tokenRes.ok) { console.log('null'); return; }
      const token = (await tokenRes.json()).access_token;
      const res = await fetch(base + ${JSON.stringify(path)}, { headers: { Authorization: 'Bearer ' + token } });
      if (!res.ok) { console.log('null'); return; }
      console.log(JSON.stringify(await res.json()));
    })().catch(() => console.log('null'));
  `;
  try {
    const { stdout } = await execFileAsync('docker', ['exec', AUTH_GW_CONTAINER, 'node', '-e', script], {
      maxBuffer: 8 * 1024 * 1024,
    });
    const answer = stdout.trim();
    return answer === 'null' || answer === '' ? null : (JSON.parse(answer) as unknown);
  } catch {
    return null;
  }
}

async function sql(query: string): Promise<string[][]> {
  return queryPlatformDb({ container: PG_CONTAINER, user: PG_USER, password: PG_PASSWORD }, query);
}

function decodeJwt(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as Record<string, unknown>;
}

// ── OAuth, the client's side ───────────────────────────────────────────────

interface Registered {
  clientId: string;
  registrationAccessToken?: string;
  registrationClientUri?: string;
}

interface Pkce {
  verifier: string;
  challenge: string;
}

function pkce(): Pkce {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
}

function authorizeUrl(
  endpoint: string, clientId: string, scope: string, resource: string, p: Pkce, state: string, redirectUri = CALLBACK,
): string {
  const url = new URL(endpoint);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    scope,
    state,
    code_challenge: p.challenge,
    code_challenge_method: 'S256',
    resource,
  }).toString();
  return url.toString();
}

// ── The browser's side ─────────────────────────────────────────────────────

/** A fresh browser, and the first request it makes to the client's callback. */
async function freshPage(browser: Browser): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({
    locale: 'en-US',
    extraHTTPHeaders: { 'Accept-Language': 'en-US,en;q=0.9' },
  });
  // Nothing listens on the callback; answer it, so the page settles instead
  // of showing a connection error. The capture itself is `waitForRequest`.
  await context.route(new RegExp(`^http://(localhost|127\\.0\\.0\\.1):${CALLBACK_PORT}/`), (route) =>
    route.fulfill({ status: 200, contentType: 'text/plain', body: 'callback reached' }),
  );
  return { context, page: await context.newPage() };
}

function callbackRequest(page: Page): Promise<Request> {
  return page.waitForRequest((r) => r.url().startsWith(CALLBACK), { timeout: 60_000 });
}

/** From the authorization URL to the gate page: the login form, as the app. */
async function loginThrough(page: Page, url: string, email: string): Promise<{ loginUrl: string }> {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForSelector('#kc-form-login', { state: 'visible', timeout: 60_000 });
  const loginUrl = page.url();
  await page.fill('#username', email);
  await page.fill('#password', PASSWORD);
  await page.click('#kc-login');
  await page.waitForLoadState('networkidle', { timeout: 60_000 });
  return { loginUrl };
}

async function createUser(email: string): Promise<string> {
  const created = await admin('POST', `${AUTH_GATEWAY_URL}/api/v1/${APP_ID}/users`, {
    email,
    password: PASSWORD,
    firstName: 'Ada',
    lastName: 'Lovelace',
    emailVerified: true,
  });
  require_(created.status === 201 || created.status === 200, 'user creation failed', created);
  const userId = String(((created.body.data ?? {}) as Record<string, unknown>).userId ?? '');
  require_(/^[0-9a-f-]{36}$/i.test(userId), 'auth-gateway did not return a uuid', created.body);
  return userId;
}

async function consentStatus(userId: string): Promise<Json> {
  return admin('GET', `${PLATFORM_API_URL}/api/v1/apps/${APP_ID}/users/${userId}/consent/status`);
}

/** POST one JSON-RPC message to an MCP endpoint; the result, from JSON or from an SSE `data:` line. */
async function mcpCall(
  url: string,
  token: string,
  message: Record<string, unknown>,
  session?: string,
): Promise<{ status: number; session?: string; body: Record<string, unknown> | null; raw: string }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(session ? { 'Mcp-Session-Id': session } : {}),
    },
    body: JSON.stringify(message),
  });
  const raw = await res.text();
  let body: Record<string, unknown> | null = null;
  const candidates = [raw, ...raw.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5))];
  for (const c of candidates) {
    try {
      body = JSON.parse(c) as Record<string, unknown>;
      break;
    } catch {
      // not this one
    }
  }
  return { status: res.status, session: res.headers.get('mcp-session-id') ?? session, body, raw };
}

/** POST one JSON-RPC message with NO credential; the status, the challenge and the result. */
async function anonymousMcp(
  url: string,
  message: Record<string, unknown>,
): Promise<{ status: number; challenge: string; body: Record<string, unknown> | null; raw: string }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify(message),
  });
  const raw = await res.text();
  let body: Record<string, unknown> | null = null;
  for (const c of [raw, ...raw.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5))]) {
    try {
      body = JSON.parse(c) as Record<string, unknown>;
      break;
    } catch {
      // not this one
    }
  }
  return { status: res.status, challenge: res.headers.get('www-authenticate') ?? '', body, raw };
}

/** A tool result's payload: its structuredContent, or the JSON in its first text block. */
function toolJson(body: Record<string, unknown> | null): Record<string, unknown> | null {
  const result = (body?.result ?? null) as Record<string, unknown> | null;
  if (!result) return null;
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent as Record<string, unknown>;
  }
  const first = (result.content as Array<{ type?: string; text?: string }> | undefined)?.[0];
  if (first?.type === 'text' && first.text) {
    try {
      return JSON.parse(first.text) as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  return null;
}

// ── Client metadata documents ──────────────────────────────────────────────

/**
 * A native client's document names its loopback redirect without a port, and
 * the client adds the one it was given.
 */
function loopback(uris: string[]): string {
  const uri = uris.find((u) => /^http:\/\/(localhost|127\.0\.0\.1)\/callback$/.test(u));
  return uri ? uri.replace('/callback', `:${CALLBACK_PORT}/callback`) : uris[0];
}

/** The vendors' documents, and where each client really listens. */
const DOCUMENTS: Array<{ name: string; url: string; redirect: (uris: string[]) => string }> = [
  { name: 'Claude Code', url: 'https://claude.ai/oauth/claude-code-client-metadata', redirect: loopback },
  { name: 'Claude', url: 'https://claude.ai/oauth/mcp-oauth-client-metadata', redirect: (uris) => uris[0] },
  { name: 'Claude, with its own key', url: 'https://claude.ai/oauth/mcp-oauth-client-metadata/confidential_client', redirect: (uris) => uris[0] },
  { name: 'ChatGPT', url: 'https://chatgpt.com/oauth/client.json', redirect: (uris) => uris[0] },
  { name: 'Codex', url: 'https://chatgpt.com/oauth/codex/client.json', redirect: loopback },
  { name: 'VS Code', url: 'https://vscode.dev/oauth/client-metadata.json', redirect: (uris) => uris[0] },
  { name: 'VS Code Insiders', url: 'https://insiders.vscode.dev/oauth/client-metadata.json', redirect: (uris) => uris[0] },
  { name: 'Zed', url: 'https://zed.dev/oauth/client-metadata.json', redirect: loopback },
  { name: 'OpenCode', url: 'https://opencode.ai/oauth/opencode/client.json', redirect: loopback },
];

/**
 * What a client sends when it registers, where its source is public: VS Code
 * (microsoft/vscode, `vs/base/common/oauth.ts`), OpenCode (anomalyco/opencode,
 * `core/src/mcp/oauth.ts`), Zed (zed-industries/zed,
 * `context_server/src/oauth.rs`) and Codex (the `rmcp` crate,
 * `transport/auth.rs`). Claude's and ChatGPT's are not published; what their
 * metadata documents say stands in for it (`asRegistration`).
 */
const REGISTRATIONS: Array<{ name: string; body: Record<string, unknown> }> = [
  {
    name: 'VS Code',
    body: {
      client_name: 'Visual Studio Code', client_uri: 'https://code.visualstudio.com',
      grant_types: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:device_code'],
      redirect_uris: ['https://insiders.vscode.dev/redirect', 'https://vscode.dev/redirect', 'http://127.0.0.1/', 'http://127.0.0.1:33418/'],
      application_type: 'native',
    },
  },
  {
    name: 'OpenCode',
    body: {
      client_name: 'opencode', client_uri: 'https://opencode.ai', logo_uri: 'https://opencode.ai/web-app-manifest-512x512.png',
      grant_types: ['authorization_code', 'refresh_token'], redirect_uris: [CALLBACK],
    },
  },
  { name: 'Zed', body: { client_name: 'Zed', grant_types: ['authorization_code', 'refresh_token'], redirect_uris: [CALLBACK] } },
  { name: 'Codex', body: { client_name: 'Codex', grant_types: ['authorization_code', 'refresh_token'], redirect_uris: [CALLBACK] } },
].map(({ name, body }) => ({ name, body: { ...body, response_types: ['code'], token_endpoint_auth_method: 'none' } }));

/**
 * A metadata document as a registration. The two are not the same to Keycloak:
 * a registration with a field it does not know is refused with 400, although
 * RFC 7591 says to ignore the field, and so is the `jwt-bearer` grant for a
 * client without a key, which Keycloak itself takes out of a document. So a
 * refusal of a document registered word for word says nothing about what its
 * vendor's client sends when it registers. `without` names what was left out.
 */
const REGISTRATION_FIELDS = new Set([
  'redirect_uris', 'token_endpoint_auth_method', 'token_endpoint_auth_signing_alg', 'grant_types', 'response_types',
  'application_type', 'client_name', 'client_uri', 'logo_uri', 'scope', 'contacts', 'tos_uri', 'policy_uri', 'jwks_uri',
  'jwks', 'software_id', 'software_version', 'post_logout_redirect_uris',
]);
const JWT_BEARER = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
function asRegistration(document: Record<string, unknown>): { body: Record<string, unknown>; without: string[] } {
  const without = Object.keys(document).filter((field) => !REGISTRATION_FIELDS.has(field));
  const body = Object.fromEntries(Object.entries(document).filter(([field]) => REGISTRATION_FIELDS.has(field)));
  const grants = body.grant_types as string[] | undefined;
  if (body.token_endpoint_auth_method === 'none' && grants?.includes(JWT_BEARER)) {
    body.grant_types = grants.filter((grant) => grant !== JWT_BEARER);
    without.push('the jwt-bearer grant');
  }
  return { body, without };
}

/** One request with its path exactly as written: `fetch` would tidy it up first. */
function raw(method: string, path: string, form?: { body: string; type: string }): Promise<{ status: number; location: string }> {
  const base = new URL(KEYCLOAK_URL);
  const { request } = base.protocol === 'https:' ? https : http;
  return new Promise((done, fail) => {
    const req = request({
      host: base.hostname,
      port: base.port || undefined,
      method,
      path,
      headers: form ? { 'Content-Type': form.type, 'Content-Length': Buffer.byteLength(form.body) } : {},
    }, (res) => {
      res.resume();
      res.on('end', () => done({ status: res.statusCode ?? 0, location: res.headers.location ?? '' }));
    });
    req.on('error', fail);
    req.end(form?.body);
  });
}

/** The ids of the realm's clients that are URLs, or null when Keycloak cannot be asked. */
async function urlClients(): Promise<string[] | null> {
  const found = (await keycloakGet(`/admin/realms/${REALM}/clients?clientId=${encodeURIComponent('://')}&search=true&max=1000`)) as
    | Array<{ clientId: string }>
    | null;
  return found?.map((c) => c.clientId).filter((id) => id.includes('://')).sort() ?? null;
}

/**
 * Every way found to hand Keycloak a document that is not on the list: other
 * paths and hosts, other spellings of them, and requests written so that two
 * readers may see two clients. The last kind is tried with a listed document
 * too, which would otherwise reach Keycloak without the consent gate, and has
 * to be answered 400.
 */
function uninvited(): Array<{ what: string; status?: number | string; send: () => ReturnType<typeof raw> }> {
  const endpoint = `/realms/${REALM}/protocol/openid-connect`;
  const rest = new URLSearchParams({
    response_type: 'code', redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect', scope: 'openid', state: 'x',
    code_challenge: pkce().challenge, code_challenge_method: 'S256',
  }).toString();
  let n = 0;
  /** A path on a listed host that serves a valid document for whatever id is asked for. */
  const fresh = () => `https://chatgpt.com/oauth/e2e${stamp}x${(n += 1)}/client.json`;
  const q = (id: string) => `client_id=${encodeURIComponent(id)}&${rest}`;
  const get = (what: string, path: string) => ({ what, send: () => raw('GET', path) });
  const form = 'application/x-www-form-urlencoded';
  const hidden = [
    { which: 'an unlisted document', id: fresh, plain: 403 },
    { which: 'a listed document', id: () => 'https://claude.ai/oauth/claude-code-client-metadata', plain: `${AUTH_GATEWAY_URL}/` },
  ].flatMap(({ which, id, plain }) => {
    const at = (query: string) => `${endpoint}/auth?${query}`;
    const written = (what: string, path: string) => ({ ...get(`${which} ${what}`, path), status: 400 });
    const posted = (what: string, body: string) => ({
      what: `${which} ${what}`, status: 400, send: () => raw('POST', `${endpoint}/auth`, { body, type: form }),
    });
    return [
      written('behind an equals sign', at(`=${q(id())}`)),
      written('behind two equals signs', at(`==${q(id())}`)),
      written('behind an equals sign, as the second parameter', at(`a=1&=${q(id())}`)),
      written('behind an equals sign, after a harmless client', at(`client_id=account&=${q(id())}`)),
      written('behind a second question mark', at(`?${q(id())}`)),
      // Traefik writes `&` for a semicolon in a query before it asks or passes
      // it on, so this one is the plain request to both readers.
      { ...written('behind a semicolon', at(`a=1;${q(id())}`)), status: plain },
      written('behind a hash', at(`a=1#&${q(id())}`)),
      { ...written('after an empty parameter', at(`a=1&&${q(id())}`)), status: plain },
      { ...written('between empty parameters', at(`&&${q(id())}&`)), status: plain },
      written('behind an equals sign, after an empty parameter', at(`client_id=account&&=${q(id())}`)),
      written('under an escaped name', at(q(id()).replace('client_id=', 'client%5Fid='))),
      written('under a name in capitals', at(q(id()).replace('client_id=', 'CLIENT_ID='))),
      written('beside a broken escape', at(`z=%zz&${q(id())}`)),
      posted('in a form, behind an equals sign', `=${q(id())}`),
      posted('in a form, behind a semicolon', `a=1;${q(id())}`),
    ];
  });
  return [
    ...hidden,
    get('a hash on the endpoint', `${endpoint}/auth#?${q(fresh())}`),
    get('an escaped question mark', `${endpoint}/auth%3F${q(fresh())}`),
    get('another path on a listed host', `${endpoint}/auth?${q(fresh())}`),
    get('a listed document with a query', `${endpoint}/auth?${q('https://chatgpt.com/oauth/client.json?x=1')}`),
    get('a listed document with a port', `${endpoint}/auth?${q('https://chatgpt.com:443/oauth/client.json')}`),
    get('a listed document with its host in capitals', `${endpoint}/auth?${q('https://CHATGPT.com/oauth/client.json')}`),
    get('a listed document behind a dot segment', `${endpoint}/auth?${q('https://chatgpt.com/x/../oauth/client.json')}`),
    get('another host', `${endpoint}/auth?${q('https://example.com/client.json')}`),
    get('a trailing slash on the endpoint', `${endpoint}/auth/?${q(fresh())}`),
    get('the endpoint with an escaped letter', `${endpoint}/%61uth?${q(fresh())}`),
    get('the realm with an escaped letter', `/realms/%73${REALM.slice(1)}/protocol/openid-connect/auth?${q(fresh())}`),
    get('a doubled slash', `/realms//${REALM}/protocol//openid-connect/auth?${q(fresh())}`),
    get('a dot segment in the path', `/realms/${REALM}/x/../protocol/openid-connect/auth?${q(fresh())}`),
    get('a path parameter', `${endpoint}/auth;a=b?${q(fresh())}`),
    get('a harmless client named first', `${endpoint}/auth?client_id=account&${q(fresh())}`),
    get('a harmless client named last, past what Keycloak reads', `${endpoint}/auth?${q(fresh())}${'&a'.repeat(1100)}&client_id=account`),
    get('the registration page', `${endpoint}/registrations?${q(fresh())}`),
    get('the reset page', `${endpoint}/forgot-credentials?${q(fresh())}`),
    { what: 'HEAD', send: () => raw('HEAD', `${endpoint}/auth?${q(fresh())}`) },
    { what: 'a posted form', send: () => raw('POST', `${endpoint}/auth`, { body: q(fresh()), type: form }) },
    {
      what: 'a posted form beside a harmless query',
      send: () => raw('POST', `${endpoint}/auth?client_id=account`, { body: q(fresh()), type: form }),
    },
    {
      // IBM037 spells the parameter in bytes that are no `client_id` in UTF-8.
      what: 'a posted form in another character set',
      send: () => raw('POST', `${endpoint}/auth`, {
        body: `%83%93%89%85%95%A3%6D%89%84=${ebcdic(fresh())}&${rest}`, type: `${form}; charset=IBM037`,
      }),
    },
    { what: 'a posted form Traefik would not read to its end', send: () => raw('POST', `${endpoint}/auth`, { body: `a=${'a'.repeat(70_000)}&${q(fresh())}`, type: form }) },
  ];
}

/** Percent-encoded IBM037, for the characters a document's URL has. */
function ebcdic(text: string): string {
  const map: Record<string, number> = { ':': 0x7a, '/': 0x61, '.': 0x4b, '-': 0x60 };
  const code = (c: string): number => {
    if (c in map) return map[c];
    if (c >= '0' && c <= '9') return 0xf0 + Number(c);
    const i = c.charCodeAt(0) - 97;
    return i < 9 ? 0x81 + i : i < 18 ? 0x91 + i - 9 : 0xa2 + i - 18;
  };
  return [...text].map((c) => `%${code(c).toString(16).toUpperCase().padStart(2, '0')}`).join('');
}

// ── The suite ──────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const emailA = `mcp-e2e-a-${stamp}@example.test`;
  const emailB = `mcp-e2e-b-${stamp}@example.test`;
  const users: string[] = [];
  const clients: Registered[] = [];
  let browser: Browser | undefined;
  let appRegistered = false;

  console.log('MCP OAuth: the consent gate is never bypassed');
  console.log(`  gateway  ${AUTH_GATEWAY_URL}`);
  console.log(`  realm    ${KEYCLOAK_URL}/realms/${REALM}`);
  console.log(`  app      ${APP_ID}${EXAMPLE_URL ? ` at ${EXAMPLE_URL}` : ''}`);
  console.log(`  callback ${CALLBACK}\n`);

  try {
    // ── 1. Discovery ─────────────────────────────────────────────────────
    console.log('1. Discovery, as an MCP client does it...');
    let resource = process.env.MCP_RESOURCE ?? '';
    let issuer = `${KEYCLOAK_URL}/realms/${REALM}`;
    let appScopes: string[] = [];
    if (OWN_APP) {
      await registerFixtureApp({
        platformUrl: PLATFORM_API_URL, adminKey: ADMIN_KEY, appId: APP_ID,
        displayName: 'MCP OAuth E2E', baseDomain: BASE_DOMAIN, port: PORT,
        declaration: {
          mcp: {
            resourceUrl: `http://${APP_ID}.${BASE_DOMAIN}:${PORT}/mcp`,
            scopes: [
              { name: `${APP_ID}:items:read`, displayName: { en: 'View your items' } },
              { name: `${APP_ID}:items:write`, displayName: { en: 'Create and change items' } },
            ],
            dcr: { enabled: true, maxClients: 50, consentRequired: true },
          },
        },
      });
      appRegistered = true;
    }
    if (EXAMPLE_URL) {
      const prm = await call('GET', `${EXAMPLE_URL}/.well-known/oauth-protected-resource/mcp`);
      require_(prm.status === 200, "the app's protected-resource metadata could not be read", prm);
      resource = String(prm.body.resource ?? '');
      issuer = String((prm.body.authorization_servers as string[] | undefined)?.[0] ?? issuer);
      appScopes = (prm.body.scopes_supported as string[] | undefined) ?? [];
      check(issuer === `${KEYCLOAK_URL}/realms/${REALM}`, "the app's RFC 9728 metadata names the realm issuer", prm.body);
    }
    const app = await admin('GET', `${PLATFORM_API_URL}/api/v1/apps/${APP_ID}`);
    require_(app.status === 200, `app ${APP_ID} is not registered on this stack`, app);
    const appRecord = ((app.body.data ?? app.body) as Record<string, unknown>);
    const mcp = ((appRecord.config as Record<string, unknown> | undefined)?.mcp ?? {}) as {
      resourceUrl?: string;
      scopes?: Array<{ name: string }>;
    };
    if (!resource) resource = mcp.resourceUrl ?? '';
    if (appScopes.length === 0) appScopes = (mcp.scopes ?? []).map((s) => s.name);
    require_(Boolean(resource) && appScopes.length > 0, `app ${APP_ID} declares no mcp block`, mcp);
    console.log(`  resource ${resource}; scopes ${appScopes.join(' ')}`);

    const issuerUrl = new URL(issuer);
    const asUrl = `${issuerUrl.origin}/.well-known/oauth-authorization-server${issuerUrl.pathname}`;
    const as = await call('GET', asUrl);
    require_(as.status === 200, 'the RFC 8414 path-insertion document could not be read', { asUrl, as });
    const MCP_GATE = `${AUTH_GATEWAY_URL}/api/v1/_mcp/realms/${REALM}/auth`;
    check(as.body.issuer === issuer, 'the path-insertion document keeps the issuer — RFC 8414 § 3.3 passes', as.body.issuer);
    check(
      as.body.authorization_endpoint === MCP_GATE,
      "and names the gateway's MCP gate as the authorization endpoint",
      as.body.authorization_endpoint,
    );
    check(
      String(as.body.token_endpoint).startsWith(`${issuer}/`) &&
        String(as.body.registration_endpoint).startsWith(`${issuer}/`),
      'with PUBLIC token and registration endpoints, not the internal origin the gateway asked over',
      { token: as.body.token_endpoint, registration: as.body.registration_endpoint },
    );
    const oidc = await call('GET', `${issuerUrl.origin}/.well-known/openid-configuration${issuerUrl.pathname}`);
    check(
      oidc.body.issuer === issuer && oidc.body.authorization_endpoint === MCP_GATE,
      'the openid-configuration path-insertion document is steered the same way',
      { issuer: oidc.body.issuer, auth: oidc.body.authorization_endpoint },
    );
    const master = await call('GET', `${issuerUrl.origin}/.well-known/oauth-authorization-server/realms/master`);
    check(master.status === 404, 'master is not served', master.status);
    const realmPath = await call('GET', `${issuer}/.well-known/openid-configuration`);
    check(
      realmPath.body.authorization_endpoint === `${issuer}/protocol/openid-connect/auth`,
      "the realm-path document every app's OIDC library reads is Keycloak's own, unchanged",
      realmPath.body.authorization_endpoint,
    );

    // ── 2. Registration ──────────────────────────────────────────────────
    console.log('\n2. Dynamic client registration...');
    const scope = [...appScopes, 'offline_access'].join(' ');
    const reg = await call('POST', String(as.body.registration_endpoint), {
      body: {
        client_name: `MCP e2e ${stamp}`,
        redirect_uris: [CALLBACK],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        scope,
      },
    });
    require_(reg.status === 201 && typeof reg.body.client_id === 'string', 'anonymous registration failed', reg);
    const client: Registered = {
      clientId: String(reg.body.client_id),
      registrationAccessToken: reg.body.registration_access_token as string | undefined,
      registrationClientUri: reg.body.registration_client_uri as string | undefined,
    };
    clients.push(client);
    check(true, `a public client with a loopback redirect registers anonymously (${client.clientId})`);

    const kcClients = (await keycloakGet(
      `/admin/realms/${REALM}/clients?clientId=${encodeURIComponent(client.clientId)}`,
    )) as Array<Record<string, unknown>> | null;
    const kcClient = kcClients?.[0];
    check(kcClient?.consentRequired === true, 'the registered client is consent-gated', kcClient?.consentRequired);
    check(
      (kcClient?.attributes as Record<string, string> | undefined)?.['pkce.code.challenge.method'] === 'S256',
      'and configured for PKCE S256 by the mcp-dcr-pkce client policy',
      (kcClient?.attributes as Record<string, string> | undefined)?.['pkce.code.challenge.method'],
    );
    if (kcClient?.id) {
      const def = (await keycloakGet(`/admin/realms/${REALM}/clients/${kcClient.id}/default-client-scopes`)) as Array<{ name: string }> | null;
      const opt = (await keycloakGet(`/admin/realms/${REALM}/clients/${kcClient.id}/optional-client-scopes`)) as Array<{ name: string }> | null;
      console.log(`  (the client's default scopes: ${(def ?? []).map((s) => s.name).join(' ')})`);
      console.log(`  (the client's optional scopes: ${(opt ?? []).map((s) => s.name).join(' ')})`);
      check(
        appScopes.every((s) => [...(def ?? []), ...(opt ?? [])].some((x) => x.name === s)),
        "the app's MCP scopes are available to the registered client",
        { def, opt },
      );
    }

    const register = async (body: Record<string, unknown>) => {
      // Traefik allows five of these a second.
      await new Promise((next) => setTimeout(next, 300));
      const res = await call('POST', String(as.body.registration_endpoint), { body });
      if (typeof res.body.client_id === 'string') {
        clients.push({
          clientId: res.body.client_id,
          registrationAccessToken: res.body.registration_access_token as string | undefined,
          registrationClientUri: res.body.registration_client_uri as string | undefined,
        });
      }
      return res;
    };
    const evil = await register({
      client_name: `MCP e2e evil ${stamp}`,
      redirect_uris: ['https://evil.example/cb'],
      token_endpoint_auth_method: 'none',
      scope,
    });
    check(
      evil.status >= 400 && evil.body.client_id === undefined,
      'a client whose redirect URI is on an untrusted host is REFUSED — Trusted Hosts was narrowed, not deleted',
      { status: evil.status, body: evil.body },
    );
    const evilLogo = await register({
      client_name: `MCP e2e logo ${stamp}`,
      redirect_uris: [CALLBACK],
      logo_uri: 'https://evil.example/logo.png',
      token_endpoint_auth_method: 'none',
      scope,
    });
    check(evilLogo.status >= 400 && evilLogo.body.client_id === undefined, 'and so is one whose logo is', { status: evilLogo.status, body: evilLogo.body });

    const said = [...REGISTRATIONS];
    if (EXPECT_CIMD !== 'skip') {
      for (const doc of DOCUMENTS) {
        const { client_id: id, ...metadata } = (await call('GET', doc.url)).body;
        require_(id === doc.url, `${doc.name}: the vendor's document could not be read`, metadata);
        const { body, without } = asRegistration(metadata);
        const left = without.length > 0 ? `, without ${without.join(' and ')}` : '';
        said.push({ name: `${doc.name}, as its metadata document says${left}`, body });
        if (without.length === 0) continue;
        const asIs = await register(metadata);
        check(asIs.status === 400, `${doc.name}: Keycloak takes that document word for word for no registration`, { status: asIs.status, body: asIs.body });
      }
    }
    for (const { name, body } of said) {
      const res = await register({ scope, ...body });
      check(res.status === 201, `${name}: registers`, { status: res.status, body: res.body });
      if (!(body.grant_types as string[] | undefined)?.includes('urn:ietf:params:oauth:grant-type:device_code')) continue;
      const device = await fetch(`${issuer}/protocol/openid-connect/auth/device`, {
        method: 'POST',
        body: new URLSearchParams({ client_id: String(res.body.client_id), scope }),
      });
      const code = (await device.json().catch(() => ({}))) as { expires_in?: number };
      check(!device.ok || Number(code.expires_in) <= 1, `${name}: a device code it asks for is over before anybody can enter it`, { status: device.status, expiresIn: code.expires_in });
    }

    const noPkce = await fetch(
      `${issuer}/protocol/openid-connect/auth?${new URLSearchParams({
        response_type: 'code', client_id: client.clientId, redirect_uri: CALLBACK, scope, state: 'x',
      })}`,
      { redirect: 'manual' },
    );
    const noPkceTo = noPkce.headers.get('location') ?? '';
    check(
      noPkceTo.startsWith(CALLBACK) && new URL(noPkceTo).searchParams.get('error') === 'invalid_request',
      'and the registered client cannot authorize at Keycloak without a PKCE challenge',
      { status: noPkce.status, location: noPkceTo },
    );

    // ── 3. The gate appears ──────────────────────────────────────────────
    console.log('\n3. A fresh user, documents outstanding, authorizes...');
    const userA = await createUser(emailA);
    users.push(userA);
    const before = await consentStatus(userA);
    check(
      before.status === 200 && before.body.complete === false && before.body.gate === 'enabled',
      "platform-api says the user's consent is NOT complete before the sign-in",
      before,
    );

    // The stack and nothing else: a code sent to a vendor's redirect must not
    // leave this machine, and Playwright does not route what a page is
    // redirected to.
    browser = await chromium.launch({
      headless: HEADLESS,
      args: [`--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ${new URL(KEYCLOAK_URL).hostname}, EXCLUDE *.${BASE_DOMAIN}, EXCLUDE localhost, EXCLUDE 127.0.0.1`],
    });
    const a = await freshPage(browser);
    const pA = pkce();
    const stateA = `e2e-a-${stamp}`;
    const { loginUrl } = await loginThrough(
      a.page,
      authorizeUrl(String(as.body.authorization_endpoint), client.clientId, scope, resource, pA, stateA),
      emailA,
    );
    check(
      new URL(loginUrl).searchParams.get('client_id') === `${APP_ID}-app`,
      "the login page is the app's own — the login hop runs under its client",
      loginUrl,
    );
    const gatePresent = (await a.page.locator('#consent-accept').count()) > 0;
    check(gatePresent, "the sign-in is stopped on the stack's consent gate", a.page.url());
    require_(gatePresent, 'no gate page, so nothing further can be proved', a.page.url());
    const boxes = a.page.locator('[data-doc]');
    for (let i = 0; i < (await boxes.count()); i += 1) await boxes.nth(i).check();
    await a.page.click('#consent-accept');
    await a.page.waitForLoadState('domcontentloaded', { timeout: 60_000 });

    const toCallbackA = callbackRequest(a.page);
    const grant = a.page.locator('#kc-login, [name="accept"]');
    await grant.first().waitFor({ state: 'visible', timeout: 60_000 });
    check(
      a.page.url().startsWith(`${issuer}/`),
      "after the gate, Keycloak's own consent screen for the registered client",
      a.page.url(),
    );
    await grant.first().click();
    const callbackA = new URL((await toCallbackA).url());
    const code = callbackA.searchParams.get('code') ?? '';
    check(Boolean(code), "the client's loopback redirect receives a code", callbackA.toString());
    check(callbackA.searchParams.get('state') === stateA, 'with its own state', callbackA.searchParams.get('state'));
    check(callbackA.searchParams.get('iss') === issuer, 'and the issuer as iss (RFC 9207)', callbackA.searchParams.get('iss'));
    await a.context.close();

    // ── 4. The token ─────────────────────────────────────────────────────
    console.log('\n4. Redeeming the code...');
    const tokenRes = await fetch(String(as.body.token_endpoint), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: CALLBACK,
        client_id: client.clientId,
        code_verifier: pA.verifier,
        resource,
      }).toString(),
    });
    const tokens = (await tokenRes.json()) as Record<string, unknown>;
    require_(tokenRes.ok && typeof tokens.access_token === 'string', 'the code could not be redeemed', tokens);
    const claims = decodeJwt(String(tokens.access_token));
    const aud = (Array.isArray(claims.aud) ? claims.aud : [claims.aud]) as string[];
    const granted = String(claims.scope ?? '').split(' ');
    console.log(`  (aud ${JSON.stringify(claims.aud)}; scope "${claims.scope}"; typ ${claims.typ})`);
    check(aud.includes(resource), "the access token's aud carries the app's resource", claims.aud);
    check(appScopes.every((s) => granted.includes(s)), 'and both MCP scopes', claims.scope);
    check(claims.email === emailA, "and the user's email, to create an account from", claims.email);
    check(claims.email_verified === true, 'and email_verified, as a boolean', claims.email_verified);
    check(claims.typ === 'Bearer', 'and typ Bearer', claims.typ);
    check(claims.iss === issuer, 'issued by the realm', claims.iss);
    check(claims.sub === userA, 'for the user who passed the gate', claims.sub);

    // ── 5. The lock agrees ───────────────────────────────────────────────
    console.log('\n5. The consent status an MCP resource server checks...');
    const after = await consentStatus(userA);
    check(
      after.status === 200 && after.body.complete === true && (after.body.outstanding as unknown[]).length === 0,
      "platform-api says the user's consent IS complete after the gate",
      after,
    );
    const bad = await admin('GET', `${PLATFORM_API_URL}/api/v1/apps/${APP_ID}/users/not-a-uuid/consent/status`);
    const unknownApp = await admin('GET', `${PLATFORM_API_URL}/api/v1/apps/no-such-app-${stamp}/users/${userA}/consent/status`);
    check(bad.status === 400 && unknownApp.status === 404, '400 for a user id that is not a uuid, 404 for an unknown app', {
      bad: bad.status,
      unknown: unknownApp.status,
    });

    // ── 6. The app accepts it ────────────────────────────────────────────
    if (EXAMPLE_URL) {
      console.log("\n6. The app's own /mcp, with the token...");
      const token = String(tokens.access_token);
      const init = await mcpCall(`${EXAMPLE_URL}/mcp`, token, {
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mcp-oauth-e2e', version: '1' } },
      });
      const listed = await mcpCall(
        `${EXAMPLE_URL}/mcp`,
        token,
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_sites', arguments: {} } },
        init.session,
      );
      check(
        listed.status === 200 && listed.body !== null && listed.body.error === undefined &&
          (listed.body.result as Record<string, unknown> | undefined)?.isError !== true,
        'tools/call list_sites succeeds with the token',
        { initialize: init.status, status: listed.status, body: listed.body ?? listed.raw.slice(0, 300) },
      );

      // Lazy authentication: no credential is needed to connect, only for a
      // call that needs an account -- and that call is what starts a sign-in.
      const anonInit = await anonymousMcp(`${EXAMPLE_URL}/mcp`, {
        jsonrpc: '2.0', id: 3, method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mcp-oauth-e2e', version: '1' } },
      });
      check(anonInit.status === 200, 'a client connects to /mcp without any credential', anonInit.status);
      const anonList = await anonymousMcp(`${EXAMPLE_URL}/mcp`, {
        jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_sites', arguments: {} },
      });
      check(
        anonList.status === 401 &&
          anonList.challenge.includes(`resource_metadata="${EXAMPLE_URL}/.well-known/oauth-protected-resource/mcp"`) &&
          anonList.challenge.includes('scope="') && !anonList.challenge.includes('error='),
        'a call that needs an account is answered 401 with the sign-in challenge',
        { status: anonList.status, challenge: anonList.challenge },
      );

      // The edit password stays a way in, beside tokens and OAuth.
      const created = await mcpCall(`${EXAMPLE_URL}/mcp`, token, {
        jsonrpc: '2.0', id: 5, method: 'tools/call',
        params: { name: 'create_site', arguments: { files: [{ path: 'index.html', text: '<h1>mcp e2e</h1>' }] } },
      });
      const site = toolJson(created.body);
      const editId = String(site?.edit_id ?? '');
      const editPassword = String(site?.edit_password ?? '');
      check(Boolean(editId && editPassword), 'create_site with the token returns an edit id and an edit password', created.raw.slice(0, 300));
      if (editId && editPassword) {
        const byPassword = await anonymousMcp(`${EXAMPLE_URL}/mcp`, {
          jsonrpc: '2.0', id: 6, method: 'tools/call',
          params: { name: 'get_site', arguments: { edit_id: editId, edit_password: editPassword } },
        });
        check(
          byPassword.status === 200 && byPassword.body !== null &&
            (byPassword.body.result as Record<string, unknown> | undefined)?.isError !== true,
          'a site tool with its edit_password works WITHOUT any token',
          { status: byPassword.status, body: byPassword.body ?? byPassword.raw.slice(0, 300) },
        );
        const noPassword = await anonymousMcp(`${EXAMPLE_URL}/mcp`, {
          jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'get_site', arguments: { edit_id: editId } },
        });
        check(noPassword.status === 401, 'the same tool without a password or a token is a sign-in challenge', noPassword.status);

        // An OAuth token is for /mcp; the JSON API does not take it.
        const rest = await fetch(`${EXAMPLE_URL}/api/sites/${editId}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        });
        check(rest.status === 401 || rest.status === 403, 'the JSON API refuses the OAuth token (it is for /mcp only)', rest.status);

        const removed = await mcpCall(`${EXAMPLE_URL}/mcp`, token, {
          jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'delete_site', arguments: { edit_id: editId } },
        });
        check(
          removed.status === 200 && (removed.body?.result as Record<string, unknown> | undefined)?.isError !== true,
          'and the token deletes the site it created, over /mcp',
          { status: removed.status, body: removed.body ?? removed.raw.slice(0, 300) },
        );
      }
    } else {
      console.log('\n6. skip EXAMPLE_URL is not set; the app\'s /mcp is not called');
    }

    // ── 7. Declining ─────────────────────────────────────────────────────
    console.log('\n7. A second fresh user declines...');
    const userB = await createUser(emailB);
    users.push(userB);
    const b = await freshPage(browser);
    const stateB = `e2e-b-${stamp}`;
    await loginThrough(
      b.page,
      authorizeUrl(String(as.body.authorization_endpoint), client.clientId, scope, resource, pkce(), stateB),
      emailB,
    );
    check((await b.page.locator('#consent-decline').count()) > 0, 'the gate page offers a decline', b.page.url());
    const toCallbackB = callbackRequest(b.page);
    await b.page.click('#consent-decline');
    const callbackB = new URL((await toCallbackB).url());
    check(callbackB.searchParams.get('error') === 'access_denied', "the client's redirect gets error=access_denied", callbackB.toString());
    check(callbackB.searchParams.get('iss') === issuer, 'with iss', callbackB.searchParams.get('iss'));
    check(callbackB.searchParams.get('state') === stateB, 'and its state', callbackB.searchParams.get('state'));
    check(!callbackB.searchParams.has('code'), 'and no code', callbackB.toString());
    const declined = await consentStatus(userB);
    check(declined.body.complete === false, 'and the declining user stays incomplete', declined.body);
    await b.context.close();

    // -- 8. Skipping the gate gets nothing --------------------------------
    // A client that ignores the steered metadata and sends the browser to
    // Keycloak's OWN authorization endpoint does get a token: steering is
    // not a lock. The lock is the resource server asking the stack.
    if (EXAMPLE_URL) {
      console.log('\n8. A third fresh user goes straight to Keycloak, around the gate...');
      const emailC = `mcp-e2e-c-${stamp}@example.test`;
      const userC = await createUser(emailC);
      users.push(userC);
      const c = await freshPage(browser);
      const pC = pkce();
      const stateC = `e2e-c-${stamp}`;
      await loginThrough(
        c.page,
        authorizeUrl(`${issuer}/protocol/openid-connect/auth`, client.clientId, scope, resource, pC, stateC),
        emailC,
      );
      check((await c.page.locator('#consent-accept').count()) === 0, 'Keycloak alone shows no gate page', c.page.url());
      const toCallbackC = callbackRequest(c.page);
      const grantC = c.page.locator('#kc-login, [name="accept"]');
      await grantC.first().waitFor({ state: 'visible', timeout: 60_000 });
      await grantC.first().click();
      const codeC = new URL((await toCallbackC).url()).searchParams.get('code') ?? '';
      await c.context.close();
      const tokenResC = await fetch(String(as.body.token_endpoint), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code', code: codeC, redirect_uri: CALLBACK,
          client_id: client.clientId, code_verifier: pC.verifier, resource,
        }).toString(),
      });
      const tokensC = (await tokenResC.json()) as Record<string, unknown>;
      check(tokenResC.ok && typeof tokensC.access_token === 'string', 'the bypass does yield a token from Keycloak', tokensC.error);
      const statusC = await consentStatus(userC);
      check(statusC.body.complete === false, 'but platform-api knows the person accepted nothing', statusC.body);
      if (typeof tokensC.access_token === 'string') {
        const refused = await mcpCall(`${EXAMPLE_URL}/mcp`, String(tokensC.access_token), {
          jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'list_sites', arguments: {} },
        });
        check(refused.status === 401, 'and the app REFUSES the token: the consent gate cannot be skipped', {
          status: refused.status,
          body: refused.raw.slice(0, 200),
        });
      }
    }

    // ── 9. Client metadata documents ─────────────────────────────────────
    const straight = (clientId: string) =>
      `${new URL(issuer).pathname}/protocol/openid-connect/auth?${new URL(
        authorizeUrl(issuer, clientId, scope, resource, pkce(), 'straight'),
      ).searchParams}`;
    const offered = (document: Json['body']) => document.client_id_metadata_document_supported === true;
    const appDocument = await call('GET', `${AUTH_GATEWAY_URL}/api/v1/${APP_ID}/.well-known/openid-configuration`);
    check(appDocument.status === 200 && !offered(appDocument.body), "the app's own discovery document never offers client metadata documents", appDocument);
    if (EXPECT_CIMD === 'skip') {
      console.log('\n9. skip EXPECT_CIMD=skip; the real client metadata documents are not used');
    } else if (EXPECT_CIMD === 'off') {
      console.log('\n9. Client metadata documents, switched off...');
      check(!offered(as.body), 'discovery does not offer them', as.body.client_id_metadata_document_supported);
      check(!offered(realmPath.body), "and Keycloak's own document does not either", realmPath.body.client_id_metadata_document_supported);
      for (const doc of DOCUMENTS) {
        const direct = await raw('GET', straight(doc.url));
        const gate = await fetch(authorizeUrl(MCP_GATE, doc.url, scope, resource, pkce(), 'off'), { redirect: 'manual' });
        check(direct.status === 403 && gate.status === 403, `${doc.name} is refused, at Keycloak's door and at the gate`, { direct, gate: gate.status });
      }
    } else {
      console.log("\n9. The vendors' own client metadata documents...");
      check(offered(as.body), 'discovery offers them', as.body.client_id_metadata_document_supported);
      check(
        ((as.body.token_endpoint_auth_methods_supported as string[] | undefined) ?? []).includes('none'),
        'and the method a public client signs in with',
        as.body.token_endpoint_auth_methods_supported,
      );
      check(as.body.authorization_response_iss_parameter_supported === true, 'and iss, without which ChatGPT names another document');

      const emailD = `mcp-e2e-d-${stamp}@example.test`;
      const userD = await createUser(emailD);
      users.push(userD);
      const d = await freshPage(browser);
      let signedIn = false;
      for (const doc of DOCUMENTS) {
        console.log(`  ${doc.name}: ${doc.url}`);
        const published = await call('GET', doc.url);
        require_(published.status === 200 && published.body.client_id === doc.url, `${doc.name}: the vendor's document could not be read`, published);
        const redirectUri = doc.redirect(published.body.redirect_uris as string[]);
        const method = String(published.body.token_endpoint_auth_method ?? 'client_secret_basic');

        const direct = await raw('GET', straight(doc.url));
        check(
          direct.status === 302 && direct.location.startsWith(`${MCP_GATE}?`) &&
            new URL(direct.location).searchParams.get('client_id') === doc.url,
          'sent straight to Keycloak, it comes back to the gate',
          direct,
        );

        // One page for each: the last one ended at a redirect nobody answers.
        const page = await d.context.newPage();
        const p = pkce();
        const state = `e2e-d-${stamp}`;
        const url = authorizeUrl(String(as.body.authorization_endpoint), doc.url, scope, resource, p, state, redirectUri);
        if (!signedIn) {
          await loginThrough(page, url, emailD);
          const boxesD = page.locator('[data-doc]');
          check((await page.locator('#consent-accept').count()) > 0, "the sign-in is stopped on the stack's consent gate", page.url());
          for (let i = 0; i < (await boxesD.count()); i += 1) await boxesD.nth(i).check();
          await page.click('#consent-accept');
          signedIn = true;
        } else {
          // Signed in and nothing outstanding: the account selector.
          await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
          await page.locator(`a[href^="${issuer}/protocol/openid-connect/auth"]`).first().click();
        }
        const grantD = page.locator('#kc-login, [name="accept"]');
        await grantD.first().waitFor({ state: 'visible', timeout: 60_000 });
        const title = await page.locator('body').innerText();
        check(title.includes(String(published.body.client_name)), `Keycloak's consent screen names it "${published.body.client_name}"`, title.slice(0, 200));
        if (SHOTS_DIR) {
          await page.screenshot({ path: join(SHOTS_DIR, `consent-${doc.name.toLowerCase().replace(/[^a-z]+/g, '-')}.png`), fullPage: true });
        }
        const back = page.waitForRequest((r) => r.url().startsWith(redirectUri), { timeout: 60_000 });
        await grantD.first().click();
        const answer = new URL((await back).url());
        const codeD = answer.searchParams.get('code') ?? '';
        check(
          Boolean(codeD) && answer.searchParams.get('state') === state && answer.searchParams.get('iss') === issuer,
          `the redirect in the document receives a code, the state and iss (${redirectUri})`,
          answer.toString(),
        );

        const redeem = async (body: Record<string, string>) => {
          const res = await fetch(String(as.body.token_endpoint), {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ client_id: doc.url, ...body }).toString(),
          });
          return { status: res.status, body: (await res.json()) as Record<string, unknown> };
        };
        const redeemed = await redeem({
          grant_type: 'authorization_code', code: codeD, redirect_uri: redirectUri, code_verifier: p.verifier, resource,
        });
        if (method === 'none') {
          const tokenD = typeof redeemed.body.access_token === 'string' ? decodeJwt(redeemed.body.access_token) : {};
          check(
            redeemed.status === 200 && [tokenD.aud].flat().includes(resource) && tokenD.azp === doc.url && tokenD.sub === userD,
            "and the code becomes a token for the app's resource",
            redeemed.status === 200 ? tokenD : redeemed,
          );
          const renewed = await redeem({ grant_type: 'refresh_token', refresh_token: String(redeemed.body.refresh_token) });
          check(renewed.status === 200 && typeof renewed.body.access_token === 'string', 'which it can refresh', renewed);
        } else {
          check(redeemed.status >= 400, `and nobody without its key (${method}) can redeem it; the token itself is NOT proved here`, redeemed);
        }
        await page.close();
        // Traefik allows five token requests a second.
        await new Promise((next) => setTimeout(next, 500));
      }
      await d.context.close();

      const listed = DOCUMENTS.map((doc) => doc.url).sort();
      const before9 = await urlClients();
      check(before9 !== null && listed.every((id) => before9.includes(id)), 'each of them is one client in the realm', before9);
      for (const attempt of uninvited()) {
        const res = await attempt.send();
        check(
          typeof attempt.status === 'string' ? res.status === 302 && res.location.startsWith(attempt.status)
            : attempt.status ? res.status === attempt.status : res.status !== 429 && res.status !== 200,
          `${attempt.what}: no login page (${res.status})`,
          res,
        );
        // Traefik allows twenty of these a second.
        await new Promise((next) => setTimeout(next, 100));
      }
      const after9 = await urlClients();
      check(after9 !== null && JSON.stringify(after9) === JSON.stringify(before9), 'and none of these requests left a client in the realm', { before9, after9 });
    }
  } finally {
    await browser?.close().catch(() => {});
    if (!process.env.KEEP_MCP_ARTIFACTS) {
      for (const c of clients) {
        if (c.registrationClientUri && c.registrationAccessToken) {
          const gone = await fetch(c.registrationClientUri, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${c.registrationAccessToken}` },
          }).catch(() => null);
          console.log(`Removed client ${c.clientId} (${gone?.status ?? 'failed'}).`);
          await new Promise((next) => setTimeout(next, 300));
        }
      }
      for (const userId of users) {
        const gone = await admin('DELETE', `${AUTH_GATEWAY_URL}/api/v1/${APP_ID}/users/${userId}`);
        console.log(`Removed user ${userId} (${gone.status}).`);
      }
      if (users.length > 0) {
        await sql(`delete from consent_records where user_id in (${users.map((u) => `'${u}'`).join(', ')})`).catch(() => []);
      }
      if (appRegistered) {
        console.log(`Removed the app ${APP_ID} (${await removeFixtureApp({ platformUrl: PLATFORM_API_URL, adminKey: ADMIN_KEY, appId: APP_ID })}).`);
      }
    }
  }

  console.log(`\n${checks - failures.length}/${checks} checks passed.`);
  if (failures.length > 0) {
    console.log('\nFailed:');
    for (const f of failures) console.log(`  - ${f}`);
  }
  process.exit(failures.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
