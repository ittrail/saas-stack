import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { PlatformDb } from '@saas-stack/db';
import type { RedisClient, Logger } from '@saas-stack/shared';
import type { PlatformApiConfig } from '../config.js';
import type { createAdminAuthMiddleware } from '../middleware/admin-auth.js';
import type { LicensingService } from '../services/licensing-service.js';

interface ServiceHealth {
  status: 'healthy' | 'unhealthy';
  latencyMs?: number;
  error?: string;
}

async function checkPostgres(db: PlatformDb): Promise<ServiceHealth> {
  const start = Date.now();
  try {
    await db.execute(sql`SELECT 1`);
    return { status: 'healthy', latencyMs: Date.now() - start };
  } catch (error) {
    return {
      status: 'unhealthy',
      latencyMs: Date.now() - start,
      error: error instanceof Error ? error.message : 'Unknown error',
    };
  }
}

async function checkRedis(redis: RedisClient): Promise<ServiceHealth> {
  const start = Date.now();
  try {
    await redis.set('health:platform-api', 'ok', 10);
    const value = await redis.get('health:platform-api');
    if (value !== 'ok') {
      return { status: 'unhealthy', latencyMs: Date.now() - start, error: 'Redis read/write mismatch' };
    }
    return { status: 'healthy', latencyMs: Date.now() - start };
  } catch (error) {
    return {
      status: 'unhealthy',
      latencyMs: Date.now() - start,
      error: error instanceof Error ? error.message : 'Unknown error',
    };
  }
}

async function checkService(baseUrl: string, adminKey: string): Promise<ServiceHealth> {
  const start = Date.now();
  try {
    const response = await fetch(`${baseUrl}/health`, {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${adminKey}` },
      signal: AbortSignal.timeout(5000),
    });

    if (response.ok) {
      return { status: 'healthy', latencyMs: Date.now() - start };
    }

    return {
      status: 'unhealthy',
      latencyMs: Date.now() - start,
      error: `HTTP ${response.status}`,
    };
  } catch (error) {
    return {
      status: 'unhealthy',
      latencyMs: Date.now() - start,
      error: error instanceof Error ? error.message : 'Unknown error',
    };
  }
}

/**
 * Whether the stack can still open its own licence signing keys.
 *
 * Reported here because the failure it detects has no other symptom until
 * somebody pays: the keys stay in the table, every read-only licensing route
 * goes on answering 200, and the first sign of trouble is a 503 at a
 * customer's checkout. 'not_configured' is not a fault — a stack that sells
 * nothing needs no roots — but keys that EXIST and cannot be opened degrade
 * the service, because that is precisely what has happened.
 */
async function checkLicensing(licensing: LicensingService): Promise<ServiceHealth & { detail?: string }> {
  const start = Date.now();
  const access = await licensing.checkKeyAccess();
  return {
    status: access.status === 'unreadable' ? 'unhealthy' : 'healthy',
    latencyMs: Date.now() - start,
    ...(access.status === 'unreadable' ? { error: access.message } : {}),
    detail: access.status,
  };
}

const AVAILABLE_AUTH_PROVIDERS = ['keycloak'];
const AVAILABLE_BILLING_PROVIDERS = ['paddle', 'stripe'];

export function healthRoutes(
  db: PlatformDb,
  redis: RedisClient,
  config: PlatformApiConfig,
  logger: Logger,
  adminAuth: ReturnType<typeof createAdminAuthMiddleware>,
  licensing: LicensingService,
) {
  return async function (fastify: FastifyInstance): Promise<void> {
    // GET /health — liveness, unauthenticated, for the compose healthcheck
    // and a load balancer. It says the process is up and nothing else; the
    // authenticated /api/v1/health below is the one that names what is wrong.
    // Exempt from the rate limiter in index.ts, like the gateway's.
    fastify.get('/health', async (_request, reply) => {
      reply.send({ status: 'ok', service: 'platform-api' });
    });

    // GET /api/v1/health - Check health of all services
    fastify.get(
      '/api/v1/health',
      { preHandler: adminAuth },
      async (_request, reply) => {
        const [postgres, redisHealth, authGateway, paygate, licensingHealth] = await Promise.all([
          checkPostgres(db),
          checkRedis(redis),
          checkService(config.AUTH_GATEWAY_URL, config.PLATFORM_ADMIN_KEY),
          checkService(config.PAYGATE_URL, config.PLATFORM_ADMIN_KEY),
          checkLicensing(licensing),
        ]);

        const allHealthy =
          postgres.status === 'healthy' &&
          redisHealth.status === 'healthy' &&
          authGateway.status === 'healthy' &&
          paygate.status === 'healthy' &&
          licensingHealth.status === 'healthy';

        const status = allHealthy ? 'healthy' : 'degraded';
        const httpStatus = allHealthy ? 200 : 503;

        reply.status(httpStatus).send({
          status,
          service: 'platform-api',
          timestamp: new Date().toISOString(),
          checks: {
            postgres,
            redis: redisHealth,
            authGateway,
            paygate,
            licensing: licensingHealth,
          },
        });
      },
    );

    // GET /api/v1/providers - List active and available providers
    fastify.get(
      '/api/v1/providers',
      { preHandler: adminAuth },
      async (_request, reply) => {
        reply.send({
          auth: {
            available: AVAILABLE_AUTH_PROVIDERS,
            active: 'keycloak',
          },
          billing: {
            available: AVAILABLE_BILLING_PROVIDERS,
            active: config.BILLING_PROVIDER,
          },
        });
      },
    );
  };
}
