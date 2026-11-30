import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { ValidationError } from '@saas-stack/shared';
import type { LicensingService, RootPublicView } from '../services/licensing-service.js';
import type { createAdminAuthMiddleware } from '../middleware/admin-auth.js';

/**
 * Licensing routes.
 *
 * Everything here is behind the platform admin key. Most of it is read-only
 * views of public key material, plus the route paygate calls to sign a licence
 * when a subscription is paid.
 *
 * ONE route returns private key material, and only ever ENCRYPTED: the root
 * export. It takes the licence root password in the body and refuses without
 * it, because the platform admin key already opens every other door here and
 * must not, on its own, be enough to walk off with the key that mints every
 * licence this stack will ever issue.
 */

const verifyLicenseSchema = z.object({
  license: z.string().min(1).max(8192),
});

const issueLicenseSchema = z.object({
  app_id: z.string().min(2).max(50),
  // The stack's own id for the holder, carried in the payload so a licence can
  // later identify its own subscription at the renewal endpoint.
  holder_id: z.string().min(1).max(255).optional(),
  holder: z.string().min(1).max(255),
  plan: z.string().min(1).max(50),
  expires_at: z.string().datetime(),
  grace_until: z.string().datetime(),
  // An object, not a set of named fields: a limit added later must not require
  // reissuing every licence already in the field, and a verifier that has
  // never heard of a key ignores it. Absent or zero means unlimited.
  entitlements: z.record(z.string().min(1), z.number().int().min(0)).optional(),
  // The installation the licence is bound to; absent = unbound.
  cluster_id: z.string().regex(/^[a-z2-7]{26}$/).optional(),
});

/** snake_case for the wire, the way every other route here answers. */
function rootView(root: RootPublicView) {
  return {
    root_id: root.rootId,
    label: root.label,
    public_key: root.publicKey,
    source: root.source,
    active: root.active,
    // Whether it signs RIGHT NOW. `active` answers the same question only when
    // no operator-supplied root is set; see RootPublicView.signing.
    signing: root.signing,
    has_stored_key: root.hasStoredKey,
    exported_to: root.exportedTo,
    created_at: root.createdAt,
    activated_at: root.activatedAt,
    retired_at: root.retiredAt,
    revoked_at: root.revokedAt,
  };
}

const createRootSchema = z.object({
  label: z.string().min(1).max(100).optional(),
});

const exportRootSchema = z.object({
  // Verified by opening the stored envelope with it — there is nothing else to
  // check it against, because the stack keeps no copy of the password.
  password: z.string().min(1).max(1024),
});

export function licensingRoutes(
  licensing: LicensingService,
  adminAuth: ReturnType<typeof createAdminAuthMiddleware>,
) {
  return async function (fastify: FastifyInstance): Promise<void> {
    // GET /api/v1/licensing/root-public-key — the value baked into app builds.
    // The private half has no endpoint, here or anywhere.
    fastify.get(
      '/api/v1/licensing/root-public-key',
      { preHandler: adminAuth },
      async (_request, reply) => {
        const root = await licensing.getRootPublicKey();
        reply.send({
          algorithm: 'ed25519',
          encoding: 'base64',
          public_key: root.publicKey,
          root_id: root.rootId,
          source: root.source,
        });
      },
    );

    // GET /api/v1/apps/:appId/license-key — the app's certificate and public
    // key, for an operator checking what an app was issued.
    fastify.get<{ Params: { appId: string } }>(
      '/api/v1/apps/:appId/license-key',
      { preHandler: adminAuth },
      async (request, reply) => {
        const key = await licensing.getAppKey(request.params.appId);
        reply.send({
          app_id: key.appId,
          public_key: key.publicKey,
          cert_payload: key.certPayload,
          cert_sig: key.certSig,
          issued_at: key.issuedAt,
          expires_at: key.expiresAt,
          root_public_key: key.rootPublicKey,
        });
      },
    );

    // GET /api/v1/licensing/roots — every root, with its status. Public
    // halves only; the private ones are encrypted and have their own route.
    //
    // It also carries `key_access`: whether the sealed private halves can
    // still be OPENED. Listing the roots used to succeed no matter what — the
    // rows are public material and reading them needs no password — so a stack
    // whose LICENSE_ROOT_PASSWORD had changed answered a cheerful 200 with the
    // full list while being unable to sign anything at all. The list is not
    // the health of the thing it lists.
    fastify.get('/api/v1/licensing/roots', { preHandler: adminAuth }, async (_request, reply) => {
      const [roots, keyAccess] = await Promise.all([
        licensing.listRoots(),
        licensing.checkKeyAccess(),
      ]);
      reply.send({
        algorithm: 'ed25519',
        encoding: 'base64',
        key_access: {
          status: keyAccess.status,
          password_configured: keyAccess.passwordConfigured,
          stored_root_count: keyAccess.storedRootCount,
          message: keyAccess.message ?? null,
        },
        roots: roots.map(rootView),
      });
    });

    // GET /api/v1/licensing/trusted-public-keys — the LIST an app bakes in.
    // Every non-revoked root, active first. A single constant is what turns a
    // lost root into "rebuild and redistribute every binary"; this is the
    // value that avoids it.
    fastify.get(
      '/api/v1/licensing/trusted-public-keys',
      { preHandler: adminAuth },
      async (_request, reply) => {
        const [keys, roots] = await Promise.all([
          licensing.getTrustedRootPublicKeys(),
          licensing.listRoots(),
        ]);
        reply.send({
          algorithm: 'ed25519',
          encoding: 'base64',
          public_keys: keys,
          roots: roots.filter((r) => !r.revokedAt).map(rootView),
        });
      },
    );

    // POST /api/v1/licensing/roots — one more root, inactive. The slow path:
    // no shipped binary trusts it until its public key ships in a release.
    fastify.post('/api/v1/licensing/roots', { preHandler: adminAuth }, async (request, reply) => {
      const parsed = createRootSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        throw new ValidationError('Invalid root creation request', {
          issues: parsed.error.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        });
      }
      const root = await licensing.createRoot(parsed.data.label);
      reply.status(201).send({ root: rootView(root) });
    });

    // POST /api/v1/licensing/roots/:rootId/activate — new licences are signed
    // with it from here on. Everything already issued keeps verifying.
    fastify.post<{ Params: { rootId: string } }>(
      '/api/v1/licensing/roots/:rootId/activate',
      { preHandler: adminAuth },
      async (request, reply) => {
        const root = await licensing.activateRoot(request.params.rootId);
        reply.send({ root: rootView(root) });
      },
    );

    // POST /api/v1/licensing/roots/:rootId/revoke — bars the root from
    // SIGNING. It does not invalidate one licence already signed by it: an
    // offline verifier cannot be told anything. Callers must not present this
    // as a recall.
    fastify.post<{ Params: { rootId: string } }>(
      '/api/v1/licensing/roots/:rootId/revoke',
      { preHandler: adminAuth },
      async (request, reply) => {
        const root = await licensing.revokeRoot(request.params.rootId);
        reply.send({
          root: rootView(root),
          note:
            'Revoked for signing only. Licences already signed by this root keep verifying ' +
            'wherever it is baked into a shipped binary; there is nowhere to send a revocation.',
        });
      },
    );

    // POST /api/v1/licensing/roots/:rootId/export — the ENCRYPTED private key,
    // for backup. Re-prompts for the licence root password and verifies it by
    // opening the envelope. The admin key alone is not enough here.
    fastify.post<{ Params: { rootId: string } }>(
      '/api/v1/licensing/roots/:rootId/export',
      { preHandler: adminAuth },
      async (request, reply) => {
        const parsed = exportRootSchema.safeParse(request.body);
        if (!parsed.success) {
          throw new ValidationError('The licence root password is required to export a key', {
            issues: parsed.error.issues.map((i) => ({
              path: i.path.join('.'),
              message: i.message,
            })),
          });
        }

        const exported = await licensing.exportRoot(request.params.rootId, parsed.data.password);
        reply.send({
          root_id: exported.rootId,
          label: exported.label,
          algorithm: 'ed25519',
          public_key: exported.publicKey,
          created_at: exported.createdAt,
          // Still sealed. The password opens it and is never returned here.
          private_key_encrypted: JSON.parse(exported.encryptedPrivateKey) as unknown,
        });
      },
    );

    // POST /internal/licenses/verify — checks a licence this stack issued
    // against its own roots. Paygate uses it for the renewal endpoint, where
    // the licence is the caller's only credential. Expiry is NOT checked here:
    // a signature does not care about it, and an expired licence is exactly
    // the one that needs renewing.
    fastify.post(
      '/internal/licenses/verify',
      { preHandler: adminAuth },
      async (request, reply) => {
        const parsed = verifyLicenseSchema.safeParse(request.body);
        if (!parsed.success) {
          throw new ValidationError('Invalid licence verification request', {
            issues: parsed.error.issues.map((i) => ({
              path: i.path.join('.'),
              message: i.message,
            })),
          });
        }

        const result = await licensing.verifyIssuedLicense(parsed.data.license);

        if (!result.ok) {
          return reply.status(200).send({ valid: false, reason: result.reason });
        }

        return reply.send({
          valid: true,
          cert_payload: result.decoded.cert,
          lic_payload: result.decoded.lic,
        });
      },
    );

    // POST /internal/licenses/issue — signs one licence. Called by paygate
    // when a subscription is paid or renewed; the dates, the holder and the
    // entitlements are the caller's decision, because this service knows
    // nothing about billing periods or what a plan is worth.
    fastify.post(
      '/internal/licenses/issue',
      { preHandler: adminAuth },
      async (request, reply) => {
        const parsed = issueLicenseSchema.safeParse(request.body);
        if (!parsed.success) {
          throw new ValidationError('Invalid licence issuance request', {
            issues: parsed.error.issues.map((i) => ({
              path: i.path.join('.'),
              message: i.message,
            })),
          });
        }

        const data = parsed.data;
        const issued = await licensing.issueLicense({
          appId: data.app_id,
          holderId: data.holder_id,
          holder: data.holder,
          plan: data.plan,
          expiresAt: new Date(data.expires_at),
          graceUntil: new Date(data.grace_until),
          entitlements: data.entitlements,
          clusterId: data.cluster_id,
        });

        reply.send({
          license: issued.license,
          issued_at: issued.issuedAt,
          expires_at: issued.expiresAt,
          grace_until: issued.graceUntil,
          entitlements: issued.entitlements,
        });
      },
    );
  };
}
