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
 *
 * Everything it creates — two users, their consent records, two registered
 * clients — is removed afterwards.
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
 */

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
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

function authorizeUrl(endpoint: string, clientId: string, scope: string, resource: string, p: Pkce, state: string): string {
  const url = new URL(endpoint);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: CALLBACK,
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
  await context.route(`http://localhost:${CALLBACK_PORT}/**`, (route) =>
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

    const register = async (name: string, uris: Record<string, unknown>) => {
      const res = await call('POST', String(as.body.registration_endpoint), {
        body: { client_name: `MCP e2e ${name} ${stamp}`, token_endpoint_auth_method: 'none', scope, ...uris },
      });
      if (typeof res.body.client_id === 'string') {
        clients.push({
          clientId: res.body.client_id,
          registrationAccessToken: res.body.registration_access_token as string | undefined,
          registrationClientUri: res.body.registration_client_uri as string | undefined,
        });
      }
      return { status: res.status, body: res.body };
    };
    const evil = await register('evil', { redirect_uris: ['https://evil.example/cb'] });
    check(
      evil.status >= 400 && evil.body.client_id === undefined,
      'a client whose redirect URI is on an untrusted host is REFUSED — Trusted Hosts was narrowed, not deleted',
      evil,
    );
    const evilLogo = await register('evil logo', { redirect_uris: [CALLBACK], logo_uri: 'https://evil.example/logo.png' });
    check(evilLogo.status >= 400 && evilLogo.body.client_id === undefined, 'and so is one whose logo is', evilLogo);
    const chatgpt = await register('chatgpt', {
      redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
      client_uri: 'https://chatgpt.com',
      logo_uri: 'https://persistent.oaistatic.com/sonic/misc/openai-logo.png',
    });
    check(chatgpt.status === 201, 'one that names the hosts ChatGPT names registers', chatgpt);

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

    browser = await chromium.launch({ headless: HEADLESS });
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
  } finally {
    await browser?.close().catch(() => {});
    if (!process.env.KEEP_MCP_ARTIFACTS) {
      for (const c of clients) {
        if (c.registrationClientUri && c.registrationAccessToken) {
          const gone = await fetch(c.registrationClientUri, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${c.registrationAccessToken}` },
          }).catch(() => null);
          console.log(`\nRemoved client ${c.clientId} (${gone?.status ?? 'failed'}).`);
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
