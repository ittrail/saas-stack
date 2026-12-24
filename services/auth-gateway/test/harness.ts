/**
 * The gateway's protected routes over the Keycloak stub, with the API-key
 * middleware replaced by a header convention:
 *
 *   Authorization: Bearer platform      the stack's PLATFORM_ADMIN_KEY
 *   Authorization: Bearer app:<appId>   an app_admin key belonging to <appId>
 *
 * Everything below the middleware — the membership check, the routes, the
 * adapter and its view of the realm — is the real code.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import type { Logger } from '@saas-stack/shared';
import { KeycloakAdapter } from '../src/adapters/keycloak/index.js';
import { createRequireUserInApp } from '../src/middleware/app-membership.js';
import { registerErrorHandler } from '../src/http/error-handler.js';
import { userRoutes } from '../src/routes/users.js';
import { attributeRoutes } from '../src/routes/attributes.js';
import { identityProviderRoutes } from '../src/routes/identity-providers.js';
import type { MailLimit } from '../src/middleware/mail-limit.js';
import type { KeycloakStub } from './keycloak-stub.js';

export const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  fatal: () => {},
  trace: () => {},
  child: () => silentLogger,
} as unknown as Logger;

export interface GatewayUnderTest {
  fastify: FastifyInstance;
  adapter: KeycloakAdapter;
}

export function adapterFor(stub: KeycloakStub, sharedRealm: string | undefined): KeycloakAdapter {
  return new KeycloakAdapter(
    'http://keycloak.test',
    undefined,
    undefined,
    silentLogger,
    sharedRealm,
    'SaaS Stack',
    'svc',
    'svc-secret',
    undefined,
    false,
    { fetch: stub.fetch },
  );
}

export async function buildGateway(
  stub: KeycloakStub,
  options: { sharedRealm?: string; mailLimit?: MailLimit } = { sharedRealm: 'saas-stack' },
): Promise<GatewayUnderTest> {
  const adapter = adapterFor(stub, options.sharedRealm);
  const fastify = Fastify({ logger: false });
  registerErrorHandler(fastify, silentLogger);

  const shared = Boolean(options.sharedRealm);
  const requireUserInApp = createRequireUserInApp(adapter, shared);

  await fastify.register(async (scope) => {
    scope.addHook('preHandler', async (request, reply) => {
      const header = request.headers.authorization ?? '';
      const token = header.replace(/^Bearer /, '');
      const appId = (request.params as { appId?: string }).appId ?? '';
      if (token === 'platform') {
        request.appId = appId;
        request.authTenantId = appId;
        request.apiKeyScopes = ['*'];
        request.platformAdmin = true;
        return;
      }
      if (token.startsWith('app:')) {
        const keyApp = token.slice(4);
        if (keyApp !== appId) {
          return reply.status(403).send({ error: { code: 'FORBIDDEN', message: 'key belongs to another app' } });
        }
        request.appId = keyApp;
        request.authTenantId = keyApp;
        request.apiKeyScopes = ['app_admin'];
        request.platformAdmin = false;
        return;
      }
      return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'no key' } });
    });
    scope.addHook('preHandler', requireUserInApp);
    await scope.register(userRoutes(adapter, { sharedRealm: shared, mailLimit: options.mailLimit }));
    await scope.register(attributeRoutes(adapter));
    await scope.register(identityProviderRoutes(adapter, { sharedRealm: shared }));
  });

  await fastify.ready();
  return { fastify, adapter };
}

export function asPlatform(): Record<string, string> {
  return { authorization: 'Bearer platform' };
}

export function asApp(appId: string): Record<string, string> {
  return { authorization: 'Bearer app:' + appId };
}
