import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { NotFoundError, AppError, ValidationError, type Logger } from '@saas-stack/shared';
import type { OrchestratorService } from '../services/orchestrator.js';
import type { PlatformApiConfig } from '../config.js';
import type { createAdminAuthMiddleware } from '../middleware/admin-auth.js';
import type { ConsentService } from '../services/consent-service.js';
import type { OpenErasures } from '../services/open-erasures.js';
import { resolveWebhookTarget } from '../services/webhook-target.js';
import { postSignedWebhook } from '../services/app-webhook.js';

// Keycloak user ids are UUIDs; app ids are short slugs (see apps.app_id).
const USER_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const APP_ID_RE = /^[a-z0-9][a-z0-9_-]{0,49}$/i;

/** How long one app webhook, and one paygate call, may take. */
const WEBHOOK_TIMEOUT_MS = 30_000;
/** An app's half of an export. The whole export is put together in memory. */
const MAX_APP_EXPORT_BYTES = 10 * 1024 * 1024;

/** What an erasure order may say beyond whom it is about. */
const eraseBodySchema = z.object({ evenIfSuspended: z.boolean().optional() });

function validateParams(appId: string, userId: string): void {
  if (!APP_ID_RE.test(appId)) {
    throw new ValidationError('Invalid appId format');
  }
  if (!USER_ID_RE.test(userId)) {
    throw new ValidationError('Invalid userId format (expected UUID)');
  }
}

/**
 * A DATA-SUBJECT REQUEST SPANS EVERY APP THE PERSON USES (audit F-05).
 *
 * In shared-realm mode a Keycloak user is one identity for every app on the
 * stack, and an erasure ordered through app A used to call A's webhook, erase
 * A's billing rows, and then delete the identity — while B and C kept a name
 * and an address keyed to a user id that no longer resolved, which is exactly
 * the "personal data nobody can find again" the route exists to prevent. An
 * export through A likewise answered with A's data alone.
 *
 * So both routes start from the person, not the app: the requesting app has
 * to hold the user (the membership check stays; one app cannot reach into
 * another's users), and the request then fans out to every app the user is a
 * member of — each app's own webhook, signed with that app's own secret, and
 * each app's paygate rows.
 *
 * AN ERASURE GOES ON TO THE OTHER APPS. A marker is written by the consent gate
 * and goes when an app removes the user, so an app without one can still hold
 * the person's data and a subscription that goes on charging. PayGate erases
 * for every app record there is, soft-deleted ones included, and every app that
 * declared a delete endpoint is asked, by the user id alone. What such an app
 * answers is reported and does not stop the erasure: otherwise one broken
 * endpoint would stand in the way of everybody's. Until it has confirmed it
 * stays on the list of `OpenErasures`, and the same order, given again after the
 * identity is gone, goes to the apps on that list.
 *
 * Failure is handled differently on the two paths, on purpose:
 *
 * - EXPORT degrades. An export missing one app's half is incomplete, and it
 *   says so per app in `apps[].warnings` and in `warning`.
 * - ERASURE does not. If any app cannot confirm, or paygate cannot erase, the
 *   whole call fails BEFORE the Keycloak identity is deleted — destroying the
 *   identity while a name and an email remain somewhere leaves personal data
 *   that can no longer even be found by the person it belongs to. The 502
 *   carries what did succeed; every step is idempotent (the guide requires a
 *   200 for an unknown user), so the order is simply given again. And if the
 *   identity itself cannot be deleted at the end, that is a 502 too, never a
 *   200 with a footnote (audit F-18).
 */
interface GdprWebhookConfig {
  deleteUserUrl?: string;
  exportUserDataUrl?: string;
  webhookSecret?: string;
}

/** One app the user belongs to, with what it declared for GDPR. */
interface MemberApp {
  appId: string;
  /** False when the marker names an app the platform no longer knows. */
  registered: boolean;
  gdpr?: GdprWebhookConfig;
}

/** What an erasure did at one app. */
interface AppErasure {
  appId: string;
  /**
   * `success`; `held`: the app answered 409, it keeps the data for now on
   * purpose; `failed:<status>`; `unreachable`; `not_configured`: it declared no
   * delete endpoint; `app_deleted`: a soft-deleted app the account is not
   * marked for, not asked; `unknown_app`: a marker names an app that is gone.
   */
  appDeletion: string;
  billingErasure?: Record<string, unknown>;
}

/** The account as the realm-wide directory shows it. */
interface DirectoryEntry {
  email?: string;
  apps: string[];
  suspension?: unknown;
  [key: string]: unknown;
}

export interface GdprRouteOptions {
  /** Injected by the tests; the platform's own `fetch` otherwise. Used for the stack's own services, never for app webhooks. */
  fetch?: typeof globalThis.fetch;
}

export function gdprRoutes(
  orchestrator: OrchestratorService,
  config: PlatformApiConfig,
  logger: Logger,
  adminAuth: ReturnType<typeof createAdminAuthMiddleware>,
  consent: ConsentService,
  openErasures: OpenErasures,
  options: GdprRouteOptions = {},
) {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const adminHeaders = { Authorization: `Bearer ${config.PLATFORM_ADMIN_KEY}` };

  function authGatewayUserUrl(appId: string, userId: string): string {
    return `${config.AUTH_GATEWAY_URL}/api/v1/${encodeURIComponent(appId)}/users/${encodeURIComponent(userId)}`;
  }

  /** The operator's own route to one account, whatever apps it is in. */
  function directoryUrl(userId: string): string {
    return `${config.AUTH_GATEWAY_URL}/internal/users/${encodeURIComponent(userId)}`;
  }

  /**
   * Fetch the user via the app-scoped auth-gateway route. The auth-gateway
   * enforces app membership on :userId routes, so a 404 here means the user
   * does not belong to this app — a GDPR order placed through an app must
   * come from an app the person actually uses.
   */
  async function requireUserInApp(appId: string, userId: string): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await fetchImpl(authGatewayUserUrl(appId, userId), {
        headers: adminHeaders,
        signal: AbortSignal.timeout(15000),
      });
    } catch (err) {
      logger.error({ err, appId, userId }, 'Failed to reach auth-gateway for membership check');
      throw new AppError('Could not verify user membership', 502, 'UPSTREAM_ERROR');
    }

    if (res.status === 404) {
      throw new NotFoundError('User', userId);
    }
    if (!res.ok) {
      logger.error({ appId, userId, status: res.status }, 'Membership check failed');
      throw new AppError('Could not verify user membership', 502, 'UPSTREAM_ERROR');
    }

    const data = (await res.json()) as Record<string, unknown>;
    return (data.data as Record<string, unknown>) || data;
  }

  /**
   * The account in the realm-wide directory, or null with a realm per tenant,
   * where there is none (the gateway answers 400).
   */
  async function directoryEntry(userId: string): Promise<DirectoryEntry | null> {
    let res: Response;
    try {
      res = await fetchImpl(directoryUrl(userId), {
        headers: adminHeaders,
        signal: AbortSignal.timeout(15000),
      });
    } catch (err) {
      logger.error({ err, userId }, 'Failed to reach auth-gateway for the user directory');
      throw new AppError('Could not list the apps this user belongs to', 502, 'UPSTREAM_ERROR');
    }
    if (res.status === 400) return null;
    if (res.status === 404) throw new NotFoundError('User', userId);
    if (!res.ok) {
      logger.error({ userId, status: res.status }, 'User directory lookup failed');
      throw new AppError('Could not list the apps this user belongs to', 502, 'UPSTREAM_ERROR');
    }
    const { data = {} } = (await res.json()) as { data?: { apps?: unknown; [key: string]: unknown } };
    const apps = Array.isArray(data.apps) ? (data.apps as unknown[]).filter((a): a is string => typeof a === 'string') : [];
    return { ...data, apps };
  }

  /** The requesting app first, then the other apps the account is marked for in a stable order; with a realm per tenant, the realm IS the app. */
  function memberAppIds(appId: string, entry: DirectoryEntry | null): string[] {
    return [appId, ...(entry?.apps ?? []).filter((a) => a !== appId).sort()];
  }

  /** The apps, with each one's GDPR declaration — secrets included, for signing. */
  async function memberApps(appId: string, userId: string): Promise<MemberApp[]> {
    const ids = memberAppIds(appId, await directoryEntry(userId));
    const out: MemberApp[] = [];
    for (const id of ids) {
      try {
        const app = await orchestrator.getAppSecrets(id);
        const gdpr = (app.config as Record<string, unknown> | undefined)?.gdpr as GdprWebhookConfig | undefined;
        out.push({ appId: id, registered: true, gdpr });
      } catch (err) {
        if (err instanceof NotFoundError) {
          // A marker for an app the platform no longer has. Nothing to call;
          // reported, so the record shows the marker was seen.
          out.push({ appId: id, registered: false });
          continue;
        }
        throw err;
      }
    }
    return out;
  }

  function paygateUserUrl(appId: string, userId: string, leaf: string): string {
    return `${config.PAYGATE_URL}/internal/apps/${encodeURIComponent(appId)}/users/${encodeURIComponent(userId)}/${leaf}`;
  }

  async function callPaygate(
    method: 'GET' | 'POST',
    url: string,
  ): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
    const res = await fetchImpl(url, {
      method,
      headers: adminHeaders,
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    const raw = await res.text();
    let body: Record<string, unknown>;
    try {
      body = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      body = { raw: raw.slice(0, 400) };
    }
    return { ok: res.ok, status: res.status, body };
  }

  async function callAppWebhook(
    appId: string,
    gdpr: GdprWebhookConfig,
    urlKey: 'deleteUserUrl' | 'exportUserDataUrl',
    userId: string,
    email: string,
  ): Promise<{ ok: boolean; status: number; body: string }> {
    const label = `GDPR ${urlKey} of app '${appId}'`;
    const target = await resolveWebhookTarget(gdpr[urlKey]!, label, {
      allowPrivate: config.GDPR_WEBHOOK_ALLOW_PRIVATE,
    });

    if (!gdpr.webhookSecret) {
      throw new AppError(`GDPR webhook secret not configured for app '${appId}'`, 500, 'GDPR_CONFIG_ERROR');
    }

    return postSignedWebhook(
      target,
      label,
      gdpr.webhookSecret,
      JSON.stringify({ userId, email }),
      WEBHOOK_TIMEOUT_MS,
      urlKey === 'exportUserDataUrl' ? MAX_APP_EXPORT_BYTES : undefined,
    );
  }

  /** Ask an app whose answer does not hold up the erasure, by the id alone; what came of it, in the words `appDeletion` uses. */
  async function askToDelete(appId: string, gdpr: GdprWebhookConfig, userId: string): Promise<string> {
    try {
      const res = await callAppWebhook(appId, gdpr, 'deleteUserUrl', userId, '');
      if (res.ok) return 'success';
      if (res.status === 409) {
        logger.warn({ appId, userId, body: res.body.slice(0, 400) }, 'An app holds a deletion back; the erasure goes on');
        return 'held';
      }
      logger.error({ appId, userId, status: res.status, body: res.body.slice(0, 400) }, 'App delete endpoint failed; the erasure goes on');
      return `failed:${res.status}`;
    } catch (err) {
      logger.error({ err, appId, userId }, 'Failed to call app delete endpoint; the erasure goes on');
      return 'unreachable';
    }
  }

  return async function (fastify: FastifyInstance): Promise<void> {
    // POST /api/v1/apps/:appId/users/:userId/export — Data Export (DSGVO Art. 20)
    fastify.post<{ Params: { appId: string; userId: string } }>(
      '/api/v1/apps/:appId/users/:userId/export',
      { preHandler: adminAuth },
      async (request, reply) => {
        const { appId, userId } = request.params;
        validateParams(appId, userId);

        // The requesting app has to exist and has to hold the user.
        await orchestrator.getApp(appId);
        const identity = await requireUserInApp(appId, userId);
        const email = (identity.email as string) || '';

        const members = await memberApps(appId, userId);
        const perApp: Array<{ appId: string; appData: Record<string, unknown>; billing: Record<string, unknown> | null; warnings: string[] }> = [];

        for (const member of members) {
          const warnings: string[] = [];
          let appData: Record<string, unknown> = {};
          let billing: Record<string, unknown> | null = null;

          if (!member.registered) {
            warnings.push('This app is no longer registered on the platform; nothing could be asked of it');
            perApp.push({ appId: member.appId, appData, billing, warnings });
            continue;
          }

          if (member.gdpr?.exportUserDataUrl) {
            try {
              const res = await callAppWebhook(member.appId, member.gdpr, 'exportUserDataUrl', userId, email);
              if (res.ok) {
                try {
                  appData = JSON.parse(res.body) as Record<string, unknown>;
                } catch {
                  warnings.push('App export endpoint did not return JSON');
                }
              } else {
                warnings.push(`App export endpoint returned ${res.status}`);
                logger.warn({ appId: member.appId, userId, status: res.status }, 'App export endpoint failed');
              }
            } catch (err) {
              warnings.push(err instanceof AppError ? err.message : 'App export endpoint unreachable');
              logger.warn({ err, appId: member.appId, userId }, 'Failed to call app export endpoint');
            }
          } else {
            warnings.push('GDPR export endpoint not configured for this app');
          }

          // The billing half: subscriptions, the credit ledger, invoices,
          // licences and mail history, per app.
          try {
            const res = await callPaygate('GET', paygateUserUrl(member.appId, userId, 'data'));
            if (res.ok) {
              billing = res.body;
            } else {
              warnings.push(`PayGate export returned ${res.status}`);
              logger.warn({ appId: member.appId, userId, status: res.status }, 'PayGate export failed');
            }
          } catch (err) {
            warnings.push('PayGate is unreachable, so the billing data is missing from this export');
            logger.warn({ err, appId: member.appId, userId }, 'Failed to call PayGate for the GDPR export');
          }

          perApp.push({ appId: member.appId, appData, billing, warnings });
        }

        // The consents: what this person agreed to, at which version, on
        // which day, and in which language they read it. They are the
        // subject's own data and Art. 20 is not a place to be coy about what
        // is held, so every column goes -- the IP and the user agent included.
        // Not app-scoped: the PLATFORM consent is not any app's.
        let consents: unknown[] = [];
        let consentWarning: string | undefined;
        try {
          consents = await consent.forUser(userId);
        } catch (err) {
          consentWarning = 'The consent records could not be read and are missing from this export';
          logger.warn({ err, appId, userId }, 'Failed to read consent records for the GDPR export');
        }

        const requesting = perApp[0];
        const warnings = [
          ...perApp.flatMap((a) => a.warnings.map((w) => (perApp.length > 1 ? `${a.appId}: ${w}` : w))),
          ...(consentWarning ? [consentWarning] : []),
        ];

        const result: Record<string, unknown> = {
          appId,
          userId,
          exportedAt: new Date().toISOString(),
          identity,
          // The requesting app's halves, where they always were; every app's
          // under `apps`, the requesting one first.
          appData: requesting.appData,
          billing: requesting.billing,
          apps: perApp,
          consents,
        };

        if (warnings.length > 0) {
          // `warning` stays a string for the callers that already read it.
          result.warning = warnings.join('; ');
          result.warnings = warnings;
        }

        reply.send(result);
      },
    );

    // GET /api/v1/erasures/open — the apps that still have to confirm an
    // erasure. The page an operator ordered it on is long closed by then, and
    // a person who deleted their own account cannot follow it up at all.
    fastify.get('/api/v1/erasures/open', { preHandler: adminAuth }, async (_request, reply) => {
      reply.send({ open: await openErasures.list() });
    });

    // POST /api/v1/apps/:appId/users/:userId/delete — Account Deletion (DSGVO Art. 17)
    fastify.post<{ Params: { appId: string; userId: string } }>(
      '/api/v1/apps/:appId/users/:userId/delete',
      { preHandler: adminAuth },
      async (request, reply) => {
        const { appId, userId } = request.params;
        validateParams(appId, userId);
        const order = eraseBodySchema.safeParse(request.body ?? {});
        if (!order.success) {
          throw new ValidationError('Invalid request body', { issues: order.error.issues });
        }

        let entry: DirectoryEntry | null = null;
        let email = '';
        /** The apps an earlier order left open, when the identity is gone already. */
        let open: string[] | null = null;
        try {
          entry = await directoryEntry(userId);
          await orchestrator.getApp(appId);
          // Before anything is erased: with the account the suspension would go
          // too, and what the apps kept because of it. The person's own order
          // comes through here as well, from a page that stays open for minutes
          // after the suspension; whether a suspended account goes is the
          // operator's to say.
          if (entry?.suspension && !order.data.evenIfSuspended) {
            throw new AppError(
              'This account is suspended, so it is not deleted on its own request. The operator of the platform decides about it.',
              409,
              'USER_SUSPENDED',
            );
          }
          // Scope the order to the app: a user of other apps only 404s here. An
          // account that carries no membership at all belongs to no other app
          // either, and has to be erasable through some app.
          const identity = entry && entry.apps.length === 0 ? entry : await requireUserInApp(appId, userId);
          email = (identity.email as string) || '';
        } catch (err) {
          // With an entry the account is there, and only not this app's.
          if (!(err instanceof NotFoundError) || entry) throw err;
          open = await openErasures.appsFor(userId);
          if (open.length === 0) throw err;
        }

        const records = new Map((await orchestrator.listAppSecrets()).map((app) => [app.appId, app]));
        const declared = (id: string) => records.get(id)?.config.gdpr as GdprWebhookConfig | undefined;
        const members = open ? [] : memberAppIds(appId, entry);
        const results: AppErasure[] = [];
        const others: AppErasure[] = [];
        const abort: (message: string, code: string, status?: number) => never = (message, code, status = 502) => {
          throw new AppError(message, status, code, {
            apps: results,
            otherApps: others,
            retry: 'Every step is idempotent: give the order again once the failing endpoint answers.',
          });
        };

        // Step 1: every app's delete endpoint, each signed with its own
        // secret. A refusal or an unreachable endpoint aborts before any
        // identity is touched; the apps already called have deleted their
        // half, and will answer 200 to the retry (deletion is idempotent). A
        // soft-deleted app is out of service, so it is asked like the apps in
        // step 2, by the id alone: its silence would block the erasure for good.
        for (const memberId of members) {
          const record = records.get(memberId);
          const gdpr = declared(memberId);
          if (!record) {
            results.push({ appId: memberId, appDeletion: 'unknown_app' });
            continue;
          }
          if (!gdpr?.deleteUserUrl) {
            logger.warn({ appId: memberId, userId }, 'No GDPR delete endpoint configured for this app; its half is not called');
            results.push({ appId: memberId, appDeletion: 'not_configured' });
            continue;
          }
          if (record.deleted) {
            results.push({ appId: memberId, appDeletion: await askToDelete(memberId, gdpr, userId) });
            continue;
          }
          let res: { ok: boolean; status: number; body: string };
          try {
            res = await callAppWebhook(memberId, gdpr, 'deleteUserUrl', userId, email);
          } catch (err) {
            logger.error({ err, appId: memberId, userId }, 'Failed to call app delete endpoint');
            results.push({ appId: memberId, appDeletion: 'unreachable' });
            abort(
              `App '${memberId}' deletion endpoint unreachable${err instanceof AppError ? ` (${err.message})` : ''}. ` +
                'User NOT deleted to prevent data inconsistency.',
              'GDPR_APP_DELETION_FAILED',
            );
          }
          if (res.ok) {
            results.push({ appId: memberId, appDeletion: 'success' });
          } else if (res.status === 409) {
            logger.warn({ appId: memberId, userId, body: res.body.slice(0, 400) }, 'An app holds a deletion back');
            results.push({ appId: memberId, appDeletion: 'held' });
            abort(
              `App '${memberId}' holds the deletion back for now. User NOT deleted: give the order again once the app lets go.`,
              'GDPR_APP_DELETION_HELD',
              409,
            );
          } else {
            logger.error({ appId: memberId, userId, status: res.status, body: res.body.slice(0, 400) }, 'App delete endpoint failed');
            results.push({ appId: memberId, appDeletion: `failed:${res.status}` });
            // A 404 is ambiguous — "user already gone" and "deleteUserUrl points at a
            // route that does not exist" are indistinguishable from here. Both must
            // abort: treating it as success would delete the Keycloak identity while
            // the app silently keeps the personal data, unlinkable.
            const hint = res.status === 404
              ? ' A 404 means either the user is already gone from the app — return 200 instead, deletion is idempotent — or deleteUserUrl points at a route that does not exist.'
              : '';
            abort(
              `App '${memberId}' deletion endpoint returned ${res.status}. User NOT deleted to prevent data inconsistency.${hint}`,
              'GDPR_APP_DELETION_FAILED',
            );
          }
        }

        // Step 2: every other app on the platform, or on a repeat the ones
        // still open. The person's address is not theirs to learn; an app that
        // holds them finds them by the id.
        others.push(
          ...(await Promise.all(
            [...records.values()]
              .filter((app) => (open ? open.includes(app.appId) : !members.includes(app.appId)))
              .sort((a, b) => a.appId.localeCompare(b.appId))
              .map(async (app): Promise<AppErasure> => {
                const gdpr = declared(app.appId);
                if (!gdpr?.deleteUserUrl) return { appId: app.appId, appDeletion: 'not_configured' };
                if (app.deleted && !open) return { appId: app.appId, appDeletion: 'app_deleted' };
                return { appId: app.appId, appDeletion: await askToDelete(app.appId, gdpr, userId) };
              }),
          )),
        );

        // Step 3: erase everything PayGate holds, per app — BEFORE the
        // identity goes. The Keycloak user is the only thing that makes these
        // rows findable by the person they describe. PayGate keeps an app's
        // rows when the app is deleted, so the app's own state does not matter.
        for (const result of [...results, ...others]) {
          try {
            const res = await callPaygate('POST', paygateUserUrl(result.appId, userId, 'erase'));
            if (!res.ok) {
              logger.error({ appId: result.appId, userId, status: res.status, body: res.body }, 'PayGate erasure failed');
              abort(
                `PayGate erasure for app '${result.appId}' returned ${res.status}. User NOT deleted: erasing the identity ` +
                  'while billing data remains would leave personal data nobody can find again.',
                'GDPR_BILLING_ERASURE_FAILED',
              );
            }
            result.billingErasure = res.body;
          } catch (err) {
            if (err instanceof AppError) throw err;
            logger.error({ err, appId: result.appId, userId }, 'Failed to call PayGate for the GDPR erasure');
            abort(
              'PayGate is unreachable. User NOT deleted: erasing the identity while billing data ' +
                'remains would leave personal data nobody can find again.',
              'GDPR_BILLING_ERASURE_FAILED',
            );
          }
        }

        // Step 4: the consents — every scope, because the person is going.
        // What survives is an anonymous count in `consent_erasures`: scope,
        // version, decision and the DAY. See ConsentService.erase.
        let consentErasure: { recordsDeleted: number; anonymisedKept: number };
        try {
          consentErasure = await consent.erase(userId);
        } catch (err) {
          logger.error({ err, appId, userId }, 'Consent erasure failed');
          abort(
            'The consent records could not be erased. User NOT deleted: erasing the identity ' +
              'while consent records remain would leave personal data nobody can find again.',
            'GDPR_CONSENT_ERASURE_FAILED',
          );
        }

        // Step 5: who has not confirmed. An app that was open before and has no
        // endpoint any more has not confirmed either.
        const confirms = (r: AppErasure) => r.appDeletion === 'success';
        const isOpen = (r: AppErasure) =>
          ['held', 'unreachable'].includes(r.appDeletion) || r.appDeletion.startsWith('failed') || (open !== null && !confirms(r));
        const asked = [...results, ...others];
        const unconfirmed = asked.filter(isOpen).map((r) => r.appId);
        try {
          await openErasures.record(userId, asked.filter(confirms).map((r) => r.appId), unconfirmed);
        } catch (err) {
          logger.error({ err, appId, userId, unconfirmed }, 'Could not note which apps have not confirmed an erasure');
          abort(
            'It could not be noted which apps have not confirmed. Without the identity nobody could ask them again, so give the order again.',
            'GDPR_OPEN_APPS_NOT_RECORDED',
          );
        }

        // Step 6: the identity, on the operator's own route where there is a
        // directory: an account without a membership is in no app's reach. A
        // failure here is a 502 like every other: the data is gone and the
        // account is not, and a 200 would record an erasure that did not finish.
        if (!open) {
          try {
            const target = entry ? directoryUrl(userId) : authGatewayUserUrl(appId, userId);
            const res = await fetchImpl(order.data.evenIfSuspended ? `${target}?evenIfSuspended=true` : target, {
              method: 'DELETE',
              headers: adminHeaders,
              signal: AbortSignal.timeout(15000),
            });
            if (!res.ok && res.status !== 204) {
              const errBody = await res.text().catch(() => '');
              logger.error({ appId, userId, status: res.status, body: errBody }, 'Keycloak user deletion failed');
              throw new AppError(
                `The identity could not be deleted (auth-gateway answered ${res.status}) after every app and PayGate ` +
                  'erased their data. Give the order again; every step is idempotent.',
                502,
                'GDPR_IDENTITY_DELETION_FAILED',
                { apps: results, otherApps: others, consentErasure: consentErasure! },
              );
            }
          } catch (err) {
            if (err instanceof AppError) throw err;
            logger.error({ err, appId, userId }, 'Failed to delete user from Keycloak');
            throw new AppError(
              'The identity could not be deleted (auth-gateway unreachable) after every app and PayGate erased ' +
                'their data. Give the order again; every step is idempotent.',
              502,
              'GDPR_IDENTITY_DELETION_FAILED',
              { apps: results, otherApps: others, consentErasure: consentErasure! },
            );
          }
        }

        logger.warn(
          { appId, userId, apps: asked.filter(confirms).map((r) => r.appId), unconfirmed, repeated: open !== null },
          unconfirmed.length > 0
            ? 'Erased a user (GDPR Art. 17); the apps in `unconfirmed` may still hold data under this user id: give the order again'
            : 'Erased a user across every app (GDPR Art. 17)',
        );

        const requesting = asked.find((r) => r.appId === appId);
        reply.send({
          appId,
          userId,
          deletedAt: new Date().toISOString(),
          // The requesting app's halves, where they always were; every app's
          // under `apps`, the requesting one first.
          appDeletion: requesting?.appDeletion ?? 'not_asked',
          billingErasure: requesting?.billingErasure ?? null,
          apps: results,
          otherApps: others,
          unconfirmed,
          consentErasure: consentErasure!,
          keycloakDeletion: open ? 'already_deleted' : 'success',
        });
      },
    );
  };
}
