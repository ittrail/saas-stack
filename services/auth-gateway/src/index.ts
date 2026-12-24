import Fastify, { type FastifyBaseLogger } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import { eq } from 'drizzle-orm';
import { createLogger, AppError, createRateLimitHook, createOriginChecker, appWebOriginsFromConfig, mcpClaimants } from '@saas-stack/shared';
import { registerErrorHandler } from './http/error-handler.js';
import { ADDRESS_LIMIT, gatewayBucket } from './rate-limits.js';
import { createMailer, createRedisClient } from '@saas-stack/shared';
import { createPlatformDb, apps } from '@saas-stack/db';
import { resolvePlatformTerms } from '@saas-stack/shared';
import { loadAuthGatewayConfig } from './config.js';
import { KeycloakAdapter } from './adapters/keycloak/index.js';
import { createAuthMiddleware } from './middleware/auth.js';
import { createRequireUserInApp } from './middleware/app-membership.js';
import { createMailLimit } from './middleware/mail-limit.js';
import { oidcRoutes } from './routes/oidc.js';
import { consentGateRoutes, gateReturnUri, mcpAppsFrom } from './routes/consent-gate.js';
import { cimdClients, usableClientIds } from './services/cimd-clients.js';
import { CimdWatch } from './services/cimd-watch.js';
import { ConsentStore } from './services/consent-store.js';
import { DcrJanitor, alertSmtpConfig } from './services/dcr-janitor.js';
import { userRoutes } from './routes/users.js';
import { attributeRoutes } from './routes/attributes.js';
import { identityProviderRoutes } from './routes/identity-providers.js';
import { themeRoutes } from './routes/theme.js';
import { internalRoutes } from './routes/internal.js';
import { profileRoutes } from './routes/profile.js';
import type { AuthProvider } from '@saas-stack/shared';

// Redact OIDC secrets from a URL before logging. Authorization codes and state
// (and any token-like params) travel in the query string of OIDC callbacks; the
// full request.url would otherwise be written to the logs in plaintext.
const REDACTED_QUERY_PARAMS = new Set(['code', 'state', 'access_token', 'id_token', 'refresh_token', 'token', 'session_state']);
function redactUrl(url: string): string {
  const qIndex = url.indexOf('?');
  if (qIndex === -1) return url;
  const path = url.slice(0, qIndex);
  const params = new URLSearchParams(url.slice(qIndex + 1));
  for (const key of params.keys()) {
    if (REDACTED_QUERY_PARAMS.has(key)) params.set(key, 'REDACTED');
  }
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

/**
 * How long a start waits for Keycloak before it opens the API without it. The
 * realm is then set up as soon as Keycloak answers.
 */
const KEYCLOAK_WAIT_SECONDS = 90;
const KEYCLOAK_POLL_SECONDS = 2;

async function main() {
  // ── Config & Logger ─────────────────────────────────────────
  const config = loadAuthGatewayConfig();
  const logger = createLogger('auth-gateway');

  logger.info({ environment: config.ENVIRONMENT, port: config.PORT }, 'Starting auth-gateway');

  // ── Infrastructure ──────────────────────────────────────────
  const redis = createRedisClient(config.REDIS_URL, logger);
  const db = createPlatformDb(config.DATABASE_URL);

  // ── Does this deployment have a consent gate at all? ─────────
  //
  // ONE expression, read by everything that depends on the answer: the
  // Keycloak adapter (which decides whether to switch Keycloak's own terms
  // step off), the ConsentStore, and the gate's route registration. It used to
  // be spelled out three times, and the adapter's copy was missing the
  // shared-realm half — so a per-tenant deployment retired Keycloak's step and
  // then ran no gate to replace it. Never retire what you do not replace.
  //
  // The gate is a PAGE, so it needs a public address to host itself at; and it
  // is only wired into shared-realm mode, because its session-check client
  // lives in the shared realm alone. Either of those missing means no gate.
  const consentGateEnabled = Boolean(
    config.CONSENT_GATE_ENABLED && config.AUTH_GATEWAY_PUBLIC_URL && config.SHARED_REALM_NAME,
  );

  // The client metadata documents that may sign in, for everything below that
  // has to agree on them.
  const documentClients = cimdClients(config.MCP_CIMD_ENABLED, usableClientIds(config.MCP_CIMD_CLIENT_IDS, logger));

  // ── Auth Provider ───────────────────────────────────────────
  let authProvider: AuthProvider;
  // The same object, typed as what it is, for the Keycloak-only work below
  // (the DCR janitor) that has no place on the generic interface.
  let keycloakAdapter: KeycloakAdapter | undefined;

  switch (config.AUTH_PROVIDER) {
    case 'keycloak': {
      const keycloak = new KeycloakAdapter(
        config.KEYCLOAK_BASE_URL,
        config.KEYCLOAK_ADMIN_USER,
        config.KEYCLOAK_ADMIN_PASSWORD,
        logger,
        config.SHARED_REALM_NAME,
        config.SHARED_REALM_DISPLAY_NAME,
        config.KEYCLOAK_SVC_CLIENT_ID,
        config.KEYCLOAK_SVC_CLIENT_SECRET,
        // Keycloak sends verification and password-reset mail itself, from the
        // realm. Without a relay those flows send nothing at all and say so
        // nowhere, so the relay is part of the realm's configuration rather
        // than something to remember later.
        config.KEYCLOAK_SMTP_HOST && config.KEYCLOAK_MAIL_FROM
          ? {
              host: config.KEYCLOAK_SMTP_HOST,
              port: config.KEYCLOAK_SMTP_PORT,
              encryption: config.KEYCLOAK_SMTP_ENCRYPTION,
              user: config.KEYCLOAK_SMTP_USER || undefined,
              password: config.KEYCLOAK_SMTP_PASSWORD || undefined,
              from: config.KEYCLOAK_MAIL_FROM,
              fromDisplayName: config.KEYCLOAK_MAIL_FROM_NAME || undefined,
              replyTo: config.KEYCLOAK_MAIL_REPLY_TO || undefined,
            }
          : undefined,
        // Which mechanism collects the platform terms on the realms this
        // adapter writes. False here means Keycloak's own required action
        // stays on, because nothing else would ask.
        consentGateEnabled,
        {
          themeName: config.KEYCLOAK_THEME,
          mcpTrustedHosts: config.MCP_DCR_TRUSTED_HOSTS,
          mcpMaxClients: config.MCP_DCR_MAX_CLIENTS,
          cimdClients: documentClients,
        },
      );
      if (!config.KEYCLOAK_SMTP_HOST || !config.KEYCLOAK_MAIL_FROM) {
        logger.warn(
          'KEYCLOAK_SMTP_HOST / KEYCLOAK_MAIL_FROM are unset — Keycloak will not send email verification or password-reset mail',
        );
      }
      authProvider = keycloak;
      keycloakAdapter = keycloak;
      logger.info('Using Keycloak auth provider');
      break;
    }
    default:
      throw new Error(`Unsupported auth provider: ${config.AUTH_PROVIDER}`);
  }

  // ── Consent ─────────────────────────────────────────────────
  //
  // Two documents, one flow: the PLATFORM terms a user accepts once
  // ever, and the terms of each app they sign into. See docs/authentication.md.
  //
  // The gate is a PAGE, so it needs a public address to host itself at. A
  // gateway without AUTH_GATEWAY_PUBLIC_URL says so and runs without one
  // rather than half-configuring itself.
  const gatewayPublicUrl = config.AUTH_GATEWAY_PUBLIC_URL?.replace(/\/+$/, '');
  let consent: ConsentStore | null = null;
  let returnUri: string | undefined;

  if (consentGateEnabled && gatewayPublicUrl && config.SHARED_REALM_NAME) {
    const parseTitle = (raw: string): Record<string, string> | undefined => {
      if (!raw.trim()) return undefined;
      try {
        return JSON.parse(raw) as Record<string, string>;
      } catch {
        logger.warn('A *_TERMS_TITLE is not valid JSON; the default heading will be used');
        return undefined;
      }
    };

    consent = new ConsentStore(
      db,
      logger,
      resolvePlatformTerms(
        config.PLATFORM_TERMS_VERSION,
        config.PLATFORM_TERMS_URL,
        parseTitle(config.PLATFORM_TERMS_TITLE),
      ),
      config.APP_TERMS_DEFAULT_URL && config.APP_TERMS_DEFAULT_VERSION
        ? {
            version: config.APP_TERMS_DEFAULT_VERSION,
            url: config.APP_TERMS_DEFAULT_URL,
            title: parseTitle(config.APP_TERMS_DEFAULT_TITLE),
          }
        : null,
    );

    // Keycloak only redirects to a URI the client has registered, and the gate
    // has to sit between Keycloak finishing a login and the app receiving its
    // code. So the gate's return URL becomes a valid redirect on every client
    // in the realm: on those it has when the realm is converged (below), and
    // on every client the adapter writes from now on.
    returnUri = gateReturnUri(gatewayPublicUrl);
    authProvider.setConsentReturnUri?.(returnUri);
    logger.info({ returnUri }, 'Consent gate enabled');
  } else {
    logger.warn(
      'Consent gate is OFF — it needs CONSENT_GATE_ENABLED, AUTH_GATEWAY_PUBLIC_URL and ' +
        "SHARED_REALM_NAME. Keycloak's own TERMS_AND_CONDITIONS required action stays ON " +
        'instead, so the platform terms are still asked for — unversioned, in one language, ' +
        'and recorded as a user attribute no audit can query. See docs/authentication.md, "Versioned consent".',
    );
  }

  // ── The MCP client register ─────────────────────────────────
  //
  // Anonymous dynamic registration adds a client for every connector anyone
  // adds, and nothing else ever removes one; the janitor deletes the ones
  // nobody uses before the realm reaches its cap. Shared-realm mode only:
  // that is the one realm DCR is opened on.
  let dcrJanitor: DcrJanitor | null = null;
  let cimdWatch: CimdWatch | null = null;
  if (keycloakAdapter) {
    // The alerts go out through the operator's relay, the one Keycloak already
    // sends verification mail through. Unconfigured, the mailer says so and
    // nothing is sent.
    const alertMailer = createMailer(
      alertSmtpConfig({
        host: config.KEYCLOAK_SMTP_HOST,
        port: config.KEYCLOAK_SMTP_PORT,
        encryption: config.KEYCLOAK_SMTP_ENCRYPTION,
        user: config.KEYCLOAK_SMTP_USER,
        password: config.KEYCLOAK_SMTP_PASSWORD,
        from: config.KEYCLOAK_MAIL_FROM,
        fromName: config.KEYCLOAK_MAIL_FROM_NAME,
      }),
      logger,
    );
    if (config.SHARED_REALM_NAME) dcrJanitor = new DcrJanitor(keycloakAdapter, redis, alertMailer, logger, {
      realm: config.SHARED_REALM_NAME,
      intervalMinutes: config.MCP_DCR_CLEANUP_INTERVAL_MINUTES,
      abandonedHours: config.MCP_DCR_ABANDONED_HOURS,
      inactiveDays: config.MCP_DCR_INACTIVE_DAYS,
      dryRun: config.MCP_DCR_CLEANUP_DRY_RUN,
      maxClients: config.MCP_DCR_MAX_CLIENTS,
      alertRecipients: config.MCP_DCR_ALERT_EMAIL,
      alertPercent: config.MCP_DCR_ALERT_PERCENT,
      // Neither can look like a registered client; named anyway, so no
      // future change to the rule can reach them.
      protectedClientIds: ['auth-gateway-session-check', config.KEYCLOAK_SVC_CLIENT_ID],
      documentIds: documentClients.ids,
      keycloakUrl: config.KEYCLOAK_PUBLIC_URL || config.KEYCLOAK_BASE_URL,
      environment: config.ENVIRONMENT,
    });
    cimdWatch = new CimdWatch(keycloakAdapter, documentClients, alertMailer, logger, {
      alertRecipients: config.MCP_DCR_ALERT_EMAIL,
      keycloakUrl: config.KEYCLOAK_PUBLIC_URL || config.KEYCLOAK_BASE_URL,
    });
  }

  // ── The gate ────────────────────────────────────────────────

  // The consent gate and the account selector: the two interactive pages the
  // stack serves inside a sign-in, and the answer to Traefik's question before
  // one.
  const gate = consentGateRoutes({
    config,
    authProvider,
    redis,
    consent,
    keycloakBase: config.KEYCLOAK_BASE_URL.replace(/\/+$/, ''),
    keycloakPublicBase: (config.KEYCLOAK_PUBLIC_URL ?? config.KEYCLOAK_BASE_URL).replace(/\/+$/, ''),
    gatewayPublicUrl: gatewayPublicUrl ?? '',
    sharedRealmName: config.SHARED_REALM_NAME,
    cimdClients: documentClients,
    appRecord: async (appId: string) => {
      const rows = await db.select().from(apps).where(eq(apps.appId, appId));
      if (rows.length === 0) return null;
      const cfg = (rows[0].config ?? {}) as Record<string, unknown>;
      const auth = (cfg.auth ?? {}) as Record<string, unknown>;
      return {
        displayName: typeof rows[0].displayName === 'string' ? rows[0].displayName : undefined,
        acceptNewUsers: typeof cfg.acceptNewUsers === 'boolean' ? cfg.acceptNewUsers : undefined,
        // Where the gate restarts a sign-in whose flow expired under a login
        // form (consent-gate.ts `deadFlow`); declared as auth.initiateLoginUri.
        initiateLoginUri: typeof auth.initiateLoginUri === 'string' ? auth.initiateLoginUri : undefined,
        domain: typeof rows[0].domain === 'string' ? rows[0].domain : undefined,
      };
    },
    // The MCP gate resolves which app a sign-in is for from these. Read on
    // every MCP authorization rather than cached: the table is small, and an
    // app that just declared MCP is reachable on its very next sign-in.
    mcpApps: async () => {
      const rows = await db
        .select({ appId: apps.appId, config: apps.config, status: apps.status, deletedAt: apps.deletedAt })
        .from(apps)
        .orderBy(apps.createdAt);
      return mcpAppsFrom(rows);
    },
  });

  // ── Traefik's question, before anything else ────────────────
  //
  // No sign-in reaches Keycloak without this answer, the admin portal's and
  // the apps' own included, so it is given while the rest is still starting:
  // it needs neither Keycloak nor the realm to be ready. On a port of its own,
  // because PORT staying closed is how the other services know to wait.
  const edge = Fastify({ loggerInstance: logger as FastifyBaseLogger, disableRequestLogging: true });
  registerErrorHandler(edge, logger);
  await edge.register(gate.edge);
  try {
    await edge.listen({ port: config.EDGE_PORT, host: '0.0.0.0' });
    logger.info({ port: config.EDGE_PORT }, 'Answering for sign-ins on their way to Keycloak');
  } catch (err) {
    logger.fatal({ err }, 'Failed to start the server for sign-ins on their way to Keycloak');
    process.exit(1);
  }

  // ── The realm ───────────────────────────────────────────────
  //
  // Everything this service writes to Keycloak at a start, and again when
  // Keycloak comes back from being away (CimdWatch). No step is fatal: a
  // gateway that starts with a stale realm can still serve every request, and
  // one that refuses to start can serve none. False when one of them failed,
  // or Keycloak answered one with a 5xx; the watch then does all of it again.
  const convergeRealm = (keycloak: KeycloakAdapter): Promise<boolean> => keycloak.withoutServerErrors(async () => {
    let done = true;
    const failed = (err: unknown, what: string): void => {
      done = false;
      logger.warn({ err }, what);
    };

    // Provision the dedicated admin service account (using the bootstrap admin)
    // so all services can authenticate with client-credentials, not the master
    // admin user's password.
    await keycloak.ensureServiceAccount();

    // Client metadata documents: the realm's policy for them is written, or
    // taken out. First, because a Keycloak that came back without the feature
    // answers no sign-in at all while the policy is there.
    const checked = await cimdWatch?.check();

    // This service owns the realm's themes, its reset-password flow, its
    // brute-force limits and its required actions — see
    // ownedRealmSettings(). Doing it here rather than only when an app is
    // registered is what makes a setting added in a release actually reach
    // a deployment that already has all the apps it is ever going to have.
    try {
      await keycloak.ensureSharedRealm();
    } catch (err) {
      failed(err, 'Could not converge the shared realm');
    }

    // The hosts a registered MCP client may name and the operator's client cap
    // reach the realm here too, not only when an app with MCP registers: a new
    // release, or raising MCP_DCR_MAX_CLIENTS because the realm is filling up,
    // must not also need an app redeploy. Both only add.
    try {
      await keycloak.ensureMcpTrustedHosts();
      await keycloak.ensureMcpClientCap();
    } catch (err) {
      failed(err, "Could not bring the realm's limits for MCP registrations up to date");
    }

    // On a first installation there was no realm to check until now.
    if (checked === false && (await cimdWatch?.check()) === false) done = false;

    // ── Account Selector: Session-check Client ──
    // Needed by BOTH the account selector and the consent gate: it is the
    // public client the gateway probes with, and the only one whose code it
    // can redeem to find out who is signed in.
    if ((config.ACCOUNT_SELECTOR_ENABLED || config.CONSENT_GATE_ENABLED) && config.AUTH_GATEWAY_PUBLIC_URL && config.SHARED_REALM_NAME) {
      const sessionCheckClientId = 'auth-gateway-session-check';
      const callbackUrl = config.AUTH_GATEWAY_PUBLIC_URL.replace(/\/+$/, '') + '/api/v1/_session-check/callback';
      // PUBLIC, with no password grant: the gateway redeems its probe codes
      // with no secret, and nothing else may ever use this client. Converged
      // through the adapter, which is the one place that holds an admin token
      // -- this used to be a second, hand-rolled admin client that only knew
      // the service account, so on a bootstrap-only configuration the "make
      // public" step silently failed and every probe with it.
      const sessionCheckClient = {
        redirectUris: [callbackUrl],
        webOrigins: [],
        publicClient: true,
        directAccessGrants: false,
      };
      try {
        await authProvider.createClient(config.SHARED_REALM_NAME, {
          clientId: sessionCheckClientId,
          ...sessionCheckClient,
        });
        logger.info({ clientId: sessionCheckClientId }, 'Session-check client created');
      } catch (err: unknown) {
        // ConflictError (409) means the client already exists -- converge it
        if (err instanceof AppError && err.statusCode === 409) {
          try {
            await authProvider.updateClient(config.SHARED_REALM_NAME, sessionCheckClientId, sessionCheckClient);
            logger.info({ clientId: sessionCheckClientId }, 'Session-check client converged');
          } catch (updateErr) {
            failed(updateErr, 'Failed to update session-check client');
          }
        } else {
          failed(err, 'Failed to create session-check client, account selector may not work');
        }
      }
    }

    // Record the operator's document, so a consent can name a version that
    // something in the database actually describes.
    try {
      await consent?.ensurePlatformDocument();
    } catch (err) {
      logger.error({ err }, 'Could not record the platform terms document');
    }
    if (returnUri && config.SHARED_REALM_NAME) {
      try {
        await authProvider.ensureConsentRedirectUri?.(config.SHARED_REALM_NAME, returnUri);
      } catch (err) {
        failed(err, 'Could not converge the consent gate return URI');
      }
    }

    // Every app signs in through the one shared realm, so no app's token may
    // carry the identity provider's account-management roles, and no public
    // client may mint a token from a bare password.
    if (config.SHARED_REALM_NAME) {
      try {
        await authProvider.ensureNarrowRoleScope?.(config.SHARED_REALM_NAME);
      } catch (err) {
        failed(err, 'Could not narrow the role scope of the app clients');
      }
      // And no app's own client holds the scopes that carry another app's
      // audience: it would get them without anybody being asked.
      try {
        const registered = await db
          .select({ appId: apps.appId, config: apps.config, deletedAt: apps.deletedAt })
          .from(apps)
          .orderBy(apps.createdAt);
        await authProvider.ensureOwnMcpScopes?.(config.SHARED_REALM_NAME, mcpClaimants(registered));
      } catch (err) {
        failed(err, "Could not take the other apps' MCP scopes off the app clients");
      }
      try {
        await authProvider.ensureNoAdminCliPasswordGrant?.(config.SHARED_REALM_NAME);
      } catch (err) {
        failed(err, 'Could not turn off the password grant on admin-cli');
      }
    }
    return done;
  });

  let keycloakAway = false;
  let realmDone = true;
  if (keycloakAdapter) {
    const until = Date.now() + KEYCLOAK_WAIT_SECONDS * 1000;
    while (!(await keycloakAdapter.answers()) && !keycloakAway) {
      await new Promise((next) => setTimeout(next, KEYCLOAK_POLL_SECONDS * 1000));
      keycloakAway = Date.now() >= until;
    }
    if (keycloakAway) logger.warn('Keycloak does not answer yet; serving with the realm as it is, and setting it up as soon as Keycloak does');
    else realmDone = await convergeRealm(keycloakAdapter);
  }

  // ── Fastify Instance ────────────────────────────────────────
  const fastify = Fastify({
    // Requests are logged by the hooks below, without the secrets in a URL.
    // What a route has to say itself, such as why it refused a sign-in, goes
    // to the same log.
    loggerInstance: logger as FastifyBaseLogger,
    disableRequestLogging: true,
    bodyLimit: 1048576, // 1MB
    // Trust only the private ranges the Caddy gate / Traefik hop through, so
    // request.ip resolves to the real client and X-Forwarded-For sent by
    // internet clients can't spoof rate-limit/lockout buckets.
    trustProxy: ['loopback', 'uniquelocal'],
  });

  // CORS: reflect only allowlisted origins — the static env allowlist, the
  // registered apps' domains (a port on one is matched exactly) and the web
  // origins they declared (tenant frontends call the gateway directly).
  const checkOrigin = createOriginChecker({
    staticOrigins: config.CORS_ALLOWED_ORIGINS,
    loadAppOrigins: async () => {
      const rows = await db
        .select({ domain: apps.domain, config: apps.config })
        .from(apps)
        .where(eq(apps.status, 'active'));
      return {
        domains: rows.map((r) => r.domain).filter((d): d is string => !!d),
        origins: rows.flatMap((r) => appWebOriginsFromConfig(r.config)),
      };
    },
    logger,
  });

  await fastify.register(cors, {
    origin: checkOrigin,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Accept'],
  });

  // Security headers
  await fastify.register(helmet, {
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
  });

  // ── Rate Limiting ─────────────────────────────────────────
  fastify.addHook('onRequest', createRateLimitHook({
    redis,
    config: ADDRESS_LIMIT,
    platformAdminKey: config.PLATFORM_ADMIN_KEY,
    logger,
    bucketFor: gatewayBucket,
  }));

  // ── Request Logging ─────────────────────────────────────────
  fastify.addHook('onRequest', async (request) => {
    logger.info(
      { method: request.method, url: redactUrl(request.url), requestId: request.id },
      'Incoming request',
    );
  });

  fastify.addHook('onResponse', async (request, reply) => {
    logger.info(
      {
        method: request.method,
        url: redactUrl(request.url),
        statusCode: reply.statusCode,
        responseTime: reply.elapsedTime,
        requestId: request.id,
      },
      'Request completed',
    );
  });

  // ── Error Handler ───────────────────────────────────────────
  registerErrorHandler(fastify, logger);

  // ── Health Check ────────────────────────────────────────────
  fastify.get('/health', async (_request, reply) => {
    reply.send({ status: 'ok', service: 'auth-gateway' });
  });

  // ── Auth Middleware for Protected Routes ─────────────────────
  const authMiddleware = createAuthMiddleware(db, logger, config.PLATFORM_ADMIN_KEY, redis);

  // ── Route Registration ──────────────────────────────────────

  // Internal routes (platform admin key auth)
  await fastify.register(internalRoutes({
    authProvider,
    platformAdminKey: config.PLATFORM_ADMIN_KEY,
    sharedRealmName: config.SHARED_REALM_NAME,
    consent,
    protectedEmails: config.BOOTSTRAP_SUPER_ADMIN_EMAIL ? [config.BOOTSTRAP_SUPER_ADMIN_EMAIL] : [],
    logger,
    appIsRegistered: async (appId: string) => {
      const rows = await db
        .select({ status: apps.status, deletedAt: apps.deletedAt })
        .from(apps)
        .where(eq(apps.appId, appId))
        .limit(1);
      return rows.length > 0 && rows[0].status === 'active' && !rows[0].deletedAt;
    },
    acceptsNewUsers: async (appId: string) => {
      const rows = await db.select({ config: apps.config }).from(apps).where(eq(apps.appId, appId)).limit(1);
      return (rows[0]?.config as Record<string, unknown> | null | undefined)?.acceptNewUsers !== false;
    },
  }));

  // The two interactive pages the stack serves inside a sign-in. Registered
  // BEFORE the OIDC proxy, which hands its /auth route to `startConsentFlow`.
  await fastify.register(gate.plugin);

  // OIDC proxy routes (no auth middleware - these are public)
  await fastify.register(oidcRoutes({
    config,
    db,
    authProvider,
    redis,
    consent,
    startConsentFlow: gate.startFlow,
    advertiseCimd: () => cimdWatch?.offered === true,
  }));

  // Public self-service profile routes (JWT auth, no API key)
  if (config.SHARED_REALM_NAME) {
    await fastify.register(profileRoutes({
      authProvider,
      sharedRealmName: config.SHARED_REALM_NAME,
      keycloakBaseUrl: config.KEYCLOAK_BASE_URL,
      keycloakPublicUrl: config.KEYCLOAK_PUBLIC_URL,
    }));
  }

  // Protected routes (require API key with app_admin scope)
  const sharedRealm = !!config.SHARED_REALM_NAME;
  const requireUserInApp = createRequireUserInApp(authProvider, sharedRealm);
  await fastify.register(async (protectedScope) => {
    protectedScope.addHook('preHandler', authMiddleware);
    // Enforce per-app user ownership on any :userId route (shared-realm mode).
    protectedScope.addHook('preHandler', requireUserInApp);

    await protectedScope.register(userRoutes(authProvider, { sharedRealm, mailLimit: createMailLimit(redis, logger) }));
    await protectedScope.register(attributeRoutes(authProvider));
    await protectedScope.register(identityProviderRoutes(authProvider, { sharedRealm }));
    await protectedScope.register(themeRoutes(authProvider));
  });

  // ── Start Server ────────────────────────────────────────────
  try {
    await fastify.listen({ port: config.PORT, host: '0.0.0.0' });
    logger.info({ port: config.PORT }, 'Auth-gateway listening');
    // After listen, like paygate's sweep: a janitor run is no reason to hold
    // up the sign-ins this service exists for.
    dcrJanitor?.start();
    const keycloak = keycloakAdapter;
    if (keycloak) cimdWatch?.start(() => convergeRealm(keycloak), keycloakAway ? 'away' : realmDone ? 'done' : 'unfinished');
  } catch (err) {
    logger.fatal({ err }, 'Failed to start server');
    process.exit(1);
  }

  // ── Graceful Shutdown ───────────────────────────────────────
  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Received shutdown signal');
    dcrJanitor?.stop();
    cimdWatch?.stop();

    try {
      await fastify.close();
      // Last: sign-ins to Keycloak go on until this one closes.
      await edge.close();
      logger.info('Fastify server closed');
    } catch (err) {
      logger.error({ err }, 'Error closing Fastify');
    }

    try {
      await redis.quit();
      logger.info('Redis connection closed');
    } catch (err) {
      logger.error({ err }, 'Error closing Redis');
    }

    logger.info('Shutdown complete');
    process.exit(0);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
