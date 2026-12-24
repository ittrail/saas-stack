import { eq, isNull } from 'drizzle-orm';
import { apps, appLicenseKeys, consentDocuments, consentRecords } from '@saas-stack/db';
import type { PlatformDb } from '@saas-stack/db';
import {
  AppError,
  ConflictError,
  NotFoundError,
  ProviderError,
  ValidationError,
  generateApiKey,
  hashApiKey,
  getKeyPrefix,
  normalizeAppConsents,
  readAppSmtpConfig,
  redactAppConfig,
  mcpClaimants,
  mcpClaimProblem,
  MCP_DCR_DEFAULT_MAX_CLIENTS,
  sealAppSmtpConfig,
  resolveSecretEncryptionPassword,
  resolveDeclaredGdprSecret,
  SmtpPasswordNotEncryptableError,
  GdprSecretNotStoredError,
  type Logger,
  sealAppStoresConfig,
  StoreSecretNotEncryptableError,
} from '@saas-stack/shared';
import type { AppLegalConfig, DeclaredStoresConfig, StoredStoresConfig } from '@saas-stack/shared';
import type {
  AppConsentConfig,
  AppTermsConfig,
  McpConfig,
  AppMailConfig,
  AppSmtpConfig,
  DeclaredAppSmtpConfig,
} from '@saas-stack/shared';
import type { PlatformApiConfig } from '../config.js';
import { apiKeys } from '@saas-stack/db';
import type { LicensingService } from './licensing-service.js';
import type { ConsentService } from './consent-service.js';

interface AppOnboardingConfig {
  appId: string;
  displayName: string;
  domain?: string;
  theme?: {
    primaryColor?: string;
    secondaryColor?: string;
    backgroundColor?: string;
    logoUrl?: string;
    faviconUrl?: string;
    displayName?: string;
    supportEmail?: string;
    customCss?: string;
  };
  /**
   * The app's half of its OIDC client and nothing else. The realm-wide
   * settings — password policy, MFA, identity providers, self-registration —
   * are refused at the route (`REALM_WIDE_SETTING`) and have no field here.
   */
  auth: {
    redirectUris: string[];
    webOrigins?: string[];
    /**
     * Where RP-initiated logout may send the browser. Omitted or empty: any of
     * `redirectUris` (the gateway writes Keycloak's `+`).
     */
    postLogoutRedirectUris?: string[];
    /**
     * Where the app starts a sign-in (OIDC Core § 4). Kept on the app record
     * only: the consent gate reads it from there, Keycloak never needs it.
     */
    initiateLoginUri?: string;
  };
  /** Present when the app is to be a Model Context Protocol server. */
  mcp?: McpConfig;
  gdpr?: {
    deleteUserUrl: string;
    exportUserDataUrl: string;
    /** Told when the operator suspends or reinstates a user (docs/operations.md). */
    suspendUserUrl?: string;
    /** Omitted, or the redaction marker, keeps the stored secret. */
    webhookSecret?: string;
  };
  /**
   * What a licence for this app is worth and how long it stays usable after
   * it lapses. Per app, because a second app sells different limits — and in
   * one place, because an operator setting the grace should not have to look
   * somewhere else for the entitlements.
   */
  licensing?: {
    graceMonths?: number;
    plans?: Record<string, Record<string, number>>;
  };
  /**
   * Per-app transactional mail. Overrides the stack's default templates for
   * the keys it names and inherits the rest, so an app that wants one mail to
   * read differently declares one key rather than a whole catalogue.
   */
  email?: DeclaredAppMailConfig;
  /**
   * The app's own documents, in the order they are presented. `null` or `[]`
   * removes them; omitted keeps what is stored. This is the general form;
   * `terms` below is the one-document shorthand for it.
   */
  consents?: AppConsentConfig[] | null;
  /**
   * The app's own terms of service. `null` removes them; omitted keeps what is
   * stored, exactly as `email.smtp` does.
   */
  terms?: AppTermsConfig | null;
  /** App Store / Google Play (order S15); secrets sealed by `sealStores`. `null` removes. */
  stores?: DeclaredStoresConfig | null;
  /** The app's own checkout wording (order S24), read by paygate. `null` removes. */
  legal?: AppLegalConfig | null;
  billing?: {
    provider?: string;
    tierAfterRegistration?: string;
    renewalReminder?: { yearlyDays?: number; monthlyDays?: number };
    statementDescriptorSuffix?: string;
    entitlementWebhookUrl?: string;
    creditTypes?: Array<{
      id: string;
      displayName: Record<string, string>;
    }>;
    tiers?: Array<{
      key: string;
      displayName: Record<string, string>;
      billingName?: string;
      monthlyPrice?: string;
      annualPrice?: string;
      oneTimePrice?: string;
      currency?: string;
      listed?: boolean;
      credits?: Array<{
        id: string;
        addOnSubscription?: number;
        monthlyReload?: number;
        monthlyCap?: number;
        annualReload?: number;
        annualCap?: number;
      }>;
      features?: Array<Record<string, string>>;
      featured?: boolean;
    }>;
    creditPacks?: Array<{
      key: string;
      displayName: Record<string, string>;
      billingName?: string;
      credits: Array<{
        id: string;
        amount: number;
      }>;
      price: string;
      currency?: string;
    }>;
  };
}

/**
 * The `email` block as an app DECLARES it: the SMTP password arrives in the
 * clear, once, and is sealed before it is stored. `AppMailConfig` — what is
 * stored and what everything else reads — has no plaintext password field at
 * all, so the two cannot be confused for each other.
 */
export interface DeclaredAppMailConfig extends Omit<AppMailConfig, 'smtp'> {
  /**
   * Omitted keeps whatever transport is already stored; `null` removes it and
   * moves the app back onto the stack relay. See `sealAppMail`.
   */
  smtp?: DeclaredAppSmtpConfig | null;
}

interface AppUpdateConfig {
  displayName?: string;
  domain?: string;
  config?: Record<string, unknown>;
}

/** Public halves only. The private key has no representation outside the DB. */
interface AppLicenseKeySummary {
  publicKey: string;
  certExpiresAt: string;
  rootPublicKey: string;
}

interface InternalServiceResponse {
  ok: boolean;
  status: number;
  data: Record<string, unknown>;
}

/** How long one internal call — to the auth gateway or paygate — may take (audit F-19). */
const INTERNAL_CALL_TIMEOUT_MS = 30_000;

/**
 * Between the attempts at the auth gateway's tenant route when the gateway is
 * not answering at all. A registration and a gateway boot at the same time —
 * an app that starts with the stack, a redeploy of both — and the gateway
 * converges the realm and provisions its service account BEFORE it listens,
 * so the first seconds answer `ECONNREFUSED`. Other App's first registration
 * met exactly that and was told `502 Failed to create auth tenant`. The
 * route is convergent, so trying again is safe, and ten seconds of patience
 * covers a gateway boot.
 */
const TENANT_RETRY_DELAYS_MS = [1_000, 3_000, 6_000];

export interface OrchestratorOptions {
  /** Injected by the tests; the platform's own `fetch` otherwise. */
  fetch?: typeof globalThis.fetch;
  /** The waits between retries of the tenant call. Tests shorten them. */
  retryDelaysMs?: number[];
}

/** Who asked for a registration; see `registrant-auth.ts`. */
export type Registrant = { kind: 'platform' } | { kind: 'app'; appId: string; keyId: string };

/** The scopes an app's first key is issued with. `register` lets it converge itself from then on. */
export const FIRST_KEY_SCOPES = ['auth', 'billing', 'credits', 'register'];

/**
 * The status of an app the operator reserved but that has not registered yet
 * (docs/onboarding.md). paygate and the
 * auth-gateway refuse every key of an app that is not `active`, so the key it
 * was reserved with opens nothing but its own first registration.
 */
export const PENDING_APP_STATUS = 'pending';

export interface AppReservation {
  appId: string;
  displayName: string;
  scopes: string[];
  keyName: string;
  expiresAt?: Date;
}

export class OrchestratorService {
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly retryDelaysMs: number[];

  constructor(
    private readonly db: PlatformDb,
    private readonly config: PlatformApiConfig,
    private readonly logger: Logger,
    private readonly licensing: LicensingService,
    private readonly consent: ConsentService,
    options: OrchestratorOptions = {},
  ) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.retryDelaysMs = options.retryDelaysMs ?? TENANT_RETRY_DELAYS_MS;
  }

  async onboardApp(
    appConfig: AppOnboardingConfig,
    registrant: Registrant = { kind: 'platform' },
  ): Promise<Record<string, unknown>> {
    this.logger.info(
      { appId: appConfig.appId, registrant: registrant.kind === 'app' ? `app key ${registrant.keyId}` : 'platform key' },
      'Starting app onboarding',
    );

    // 1. Validate the request - check for duplicate app_id
    const existing = await this.db.query.apps.findFirst({
      where: eq(apps.appId, appConfig.appId),
    });

    // An existing app is not an error: onboarding is CONVERGENT, so an app can
    // run the same call on every boot and have the stack make its declaration
    // true. Only the parts the app owns are touched — identity providers,
    // password policy, MFA and realm registration are stack-wide and are not
    // part of what an app may declare.
    //
    // A PENDING row is the exception. The operator reserved the id and handed
    // the app its key (`reserveApp`), and nothing else exists yet: no client,
    // no billing, no licence key. Its first declaration is a FIRST
    // registration in everything but the row, so a failure rolls back what
    // this call created, exactly as for a brand-new app.
    const pending = existing?.status === PENDING_APP_STATUS && existing.deletedAt === null;
    const converging = existing !== undefined && existing !== null && !pending;
    if (pending) {
      this.logger.info({ appId: appConfig.appId }, 'App was reserved; this first registration completes it');
    }
    // A row that was SOFT deleted is still a row, so convergence found it and
    // quietly updated it — leaving status='deleted' and deletedAt set. The call
    // returned 201 and the SDK logged a successful registration while
    // `GET /api/v1/apps/<id>` went on answering 404: an app could be registered
    // and invisible at the same time. Registering an app is a declaration that
    // it should exist, so convergence REVIVES it. The declaration and the
    // answer the API gives about it now agree.
    const reviving = converging && existing.deletedAt !== null;
    if (reviving) {
      this.logger.info(
        { appId: appConfig.appId, deletedAt: existing.deletedAt },
        'App was soft deleted; re-registration revives it',
      );
    } else if (converging) {
      this.logger.info({ appId: appConfig.appId }, 'App exists, converging to the declared state');
    }

    // 1a. The realm is one for all apps, so an app declares names of its own
    // there and leaves what is the realm's to the operator.
    if (appConfig.mcp) await this.refuseForeignMcp(appConfig.appId, appConfig.mcp, existing?.config, registrant);

    // 1b. Record the app's consent documents FIRST.
    //
    // Before Keycloak, before paygate, before the app row: this is the one
    // step that can refuse the registration outright (a version re-used for
    // different text), and refusing after half the stack has been converged
    // would leave an app registered with documents nobody agreed to record.
    //
    // `declaredConsents` is the CANONICAL list, folded here from whichever
    // form the app sent — the `consents` list or the singular `terms`
    // shorthand — so exactly one shape reaches the database, the gate and the
    // admin surface. `undefined` means the app mentioned neither, and
    // convergence then keeps whatever is stored; `[]` means it declared none,
    // which is a decision and beats the stack default.
    const declaredConsents =
      appConfig.consents !== undefined || appConfig.terms !== undefined
        ? (normalizeAppConsents(appConfig.consents, appConfig.terms) ?? [])
        : undefined;
    if (declaredConsents && declaredConsents.length > 0) {
      await this.consent.recordAppDocuments(appConfig.appId, declaredConsents);
    }

    // 1c. A secret that arrives as the marker the API shows in its place.
    //
    // `GET /api/v1/apps/{id}` redacts the GDPR signing secret. A client that
    // reads the record and writes it back — the admin portal, any
    // read-modify-write registrar — therefore sends the marker, and the
    // marker must mean "the one you have", never "this string". Resolved
    // BEFORE anything is written to Keycloak or to the row, and refused
    // outright when there is nothing stored to keep.
    const gdpr = this.resolveGdprSecret(appConfig.gdpr, existing?.config);
    const auth = {
      redirectUris: appConfig.auth.redirectUris,
      webOrigins: appConfig.auth.webOrigins,
      postLogoutRedirectUris: appConfig.auth.postLogoutRedirectUris,
      // Read by the gateway's consent gate from the app record; deliberately
      // NOT in the tenant body below, so an older gateway image still takes
      // the registration.
      initiateLoginUri: appConfig.auth.initiateLoginUri,
    };

    // 2. Call auth-gateway internal API to create tenant with auth config.
    //
    // Retried while the gateway refuses connections — see
    // TENANT_RETRY_DELAYS_MS. Only a connection that never happened is
    // retried; an answer, even a 5xx, is an answer.
    let authResult: Record<string, unknown>;
    try {
      const authResponse = await this.withConnectRetry('POST /internal/tenants', () =>
        this.callAuthGateway('POST', '/internal/tenants', {
          tenantId: appConfig.appId,
          displayName: appConfig.displayName,
          domain: appConfig.domain,
          theme: appConfig.theme,
          client: {
            clientId: `${appConfig.appId}-app`,
            name: `${appConfig.displayName} Application`,
            redirectUris: appConfig.auth.redirectUris,
            webOrigins: appConfig.auth.webOrigins,
            // Undefined is dropped from the JSON, so an app that declares none
            // sends the same body an older gateway accepts.
            postLogoutRedirectUris: appConfig.auth.postLogoutRedirectUris,
          },
          mcp: appConfig.mcp,
        }),
      );
      authResult = authResponse.data;
    } catch (error) {
      this.logger.error({ err: error, appId: appConfig.appId }, 'Failed to create auth tenant');
      throw error instanceof AppError
        ? error
        : new ProviderError('auth-gateway', `Failed to create auth tenant: ${describeError(error)}`);
    }

    // 3. Call paygate internal API to set up billing config
    let billingResult: Record<string, unknown> = {};
    if (appConfig.billing) {
      try {
        const billingResponse = await this.callPaygate('POST', '/internal/apps/billing', {
          appId: appConfig.appId,
          appDisplayName: appConfig.displayName,
          provider: appConfig.billing.provider,
          tierAfterRegistration: appConfig.billing.tierAfterRegistration,
          renewalReminder: appConfig.billing.renewalReminder,
          entitlementWebhookUrl: appConfig.billing.entitlementWebhookUrl,
          statementDescriptorSuffix: appConfig.billing.statementDescriptorSuffix,
          creditTypes: appConfig.billing.creditTypes,
          tiers: appConfig.billing.tiers,
          creditPacks: appConfig.billing.creditPacks,
        });
        billingResult = billingResponse.data;
      } catch (error) {
        this.logger.error({ err: error, appId: appConfig.appId }, 'Failed to set up billing config');
        await this.rollbackTenant(appConfig.appId, converging, 'billing setup failure');
        throw error instanceof AppError
          ? error
          : new ProviderError('paygate', 'Failed to set up billing configuration');
      }
    }

    // 4. Store the app record and generate API key (with rollback on failure)
    let rawKey: string | undefined;
    try {
      const appRecord = {
        appId: appConfig.appId,
        displayName: appConfig.displayName,
        domain: appConfig.domain,
        status: 'active' as const,
        // Convergence MERGES: a block the declaration omits keeps whatever it
        // had. Rebuilding the object wholesale meant an app that declared no
        // `licensing` block erased its own licence entitlements and grace
        // period on its next boot -- observed happening to example, whose
        // self-registration does not declare one. It is the same rule that
        // already governs tiers: convergence adds and updates, it does not
        // delete what was not mentioned.
        config: mergeAppConfig(existing?.config, {
          auth,
          billing: appConfig.billing,
          theme: appConfig.theme,
          gdpr,
          licensing: appConfig.licensing,
          // Read by paygate when it renders a mail for this app AND when it
          // decides which relay to submit it through. The SMTP password inside
          // it is sealed here and never stored, returned or logged in the clear.
          email: this.sealAppMail(appConfig.email, existing?.config),
          // Read by paygate when an app reports a store purchase and when a
          // store notifies. The credentials are sealed here (order S15).
          stores: this.sealStores(appConfig.stores, existing?.config),
          // Read by paygate for the checkout's legal wording and the contract
          // confirmation (order S24). No secrets in it.
          legal: appConfig.legal,
          // Kept on the app record so the admin surface can show what an app's
          // MCP setup is without interrogating Keycloak for it.
          mcp: appConfig.mcp,
          // Read by the auth-gateway's consent gate on every sign-in to this
          // app. `undefined` leaves whatever is stored (mergeAppConfig drops
          // it); `[]` is stored and means "this app asks for nothing of its
          // own". `terms` is kept beside it exactly as it was declared, so the
          // record still shows which form the app sent — but `consents` is the
          // one the gate reads, and it is authoritative whenever it is there.
          terms: appConfig.terms,
          consents: declaredConsents,
        }),
        authTenantId: appConfig.appId,
      };

      if (existing) {
        await this.db
          .update(apps)
          .set({
            displayName: appRecord.displayName,
            domain: appRecord.domain,
            config: appRecord.config,
            // Unconditional, not `reviving ? ... : undefined`: the declared
            // state of a registered app is 'active' and not deleted, and
            // writing it every time is what makes convergence idempotent.
            status: appRecord.status,
            deletedAt: null,
            // A reserved (pending) row has none yet, and the gateway refuses
            // every call for an app without one.
            authTenantId: appRecord.authTenantId,
            updatedAt: new Date(),
          })
          .where(eq(apps.appId, appConfig.appId));
      } else {
        await this.db.insert(apps).values(appRecord);
      }

      // 5. Issue an API key when the app has NO key rows at all. Rotating an
      // app's credential because a container restarted would be a poor
      // surprise, so a converging app keeps what it was given — but an app with
      // zero rows is either brand new or the survivor of a half-finished hard
      // delete, and it would otherwise converge into a registered app that
      // cannot call anything. Deliberately REVOKED keys leave their rows
      // behind, so an operator who revoked everything does not get a new key
      // handed back on the app's next boot. A pending app holds the key it was
      // reserved with -- the one it is registering with -- so it gets none.
      const existingKeys = existing
        ? await this.db
            .select({ keyId: apiKeys.keyId })
            .from(apiKeys)
            .where(eq(apiKeys.appId, appConfig.appId))
            .limit(1)
        : [];
      if (existingKeys.length === 0) {
        const environment = this.config.ENVIRONMENT === 'production' ? 'production' : 'sandbox';
        rawKey = generateApiKey(environment);
        const keyHash = await hashApiKey(rawKey);
        const keyPrefix = getKeyPrefix(rawKey);

        await this.db.insert(apiKeys).values({
          appId: appConfig.appId,
          keyHash,
          keyPrefix,
          name: 'Default API Key',
          scopes: FIRST_KEY_SCOPES,
        });
      }
    } catch (error) {
      this.logger.error({ err: error, appId: appConfig.appId }, 'Failed to save app/key to DB, rolling back what this call created');
      // A first registration rolls back the billing config it created
      // (archives the provider products, removes paygate's config). A
      // converging one leaves the live catalogue alone — see rollbackTenant.
      if (appConfig.billing && !converging) {
        try {
          await this.callPaygate('DELETE', `/internal/apps/${appConfig.appId}/billing`);
        } catch (rollbackError) {
          this.logger.error(
            { err: rollbackError, appId: appConfig.appId },
            'Failed to rollback billing after DB failure',
          );
        }
      }
      await this.rollbackTenant(appConfig.appId, converging, 'database failure');
      throw error;
    }

    // 5b. Tell paygate the record changed, so a mailer it resolved from the
    // previous version of this app's `email` block is dropped. Best effort: an
    // app that cannot be reached still converges, and paygate's own cache
    // expires on its own shortly after.
    await this.invalidateAppMailCache(appConfig.appId);

    // 6. Mint the app's licence signing key and its root-signed certificate.
    //
    // Convergent like the rest: an app that already has a key KEEPS it.
    // Re-minting would invalidate every licence already issued under the old
    // key, and this call is one an app makes on every boot.
    //
    // A failure here does not roll the registration back. Licensing is not
    // what an app registered for, and an app left without an API key because
    // its signing key could not be minted would be a far worse outcome; the
    // key is minted again at the first issuance instead.
    let licenseKey: AppLicenseKeySummary | undefined;
    try {
      const minted = await this.licensing.ensureAppKey(appConfig.appId);
      licenseKey = {
        publicKey: minted.publicKey,
        certExpiresAt: minted.expiresAt,
        rootPublicKey: minted.rootPublicKey,
      };
    } catch (error) {
      this.logger.error(
        { err: error, appId: appConfig.appId },
        'Failed to mint the app licence signing key; registration stands and it will be minted on first issuance',
      );
    }

    this.logger.info({ appId: appConfig.appId }, 'App onboarding completed successfully');

    // 7. Return unified response. The app's PRIVATE signing key is not part of
    // it and never can be — only the public halves, which are what an app
    // bakes into a build.
    return {
      appId: appConfig.appId,
      displayName: appConfig.displayName,
      domain: appConfig.domain,
      status: 'active',
      apiKey: rawKey,
      auth: authResult,
      billing: billingResult,
      licensing: licenseKey,
      createdAt: new Date().toISOString(),
    };
  }

  /**
   * Reserve an app id and issue its key, without registering anything.
   *
   * The operator's alternative to a first registration with the platform key:
   * the app is handed its own key and makes that first registration itself
   * (`onboardApp` treats the pending row as a first registration). Nothing
   * outside this database is touched, so there is nothing to roll back.
   *
   * Any existing row refuses the id, a soft-deleted one included: that one is
   * revived by re-registering it, which is a different act.
   */
  async reserveApp(reservation: AppReservation): Promise<Record<string, unknown>> {
    const taken = (): never => {
      throw new AppError(
        `The app id '${reservation.appId}' is taken. Choose another one.`,
        409,
        'APP_ID_TAKEN',
        { path: 'app_id' },
      );
    };
    const existing = await this.db.query.apps.findFirst({ where: eq(apps.appId, reservation.appId) });
    if (existing) taken();

    const environment = this.config.ENVIRONMENT === 'production' ? 'production' : 'sandbox';
    const rawKey = generateApiKey(environment);
    const keyHash = await hashApiKey(rawKey);
    const keyPrefix = getKeyPrefix(rawKey);

    let keyId: string;
    try {
      keyId = await this.db.transaction(async (tx) => {
        await tx.insert(apps).values({
          appId: reservation.appId,
          displayName: reservation.displayName,
          status: PENDING_APP_STATUS,
          config: {},
        });
        const [inserted] = await tx
          .insert(apiKeys)
          .values({
            appId: reservation.appId,
            keyHash,
            keyPrefix,
            name: reservation.keyName,
            scopes: reservation.scopes,
            expiresAt: reservation.expiresAt ?? null,
          })
          .returning({ keyId: apiKeys.keyId });
        return inserted.keyId;
      });
    } catch (error) {
      // Two reservations of one id at the same moment: the primary key decides.
      // SQLSTATE 23505, possibly wrapped by the ORM.
      const e = error as { code?: string; cause?: { code?: string } };
      if (e.code === '23505' || e.cause?.code === '23505') taken();
      throw error;
    }

    this.logger.info({ appId: reservation.appId, keyId, scopes: reservation.scopes }, 'App reserved; waiting for its first registration');

    return {
      appId: reservation.appId,
      displayName: reservation.displayName,
      status: PENDING_APP_STATUS,
      apiKey: rawKey,
      keyId,
      prefix: keyPrefix,
      name: reservation.keyName,
      scopes: reservation.scopes,
      expiresAt: reservation.expiresAt?.toISOString(),
      createdAt: new Date().toISOString(),
    };
  }

  async updateApp(appId: string, updates: AppUpdateConfig): Promise<Record<string, unknown>> {
    const app = await this.db.query.apps.findFirst({
      where: eq(apps.appId, appId),
    });

    if (!app || app.deletedAt) {
      throw new NotFoundError('App', appId);
    }

    const updateValues: Record<string, unknown> = {
      updatedAt: new Date(),
    };

    if (updates.displayName !== undefined) {
      updateValues.displayName = updates.displayName;
    }
    if (updates.domain !== undefined) {
      updateValues.domain = updates.domain;
    }
    if (updates.config !== undefined) {
      // A caller PATCHing config has, at best, the REDACTED app record to work
      // from — the admin portal reads the app and writes the object straight
      // back. So the incoming `email` block goes through the same sealing as a
      // registration: a real password is encrypted, and the redaction marker
      // (or no password at all) keeps whatever is already stored rather than
      // overwriting a working credential with the string that hid it.
      const incoming = { ...updates.config };
      if (incoming.email !== undefined) {
        incoming.email = this.sealAppMail(
          incoming.email as DeclaredAppMailConfig | undefined,
          app.config,
        );
      }
      // The same rule for the GDPR signing secret: the marker, or no secret,
      // keeps the stored one. `null` still clears the whole block.
      if (incoming.gdpr !== undefined && incoming.gdpr !== null) {
        incoming.gdpr = this.resolveGdprSecret(
          incoming.gdpr as AppOnboardingConfig['gdpr'],
          app.config,
        );
      }
      // `auth` is registration-only and refused by the route, but `config` is
      // the free-form escape hatch and may carry it. The realm-wide settings
      // are not app state at all and must not land in the record, where a
      // later reader could mistake them for something the app declared —
      // and a record written before they were refused still carries them,
      // so a read-modify-write client (the portal, a script toggling one
      // flag) echoes them back. They are DROPPED, not refused: the caller
      // did not declare them, it repeated what it was shown.
      if (incoming.auth !== undefined && incoming.auth !== null && typeof incoming.auth === 'object') {
        const declaredAuth = { ...(incoming.auth as Record<string, unknown>) };
        for (const key of ['passwordPolicy', 'mfa', 'identityProviders', 'registrationEnabled']) {
          if (key in declaredAuth) {
            delete declaredAuth[key];
            this.logger.info({ appId, key }, 'Dropped a realm-wide auth setting from a config PATCH; it is not app state');
          }
        }
        incoming.auth = declaredAuth;
      }
      updateValues.config = { ...(app.config as Record<string, unknown>), ...incoming };
    }

    await this.db.update(apps).set(updateValues).where(eq(apps.appId, appId));

    const updated = await this.db.query.apps.findFirst({
      where: eq(apps.appId, appId),
    });

    await this.invalidateAppMailCache(appId);

    this.logger.info({ appId }, 'App updated');

    return {
      appId: updated!.appId,
      displayName: updated!.displayName,
      domain: updated!.domain,
      status: updated!.status,
      config: redactAppConfig(updated!.config),
      createdAt: updated!.createdAt.toISOString(),
      updatedAt: updated!.updatedAt.toISOString(),
    };
  }

  /**
   * HARD DELETE: WHAT GOES, IN WHAT ORDER, AND WHAT IT REFUSES TO DO.
   *
   * The old sequence tore down Keycloak and paygate, deleted the app's API
   * keys, and only then tried to delete the app row -- where it hit
   * `app_license_keys_app_id_fkey`, because onboarding mints a signing key for
   * every app and nothing ever deleted it. So hard delete could not succeed for
   * ANY app onboarded since licensing shipped, and it failed AFTER it had
   * already destroyed things. One app came out of a single failed attempt with
   * zero API keys and a live registration.
   *
   * The order is now inverted, and the local half is one transaction:
   *
   *   1. Refuse outright if the app has a licence signing key and the caller
   *      did not explicitly ask for it to be purged (see `purgeLicensing`).
   *   2. ONE transaction over platform_db: app_license_keys, api_keys, apps.
   *      Every row that references `apps` goes, and either all of it goes or
   *      none of it does. The FK violation that started this now rolls the
   *      whole thing back and leaves the app exactly as it was.
   *   3. Only after that commits, tear down the remote state.
   *
   * LOCAL-FIRST-IN-A-TRANSACTION rather than a resumable remote teardown, for
   * three reasons:
   *
   * - Atomicity is free here -- one database, one transaction -- and it deletes
   *   the entire failure class the bug came from. A resumable teardown would
   *   need a queue, a marker column and a worker to get a weaker guarantee.
   * - The remote calls are already idempotent deletes, and what they leave
   *   behind if they fail is RECOVERABLE: an orphaned Keycloak client and a
   *   paygate billing row can be removed by hand, or simply re-converged by
   *   registering the app again. An app stripped of its API keys cannot be
   *   recovered at all -- it can only be re-registered under new credentials.
   * - Ordering also decides who loses data. The Keycloak tenant holds the app's
   *   USERS. Deleting it first and then failing locally would destroy user
   *   accounts irreversibly while the app row survived to say nothing happened.
   *   Nothing remote is touched now until the app is certainly going away.
   *
   * A remote failure stays non-fatal -- the app IS deleted, and saying otherwise
   * would invite a retry that can only 404 -- but it is logged by name so an
   * operator knows exactly what is still standing.
   */
  async deleteApp(
    appId: string,
    hard: boolean = false,
    options: { purgeLicensing?: boolean } = {},
  ): Promise<void> {
    const app = await this.db.query.apps.findFirst({
      where: eq(apps.appId, appId),
    });

    if (!app) {
      throw new NotFoundError('App', appId);
    }

    if (app.status === PENDING_APP_STATUS) {
      await this.deletePendingApp(appId);
      return;
    }

    if (hard) {
      // A LICENCE SIGNING KEY IS NOT A CACHE. It is destroyed here and cannot
      // be regenerated: a new key is a DIFFERENT key, and every licence this
      // app ever sold was signed by the old one.
      //
      // The stack keeps no record of issued licences -- a licence is a
      // stateless signed artefact handed to the holder -- so it CANNOT count
      // them. The existence of the key is the only evidence that licences may
      // be in the field, and since licensing shipped every app has one.
      //
      // Deleting it does not break verification of licences already issued:
      // the app certificate travels inside every licence and verifies against
      // the root, which stays. What it destroys is the ability to RENEW or
      // RE-ISSUE under the same key -- precisely the harm `ensureAppKey` goes
      // out of its way not to cause by never re-minting.
      //
      // So it REFUSES by default rather than warning. `?hard=true` is a request
      // to delete an app; it is not informed consent to burn a signing key, and
      // a warning in a log nobody reads is not a decision. The caller can say
      // so explicitly, and then it is on the record as a deliberate act.
      const signingKeys = await this.db
        .select({ publicKey: appLicenseKeys.publicKey })
        .from(appLicenseKeys)
        .where(eq(appLicenseKeys.appId, appId));

      if (signingKeys.length > 0 && options.purgeLicensing !== true) {
        throw new ConflictError(
          `App '${appId}' holds a licence signing key. Deleting it destroys the ability to ` +
            'renew or re-issue any licence sold under it (licences already issued still verify, ' +
            'because the certificate travels inside them). Re-send with purge_licensing=true to ' +
            'do it anyway, or soft delete instead.',
        );
      }

      if (signingKeys.length > 0) {
        this.logger.warn(
          { appId, publicKey: signingKeys[0].publicKey },
          'Destroying this app licence signing key at the caller explicit request; ' +
            'no further licence can be renewed or re-issued under it',
        );
      }

      // Everything that names the app, in one transaction. Two tables reference
      // `apps` by foreign key -- api_keys.app_id and app_license_keys.app_id --
      // and two more name it by SCOPE with no key at all: the consent documents
      // the app declared and the acceptances recorded against them. Those used
      // to survive, so an app re-registered under the same id inherited the
      // old acceptances, and a changed document at an old version was refused
      // as a collision with a text nobody could see any more. The platform's
      // own consent records stay: they are the platform's evidence, stamped
      // with this app id only to say where the person signed in first.
      await this.db.transaction(async (tx) => {
        await tx.delete(appLicenseKeys).where(eq(appLicenseKeys.appId, appId));
        await tx.delete(apiKeys).where(eq(apiKeys.appId, appId));
        await tx.delete(consentRecords).where(eq(consentRecords.scope, appId));
        await tx.delete(consentDocuments).where(eq(consentDocuments.scope, appId));
        await tx.delete(apps).where(eq(apps.appId, appId));
      });

      const stillStanding: string[] = [];

      try {
        await this.callAuthGateway('DELETE', `/internal/tenants/${appId}`);
      } catch (error) {
        stillStanding.push('auth-gateway tenant');
        this.logger.warn({ err: error, appId }, 'Failed to delete auth tenant during hard delete');
      }

      try {
        await this.callPaygate('DELETE', `/internal/apps/${appId}/billing`);
      } catch (error) {
        stillStanding.push('paygate billing config');
        this.logger.warn(
          { err: error, appId },
          'Failed to delete billing config during hard delete',
        );
      }

      if (stillStanding.length > 0) {
        this.logger.warn(
          { appId, stillStanding },
          'App hard deleted, but some remote state could not be torn down and needs removing by hand',
        );
      } else {
        this.logger.info({ appId }, 'App hard deleted');
      }
    } else {
      /**
       * SOFT DELETE: WHAT IT ACTUALLY HAS TO STOP.
       *
       * It used to set two columns on one row and nothing else. Nothing
       * outside `apps` read either of them: the app's Keycloak client went on
       * signing users in, its API keys went on authenticating, and paygate
       * went on selling. "Soft deleted" named a state that no other service
       * could observe, so it meant nothing at all.
       *
       * Two things now happen, and they are the two halves of the same claim.
       *
       *   1. The row is marked, and every consumer reads the mark. paygate
       *      refuses API keys and user tokens for the app on both its auth
       *      paths (the API-key cache included), and the auth-gateway refuses
       *      the OIDC flows that mint or present identity.
       *   2. The app's OIDC CLIENT is disabled in Keycloak. That is the
       *      authoritative half: it holds for a client that talks to Keycloak
       *      directly, past every gateway of ours, which a check in our own
       *      code cannot.
       *
       * DISABLED, not deleted. Soft delete is reversible by definition —
       * re-registering revives the app — so it uses the reversible control,
       * and the realm's users, credentials and consents all survive. Deleting
       * the client is the HARD delete's job, along with the tenant.
       *
       * The Keycloak call is best effort, deliberately. It reaches another
       * service over the network and a network is not a transaction; failing
       * the whole delete because Keycloak was briefly unreachable would leave
       * the app fully live, which is worse than leaving it live only in
       * Keycloak while our own gateways already refuse it. The failure is
       * logged by name so an operator can disable the client by hand.
       *
       * WHAT THIS DOES NOT DO: purge anything after 30 days. There is no
       * purge job in this stack and none is added here — a retention promise
       * with no worker behind it is worse than none, because it is the reason
       * nobody goes looking. A soft-deleted app's data is kept INDEFINITELY
       * until someone hard deletes it. docs/platform-api.md says so now.
       */
      await this.db
        .update(apps)
        .set({
          status: 'deleted',
          deletedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(apps.appId, appId));

      const clientId = `${appId}-app`;
      try {
        await this.callAuthGateway(
          'PATCH',
          `/internal/tenants/${app.authTenantId ?? appId}/clients/${clientId}`,
          { enabled: false },
        );
        this.logger.info({ appId, clientId }, 'Disabled the app OIDC client for a soft delete');
      } catch (error) {
        this.logger.warn(
          { err: error, appId, clientId },
          'Soft deleted the app, but its Keycloak client could not be disabled. The stack ' +
            'refuses the app on its own auth paths, but a client talking to Keycloak directly ' +
            'is still able to sign users in — disable it by hand.',
        );
      }

      // Anything paygate cached for this app — the mail transport today — is
      // dropped, so a soft delete does not leave a live transport behind.
      await this.invalidateAppMailCache(appId);

      this.logger.info({ appId }, 'App soft deleted');
    }
  }

  /**
   * A pending app goes away entirely, whatever the caller asked for: it has no
   * users, no client and no billing, so a soft delete would only keep a row
   * that blocks the id. A pending app never holds a licence signing key
   * either — `ensureAppKey` runs only after a registration made the row
   * active.
   *
   * A registration attempt that failed half way can still have left a
   * disabled client or a billing row behind, and consent documents it
   * recorded first. Those are torn down too; a 404 from either service is the
   * normal case and means there was nothing.
   */
  private async deletePendingApp(appId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.delete(apiKeys).where(eq(apiKeys.appId, appId));
      await tx.delete(consentRecords).where(eq(consentRecords.scope, appId));
      await tx.delete(consentDocuments).where(eq(consentDocuments.scope, appId));
      await tx.delete(apps).where(eq(apps.appId, appId));
    });

    const stillStanding: string[] = [];
    const teardown = async (what: string, call: () => Promise<unknown>) => {
      try {
        await call();
      } catch (error) {
        if (error instanceof AppError && error.statusCode === 404) return;
        stillStanding.push(what);
        this.logger.warn({ err: error, appId }, `Pending app deleted, but its ${what} could not be removed`);
      }
    };
    await teardown('auth-gateway client', () => this.callAuthGateway('DELETE', `/internal/tenants/${appId}`));
    await teardown('paygate billing config', () => this.callPaygate('DELETE', `/internal/apps/${appId}/billing`));

    this.logger.info({ appId, stillStanding }, 'Pending app deleted');
  }

  async getApp(appId: string): Promise<Record<string, unknown>> {
    const app = await this.db.query.apps.findFirst({
      where: eq(apps.appId, appId),
    });

    if (!app || app.deletedAt) {
      throw new NotFoundError('App', appId);
    }

    // The app's own SMTP password is a live credential to a third-party mail
    // server. It leaves the database only to be handed to the mailer inside
    // paygate; it never leaves the process in a response.
    return {
      appId: app.appId,
      displayName: app.displayName,
      domain: app.domain,
      status: app.status,
      config: redactAppConfig(app.config),
      authTenantId: app.authTenantId,
      createdAt: app.createdAt.toISOString(),
      updatedAt: app.updatedAt.toISOString(),
    };
  }

  /**
   * The app record WITH its secrets, for the one caller that has to sign
   * with them: the GDPR webhook routes. `getApp` redacts, and a signer that
   * read the redacted record would sign every webhook with the public marker
   * — which is what happened between the redaction landing and this method
   * existing. Never returned from a route.
   */
  async getAppSecrets(appId: string): Promise<{ appId: string; config: Record<string, unknown> }> {
    const app = await this.db.query.apps.findFirst({
      where: eq(apps.appId, appId),
    });

    if (!app || app.deletedAt) {
      throw new NotFoundError('App', appId);
    }

    return { appId: app.appId, config: (app.config ?? {}) as Record<string, unknown> };
  }

  /**
   * Every app record with its secrets, the soft-deleted ones included. An
   * order about a PERSON — suspend, erase — has to reach the apps that may
   * hold them, and an account's membership markers do not name all of those.
   * Never returned from a route.
   */
  async listAppSecrets(): Promise<Array<{ appId: string; config: Record<string, unknown>; deleted: boolean }>> {
    const rows = await this.db.query.apps.findMany();
    return rows.map((app) => ({
      appId: app.appId,
      config: (app.config ?? {}) as Record<string, unknown>,
      deleted: app.deletedAt !== null,
    }));
  }

  async listApps(): Promise<Record<string, unknown>[]> {
    const allApps = await this.db.query.apps.findMany({
      where: isNull(apps.deletedAt),
    });

    return allApps.map((app) => ({
      appId: app.appId,
      displayName: app.displayName,
      domain: app.domain,
      status: app.status,
      config: redactAppConfig(app.config),
      authTenantId: app.authTenantId,
      createdAt: app.createdAt.toISOString(),
      updatedAt: app.updatedAt.toISOString(),
    }));
  }

  /**
   * A declared `gdpr` block with its secret resolved: the marker or an
   * omission keeps the stored secret; nothing stored is a 400 naming the path.
   */
  private resolveGdprSecret(
    declared: AppOnboardingConfig['gdpr'],
    storedConfig: unknown,
  ): (AppOnboardingConfig['gdpr'] & { webhookSecret: string }) | undefined {
    if (!declared) return undefined;
    try {
      return resolveDeclaredGdprSecret(declared, storedConfig);
    } catch (err) {
      if (err instanceof GdprSecretNotStoredError) {
        throw new ValidationError(err.message, { path: 'gdpr.webhookSecret' });
      }
      throw err;
    }
  }

  /**
   * Refuse a declaration whose MCP names are another app's, or that would
   * change the realm's own MCP policies with an app key.
   *
   * SCOPES AND THE RESOURCE (`mcpClaimProblem`): what an app has declared
   * before stays its own, so re-registering is never a surprise. Two apps
   * that both declared a name before this rule are told apart by the name,
   * then by age. The platform key is held to it too: two apps with one scope
   * take its audience from each other on every start.
   *
   * TRUSTED HOSTS AND THE CLIENT CAP hold for every app of the realm, so an
   * app key may repeat what its record holds and cannot add to it; the
   * operator does, with the platform key or in the auth-gateway's settings.
   */
  private async refuseForeignMcp(appId: string, declared: McpConfig, storedConfig: unknown, registrant: Registrant): Promise<void> {
    const rows = await this.db
      .select({ appId: apps.appId, config: apps.config, deletedAt: apps.deletedAt })
      .from(apps)
      .orderBy(apps.createdAt);
    const problem = mcpClaimProblem(mcpClaimants(rows), appId, declared);
    if (problem) throw new AppError(problem.message, 409, problem.code);

    if (registrant.kind === 'platform') return;
    const stored = (storedConfig as { mcp?: McpConfig } | null | undefined)?.mcp?.dcr;
    const hosts = (declared.dcr?.trustedHosts ?? []).filter((host) => !stored?.trustedHosts?.includes(host));
    if (hosts.length > 0) {
      throw new AppError(
        `mcp.dcr.trustedHosts holds for every app on the stack, so an app key cannot add to it: ${hosts.join(', ')}. ` +
          'The operator names a host in MCP_DCR_TRUSTED_HOSTS (docs/mcp.md, "Dynamic client registration").',
        400,
        'REALM_WIDE_SETTING',
      );
    }
    const cap = Math.max(MCP_DCR_DEFAULT_MAX_CLIENTS, stored?.maxClients ?? 0);
    if ((declared.dcr?.maxClients ?? 0) > cap) {
      throw new AppError(
        `mcp.dcr.maxClients holds for every app on the stack, so an app key cannot raise it above ${cap}. ` +
          'The operator sets MCP_DCR_MAX_CLIENTS (docs/mcp.md, "Dynamic client registration").',
        400,
        'REALM_WIDE_SETTING',
      );
    }
  }

  /**
   * Undo what THIS CALL created in the auth gateway, and nothing more.
   *
   * The rollback used to be `DELETE /internal/tenants/:id` on every failure,
   * which was written for a first registration and ran on every converging
   * boot: a paygate 502 or a Postgres blip during a routine restart deleted
   * the live app's Keycloak client — every session, every consent, the
   * client secret — and with a realm per tenant it deleted the realm and its
   * users (audit F-07). So:
   *
   *   - a CONVERGING registration rolls nothing back. Everything it touched
   *     already existed, and the next boot converges it again;
   *   - a FIRST registration DISABLES the client it created rather than
   *     deleting it. The next attempt finds the client, converges it and
   *     re-enables it; nothing is destroyed, and no realm is ever deleted
   *     from a rollback.
   */
  private async rollbackTenant(appId: string, converging: boolean, reason: string): Promise<void> {
    if (converging) {
      this.logger.warn(
        { appId, reason },
        'Registration failed while converging; the existing auth tenant and client are left exactly as they were',
      );
      return;
    }
    try {
      await this.callAuthGateway('PATCH', `/internal/tenants/${appId}/clients/${appId}-app`, { enabled: false });
      this.logger.info({ appId, reason }, 'First registration failed; disabled the OIDC client it created');
    } catch (rollbackError) {
      this.logger.error(
        { err: rollbackError, appId, reason },
        'Failed to disable the OIDC client after a failed first registration',
      );
    }
  }

  /**
   * Run an internal call again while the connection itself fails.
   *
   * Only `fetch` throwing is retried — ECONNREFUSED, ECONNRESET, a timeout —
   * never an HTTP answer: a 4xx or 5xx is the service's decision and a
   * second identical request would get the same one.
   */
  private async withConnectRetry<T>(what: string, call: () => Promise<T>): Promise<T> {
    let attempt = 0;
    for (;;) {
      try {
        return await call();
      } catch (error) {
        if (error instanceof AppError || attempt >= this.retryDelaysMs.length) throw error;
        const delay = this.retryDelaysMs[attempt];
        attempt += 1;
        this.logger.warn(
          { what, attempt, delayMs: delay, err: describeError(error) },
          'Internal service is not answering; trying again',
        );
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  /**
   * Seal the SMTP password in a declared `email` block.
   *
   * Everything else in the block passes through untouched. With no encryption
   * password configured anywhere this REFUSES rather than storing a mail
   * credential in the clear, and says which variable is missing — a 400 the
   * operator can act on beats a database column nobody knows is readable.
   */
  /**
   * A declared `stores` block, sealed: a credential the declaration omits —
   * or echoes as the redaction marker — keeps the one stored, like the SMTP
   * password. `null` passes through (removes the block); omitted stays
   * omitted (keeps it).
   */
  private sealStores(declared: DeclaredStoresConfig | null | undefined, storedConfig: unknown): StoredStoresConfig | null | undefined {
    if (declared === undefined || declared === null) return declared;
    const stored = (storedConfig as { stores?: StoredStoresConfig } | null | undefined)?.stores;
    try {
      return sealAppStoresConfig(declared, resolveSecretEncryptionPassword(process.env), stored ?? undefined);
    } catch (err) {
      if (err instanceof StoreSecretNotEncryptableError) {
        throw new ValidationError(err.message, { path: 'stores' });
      }
      throw err;
    }
  }

  private sealAppMail(
    declared: DeclaredAppMailConfig | undefined,
    storedConfig: unknown,
  ): AppMailConfig | undefined {
    if (!declared) return undefined;

    const stored: AppSmtpConfig | undefined = readAppSmtpConfig(storedConfig);

    // AN OMITTED `smtp` KEEPS THE ONE ALREADY STORED. It does not clear it.
    //
    // `mergeAppConfig` is top-level only, so a declared `email` block REPLACES
    // the stored one wholesale. An app that declared its transport once and
    // then added, say, `email.supportEmail` on a later boot -- without
    // restating `smtp`, which it has no reason to restate, and whose password
    // it may not even have any more -- silently lost its own relay and reverted
    // to the stack's. Nothing failed and nothing was logged: the mail simply
    // started going out from an address the app's domain does not authorise,
    // failing SPF and DKIM at the recipient. A deliverability regression that
    // announces itself nowhere is the worst kind.
    //
    // So the transport is STICKY, on exactly the same principle that already
    // governs the password inside it: `sealAppSmtpConfig` carries a stored
    // password forward when the declaration omits it, because re-registering
    // an app without restating its secret must not break its mail. Omitting
    // the whole block is the same statement, only louder.
    //
    // Removing a transport is therefore an explicit act: declare
    // `email.smtp: null` and the app goes back to the stack relay. That is a
    // deliberate deliverability change, and it should read like one in the
    // declaration.
    if (declared.smtp === undefined) {
      const carried = { ...declared } as Record<string, unknown>;
      if (stored) {
        carried.smtp = stored;
        this.logger.debug(
          { smtpHost: stored.host },
          "Declaration omitted email.smtp; keeping the app's stored transport",
        );
      } else {
        delete carried.smtp;
      }
      return carried as AppMailConfig;
    }

    if (declared.smtp === null) {
      const cleared = { ...declared } as Record<string, unknown>;
      delete cleared.smtp;
      if (stored) {
        this.logger.info(
          { smtpHost: stored.host },
          'Declaration set email.smtp to null; this app now sends through the stack relay',
        );
      }
      return cleared as AppMailConfig;
    }

    try {
      return {
        ...declared,
        smtp: sealAppSmtpConfig(
          declared.smtp,
          resolveSecretEncryptionPassword(this.config),
          stored,
        ),
      };
    } catch (err) {
      if (err instanceof SmtpPasswordNotEncryptableError) {
        throw new ValidationError(err.message, { path: 'email.smtp.password' });
      }
      throw err;
    }
  }

  /**
   * Drop paygate's cached transport for this app.
   *
   * paygate caches appId → Mailer because an app's config changes about never
   * and opening it per mail would mean a database read on every send. That
   * cache has to be told when the rare thing happens, or an app that fixed a
   * wrong SMTP password would go on failing until the TTL ran out.
   */
  private async invalidateAppMailCache(appId: string): Promise<void> {
    try {
      await this.callPaygate('POST', `/internal/apps/${appId}/mail/invalidate`);
    } catch (err) {
      this.logger.warn(
        { err, appId },
        "Could not tell paygate to drop its cached mail transport for this app; it expires on its own",
      );
    }
  }

  /**
   * Whether a person has accepted everything the consent gate would ask of
   * them for this app — the auth-gateway's answer, computed with the gate's
   * own code (`GET /internal/consent/status`). A gateway that cannot tell
   * answers 503, which surfaces here as a ProviderError: the caller fails
   * closed rather than reading "unknown" as "complete".
   */
  async consentStatus(appId: string, userId: string): Promise<Record<string, unknown>> {
    const query = new URLSearchParams({ appId, userId }).toString();
    const response = await this.callAuthGateway('GET', `/internal/consent/status?${query}`);
    return response.data;
  }

  private async callAuthGateway(
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ): Promise<InternalServiceResponse> {
    return this.callService(this.config.AUTH_GATEWAY_URL, method, path, body);
  }

  private async callPaygate(
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ): Promise<InternalServiceResponse> {
    return this.callService(this.config.PAYGATE_URL, method, path, body);
  }

  private async callService(
    baseUrl: string,
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ): Promise<InternalServiceResponse> {
    const url = `${baseUrl}${path}`;

    const headers: Record<string, string> = {
      'Authorization': `Bearer ${this.config.PLATFORM_ADMIN_KEY}`,
    };

    const options: RequestInit = {
      method,
      headers,
      signal: AbortSignal.timeout(INTERNAL_CALL_TIMEOUT_MS),
    };

    // Announce a JSON body only when there IS one. `Content-Type: application/json`
    // on a bodyless POST is a promise the request does not keep, and a server is
    // entitled to try to parse the nothing that follows it.
    if (body && (method === 'POST' || method === 'PATCH' || method === 'PUT')) {
      headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(body);
    }

    const response = await this.fetchImpl(url, options);

    let data: Record<string, unknown> = {};
    const contentType = response.headers.get('content-type');
    if (contentType?.includes('application/json')) {
      data = (await response.json()) as Record<string, unknown>;
    }

    if (!response.ok) {
      const errorMessage = extractServiceErrorMessage(data, response.status);
      throw new ProviderError(
        baseUrl.includes('auth') ? 'auth-gateway' : 'paygate',
        errorMessage,
        response.status >= 500 ? 502 : response.status,
      );
    }

    return {
      ok: true,
      status: response.status,
      data,
    };
  }
}

/** A network error's own words — `fetch failed` hides the cause one level down. */
function describeError(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause;
    const causeText = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : '';
    return causeText ? `${error.message} (${causeText})` : error.message;
  }
  return String(error);
}

/**
 * Turn an internal service's error body into a sentence a human can act on.
 *
 * The two services this talks to do not agree on the envelope. auth-gateway
 * nests (`{ error: { code, message, details } }`), paygate is flat
 * (`{ error: "CODE", message, details }`). Reading `data.message || data.error`
 * therefore produced the literal string `[object Object]` for every
 * auth-gateway failure — the code and the message were both right there in the
 * body and neither reached the caller. `Provider error (auth-gateway):
 * [object Object]` named nothing, which is how a green-field registration
 * failing on `Client 'myapp-app' not found` looked like a bug in nothing at
 * all.
 *
 * Both shapes are read, the code is kept alongside the message, and validation
 * issues are appended, because "Invalid request body" without the issues is
 * only marginally better than the object.
 */
export function extractServiceErrorMessage(
  data: Record<string, unknown>,
  status: number,
): string {
  const nested =
    data.error && typeof data.error === 'object' && !Array.isArray(data.error)
      ? (data.error as Record<string, unknown>)
      : undefined;

  const source = nested ?? data;
  const message = typeof source.message === 'string' ? source.message : undefined;
  const code =
    typeof source.code === 'string'
      ? source.code
      : typeof data.error === 'string'
        ? data.error
        : undefined;

  const details = source.details;
  let suffix = '';
  if (details && typeof details === 'object') {
    const issues = (details as Record<string, unknown>).issues;
    if (Array.isArray(issues) && issues.length > 0) {
      suffix = ` (${issues
        .map((issue) => {
          const i = issue as { path?: unknown[]; message?: string };
          const path = Array.isArray(i.path) ? i.path.join('.') : '';
          return path ? `${path}: ${i.message ?? 'invalid'}` : (i.message ?? 'invalid');
        })
        .join('; ')})`;
    }
  }

  if (message) return code ? `${code}: ${message}${suffix}` : `${message}${suffix}`;
  if (code) return `${code} (HTTP ${status})`;

  // No recognisable envelope. Say what came back rather than inventing a
  // summary of it — a truncated body is still more than `[object Object]`.
  const raw = JSON.stringify(data);
  return raw && raw !== '{}'
    ? `Service returned ${status}: ${raw.slice(0, 500)}`
    : `Service returned ${status}`;
}

/**
 * Merge a declaration onto the config an app already has.
 *
 * A key the declaration does not mention (undefined) keeps its stored value; a
 * key it does mention replaces it outright, including with null, which is how
 * an app deliberately clears a block. Top-level only: an app that declares
 * `billing` owns all of `billing`, so merging deeper would leave it unable to
 * remove a field it once sent.
 */
function mergeAppConfig(
  stored: unknown,
  declared: Record<string, unknown>,
): Record<string, unknown> {
  const base: Record<string, unknown> =
    stored && typeof stored === 'object' && !Array.isArray(stored)
      ? { ...(stored as Record<string, unknown>) }
      : {};
  for (const [key, value] of Object.entries(declared)) {
    if (value !== undefined) base[key] = value;
  }
  return base;
}
