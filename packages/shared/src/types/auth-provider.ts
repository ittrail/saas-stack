import type { AppMcpNames } from '../mcp-ownership.js';
import type { SuspensionResult, UserSuspension } from '../suspension.js';

export interface TenantConfig {
  tenantId: string;
  displayName: string;
  domain?: string;
  /** The realm's INITIAL self-registration setting; an operator setting from then on. */
  registrationEnabled?: boolean;
  theme?: ThemeConfig;
}

export interface TenantResult {
  tenantId: string;
  displayName: string;
  enabled: boolean;
  createdAt?: string;
}

export interface CreateUserInput {
  email: string;
  password?: string;
  firstName?: string;
  lastName?: string;
  emailVerified?: boolean;
  enabled?: boolean;
  attributes?: Record<string, string>;
}

export interface UpdateUserInput {
  email?: string;
  firstName?: string;
  lastName?: string;
  emailVerified?: boolean;
  enabled?: boolean;
  attributes?: Record<string, string>;
}

export interface UserResult {
  userId: string;
  email: string;
  firstName?: string;
  lastName?: string;
  emailVerified: boolean;
  enabled: boolean;
  attributes: Record<string, string>;
  /**
   * The account's own language preference (Keycloak's realm-wide `locale`
   * attribute, set by the login page's language picker). Not an app
   * attribute, so it is not in `attributes`; the stack's mail is written in it
   * when the customer's checkout named none.
   */
  locale?: string;
  createdAt: string;
  lastLogin?: string;
}

export interface PaginationInput {
  page: number;
  perPage: number;
  search?: string;
  email?: string;
  enabled?: boolean;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
}

/**
 * A realm-wide user query. Everything `PaginationInput` has, plus the one
 * filter that only makes sense once a listing spans apps: narrow it back down
 * to one. Same marker the app-scoped listing uses, so the two agree by
 * construction rather than by coincidence.
 */
export interface RealmUserQuery extends PaginationInput {
  app?: string;
}

export interface PaginatedResult<T> {
  items: T[];
  pagination: {
    page: number;
    perPage: number;
    total: number;
    totalPages: number;
  };
}

export interface IdentityProviderConfig {
  type: string;
  clientId: string;
  clientSecret: string;
  enabled?: boolean;
  scopes?: string[];
}

export interface IdentityProviderResult {
  alias: string;
  displayName: string;
  enabled: boolean;
  type: string;
}

/**
 * One identity-provider link on a user account — HOW THEY REGISTERED.
 *
 * This is the real source for "password or social", and there is no other:
 * the provider's user representation carries no such field, and no attribute
 * on the account records it. A user with an EMPTY list authenticates against
 * the realm itself, which is to say with a local password.
 */
export interface FederatedIdentityResult {
  /** The identity provider's alias on the realm — `google`, `github`, … */
  alias: string;
  /** The user's id at that provider. */
  userId?: string;
  /** The user's name at that provider, as the provider gave it. */
  userName?: string;
}

/**
 * One OAuth scope an MCP-capable app offers. The name is what a client asks
 * for and what a resource server enforces; the convention across the stack is
 * `<appId>:<resource>:<action>`, because scopes live in one shared realm and
 * must not collide between apps.
 */
export interface McpScopeConfig {
  name: string;
  /** Shown on the consent screen, keyed by locale. */
  displayName?: Record<string, string>;
}

/** Dynamic client registration settings for an MCP-capable app. */
export interface McpDcrConfig {
  enabled: boolean;
  /** Upper bound on dynamically registered clients in the realm. */
  maxClients?: number;
  /** Force consent on dynamically registered clients. Defaults to true. */
  consentRequired?: boolean;
  /**
   * Hostnames a registered client's redirect and other URIs may name, beyond
   * the stack's own list of MCP client vendors and loopback. Added to the
   * realm's list, never replacing it: the realm is shared, and so is the list.
   */
  trustedHosts?: string[];
}

/**
 * What an app needs in order to be a Model Context Protocol server.
 *
 * The provider is told the intent, not the mechanism: which resource tokens
 * must be bound to, which scopes exist, and whether strangers may register
 * clients. How that is achieved is the provider's business — for Keycloak it
 * is client scopes carrying an audience mapper plus client-registration
 * policies, but nothing outside the adapter should know that.
 */
export interface McpConfig {
  /**
   * The resource identifier. It appears in every issued token's `aud` and in
   * the app's own RFC 9728 metadata, so it is immutable once clients exist.
   */
  resourceUrl: string;
  scopes: McpScopeConfig[];
  dcr?: McpDcrConfig;
  /**
   * A static, public client for a command-line tool of the app's own (the Git
   * Credential Manager, say), signing in with a loopback redirect, or the
   * device flow where declared, and receiving tokens that carry the app's MCP scopes. The
   * client is converged in place, never recreated. A configuration WITHOUT
   * this field only DISABLES the client (deleting would end every user's
   * stored sign-in, and an ordinary restart with the setting unset would do
   * it); declaring it again re-enables it. It is deleted by `revokeMcp` and
   * when the declared `clientId` changes.
   */
  cliClient?: McpCliClientConfig;
}

export interface McpCliClientConfig {
  /** `^[a-z0-9-]{3,64}$`, and never an app's own `<appId>-app` client. */
  clientId: string;
  displayName: string;
  /** Sign-in on a machine without a browser, by a code entered on another device. Off unless declared. */
  deviceFlow?: boolean;
}

/**
 * In a post-logout redirect list: "the client's valid redirect URIs". It is
 * Keycloak's own spelling (`+` in the client's "Valid post logout redirect
 * URIs"); a provider without such a notion expands it itself.
 */
export const POST_LOGOUT_SAME_AS_REDIRECTS = '+';

export interface CreateClientInput {
  clientId: string;
  name?: string;
  redirectUris: string[];
  webOrigins?: string[];
  secret?: string;
  /**
   * The app this client belongs to. When set, the provider gives the client a
   * mapper that carries the stack's own `app_access_<appId>` marker into the
   * ID token and userinfo, so the app learns its own access from the token
   * instead of asking the gateway on every sign-in.
   *
   * `app_access_*` is an open set — one attribute per app — so this cannot be
   * a realm-level mapper; it is per-client on purpose, and a client therefore
   * only ever sees its OWN access, never another app's.
   *
   * Left unset for clients that are not an app (the session-check client).
   */
  appAccessAppId?: string;
  /** A public client has no secret. The gateway's own session-check client is one; an app's never is. */
  publicClient?: boolean;
  /** Whether the client may use the password grant. Off for anything that only ever redirects. */
  directAccessGrants?: boolean;
  /**
   * Where RP-initiated logout may send the browser afterwards
   * (`post_logout_redirect_uri`). `'+'` is Keycloak's "the same as the valid
   * redirect URIs". Unset leaves the provider's default, which for Keycloak
   * is NONE: every `post_logout_redirect_uri` is refused as invalid.
   */
  postLogoutRedirectUris?: string[];
}

export interface UpdateClientInput {
  name?: string;
  redirectUris?: string[];
  webOrigins?: string[];
  enabled?: boolean;
  /** See {@link CreateClientInput.appAccessAppId}. Converges the mapper on an existing client. */
  appAccessAppId?: string;
  publicClient?: boolean;
  directAccessGrants?: boolean;
  /** See {@link CreateClientInput.postLogoutRedirectUris}. Unset leaves what the client has. */
  postLogoutRedirectUris?: string[];
}

export interface ClientResult {
  clientId: string;
  name: string;
  secret?: string;
  redirectUris: string[];
  /** What RP-initiated logout may return to; `['+']` means the redirect URIs. Empty: nowhere. */
  postLogoutRedirectUris?: string[];
  enabled: boolean;
}

// ── The operator's sign-in policy ─────────────────────────────────────────
//
// Realm-wide by nature: one password policy, one second-factor rule, one
// lockout rule and one session lifetime for every app on the stack. An
// app used to be able to declare these (`auth.passwordPolicy`, `auth.mfa`)
// and in shared-realm mode rewrote them for every other app on every boot;
// they are refused there now (docs/authentication.md, "Shared realm and per-tenant mode") and set from the admin portal
// through the gateway's `/internal/realm/policy`.

export interface PasswordPolicy {
  /** `length(n)` */
  minLength?: number;
  /** `maxLength(n)` */
  maxLength?: number;
  /** `digits(n)` — at least this many. */
  digits?: number;
  /** `upperCase(n)` */
  upperCase?: number;
  /** `lowerCase(n)` */
  lowerCase?: number;
  /** `specialChars(n)` */
  specialChars?: number;
  /** `notUsername` — the password may not equal the username. */
  notUsername?: boolean;
  /** `notEmail` — nor the address. */
  notEmail?: boolean;
  /** `passwordHistory(n)` — the last n passwords may not be reused. */
  history?: number;
  /** `forceExpiredPasswordChange(days)` — a password older than this has to be changed. */
  expiryDays?: number;
}

/**
 * Whether a second factor is asked for.
 *
 * `off`: never, and the account console offers no authenticator setup.
 * `optional`: asked of whoever set one up (the provider's own default).
 * `required`: everyone — an account without an authenticator is made to set
 * one up at its next sign-in, and a new account at its first.
 */
export type MfaRequirement = 'off' | 'optional' | 'required';

export interface BruteForcePolicy {
  enabled: boolean;
  /** Lock the account for good after `failureFactor` failures, instead of for a while. */
  permanentLockout: boolean;
  /** Failures before a lockout. */
  failureFactor: number;
  /** How much longer each lockout is than the last, in seconds. */
  waitIncrementSeconds: number;
  /** The longest a temporary lockout gets, in seconds. */
  maxFailureWaitSeconds: number;
  /** Failures older than this no longer count, in seconds. */
  maxDeltaTimeSeconds: number;
}

export interface SessionPolicy {
  /** A single-sign-on session ends after this long without activity, in seconds. */
  idleSeconds: number;
  /** ...and after this long whatever the activity, in seconds. */
  maxSeconds: number;
}

export interface RealmPolicy {
  password: PasswordPolicy;
  mfa: MfaRequirement;
  bruteForce: BruteForcePolicy;
  sessions: SessionPolicy;
  /** Whether the login page offers self-registration. */
  registrationAllowed: boolean;
}

/** A partial update: a block that is absent is left exactly as it is. */
export interface RealmPolicyUpdate {
  password?: PasswordPolicy;
  mfa?: MfaRequirement;
  bruteForce?: Partial<BruteForcePolicy>;
  sessions?: Partial<SessionPolicy>;
  registrationAllowed?: boolean;
}

export interface ThemeConfig {
  primaryColor?: string;
  secondaryColor?: string;
  backgroundColor?: string;
  logoUrl?: string;
  faviconUrl?: string;
  displayName?: string;
  supportEmail?: string;
  customCss?: string;
}

/**
 * What a provider does for the stack.
 *
 * `tenantId` is an APP id everywhere below. In shared-realm mode every app
 * lives in one realm, and the provider is expected to give each app its own
 * VIEW of a user: the app's membership marker and the attributes that app
 * wrote, and nothing another app wrote (audit F-13). The realm-wide view —
 * the operator's directory, the OIDC flow — is reached by passing the shared
 * realm's own name as the tenant. With a realm per tenant the realm is the
 * partition and the two views are the same.
 */
export interface AuthProvider {
  createTenant(config: TenantConfig): Promise<TenantResult>;
  deleteTenant(tenantId: string): Promise<void>;

  createUser(tenantId: string, user: CreateUserInput): Promise<UserResult>;
  getUser(tenantId: string, userId: string): Promise<UserResult>;
  getUserByEmail(tenantId: string, email: string): Promise<UserResult | null>;
  /** An enable of a suspended account is a `UserSuspendedError`. */
  updateUser(tenantId: string, userId: string, data: UpdateUserInput): Promise<UserResult>;
  /** So is a deletion, unless the order says that it means a suspended account too. */
  deleteUser(tenantId: string, userId: string, evenIfSuspended?: boolean): Promise<void>;
  /**
   * Take the user out of ONE app and leave the identity standing: the app's
   * membership marker and the app's own attributes go, and so do the sessions
   * only that app held. What an app's DELETE means in shared-realm mode,
   * where deleting the user would delete every other app's user too.
   */
  leaveApp?(tenantId: string, userId: string): Promise<void>;
  listUsers(tenantId: string, pagination: PaginationInput): Promise<PaginatedResult<UserResult>>;

  // ── The cross-app view ────────────────────────────────────────────────────
  //
  // `listUsers` is APP-SCOPED on purpose: in shared-realm mode the Keycloak
  // adapter filters it by the `app_access_<appId>` marker, which is what stops
  // one app's admin key enumerating every other app's users (the tenant
  // boundary). Nothing below weakens that. These are a SEPARATE, deliberately
  // privileged path — reachable only with the stack's own PLATFORM_ADMIN_KEY,
  // through the gateway's `/internal` routes, never with an app's API key —
  // for the one caller that legitimately spans apps: the operator's console.
  //
  // Optional, because they are only meaningful where one realm holds every
  // app. A provider running a realm per tenant has no realm-wide list to give,
  // and says so by not implementing them.

  /**
   * Every user of the shared realm, whatever apps they belong to — including
   * the ones that belong to none, which no app-scoped listing can ever show.
   */
  listAllUsers?(query: RealmUserQuery): Promise<PaginatedResult<UserResult>>;

  /** Which identity providers this account is linked to. Empty = local password. */
  getFederatedIdentities?(tenantId: string, userId: string): Promise<FederatedIdentityResult[]>;

  /** How many sessions the user currently holds. */
  countUserSessions?(tenantId: string, userId: string): Promise<number>;

  // ── Suspension (docs/operations.md) ──────────────────────────────────
  //
  // The operator's answer to an abusive account: disabled, recorded (who,
  // when, why), every session and offline token ended. Realm-wide, so only the
  // gateway's `/internal` routes call these, with the shared realm's name.

  /**
   * Disable the account, record the suspension on it, end every session and
   * revoke every consent and offline token. The disable is done FIRST and
   * stands whatever the later steps do; those report into `warnings`. An
   * account that is already suspended keeps its `at` and `by`, and its reason
   * unless a non-empty one is given.
   */
  suspendUser?(
    tenantId: string,
    userId: string,
    suspension: UserSuspension,
  ): Promise<SuspensionResult>;

  /** Enable the account and remove the suspension record. */
  unsuspendUser?(tenantId: string, userId: string): Promise<UserResult>;

  /** The user's EFFECTIVE realm roles (direct, composite and through groups), by name. */
  getEffectiveRealmRoles?(tenantId: string, userId: string): Promise<string[]>;

  setUserAttributes(tenantId: string, userId: string, attrs: Record<string, string>): Promise<void>;
  getUserAttributes(tenantId: string, userId: string): Promise<Record<string, string>>;

  addIdentityProvider(tenantId: string, idp: IdentityProviderConfig): Promise<void>;
  removeIdentityProvider(tenantId: string, idpAlias: string): Promise<void>;
  listIdentityProviders(tenantId: string): Promise<IdentityProviderResult[]>;

  createClient(tenantId: string, client: CreateClientInput): Promise<ClientResult>;
  getClient(tenantId: string, clientId: string): Promise<ClientResult>;

  // ── Consent gate ──────────────────────────────────────────────────────────
  // Optional, because they are meaningful only for a provider whose sign-in
  // this stack can stand in the middle of. A provider that implements neither
  // simply has no gate; nothing here throws for their absence.

  /**
   * Where the consent gate hands a sign-in back. Every client this provider
   * writes a redirect list for must keep it, or that app's sign-ins stop being
   * gated the next time it registers.
   */
  setConsentReturnUri?(uri: string | undefined): void;

  /** Register that URI on every client of a realm that does not have it. */
  ensureConsentRedirectUri?(tenantId: string, returnUri: string): Promise<void>;

  /**
   * The same for one client, the first time a sign-in needs it there. True
   * once the client carries the URI or needs none; false when there is no
   * such client or it could not be written.
   */
  ensureConsentRedirectUriOn?(tenantId: string, clientId: string, returnUri: string): Promise<boolean>;

  /**
   * Narrow every app client's role scope to the realm roles and its own, so
   * an app's token never carries another client's roles -- the identity
   * provider's account-management ones above all, which would let any app act
   * on the user's sessions and credentials. Converged at start-up.
   */
  ensureNarrowRoleScope?(tenantId: string): Promise<void>;

  /** The same for one client, the first time a sign-in needs it there. */
  ensureNarrowRoleScopeOn?(tenantId: string, clientId: string): Promise<boolean>;

  /**
   * Take the other apps' MCP scopes off each app's own client, which an
   * earlier release let it start with. Once per client; `apps` are the
   * registered ones, oldest first.
   */
  ensureOwnMcpScopes?(tenantId: string, apps: readonly AppMcpNames[]): Promise<void>;

  /** Turn off the password grant on the realm's public admin CLI client. */
  ensureNoAdminCliPasswordGrant?(tenantId: string): Promise<void>;

  /**
   * End every session a user holds. What a DECLINE does: they authenticated,
   * which is how the gate knows who they are, but they must not be left with a
   * single-sign-on session every other app would honour.
   */
  endUserSessions?(tenantId: string, userId: string): Promise<void>;
  updateClient(tenantId: string, clientId: string, data: UpdateClientInput): Promise<ClientResult>;
  deleteClient(tenantId: string, clientId: string): Promise<void>;

  setTheme(tenantId: string, theme: ThemeConfig): Promise<void>;
  getTheme(tenantId: string): Promise<ThemeConfig>;

  // ── The operator's sign-in policy ─────────────────────────────────────────
  //
  // Optional: a provider that has no realm-wide policy to speak of simply
  // does not implement them, and the gateway's route says so.

  /** The realm's password policy, second-factor rule, lockout rule and session lifetimes. */
  getRealmPolicy?(tenantId: string): Promise<RealmPolicy>;
  /** Apply the blocks that were sent and leave the rest. Returns what the realm now has. */
  setRealmPolicy?(tenantId: string, update: RealmPolicyUpdate): Promise<RealmPolicy>;

  setPassword(tenantId: string, userId: string, password: string, temporary: boolean): Promise<void>;
  resetPassword(tenantId: string, userId: string): Promise<void>;
  /** Send the user an email-verification action mail (Keycloak VERIFY_EMAIL). */
  sendVerifyEmail(tenantId: string, userId: string): Promise<void>;

  /**
   * Make an app usable as a Model Context Protocol server: register its
   * scopes, bind issued tokens to its resource, and open dynamic client
   * registration if it asked for it.
   *
   * OPTIONAL. Not every authorization server can do this — dynamic client
   * registration and per-scope audience binding are not universal — so a
   * provider that cannot support it simply does not implement the method, and
   * callers must check `supportsMcp()` first rather than assume. Onboarding an
   * app with an `mcp` block against a provider without it has to fail loudly:
   * an app whose MCP endpoint nobody can authorize is worse than a refused
   * onboarding.
   */
  configureMcp?(tenantId: string, config: McpConfig): Promise<void>;

  /**
   * Withdraw an app's MCP authorization.
   *
   * Two things happen, and the first is the one that bites immediately:
   * the app's scopes are deleted, so no client can obtain a token carrying
   * this app's audience any more — existing clients included, within one
   * access-token lifetime. Then anonymous registration is closed again, so no
   * new client can be created.
   *
   * Note what this deliberately does NOT do: hunt down and delete the clients
   * that registered while it was open. Keycloak does not mark dynamically
   * registered clients in any queryable way (`origin` is null on them), so
   * finding them would mean guessing, and guessing wrong means deleting a
   * client somebody depends on. Removing the audience is both complete and
   * safe: the clients survive, but they can no longer reach this resource.
   */
  revokeMcp?(tenantId: string, config: McpConfig): Promise<void>;

  /** Whether this provider implements {@link AuthProvider.configureMcp}. */
  supportsMcp?(): boolean;

  /**
   * The app whose MCP CLI client (`McpConfig.cliClient`) this client id is,
   * read from the mark the stack set on that exact client when it made it —
   * or null for any other client: an app's own, one a stranger registered
   * through DCR, one that does not exist. Never a guess from the name. A
   * client id that could not be a CLI client's is answered null without
   * asking the provider. The login theme wears the app's look on that
   * client's pages (the admin portal's `/branding/:clientId`).
   */
  appOfCliClient?(realm: string, clientId: string): Promise<string | null>;
}
