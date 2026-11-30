import { promises as fs } from 'node:fs';
import path from 'node:path';
import { eq, and, asc, desc, isNull, sql } from 'drizzle-orm';
import { apps, licenseRoots, appLicenseKeys } from '@saas-stack/db';
import type { PlatformDb } from '@saas-stack/db';
import {
  AppError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
  generateEd25519Keypair,
  publicKeyFromPrivate,
  encryptSecret,
  decryptSecret,
  LICENSE_ROOT_KEY_MESSAGES,
  buildCertificate,
  buildLicense,
  verifyLicense,
  decodeLicense,
  resolveLicenseSigningPassword,
  type CertPayload,
  type DecodedLicense,
  type Entitlements,
  type Logger,
} from '@saas-stack/shared';
import type { PlatformApiConfig } from '../config.js';

/**
 * The stack as a certificate authority.
 *
 * N roots per stack instance of which exactly one signs, a signing keypair per
 * registered app, and a root-signed certificate binding the two. Root private
 * halves are sealed with LICENSE_ROOT_PASSWORD and are decrypted here and
 * nowhere else: the only private material that leaves this class is an
 * ENCRYPTED root envelope, handed out by the export path after the password
 * has been presented again.
 */

export interface RootKey {
  rootId: string;
  publicKey: string;
  privateKey: string;
  source: 'env' | 'generated';
}

/** Everything the API and the admin portal may see. Never a decrypted key. */
export interface RootPublicView {
  rootId: string;
  label: string | null;
  publicKey: string;
  source: string;
  /** The root that signs. At most one, enforced by a partial unique index. */
  active: boolean;
  /**
   * Whether this root is the one signing RIGHT NOW.
   *
   * Not the same thing as `active`: an operator-supplied root
   * (LICENSE_ROOT_PRIVATE_KEY) signs everything while it is set and is never
   * marked active, because `active` means "the STORED root that signs" and the
   * env var overrides that entirely. The portal needs to know which of the two
   * questions it is asking — badging a root "Revoked for signing" while it
   * goes on signing is exactly what this field exists to prevent.
   */
  signing: boolean;
  /** False for an env-supplied root: there is nothing here to export. */
  hasStoredKey: boolean;
  exportedTo: string | null;
  createdAt: string;
  activatedAt: string | null;
  retiredAt: string | null;
  revokedAt: string | null;
}

/** The encrypted envelope plus the metadata an operator needs to file it. */
export interface RootExport {
  rootId: string;
  label: string | null;
  publicKey: string;
  createdAt: string;
  /** The scrypt + AES-256-GCM envelope, verbatim. Still needs the password. */
  encryptedPrivateKey: string;
}

export interface AppKeyPublicView {
  appId: string;
  publicKey: string;
  certPayload: string;
  certSig: string;
  issuedAt: string;
  expiresAt: string;
  rootPublicKey: string;
}

export interface IssueLicenseRequest {
  appId: string;
  holderId?: string;
  holder: string;
  plan: string;
  expiresAt: Date;
  graceUntil: Date;
  entitlements?: Entitlements;
  /** The installation the licence is bound to; omitted from the payload when unset. */
  clusterId?: string;
}

export interface IssuedLicense {
  license: string;
  issuedAt: string;
  expiresAt: string;
  graceUntil: string;
  entitlements: Entitlements;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Advisory-lock key for the first-bootstrap generation. A constant, so every
 * replica contends on the same lock and only one of them generates the roots.
 */
const ROOT_BOOTSTRAP_LOCK_KEY = 728_193_401;

/** Shape shared by every `select()` over `license_roots`. */
type LicenseRootRow = typeof licenseRoots.$inferSelect;

export class LicensingService {
  /**
   * The env-supplied root, when there is one. Cached because deriving the
   * public half is a keypair import per call and the value cannot change
   * without a restart.
   */
  private envRoot: RootKey | null | undefined;

  /** Set once the first-bootstrap generation has been settled this process. */
  private rootsBootstrapped = false;

  constructor(
    private readonly db: PlatformDb,
    private readonly config: PlatformApiConfig,
    private readonly logger: Logger,
  ) {}

  /**
   * Generate the stack's roots, once, at first bootstrap.
   *
   * N of them (`LICENSE_ROOT_COUNT`, default 10) with exactly one active. That
   * is the whole point of pre-generating: an app bakes in all N public keys,
   * so rotating later is activating the next row and nothing is rebuilt or
   * redistributed.
   *
   * Idempotent by construction — a stack that already has generated roots
   * makes none — and serialised by a Postgres advisory lock so two replicas
   * booting together cannot both decide they are first.
   */
  async ensureRoots(): Promise<void> {
    if (this.rootsBootstrapped) return;

    const password = resolveLicenseSigningPassword(this.config);
    if (!password) {
      if (this.config.LICENSE_ROOT_PRIVATE_KEY) {
        // An env-only stack: the signing key lives in the operator's secret
        // store, so there is nothing to seal and nothing to generate.
        this.logger.warn(
          'LICENSE_ROOT_PASSWORD is unset; running on the operator-supplied root only. ' +
            'No stored roots will be generated, so there is nothing to rotate to.',
        );
        this.rootsBootstrapped = true;
        return;
      }
      throw new AppError(
        'Neither LICENSE_ROOT_PASSWORD nor SECRET_ENCRYPTION_PASSWORD is set. The stack ' +
          'refuses to generate or use licence roots rather than storing signing keys in the ' +
          'clear.',
        503,
        'LICENSE_ROOT_PASSWORD_MISSING',
      );
    }

    const created = await this.db.transaction(async (tx) => {
      // A constant key, so every replica contends on the same lock for this
      // one decision.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${ROOT_BOOTSTRAP_LOCK_KEY})`);

      const existing = await tx
        .select({ rootId: licenseRoots.rootId })
        .from(licenseRoots)
        .where(eq(licenseRoots.source, 'generated'))
        .limit(1);
      if (existing.length > 0) return [];

      const now = new Date();
      const rows = [];
      for (let i = 0; i < this.config.LICENSE_ROOT_COUNT; i += 1) {
        const keypair = generateEd25519Keypair();
        rows.push({
          label: `root-${String(i + 1).padStart(2, '0')}`,
          publicKey: keypair.publicKey,
          privateKeyEnc: encryptSecret(keypair.privateKey, password, LICENSE_ROOT_KEY_MESSAGES),
          source: 'generated',
          active: i === 0,
          activatedAt: i === 0 ? now : null,
        });
      }

      return tx.insert(licenseRoots).values(rows).returning();
    });

    this.rootsBootstrapped = true;

    if (created.length === 0) return;

    for (const row of created) {
      await this.writeExportFile(row);
    }

    this.logger.warn(
      {
        count: created.length,
        activeRootId: created.find((r) => r.active)?.rootId,
        publicKeys: created.map((r) => r.publicKey),
      },
      'Generated the licence roots. Bake ALL of these public keys into every app build, ' +
        'and back up LICENSE_ROOT_PASSWORD somewhere other than the database: without it ' +
        'every root is lost, and with it the ability to issue any licence a shipped ' +
        'binary accepts.',
    );
  }

  /**
   * The root this stack signs certificates with.
   *
   * An operator-supplied `LICENSE_ROOT_PRIVATE_KEY` wins over anything stored,
   * which is the whole point of the env var: it lets the crown-jewel secret
   * live in a secret store rather than in a database row. When it is set, no
   * private half is ever written to the database — only the public one, so the
   * admin portal can still hand it out and licences signed under it still
   * verify here.
   */
  async getRoot(): Promise<RootKey> {
    if (this.config.LICENSE_ROOT_PRIVATE_KEY) {
      if (this.envRoot === undefined) {
        const privateKey = this.config.LICENSE_ROOT_PRIVATE_KEY;
        const publicKey = publicKeyFromPrivate(privateKey);
        const rootId = await this.recordEnvRoot(publicKey);
        this.envRoot = { rootId, publicKey, privateKey, source: 'env' };
        this.logger.info({ rootId }, 'Using the operator-supplied licence root');
      }
      return this.envRoot!;
    }

    await this.ensureRoots();

    const rows = await this.db
      .select()
      .from(licenseRoots)
      .where(and(eq(licenseRoots.active, true), isNull(licenseRoots.revokedAt)))
      .limit(1);

    const stored = rows[0];
    if (!stored?.privateKeyEnc) {
      // Refusing beats picking one: which root signs is an operator decision,
      // and guessing it would silently change what every future licence is
      // signed under.
      throw new AppError(
        'No active licence root. Activate one under Settings → Licensing roots.',
        503,
        'NO_ACTIVE_LICENSE_ROOT',
      );
    }

    return {
      rootId: stored.rootId,
      publicKey: stored.publicKey,
      privateKey: this.decryptStoredKey(stored.privateKeyEnc, stored.rootId),
      source: 'generated',
    };
  }

  /**
   * Every root this stack still honours — the list an app bakes in, active
   * first.
   *
   * A list rather than a value, for the same reason apps ship a list: an app
   * trusts all of them, so which one signs can change without a rebuild.
   * REVOKED roots are excluded, because this stack will not verify under a
   * root it has withdrawn. That says nothing about licences already in the
   * field, which keep verifying against whatever list their binary shipped
   * with — there is nowhere to send a revocation.
   */
  async getTrustedRootPublicKeys(): Promise<string[]> {
    try {
      await this.ensureRoots();
    } catch (err) {
      // Verification must still answer on a stack that cannot generate: an
      // existing licence's chain does not depend on the roots being complete.
      this.logger.warn({ err }, 'Could not bootstrap licence roots while listing trusted keys');
    }

    const rows = await this.db
      .select({ publicKey: licenseRoots.publicKey })
      .from(licenseRoots)
      .where(isNull(licenseRoots.revokedAt))
      .orderBy(desc(licenseRoots.active), asc(licenseRoots.createdAt));

    const keys = rows.map((r) => r.publicKey);

    // An env-supplied root may not have been written yet on a cold start.
    if (this.config.LICENSE_ROOT_PRIVATE_KEY) {
      const current = await this.getRootPublicKey();
      if (!keys.includes(current.publicKey)) keys.unshift(current.publicKey);
    }

    return keys;
  }

  // ── Runtime root management ───────────────────────────────────────────────

  /** Every root, active first then oldest first. Public halves only. */
  async listRoots(): Promise<RootPublicView[]> {
    try {
      await this.ensureRoots();
    } catch (err) {
      // Listing must still work on a stack that cannot generate — that is
      // exactly the stack whose operator needs to see why.
      this.logger.warn({ err }, 'Could not bootstrap licence roots while listing them');
    }

    const [rows, signingRootId] = await Promise.all([
      this.db
        .select()
        .from(licenseRoots)
        .orderBy(desc(licenseRoots.active), asc(licenseRoots.createdAt)),
      this.currentSigningRootId(),
    ]);

    return rows.map((row) => this.toPublicView(row, signingRootId));
  }

  /**
   * Which root would sign a certificate if one were minted now, or null if
   * nothing can. Resolved rather than read off `active`, because an
   * operator-supplied root signs while being inactive by design.
   *
   * Never throws: this is asked on paths whose whole job is to REPORT that
   * licensing is broken, and one of them failing because licensing is broken
   * is how the breakage stayed invisible in the first place.
   */
  private async currentSigningRootId(): Promise<string | null> {
    try {
      return (await this.getRoot()).rootId;
    } catch {
      return null;
    }
  }

  /**
   * Whether the sealed signing keys this stack holds can actually be OPENED.
   *
   * The question nothing used to ask. Changing `LICENSE_ROOT_PASSWORD` does
   * not fail loudly anywhere: the roots are still in the table, `listRoots`
   * swallows the bootstrap error, `GET /licensing/roots` still answers 200, and
   * the portal shows the rows. The first symptom is a 503 at somebody's
   * checkout. So this is probed on demand — the envelope is the only thing the
   * password can be checked against — and reported by the roots endpoint, by
   * `/api/v1/health` and at boot.
   *
   * There is no rotation here on purpose: a password that cannot open the keys
   * cannot re-seal them either, and inventing a re-key path would be inventing
   * a way to lose them quietly a second time. The only honest answer is to say
   * so, by name, and let the operator put the old value back.
   */
  async checkKeyAccess(): Promise<{
    status: 'ok' | 'not_configured' | 'unreadable';
    passwordConfigured: boolean;
    storedRootCount: number;
    message?: string;
  }> {
    const password = resolveLicenseSigningPassword(this.config);

    let storedRootCount: number;
    let probe: LicenseRootRow | undefined;
    try {
      const rows = await this.db
        .select()
        .from(licenseRoots)
        .orderBy(desc(licenseRoots.active), asc(licenseRoots.createdAt));
      const sealed = rows.filter((r) => r.privateKeyEnc !== null);
      storedRootCount = sealed.length;
      probe = sealed[0];
    } catch (err) {
      this.logger.error({ err }, 'Could not read the licence roots while probing key access');
      return {
        status: 'unreadable',
        passwordConfigured: Boolean(password),
        storedRootCount: 0,
        message: 'The licence roots table could not be read.',
      };
    }

    if (!password) {
      if (storedRootCount > 0) {
        // The loud case: keys exist, and nothing here can open them.
        return {
          status: 'unreadable',
          passwordConfigured: false,
          storedRootCount,
          message:
            `This stack holds ${storedRootCount} sealed licence root${storedRootCount === 1 ? '' : 's'}, ` +
            'but neither LICENSE_ROOT_PASSWORD nor SECRET_ENCRYPTION_PASSWORD is set, so none of ' +
            'them can be opened. No licence can be issued or renewed until the password that ' +
            'sealed them is put back. There is no way to re-key them without it.',
        };
      }
      return {
        status: 'not_configured',
        passwordConfigured: false,
        storedRootCount,
        message:
          'Neither LICENSE_ROOT_PASSWORD nor SECRET_ENCRYPTION_PASSWORD is set, so no licence ' +
          'root has been generated and no licence can be issued.',
      };
    }

    if (!probe) {
      return {
        status: this.config.LICENSE_ROOT_PRIVATE_KEY ? 'ok' : 'not_configured',
        passwordConfigured: true,
        storedRootCount,
        message: this.config.LICENSE_ROOT_PRIVATE_KEY
          ? undefined
          : 'No stored licence root yet; one is generated at first use.',
      };
    }

    try {
      decryptSecret(probe.privateKeyEnc!, password, LICENSE_ROOT_KEY_MESSAGES);
    } catch {
      return {
        status: 'unreadable',
        passwordConfigured: true,
        storedRootCount,
        message:
          `This stack holds ${storedRootCount} sealed licence root${storedRootCount === 1 ? '' : 's'} ` +
          'that do NOT open with the configured password. LICENSE_ROOT_PASSWORD (or ' +
          'SECRET_ENCRYPTION_PASSWORD, which it falls back to) is wrong, or has changed since ' +
          'the roots were generated. No licence can be issued or renewed, and every app signing ' +
          'key sealed under it is equally unreadable. Put the previous value back — the keys ' +
          'cannot be re-sealed without it.',
      };
    }

    return { status: 'ok', passwordConfigured: true, storedRootCount };
  }

  /**
   * One more root, inactive.
   *
   * The slow path, deliberately: its public key only reaches customers in the
   * next release of every app, so it cannot be activated safely until then.
   * Rotation normally means activating one of the roots bootstrapped up front,
   * which every shipped binary already trusts.
   */
  async createRoot(label?: string): Promise<RootPublicView> {
    const password = this.requireRootPassword();
    const keypair = generateEd25519Keypair();

    const [inserted] = await this.db
      .insert(licenseRoots)
      .values({
        label: label && label.trim() ? label.trim().slice(0, 100) : null,
        publicKey: keypair.publicKey,
        privateKeyEnc: encryptSecret(keypair.privateKey, password, LICENSE_ROOT_KEY_MESSAGES),
        source: 'generated',
        active: false,
      })
      .returning();

    const exportedTo = await this.writeExportFile(inserted);

    this.logger.warn(
      { rootId: inserted.rootId, publicKey: inserted.publicKey },
      'Created a licence root. No shipped binary trusts it until its public key is baked ' +
        'into a release, so do not activate it before then.',
    );

    // A brand-new root is inactive by construction, so it signs nothing.
    return this.toPublicView({ ...inserted, exportedTo }, null);
  }

  /**
   * Make one root the signer. Every licence from this moment on is signed with
   * it; everything already issued keeps verifying, because an app trusts the
   * whole list.
   */
  async activateRoot(rootId: string): Promise<RootPublicView> {
    if (this.config.LICENSE_ROOT_PRIVATE_KEY) {
      // Recording an activation the env var would then override is a lie the
      // portal would be telling the operator.
      throw new ValidationError(
        'LICENSE_ROOT_PRIVATE_KEY is set, so the operator-supplied root signs everything. ' +
          'Unset it and restart platform-api to manage roots from here.',
      );
    }

    const row = await this.findRoot(rootId);
    if (row.revokedAt) {
      throw new ValidationError('That root is revoked and cannot sign. Activate another one.');
    }
    if (!row.privateKeyEnc) {
      throw new ValidationError('That root has no stored private key, so it cannot sign.');
    }
    // Fail before the switch rather than after it: an active root whose key
    // will not open is a stack that cannot issue anything.
    this.decryptStoredKey(row.privateKeyEnc, row.rootId);

    const now = new Date();
    await this.db.transaction(async (tx) => {
      await tx
        .update(licenseRoots)
        .set({ active: false, retiredAt: now })
        .where(eq(licenseRoots.active, true));
      await tx
        .update(licenseRoots)
        .set({ active: true, activatedAt: now, retiredAt: null })
        .where(eq(licenseRoots.rootId, rootId));
    });

    this.logger.warn({ rootId, publicKey: row.publicKey }, 'Activated a licence root');
    return this.getRootView(rootId);
  }

  /**
   * Bar a root from SIGNING.
   *
   * It does not invalidate a single licence already signed by it. An offline
   * verifier is offline — there is nowhere to send a revocation, and the app
   * has the root baked into its binary. This is an issuing control, and no
   * caller may present it as a recall.
   *
   * The active root cannot be revoked: activate another first, so the stack is
   * never left unable to issue.
   *
   * NEITHER CAN AN OPERATOR-SUPPLIED ROOT, and that refusal is the point of
   * this paragraph. `LICENSE_ROOT_PRIVATE_KEY` is read from the environment on
   * every call and wins over everything stored, so `revokedAt` on its recorded
   * row cannot stop it signing — a database column does not outrank an env
   * var. Writing the column anyway did two harmful things at once: the portal
   * badged the root "Revoked for signing" while it went on signing every
   * licence, and `getTrustedRootPublicKeys` dropped it from the list apps bake
   * in, so the stack would have been publishing a trust list that excluded the
   * very key its own licences were signed with.
   *
   * Refusing is the honest answer, and it is the same one `activateRoot`
   * already gives: while that variable is set, root management does not happen
   * here. Unset it and restart, and this root becomes an ordinary stored row
   * that can be revoked like any other.
   */
  async revokeRoot(rootId: string): Promise<RootPublicView> {
    const row = await this.findRoot(rootId);
    if (row.active) {
      throw new ValidationError(
        'That is the active signing root. Activate another root first, then revoke this one.',
      );
    }
    if (row.source === 'env' && this.isConfiguredEnvRoot(row.publicKey)) {
      throw new ValidationError(
        'That root comes from LICENSE_ROOT_PRIVATE_KEY, and while that variable is set it ' +
          'signs every licence regardless of anything recorded here — revoking it would badge ' +
          'it "revoked" while it kept signing, and would drop it from the trusted-key list apps ' +
          'bake in. Unset LICENSE_ROOT_PRIVATE_KEY and restart platform-api, then revoke it.',
      );
    }
    if (row.revokedAt) return this.toPublicView(row, await this.currentSigningRootId());

    await this.db
      .update(licenseRoots)
      .set({ revokedAt: new Date() })
      .where(eq(licenseRoots.rootId, rootId));

    this.logger.warn(
      { rootId, publicKey: row.publicKey },
      'Revoked a licence root. It can no longer sign. Licences already signed by it are ' +
        'unaffected and keep verifying in the field.',
    );
    return this.getRootView(rootId);
  }

  /**
   * Hand out one root's ENCRYPTED private key, for backup.
   *
   * The password is presented again and checked by opening the envelope. Being
   * logged into the admin portal is not authorisation to walk off with the key
   * that mints every licence this stack will ever issue — and the envelope is
   * the only thing the password can be checked against, because the stack
   * keeps no copy of it.
   */
  async exportRoot(rootId: string, password: string): Promise<RootExport> {
    if (!password) {
      throw new ValidationError('The licence root password is required to export a key.');
    }

    const row = await this.findRoot(rootId);
    if (!row.privateKeyEnc) {
      throw new ValidationError(
        'That root has no stored private key — it came from LICENSE_ROOT_PRIVATE_KEY. ' +
          'Back up whatever holds that value instead.',
      );
    }

    try {
      decryptSecret(row.privateKeyEnc, password, LICENSE_ROOT_KEY_MESSAGES);
    } catch {
      this.logger.warn({ rootId }, 'Refused a licence root export: wrong password');
      throw new UnauthorizedError('Wrong licence root password.');
    }

    this.logger.warn(
      { rootId, publicKey: row.publicKey },
      'Exported an encrypted licence root key',
    );

    return {
      rootId: row.rootId,
      label: row.label,
      publicKey: row.publicKey,
      createdAt: row.createdAt.toISOString(),
      encryptedPrivateKey: row.privateKeyEnc,
    };
  }

  /**
   * Verify a licence this stack issued, against its own roots.
   *
   * Used by the renewal endpoint, where the licence IS the credential: the
   * holder of a self-hosted installation has no app id and no API key. An
   * EXPIRED licence still verifies here, deliberately — a signature does not
   * care about expiry, and expiry is exactly when a renewal needs collecting.
   * Whether the subscription still entitles them to a new one is a separate
   * question, answered by the caller.
   */
  async verifyIssuedLicense(
    license: string,
  ): Promise<{ ok: true; decoded: DecodedLicense } | { ok: false; reason: string }> {
    let appId: string;
    try {
      appId = decodeLicense(license).cert.app_id;
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : 'Malformed licence' };
    }

    const roots = await this.getTrustedRootPublicKeys();
    return verifyLicense(license, roots, appId);
  }

  /** The public half only — the value that gets baked into an app's build. */
  async getRootPublicKey(): Promise<{ publicKey: string; rootId: string; source: string }> {
    const root = await this.getRoot();
    return { publicKey: root.publicKey, rootId: root.rootId, source: root.source };
  }

  /**
   * The app's signing key and certificate, minting them on first call.
   *
   * CONVERGENT, and deliberately so: an app that already has a key keeps it.
   * Re-minting on a repeat registration would invalidate every licence already
   * sold under the old key, and app onboarding is a call an app makes on every
   * boot.
   */
  async ensureAppKey(appId: string): Promise<AppKeyPublicView> {
    const root = await this.getRoot();

    const existing = await this.db
      .select()
      .from(appLicenseKeys)
      .where(eq(appLicenseKeys.appId, appId))
      .limit(1);

    if (existing.length > 0) {
      const row = existing[0];
      return {
        appId: row.appId,
        publicKey: row.publicKey,
        certPayload: row.certPayload,
        certSig: row.certSig,
        issuedAt: row.issuedAt.toISOString(),
        expiresAt: row.expiresAt.toISOString(),
        rootPublicKey: root.publicKey,
      };
    }

    const keypair = generateEd25519Keypair();
    const issuedAt = new Date();
    const expiresAt = new Date(issuedAt.getTime() + this.config.LICENSE_CERT_LIFETIME_DAYS * DAY_MS);

    const certPayloadObject: CertPayload = {
      app_id: appId,
      pubkey: keypair.publicKey,
      issued_at: issuedAt.toISOString(),
      expires_at: expiresAt.toISOString(),
    };
    const cert = buildCertificate(root.privateKey, certPayloadObject);

    try {
      await this.db.insert(appLicenseKeys).values({
        appId,
        rootId: root.rootId,
        publicKey: keypair.publicKey,
        privateKeyEnc: encryptSecret(keypair.privateKey, this.requireRootPassword(), LICENSE_ROOT_KEY_MESSAGES),
        certPayload: cert.certPayload,
        certSig: cert.certSig,
        issuedAt,
        expiresAt,
      });
    } catch (err) {
      // Two replicas registering the same app at once both found no row and
      // both minted; the primary key decides. The loser keeps the winner's
      // key rather than failing the registration over a race it cannot see.
      if (isUniqueViolation(err)) {
        this.logger.info({ appId }, 'Another replica minted this app signing key first; using theirs');
        return this.ensureAppKey(appId);
      }
      throw err;
    }

    this.logger.info({ appId, expiresAt }, 'Minted an app signing key and certificate');

    return {
      appId,
      publicKey: keypair.publicKey,
      certPayload: cert.certPayload,
      certSig: cert.certSig,
      issuedAt: issuedAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
      rootPublicKey: root.publicKey,
    };
  }

  /** The app's certificate and public key. Never the private half. */
  async getAppKey(appId: string): Promise<AppKeyPublicView> {
    const root = await this.getRoot();
    const rows = await this.db
      .select()
      .from(appLicenseKeys)
      .where(eq(appLicenseKeys.appId, appId))
      .limit(1);

    if (rows.length === 0) throw new NotFoundError('App signing key', appId);
    const row = rows[0];

    return {
      appId: row.appId,
      publicKey: row.publicKey,
      certPayload: row.certPayload,
      certSig: row.certSig,
      issuedAt: row.issuedAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
      rootPublicKey: root.publicKey,
    };
  }

  /**
   * Sign one licence with the app's key, certificate included.
   *
   * The dates and the entitlements are decided by the caller — paygate, from
   * the subscription and the app's declared licensing config — because this
   * service knows nothing about billing periods or what a plan is worth.
   */
  async issueLicense(request: IssueLicenseRequest): Promise<IssuedLicense> {
    const app = await this.db.query.apps.findFirst({ where: eq(apps.appId, request.appId) });
    if (!app || app.deletedAt) throw new NotFoundError('App', request.appId);

    if (request.graceUntil.getTime() < request.expiresAt.getTime()) {
      throw new ValidationError('grace_until cannot be earlier than expires_at');
    }

    // ensureAppKey rather than getAppKey: an app registered before licensing
    // existed has no key yet, and the first sale should not be the thing that
    // fails because of it.
    const appKey = await this.ensureAppKey(request.appId);

    const keyRows = await this.db
      .select({ privateKeyEnc: appLicenseKeys.privateKeyEnc })
      .from(appLicenseKeys)
      .where(eq(appLicenseKeys.appId, request.appId))
      .limit(1);

    if (keyRows.length === 0) throw new NotFoundError('App signing key', request.appId);

    const issuedAt = new Date();
    // An empty object and an absent field mean the same thing to a verifier —
    // unlimited. Emitting `{}` rather than inventing numbers is the honest
    // form when a plan has nothing configured.
    const entitlements: Entitlements = request.entitlements ?? {};

    const license = buildLicense(
      { certPayload: appKey.certPayload, certSig: appKey.certSig },
      this.decryptStoredKey(keyRows[0].privateKeyEnc, `app:${request.appId}`),
      {
        app_id: request.appId,
        holder_id: request.holderId,
        holder: request.holder,
        plan: request.plan,
        issued_at: issuedAt.toISOString(),
        expires_at: request.expiresAt.toISOString(),
        grace_until: request.graceUntil.toISOString(),
        entitlements,
        ...(request.clusterId ? { cluster_id: request.clusterId } : {}),
      },
    );

    this.logger.info(
      {
        appId: request.appId,
        plan: request.plan,
        expiresAt: request.expiresAt,
        graceUntil: request.graceUntil,
        entitlements,
      },
      'Issued a licence',
    );

    return {
      license,
      issuedAt: issuedAt.toISOString(),
      expiresAt: request.expiresAt.toISOString(),
      graceUntil: request.graceUntil.toISOString(),
      entitlements,
    };
  }

  /**
   * Record the public half of an env-supplied root, so app certificates can
   * reference a root row, the admin portal can hand the key out without the
   * env var being readable, and licences signed under it still verify. The
   * private half is never written.
   *
   * The row is NOT marked active: `active` means "the stored root that signs",
   * and the env var wins over that entirely. Marking it would collide with the
   * one-active invariant and claim an ordering that isn't real.
   */
  private async recordEnvRoot(publicKey: string): Promise<string> {
    const existing = await this.db
      .select({ rootId: licenseRoots.rootId })
      .from(licenseRoots)
      .where(and(eq(licenseRoots.publicKey, publicKey), eq(licenseRoots.source, 'env')))
      .limit(1);

    if (existing.length > 0) return existing[0].rootId;

    const [inserted] = await this.db
      .insert(licenseRoots)
      .values({
        label: 'operator-supplied',
        publicKey,
        privateKeyEnc: null,
        source: 'env',
        active: false,
      })
      .returning({ rootId: licenseRoots.rootId });

    return inserted.rootId;
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  /**
   * The password, or a refusal. Storing a signing key in the clear because a
   * variable was forgotten is not a fallback, it is the failure the encryption
   * exists to prevent.
   */
  private requireRootPassword(): string {
    const password = resolveLicenseSigningPassword(this.config);
    if (!password) {
      throw new AppError(
        'Neither LICENSE_ROOT_PASSWORD nor SECRET_ENCRYPTION_PASSWORD is set. The stack ' +
          'refuses to generate or use licence roots rather than storing signing keys in the ' +
          'clear. Set one of them — LICENSE_ROOT_PASSWORD is the one the roots are sealed ' +
          'with when both are present.',
        503,
        'LICENSE_ROOT_PASSWORD_MISSING',
      );
    }
    return password;
  }

  // Opens any sealed signing key -- a root, or an app's. `ref` only names the
  // key in the error, so both callers read sensibly.
  private decryptStoredKey(envelope: string, ref: string): string {
    const password = this.requireRootPassword();
    try {
      return decryptSecret(envelope, password, LICENSE_ROOT_KEY_MESSAGES);
    } catch (err) {
      this.logger.error({ err, ref }, 'Could not open a stored licence signing key');
      throw new AppError(
        `Licence signing key ${ref} did not decrypt. LICENSE_ROOT_PASSWORD (or ` +
          'SECRET_ENCRYPTION_PASSWORD, which it falls back to) is wrong, or has changed since ' +
          'the key was generated. It cannot be re-sealed without the previous value.',
        503,
        'LICENSE_ROOT_KEY_UNREADABLE',
      );
    }
  }

  /**
   * Whether a recorded 'env' row is the root the CURRENT
   * `LICENSE_ROOT_PRIVATE_KEY` derives. A row left behind by a key the
   * operator has since removed is an ordinary historical root, and refusing to
   * revoke that one would be a refusal with no reason behind it.
   */
  private isConfiguredEnvRoot(publicKey: string): boolean {
    if (!this.config.LICENSE_ROOT_PRIVATE_KEY) return false;
    try {
      return publicKeyFromPrivate(this.config.LICENSE_ROOT_PRIVATE_KEY) === publicKey;
    } catch {
      return false;
    }
  }

  private async findRoot(rootId: string): Promise<LicenseRootRow> {
    const rows = await this.db
      .select()
      .from(licenseRoots)
      .where(eq(licenseRoots.rootId, rootId))
      .limit(1);
    if (rows.length === 0) throw new NotFoundError('Licence root', rootId);
    return rows[0];
  }

  private async getRootView(rootId: string): Promise<RootPublicView> {
    const [row, signingRootId] = await Promise.all([
      this.findRoot(rootId),
      this.currentSigningRootId(),
    ]);
    return this.toPublicView(row, signingRootId);
  }

  private toPublicView(row: LicenseRootRow, signingRootId?: string | null): RootPublicView {
    return {
      rootId: row.rootId,
      label: row.label,
      publicKey: row.publicKey,
      source: row.source,
      active: row.active,
      // Undefined means "not resolved on this path"; fall back to `active`,
      // which is the right answer whenever no env root is in play.
      signing:
        signingRootId === undefined ? row.active : signingRootId === row.rootId,
      hasStoredKey: row.privateKeyEnc !== null,
      exportedTo: row.exportedTo,
      createdAt: row.createdAt.toISOString(),
      activatedAt: row.activatedAt ? row.activatedAt.toISOString() : null,
      retiredAt: row.retiredAt ? row.retiredAt.toISOString() : null,
      revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    };
  }

  /**
   * Write one root to `LICENSE_ROOT_EXPORT_DIR` as the same encrypted envelope
   * that is in the column, so the operator can back the roots up without going
   * near the database. The PASSWORD is never written — a file that carried
   * both would be the plaintext key with extra steps.
   *
   * A failure here is logged, not thrown: the root itself is already stored,
   * and losing it because a mount was read-only would be the worse outcome.
   */
  private async writeExportFile(row: LicenseRootRow): Promise<string | null> {
    const dir = this.config.LICENSE_ROOT_EXPORT_DIR;
    if (!dir || !row.privateKeyEnc) return null;

    const file = path.join(dir, `license-root-${row.rootId}.json`);
    const body = JSON.stringify(
      {
        root_id: row.rootId,
        label: row.label,
        algorithm: 'ed25519',
        public_key: row.publicKey,
        created_at: row.createdAt.toISOString(),
        note:
          'private_key_encrypted opens with LICENSE_ROOT_PASSWORD (scrypt -> AES-256-GCM). ' +
          'The password is deliberately not in this file. Back it up separately: without it ' +
          'this root is unrecoverable.',
        private_key_encrypted: JSON.parse(row.privateKeyEnc) as unknown,
      },
      null,
      2,
    );

    try {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      await fs.writeFile(file, `${body}\n`, { mode: 0o600 });
      await this.db
        .update(licenseRoots)
        .set({ exportedTo: file })
        .where(eq(licenseRoots.rootId, row.rootId));
      this.logger.info({ rootId: row.rootId, file }, 'Wrote an encrypted licence root backup');
      return file;
    } catch (err) {
      this.logger.error(
        { err, rootId: row.rootId, file },
        'Could not write the licence root backup file. The root itself is stored; ' +
          'export it from the admin portal instead.',
      );
      return null;
    }
  }
}

/** Postgres 23505: a unique or primary-key constraint refused the row. */
function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '23505';
}
