import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { eq } from 'drizzle-orm';
import { apps } from '@saas-stack/db';
import { AppError, ProviderError } from '@saas-stack/shared';
import type { PlatformDb } from '@saas-stack/db';
import type { AuthProvider, RedisClient } from '@saas-stack/shared';
import { pathSegment } from '../http/path-segment.js';
import type { AuthGatewayConfig } from '../config.js';
import type { ConsentStore } from '../services/consent-store.js';

interface OidcRouteParams {
  appId: string;
}

interface KeycloakResponse {
  status: number;
  contentType: string | null;
  cacheControl: string | null;
  body: string;
}


export interface OidcRouteDeps {
  config: AuthGatewayConfig;
  db: PlatformDb;
  authProvider: AuthProvider;
  redis: RedisClient;
  /** Null when no gate is configured; then nothing here asks for consent. */
  consent: ConsentStore | null;
  /**
   * Hands a sign-in to the consent gate. Returns false when there is nothing
   * to gate and the caller should forward to Keycloak itself.
   */
  startConsentFlow: (
    request: FastifyRequest,
    reply: FastifyReply,
    appId: string,
    realm: string,
    queryString: string,
  ) => Promise<boolean>;
  /** Whether MCP clients are offered to sign in by their metadata document. Not when not given. */
  advertiseCimd?: () => boolean;
}

export function oidcRoutes(deps: OidcRouteDeps) {
  const { config, db, authProvider, consent, startConsentFlow } = deps;
  return async function oidcPlugin(fastify: FastifyInstance): Promise<void> {
    // Accept form-urlencoded bodies as raw strings (for proxying to Keycloak)
    fastify.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string' },
      (_req, body, done) => { done(null, body); },
    );

    const keycloakBase = config.KEYCLOAK_BASE_URL.replace(/\/+$/, '');
    const keycloakPublicBase = (config.KEYCLOAK_PUBLIC_URL ?? config.KEYCLOAK_BASE_URL).replace(/\/+$/, '');
    const gatewayPublicUrl = config.AUTH_GATEWAY_PUBLIC_URL?.replace(/\/+$/, '');

    // Resolve appId to the Keycloak realm name.
    // In shared realm mode, all apps map to the single shared realm.
    const resolveRealm = (appId: string): string => config.SHARED_REALM_NAME ?? appId;

    /**
     * The client a token request speaks for, from the body or from HTTP
     * Basic. Keycloak accepts both; the gateway has to read the same one it
     * will, so that what it checks is what Keycloak issues for.
     */
    function requestedClientId(request: FastifyRequest, formParams: URLSearchParams): string | null {
      const fromBody = formParams.get('client_id');
      if (fromBody) return fromBody;
      const auth = request.headers.authorization;
      if (auth?.startsWith('Basic ')) {
        try {
          const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
          const colon = decoded.indexOf(':');
          return decodeURIComponent(colon === -1 ? decoded : decoded.slice(0, colon));
        } catch {
          return null;
        }
      }
      return null;
    }

    // Build fetch options for proxying to Keycloak
    function buildFetchOptions(
      request: FastifyRequest,
      method: string,
    ): RequestInit {
      const headers: Record<string, string> = {};

      if (request.headers['content-type']) {
        headers['Content-Type'] = request.headers['content-type'];
      }
      if (request.headers['authorization']) {
        headers['Authorization'] = request.headers['authorization'];
      }
      if (request.headers['accept']) {
        headers['Accept'] = request.headers['accept'];
      }

      const fetchOptions: RequestInit = { method, headers };

      if (method === 'POST' && request.body) {
        if (typeof request.body === 'string') {
          fetchOptions.body = request.body;
        } else if (request.headers['content-type']?.includes('application/x-www-form-urlencoded')) {
          fetchOptions.body = request.body as string;
        } else {
          fetchOptions.body = JSON.stringify(request.body);
        }
      }

      return fetchOptions;
    }

    // Fetch from Keycloak and return the raw response without sending to client.
    // The realm is the app's unless the caller names one — the path-insertion
    // discovery documents are asked for by realm, not by app.
    async function fetchFromKeycloak(
      request: FastifyRequest,
      realmPath: string,
      method: string,
      realm = resolveRealm((request.params as OidcRouteParams).appId),
    ): Promise<KeycloakResponse> {
      const targetUrl = `${keycloakBase}/realms/${pathSegment(realm)}${realmPath}`;

      try {
        // Bounded: a Keycloak that stops answering must not hold a sign-in
        // open for ever (audit F-19).
        const res = await fetch(targetUrl, { ...buildFetchOptions(request, method), signal: AbortSignal.timeout(15_000) });
        return {
          status: res.status,
          contentType: res.headers.get('content-type'),
          cacheControl: res.headers.get('cache-control'),
          body: await res.text(),
        };
      } catch (err) {
        if (err instanceof AppError) throw err;
        throw new ProviderError(
          'keycloak',
          `Failed to proxy request to ${realmPath}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // Send a KeycloakResponse to the client
    function sendKeycloakResponse(reply: FastifyReply, kcRes: KeycloakResponse): void {
      if (kcRes.contentType) reply.header('content-type', kcRes.contentType);
      if (kcRes.cacheControl) reply.header('cache-control', kcRes.cacheControl);
      reply.status(kcRes.status).send(kcRes.body);
    }

    async function proxyToKeycloak(
      request: FastifyRequest<{ Params: OidcRouteParams }>,
      reply: FastifyReply,
      realmPath: string,
      method: string,
    ): Promise<void> {
      const kcRes = await fetchFromKeycloak(request, realmPath, method);
      sendKeycloakResponse(reply, kcRes);
    }

    // Decode a JWT payload WITHOUT signature verification.
    //
    // INVARIANT — safe ONLY because every caller passes a token this gateway
    // just fetched directly from our own Keycloak over the trusted internal
    // network within the same request (the token endpoint's own response). Such
    // a token is not attacker-controlled, so its claims can be read to drive
    // control decisions (app membership, acceptNewUsers) here.
    //
    // Do NOT call this on any client-supplied token — verify those against the
    // realm JWKS (see jwtVerify in middleware/auth.ts and routes/profile.ts).
    function decodeJwtPayload(token: string): Record<string, unknown> | null {
      try {
        const parts = token.split('.');
        if (parts.length !== 3) return null;
        const payload = Buffer.from(parts[1], 'base64url').toString();
        return JSON.parse(payload);
      } catch {
        return null;
      }
    }

    /**
     * REFUSE EVERY SIGN-IN FOR A DELETED APP.
     *
     * Soft delete used to set `status='deleted'` on one row and change nothing
     * else anywhere: the app's Keycloak client was untouched, so its users
     * went on signing in exactly as before. `deleteApp` now disables that
     * client, which is the authoritative half of the fix — it holds even for a
     * client talking to Keycloak directly, past this gateway.
     *
     * This is the other half, and it is not redundant. The gateway is the door
     * every app is told to use, it can say WHY in a form an OIDC client
     * understands, and it still refuses in the window where the Keycloak call
     * behind a soft delete failed and left the client enabled.
     *
     * Applied to the flows that MINT or PRESENT identity — auth, token,
     * introspect, userinfo — and not to `certs`, `.well-known` or `logout`:
     * publishing verification metadata grants nobody access, and signing out
     * of an app that has been deleted is a thing a user should still be able
     * to do.
     */
    async function refuseDeletedApp(
      request: FastifyRequest<{ Params: OidcRouteParams }>,
      reply: FastifyReply,
    ): Promise<void> {
      const { appId } = request.params;
      const rows = await db
        .select({ status: apps.status, deletedAt: apps.deletedAt })
        .from(apps)
        .where(eq(apps.appId, appId))
        .limit(1);

      const app = rows[0];
      // An unregistered appId is left alone: this guard is about apps the
      // stack has withdrawn, and inventing a second "unknown tenant" answer
      // here would change what an unrelated 404 looks like.
      if (!app) return;
      if (!app.deletedAt && app.status === 'active') return;

      request.log.warn({ appId, status: app.status }, 'Refused an OIDC request for a deleted app');
      reply
        .status(403)
        .header('content-type', 'application/json')
        .send(
          JSON.stringify({
            error: 'access_denied',
            error_description:
              'This application has been deleted on the platform and can no longer sign users in.',
          }),
        );
    }

    /**
     * Whether a request reached the gateway over a PUBLIC hostname, as an app
     * on another server does, rather than over the stack's own network.
     * Caddy and Traefik both pass the original Host through.
     *
     * Two hostnames are public: the gateway's own, and Keycloak's — the
     * path-insertion discovery documents are served on Keycloak's hostname
     * (Traefik routes exactly those two paths there to this gateway), and
     * whoever reads them is by definition outside the stack.
     */
    const publicHosts = [gatewayPublicUrl, config.KEYCLOAK_PUBLIC_URL].flatMap((u) => {
      try {
        return u ? [new URL(u).host.toLowerCase()] : [];
      } catch {
        return [];
      }
    });
    function askedOverPublicHost(request: FastifyRequest): boolean {
      const forwarded = request.headers['x-forwarded-host'];
      const raw = (Array.isArray(forwarded) ? forwarded[0] : forwarded) ?? request.headers.host ?? '';
      const asked = raw.split(',')[0].trim().toLowerCase();
      return publicHosts.includes(asked);
    }

    /**
     * Point the back-channel endpoints of a discovery document at Keycloak's
     * PUBLIC origin. Keycloak answers on the origin it was asked over, and the
     * gateway always asks it internally, so without this an app that is not
     * on the stack's network was handed `http://keycloak:8080/...` for its
     * token exchange and JWKS: a hostname it cannot resolve, and a sign-in
     * that fails after the user has done everything right. An app that asks
     * over the internal address still gets the internal one, as before.
     */
    function rewriteBackchannel(doc: Record<string, unknown>): void {
      if (keycloakPublicBase === keycloakBase) return;
      const swap = (v: unknown): unknown =>
        typeof v === 'string' && v.startsWith(`${keycloakBase}/`)
          ? keycloakPublicBase + v.slice(keycloakBase.length)
          : v;
      for (const [k, v] of Object.entries(doc)) {
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          for (const [ik, iv] of Object.entries(v as Record<string, unknown>)) {
            (v as Record<string, unknown>)[ik] = swap(iv);
          }
        } else {
          doc[k] = swap(v);
        }
      }
    }

    /**
     * GET /.well-known/openid-configuration
     *
     * PROXIED, BUT NOT VERBATIM — and this one rewrite is what decides whether
     * the consent gate is a real gate or a page nobody is ever sent to.
     *
     * This route used to hand back Keycloak's document byte for byte, so its
     * `authorization_endpoint` was KEYCLOAK'S. An app that integrated exactly
     * as `@saas-stack/oidc` and docs/auth-gateway-api.md § 11.1 tell it to therefore sent every
     * browser straight past this gateway, and everything the gateway does in
     * the sign-in path — the account selector as much as the consent gate —
     * applied to nobody by default.
     *
     * So `authorization_endpoint` now names this gateway. Nothing else is
     * touched: `token_endpoint` and `jwks_uri` keep the internal origin
     * Keycloak answered with, which is exactly the issuer split
     * `packages/oidc/README.md` documents — the browser is sent to a hostname
     * it can resolve, and the app's process fetches keys over one it can
     * reach.
     *
     * Without AUTH_GATEWAY_PUBLIC_URL there is no address to advertise, so the
     * document goes through unchanged and the stack simply has no gate.
     *
     * Asked over the gateway's PUBLIC hostname, the back-channel endpoints
     * are public too (rewriteBackchannel): an app on another server cannot
     * reach the internal origin at all.
     */
    fastify.get<{ Params: OidcRouteParams }>(
      '/api/v1/:appId/.well-known/openid-configuration',
      async (request, reply) => {
        const kcRes = await fetchFromKeycloak(request, '/.well-known/openid-configuration', 'GET');
        if (kcRes.status !== 200) {
          sendKeycloakResponse(reply, kcRes);
          return;
        }
        try {
          const doc = JSON.parse(kcRes.body) as Record<string, unknown>;
          if (gatewayPublicUrl) {
            doc.authorization_endpoint =
              `${gatewayPublicUrl}/api/v1/${encodeURIComponent(request.params.appId)}` +
              '/protocol/openid-connect/auth';
            if (askedOverPublicHost(request)) rewriteBackchannel(doc);
          }
          // Keycloak says this for every realm as soon as its feature is on.
          // It is for MCP clients, which read the path-insertion documents
          // below; nothing signs in by a metadata document at an app's door.
          delete doc.client_id_metadata_document_supported;
          if (kcRes.cacheControl) reply.header('cache-control', kcRes.cacheControl);
          reply
            .status(200)
            .header('content-type', 'application/json')
            .send(JSON.stringify(doc));
        } catch {
          // A document we cannot parse is a document we must not mangle.
          sendKeycloakResponse(reply, kcRes);
        }
      },
    );

    /**
     * GET /.well-known/oauth-authorization-server/realms/:realm
     * GET /.well-known/openid-configuration/realms/:realm
     *
     * THE RFC 8414 PATH-INSERTION DOCUMENTS, which exist for MCP clients and
     * nothing else on the stack reads (docs/mcp.md, "MCP sign-ins pass the consent gate"). An MCP
     * client finds the realm issuer in the app's protected-resource metadata,
     * fetches exactly one of these, and authorizes wherever it says. They used
     * to be a Traefik rewrite onto Keycloak's own documents, so every MCP
     * sign-in went to Keycloak's authorization endpoint and never met the
     * consent gate.
     *
     * Now Traefik sends them here, and the shared realm's document names the
     * gateway's MCP gate as `authorization_endpoint`. That is the ONLY field
     * changed. `issuer` stays Keycloak's, so a client's RFC 8414 § 3.3 check —
     * the issuer must be the URL it fetched from — still passes, and the final
     * hop of the gate is Keycloak's own endpoint, so the `iss` of the
     * authorization response (RFC 9207) is still that issuer too.
     *
     * The realm-path documents (`/realms/<realm>/.well-known/…`) are NOT
     * touched: every app's OIDC library reads those, and they must not change
     * under it.
     *
     * Any other realm, or a stack without a gate, gets Keycloak's document as
     * Keycloak would have served it publicly — which, because the gateway asks
     * it internally, means the back-channel endpoints are made public exactly
     * as for the per-app document. `master` does not exist as far as this
     * route is concerned.
     */
    for (const kind of ['oauth-authorization-server', 'openid-configuration'] as const) {
      fastify.get<{ Params: { realm: string } }>(
        `/.well-known/${kind}/realms/:realm`,
        async (request, reply) => {
          const { realm } = request.params;
          // Spliced into an internal URL, so it has to be a realm name and
          // nothing that could walk a path.
          if (realm === 'master' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(realm)) {
            reply.status(404).send({ error: 'Realm not found' });
            return;
          }
          const kcRes = await fetchFromKeycloak(request, `/.well-known/${kind}`, 'GET', realm);
          if (kcRes.status !== 200) {
            sendKeycloakResponse(reply, kcRes);
            return;
          }
          let doc: Record<string, unknown>;
          try {
            doc = JSON.parse(kcRes.body) as Record<string, unknown>;
          } catch {
            // A document we cannot parse is a document we must not mangle.
            sendKeycloakResponse(reply, kcRes);
            return;
          }
          if (askedOverPublicHost(request)) rewriteBackchannel(doc);
          if (consent && gatewayPublicUrl && realm === config.SHARED_REALM_NAME) {
            doc.authorization_endpoint =
              `${gatewayPublicUrl}/api/v1/_mcp/realms/${encodeURIComponent(realm)}/auth`;
            // The gate refuses `request` and `request_uri`, because it cannot
            // see what they carry. Advertising PAR or request objects would
            // invite a client to use them and fail at the gate, so the
            // steered document offers neither; a pushed request is also an
            // authorization that never passes the gate's front door.
            delete doc.pushed_authorization_request_endpoint;
            doc.require_pushed_authorization_requests = false;
            doc.request_parameter_supported = false;
            doc.request_uri_parameter_supported = false;
          }
          // Client ID Metadata Documents. Keycloak offers them to every realm
          // as soon as its feature is on; whether they work here is the
          // gateway's to say. A client that reads `true` stops registering
          // dynamically, so an offer that does not hold locks it out. Claude
          // also wants to see `none` before it signs in as a public client.
          if (doc.client_id_metadata_document_supported === true && deps.advertiseCimd?.() && realm === config.SHARED_REALM_NAME) {
            const methods = Array.isArray(doc.token_endpoint_auth_methods_supported) ? doc.token_endpoint_auth_methods_supported : [];
            if (!methods.includes('none')) doc.token_endpoint_auth_methods_supported = [...methods, 'none'];
          } else {
            delete doc.client_id_metadata_document_supported;
          }
          // Keycloak's own caching rule (no-store today) travels with the
          // document: the steering is only as fresh as what is cached of it.
          if (kcRes.cacheControl) reply.header('cache-control', kcRes.cacheControl);
          reply
            .status(200)
            .header('content-type', 'application/json')
            .send(JSON.stringify(doc));
        },
      );
    }

    /**
     * GET /protocol/openid-connect/auth
     *
     * The stack's front door. Everything interactive the gateway does — the
     * consent gate and the account selector — happens because this route hands
     * the sign-in to `startConsentFlow` instead of forwarding it.
     *
     * When there is nothing to hand it to (no gate configured, no selector, or
     * Redis down), it forwards to Keycloak exactly as it always did. A stack
     * that cannot park a flow must still be able to sign people in.
     */
    fastify.get<{ Params: OidcRouteParams }>(
      '/api/v1/:appId/protocol/openid-connect/auth',
      { preHandler: refuseDeletedApp },
      async (request, reply) => {
        const realm = resolveRealm(request.params.appId);
        const queryString = request.url.split('?')[1] ?? '';

        if (gatewayPublicUrl && config.SHARED_REALM_NAME) {
          const taken = await startConsentFlow(request, reply, request.params.appId, realm, queryString);
          if (taken) return;
        }

        const targetUrl = new URL(`${keycloakPublicBase}/realms/${pathSegment(realm)}/protocol/openid-connect/auth`);
        for (const [key, value] of new URLSearchParams(queryString)) {
          targetUrl.searchParams.set(key, value);
        }
        reply.redirect(targetUrl.toString(), 302);
      },
    );

    // POST /protocol/openid-connect/token
    fastify.post<{ Params: OidcRouteParams }>(
      '/api/v1/:appId/protocol/openid-connect/token',
      { config: { rawBody: true }, preHandler: refuseDeletedApp },
      async (request, reply) => {
        // Parse grant_type from the form-encoded body
        const bodyStr = typeof request.body === 'string' ? request.body : '';
        const formParams = new URLSearchParams(bodyStr);
        const grantType = formParams.get('grant_type');

        // THE CLIENT HAS TO BE THIS APP'S. The gate checks consent against
        // the URL app's documents and stamps `app_access_<urlApp>`; a token
        // request for another registered app's client, sent here, would be
        // gated by the wrong documents and hand out the wrong membership
        // (audit F-23). Anything that is not an app client -- the operator's
        // portal, a dynamically registered MCP client of this app -- is left
        // alone: it is this app's sign-in, or nobody's.
        const clientId = requestedClientId(request, formParams);
        const appClient = clientId?.match(/^(.+)-app$/);
        if (appClient && appClient[1] !== request.params.appId) {
          request.log.warn({ appId: request.params.appId, clientId }, 'Refused a token request for a client that belongs to another app');
          reply
            .status(400)
            .header('content-type', 'application/json')
            .send(JSON.stringify({
              error: 'invalid_client',
              error_description: `client ${clientId} does not belong to app ${request.params.appId}`,
            }));
          return;
        }

        // Only intercept authorization_code grants (initial login)
        if (grantType !== 'authorization_code') {
          await proxyToKeycloak(request, reply, '/protocol/openid-connect/token', 'POST');
          return;
        }

        // Forward to Keycloak and get raw response
        const kcRes = await fetchFromKeycloak(request, '/protocol/openid-connect/token', 'POST');

        // If Keycloak returned non-200, forward error as-is
        if (kcRes.status !== 200) {
          sendKeycloakResponse(reply, kcRes);
          return;
        }

        // Parse the token response
        let tokenData: Record<string, unknown>;
        try {
          tokenData = JSON.parse(kcRes.body);
        } catch {
          sendKeycloakResponse(reply, kcRes);
          return;
        }

        const accessToken = tokenData.access_token;
        if (typeof accessToken !== 'string') {
          sendKeycloakResponse(reply, kcRes);
          return;
        }

        // Decode the access token to get the user ID
        const payload = decodeJwtPayload(accessToken);
        const userId = payload?.sub;
        if (typeof userId !== 'string') {
          sendKeycloakResponse(reply, kcRes);
          return;
        }

        const appId = request.params.appId;

        // THE SECOND LOCK.
        //
        // The gate that ASKS is on `/auth`. This is the one that REFUSES, and
        // it is here because this is the last thing the gateway is asked
        // before an app holds a token. It catches a client that kept the
        // gateway's token endpoint while sending the browser somewhere else,
        // and it closes the window between authenticating and accepting.
        //
        // Only `authorization_code`, and deliberately so: this route already
        // returned early for every other grant. A password grant has no
        // browser to show a gate in, refusing one would strand every service
        // identity and automation on the stack, and a refresh token can only
        // exist because an interactive flow already passed the gate. What that
        // costs is written down in docs/authentication.md rather than
        // pretended away.
        if (consent) {
          try {
            const docs = await consent.documentsFor(appId);
            const outstanding = await consent.outstanding(userId, docs);
            if (outstanding.length > 0) {
              request.log.warn(
                { appId, userId, outstanding: outstanding.map((d) => `${d.scope}@${d.version}`) },
                'Refused a token: the user has not accepted the terms',
              );
              reply
                .status(403)
                .header('content-type', 'application/json')
                .send(JSON.stringify({
                  error: 'access_denied',
                  error_description: 'consent_required',
                }));
              return;
            }
          } catch (err) {
            // Fail closed. Not knowing whether consent exists is not the same
            // as knowing that it does.
            request.log.error({ err, appId, userId }, 'Consent lookup failed; refusing the token');
            reply
              .status(503)
              .header('content-type', 'application/json')
              .send(JSON.stringify({
                error: 'temporarily_unavailable',
                error_description: 'consent state could not be determined',
              }));
            return;
          }
        }

        // Look up the app's config
        const appRows = await db.select().from(apps).where(eq(apps.appId, appId));

        if (appRows.length === 0) {
          sendKeycloakResponse(reply, kcRes);
          return;
        }

        const appConfig = (appRows[0].config ?? {}) as Record<string, unknown>;

        // Check acceptNewUsers flag — only block if explicitly false
        if (appConfig.acceptNewUsers === false) {
          const tenantId = config.SHARED_REALM_NAME ?? appId;
          const attrKey = `app_access_${appId}`;

          const attrs = await authProvider.getUserAttributes(tenantId, userId);

          if (!attrs[attrKey]) {
            // New user for this app — deny access
            reply
              .status(403)
              .header('content-type', 'application/json')
              // No name and no address in the body: the app already knows
              // who signed in, and an error response is not a place for
              // personal data (audit F-17).
              .send(JSON.stringify({
                error: 'access_denied',
                error_description: 'Registration is currently closed for this application',
              }));
            return;
          }
          // Existing user — allow through
        } else {
          // acceptNewUsers is not false — mark user access (fire-and-forget)
          const tenantId = config.SHARED_REALM_NAME ?? appId;
          const attrKey = `app_access_${appId}`;

          authProvider.getUserAttributes(tenantId, userId).then((attrs) => {
            if (!attrs[attrKey]) {
              authProvider.setUserAttributes(tenantId, userId, { [attrKey]: '1' }).catch(() => {});
            }
          }).catch(() => {});
        }

        // Send original Keycloak response
        sendKeycloakResponse(reply, kcRes);
      },
    );

    // POST /protocol/openid-connect/token/introspect
    fastify.post<{ Params: OidcRouteParams }>(
      '/api/v1/:appId/protocol/openid-connect/token/introspect',
      { config: { rawBody: true }, preHandler: refuseDeletedApp },
      async (request, reply) => {
        await proxyToKeycloak(request, reply, '/protocol/openid-connect/token/introspect', 'POST');
      },
    );

    // GET /protocol/openid-connect/userinfo
    fastify.get<{ Params: OidcRouteParams }>(
      '/api/v1/:appId/protocol/openid-connect/userinfo',
      { preHandler: refuseDeletedApp },
      async (request, reply) => {
        await proxyToKeycloak(request, reply, '/protocol/openid-connect/userinfo', 'GET');
      },
    );

    // GET /protocol/openid-connect/certs
    fastify.get<{ Params: OidcRouteParams }>(
      '/api/v1/:appId/protocol/openid-connect/certs',
      async (request, reply) => {
        await proxyToKeycloak(request, reply, '/protocol/openid-connect/certs', 'GET');
      },
    );

    // POST /protocol/openid-connect/logout
    fastify.post<{ Params: OidcRouteParams }>(
      '/api/v1/:appId/protocol/openid-connect/logout',
      { config: { rawBody: true } },
      async (request, reply) => {
        await proxyToKeycloak(request, reply, '/protocol/openid-connect/logout', 'POST');
      },
    );
  };
}
