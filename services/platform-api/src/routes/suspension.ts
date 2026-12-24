import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  AppError,
  MAX_SUSPENSION_REASON_LENGTH,
  NotFoundError,
  ValidationError,
  type Logger,
  type UserSuspension,
} from '@saas-stack/shared';
import type { OrchestratorService } from '../services/orchestrator.js';
import type { PlatformApiConfig } from '../config.js';
import type { createAdminAuthMiddleware } from '../middleware/admin-auth.js';
import { resolveWebhookTarget } from '../services/webhook-target.js';
import { postSignedWebhook } from '../services/app-webhook.js';

/**
 * SUSPENDING A USER, ACROSS THE STACK (docs/operations.md).
 *
 * The auth gateway does the Keycloak half — disabled, recorded, every session
 * and offline token ended — and answers the apps the person is a member of.
 * This route then tells every app that declared a `gdpr.suspendUserUrl`,
 * signed with that app's own secret exactly as the GDPR webhooks are, so it
 * can end its own sessions and take the person's content offline.
 *
 * EVERY app, not only the ones the account is marked for. The marker is
 * written by the consent gate, and a sign-in that did not pass the gate leaves
 * none, though the app has an account and content of that person. The contract
 * has always asked for a 200 for an unknown user, so the question costs an
 * app nothing. One the account is not marked for is not told the address: an
 * app that knows the person knows the id.
 *
 * FAILURE IS THE OPPOSITE OF ERASURE'S, ON PURPOSE. Erasure refuses to delete
 * the identity unless every app confirmed, because deleting first would strand
 * personal data. A suspension fails closed against the abuser: the Keycloak
 * half stands whatever an app answers, and the answer says per app who did not
 * confirm. Suspending again re-sends every webhook — that is the retry — and
 * the gateway keeps the original record, so a retry changes nothing else.
 */

const USER_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** How long one app may take to confirm. The operator is waiting on a page. */
const SUSPEND_WEBHOOK_TIMEOUT_MS = 15_000;
/** The gateway's half is several Keycloak calls, each bounded at 15 s there. */
const GATEWAY_TIMEOUT_MS = 60_000;

const actor = z.string().trim().min(1, 'actor: who is acting is required').max(320);
const suspendBodySchema = z
  .object({ actor, reason: z.string().max(MAX_SUSPENSION_REASON_LENGTH).optional() })
  .strict();
const unsuspendBodySchema = z.object({ actor }).strict();

/** What one app made of the news. */
export interface AppNotification {
  appId: string;
  /**
   * `confirmed` — any 2xx; `not_configured` — the app declared no
   * suspendUserUrl; `failed` — it answered otherwise, or its URL is refused;
   * `unreachable` — no answer; `unknown_app` — a membership marker names an
   * app the platform no longer has.
   */
  outcome: 'confirmed' | 'not_configured' | 'failed' | 'unreachable' | 'unknown_app';
  /** False when the account carries no membership of this app: it was asked all the same. */
  member: boolean;
  status?: number;
  message?: string;
}

/** The gateway's answer: the Keycloak half, and whom to tell. */
interface GatewayAnswer {
  userId: string;
  email?: string;
  enabled: boolean;
  suspension: UserSuspension | null;
  apps?: string[];
  sessionsEnded?: number | null;
  consentsRevoked?: string[];
  warnings?: string[];
}

interface SuspensionWebhookConfig {
  suspendUserUrl?: string;
  webhookSecret?: string;
}

export interface SuspensionRouteOptions {
  /** Injected by the tests; the platform's own `fetch` otherwise. For the gateway only, never for app webhooks. */
  fetch?: typeof globalThis.fetch;
}

export function suspensionRoutes(
  orchestrator: OrchestratorService,
  config: PlatformApiConfig,
  logger: Logger,
  adminAuth: ReturnType<typeof createAdminAuthMiddleware>,
  options: SuspensionRouteOptions = {},
) {
  const fetchImpl = options.fetch ?? globalThis.fetch;

  /**
   * The Keycloak half. A refusal the gateway explains — the operators
   * themselves, an unknown user, a stack without a shared realm — is passed
   * through with its code; anything else is a 502 and no app is told
   * anything, because nothing was suspended.
   */
  async function callGateway(userId: string, leaf: 'suspend' | 'unsuspend', body: Record<string, unknown>): Promise<GatewayAnswer> {
    let res: Response;
    try {
      res = await fetchImpl(`${config.AUTH_GATEWAY_URL}/internal/users/${encodeURIComponent(userId)}/${leaf}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${config.PLATFORM_ADMIN_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
      });
    } catch (err) {
      logger.error({ err, userId, leaf }, 'Could not reach the auth gateway for a suspension');
      throw new AppError(`The auth gateway could not be reached; the user was not ${leaf}ed.`, 502, 'UPSTREAM_ERROR');
    }
    const raw = await res.text();
    let parsed: { data?: GatewayAnswer; error?: { code?: string; message?: string; details?: Record<string, unknown> } } = {};
    try {
      parsed = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      // Not JSON: judged by the status alone.
    }
    if (!res.ok) {
      if ([400, 403, 404, 409].includes(res.status)) {
        throw new AppError(
          parsed.error?.message || `The auth gateway refused (${res.status})`,
          res.status,
          parsed.error?.code || 'UPSTREAM_REFUSED',
          parsed.error?.details,
        );
      }
      logger.error({ userId, leaf, status: res.status, body: raw.slice(0, 400) }, 'The auth gateway failed a suspension');
      throw new AppError(`The auth gateway answered ${res.status}; the user was not ${leaf}ed.`, 502, 'UPSTREAM_ERROR');
    }
    if (!parsed.data) {
      throw new AppError('The auth gateway answered without a body', 502, 'UPSTREAM_ERROR');
    }
    return parsed.data;
  }

  /** Tell one app. Never throws: every way it can go is an outcome for the operator to read. */
  async function notifyApp(appId: string, body: string): Promise<Omit<AppNotification, 'member'>> {
    let gdpr: SuspensionWebhookConfig | undefined;
    try {
      const app = await orchestrator.getAppSecrets(appId);
      gdpr = (app.config as Record<string, unknown> | undefined)?.gdpr as SuspensionWebhookConfig | undefined;
    } catch (err) {
      if (err instanceof NotFoundError) return { appId, outcome: 'unknown_app' };
      logger.error({ err, appId }, 'Could not read an app record for a suspension webhook');
      return { appId, outcome: 'failed', message: 'The app record could not be read' };
    }
    if (!gdpr?.suspendUserUrl) return { appId, outcome: 'not_configured' };
    if (!gdpr.webhookSecret) {
      return { appId, outcome: 'failed', message: 'The app declares a suspendUserUrl but no webhook secret is stored' };
    }

    const label = `Suspension webhook of app '${appId}'`;
    try {
      const target = await resolveWebhookTarget(gdpr.suspendUserUrl, label, {
        allowPrivate: config.GDPR_WEBHOOK_ALLOW_PRIVATE,
      });
      const res = await postSignedWebhook(target, label, gdpr.webhookSecret, body, SUSPEND_WEBHOOK_TIMEOUT_MS);
      if (res.ok) return { appId, outcome: 'confirmed', status: res.status };
      logger.error({ appId, status: res.status, body: res.body.slice(0, 400) }, 'An app did not confirm a suspension');
      return { appId, outcome: 'failed', status: res.status, message: `${label} answered ${res.status}` };
    } catch (err) {
      // A URL the address check refuses, and a redirect, are the app's
      // declaration at fault; anything else is the app not answering.
      if (err instanceof AppError) {
        logger.error({ err, appId }, 'An app\'s suspension webhook was refused');
        return { appId, outcome: 'failed', message: err.message };
      }
      logger.error({ err, appId }, 'An app\'s suspension webhook could not be reached');
      return { appId, outcome: 'unreachable', message: `${label} could not be reached` };
    }
  }

  async function notifyApps(memberOf: string[], payload: { userId: string; email: string; suspended: boolean; reason: string }) {
    const members = new Set(memberOf);
    const warnings: string[] = [];
    let declared: string[] = [];
    try {
      declared = (await orchestrator.listAppSecrets())
        .filter((app) => !app.deleted && (app.config.gdpr as SuspensionWebhookConfig | undefined)?.suspendUserUrl)
        .map((app) => app.appId);
    } catch (err) {
      logger.error({ err }, 'Could not list the apps for a suspension');
      warnings.push('The apps of the platform could not be listed: only those the account is a member of were told');
    }

    const outcomes = await Promise.all(
      [...new Set([...members, ...declared])].sort().map(async (appId) => {
        const member = members.has(appId);
        // Key order is the contract's: userId, email, suspended, reason.
        const body = JSON.stringify({
          userId: payload.userId,
          email: member ? payload.email : '',
          suspended: payload.suspended,
          // The operator's free text may name the person.
          reason: member ? payload.reason : '',
        });
        return { ...(await notifyApp(appId, body)), member };
      }),
    );
    const unconfirmed = outcomes.filter((o) => o.outcome === 'failed' || o.outcome === 'unreachable').map((o) => o.appId);
    return { outcomes, unconfirmed, warnings };
  }

  function requireUserId(userId: string): string {
    if (!USER_ID_RE.test(userId)) throw new ValidationError('Invalid userId format (expected UUID)');
    return userId;
  }

  return async function (fastify: FastifyInstance): Promise<void> {
    // POST /api/v1/users/:userId/suspend
    fastify.post<{ Params: { userId: string } }>(
      '/api/v1/users/:userId/suspend',
      { preHandler: adminAuth },
      async (request, reply) => {
        const userId = requireUserId(request.params.userId);
        const parsed = suspendBodySchema.safeParse(request.body ?? {});
        if (!parsed.success) {
          throw new ValidationError('Invalid request body', { issues: parsed.error.issues });
        }

        const k = await callGateway(userId, 'suspend', { actor: parsed.data.actor, reason: parsed.data.reason ?? '' });
        const suspension = k.suspension ?? { at: '', by: parsed.data.actor, reason: parsed.data.reason ?? '' };
        const email = k.email ?? '';
        const { outcomes, unconfirmed, warnings } = await notifyApps(k.apps ?? [], {
          userId,
          email,
          suspended: true,
          reason: suspension.reason ?? '',
        });

        logger.warn(
          {
            userId,
            actor: parsed.data.actor,
            reason: suspension.reason,
            sessionsEnded: k.sessionsEnded ?? null,
            warnings: [...(k.warnings ?? []), ...warnings],
            apps: outcomes.map((o) => `${o.appId}:${o.outcome}`),
          },
          unconfirmed.length > 0
            ? 'Suspended a user; some apps did not confirm (suspend again to retry)'
            : 'Suspended a user across the stack',
        );

        reply.send({
          userId,
          email,
          suspended: true,
          suspension,
          keycloak: {
            enabled: false,
            sessionsEnded: k.sessionsEnded ?? null,
            consentsRevoked: k.consentsRevoked ?? [],
            warnings: [...(k.warnings ?? []), ...warnings],
          },
          apps: outcomes,
          unconfirmed,
        });
      },
    );

    // POST /api/v1/users/:userId/unsuspend
    fastify.post<{ Params: { userId: string } }>(
      '/api/v1/users/:userId/unsuspend',
      { preHandler: adminAuth },
      async (request, reply) => {
        const userId = requireUserId(request.params.userId);
        const parsed = unsuspendBodySchema.safeParse(request.body ?? {});
        if (!parsed.success) {
          throw new ValidationError('Invalid request body', { issues: parsed.error.issues });
        }

        const k = await callGateway(userId, 'unsuspend', { actor: parsed.data.actor });
        const email = k.email ?? '';
        const { outcomes, unconfirmed, warnings } = await notifyApps(k.apps ?? [], { userId, email, suspended: false, reason: '' });

        logger.warn(
          { userId, actor: parsed.data.actor, apps: outcomes.map((o) => `${o.appId}:${o.outcome}`) },
          'Lifted the suspension of a user',
        );

        reply.send({
          userId,
          email,
          suspended: false,
          suspension: null,
          keycloak: { enabled: true, ...(warnings.length > 0 ? { warnings } : {}) },
          apps: outcomes,
          unconfirmed,
        });
      },
    );
  };
}
