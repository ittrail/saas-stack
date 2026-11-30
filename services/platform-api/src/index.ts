import Fastify, { type FastifyError } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import { createLogger, createRedisClient, AppError, checkRateLimit, createOriginChecker } from '@saas-stack/shared';
import type { RateLimitConfig } from '@saas-stack/shared';
import { createPlatformDb } from '@saas-stack/db';
import { loadPlatformApiConfig } from './config.js';
import { createAdminAuthMiddleware } from './middleware/admin-auth.js';
import { createRegistrantAuth } from './middleware/registrant-auth.js';
import { OrchestratorService } from './services/orchestrator.js';
import { ApiKeyService } from './services/api-key-service.js';
import { LicensingService } from './services/licensing-service.js';
import { ConsentService } from './services/consent-service.js';
import { appsRoutes } from './routes/apps.js';
import { apiKeysRoutes } from './routes/api-keys.js';
import { pendingAppsRoutes } from './routes/pending-apps.js';
import { healthRoutes } from './routes/health.js';
import { gdprRoutes } from './routes/gdpr.js';
import { suspensionRoutes } from './routes/suspension.js';
import { consentRoutes } from './routes/consent.js';
import { licensingRoutes } from './routes/licensing.js';

async function main() {
  // Load config
  const config = loadPlatformApiConfig();

  // Create logger
  const logger = createLogger('platform-api');

  // Create Redis client
  const redis = createRedisClient(config.REDIS_URL, logger);

  // Create platform DB connection
  const db = createPlatformDb(config.DATABASE_URL);

  // Create services
  const licensing = new LicensingService(db, config, logger);
  const consent = new ConsentService(db, logger);
  const orchestrator = new OrchestratorService(db, config, logger, licensing, consent);
  const apiKeyService = new ApiKeyService(db, config, logger);

  // The roots exist from the first boot, not from the first sale: an operator
  // needs the public keys to bake into an app's build long before anything is
  // bought, and all of them, because that list is what makes rotation free
  // later. Failing here is not fatal — every other route would be failing too,
  // and the roots are established on first use anyway — but it is logged
  // loudly, because a stack with no readable root cannot issue a licence and
  // will not say so until someone pays.
  try {
    await licensing.ensureRoots();
    const root = await licensing.getRootPublicKey();
    const trusted = await licensing.getTrustedRootPublicKeys();
    logger.info(
      {
        rootId: root.rootId,
        source: root.source,
        publicKey: root.publicKey,
        trustedRootCount: trusted.length,
      },
      'Licence roots ready',
    );
  } catch (err) {
    logger.error(
      { err },
      'Could not establish the licence roots at startup. No licence can be issued until ' +
        'this is fixed — check LICENSE_ROOT_PASSWORD.',
    );
  }

  // THE ONE FAILURE THAT USED TO SAY NOTHING AT ALL.
  //
  // Changing LICENSE_ROOT_PASSWORD does not break a single thing that would
  // show up here: the roots are still in the table, every read-only licensing
  // route still answers 200, and the portal renders the rows. `ensureRoots`
  // above does not even fail — it only generates, and generated roots already
  // exist — so the catch never fires. The first symptom was a 503 at a
  // customer's checkout, hours or weeks later.
  //
  // So the keys are OPENED at boot, and if they do not open the operator is
  // told in the strongest terms the logger has, by name, with what to do. The
  // process still starts: refusing to boot would take out app registration,
  // API keys and GDPR with it, and those are unaffected. Everything that reads
  // this state — /api/v1/health, GET /licensing/roots, the admin portal —
  // reports it too, so a restart is not the only place it is visible.
  const keyAccess = await licensing.checkKeyAccess();
  if (keyAccess.status === 'unreadable') {
    logger.fatal(
      { storedRootCount: keyAccess.storedRootCount, passwordConfigured: keyAccess.passwordConfigured },
      `LICENCE SIGNING KEYS ARE UNREADABLE. ${keyAccess.message} ` +
        'platform-api has started, but every licence issuance and renewal will fail with 503 ' +
        'until the password that sealed these keys is restored.',
    );
  } else if (keyAccess.status === 'not_configured') {
    logger.warn({ msg: keyAccess.message }, 'Licensing is not configured; no licence can be issued');
  }

  // Create admin auth middleware, and the one that also admits an app's own
  // key with the register scope to POST /api/v1/apps.
  const adminAuth = createAdminAuthMiddleware(config, redis);
  const registrantAuth = createRegistrantAuth(config, redis, db);

  // Create Fastify server
  const fastify = Fastify({
    logger: false, // We use our own pino logger
    bodyLimit: 1048576, // 1MB
    disableRequestLogging: true,
    // Trust only the private ranges the Caddy gate / Traefik hop through, so
    // request.ip resolves to the real client and X-Forwarded-For sent by
    // internet clients can't spoof rate-limit/lockout buckets.
    trustProxy: ['loopback', 'uniquelocal'],
  });

  // CORS: platform-api is called server-to-server; only the static env
  // allowlist (if any) gets cross-origin browser access.
  const checkOrigin = createOriginChecker({
    staticOrigins: config.CORS_ALLOWED_ORIGINS,
    logger,
  });

  await fastify.register(cors, {
    origin: checkOrigin,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  });

  // Security headers
  await fastify.register(helmet, {
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
  });

  // ── Rate Limiting ─────────────────────────────────────────
  const rateLimitConfig: RateLimitConfig = {
    keyPrefix: 'rl:platform',
    maxRequests: 60,
    windowSeconds: 60,
  };

  fastify.addHook('onRequest', async (request, reply) => {
    if (request.url === '/health') return;
    let result;
    try {
      result = await checkRateLimit(redis, rateLimitConfig, request.ip);
    } catch (err) {
      // Fail closed: without Redis there is no rate limiting or lockout, so
      // refuse traffic instead of silently dropping brute-force protection.
      logger.error({ err }, 'Rate limiter unavailable (Redis down?), failing closed');
      return reply.status(503).send({
        error: { code: 'SERVICE_UNAVAILABLE', message: 'Service temporarily unavailable' },
      });
    }
    reply.header('X-RateLimit-Limit', result.limit);
    reply.header('X-RateLimit-Remaining', result.remaining);
    if (!result.allowed) {
      // Returned, so the handler is skipped in every Fastify configuration,
      // not only while every onSend hook is synchronous (audit F-14).
      return reply.status(429).send({
        error: { code: 'RATE_LIMITED', message: 'Too many requests' },
      });
    }
  });

  // Request logging
  fastify.addHook('onRequest', async (request) => {
    logger.info(
      { method: request.method, url: request.url, requestId: request.id },
      'Incoming request',
    );
  });

  fastify.addHook('onResponse', async (request, reply) => {
    logger.info(
      {
        method: request.method,
        url: request.url,
        statusCode: reply.statusCode,
        requestId: request.id,
        responseTime: reply.elapsedTime,
      },
      'Request completed',
    );
  });

  // Error handler
  fastify.setErrorHandler<FastifyError>(async (error, request, reply) => {
    if (error instanceof AppError) {
      logger.warn(
        { err: error, method: request.method, url: request.url },
        error.message,
      );
      return reply.status(error.statusCode).send({
        error: error.code,
        message: error.message,
        details: error.details,
      });
    }

    // Fastify validation errors
    if (error.validation) {
      return reply.status(400).send({
        error: 'VALIDATION_ERROR',
        message: error.message,
        details: { validation: error.validation },
      });
    }

    logger.error(
      { err: error, method: request.method, url: request.url },
      'Unhandled error',
    );

    return reply.status(500).send({
      error: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred',
    });
  });

  // Register route plugins
  await fastify.register(appsRoutes(orchestrator, adminAuth, registrantAuth));
  await fastify.register(apiKeysRoutes(apiKeyService, adminAuth));
  await fastify.register(pendingAppsRoutes(orchestrator, adminAuth));
  await fastify.register(gdprRoutes(orchestrator, config, logger, adminAuth, consent));
  await fastify.register(suspensionRoutes(orchestrator, config, logger, adminAuth));
  await fastify.register(consentRoutes(orchestrator, consent, adminAuth, registrantAuth));
  await fastify.register(licensingRoutes(licensing, adminAuth));
  await fastify.register(healthRoutes(db, redis, config, logger, adminAuth, licensing));

  // Start server
  const address = await fastify.listen({ port: config.PORT, host: '0.0.0.0' });
  logger.info({ address, environment: config.ENVIRONMENT }, 'Platform API server started');

  // Graceful shutdown
  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Received shutdown signal, closing gracefully...');

    try {
      await fastify.close();
      logger.info('Fastify server closed');
    } catch (err) {
      logger.error({ err }, 'Error closing Fastify server');
    }

    try {
      await redis.quit();
      logger.info('Redis connection closed');
    } catch (err) {
      logger.error({ err }, 'Error closing Redis connection');
    }

    logger.info('Shutdown complete');
    process.exit(0);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('Failed to start platform-api:', err);
  process.exit(1);
});
