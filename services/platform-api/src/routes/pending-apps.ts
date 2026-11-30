import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { PLATFORM_CONSENT_SCOPE, ValidationError } from '@saas-stack/shared';
import type { OrchestratorService } from '../services/orchestrator.js';
import { FIRST_KEY_SCOPES } from '../services/orchestrator.js';
import type { createAdminAuthMiddleware } from '../middleware/admin-auth.js';
import { REGISTER_SCOPE } from '../middleware/registrant-auth.js';
import { APP_ID_MAX_LENGTH, APP_ID_PATTERN, deriveAppId } from '../services/app-id.js';
import { API_KEY_SCOPES } from './api-keys.js';

/**
 * Reserving an app (docs/onboarding.md).
 *
 * The operator names an app and gets its key; the app registers itself with
 * that key. Strict like every other body on this API: a misspelt field is a
 * 400, not a silently default key.
 */
const reserveAppSchema = z
  .object({
    display_name: z.string().trim().min(1).max(255),
    app_id: z
      .string()
      .min(2)
      .max(APP_ID_MAX_LENGTH)
      .regex(APP_ID_PATTERN, 'app_id must be lowercase alphanumeric with hyphens, cannot start or end with a hyphen')
      .refine((v) => v !== PLATFORM_CONSENT_SCOPE, '"platform" is a reserved app id')
      .optional(),
    scopes: z.array(z.enum(API_KEY_SCOPES)).optional(),
    key_name: z.string().trim().min(1).max(255).optional(),
    expires_at: z.string().datetime().optional(),
  })
  .strict();

export function pendingAppsRoutes(
  orchestrator: OrchestratorService,
  adminAuth: ReturnType<typeof createAdminAuthMiddleware>,
) {
  return async function (fastify: FastifyInstance): Promise<void> {
    // POST /api/v1/pending-apps - Reserve an app id and issue its key
    fastify.post('/api/v1/pending-apps', { preHandler: adminAuth }, async (request, reply) => {
      const parsed = reserveAppSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid app reservation', {
          issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        });
      }
      const data = parsed.data;

      const expiresAt = data.expires_at ? new Date(data.expires_at) : undefined;
      if (expiresAt && expiresAt <= new Date()) {
        throw new ValidationError('expires_at lies in the past: the key would never work', { path: 'expires_at' });
      }

      // `register` always: without it the key could not make the one call it
      // exists for. In the canonical order, so the list reads the same however
      // it was asked for.
      const wanted = new Set<string>([...(data.scopes ?? FIRST_KEY_SCOPES), REGISTER_SCOPE]);
      const scopes = API_KEY_SCOPES.filter((s) => wanted.has(s));

      const result = await orchestrator.reserveApp({
        appId: data.app_id ?? deriveAppId(data.display_name),
        displayName: data.display_name,
        scopes,
        keyName: data.key_name ?? 'Default API Key',
        expiresAt,
      });
      reply.status(201).send(result);
    });
  };
}
