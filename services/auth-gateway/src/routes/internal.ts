import crypto from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  AppError,
  ValidationError,
  ConflictError,
  NotFoundError,
  UnauthorizedError,
  ForbiddenError,
  themeDeclarationSchema,
  MAX_SUSPENSION_REASON_LENGTH,
  PROTECTED_REALM_ROLE,
  POST_LOGOUT_SAME_AS_REDIRECTS,
  suspensionFromAttributes,
  CLI_CLIENT_ID_RE,
} from '@saas-stack/shared';
import type { AuthProvider, ClientResult, ConsentDocument, Logger, UserResult } from '@saas-stack/shared';
import { USER_ID_RE } from '../middleware/app-membership.js';
import type { ConsentStore } from '../services/consent-store.js';

interface InternalRouteOptions {
  authProvider: AuthProvider;
  platformAdminKey: string;
  /**
   * The one realm every app shares, when this deployment runs in shared-realm
   * mode. Undefined means a realm per tenant, and the cross-app user directory
   * below then has no realm to be "cross-app" over — it refuses rather than
   * quietly answering about one tenant.
   */
  sharedRealmName?: string;
  /**
   * The store the consent gate reads, or null when this deployment runs no
   * gate. The consent-status route answers from it, so that what a resource
   * server is told is outstanding is exactly what the gate would have asked.
   */
  consent?: ConsentStore | null;
  /** Whether an app id names a registered, active app. */
  appIsRegistered?: (appId: string) => Promise<boolean>;
  /** Whether the app takes in people who are not members yet (`acceptNewUsers`). Unset: every app does. */
  acceptsNewUsers?: (appId: string) => Promise<boolean>;
  /**
   * Accounts no suspension may touch, by email: the stack's bootstrap
   * super-admin. Anyone holding the super-admin role is protected too,
   * whether listed here or not.
   */
  protectedEmails?: string[];
  /**
   * The gateway's own logger: a suspension is an operator action that has to
   * leave a line behind, whatever Fastify was built with.
   */
  logger?: Logger;
}

const mcpConfigSchema = z.object({
  resourceUrl: z.string().url(),
  scopes: z
    .array(
      z.object({
        name: z.string().min(1),
        displayName: z.record(z.string(), z.string()).optional(),
      }),
    )
    .min(1),
  dcr: z
    .object({
      enabled: z.boolean(),
      maxClients: z.number().int().positive().optional(),
      consentRequired: z.boolean().optional(),
      trustedHosts: z.array(z.string().min(1)).optional(),
    })
    .optional(),
  cliClient: z
    .object({
      clientId: z.string().regex(/^[a-z0-9-]{3,64}$/),
      displayName: z.string().min(1),
      deviceFlow: z.boolean().optional(),
    })
    .optional(),
});

/** A tenant id is an app id: the same rule the platform API applies, so a path segment cannot be anything else. */
const TENANT_ID_RE = /^[a-z0-9][a-z0-9-]{0,48}[a-z0-9]$/;
const tenantId = z.string().regex(TENANT_ID_RE, 'a tenant id is a lowercase app id');

/**
 * What a registration may ask this route to do to the realm: the app's own
 * client, its theme and its MCP scopes. There is deliberately NO field for a
 * password policy, MFA, identity providers or self-registration: in
 * shared-realm mode every one of those is the realm's, shared by every app,
 * and an operator's to set (docs/authentication.md, "Operator pages and policy"). The schema is strict, so a
 * caller that still sends them gets a 400 naming the key.
 */
const createTenantSchema = z
  .object({
    tenantId,
    displayName: z.string().min(1),
    domain: z.string().optional(),
    theme: themeDeclarationSchema.optional(),
    client: z
      .object({
        clientId: z.string().min(1),
        name: z.string().optional(),
        redirectUris: z.array(z.string()).min(1),
        webOrigins: z.array(z.string()).optional(),
        // Where RP-initiated logout may land. Omitted or empty: the redirect
        // URIs (Keycloak's `+`), so signing out works for every app.
        postLogoutRedirectUris: z.array(z.string().min(1)).optional(),
        secret: z.string().optional(),
      })
      .strict(),
    mcp: mcpConfigSchema.optional(),
  })
  .strict();

/** The only thing this route may change: whether the client can be used. */
const clientStateSchema = z.object({ enabled: z.boolean() });

/**
 * The operator's sign-in policy, as the portal sends it. Every block is
 * optional and a block that is absent is left as it is; inside a block the
 * numbers are bounded to what a realm can sensibly carry, so a typo cannot
 * lock every account out for a year.
 */
const count = (max: number) => z.number().int().min(0).max(max);
const realmPolicySchema = z
  .object({
    password: z
      .object({
        minLength: count(256).optional(),
        maxLength: count(1024).optional(),
        digits: count(64).optional(),
        upperCase: count(64).optional(),
        lowerCase: count(64).optional(),
        specialChars: count(64).optional(),
        notUsername: z.boolean().optional(),
        notEmail: z.boolean().optional(),
        history: count(100).optional(),
        expiryDays: count(3650).optional(),
      })
      .strict()
      .optional(),
    mfa: z.enum(['off', 'optional', 'required']).optional(),
    bruteForce: z
      .object({
        enabled: z.boolean().optional(),
        permanentLockout: z.boolean().optional(),
        failureFactor: z.number().int().min(1).max(1000).optional(),
        waitIncrementSeconds: z.number().int().min(1).max(86_400).optional(),
        maxFailureWaitSeconds: z.number().int().min(1).max(86_400 * 7).optional(),
        maxDeltaTimeSeconds: z.number().int().min(1).max(86_400 * 30).optional(),
      })
      .strict()
      .optional(),
    sessions: z
      .object({
        idleSeconds: z.number().int().min(60).max(86_400 * 30).optional(),
        maxSeconds: z.number().int().min(60).max(86_400 * 365).optional(),
      })
      .strict()
      .optional(),
    registrationAllowed: z.boolean().optional(),
  })
  .strict();

/**
 * The cross-app directory's listing query.
 *
 * `perPage` is capped at 100 the same way the app-scoped listing is, and for a
 * harder reason here: the registration method costs one provider call per user
 * on a realm that has identity providers, and the cap is what bounds it.
 */
const directoryQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  perPage: z.coerce.number().int().min(1).max(100).default(25),
  search: z.string().optional(),
  /** Narrow the cross-app listing back to one app's members. */
  app: z
    .string()
    .regex(/^[a-z0-9-]+$/, 'app must be a lowercase app id')
    .optional(),
  enabled: z
    .string()
    .optional()
    .transform((val) => {
      if (val === 'true') return true;
      if (val === 'false') return false;
      return undefined;
    }),
  /**
   * Exactly these accounts, by id, comma-separated — for a caller that holds
   * user ids and needs to know who they are (PayGate's cross-app listings
   * store no address of anybody). Bounded like a page: at most 100. With
   * `ids` set the other filters are ignored; the caller already chose.
   */
  ids: z
    .string()
    .optional()
    .transform((val, ctx) => {
      if (val === undefined || val.trim() === '') return undefined;
      const ids = [...new Set(val.split(',').map((s) => s.trim()).filter(Boolean))];
      if (ids.length > 100) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'ids: at most 100 per call' });
        return z.NEVER;
      }
      for (const id of ids) {
        if (!USER_ID_RE.test(id)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: `ids: '${id}' is not a user id` });
          return z.NEVER;
        }
      }
      return ids;
    }),
});

/** The apps a user has actually signed into, from the markers on the account. */
function appsFromAttributes(attributes: Record<string, string>): string[] {
  return Object.keys(attributes)
    .filter((k) => k.startsWith('app_access_'))
    .map((k) => k.slice('app_access_'.length))
    .sort();
}

export function meansSuspendedToo(query: unknown): boolean {
  return (query as { evenIfSuspended?: unknown } | undefined)?.evenIfSuspended === 'true';
}

function timingSafeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) {
    // Still do the comparison to avoid timing leak on length
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * A suspension's free text, made safe to store, show and send: control
 * characters become a space, the ends are trimmed, and a reason longer than
 * a page can show is refused rather than cut.
 */
const suspensionReason = z
  .string()
  .max(MAX_SUSPENSION_REASON_LENGTH, `reason: at most ${MAX_SUSPENSION_REASON_LENGTH} characters`)
  .transform((s) =>
    Array.from(s, (c) => {
      const code = c.charCodeAt(0);
      return code < 0x20 || code === 0x7f ? ' ' : c;
    })
      .join('')
      .trim(),
  );

/** Who is acting: the operator's email, recorded as `suspended_by`. */
const suspensionActor = z.string().trim().min(1, 'actor: who is acting is required').max(320);

const suspendBodySchema = z.object({ actor: suspensionActor, reason: suspensionReason.optional() }).strict();
const unsuspendBodySchema = z.object({ actor: suspensionActor }).strict();

/** The consent-status query: which app, which person. Both are spliced into nothing but typed anyway. */
const consentStatusQuerySchema = z.object({
  appId: tenantId,
  userId: z.string().regex(USER_ID_RE, 'userId must be a uuid'),
});

export function internalRoutes(options: InternalRouteOptions) {
  const { authProvider, platformAdminKey, sharedRealmName, consent = null, appIsRegistered, acceptsNewUsers, logger } = options;
  const protectedEmails = (options.protectedEmails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean);

  // THROWN, not sent. A hook that sends a reply and resolves `undefined`
  // stops the handler only while every `onSend` hook is synchronous; an
  // async one — a compression plugin, a logging hook — would let the handler
  // run after the 401 (audit F-14). A thrown error ends the request in every
  // Fastify configuration there is.
  function verifyAdminKey(request: FastifyRequest): void {
    const authHeader = request.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      throw new UnauthorizedError('Missing authorization header');
    }
    const token = authHeader.slice(7);
    if (!timingSafeEqual(token, platformAdminKey)) {
      throw new ForbiddenError('Invalid admin key');
    }
  }

  /** A `:tenantId` path segment, or a 400: it is spliced into Keycloak admin URLs (audit F-27). */
  function requireTenantId(value: string): string {
    if (!TENANT_ID_RE.test(value)) {
      throw new ValidationError(`Invalid tenant id '${value}': expected a lowercase app id`);
    }
    return value;
  }

  return async function (fastify: FastifyInstance): Promise<void> {
    fastify.addHook('preHandler', async (request) => {
      verifyAdminKey(request);
    });

    // POST /internal/tenants
    fastify.post('/internal/tenants', async (request, reply) => {
      const parsed = createTenantSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid request body', { issues: parsed.error.issues });
      }

      const data = parsed.data;

      // 1. Create tenant (realm) — idempotent: skip if already exists. A
      //    realm this creates starts with self-registration OPEN, the same
      //    initial value ensureSharedRealm uses; it is an operator setting
      //    from then on and no registration can change it.
      let tenantResult: { tenantId: string; displayName: string; enabled: boolean };
      try {
        tenantResult = await authProvider.createTenant({
          tenantId: data.tenantId,
          displayName: data.displayName,
          domain: data.domain,
          registrationEnabled: true,
        });
      } catch (err) {
        if (err instanceof ConflictError) {
          fastify.log.info({ tenantId: data.tenantId }, 'Tenant already exists, continuing with client setup');
          tenantResult = { tenantId: data.tenantId, displayName: data.displayName, enabled: true };
        } else {
          throw err;
        }
      }

      // 2. Create OIDC client — idempotent: skip if already exists
      //
      // Where the app may send the browser after an RP-initiated logout.
      // Written on EVERY registration, so it is what the app declares now: its
      // own list, or -- declaring none -- Keycloak's `+`, "the valid redirect
      // URIs". A client with no list at all refuses every
      // `post_logout_redirect_uri`, and an app that cannot send its users
      // anywhere after a logout ends up clearing only its own cookie, leaving
      // the SSO session to sign the same person straight back in.
      //
      // `+` also admits the consent gate's return URL, which every client
      // carries. That is safe: the gate answers it only for a flow bound to
      // the browser's own `sg_` cookie and 400s anything else, so it cannot be
      // turned into a redirect anywhere.
      const postLogoutRedirectUris = data.client.postLogoutRedirectUris?.length
        ? data.client.postLogoutRedirectUris
        : [POST_LOGOUT_SAME_AS_REDIRECTS];
      let clientResult: ClientResult;
      try {
        clientResult = await authProvider.createClient(data.tenantId, {
          ...data.client,
          postLogoutRedirectUris,
          // The tenant IS the app here, so the client can carry that app's own
          // `app_access_<appId>` in its ID token instead of every app calling
          // the gateway's attributes endpoint on every sign-in.
          appAccessAppId: data.tenantId,
        });
      } catch (err) {
        if (err instanceof ConflictError) {
          // The client exists, so this is a converging call: bring it in line
          // with what the app just declared. Skipping this is why a redeploy
          // with a new callback URL used to change nothing at all.
          fastify.log.info(
            { tenantId: data.tenantId, clientId: data.client.clientId },
            'Client already exists, updating redirect URIs and web origins',
          );
          clientResult = await authProvider.updateClient(data.tenantId, data.client.clientId, {
            name: data.client.name,
            redirectUris: data.client.redirectUris,
            webOrigins: data.client.webOrigins,
            postLogoutRedirectUris,
            // Registering an app DECLARES that it should work, so convergence
            // re-enables a client that a soft delete disabled. Without this,
            // reviving an app would restore its row and leave nobody able to
            // sign in to it — the mirror image of the bug where soft delete
            // set a column and changed nothing.
            enabled: true,
            // Also how an app whose client predates the app_access mapper
            // gains it: on its next registration, not only on a fresh one.
            appAccessAppId: data.tenantId,
          });
        } else {
          throw err;
        }
      }

      // 3. Set the theme, if provided.
      //
      // This runs AFTER the client exists, not before it. In shared-realm mode
      // (the shipped configuration) `setTheme` writes *client* attributes on
      // `<appId>-app`, so applying it earlier threw `NotFoundError('Client',
      // '<appId>-app')` on every green-field registration that declared a
      // theme — including the canonical example in docs/onboarding.md § 8.1. There
      // is no rollback that helps: the app row was never written, so every
      // retry repeated it and the app could never be registered at all.
      if (data.theme) {
        await authProvider.setTheme(data.tenantId, data.theme);
      }

      // 4. Configure MCP authorization if the app asked for it.
      //
      // This runs AFTER the client exists, because the app's own client is one
      // of the things that gets the new scopes attached. A provider that cannot
      // do this fails the onboarding rather than quietly producing an app whose
      // MCP endpoint nobody will be able to authorize.
      if (data.mcp) {
        if (!authProvider.supportsMcp?.() || !authProvider.configureMcp) {
          throw new ValidationError(
            'This auth provider does not support MCP authorization; remove the "mcp" block or use a provider that does',
          );
        }
        await authProvider.configureMcp(data.tenantId, data.mcp);
      }

      return reply.status(201).send({
        tenantId: tenantResult.tenantId,
        displayName: tenantResult.displayName,
        enabled: tenantResult.enabled,
        client: {
          clientId: clientResult.clientId,
          name: clientResult.name,
          secret: clientResult.secret,
          redirectUris: clientResult.redirectUris,
          postLogoutRedirectUris: clientResult.postLogoutRedirectUris,
          enabled: clientResult.enabled,
        },
      });
    });

    // POST /internal/tenants/:tenantId/mcp
    //
    // MCP support has to be gainable and changeable after onboarding, not only
    // during it. Without this an app that wants to become an MCP server later
    // would have to be recreated, or an operator would have to reach for the
    // Keycloak console — which is precisely what the stack exists to avoid.
    fastify.post<{ Params: { tenantId: string } }>(
      '/internal/tenants/:tenantId/mcp',
      async (request, reply) => {
        const parsed = mcpConfigSchema.safeParse(request.body);
        if (!parsed.success) {
          throw new ValidationError('Invalid request body', { issues: parsed.error.issues });
        }
        if (!authProvider.supportsMcp?.() || !authProvider.configureMcp) {
          throw new ValidationError(
            'This auth provider does not support MCP authorization',
          );
        }
        await authProvider.configureMcp(requireTenantId(request.params.tenantId), parsed.data);
        return reply.status(204).send();
      },
    );

    // DELETE /internal/tenants/:tenantId/mcp
    //
    // The body carries the scopes to withdraw, because the gateway does not
    // keep app records — the caller knows what it configured.
    fastify.delete<{ Params: { tenantId: string } }>(
      '/internal/tenants/:tenantId/mcp',
      async (request, reply) => {
        const parsed = mcpConfigSchema.safeParse(request.body);
        if (!parsed.success) {
          throw new ValidationError('Invalid request body', { issues: parsed.error.issues });
        }
        if (!authProvider.supportsMcp?.() || !authProvider.revokeMcp) {
          throw new ValidationError('This auth provider does not support MCP authorization');
        }
        await authProvider.revokeMcp(requireTenantId(request.params.tenantId), parsed.data);
        return reply.status(204).send();
      },
    );

    // GET /internal/consent/status?appId=&userId=
    //
    // THE LOCK BEHIND THE STEERING. The discovery document sends MCP clients
    // through the consent gate, but a client can ignore discovery and
    // authorize at Keycloak directly. So a resource server asks, on the first
    // token it sees for a person, whether that person has accepted what the
    // gate would ask for — and this is the answer. platform-api proxies it
    // (`GET /api/v1/apps/:appId/users/:userId/consent/status`); an Example
    // resource server is built against that exact shape.
    //
    // Computed with the gate's own `documentsFor` + `outstanding`: one
    // implementation of "outstanding", not two that drift. `complete` is the
    // gate's rule — no REQUIRED document outstanding (an optional one never
    // stopped a sign-in and does not stop this), and the app takes this
    // person in: a member always, a newcomer unless registration is closed.
    fastify.get('/internal/consent/status', async (request, reply) => {
      const parsed = consentStatusQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        throw new ValidationError('Invalid query parameters', { issues: parsed.error.issues });
      }
      const { appId, userId } = parsed.data;
      if (appIsRegistered && !(await appIsRegistered(appId))) {
        throw new NotFoundError('App', appId);
      }

      // A stack with no gate has no documents to ask for, and says so rather
      // than inventing some: `disabled` tells the caller WHY none is open.
      let outstanding: ConsentDocument[] = [];
      // The gate turns a newcomer away from an app that closed registration,
      // after they accepted its documents. A client that never came through
      // the gate must not get further than that.
      let admitted = true;
      try {
        if (consent) outstanding = await consent.outstanding(userId, await consent.documentsFor(appId));
        if (acceptsNewUsers && !(await acceptsNewUsers(appId))) {
          const attributes = await authProvider.getUserAttributes(sharedRealmName ?? appId, userId);
          admitted = Boolean(attributes[`app_access_${appId}`]);
        }
      } catch (err) {
        if (err instanceof NotFoundError) throw err;
        // Not knowing is not the same as knowing nothing is outstanding. A
        // 503 lets the caller fail closed, exactly as the gate itself does.
        fastify.log.error({ err, appId }, 'Consent status lookup failed');
        throw new AppError('Consent state could not be determined', 503, 'SERVICE_UNAVAILABLE');
      }
      return reply.send({
        appId,
        userId,
        gate: consent ? 'enabled' : 'disabled',
        admitted,
        complete: admitted && !outstanding.some((document) => document.required),
        outstanding: outstanding.map((document) => ({
          scope: document.scope,
          key: document.key,
          version: document.version,
          required: document.required,
        })),
      });
    });

    // PATCH /internal/tenants/:tenantId/clients/:clientId
    //
    // Turn an app's OIDC client off without destroying it, which is what a
    // SOFT delete has to mean if it is to mean anything. A disabled client
    // cannot complete an authorization code flow or a refresh, so nobody signs
    // in to the app any more — while the realm, the users and their
    // credentials all survive, ready for a revival that re-enables it.
    //
    // Deliberately NOT deleteClient: deleting is the hard-delete path, and it
    // takes the client's consents and sessions with it. Soft delete is
    // reversible by definition, so it uses the reversible control.
    fastify.patch<{ Params: { tenantId: string; clientId: string } }>(
      '/internal/tenants/:tenantId/clients/:clientId',
      async (request, reply) => {
        const parsed = clientStateSchema.safeParse(request.body);
        if (!parsed.success) {
          throw new ValidationError('Invalid request body', { issues: parsed.error.issues });
        }
        const tenantId = requireTenantId(request.params.tenantId);
        const { clientId } = request.params;
        const result = await authProvider.updateClient(tenantId, clientId, {
          enabled: parsed.data.enabled,
        });
        fastify.log.info(
          { tenantId, clientId, enabled: parsed.data.enabled },
          parsed.data.enabled ? 'Enabled an app OIDC client' : 'Disabled an app OIDC client',
        );
        return reply.send({ clientId: result.clientId, enabled: result.enabled });
      },
    );

    // DELETE /internal/tenants/:tenantId
    fastify.delete<{ Params: { tenantId: string } }>(
      '/internal/tenants/:tenantId',
      async (request, reply) => {
        await authProvider.deleteTenant(requireTenantId(request.params.tenantId));
        return reply.status(204).send();
      },
    );

    // GET /internal/clients/:clientId/app
    //
    // WHICH APP A CLIENT SIGNS PEOPLE IN FOR, so the login theme can wear
    // that app's look (the admin portal's public `/branding/:clientId`, for a
    // client id that is not `<appId>-app`: an app's CLI client, such as
    // `example-git`). Answers `{ data: { clientId, appId } }`, `appId` null
    // for anything but a client carrying the stack's own CLI marker. A DCR
    // client — an MCP connector anybody can register — never gets an app:
    // its consent page in an app's dress would be a phishing aid. The id is
    // checked against the CLI client id rule before anything reaches
    // Keycloak; one that breaks it is a 400.
    fastify.get<{ Params: { clientId: string } }>(
      '/internal/clients/:clientId/app',
      async (request, reply) => {
        const { clientId } = request.params;
        if (!CLI_CLIENT_ID_RE.test(clientId)) {
          throw new ValidationError(`Invalid client id '${clientId}': expected 3 to 64 lowercase letters, digits or "-"`);
        }
        if (!sharedRealmName) {
          throw new ValidationError(
            'This deployment runs a realm per tenant, so a client id alone names no realm to look in. ' +
              'Set SHARED_REALM_NAME to run every app in one realm.',
          );
        }
        const marked = (await authProvider.appOfCliClient?.(sharedRealmName, clientId)) ?? null;
        // The marker is spliced into the caller's next URL (the app's theme): an app id or nothing.
        const appId = marked !== null && TENANT_ID_RE.test(marked) ? marked : null;
        return reply.send({ data: { clientId, appId } });
      },
    );

    // ── The operator's sign-in policy ───────────────────────────────────────
    //
    // Realm-wide: the password policy, whether a second factor is asked, the
    // lockout rule and the session lifetimes are one setting for every app
    // on the stack. An app used to be able to declare them and, in
    // shared-realm mode, rewrote them for every other app on every boot
    // (docs/authentication.md, "Shared realm and per-tenant mode"); they are refused from a registration now and set
    // here, by the operator, from the portal. Platform key only, like the
    // rest of this plugin; shared-realm mode only, because with a realm per
    // tenant there is no one policy to speak of.

    function requirePolicyProvider(): Required<Pick<AuthProvider, 'getRealmPolicy' | 'setRealmPolicy'>> {
      if (!authProvider.getRealmPolicy || !authProvider.setRealmPolicy) {
        throw new ValidationError('This auth provider has no realm-wide sign-in policy to read or write');
      }
      return { getRealmPolicy: authProvider.getRealmPolicy.bind(authProvider), setRealmPolicy: authProvider.setRealmPolicy.bind(authProvider) };
    }

    // GET /internal/realm/policy
    fastify.get('/internal/realm/policy', async (_request, reply) => {
      const realm = requireSharedRealm();
      const provider = requirePolicyProvider();
      return reply.send({ data: await provider.getRealmPolicy(realm) });
    });

    // PUT /internal/realm/policy
    fastify.put('/internal/realm/policy', async (request, reply) => {
      const realm = requireSharedRealm();
      const provider = requirePolicyProvider();
      const parsed = realmPolicySchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid sign-in policy', { issues: parsed.error.issues });
      }
      const policy = await provider.setRealmPolicy(realm, parsed.data);
      fastify.log.info({ realm, blocks: Object.keys(parsed.data) }, 'Sign-in policy updated by the operator');
      return reply.send({ data: policy });
    });

    // ── The cross-app user directory ────────────────────────────────────────
    //
    // WHY THESE ARE HERE AND NOT UNDER /api/v1/:appId. The app-scoped user
    // routes are reachable with an APP's api key, and in shared-realm mode
    // every one of them is fenced by `app_access_<appId>`: `listUsers` filters
    // on it and `requireUserInApp` refuses any `:userId` that lacks it. That
    // fence is the shared-realm tenant boundary and it stays exactly as it is — an operator
    // console is not a reason to let one app see another's users.
    //
    // So the operator gets a different door instead of a hole in that one.
    // Every route in this plugin is behind `verifyAdminKey`, which accepts one
    // credential: the stack's own PLATFORM_ADMIN_KEY. No app is ever given it
    // (an app gets an `ssk_…` key scoped to itself), so nothing an app holds
    // reaches anything below.
    //
    // WHAT IT COSTS. The listing is deliberately cheap: one provider page read
    // plus one count, and the apps each user belongs to come out of the
    // attributes already in that response. It makes NO billing and NO consent
    // calls — those are per-user questions and belong on the detail route,
    // which is asked about one person at a time.

    function requireSharedRealm(): string {
      if (!sharedRealmName) {
        throw new ValidationError(
          'This deployment runs a realm per tenant, so there is no cross-app user directory. ' +
            'Set SHARED_REALM_NAME to run every app in one realm.',
        );
      }
      return sharedRealmName;
    }

    function requireUserId(userId: string): string {
      if (!USER_ID_RE.test(userId)) {
        throw new ValidationError(`Invalid user id '${userId}': expected a uuid`);
      }
      return userId;
    }

    /**
     * The realm's identity providers, remembered for a minute.
     *
     * Asked once per listing, not once per user, and it is what decides
     * whether the per-user registration lookup happens at all: a realm with no
     * identity providers configured has no federated identity to find, so
     * every account on it is a local password by construction and the whole
     * per-user round trip is skipped. Operators change this about once a year;
     * a minute of staleness costs a page of possibly-wrong "password" labels
     * and saves a provider call on every listing.
     */
    let idpCache: { at: number; aliases: string[] } | undefined;
    async function realmIdpAliases(realm: string): Promise<string[]> {
      const now = Date.now();
      if (idpCache && now - idpCache.at < 60_000) return idpCache.aliases;
      const idps = await authProvider.listIdentityProviders(realm);
      idpCache = { at: now, aliases: idps.map((i) => i.alias) };
      return idpCache.aliases;
    }

    /**
     * How each user of one page registered.
     *
     * Bounded by the page, never by the realm: at most `perPage` lookups, all
     * in flight together, and zero of them when the realm has no identity
     * providers. A lookup that fails is reported as `unknown` rather than
     * mislabelled as a password account — a directory that guesses "local
     * password" on an error is a directory that tells an auditor the wrong
     * thing with a straight face.
     */
    async function registrationForPage(
      realm: string,
      userIds: string[],
    ): Promise<Map<string, { method: string; providers: string[] }>> {
      const out = new Map<string, { method: string; providers: string[] }>();
      const aliases = await realmIdpAliases(realm);
      if (aliases.length === 0 || !authProvider.getFederatedIdentities) {
        for (const id of userIds) out.set(id, { method: 'password', providers: [] });
        return out;
      }
      await Promise.all(
        userIds.map(async (id) => {
          try {
            const links = await authProvider.getFederatedIdentities!(realm, id);
            out.set(id, {
              method: links.length > 0 ? 'identity-provider' : 'password',
              providers: links.map((l) => l.alias),
            });
          } catch {
            out.set(id, { method: 'unknown', providers: [] });
          }
        }),
      );
      return out;
    }

    // GET /internal/users — every account on the stack, one page at a time
    fastify.get('/internal/users', async (request, reply) => {
      const realm = requireSharedRealm();
      const parsed = directoryQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        throw new ValidationError('Invalid query parameters', { issues: parsed.error.issues });
      }
      if (!authProvider.listAllUsers) {
        throw new ValidationError('This auth provider cannot list users across apps');
      }

      // By id: one read per account, together, and an id the realm no
      // longer has is simply absent from the answer -- the caller holds a
      // reference to somebody who has since been erased, and that is not an
      // error in the caller's request.
      const result = parsed.data.ids
        ? await (async () => {
            const found = await Promise.all(
              parsed.data.ids!.map((id) => authProvider.getUser(realm, id).catch(() => null)),
            );
            const items = found.filter((u): u is NonNullable<typeof u> => u !== null);
            return {
              items,
              pagination: { page: 1, perPage: parsed.data.ids!.length, total: items.length, totalPages: 1 },
            };
          })()
        : await authProvider.listAllUsers(parsed.data);
      const registration = await registrationForPage(
        realm,
        result.items.map((u) => u.userId),
      );

      return reply.send({
        data: result.items.map((u) => ({
          userId: u.userId,
          email: u.email,
          firstName: u.firstName,
          lastName: u.lastName,
          enabled: u.enabled,
          emailVerified: u.emailVerified,
          createdAt: u.createdAt,
          suspension: suspensionFromAttributes(u.attributes),
          apps: appsFromAttributes(u.attributes),
          registration: registration.get(u.userId) ?? { method: 'unknown', providers: [] },
        })),
        pagination: result.pagination,
      });
    });

    // GET /internal/users/:userId — one account, whatever apps it is in
    fastify.get<{ Params: { userId: string } }>(
      '/internal/users/:userId',
      async (request, reply) => {
        const realm = requireSharedRealm();
        const userId = requireUserId(request.params.userId);

        const user = await authProvider.getUser(realm, userId);

        // Three independent provider reads, together. `sessions` and the
        // identity links are both allowed to fail without taking the page
        // down: neither is the answer to "who is this", and an operator
        // looking at a suspended account should still see the account.
        const [links, sessions] = await Promise.all([
          authProvider.getFederatedIdentities?.(realm, userId).catch(() => undefined),
          authProvider.countUserSessions?.(realm, userId).catch(() => undefined),
        ]);

        return reply.send({
          data: {
            userId: user.userId,
            email: user.email,
            firstName: user.firstName,
            lastName: user.lastName,
            enabled: user.enabled,
            emailVerified: user.emailVerified,
            createdAt: user.createdAt,
            suspension: suspensionFromAttributes(user.attributes),
            apps: appsFromAttributes(user.attributes),
            registration: links
              ? {
                  method: links.length > 0 ? 'identity-provider' : 'password',
                  providers: links.map((l) => l.alias),
                  identities: links,
                }
              : { method: 'unknown', providers: [], identities: [] },
            sessions: sessions ?? null,
          },
        });
      },
    );

    // DELETE /internal/users/:userId — the identity, for good
    //
    // The last step of the platform's erasure, and only that: whoever calls
    // it has erased what the apps and the billing hold. It is here because an
    // account that carries no membership is out of reach of every app route.
    fastify.delete<{ Params: { userId: string } }>(
      '/internal/users/:userId',
      async (request, reply) => {
        const realm = requireSharedRealm();
        const userId = requireUserId(request.params.userId);
        await authProvider.deleteUser(realm, userId, meansSuspendedToo(request.query));
        fastify.log.info({ userId }, 'Deleted an identity');
        return reply.status(204).send();
      },
    );

    // ── Management, realm-wide ──────────────────────────────────────────────
    //
    // Each of these is the SAME provider call the app-scoped route makes —
    // `updateUser`, `resetPassword`, `sendVerifyEmail`, `endUserSessions` —
    // reached without an app in the path, because the operator is not acting
    // as an app. Nothing here is a second implementation of anything; the
    // difference is entirely which key opens the door.

    fastify.post<{ Params: { userId: string } }>(
      '/internal/users/:userId/enable',
      async (request, reply) => {
        const realm = requireSharedRealm();
        const userId = requireUserId(request.params.userId);
        const user = await authProvider.updateUser(realm, userId, { enabled: true });
        fastify.log.info({ userId }, 'Enabled a user from the cross-app directory');
        return reply.send({ data: { userId: user.userId, enabled: user.enabled } });
      },
    );

    fastify.post<{ Params: { userId: string } }>(
      '/internal/users/:userId/disable',
      async (request, reply) => {
        const realm = requireSharedRealm();
        const userId = requireUserId(request.params.userId);
        const user = await authProvider.updateUser(realm, userId, { enabled: false });
        fastify.log.info({ userId }, 'Disabled a user from the cross-app directory');
        return reply.send({ data: { userId: user.userId, enabled: user.enabled } });
      },
    );

    fastify.post<{ Params: { userId: string } }>(
      '/internal/users/:userId/reset-password',
      async (request, reply) => {
        const realm = requireSharedRealm();
        const userId = requireUserId(request.params.userId);
        await authProvider.resetPassword(realm, userId);
        return reply.send({ message: 'Password reset email sent' });
      },
    );

    fastify.post<{ Params: { userId: string } }>(
      '/internal/users/:userId/verify-email',
      async (request, reply) => {
        const realm = requireSharedRealm();
        const userId = requireUserId(request.params.userId);
        await authProvider.sendVerifyEmail(realm, userId);
        return reply.send({ message: 'Verification email sent' });
      },
    );

    // -- Suspension (docs/operations.md) --------------------------------
    //
    // The Keycloak half of it. platform-api calls these and then tells every
    // app the person is a member of; the answer carries the apps and the
    // email for exactly that. A suspension is refused before anything
    // changes for the operators themselves: anyone holding the super-admin
    // role, the bootstrap account, and the actor's own account.

    async function refuseProtected(realm: string, userId: string, actor: string): Promise<UserResult> {
      const user = await authProvider.getUser(realm, userId);
      const email = (user.email ?? '').trim().toLowerCase();
      if (email && email === actor.trim().toLowerCase()) {
        throw new AppError('You cannot suspend your own account.', 403, 'SELF_SUSPENSION');
      }
      if (email && protectedEmails.includes(email)) {
        throw new AppError(
          `${user.email} is the stack's bootstrap super-admin and cannot be suspended.`,
          403,
          'PROTECTED_ACCOUNT',
        );
      }
      if (!authProvider.getEffectiveRealmRoles) {
        throw new ValidationError('This auth provider cannot read realm roles, so it cannot tell an operator from anyone else');
      }
      const roles = await authProvider.getEffectiveRealmRoles(realm, userId);
      if (roles.includes(PROTECTED_REALM_ROLE)) {
        throw new AppError(
          `${user.email} holds the ${PROTECTED_REALM_ROLE} role and cannot be suspended. ` +
            'Take the role away first if that is really meant.',
          403,
          'PROTECTED_ACCOUNT',
        );
      }
      return user;
    }

    fastify.post<{ Params: { userId: string } }>(
      '/internal/users/:userId/suspend',
      async (request, reply) => {
        const realm = requireSharedRealm();
        const userId = requireUserId(request.params.userId);
        const parsed = suspendBodySchema.safeParse(request.body ?? {});
        if (!parsed.success) {
          throw new ValidationError('Invalid request body', { issues: parsed.error.issues });
        }
        if (!authProvider.suspendUser) {
          throw new ValidationError('This auth provider cannot suspend users');
        }
        const { actor, reason = '' } = parsed.data;
        await refuseProtected(realm, userId, actor);

        const result = await authProvider.suspendUser(realm, userId, {
          at: new Date().toISOString(),
          by: actor,
          reason,
        });
        logger?.warn(
          {
            userId,
            actor,
            reason: result.suspension.reason,
            sessionsEnded: result.sessionsEnded,
            consentsRevoked: result.consentsRevoked,
            warnings: result.warnings,
          },
          'Suspended a user',
        );
        return reply.send({ data: { ...result, enabled: false } });
      },
    );

    fastify.post<{ Params: { userId: string } }>(
      '/internal/users/:userId/unsuspend',
      async (request, reply) => {
        const realm = requireSharedRealm();
        const userId = requireUserId(request.params.userId);
        const parsed = unsuspendBodySchema.safeParse(request.body ?? {});
        if (!parsed.success) {
          throw new ValidationError('Invalid request body', { issues: parsed.error.issues });
        }
        if (!authProvider.unsuspendUser) {
          throw new ValidationError('This auth provider cannot lift a suspension');
        }
        const user = await authProvider.unsuspendUser(realm, userId);
        logger?.warn({ userId, actor: parsed.data.actor }, 'Lifted the suspension of a user');
        return reply.send({
          data: {
            userId: user.userId,
            email: user.email,
            enabled: user.enabled,
            suspension: null,
            apps: appsFromAttributes(user.attributes),
          },
        });
      },
    );

    // Ending sessions reports how many there were, because "done" is not an
    // answer an operator can act on: nought and nine look identical otherwise.
    fastify.post<{ Params: { userId: string } }>(
      '/internal/users/:userId/logout',
      async (request, reply) => {
        const realm = requireSharedRealm();
        const userId = requireUserId(request.params.userId);
        const before = await authProvider.countUserSessions?.(realm, userId).catch(() => undefined);
        if (!authProvider.endUserSessions) {
          throw new ValidationError('This auth provider cannot end user sessions');
        }
        await authProvider.endUserSessions(realm, userId);
        fastify.log.info({ userId, sessions: before ?? null }, 'Ended a user\'s sessions from the cross-app directory');
        return reply.send({ data: { userId, endedSessions: before ?? null } });
      },
    );
  };
}
