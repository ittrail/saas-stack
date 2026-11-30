import type { FastifyInstance } from 'fastify';
import { ValidationError } from '@saas-stack/shared';
import type { OrchestratorService } from '../services/orchestrator.js';
import type { ConsentService } from '../services/consent-service.js';
import type { createAdminAuthMiddleware } from '../middleware/admin-auth.js';
import { refuseForeignApp, type createRegistrantAuth } from '../middleware/registrant-auth.js';

/**
 * The read side of consent: what an app asks for, and what one user has given.
 *
 * These are the two questions a Keycloak user attribute could never answer —
 * "which document, at which version" and "show me the history" — and they are
 * what the admin portal renders. Admin-key only: a consent record is personal
 * data and evidence at the same time, and neither is app-facing.
 */

const USER_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function consentRoutes(
  orchestrator: OrchestratorService,
  consent: ConsentService,
  adminAuth: ReturnType<typeof createAdminAuthMiddleware>,
  registrantAuth: ReturnType<typeof createRegistrantAuth>,
) {
  return async function (fastify: FastifyInstance): Promise<void> {
    // GET /api/v1/apps/:appId/consent — the app's own documents, in order
    fastify.get<{ Params: { appId: string } }>(
      '/api/v1/apps/:appId/consent',
      { preHandler: adminAuth },
      async (request, reply) => {
        const { appId } = request.params;
        const app = await orchestrator.getApp(appId);
        const config = app.config as Record<string, unknown> | undefined;
        const documents = await consent.appDocuments(appId, config?.consents, config?.terms);
        reply.send({
          appId,
          // An EMPTY list means this app asks for nothing of its own, so its
          // users see the platform document alone. That is a legitimate,
          // common state and is reported as itself rather than as an error.
          documents,
        });
      },
    );

    // GET /api/v1/apps/:appId/users/:userId/consents — the audit view
    fastify.get<{ Params: { appId: string; userId: string } }>(
      '/api/v1/apps/:appId/users/:userId/consents',
      { preHandler: adminAuth },
      async (request, reply) => {
        const { userId } = request.params;
        if (!USER_ID_RE.test(userId)) throw new ValidationError('Invalid userId format (expected UUID)');
        // Deliberately NOT filtered by appId: a user's platform consent is not
        // any app's, and a page that showed only this app's row would hide the
        // half that matters most.
        reply.send({ userId, consents: await consent.forUser(userId) });
      },
    );

    // GET /api/v1/apps/:appId/users/:userId/consent/status — the lock
    //
    // Steering MCP clients through the consent gate is not a lock: a client
    // can ignore discovery and authorize at Keycloak directly. So a resource
    // server asks here, before it serves a person's first MCP token, whether
    // that person has accepted what the gate would ask for
    // (docs/mcp.md, "MCP sign-ins pass the consent gate"). The gateway computes the answer with the
    // gate's own code; this route checks the app exists and pins the shape a
    // resource server is built against — nothing the gateway adds leaks out.
    //
    // Unlike the audit routes above, the caller is the app itself, and an app
    // instance holds its own `ssk_` key with the `register` scope, not the
    // platform key (audit F-04 took that out of every app's environment). So
    // this one also answers that key — for its own app only — which is all
    // the lock needs: a yes/no about this app's documents and the platform's,
    // never the history, the IPs or another app's users.
    fastify.get<{ Params: { appId: string; userId: string } }>(
      '/api/v1/apps/:appId/users/:userId/consent/status',
      { preHandler: registrantAuth },
      async (request, reply) => {
        const { appId, userId } = request.params;
        if (request.registrant) refuseForeignApp(request.registrant, appId);
        if (!USER_ID_RE.test(userId)) throw new ValidationError('Invalid userId format (expected UUID)');
        await orchestrator.getApp(appId);
        const status = await orchestrator.consentStatus(appId, userId);
        const outstanding = Array.isArray(status.outstanding) ? status.outstanding : [];
        reply.send({
          appId,
          userId,
          gate: status.gate === 'disabled' ? 'disabled' : 'enabled',
          complete: status.complete === true,
          outstanding: outstanding.map((document: Record<string, unknown>) => ({
            scope: document.scope,
            key: document.key,
            version: document.version,
            required: document.required === true,
          })),
        });
      },
    );
  };
}
