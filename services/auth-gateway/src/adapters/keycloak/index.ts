import type {
  AuthProvider,
  TenantConfig,
  TenantResult,
  CreateUserInput,
  UpdateUserInput,
  UserResult,
  PaginationInput,
  PaginatedResult,
  IdentityProviderConfig,
  IdentityProviderResult,
  FederatedIdentityResult,
  RealmUserQuery,
  CreateClientInput,
  UpdateClientInput,
  ClientResult,
  ThemeConfig,
  McpConfig,
  McpScopeConfig,
  McpCliClientConfig,
  McpDcrConfig,
  MfaRequirement,
  RealmPolicy,
  RealmPolicyUpdate,
  SuspensionResult,
  UserSuspension,
  AppMcpNames,
} from '@saas-stack/shared';
import {
  NotFoundError,
  ConflictError,
  ProviderError,
  ValidationError,
  cliClientIdProblem,
  mcpResourceTaken,
  mcpScopeOwner,
  mcpScopeTaken,
  sameMcpResource,
  AppError,
  MCP_DCR_DEFAULT_MAX_CLIENTS,
  SUSPENDED_AT_ATTRIBUTE,
  SUSPENDED_BY_ATTRIBUTE,
  SUSPENSION_REASON_ATTRIBUTE,
  SUSPENSION_ATTRIBUTES,
  suspensionFromAttributes,
  UserSuspendedError,
} from '@saas-stack/shared';
import type { Logger } from '@saas-stack/shared';
import {
  mfaFromFlow,
  mfaRequirements,
  otpExecutionsOf,
  policyFromRealm,
  realmPatchFor,
  type FlowExecution,
  type RealmPolicyFields,
  type RequiredActionState,
} from './realm-policy.js';
import { MCP_CIMD_DOCUMENT_HOSTS, type CimdClients } from '../../services/cimd-clients.js';
import { pathSegment } from '../../http/path-segment.js';

interface AdminToken {
  accessToken: string;
  expiresAt: number;
}

/**
 * How long one Keycloak admin call may take. Keycloak answers admin calls in
 * milliseconds; a call that has not answered in this long is a Keycloak that
 * is restarting or a network that is gone, and a registration that hangs on it
 * hangs the app's boot with it (audit F-19).
 */
const ADMIN_REQUEST_TIMEOUT_MS = 15_000;

/** Changes to one account that may be waiting or running at a time; see `inTurn`. */
const MAX_OPEN_USER_WRITES = 10;

/** The gateway's own public client, which sits in every gated session. */
const SESSION_CHECK_CLIENT_ID = 'auth-gateway-session-check';

/**
 * The client scope Keycloak 26.8.2 demands on every Admin REST API token
 * ("Admin REST API audience check", CVE-2026-19688). A token without it is
 * refused with 401. Keycloak's upgrade creates it in every realm but gives it
 * only to `admin-cli` and `security-admin-console`, so the stack's service
 * account must be given it by us (`ensureServiceAccount`).
 */
export const ADMIN_API_CLIENT_SCOPE = 'kc-admin-api';

/** The membership markers. Written by the stack; never by a client. */
const APP_ACCESS_PREFIX = 'app_access_';

/**
 * The client attribute Keycloak checks `post_logout_redirect_uri` against, its
 * values joined with `##` (the admin console's "Valid post logout redirect
 * URIs"). A client without it refuses EVERY post-logout redirect as "Invalid
 * redirect uri", which is how a client created through the admin API starts.
 */
const POST_LOGOUT_REDIRECT_URIS_ATTRIBUTE = 'post.logout.redirect.uris';

/**
 * The social providers that reuse the browser's current account silently
 * unless told to ask. With `prompt=select_account` on the provider, Google and
 * Microsoft show their account chooser on every sign-in through the stack, so
 * a person who signed out can come back as somebody else. Keycloak forwards
 * the provider's configured `prompt` on its authorization redirect.
 */
const ACCOUNT_CHOOSER_PROVIDERS = new Set(['google', 'microsoft']);
const ACCOUNT_CHOOSER_PROMPT = 'select_account';

/**
 * The languages the realm offers: exactly the `locales` of the saas-stack
 * login theme (keycloak/themes/saas-stack/login/
 * theme.properties), which ships a message bundle for each. A test keeps the
 * two lists equal.
 */
export const LOGIN_LOCALES = [
  'en', 'de', 'fr', 'it', 'es', 'pt-BR', 'nl', 'da', 'no', 'sv', 'pl',
  'ru', 'ko', 'ja', 'zh-CN', 'tr', 'vi', 'el', 'cs', 'sk', 'hu', 'ro',
] as const;

/** A post-logout list as Keycloak stores it, and back. */
function joinPostLogoutUris(uris: string[]): string {
  return uris.join('##');
}
function splitPostLogoutUris(value: string | undefined): string[] {
  return (value ?? '').split('##').filter((u) => u.length > 0);
}

/** What the adapter may be given beyond its credentials. */
export interface KeycloakAdapterOptions {
  /** Injected by the tests; the platform's own `fetch` otherwise. */
  fetch?: typeof globalThis.fetch;
  /**
   * The login, email and account theme the realm is converged to. It has to
   * be a theme this Keycloak actually ships (`KEYCLOAK_THEME`); one it does
   * not have is refused at convergence time rather than written to the realm,
   * because a realm pointed at a missing theme renders Keycloak's own pages
   * for every app on the stack.
   */
  themeName?: string;
  /**
   * The operator's additions to the hosts a dynamically registered MCP
   * client's URIs may name (`MCP_DCR_TRUSTED_HOSTS`), on top of
   * `MCP_DCR_DEFAULT_TRUSTED_HOSTS`.
   */
  mcpTrustedHosts?: string[];
  /**
   * The operator's cap on how many clients the realm may hold before
   * anonymous registration is refused (`MCP_DCR_MAX_CLIENTS`). An app's
   * `mcp.dcr.maxClients` can raise it and never lower it.
   */
  mcpMaxClients?: number;
  /**
   * The client metadata documents that may sign in (`MCP_CIMD_ENABLED`,
   * `MCP_CIMD_CLIENT_IDS`). None, and switched off, when not given.
   */
  cimdClients?: CimdClients;
}

/**
 * The cap when the operator sets none. Keycloak's Max Clients policy counts
 * EVERY client in the realm — the apps' own, Keycloak's built-ins and every
 * MCP client ever registered — and one shared realm serves every app, so the
 * number has to be the stack's rather than one app's guess.
 */

/** One client of the realm, as the DCR janitor needs to see it. */
export interface RealmClient {
  /** Keycloak's internal id, which the admin API addresses a client by. */
  id: string;
  clientId: string;
  /** Keycloak made it from a client metadata document: `clientId` is that document's URL. */
  fromDocument?: boolean;
}

/**
 * How many clients one page of `listRealmClients` asks for, and how many pages
 * it reads before deciding the answer cannot be right. 200 pages of 200 is
 * forty times the default cap; a realm past that is not one to act on.
 */
const CLIENT_LIST_PAGE_SIZE = 200;
const CLIENT_LIST_MAX_PAGES = 200;
/** How many clients whose id is a URL one request asks for, and how many are read in one go; what is past it is seen on the next look. */
const URL_CLIENT_PAGE_SIZE = 100;
const URL_CLIENTS_PER_LOOK = 5_000;

/**
 * The hosts a dynamically registered MCP client's URIs may name on every
 * stack: loopback, for native clients (Claude Code, IDEs) listening on a local
 * port, and the vendors whose clients register. The operator adds to it
 * (`MCP_DCR_TRUSTED_HOSTS`), an app adds to it (`mcp.dcr.trustedHosts`);
 * nothing takes from it.
 *
 * ONE URI ON ANOTHER HOST FAILS THE WHOLE REGISTRATION, and from Keycloak
 * 26.8.3 on the logo, the terms and the keys count as well as the home page
 * and the redirects. So the hosts are the ones each vendor's client names,
 * in what it registers or, where that is not published, in its metadata
 * document (checked 2026-12-22): ChatGPT and Codex have their logo on
 * persistent.oaistatic.com; VS Code gives code.visualstudio.com as its home
 * page; Zed and OpenCode their own sites.
 *
 * Exact hosts, never a whole domain, because the policy has one list for
 * everything and a redirect may go to any of them: other people have sites
 * under visualstudio.com.
 */
export const MCP_DCR_DEFAULT_TRUSTED_HOSTS = [
  'localhost',
  '127.0.0.1',
  'claude.ai',
  'claude.com',
  'anthropic.com',
  'chatgpt.com',
  'openai.com',
  'persistent.oaistatic.com',
  'vscode.dev',
  'insiders.vscode.dev',
  'code.visualstudio.com',
  'zed.dev',
  'cdn.zed.dev',
  'opencode.ai',
];

/** What any registered client may ask for, whichever app it is for. */
const MCP_BASE_CLIENT_SCOPES = ['openid', 'profile', 'email', 'offline_access'];

/**
 * The attribute that marks a client as an app's MCP CLI client, and names the
 * app. It is how the stack knows which client it made (so it never takes over
 * a client it did not), which one to disable when the registration drops
 * `cliClient`, and which to delete when the app's MCP is revoked or the client
 * renamed. A client search by attribute (`?q=`) finds them.
 */
const MCP_CLI_CLIENT_APP_ATTRIBUTE = 'stack.mcp.cli.app';

/**
 * The attribute that marks a client whose role scope the stack narrowed
 * (`ensureNarrowRoleScope`): its tokens carry the realm roles, scope-mapped
 * and kept in step at every start, and its own client roles -- never another
 * client's. Narrow clients without it are narrow by design and left alone.
 */
const ROLE_SCOPE_ATTRIBUTE = 'stack.role.scope';
const ROLE_SCOPE_REALM_ROLES = 'realm-roles';

/**
 * The attribute that marks a client which started with no other app's MCP
 * scopes, or was freed of them (`ensureOwnMcpScopes`). That happens once: a
 * scope an operator attaches in Keycloak after it is there on purpose.
 */
const MCP_SCOPES_ATTRIBUTE = 'stack.mcp.scopes';
const MCP_SCOPES_OWN = 'own';

/** Redirect URIs of a CLI client: a native tool listens on loopback, on any port (RFC 8252 section 7.3). */
const MCP_CLI_REDIRECT_URIS = ['http://127.0.0.1/*', 'http://localhost/*'];

/**
 * The scopes a CLI client holds by default: `basic` (the subject and the
 * sign-in time) and nothing else. Not `profile` and `email`: Keycloak lists
 * each on the consent screen in its own words, beside the app's scopes, and
 * nothing needs them — the app's MCP scopes carry the email mappers a
 * resource server provisions from (`mcpScopeMappers`). Until 2026-11-04 the
 * list had both; the converge takes them off an existing client.
 */
const MCP_CLI_DEFAULT_SCOPES = ['basic'];

/**
 * How long a device code lives, in seconds.
 *
 * Whoever holds a device code gets the tokens of the person who says yes to
 * it, on a page that is the real sign-in page: a link is all it takes. Any
 * client that registers itself may ask for the flow (Keycloak has no policy
 * against it, and VS Code's registration names the grant, so refusing it would
 * keep VS Code out). In the realm a code is therefore over before a person
 * could enter it. A client that an app declared for the flow
 * (`mcp.cliClient.deviceFlow`) has the usual ten minutes, as an attribute of
 * its own, which a registration cannot set.
 */
const REALM_DEVICE_CODE_SECONDS = 1;
const DECLARED_DEVICE_CODE_SECONDS = 600;

/**
 * The attribute that names the app an MCP scope belongs to. Only that app
 * converges or withdraws the scope. Scopes from before the mark get it at
 * start-up (`ensureOwnMcpScopes`).
 */
const MCP_SCOPE_APP_ATTRIBUTE = 'stack.mcp.app';

/** The mapper that makes a client scope an MCP scope: the one carrying the audience. */
const MCP_AUDIENCE_MAPPER = 'mcp-audience';

/** The client profile and client policy that enforce PKCE on anonymous registrations. */
const MCP_PKCE_POLICY = 'mcp-dcr-pkce';

/** The client profile and client policy that let a client sign in by its metadata document. */
const MCP_CIMD_POLICY = 'mcp-cimd';

/**
 * The attribute Keycloak writes on a client it made from a metadata document:
 * when the document has to be fetched again. No other client carries it, so it
 * is what tells such a client from one an operator made with a URL for an id.
 */
const CIMD_CACHE_ATTRIBUTE = 'cimd.cache.expiry.time.in.sec';

/**
 * A locale code the stack puts into a realm localization URL: a conservative
 * BCP 47 shape (`de`, `pt-BR`, `zh-CN`). A `displayName` key that is not one
 * is skipped with a warning, never sent.
 */
const LOCALE_CODE_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

/** A realm text key the stack writes: nothing a URL path segment would have to escape. */
const REALM_TEXT_KEY_RE = /^[A-Za-z0-9._-]{1,255}$/;

/**
 * The realm text key of an MCP scope's consent line —
 * `stack-scope.<scope name, ':' as '.'>` — or null for a scope name that
 * cannot be one (that scope keeps a plain English text). Every key the stack
 * writes or deletes in the realm's localization comes from here, so no other
 * key is ever touched.
 */
export function mcpScopeTextKey(scopeName: string): string | null {
  const key = `stack-scope.${scopeName.replace(/:/g, '.')}`;
  return REALM_TEXT_KEY_RE.test(key) ? key : null;
}

/**
 * A text as java.text.MessageFormat prints it back. Keycloak resolves a
 * `${key}` consent text through MessageFormat (AdvancedMessageFormatterMethod),
 * which drops a lone apostrophe ("l'ensemble" -> "lensemble") and fails on a
 * brace; a plain consent text is printed as is, so only the localized texts
 * are written this way.
 */
function messageFormatLiteral(text: string): string {
  return text.replace(/'/g, "''").replace(/[{}]/g, (brace) => `'${brace}'`);
}

/** Keycloak answered the request for an admin token, and said no. */
class AdminTokenRefused extends ProviderError {
  constructor(readonly status: number) {
    super('keycloak', `Failed to obtain admin token: ${status}`);
  }
}

/** A request body Keycloak takes as `text/plain` (a realm localization text), not as JSON. */
class PlainText {
  constructor(readonly text: string) {}
}

/**
 * Does what Keycloak holds already say everything wanted? Keycloak adds fields
 * of its own to what it is given, so only the wanted ones are compared.
 */
function says(held: unknown, wanted: unknown): boolean {
  if (Array.isArray(wanted)) {
    return Array.isArray(held) && held.length === wanted.length && wanted.every((entry, i) => says(held[i], entry));
  }
  if (wanted !== null && typeof wanted === 'object') {
    return held !== null && typeof held === 'object'
      && Object.entries(wanted).every(([key, value]) => says((held as Record<string, unknown>)[key], value));
  }
  return held === wanted;
}

/** A list with every entry once, in first-seen order, blanks dropped. */
function union(...lists: Array<readonly string[] | undefined>): string[] {
  const out: string[] = [];
  for (const list of lists) {
    for (const raw of list ?? []) {
      const value = raw.trim();
      if (value && !out.includes(value)) out.push(value);
    }
  }
  return out;
}

/**
 * The one field of a Keycloak error body worth repeating to a caller.
 *
 * Keycloak's bodies are `{errorMessage}` or `{error, error_description}` —
 * short, fixed strings such as `User exists with same email`. Anything else
 * (an HTML page from a proxy, a stack trace) is logged and not relayed
 * (audit F-26).
 */
function keycloakErrorDetail(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    for (const key of ['errorMessage', 'error_description', 'error']) {
      const value = parsed[key];
      if (typeof value === 'string' && value.length > 0 && value.length <= 200) return value;
    }
  } catch {
    // Not JSON: nothing to relay.
  }
  return undefined;
}

/**
 * Put a free-text user search on a Keycloak admin query WITHOUT throwing away
 * an attribute filter that is already on it.
 *
 * KEYCLOAK DROPS `q` THE MOMENT `search` IS PRESENT. Its `GET /users` handler
 * branches: a `search` term takes the free-text path and the attribute query
 * (`q=app_access_<appId>:1`) is never looked at. `/users/count` branches the
 * same way. Verified on Keycloak 26.7.2 — `?q=app_access_test-app:1` returns
 * that app's 5 members, and `?search=x&q=app_access_test-app:1` returns every
 * user in the realm whose address contains `x`, whatever app they belong to.
 *
 * That is the shared-realm tenant boundary coming back through a query parameter: the marker
 * filter is what stops one app's `app_admin` key enumerating another app's
 * users, and adding `&search=` to the request turned it off. Filtering the
 * page after the fact would not fix the count, and would still have asked
 * Keycloak for other apps' users.
 *
 * So when a marker filter is in force the term goes to `username` instead,
 * which Keycloak DOES combine with `q` (confirmed the same way: `q` + a
 * `username`/`email`/`firstName` term intersects correctly, and the count
 * agrees). `username` is an infix, case-insensitive match, and this stack sets
 * `username = email` on creation and keeps the two together on update — see
 * `createUser`/`updateUser` — so an operator typing an address gets what they
 * typed. What it does NOT do is match a first or last name; Keycloak offers no
 * way to OR those against `q` in one query, and a listing that answers the
 * wrong app is worse than one that will not search by given name.
 *
 * With no marker filter — a realm per tenant, or the cross-app directory with
 * no app chosen — there is nothing to protect and the full `search` is used.
 */
function applyUserSearch(params: URLSearchParams, search: string | undefined, markerFiltered: boolean): void {
  if (!search) return;
  if (markerFiltered) params.set('username', search);
  else params.set('search', search);
}

/**
 * The realm's own outgoing mail.
 *
 * Keycloak sends email verification and password reset itself, from these
 * settings. With no host the flows run and silently send nothing, which is the
 * worst of the available failures: a user who cannot reset a password and an
 * operator with nothing in the logs to explain it.
 */
export interface KeycloakSmtpConfig {
  host: string;
  port: number;
  encryption: 'none' | 'starttls' | 'ssl';
  user?: string;
  password?: string;
  from: string;
  fromDisplayName?: string;
  replyTo?: string;
}

/** Keycloak's `smtpServer` map. Every value is a string, including the booleans. */
function smtpServerMap(smtp: KeycloakSmtpConfig): Record<string, string> {
  const map: Record<string, string> = {
    host: smtp.host,
    port: String(smtp.port),
    from: smtp.from,
    ssl: String(smtp.encryption === 'ssl'),
    starttls: String(smtp.encryption === 'starttls'),
    auth: String(Boolean(smtp.user)),
  };
  if (smtp.fromDisplayName) map.fromDisplayName = smtp.fromDisplayName;
  if (smtp.replyTo) map.replyTo = smtp.replyTo;
  if (smtp.user) {
    map.user = smtp.user;
    map.password = smtp.password ?? '';
  }
  return map;
}

/** Keycloak's component type for client-registration policies. */
const CLIENT_REGISTRATION_POLICY_TYPE =
  'org.keycloak.services.clientregistration.policy.ClientRegistrationPolicy';

/**
 * Keycloak's own clients, which never get the consent gate's return URI:
 * nothing signs into an app through them.
 */
const CONSENT_RETURN_BUILT_IN_CLIENTS = new Set([
  'account',
  'account-console',
  'admin-cli',
  'broker',
  'realm-management',
  'security-admin-console',
]);

/** The fields of a client its role scope is narrowed from. */
interface RoleScopeClient {
  id: string;
  clientId: string;
  fullScopeAllowed?: boolean;
  attributes?: Record<string, string>;
}

/** A realm role as a scope mapping names it. */
interface RealmRoleRef {
  id: string;
  name: string;
}

/** The fields of a client the consent gate's return URI is registered from. */
interface ConsentReturnClient {
  id: string;
  clientId: string;
  redirectUris?: string[];
  standardFlowEnabled?: boolean;
  attributes?: Record<string, string>;
}

export class KeycloakAdapter implements AuthProvider {
  private adminToken: AdminToken | null = null;
  /** Keycloak has refused the bootstrap administrator's password since it was last away. */
  private bootstrapAdminRefused = false;
  private readonly baseUrl: string;
  private readonly adminUser?: string;
  private readonly adminPassword?: string;
  private readonly svcClientId?: string;
  private readonly svcClientSecret?: string;
  private readonly logger: Logger;
  private readonly sharedRealmName?: string;
  private readonly sharedRealmDisplayName: string;
  private readonly smtp?: KeycloakSmtpConfig;
  /**
   * The consent gate's return URL, kept on EVERY client's redirect list.
   *
   * Set once at startup rather than passed to the constructor because the
   * gateway's own public URL is optional configuration: a stack with
   * AUTH_GATEWAY_PUBLIC_URL unset has no gate, and this stays undefined.
   */
  private consentReturnUri?: string;
  /**
   * Does the stack's consent gate actually collect the platform terms on the
   * realms this adapter writes?
   *
   * A CONSTRUCTOR value, not a setter like `consentReturnUri`: the very first
   * thing the gateway does with this adapter is converge the shared realm, and
   * that is already a decision about which mechanism owns the terms. A value
   * set later would arrive after the realm had been written.
   *
   * False is the safe default in every sense — an adapter nobody told will
   * leave Keycloak's own step ON rather than switch it off on a realm the gate
   * never reaches. See `ensureTermsRequiredAction`.
   */
  private readonly gateOwnsPlatformTerms: boolean;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly themeName: string;
  private readonly mcpTrustedHosts: string[];
  private readonly mcpMaxClients: number;
  private readonly cimdClients: CimdClients;
  /** The last write to each account and how many are not done, while there are any; see `inTurn`. */
  private readonly userWrites = new Map<string, { last: Promise<void>; open: number }>();
  /** Which of the installed themes `themeName` resolved to, remembered a minute. */
  private themeCache?: { at: number; name: string | undefined };

  constructor(
    baseUrl: string,
    adminUser: string | undefined,
    adminPassword: string | undefined,
    logger: Logger,
    sharedRealmName?: string,
    sharedRealmDisplayName?: string,
    svcClientId?: string,
    svcClientSecret?: string,
    smtp?: KeycloakSmtpConfig,
    gateOwnsPlatformTerms?: boolean,
    options: KeycloakAdapterOptions = {},
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.adminUser = adminUser;
    this.adminPassword = adminPassword;
    this.logger = logger;
    this.sharedRealmName = sharedRealmName;
    this.sharedRealmDisplayName = sharedRealmDisplayName ?? 'SaaS Stack';
    this.svcClientId = svcClientId;
    this.svcClientSecret = svcClientSecret;
    this.smtp = smtp;
    this.gateOwnsPlatformTerms = gateOwnsPlatformTerms ?? false;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.themeName = options.themeName ?? 'saas-stack';
    this.mcpTrustedHosts = options.mcpTrustedHosts ?? [];
    this.mcpMaxClients = options.mcpMaxClients ?? MCP_DCR_DEFAULT_MAX_CLIENTS;
    this.cimdClients = options.cimdClients ?? { enabled: false, ids: new Set(), hosts: [] };
  }

  /**
   * Tell the adapter where the consent gate hands sign-ins back.
   *
   * Every client this adapter writes a redirect list for keeps it, because the
   * two places that write one -- creating a client and converging an existing
   * one from an app's declaration -- would otherwise silently drop it and
   * leave that app's sign-ins ungated until the next gateway boot.
   */
  setConsentReturnUri(uri: string | undefined): void {
    this.consentReturnUri = uri;
  }

  /** The declared redirect URIs, plus the gate's own return URL. */
  private withConsentReturnUri(uris: string[]): string[] {
    if (!this.consentReturnUri || uris.includes(this.consentReturnUri)) return uris;
    return [...uris, this.consentReturnUri];
  }

  /**
   * A partial update of a realm: what is not named stays, except for the
   * lifetime of device codes, which Keycloak puts back to its default unless
   * it is named (`DefaultExportImportManager.updateRealm`).
   */
  private updateRealm(realm: string, fields: Record<string, unknown>): Promise<Response> {
    return this.adminRequest('PUT', adminPath`/admin/realms/${realm}`, {
      oauth2DeviceCodeLifespan: REALM_DEVICE_CODE_SECONDS,
      ...fields,
    });
  }

  /**
   * Fill in the realm's SMTP settings when it has none.
   *
   * Deliberately fill-in-only. The admin portal has a form for these, and an
   * operator who has used it must not have their settings reverted every time
   * the gateway converges a realm. A realm that already names a host is left
   * exactly as it is.
   */
  private async ensureRealmSmtp(realm: string): Promise<void> {
    if (!this.smtp?.host || !this.smtp.from) return;

    try {
      const res = await this.adminRequest('GET', adminPath`/admin/realms/${realm}`);
      if (!res.ok) {
        this.logger.warn({ realm, status: res.status }, 'Could not read the realm to check its SMTP settings');
        return;
      }
      const realmData = (await res.json()) as { smtpServer?: Record<string, string> };
      if (realmData.smtpServer?.host) {
        this.logger.debug({ realm }, 'Realm already has SMTP configured; leaving it alone');
        return;
      }

      const update = await this.updateRealm(realm, { smtpServer: smtpServerMap(this.smtp) });
      if (update.ok) {
        this.logger.info({ realm, host: this.smtp.host }, 'Configured the realm SMTP relay');
      } else {
        this.logger.warn({ realm, status: update.status }, 'Failed to configure the realm SMTP relay');
      }
    } catch (err) {
      // Never fatal: a realm without mail is worse than one without mail AND
      // without a tenant.
      this.logger.warn({ err, realm }, 'Could not configure the realm SMTP relay');
    }
  }

  /**
   * The realm settings this service OWNS, and converges on every boot.
   *
   * Ownership is the point. Both this service and the admin portal used to
   * write realm settings with different field sets, so whichever container
   * happened to start first decided the fields the other one omitted — and
   * the fields the portal omitted included `accountTheme` and, on an existing
   * realm, `emailTheme`. The portal no longer writes any of these; it is an
   * optional operator UI, and the mandatory service is the one that has to
   * guarantee a realm a user can actually use.
   *
   * What is here is everything that follows from HOW THE STACK IS BUILT: the
   * three themes, because the stack ships them; the reset-password flow,
   * because `login.ftl` renders the "forgot password" link under
   * `realm.resetPasswordAllowed` and without it a user who forgets a password
   * has no way back in; the brute-force and session limits, because they are
   * the product's security posture rather than a preference.
   *
   * What is deliberately NOT here is everything an operator decides:
   * `registrationAllowed`, `verifyEmail` and `smtpServer` all have a control
   * in the admin portal, and converging them would silently revert a setting
   * an operator had just made — the exact failure this method exists to end.
   */
  private async ownedRealmSettings(): Promise<Record<string, unknown>> {
    const theme = await this.installedThemeName();
    return {
      displayName: this.sharedRealmDisplayName,
      displayNameHtml: this.sharedRealmDisplayName,
      // Everything the customer sees from the auth provider looks like one
      // product: the sign-in screen, the mail it sends, and the account
      // console it hands them afterwards. Written only when this Keycloak
      // actually has the theme — see installedThemeName().
      ...(theme ? { loginTheme: theme, emailTheme: theme, accountTheme: theme } : {}),
      resetPasswordAllowed: true,
      // The login page, the mail and the account console in the visitor's
      // language: Keycloak takes the app's `ui_locales`, then the browser's
      // Accept-Language, and falls back to English. Left off, it ignored both
      // and every page was English for every app, although the theme ships
      // all of these bundles (until 2026-10-25).
      internationalizationEnabled: true,
      supportedLocales: [...LOGIN_LOCALES],
      defaultLocale: 'en',
      // Sign-up asks for an e-mail address and a password, nothing else: the
      // address IS the username. Without this the registration form demanded
      // a separate username field, and a person who typed one could not tell
      // which of the two the login form wanted. Sign-in by e-mail stays on,
      // and an address can belong to one account only.
      registrationEmailAsUsername: true,
      loginWithEmailAllowed: true,
      duplicateEmailsAllowed: false,
      // Token lifetimes: how long a token this stack minted stays valid is
      // the product's, not a preference.
      accessTokenLifespan: 300,
      accessTokenLifespanForImplicitFlow: 900,
      // How long the link in a verification or password-reset mail works.
      // Keycloak's five minutes ran out while people looked in the wrong
      // mailbox or waited for a slow delivery (2026-10-25).
      actionTokenGeneratedByUserLifespan: 1800,
      oauth2DeviceCodeLifespan: REALM_DEVICE_CODE_SECONDS,
      // NOT here, deliberately: the brute-force limits and the SSO session
      // lifetimes used to be converged on every boot, and they are now the
      // operator's, set from the admin portal's sign-in policy card through
      // /internal/realm/policy. Converging them would revert that setting
      // on the next restart -- the exact failure this method exists to end.
      // They are the realm's INITIAL values instead (initialSecurityDefaults).
    };
  }

  /**
   * What a realm starts life with, and nothing more: the brute-force
   * detection and the session lifetimes an operator has not yet had an
   * opinion about. Written on creation only; from then on they are the
   * operator's (docs/authentication.md, "Operator pages and policy"), read and written through the sign-in policy.
   */
  private initialSecurityDefaults(): Record<string, unknown> {
    return {
      bruteForceProtected: true,
      permanentLockout: false,
      maxFailureWaitSeconds: 900,
      minimumQuickLoginWaitSeconds: 60,
      waitIncrementSeconds: 60,
      quickLoginCheckMilliSeconds: 1000,
      maxDeltaTimeSeconds: 43200,
      failureFactor: 5,
      ssoSessionIdleTimeout: 1800,
      ssoSessionMaxLifespan: 36000,
    };
  }

  // ── The operator's sign-in policy ─────────────────────────────

  /**
   * The realm's password policy, second-factor rule, lockout rule and
   * session lifetimes, read from the three places Keycloak keeps them.
   */
  async getRealmPolicy(tenantId: string): Promise<RealmPolicy> {
    const realm = this.getRealmName(tenantId);
    const res = await this.adminRequest('GET', adminPath`/admin/realms/${realm}`);
    const rep = await this.handleResponse<RealmPolicyFields>(res, 'Tenant', tenantId);
    const mfa = await this.readMfa(realm, rep.browserFlow ?? 'browser');
    return policyFromRealm(rep, mfa);
  }

  /**
   * Apply the blocks that were sent. The realm PUT is partial by Keycloak's
   * own semantics, so a block the caller left out is not so much as
   * mentioned; the second-factor rule is three writes (the OTP sub-flow, the
   * OTP form, the CONFIGURE_TOTP action) and is read back afterwards, so the
   * answer is what is there, not what was asked for.
   */
  async setRealmPolicy(tenantId: string, update: RealmPolicyUpdate): Promise<RealmPolicy> {
    const realm = this.getRealmName(tenantId);
    const before = await this.adminRequest('GET', adminPath`/admin/realms/${realm}`);
    const rep = await this.handleResponse<RealmPolicyFields>(before, 'Tenant', tenantId);

    const patch = realmPatchFor(rep, update);
    if (Object.keys(patch).length > 0) {
      const res = await this.updateRealm(realm, patch);
      await this.handleResponse<void>(res, 'Tenant', tenantId);
      this.logger.info({ realm, fields: Object.keys(patch) }, 'Sign-in policy written to the realm');
    }
    if (update.mfa) {
      await this.writeMfa(realm, rep.browserFlow ?? 'browser', update.mfa);
    }
    return this.getRealmPolicy(tenantId);
  }

  private async flowExecutions(realm: string, flowAlias: string): Promise<FlowExecution[]> {
    const res = await this.adminRequest('GET', adminPath`/admin/realms/${realm}/authentication/flows/${flowAlias}/executions`);
    return this.handleResponse<FlowExecution[]>(res, 'AuthenticationFlow', flowAlias);
  }

  private async requiredAction(realm: string, alias: string): Promise<Record<string, unknown> & RequiredActionState> {
    const res = await this.adminRequest('GET', adminPath`/admin/realms/${realm}/authentication/required-actions/${alias}`);
    return this.handleResponse<Record<string, unknown> & RequiredActionState>(res, 'RequiredAction', alias);
  }

  private async readMfa(realm: string, flowAlias: string): Promise<MfaRequirement> {
    const [executions, action] = await Promise.all([
      this.flowExecutions(realm, flowAlias),
      this.requiredAction(realm, 'CONFIGURE_TOTP'),
    ]);
    const otp = otpExecutionsOf(executions);
    if (!otp) {
      // A browser flow with no OTP form in it: somebody rebuilt the flow by
      // hand. Nothing can be asked, so nothing is.
      this.logger.warn({ realm, flowAlias }, 'The browser flow has no OTP form; the second-factor rule reads as off');
      return 'off';
    }
    return mfaFromFlow(otp.subflow.requirement, otp.otpForm.requirement, action);
  }

  private async writeMfa(realm: string, flowAlias: string, mode: MfaRequirement): Promise<void> {
    const wanted = mfaRequirements(mode);
    const executions = await this.flowExecutions(realm, flowAlias);
    const otp = otpExecutionsOf(executions);
    if (!otp) {
      throw new ValidationError(
        `The realm's browser flow '${flowAlias}' has no OTP form, so a second-factor rule cannot be applied to it`,
      );
    }
    const path = adminPath`/admin/realms/${realm}/authentication/flows/${flowAlias}/executions`;
    for (const [execution, requirement] of [
      [otp.subflow, wanted.subflow],
      [otp.otpForm, wanted.otpForm],
    ] as const) {
      if (execution.requirement === requirement) continue;
      const res = await this.adminRequest('PUT', path, { ...execution, requirement });
      await this.handleResponse<void>(res, 'AuthenticationFlow', flowAlias);
    }

    const action = await this.requiredAction(realm, 'CONFIGURE_TOTP');
    if (action.enabled !== wanted.action.enabled || action.defaultAction !== wanted.action.defaultAction) {
      const res = await this.adminRequest('PUT', adminPath`/admin/realms/${realm}/authentication/required-actions/CONFIGURE_TOTP`, {
        ...action,
        enabled: wanted.action.enabled,
        defaultAction: wanted.action.defaultAction,
      });
      await this.handleResponse<void>(res, 'RequiredAction', 'CONFIGURE_TOTP');
    }
    this.logger.info({ realm, flowAlias, mfa: mode, ...wanted }, 'Second-factor rule written to the browser flow');
  }

  /**
   * Apply the owned settings to a realm that already exists.
   *
   * Keycloak's realm PUT is a partial update, so a body carrying only these
   * fields leaves the operator's settings — and Keycloak's own defaults for
   * everything nobody has an opinion about — exactly as they were.
   *
   * Never fatal. A realm with a stale theme is worse than one with a fresh
   * theme, but it is very much better than a gateway that refuses to start.
   */
  private async ensureRealmSettings(realm: string): Promise<void> {
    try {
      const res = await this.updateRealm(realm, await this.ownedRealmSettings());
      if (res.ok) {
        this.logger.info({ realm }, 'Realm settings converged (themes, locales, reset-password, sign-up, token lifetimes)');
      } else {
        this.logger.warn(
          { realm, status: res.status },
          'Failed to converge realm settings; the account console may be unthemed and password reset may be unavailable',
        );
      }
    } catch (err) {
      this.logger.warn({ err, realm }, 'Could not converge realm settings');
    }
  }

  /**
   * Converge the shared realm at startup.
   *
   * Before this existed the shared realm was only ever touched when an app
   * was registered, so a stack that was already carrying its apps never
   * re-applied anything — a theme added in a later release reached a running
   * deployment only if somebody happened to register a new app.
   *
   * Idempotent: creates the realm if it is missing, converges it if it is
   * not. No-op outside shared-realm mode, where each tenant gets its own
   * realm at registration time and there is no single realm to converge.
   */
  async ensureSharedRealm(): Promise<void> {
    if (!this.sharedRealmName) return;
    await this.createTenant({
      tenantId: this.sharedRealmName,
      displayName: this.sharedRealmDisplayName,
      // The INITIAL value for a realm that does not exist yet, and nothing
      // more: `registrationAllowed` is an operator setting from here on and
      // is not in the converged set above. Open is the historical default —
      // the admin portal created the realm this way — and a stack whose users
      // cannot sign up is a stack with no users.
      registrationEnabled: true,
    });
  }

  private getRealmName(tenantId: string): string {
    return this.sharedRealmName ?? tenantId;
  }

  /**
   * The theme the realm is to be converged to, or undefined when this
   * Keycloak does not ship it.
   *
   * `/admin/serverinfo` lists the installed themes. Writing a name Keycloak
   * does not have is accepted with a 204 and renders every login, mail and
   * account page from Keycloak's built-in theme instead — for every app at
   * once — so a missing theme is logged at `error` and the realm's current
   * theme is left as it is. Remembered for a minute: themes change with a
   * Keycloak image, not between two admin calls.
   */
  private async installedThemeName(): Promise<string | undefined> {
    if (this.themeCache && Date.now() - this.themeCache.at < 60_000) return this.themeCache.name;
    let name: string | undefined;
    try {
      const res = await this.adminRequest('GET', adminPath`/admin/serverinfo`);
      if (res.ok) {
        const info = (await res.json()) as { themes?: Record<string, Array<{ name: string }>> };
        const installed = new Set((info.themes?.login ?? []).map((t) => t.name));
        if (installed.has(this.themeName)) {
          name = this.themeName;
        } else {
          this.logger.error(
            { theme: this.themeName, installed: [...installed] },
            'KEYCLOAK_THEME names a theme this Keycloak does not ship; the realm keeps the theme it has',
          );
        }
      } else {
        this.logger.warn({ status: res.status }, 'Could not read the installed Keycloak themes; leaving the realm theme as it is');
      }
    } catch (err) {
      this.logger.warn({ err }, 'Could not read the installed Keycloak themes; leaving the realm theme as it is');
    }
    this.themeCache = { at: Date.now(), name };
    return name;
  }

  // ── The app's view of a user ──────────────────────────────────
  //
  // In shared-realm mode one Keycloak user is every app's user, and the
  // attribute map on that user is one flat namespace. Left flat, app A's
  // listing showed app B's `app_access_b` marker and whatever B stored —
  // which products a person uses, and B's own data about them — and A could
  // overwrite B's values by name (audit F-13). So the map is partitioned:
  //
  //   app_access_<app>   membership, written by the stack and never by a client
  //   <app>.<key>        what <app> stored, visible to <app> alone
  //
  // An app sees its own marker and its own keys with the prefix removed, and
  // what it writes lands under its prefix. The REALM-WIDE view — the cross-app
  // directory and the OIDC flow, which address the realm by its own name
  // rather than by an app id — sees the map exactly as stored. With a realm
  // per tenant the realm is the partition and nothing is prefixed.

  /** The attribute prefix of an app's view, or null for the realm-wide view. */
  private appNamespace(tenantId: string): string | null {
    if (!this.sharedRealmName || tenantId === this.sharedRealmName) return null;
    return `${tenantId}.`;
  }

  /** The stored map as the caller is allowed to see it. */
  private presentAttributes(
    tenantId: string,
    raw: Record<string, string | string[]> | undefined,
  ): Record<string, string> {
    const ns = this.appNamespace(tenantId);
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw ?? {})) {
      const first = Array.isArray(value) ? value[0] ?? '' : value;
      if (ns === null) {
        out[key] = first;
      } else if (key === `${APP_ACCESS_PREFIX}${tenantId}`) {
        out[key] = first;
      } else if (key.startsWith(ns)) {
        out[key.slice(ns.length)] = first;
      }
    }
    return out;
  }

  /**
   * Incoming attributes as they are stored: under the caller's prefix, and
   * never a membership marker — a client that sends `app_access_<other>`
   * would otherwise plant the user into another app (audit F-01).
   */
  private storedAttributes(
    tenantId: string,
    incoming: Record<string, string | string[]>,
  ): Record<string, string[]> {
    const ns = this.appNamespace(tenantId);
    const out: Record<string, string[]> = {};
    for (const [key, value] of Object.entries(incoming)) {
      if (ns !== null && key.startsWith(APP_ACCESS_PREFIX)) {
        this.logger.warn(
          { tenantId, key },
          'Dropped a client-supplied app_access_* attribute; membership is stamped by the stack, never by a client',
        );
        continue;
      }
      out[ns === null ? key : `${ns}${key}`] = Array.isArray(value) ? value : [value];
    }
    return out;
  }

  // ── Token Management ──────────────────────────────────────────

  private async getAdminToken(): Promise<string> {
    if (this.adminToken && Date.now() < this.adminToken.expiresAt - 10_000) {
      return this.adminToken.accessToken;
    }

    // Runtime auth is the dedicated service account and nothing else. The
    // bootstrap admin's password is used once, to provision that account
    // (ensureServiceAccount), and is never sent per request: a gateway that
    // fell back to `admin-cli` with the master password on every call would
    // be the H-5 finding all over again, one missing variable away.
    if (!this.svcClientId || !this.svcClientSecret) {
      throw new ProviderError(
        'keycloak',
        'KEYCLOAK_SVC_CLIENT_ID and KEYCLOAK_SVC_CLIENT_SECRET are required at runtime; the bootstrap admin is for provisioning only',
      );
    }
    return this.fetchAdminToken(new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: this.svcClientId,
      client_secret: this.svcClientSecret,
    }));
  }

  private async fetchAdminToken(body: URLSearchParams): Promise<string> {
    this.logger.debug({ grant: body.get('grant_type') }, 'Fetching Keycloak admin token');
    const url = `${this.baseUrl}/realms/master/protocol/openid-connect/token`;
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(ADMIN_REQUEST_TIMEOUT_MS),
    });

    if (!res.ok) {
      const text = await res.text();
      this.logger.error({ status: res.status, body: text.slice(0, 500) }, 'Keycloak refused the admin token request');
      throw new AdminTokenRefused(res.status);
    }

    const data = (await res.json()) as { access_token: string; expires_in: number };
    this.adminToken = {
      accessToken: data.access_token,
      expiresAt: Date.now() + data.expires_in * 1000,
    };
    return this.adminToken.accessToken;
  }

  /**
   * Throw away the cached admin token, because a realm was just created.
   *
   * KEYCLOAK GRANTS REALM ADMINISTRATION THROUGH ROLES THAT DO NOT EXIST UNTIL
   * THE REALM DOES. Creating `foo` creates a `foo-realm` client in master with
   * `manage-realm`, `manage-clients` and the rest, and composes them into the
   * master `admin` role. A token minted BEFORE that carries none of them, and
   * this adapter caches its token for the lifetime of the process.
   *
   * So every call that configured a realm the same process had just created
   * answered `403 Forbidden`: the required actions, `delete_account`, and the
   * app's own OIDC client -- which is the one that throws, so
   * `POST /internal/tenants` failed outright and rolled the registration back.
   * It went unseen because the ONE realm the default deployment creates is the
   * shared realm, and by the time anybody looks it already exists, so the
   * convergence path runs on a token minted after it.
   *
   * The fix is a single line and it belongs here rather than in a retry: the
   * token is stale in a way we can KNOW, at the exact moment it becomes stale.
   */
  private invalidateAdminTokenAfterRealmCreate(realmName: string): void {
    this.adminToken = null;
    this.logger.debug(
      { realm: realmName },
      'Discarded the cached admin token: a new realm grants permissions the old token predates',
    );
  }

  /**
   * Ensure a dedicated admin service-account client exists in the master realm
   * (with the configured secret + admin role) so the stack's services can use
   * client-credentials instead of the master admin user's password. Provisions
   * using the bootstrap admin; idempotent; no-op if the service account isn't
   * configured or no bootstrap admin is available.
   *
   * A password Keycloak has refused is not tried again while that Keycloak is
   * up: this is called whenever the realm cannot be checked, twice a minute,
   * and a master realm with brute-force detection would lock the account.
   */
  async ensureServiceAccount(): Promise<void> {
    if (!this.svcClientId || !this.svcClientSecret) return;
    if (!this.adminUser || !this.adminPassword) return; // can't provision; assume it exists
    if (this.bootstrapAdminRefused) return;

    // Wait for Keycloak to become reachable (it may still be starting), then provision.
    let token: string | null = null;
    for (let attempt = 0; attempt < 30; attempt++) {
      try {
        token = await this.fetchAdminToken(new URLSearchParams({
          grant_type: 'password',
          client_id: 'admin-cli',
          username: this.adminUser,
          password: this.adminPassword,
        }));
        break;
      } catch (err) {
        // The answer to a wrong password does not change; a Keycloak that is
        // still starting answers 503, or nothing.
        if (err instanceof AdminTokenRefused && (err.status === 400 || err.status === 401)) {
          this.bootstrapAdminRefused = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
    }
    if (!token) {
      this.logger.warn('No bootstrap administrator to provision the service account with; using it as it is');
      return;
    }

    try {
      const h = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
      const base = `${this.baseUrl}/admin/realms/master`;

      const findRes = await this.fetchImpl(`${base}/clients?clientId=${encodeURIComponent(this.svcClientId)}`, { headers: h });
      const existing = (await findRes.json()) as Array<{ id: string }>;

      let clientUuid: string;
      if (existing.length > 0) {
        clientUuid = existing[0].id;
        await this.fetchImpl(`${base}/clients/${clientUuid}`, {
          method: 'PUT',
          headers: h,
          body: JSON.stringify({
            ...existing[0],
            secret: this.svcClientSecret,
            serviceAccountsEnabled: true,
            publicClient: false,
            standardFlowEnabled: false,
            directAccessGrantsEnabled: false,
            clientAuthenticatorType: 'client-secret',
          }),
        });
      } else {
        const createRes = await this.fetchImpl(`${base}/clients`, {
          method: 'POST',
          headers: h,
          body: JSON.stringify({
            clientId: this.svcClientId,
            secret: this.svcClientSecret,
            serviceAccountsEnabled: true,
            publicClient: false,
            standardFlowEnabled: false,
            directAccessGrantsEnabled: false,
            clientAuthenticatorType: 'client-secret',
          }),
        });
        if (!createRes.ok && createRes.status !== 201) {
          this.logger.warn({ status: createRes.status }, 'Failed to create service-account client');
          return;
        }
        const reFind = await this.fetchImpl(`${base}/clients?clientId=${encodeURIComponent(this.svcClientId)}`, { headers: h });
        clientUuid = ((await reFind.json()) as Array<{ id: string }>)[0].id;
      }

      // Grant the master 'admin' realm role to the client's service-account user.
      const saRes = await this.fetchImpl(`${base}/clients/${clientUuid}/service-account-user`, { headers: h });
      const saUser = (await saRes.json()) as { id: string };
      const roleRes = await this.fetchImpl(`${base}/roles/admin`, { headers: h });
      const adminRole = await roleRes.json();
      await this.fetchImpl(`${base}/users/${saUser.id}/role-mappings/realm`, {
        method: 'POST',
        headers: h,
        body: JSON.stringify([adminRole]),
      });

      await this.ensureAdminApiScope(base, h, clientUuid);

      this.adminToken = null; // force subsequent calls to use the service account
      this.logger.info({ clientId: this.svcClientId }, 'Ensured Keycloak admin service account');
    } catch (err) {
      this.logger.warn({ err }, 'Could not ensure Keycloak service account; continuing with available credentials');
    }
  }

  /**
   * Give the service account the `kc-admin-api` client scope, when this
   * Keycloak has one.
   *
   * FROM KEYCLOAK 26.8.2 ON, EVERY ADMIN CALL WITHOUT IT IS A 401. The gateway
   * and the admin portal both authenticate as this one client, so upgrading
   * Keycloak without this step takes every registration, the consent gate's
   * Keycloak half, the directory and the sign-in policy down at once. It runs
   * on the bootstrap admin's `admin-cli` token, which the upgrade itself gives
   * the scope. Keycloaks before 26.8.2 have no such scope, and there is
   * nothing to do. Adding a default scope the client already has is a no-op.
   */
  private async ensureAdminApiScope(
    base: string,
    headers: Record<string, string>,
    clientUuid: string,
  ): Promise<void> {
    const res = await this.fetchImpl(`${base}/client-scopes`, { headers });
    if (!res.ok) {
      this.logger.warn({ status: res.status }, 'Could not list the master realm\'s client scopes; kc-admin-api not checked');
      return;
    }
    const scope = ((await res.json()) as Array<{ id: string; name: string }>)
      .find((s) => s.name === ADMIN_API_CLIENT_SCOPE);
    if (!scope) return;

    const put = await this.fetchImpl(`${base}/clients/${clientUuid}/default-client-scopes/${scope.id}`, {
      method: 'PUT',
      headers,
    });
    if (!put.ok) {
      this.logger.error(
        { status: put.status, clientId: this.svcClientId },
        'Could not give the service account the kc-admin-api scope; Keycloak will refuse every admin call with 401',
      );
    }
  }

  // ── HTTP Helpers ──────────────────────────────────────────────

  /** How many admin calls Keycloak has answered with an error of its own (5xx), or not at all. */
  private serverErrors = 0;

  /**
   * What `work` answers, but false when Keycloak met one of its calls with a
   * 5xx or with nothing. Many steps of the realm's set-up only warn about an answer they
   * cannot use and go on, which is right for a refusal: it would be the same
   * the next time. A Keycloak that is starting or overloaded gives another
   * answer later, so whoever runs the set-up has to know that it is not done.
   */
  async withoutServerErrors(work: () => Promise<boolean>): Promise<boolean> {
    const before = this.serverErrors;
    const done = await work();
    return done && this.serverErrors === before;
  }

  private async adminRequest(
    method: string,
    path: AdminPath,
    body?: unknown,
    retried = false,
  ): Promise<Response> {
    const token = await this.getAdminToken();
    const url = `${this.baseUrl}${path.value}`;

    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
    };

    let payload: string | undefined;
    if (body instanceof PlainText) {
      headers['Content-Type'] = 'text/plain; charset=utf-8';
      payload = body.text;
    } else if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }

    const res = await this.fetchImpl(url, {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(ADMIN_REQUEST_TIMEOUT_MS),
    }).catch((err: unknown) => {
      this.serverErrors += 1;
      throw err;
    });

    // A cached token that Keycloak no longer accepts — Keycloak restarted, or
    // the service account's secret was rotated by another replica's
    // ensureServiceAccount — is discarded and the call made once more with a
    // fresh one. Once: a second 401 is a real refusal.
    if (res.status === 401 && !retried) {
      this.logger.info({ path: path.value }, 'Keycloak refused the cached admin token; minting a fresh one');
      this.adminToken = null;
      return this.adminRequest(method, path, body, true);
    }

    if (res.status >= 500) this.serverErrors += 1;
    return res;
  }

  private async handleResponse<T>(res: Response, resourceName?: string, resourceId?: string): Promise<T> {
    if (res.ok) {
      if (res.status === 204) {
        return undefined as T;
      }
      const text = await res.text();
      if (!text) {
        return undefined as T;
      }
      return JSON.parse(text) as T;
    }

    let errorBody: string;
    try {
      errorBody = await res.text();
    } catch {
      errorBody = '';
    }

    // The body is for the log; a caller gets Keycloak's short reason when
    // there is one and a generic sentence otherwise (audit F-26).
    const detail = keycloakErrorDetail(errorBody);
    this.logger.warn(
      { status: res.status, url: res.url, body: errorBody.slice(0, 500) },
      'Keycloak admin call failed',
    );

    if (res.status === 404 && resourceName && resourceId) {
      throw new NotFoundError(resourceName, resourceId);
    }

    if (res.status === 409) {
      throw new ConflictError(`${resourceName ?? 'Resource'} already exists${detail ? `: ${detail}` : ''}`);
    }

    if (res.status === 400) {
      throw new ValidationError(`The auth provider rejected the request${detail ? `: ${detail}` : ''}`);
    }

    throw new ProviderError('keycloak', `Keycloak answered ${res.status}`, res.status >= 500 ? 502 : res.status);
  }

  // ── Tenant (Realm) Operations ─────────────────────────────────

  async createTenant(config: TenantConfig): Promise<TenantResult> {
    this.logger.info({ tenantId: config.tenantId }, 'Creating tenant (realm)');

    if (this.sharedRealmName) {
      // Shared realm mode: ensure the shared realm exists (idempotent)
      const realmPayload: Record<string, unknown> = {
        id: this.sharedRealmName,
        realm: this.sharedRealmName,
        enabled: true,
        // An operator setting from the moment the realm exists — see
        // ownedRealmSettings(). This is only the value it starts life with.
        registrationAllowed: config.registrationEnabled ?? false,
        ...this.initialSecurityDefaults(),
        ...(await this.ownedRealmSettings()),
      };

      if (this.smtp?.host) {
        realmPayload.smtpServer = smtpServerMap(this.smtp);
      }

      const res = await this.adminRequest('POST', adminPath`/admin/realms`, realmPayload);
      if (res.status === 409) {
        this.logger.info({ realm: this.sharedRealmName }, 'Shared realm already exists');
        // An existing realm predates a setting, or predates a theme this
        // release ships. Converge the settings this service owns; the
        // operator's own — registration, email verification, the relay — are
        // left exactly as they are.
        await this.ensureRealmSettings(this.sharedRealmName);
        await this.ensureRealmSmtp(this.sharedRealmName);
      } else {
        await this.handleResponse<void>(res, 'Tenant', this.sharedRealmName);
        this.invalidateAdminTokenAfterRealmCreate(this.sharedRealmName);
        this.logger.info({ realm: this.sharedRealmName }, 'Shared realm created');
      }

      // Required actions live outside the realm payload and are idempotent
      // PUTs of their own, so they run on both paths rather than only on
      // creation — a realm created by an older release has neither.
      await this.ensureTermsRequiredAction(this.sharedRealmName);
      await this.disableDeleteAccount(this.sharedRealmName);
      await this.ensureNoBrokerReviewProfile(this.sharedRealmName);
      await this.ensureMicrosoftEmailsProven(this.sharedRealmName);

      return {
        tenantId: config.tenantId,
        displayName: config.displayName,
        enabled: true,
      };
    }

    const realmPayload: Record<string, unknown> = {
      id: config.tenantId,
      realm: config.tenantId,
      displayName: config.displayName,
      enabled: true,
      registrationAllowed: config.registrationEnabled ?? false,
      ...this.initialSecurityDefaults(),
      accessTokenLifespan: 300,
      oauth2DeviceCodeLifespan: REALM_DEVICE_CODE_SECONDS,
      accessTokenLifespanForImplicitFlow: 900,
    };

    if (config.theme) {
      realmPayload.attributes = this.themeToAttributes(config.theme);
    }

    const res = await this.adminRequest('POST', adminPath`/admin/realms`, realmPayload);
    await this.handleResponse<void>(res, 'Tenant', config.tenantId);
    this.invalidateAdminTokenAfterRealmCreate(config.tenantId);

    // Whichever mechanism actually collects the platform terms here. A
    // per-tenant realm gets Keycloak's own step, because the stack's consent
    // gate is only constructed in shared-realm mode and so never sees this
    // realm's sign-ins. See ensureTermsRequiredAction and docs/authentication.md, "Versioned consent".
    await this.ensureTermsRequiredAction(config.tenantId);
    await this.disableDeleteAccount(config.tenantId);

    return {
      tenantId: config.tenantId,
      displayName: config.displayName,
      enabled: true,
    };
  }

  async deleteTenant(tenantId: string): Promise<void> {
    this.logger.info({ tenantId }, 'Deleting tenant (realm)');

    if (this.sharedRealmName) {
      // Shared realm mode: delete the app's OIDC client instead of the realm
      const clientId = `${tenantId}-app`;
      await this.deleteClient(this.sharedRealmName, clientId);
      return;
    }

    const res = await this.adminRequest('DELETE', adminPath`/admin/realms/${this.getRealmName(tenantId)}`);
    await this.handleResponse<void>(res, 'Tenant', tenantId);
  }

  // ── User Operations ───────────────────────────────────────────

  async createUser(tenantId: string, user: CreateUserInput): Promise<UserResult> {
    // The address is personal data and stays out of the log; the id that
    // comes back is what an operator greps for (audit F-17).
    this.logger.info({ tenantId }, 'Creating user');

    const attributes = this.storedAttributes(tenantId, user.attributes ?? {});
    // In shared-realm mode, mark the new user as a member of the creating app so
    // per-app ownership checks (and user listings) recognise it. This is the
    // ONLY way a marker is written on creation: whatever the client sent
    // under that name was dropped by storedAttributes().
    if (this.sharedRealmName) {
      attributes[`${APP_ACCESS_PREFIX}${tenantId}`] = ['1'];
    }

    const kcUser: Record<string, unknown> = {
      username: user.email,
      email: user.email,
      firstName: user.firstName ?? '',
      lastName: user.lastName ?? '',
      emailVerified: user.emailVerified ?? false,
      enabled: user.enabled ?? true,
      attributes,
    };

    if (user.password) {
      kcUser.credentials = [
        {
          type: 'password',
          value: user.password,
          temporary: false,
        },
      ];
    }

    const res = await this.adminRequest('POST', adminPath`/admin/realms/${this.getRealmName(tenantId)}/users`, kcUser);

    if (res.status === 201) {
      const locationHeader = res.headers.get('location');
      if (locationHeader) {
        const userId = locationHeader.split('/').pop()!;
        this.logger.info({ tenantId, userId }, 'User created');
        return this.getUser(tenantId, userId);
      }
    }

    await this.handleResponse<void>(res, 'User', user.email);

    // Fallback: look up the user by email
    const created = await this.getUserByEmail(tenantId, user.email);
    if (!created) {
      throw new ProviderError('keycloak', 'User created but could not be retrieved');
    }
    return created;
  }

  async getUser(tenantId: string, userId: string): Promise<UserResult> {
    const res = await this.adminRequest('GET', adminPath`/admin/realms/${this.getRealmName(tenantId)}/users/${userId}`);
    const kcUser = await this.handleResponse<KeycloakUser>(res, 'User', userId);
    return this.mapUser(kcUser, tenantId);
  }

  async getUserByEmail(tenantId: string, email: string): Promise<UserResult | null> {
    const res = await this.adminRequest(
      'GET',
      adminPath`/admin/realms/${this.getRealmName(tenantId)}/users?email=${email}&exact=true`,
    );
    const users = await this.handleResponse<KeycloakUser[]>(res);

    if (!users || users.length === 0) {
      return null;
    }

    return this.mapUser(users[0], tenantId);
  }

  /**
   * Do `work` when everything ordered for the account before it is done.
   *
   * Keycloak takes the attribute map whole: adding a key means reading the map
   * and sending all of it back. Of two such writes at once, the later one puts
   * back what it read before the other, and a suspension that lands in between
   * would be gone again while the operator was told that it holds. The turns
   * are this process's; a deployment runs one gateway.
   *
   * While Keycloak hangs, each turn takes until its requests time out. So that
   * a suspension never stands behind a long row of them, more than
   * `MAX_OPEN_USER_WRITES` for one account are refused.
   */
  private async inTurn<T>(userId: string, work: () => Promise<T>): Promise<T> {
    const writes = this.userWrites.get(userId) ?? { last: Promise.resolve(), open: 0 };
    if (writes.open >= MAX_OPEN_USER_WRITES) {
      throw new AppError('Too many changes to this account are waiting for Keycloak; try again later', 503, 'SERVICE_UNAVAILABLE');
    }
    const result = writes.last.then(work);
    writes.last = result.then(() => undefined, () => undefined);
    writes.open += 1;
    this.userWrites.set(userId, writes);
    try {
      return await result;
    } finally {
      writes.open -= 1;
      if (writes.open === 0) this.userWrites.delete(userId);
    }
  }

  /** Read an account and write what follows from it, in the account's turn. */
  private async changeUser(
    realmName: string,
    userId: string,
    change: (current: KeycloakUser) => Partial<KeycloakUser>,
  ): Promise<KeycloakUser> {
    return this.inTurn(userId, async () => {
      const res = await this.adminRequest('GET', adminPath`/admin/realms/${realmName}/users/${userId}`);
      const current = await this.handleResponse<KeycloakUser>(res, 'User', userId);
      const changed = change(current);
      if (Object.keys(changed).length === 0) return current;

      // Only what changes: Keycloak leaves what the body does not name, so an
      // ordinary write can never bring back an `enabled` it read a moment ago.
      // With attributes in the body the name and the address count as part of
      // the map, and a missing one is cleared; so they go along.
      const { username, email, firstName, lastName } = current;
      const body = changed.attributes ? { username, email, firstName, lastName, ...changed } : changed;
      const put = await this.adminRequest('PUT', adminPath`/admin/realms/${realmName}/users/${userId}`, body);
      await this.handleResponse<void>(put, 'User', userId);
      return { ...current, ...changed };
    });
  }

  async updateUser(tenantId: string, userId: string, data: UpdateUserInput): Promise<UserResult> {
    this.logger.info({ tenantId, userId }, 'Updating user');

    const updated = await this.changeUser(this.getRealmName(tenantId), userId, (current) => {
      if (data.enabled === true && suspensionFromAttributes(current.attributes)) throw new UserSuspendedError('enable');
      const changed: Partial<KeycloakUser> = {};
      if (data.email !== undefined) {
        changed.email = data.email;
        // createUser sets username = email; keep that invariant on update so the
        // two never diverge (login-with-email realms would otherwise leave the old
        // address lingering as the username).
        changed.username = data.email;
      }
      if (data.firstName !== undefined) changed.firstName = data.firstName;
      if (data.lastName !== undefined) changed.lastName = data.lastName;
      if (data.emailVerified !== undefined) changed.emailVerified = data.emailVerified;
      if (data.enabled !== undefined) changed.enabled = data.enabled;
      if (data.attributes === undefined) return changed;

      // The caller's attributes REPLACE the caller's own — and nothing else.
      // In an app's view that is the app's namespace; every other app's keys
      // and every membership marker are carried over untouched. In the
      // realm-wide view the whole map is replaced, markers excepted, so an
      // operator's edit cannot strip a membership either.
      const ns = this.appNamespace(tenantId);
      const next: Record<string, string[]> = {};
      for (const [key, value] of Object.entries(current.attributes ?? {})) {
        const keep = ns === null ? key.startsWith(APP_ACCESS_PREFIX) : !key.startsWith(ns);
        if (keep) next[key] = Array.isArray(value) ? value : [value];
      }
      Object.assign(next, this.storedAttributes(tenantId, data.attributes));
      changed.attributes = next;
      return changed;
    });

    return this.mapUser(updated, tenantId);
  }

  async deleteUser(tenantId: string, userId: string, evenIfSuspended = false): Promise<void> {
    this.logger.info({ tenantId, userId }, 'Deleting user');
    const path = adminPath`/admin/realms/${this.getRealmName(tenantId)}/users/${userId}`;
    await this.inTurn(userId, async () => {
      if (!evenIfSuspended) {
        const current = await this.handleResponse<KeycloakUser>(await this.adminRequest('GET', path), 'User', userId);
        if (suspensionFromAttributes(current.attributes)) throw new UserSuspendedError('delete');
      }
      await this.handleResponse<void>(await this.adminRequest('DELETE', path), 'User', userId);
    });
  }

  /**
   * Take a user out of ONE app, leaving the identity for every other.
   *
   * What an app's DELETE means in shared-realm mode (audit F-02): the
   * Keycloak user is the person's account with every product on the stack,
   * and an app that could delete it could lock somebody out of products it
   * has nothing to do with. So the app's marker and the app's own attributes
   * go, and with them every session that only this app was holding and the
   * offline tokens issued to its client. A session another app shares
   * survives — Keycloak has no per-client sign-out for a live SSO session,
   * and ending it would sign the person out of the other app too.
   */
  async leaveApp(tenantId: string, userId: string): Promise<void> {
    const ns = this.appNamespace(tenantId);
    if (ns === null) {
      throw new ProviderError('keycloak', 'Leaving an app is a shared-realm operation; with a realm per tenant, delete the user');
    }
    this.logger.info({ tenantId, userId }, 'Removing a user from an app');

    const realm = this.getRealmName(tenantId);
    const marker = `${APP_ACCESS_PREFIX}${tenantId}`;
    await this.changeUser(realm, userId, (current) => {
      const kept: Record<string, string[]> = {};
      for (const [key, value] of Object.entries(current.attributes ?? {})) {
        if (key === marker || key.startsWith(ns)) continue;
        kept[key] = Array.isArray(value) ? value : [value];
      }
      return { attributes: kept };
    });

    await this.endAppSessions(realm, userId, `${tenantId}-app`);
  }

  /** End what one client holds on a user: its offline tokens, and any session nobody else shares. */
  private async endAppSessions(realm: string, userId: string, clientId: string): Promise<void> {
    // Revoking the consent takes the client's offline tokens with it. A 404
    // means there was nothing to revoke, which is the common case for a
    // confidential client that asks for no consent.
    const consent = await this.adminRequest(
      'DELETE',
      adminPath`/admin/realms/${realm}/users/${userId}/consents/${clientId}`,
    );
    if (!consent.ok && consent.status !== 404) {
      this.logger.warn({ realm, userId, clientId, status: consent.status }, 'Could not revoke the app client consent');
    }

    const res = await this.adminRequest('GET', adminPath`/admin/realms/${realm}/users/${userId}/sessions`);
    const sessions = await this.handleResponse<Array<{ id: string; clients?: Record<string, string> }>>(res);
    for (const session of sessions ?? []) {
      const others = Object.values(session.clients ?? {}).filter(
        (c) => c !== clientId && c !== SESSION_CHECK_CLIENT_ID,
      );
      if (others.length > 0) continue;
      const del = await this.adminRequest('DELETE', adminPath`/admin/realms/${realm}/sessions/${session.id}`);
      if (!del.ok && del.status !== 404) {
        this.logger.warn({ realm, userId, sessionId: session.id, status: del.status }, 'Could not end an app session');
      }
    }
  }

  async listUsers(tenantId: string, pagination: PaginationInput): Promise<PaginatedResult<UserResult>> {
    const first = (pagination.page - 1) * pagination.perPage;
    const params = new URLSearchParams({
      first: String(first),
      max: String(pagination.perPage),
    });

    if (pagination.email) params.set('email', pagination.email);
    if (pagination.enabled !== undefined) params.set('enabled', String(pagination.enabled));
    // In shared-realm mode, restrict the listing to this app's members only.
    if (this.sharedRealmName) {
      params.set('q', `app_access_${tenantId}:1`);
    }
    applyUserSearch(params, pagination.search, !!this.sharedRealmName);

    const [usersRes, countRes] = await Promise.all([
      this.adminRequest('GET', adminPath`/admin/realms/${this.getRealmName(tenantId)}/users?${params}`),
      this.adminRequest('GET', adminPath`/admin/realms/${this.getRealmName(tenantId)}/users/count?${params}`),
    ]);

    const users = await this.handleResponse<KeycloakUser[]>(usersRes);
    const total = await this.handleResponse<number>(countRes);

    return {
      items: users.map((u) => this.mapUser(u, tenantId)),
      pagination: {
        page: pagination.page,
        perPage: pagination.perPage,
        total,
        totalPages: Math.ceil(total / pagination.perPage),
      },
    };
  }

  // ── The cross-app view ────────────────────────────────────────
  //
  // `listUsers` above sets `q=app_access_<appId>:1` and must keep setting it:
  // that filter IS the tenant boundary in shared-realm mode, and without it an app's own
  // `app_admin` key enumerates every other app's users. The methods here do
  // NOT relax it — they are a different door. Only the gateway's `/internal`
  // routes call them, and those take the stack's PLATFORM_ADMIN_KEY, which no
  // app is ever given.
  //
  // Shared-realm only: with a realm per tenant there is no realm-wide list to
  // return, and pretending otherwise would answer "every user on the stack"
  // with "every user of whichever tenant was asked".

  async listAllUsers(pagination: RealmUserQuery): Promise<PaginatedResult<UserResult>> {
    if (!this.sharedRealmName) {
      throw new ProviderError(
        'keycloak',
        'A realm-wide user listing needs shared-realm mode (SHARED_REALM_NAME); this deployment runs a realm per tenant.',
      );
    }

    const first = (pagination.page - 1) * pagination.perPage;
    const params = new URLSearchParams({
      first: String(first),
      max: String(pagination.perPage),
      // The `app_access_*` attributes ARE the answer to "which apps", so the
      // brief representation — which drops attributes — would cost one extra
      // read per user for something already in this response.
      briefRepresentation: 'false',
    });
    if (pagination.email) params.set('email', pagination.email);
    if (pagination.enabled !== undefined) params.set('enabled', String(pagination.enabled));
    // Narrowing back to one app uses the SAME marker the app-scoped listing
    // filters on, so "everyone in app X" here and "everyone" there cannot
    // disagree.
    if (pagination.app) params.set('q', `app_access_${pagination.app}:1`);
    applyUserSearch(params, pagination.search, !!pagination.app);

    // `/users/count` takes the same filters and ignores `first`/`max`, so the
    // total is honest for a filtered listing rather than the realm's size.
    const countParams = new URLSearchParams(params);
    countParams.delete('first');
    countParams.delete('max');
    countParams.delete('briefRepresentation');

    const [usersRes, countRes] = await Promise.all([
      this.adminRequest('GET', adminPath`/admin/realms/${this.sharedRealmName}/users?${params}`),
      this.adminRequest('GET', adminPath`/admin/realms/${this.sharedRealmName}/users/count?${countParams}`),
    ]);

    const users = await this.handleResponse<KeycloakUser[]>(usersRes);
    const total = await this.handleResponse<number>(countRes);

    return {
      // The realm-wide view, by name: every attribute as stored.
      items: users.map((u) => this.mapUser(u, this.sharedRealmName!)),
      pagination: {
        page: pagination.page,
        perPage: pagination.perPage,
        total,
        totalPages: Math.max(1, Math.ceil(total / pagination.perPage)),
      },
    };
  }

  /**
   * How this account signs in.
   *
   * Keycloak keeps this NOWHERE in the user representation — not in
   * `GET /users`, not in `GET /users/{id}`, and not as an attribute. The only
   * source is this sub-resource, one call per user, which is why the directory
   * skips it entirely on a realm with no identity providers configured (there
   * is then nothing it could return) and only ever asks it for the page on
   * screen.
   */
  async getFederatedIdentities(tenantId: string, userId: string): Promise<FederatedIdentityResult[]> {
    const res = await this.adminRequest(
      'GET',
      adminPath`/admin/realms/${this.getRealmName(tenantId)}/users/${userId}/federated-identity`,
    );
    const links = await this.handleResponse<
      { identityProvider: string; userId?: string; userName?: string }[]
    >(res);
    return (links ?? []).map((l) => ({
      alias: l.identityProvider,
      userId: l.userId,
      userName: l.userName,
    }));
  }

  /** How many sessions the user holds — what "end their sessions" would end. */
  async countUserSessions(tenantId: string, userId: string): Promise<number> {
    const res = await this.adminRequest(
      'GET',
      adminPath`/admin/realms/${this.getRealmName(tenantId)}/users/${userId}/sessions`,
    );
    const sessions = await this.handleResponse<unknown[]>(res);
    return Array.isArray(sessions) ? sessions.length : 0;
  }

  // ── Suspension ────────────────────────────────────────────────
  //
  // docs/operations.md. The operator's answer to an abusive account.
  // Deleting one is no answer: a deleted user signs in with Google again five
  // minutes later and gets a new identity, while a DISABLED user whose Google
  // link stays in place is refused by Keycloak on every broker login. So the
  // account is disabled and kept, the suspension is recorded on it, and
  // everything it already holds — sessions, consents, offline tokens — ends.
  //
  // Realm-wide: called with the shared realm's own name, so the attributes
  // land unprefixed, where no app's view of the user reaches them.

  async suspendUser(tenantId: string, userId: string, suspension: UserSuspension): Promise<SuspensionResult> {
    const realm = this.getRealmName(tenantId);
    let record = suspension;
    // FIRST, and the only step that can fail the call: from here on no new
    // session can start, so the logout below cannot race a fresh sign-in.
    const suspended = await this.changeUser(realm, userId, (current) => {
      // A repeat is the operator's retry: it keeps when and by whom the
      // suspension began, and the reason unless a new one is given.
      const existing = suspensionFromAttributes(current.attributes);
      if (existing) {
        record = { at: existing.at, by: existing.by || suspension.by, reason: suspension.reason || existing.reason };
      }
      const attributes: Record<string, string[]> = {};
      for (const [key, value] of Object.entries(current.attributes ?? {})) {
        attributes[key] = Array.isArray(value) ? value : [value];
      }
      attributes[SUSPENDED_AT_ATTRIBUTE] = [record.at];
      attributes[SUSPENDED_BY_ATTRIBUTE] = [record.by];
      if (record.reason) attributes[SUSPENSION_REASON_ATTRIBUTE] = [record.reason];
      else delete attributes[SUSPENSION_REASON_ATTRIBUTE];
      return { enabled: false, attributes };
    });
    this.logger.warn({ realm, userId, by: record.by, reason: record.reason }, 'Suspended a user');

    // Everything after the disable is reported, never allowed to undo it: a
    // disabled account cannot refresh a token anyway, and the operator retries
    // by suspending again.
    const warnings: string[] = [];

    let sessionsEnded: number | null = null;
    try {
      sessionsEnded = await this.countUserSessions(tenantId, userId);
    } catch {
      // Counted or not, the logout runs.
    }
    try {
      const logout = await this.adminRequest('POST', adminPath`/admin/realms/${realm}/users/${userId}/logout`);
      if (!logout.ok) {
        warnings.push(`Keycloak refused to end the sessions (${logout.status})`);
        this.logger.error({ realm, userId, status: logout.status }, 'Could not end the sessions of a suspended user');
      }
    } catch (err) {
      warnings.push('Keycloak could not be reached to end the sessions');
      this.logger.error({ err, realm, userId }, 'Could not end the sessions of a suspended user');
    }

    // Consents AND offline tokens: Keycloak lists a client that holds only an
    // offline token here too, and revoking the consent revokes the token.
    const consentsRevoked: string[] = [];
    try {
      const listRes = await this.adminRequest('GET', adminPath`/admin/realms/${realm}/users/${userId}/consents`);
      const consents = await this.handleResponse<Array<{ clientId?: string }>>(listRes);
      const clientIds = [...new Set((consents ?? []).map((c) => c.clientId).filter((c): c is string => !!c))];
      for (const clientId of clientIds) {
        const del = await this.adminRequest(
          'DELETE',
          adminPath`/admin/realms/${realm}/users/${userId}/consents/${clientId}`,
        );
        if (del.ok) {
          consentsRevoked.push(clientId);
        } else if (del.status !== 404) {
          warnings.push(`Could not revoke the consent and offline tokens of ${clientId} (${del.status})`);
          this.logger.error({ realm, userId, clientId, status: del.status }, 'Could not revoke a suspended user\'s consent');
        }
      }
    } catch (err) {
      warnings.push('The consents and offline tokens could not be listed, so none was revoked');
      this.logger.error({ err, realm, userId }, 'Could not list a suspended user\'s consents');
    }

    const user = this.mapUser(suspended, tenantId);
    return {
      userId: user.userId,
      email: user.email,
      suspension: record,
      sessionsEnded,
      consentsRevoked,
      warnings,
      apps: Object.keys(suspended.attributes ?? {})
        .filter((k) => k.startsWith(APP_ACCESS_PREFIX))
        .map((k) => k.slice(APP_ACCESS_PREFIX.length))
        .sort(),
    };
  }

  async unsuspendUser(tenantId: string, userId: string): Promise<UserResult> {
    const realm = this.getRealmName(tenantId);
    const reinstated = await this.changeUser(realm, userId, (current) => {
      const attributes: Record<string, string[]> = {};
      for (const [key, value] of Object.entries(current.attributes ?? {})) {
        if ((SUSPENSION_ATTRIBUTES as readonly string[]).includes(key)) continue;
        attributes[key] = Array.isArray(value) ? value : [value];
      }
      return { enabled: true, attributes };
    });
    this.logger.warn({ realm, userId }, 'Lifted the suspension of a user');
    return this.mapUser(reinstated, tenantId);
  }

  async getEffectiveRealmRoles(tenantId: string, userId: string): Promise<string[]> {
    const res = await this.adminRequest(
      'GET',
      adminPath`/admin/realms/${this.getRealmName(tenantId)}/users/${userId}/role-mappings/realm/composite`,
    );
    const roles = await this.handleResponse<Array<{ name?: string }>>(res, 'User', userId);
    return (roles ?? []).map((r) => r.name ?? '').filter(Boolean);
  }

  // ── User Attributes ───────────────────────────────────────────

  async setUserAttributes(tenantId: string, userId: string, attrs: Record<string, string>): Promise<void> {
    this.logger.info({ tenantId, userId }, 'Setting user attributes');

    // Everything stored stays; the caller's keys land in the caller's own
    // namespace, and a marker sent by an app is dropped on the way.
    await this.changeUser(this.getRealmName(tenantId), userId, (current) => {
      const attributes: Record<string, string[]> = {};
      for (const [key, value] of Object.entries(current.attributes ?? {})) {
        attributes[key] = Array.isArray(value) ? value : [value];
      }
      return { attributes: Object.assign(attributes, this.storedAttributes(tenantId, attrs)) };
    });
  }

  async getUserAttributes(tenantId: string, userId: string): Promise<Record<string, string>> {
    const userRes = await this.adminRequest('GET', adminPath`/admin/realms/${this.getRealmName(tenantId)}/users/${userId}`);
    const kcUser = await this.handleResponse<KeycloakUser>(userRes, 'User', userId);
    return this.presentAttributes(tenantId, kcUser.attributes);
  }

  // ── Identity Providers ────────────────────────────────────────

  async addIdentityProvider(tenantId: string, idp: IdentityProviderConfig): Promise<void> {
    this.logger.info({ tenantId, type: idp.type }, 'Adding identity provider');

    const alias = idp.type.toLowerCase();
    const providerId = this.mapIdpType(idp.type);
    const config: Record<string, string> = {
      clientId: idp.clientId,
      clientSecret: idp.clientSecret,
      defaultScope: idp.scopes?.join(' ') ?? '',
    };
    // Without it the provider hands back whichever account the browser is
    // signed into, and signing out of an app can never lead to another one.
    if (ACCOUNT_CHOOSER_PROVIDERS.has(providerId)) config.prompt = ACCOUNT_CHOOSER_PROMPT;
    const kcIdp: Record<string, unknown> = {
      alias,
      displayName: idp.type,
      providerId,
      enabled: idp.enabled ?? true,
      config,
    };

    const res = await this.adminRequest(
      'POST',
      adminPath`/admin/realms/${this.getRealmName(tenantId)}/identity-provider/instances`,
      kcIdp,
    );
    await this.handleResponse<void>(res, 'IdentityProvider', alias);
  }

  async removeIdentityProvider(tenantId: string, idpAlias: string): Promise<void> {
    this.logger.info({ tenantId, idpAlias }, 'Removing identity provider');
    const res = await this.adminRequest(
      'DELETE',
      adminPath`/admin/realms/${this.getRealmName(tenantId)}/identity-provider/instances/${idpAlias}`,
    );
    await this.handleResponse<void>(res, 'IdentityProvider', idpAlias);
  }

  async listIdentityProviders(tenantId: string): Promise<IdentityProviderResult[]> {
    const res = await this.adminRequest(
      'GET',
      adminPath`/admin/realms/${this.getRealmName(tenantId)}/identity-provider/instances`,
    );
    const idps = await this.handleResponse<KeycloakIdp[]>(res);

    return idps.map((idp) => ({
      alias: idp.alias,
      displayName: idp.displayName ?? idp.alias,
      enabled: idp.enabled,
      type: idp.providerId,
    }));
  }

  // ── Client Operations ─────────────────────────────────────────

  async createClient(tenantId: string, client: CreateClientInput): Promise<ClientResult> {
    this.logger.info({ tenantId, clientId: client.clientId }, 'Creating client');

    const kcClient: Record<string, unknown> = {
      clientId: client.clientId,
      name: client.name ?? client.clientId,
      redirectUris: this.withConsentReturnUri(client.redirectUris),
      webOrigins: client.webOrigins ?? [],
      publicClient: client.publicClient ?? false,
      protocol: 'openid-connect',
      enabled: true,
      ...(await this.newClientScopes(this.getRealmName(tenantId))),
    };
    if (client.directAccessGrants !== undefined) {
      kcClient.directAccessGrantsEnabled = client.directAccessGrants;
    }
    kcClient.attributes = {
      [MCP_SCOPES_ATTRIBUTE]: MCP_SCOPES_OWN,
      ...(client.postLogoutRedirectUris !== undefined
        ? { [POST_LOGOUT_REDIRECT_URIS_ATTRIBUTE]: joinPostLogoutUris(client.postLogoutRedirectUris) }
        : {}),
    };

    if (client.secret) {
      kcClient.secret = client.secret;
    }

    const res = await this.adminRequest(
      'POST',
      adminPath`/admin/realms/${this.getRealmName(tenantId)}/clients`,
      kcClient,
    );

    if (res.status === 201) {
      const locationHeader = res.headers.get('location');
      if (locationHeader) {
        const internalId = locationHeader.split('/').pop()!;
        if (client.appAccessAppId) {
          await this.upsertAppAccessMapper(
            this.getRealmName(tenantId),
            internalId,
            client.appAccessAppId,
          );
        }
        await this.narrowNewClient(tenantId, client.clientId);
        return this.getClientByInternalId(tenantId, internalId);
      }
    }

    await this.handleResponse<void>(res, 'Client', client.clientId);

    // Fallback: look up the client by clientId
    if (client.appAccessAppId) {
      const internalId = await this.findClientInternalId(tenantId, client.clientId);
      if (internalId) {
        await this.upsertAppAccessMapper(
          this.getRealmName(tenantId),
          internalId,
          client.appAccessAppId,
        );
      }
    }
    await this.narrowNewClient(tenantId, client.clientId);
    return this.getClient(tenantId, client.clientId);
  }

  /**
   * The scopes a new client starts with: what the realm gives every client,
   * without the apps' MCP scopes.
   *
   * They have to be named. Keycloak hands a client created without scope lists
   * all of the realm's default-optional ones, and those are every app's MCP
   * scopes, so that a registering MCP client can ask for them. An app signs
   * people in on its own client, without a consent screen: holding another
   * app's scope there, it could ask for a token with that app's audience and
   * nobody would be told. `configureMcp` adds the scopes the app declares.
   */
  private async newClientScopes(realm: string): Promise<{ defaultClientScopes: string[]; optionalClientScopes: string[] }> {
    const own = new Set(
      (await this.realmClientScopes(realm))
        .filter((scope) => (scope.protocol ?? 'openid-connect') === 'openid-connect' && !carriesMcpAudience(scope))
        .map((scope) => scope.id),
    );
    const listed = async (kind: 'default' | 'optional') => {
      const res = await this.adminRequest('GET', adminPath`/admin/realms/${realm}/default-${kind}-client-scopes`);
      const scopes = (await this.handleResponse<Array<{ id: string; name: string }>>(res)) ?? [];
      return scopes.filter((scope) => own.has(scope.id)).map((scope) => scope.name);
    };
    return { defaultClientScopes: await listed('default'), optionalClientScopes: await listed('optional') };
  }

  /**
   * Take the other apps' MCP scopes off the clients that got them before a new
   * client started without (`newClientScopes`): every app's `<appId>-app`, the
   * admin portal's among them, and the gateway's session-check client. At
   * start-up; `apps` are the registered ones, oldest first.
   *
   * ONCE PER CLIENT, and OPTIONAL SCOPES ONLY, for the operator's sake. The
   * realm hands an MCP scope on as an optional one, so a default one was put
   * there by hand; and once the client carries the mark, so was every other.
   * Before it, Keycloak does not tell one from the other. What goes is named
   * in the log.
   *
   * On the way it marks the scopes from before the mark with the app each
   * belongs to (`mcpScopeOwner`), so that the first registrations after an
   * update find out whose is whose from a record and not from who comes first.
   *
   * Everything MCP clients sign in with keeps its scopes: clients that
   * registered themselves, those made from a metadata document, and the apps'
   * CLI clients. So does a client an operator made, unless its id ends in `-app`.
   */
  async ensureOwnMcpScopes(tenantId: string, apps: readonly AppMcpNames[]): Promise<void> {
    const realm = this.getRealmName(tenantId);
    const find = async (query: Record<string, string>) => {
      const res = await this.adminRequest('GET', adminPath`/admin/realms/${realm}/clients?${new URLSearchParams(query)}`);
      return (await this.handleResponse<KeycloakClient[]>(res)) ?? [];
    };
    const clients = [
      ...(await find({ clientId: '-app', search: 'true' })).filter((client) => client.clientId.endsWith('-app')),
      ...(await find({ clientId: SESSION_CHECK_CLIENT_ID })),
    ].filter((client) => client.attributes?.[MCP_SCOPES_ATTRIBUTE] !== MCP_SCOPES_OWN);

    // Whose each scope is: the mark, and for a scope from before it, the
    // registered apps. The app then finds its scopes marked as its own.
    let failure: unknown;
    const mcpScopes = new Map<string, string | undefined>();
    for (const scope of (await this.realmClientScopes(realm)).filter(carriesMcpAudience)) {
      const marked = scope.attributes?.[MCP_SCOPE_APP_ATTRIBUTE];
      const owner = marked ?? mcpScopeOwner(apps, scope.name);
      mcpScopes.set(scope.id, owner);
      if (marked !== undefined || owner === undefined) continue;
      try {
        const res = await this.adminRequest('PUT', adminPath`/admin/realms/${realm}/client-scopes/${scope.id}`, {
          id: scope.id,
          name: scope.name,
          description: scope.description,
          protocol: scope.protocol ?? 'openid-connect',
          attributes: { ...(scope.attributes ?? {}), [MCP_SCOPE_APP_ATTRIBUTE]: owner },
        });
        await this.handleResponse<void>(res, 'ClientScope', scope.name);
        this.logger.info({ realm, scope: scope.name, appId: owner }, 'MCP scope marked with the app it belongs to');
      } catch (err) {
        this.logger.warn({ err, realm, scope: scope.name, appId: owner }, 'Could not mark an MCP scope with the app it belongs to');
        failure ??= err;
      }
    }

    for (const client of clients) {
      const base = adminPath`/admin/realms/${realm}/clients/${client.id}`;
      const appId = client.clientId.replace(/-app$/, '');
      try {
        const held = await this.handleResponse<Array<{ id: string; name: string }>>(
          await this.adminRequest('GET', adminPath`${base}/optional-client-scopes`),
        );
        const foreign = (held ?? []).filter((scope) => mcpScopes.has(scope.id) && mcpScopes.get(scope.id) !== appId);
        for (const scope of foreign) {
          const res = await this.adminRequest('DELETE', adminPath`${base}/optional-client-scopes/${scope.id}`);
          if (!res.ok && res.status !== 404) await this.handleResponse<void>(res, 'ClientScope', scope.name);
        }
        const res = await this.adminRequest('PUT', base, { attributes: { [MCP_SCOPES_ATTRIBUTE]: MCP_SCOPES_OWN } });
        await this.handleResponse<void>(res, 'Client', client.clientId);
        if (foreign.length > 0) {
          this.logger.warn(
            { clientId: client.clientId, scopes: foreign.map((scope) => scope.name) },
            "Other apps' MCP scopes were taken off this client; one that belongs there can be attached again in Keycloak and stays",
          );
        }
      } catch (err) {
        this.logger.warn({ err, clientId: client.clientId }, "Could not take the other apps' MCP scopes off this client");
        failure ??= err;
      }
    }
    if (failure !== undefined) throw failure;
  }

  /** The realm's client scopes, with their mappers. */
  private async realmClientScopes(realm: string): Promise<KeycloakClientScope[]> {
    const res = await this.adminRequest('GET', adminPath`/admin/realms/${realm}/client-scopes`);
    return (await this.handleResponse<KeycloakClientScope[]>(res)) ?? [];
  }

  /**
   * A new client gets the narrow role scope at once (`ensureNarrowRoleScope`).
   * Best effort: a failure leaves it with Keycloak's full scope, as every
   * client had before, and the next start converges it.
   */
  private async narrowNewClient(tenantId: string, clientId: string): Promise<void> {
    try {
      await this.ensureNarrowRoleScopeOn(this.getRealmName(tenantId), clientId);
    } catch (err) {
      this.logger.warn({ err, clientId }, 'Could not narrow the new client\'s role scope; the next start does');
    }
  }

  async getClient(tenantId: string, clientId: string): Promise<ClientResult> {
    const res = await this.adminRequest(
      'GET',
      adminPath`/admin/realms/${this.getRealmName(tenantId)}/clients?clientId=${clientId}`,
    );
    const clients = await this.handleResponse<KeycloakClient[]>(res);

    if (!clients || clients.length === 0) {
      throw new NotFoundError('Client', clientId);
    }

    return this.mapClient(clients[0]);
  }

  async updateClient(tenantId: string, clientId: string, data: UpdateClientInput): Promise<ClientResult> {
    this.logger.info({ tenantId, clientId }, 'Updating client');

    // First, find the internal Keycloak ID
    const findRes = await this.adminRequest(
      'GET',
      adminPath`/admin/realms/${this.getRealmName(tenantId)}/clients?clientId=${clientId}`,
    );
    const clients = await this.handleResponse<KeycloakClient[]>(findRes);

    if (!clients || clients.length === 0) {
      throw new NotFoundError('Client', clientId);
    }

    const internalId = clients[0].id;
    const payload: Record<string, unknown> = {};
    if (data.name !== undefined) payload.name = data.name;
    if (data.redirectUris !== undefined) payload.redirectUris = this.withConsentReturnUri(data.redirectUris);
    if (data.webOrigins !== undefined) payload.webOrigins = data.webOrigins;
    if (data.enabled !== undefined) payload.enabled = data.enabled;
    if (data.publicClient !== undefined) payload.publicClient = data.publicClient;
    if (data.directAccessGrants !== undefined) payload.directAccessGrantsEnabled = data.directAccessGrants;
    if (data.postLogoutRedirectUris !== undefined) {
      // Keycloak MERGES the attribute map of a client PUT -- a key it is not
      // sent is kept, and an empty value removes one -- so this touches the
      // post-logout list and nothing else: the theme and every other
      // attribute on the client stay as they are.
      payload.attributes = {
        [POST_LOGOUT_REDIRECT_URIS_ATTRIBUTE]: joinPostLogoutUris(data.postLogoutRedirectUris),
      };
    }

    const res = await this.adminRequest(
      'PUT',
      adminPath`/admin/realms/${this.getRealmName(tenantId)}/clients/${internalId}`,
      payload,
    );
    await this.handleResponse<void>(res, 'Client', clientId);

    // Converging call: an app whose client predates the app_access mapper gains
    // it here, on its next registration, rather than only new apps getting it.
    if (data.appAccessAppId) {
      await this.upsertAppAccessMapper(
        this.getRealmName(tenantId),
        internalId,
        data.appAccessAppId,
      );
    }

    return this.getClientByInternalId(tenantId, internalId);
  }

  async deleteClient(tenantId: string, clientId: string): Promise<void> {
    this.logger.info({ tenantId, clientId }, 'Deleting client');

    const findRes = await this.adminRequest(
      'GET',
      adminPath`/admin/realms/${this.getRealmName(tenantId)}/clients?clientId=${clientId}`,
    );
    const clients = await this.handleResponse<KeycloakClient[]>(findRes);

    if (!clients || clients.length === 0) {
      throw new NotFoundError('Client', clientId);
    }

    const internalId = clients[0].id;
    const res = await this.adminRequest(
      'DELETE',
      adminPath`/admin/realms/${this.getRealmName(tenantId)}/clients/${internalId}`,
    );
    await this.handleResponse<void>(res, 'Client', clientId);
  }

  // ── app_access claim ──────────────────────────────────────────
  //
  // The gateway stamps `app_access_<appId>` on the Keycloak USER the first
  // time that user reaches an app's token endpoint. Without a mapper that
  // attribute never leaves Keycloak, so every app had to call the gateway's
  // attributes endpoint on every sign-in to learn something it had just been
  // issued a token for.
  //
  // `app_access_*` is an OPEN SET — one attribute per app — and an
  // `oidc-usermodel-attribute-mapper` maps exactly ONE named attribute, so a
  // single realm-wide mapper cannot cover it. The mapper therefore lives on
  // each app's OWN client and maps only that app's attribute. That is not a
  // limitation worked around: an app's token carrying its own access and
  // nothing about other apps is better isolation than a shared claim, and the
  // claim name is unchanged, so nothing that already reads it has to change.

  /** The one mapper name we own on an app client. Stable, so convergence can find it. */
  private static readonly APP_ACCESS_MAPPER_NAME = 'app-access';

  private appAccessMapperPayload(appId: string): Record<string, unknown> {
    const claim = `app_access_${appId}`;
    return {
      name: KeycloakAdapter.APP_ACCESS_MAPPER_NAME,
      protocol: 'openid-connect',
      protocolMapper: 'oidc-usermodel-attribute-mapper',
      config: {
        'user.attribute': claim,
        'claim.name': claim,
        'jsonType.label': 'String',
        // ID token and userinfo only. The access token is the app's ticket to
        // other resource servers; whether this user has used THIS app is not
        // their business, and keeping it out avoids growing every access token
        // in the realm.
        'id.token.claim': 'true',
        'userinfo.token.claim': 'true',
        'access.token.claim': 'false',
        'introspection.token.claim': 'false',
        'lightweight.claim': 'false',
        multivalued: 'false',
        'aggregate.attrs': 'false',
      },
    };
  }

  /**
   * Give one app client the mapper that carries its own `app_access_<appId>`
   * into the ID token and userinfo.
   *
   * Idempotent in both directions: creating it twice neither fails nor
   * duplicates (Keycloak 409s on the mapper name, and we then PUT the current
   * config over the existing one, so a stale mapper converges instead of being
   * left behind).
   */
  private async upsertAppAccessMapper(
    realm: string,
    internalClientId: string,
    appId: string,
  ): Promise<void> {
    const base = adminPath`/admin/realms/${realm}/clients/${internalClientId}/protocol-mappers/models`;
    const payload = this.appAccessMapperPayload(appId);

    const res = await this.adminRequest('POST', base, payload);
    if (res.status === 201 || res.status === 204) {
      this.logger.info({ realm, appId }, 'app_access mapper created on the app client');
      return;
    }
    if (res.status !== 409) {
      await this.handleResponse<void>(res, 'ProtocolMapper', KeycloakAdapter.APP_ACCESS_MAPPER_NAME);
      return;
    }

    // 409: the mapper is already there. Bring it in line with what we would
    // have created, so a client that predates a change to the payload is not
    // stuck with the old one.
    const listRes = await this.adminRequest('GET', base);
    const mappers = await this.handleResponse<{ id: string; name: string }[]>(listRes);
    const existing = mappers?.find((m) => m.name === KeycloakAdapter.APP_ACCESS_MAPPER_NAME);
    if (!existing) {
      this.logger.warn({ realm, appId }, 'app_access mapper reported as existing but not found');
      return;
    }
    const putRes = await this.adminRequest(
      'PUT',
      adminPath`${base}/${existing.id}`,
      { ...payload, id: existing.id },
    );
    await this.handleResponse<void>(putRes, 'ProtocolMapper', KeycloakAdapter.APP_ACCESS_MAPPER_NAME);
    this.logger.info({ realm, appId }, 'app_access mapper converged on the app client');
  }

  /** Internal Keycloak id for a clientId, or null when there is no such client. */
  private async findClientInternalId(tenantId: string, clientId: string): Promise<string | null> {
    const res = await this.adminRequest(
      'GET',
      adminPath`/admin/realms/${this.getRealmName(tenantId)}/clients?clientId=${clientId}`,
    );
    const clients = await this.handleResponse<KeycloakClient[]>(res);
    return clients && clients.length > 0 ? clients[0].id : null;
  }

  // ── MCP authorization ─────────────────────────────────────────
  //
  // Everything in this block is Keycloak-specific on purpose. The AuthProvider
  // interface asks for "make this app an MCP server"; how that is achieved does
  // not leak past these methods.
  //
  // The mechanism was verified against Keycloak 26.5.2 rather than assumed:
  // Keycloak ignores the RFC 8707 `resource` parameter entirely — a nonsense
  // resource is neither honoured nor rejected — so audience binding cannot come
  // from the request. It comes from an audience mapper carried by the app's own
  // scopes, registered as OPTIONAL client scopes. The audience then appears
  // only when a client actually requests one of those scopes, which is what
  // keeps one app's tokens out of another app's reach in a shared realm.
  //
  // Keycloak 26.6 added RFC 8707 behind an EXPERIMENTAL feature flag,
  // `resource-indicators`. It must stay off: this block's audience binding and
  // the consent gate's app resolution both assume `resource` is inert at
  // Keycloak (docs/mcp.md).
  //
  // EVERY STEP IS CONVERGENT, AND THE REALM IS SHARED (docs/mcp.md,
  // "How tokens get bound to your app"). An app registers on every boot, other apps register beside it,
  // and its resource URL can change; each registration must leave the realm
  // in the declared state without taking away what another app put there.

  supportsMcp(): boolean {
    return true;
  }

  async configureMcp(tenantId: string, config: McpConfig): Promise<void> {
    const realm = this.getRealmName(tenantId);
    // Refused before anything is written: a bad CLI client id must not leave
    // scopes and registration policies half applied.
    if (config.cliClient) {
      const problem = cliClientIdProblem(config.cliClient.clientId);
      if (problem) {
        throw new ValidationError(`mcp.cliClient.clientId ${JSON.stringify(config.cliClient.clientId)} ${problem}`);
      }
    }
    await this.refuseForeignMcpNames(realm, tenantId, config);
    this.logger.info({ tenantId, resourceUrl: config.resourceUrl }, 'Configuring MCP authorization');

    const scopeNames: string[] = [];
    for (const scope of config.scopes) {
      const scopeId = await this.upsertMcpClientScope(realm, tenantId, scope, config.resourceUrl);
      // A REALM default-optional scope, so a client that registers without
      // naming any scope — Keycloak copies the realm's defaults onto a new
      // client — can still request it later instead of getting invalid_scope.
      // Optional, never default: no token carries an app's audience unless
      // one of its scopes was asked for.
      await this.addRealmOptionalScope(realm, scopeId, scope.name);
      scopeNames.push(scope.name);
    }

    // The app's own client may want these too, for a first-party agent, so
    // make them available to it rather than only to future dynamic clients.
    await this.attachOptionalScopes(realm, `${tenantId}-app`, scopeNames);

    if (config.dcr?.enabled) {
      await this.openAnonymousRegistration(realm, scopeNames, config.dcr);
      await this.attachToDocumentClients(realm, scopeNames);
    }

    // The app's command-line client: converged when declared. A registration
    // WITHOUT it only DISABLES the client, never deletes it: deleting ends
    // every user's stored sign-in, and an ordinary boot with the setting unset,
    // or a rollback to an older image, would do that. It is re-enabled when the
    // field comes back; only a revoke or a rename deletes.
    if (config.cliClient) {
      await this.upsertMcpCliClient(realm, tenantId, config.cliClient, scopeNames);
    } else {
      try {
        await this.disableMcpCliClients(realm, tenantId);
      } catch (err) {
        // An app that declared no CLI client must register whatever happens to this lookup.
        this.logger.warn({ err, tenantId }, 'Could not check the MCP CLI client; registration goes on');
      }
    }
  }

  /**
   * The static public client of an app's command-line tool (the Git
   * Credential Manager): authorization code + PKCE on a loopback redirect, and
   * the device flow where the app declares it, holding exactly the app's MCP scopes (plus
   * `offline_access`) as OPTIONAL scopes, so a token carries the app's
   * audience only when the tool asks for it.
   *
   * CONVERGENT and never delete-and-recreate: recreating the client would
   * drop every user's offline session (the tool's stored refresh token). A
   * boot that changes nothing writes nothing.
   *
   * THE SCOPE LISTS ARE EXPLICIT, on create and on every converge. Keycloak
   * gives a client created without lists the realm's default-optional scopes,
   * and in a shared realm those are EVERY MCP app's scopes; the device flow
   * never meets the consent gate, so this client must not be able to mint a
   * token with another app's audience. Whatever else the client holds is
   * removed (this client only).
   *
   * It refuses a client id that is another client's: the `<appId>-app`
   * clients, Keycloak's and the stack's own, and any existing client that this
   * app did not make (marked with MCP_CLI_CLIENT_APP_ATTRIBUTE).
   */
  private async upsertMcpCliClient(
    realm: string,
    tenantId: string,
    cli: McpCliClientConfig,
    scopeNames: string[],
  ): Promise<void> {
    const clientId = cli.clientId;
    const problem = cliClientIdProblem(clientId);
    if (problem) {
      throw new ValidationError(`mcp.cliClient.clientId ${JSON.stringify(clientId)} ${problem}`);
    }

    // Only scopes the realm has; one that is missing is said so, not skipped quietly.
    const realmScopes = await this.realmScopeIds(realm);
    const keepKnown = (names: string[]): string[] =>
      names.filter((name) => {
        if (realmScopes.has(name)) return true;
        this.logger.warn({ tenantId, clientId, scope: name }, 'MCP CLI client: the realm has no such client scope; not attached');
        return false;
      });
    const wantedDefault = keepKnown(MCP_CLI_DEFAULT_SCOPES);
    const wantedOptional = keepKnown([...new Set([...scopeNames, 'offline_access'])]);

    const desiredAttributes: Record<string, string> = {
      'pkce.code.challenge.method': 'S256',
      'oauth2.device.authorization.grant.enabled': String(cli.deviceFlow === true),
      ...(cli.deviceFlow ? { 'oauth2.device.code.lifespan': String(DECLARED_DEVICE_CODE_SECONDS) } : {}),
      [MCP_CLI_CLIENT_APP_ATTRIBUTE]: tenantId,
    };
    const desired = {
      name: cli.displayName,
      enabled: true,
      protocol: 'openid-connect',
      publicClient: true,
      standardFlowEnabled: true,
      implicitFlowEnabled: false,
      directAccessGrantsEnabled: false,
      serviceAccountsEnabled: false,
      consentRequired: true,
      fullScopeAllowed: false,
      redirectUris: MCP_CLI_REDIRECT_URIS,
      webOrigins: [] as string[],
    };
    const clientsPath = adminPath`/admin/realms/${realm}/clients`;

    const lookup = async (): Promise<KeycloakClient | undefined> => {
      const res = await this.adminRequest('GET', adminPath`${clientsPath}?clientId=${clientId}`);
      const found = await this.handleResponse<KeycloakClient[]>(res);
      return found?.find((c) => c.clientId === clientId);
    };
    const assertOurs = (client: KeycloakClient): void => {
      if (client.attributes?.[MCP_CLI_CLIENT_APP_ATTRIBUTE] !== tenantId) {
        throw new ConflictError(
          `Client ${clientId} already exists and was not made for ${tenantId}'s CLI; choose another mcp.cliClient.clientId`,
        );
      }
    };

    let existing = await lookup();
    let internalId = '';
    if (!existing) {
      const res = await this.adminRequest('POST', clientsPath, {
        clientId,
        ...desired,
        attributes: desiredAttributes,
        defaultClientScopes: wantedDefault,
        optionalClientScopes: wantedOptional,
      });
      if (res.status === 409) {
        // Lost a race with another registration of the same app (or a client
        // someone else holds under this id): adopt it only if it is ours.
        existing = await lookup();
        if (!existing) await this.handleResponse<void>(res, 'Client', clientId);
        assertOurs(existing!);
      } else {
        await this.handleResponse<void>(res, 'Client', clientId);
        const created =
          res.headers.get('location')?.split('/').pop() ?? (await this.findClientInternalId(tenantId, clientId));
        if (!created) throw new NotFoundError('Client', clientId);
        internalId = created;
        this.logger.info({ tenantId, clientId }, 'MCP CLI client created');
      }
    } else {
      assertOurs(existing);
    }
    if (existing) {
      const current = existing;
      internalId = current.id;
      const sameUris =
        JSON.stringify([...(current.redirectUris ?? [])].sort()) === JSON.stringify([...desired.redirectUris].sort());
      const sameAttributes = Object.entries(desiredAttributes).every(([k, v]) => current.attributes?.[k] === v);
      const sameFields =
        current.name === desired.name &&
        current.enabled === true &&
        current.publicClient === true &&
        current.standardFlowEnabled === true &&
        current.implicitFlowEnabled === false &&
        current.directAccessGrantsEnabled === false &&
        current.serviceAccountsEnabled === false &&
        current.consentRequired === true &&
        current.fullScopeAllowed === false &&
        (current.webOrigins ?? []).length === 0;
      if (!(sameUris && sameAttributes && sameFields)) {
        // The attribute map of a client PUT is merged, so this touches our
        // keys and nothing else. `enabled: true` also re-enables a client
        // that a registration without `cliClient` disabled.
        const res = await this.adminRequest('PUT', adminPath`${clientsPath}/${internalId}`, {
          ...desired,
          attributes: desiredAttributes,
        });
        await this.handleResponse<void>(res, 'Client', clientId);
        this.logger.info({ tenantId, clientId }, 'MCP CLI client brought in line');
      }
    }

    await this.convergeClientScopes(realm, internalId, realmScopes, { default: wantedDefault, optional: wantedOptional });

    // A renamed client: the old one goes (a different identity; the tool's
    // stored tokens belong to the old id anyway). This is the only deletion a
    // registration makes.
    await this.deleteMcpCliClients(realm, tenantId, clientId);
  }

  /** name -> id of the realm's client scopes. */
  private async realmScopeIds(realm: string): Promise<Map<string, string>> {
    const res = await this.adminRequest('GET', adminPath`/admin/realms/${realm}/client-scopes`);
    const scopes = (await this.handleResponse<Array<{ id: string; name: string }>>(res)) ?? [];
    return new Map(scopes.map((s) => [s.name, s.id]));
  }

  /**
   * Make a client hold exactly these default and optional scopes. Removals
   * first (a scope may move between roles), then the missing ones; only what
   * differs is written, and only on this client.
   */
  private async convergeClientScopes(
    realm: string,
    internalId: string,
    realmScopes: Map<string, string>,
    wanted: { default: string[]; optional: string[] },
  ): Promise<void> {
    const held: Record<'default' | 'optional', Array<{ id: string; name: string }>> = { default: [], optional: [] };
    for (const role of ['default', 'optional'] as const) {
      const res = await this.adminRequest('GET', adminPath`/admin/realms/${realm}/clients/${internalId}/${role}-client-scopes`);
      held[role] = (await this.handleResponse<Array<{ id: string; name: string }>>(res)) ?? [];
    }
    for (const role of ['default', 'optional'] as const) {
      for (const scope of held[role]) {
        if (wanted[role].includes(scope.name)) continue;
        const res = await this.adminRequest(
          'DELETE',
          adminPath`/admin/realms/${realm}/clients/${internalId}/${role}-client-scopes/${scope.id}`,
        );
        if (!res.ok && res.status !== 404) await this.handleResponse<void>(res, 'ClientScope', scope.name);
        this.logger.info({ realm, scope: scope.name, role }, 'MCP CLI client: a scope it should not hold was removed');
      }
    }
    for (const role of ['default', 'optional'] as const) {
      const have = new Set(held[role].map((s) => s.name));
      for (const name of wanted[role]) {
        if (have.has(name)) continue;
        const res = await this.adminRequest(
          'PUT',
          adminPath`/admin/realms/${realm}/clients/${internalId}/${role}-client-scopes/${realmScopes.get(name)!}`,
          {},
        );
        if (!res.ok && res.status !== 409) await this.handleResponse<void>(res, 'ClientScope', name);
      }
    }
  }

  /**
   * The app marked on this exact client (MCP_CLI_CLIENT_APP_ATTRIBUTE), or
   * null. Only the stack sets the marker: anonymous registration cannot set
   * attributes, so a DCR client never carries one. An id no CLI client could
   * have (`<appId>-app`, a reserved or malformed id) is null without a call.
   */
  async appOfCliClient(realm: string, clientId: string): Promise<string | null> {
    if (cliClientIdProblem(clientId)) return null;
    const res = await this.adminRequest('GET', adminPath`/admin/realms/${realm}/clients?clientId=${clientId}`);
    const found = (await this.handleResponse<KeycloakClient[]>(res)) ?? [];
    const app = found.find((c) => c.clientId === clientId)?.attributes?.[MCP_CLI_CLIENT_APP_ATTRIBUTE];
    return typeof app === 'string' && app !== '' ? app : null;
  }

  /** The CLI clients this app made, found by the marker attribute, never by name. */
  private async markedCliClients(realm: string, tenantId: string): Promise<KeycloakClient[]> {
    const res = await this.adminRequest(
      'GET',
      adminPath`/admin/realms/${realm}/clients?q=${MCP_CLI_CLIENT_APP_ATTRIBUTE}:${tenantId}`,
    );
    const found = (await this.handleResponse<KeycloakClient[]>(res)) ?? [];
    return found.filter((c) => c.attributes?.[MCP_CLI_CLIENT_APP_ATTRIBUTE] === tenantId);
  }

  /**
   * A registration without `cliClient` switches the app's CLI client OFF. It
   * does not delete it: deleting would end every user's sign-in, and a boot
   * with the Example setting unset, or a rollback to an older image, is an
   * ordinary event. Declaring the client again re-enables it.
   */
  private async disableMcpCliClients(realm: string, tenantId: string): Promise<void> {
    for (const client of await this.markedCliClients(realm, tenantId)) {
      if (client.enabled === false) continue;
      const res = await this.adminRequest('PUT', adminPath`/admin/realms/${realm}/clients/${client.id}`, { enabled: false });
      await this.handleResponse<void>(res, 'Client', client.clientId);
      this.logger.warn(
        { tenantId, clientId: client.clientId },
        'MCP CLI client disabled: the registration no longer declares mcp.cliClient (declare it again to re-enable)',
      );
    }
  }

  /** Delete the CLI clients this app made, except `keep`. Marker only: a client the stack did not make is never touched. */
  private async deleteMcpCliClients(realm: string, tenantId: string, keep?: string): Promise<void> {
    for (const client of await this.markedCliClients(realm, tenantId)) {
      if (client.clientId === keep) continue;
      const del = await this.adminRequest('DELETE', adminPath`/admin/realms/${realm}/clients/${client.id}`);
      if (!del.ok && del.status !== 404) await this.handleResponse<void>(del, 'Client', client.clientId);
      this.logger.info({ tenantId, clientId: client.clientId }, 'MCP CLI client deleted');
    }
  }

  /**
   * The three mappers every MCP scope carries.
   *
   * The audience is the one that binds a token to the app's resource server.
   * `email` and `email_verified` are there because a resource server meeting
   * a person for the first time through an MCP token has nothing else to
   * create an account from — the token is all it gets.
   */
  private mcpScopeMappers(resourceUrl: string): Array<{
    name: string;
    protocol: string;
    protocolMapper: string;
    config: Record<string, string>;
  }> {
    return [
      {
        name: MCP_AUDIENCE_MAPPER,
        protocol: 'openid-connect',
        protocolMapper: 'oidc-audience-mapper',
        config: {
          'included.custom.audience': resourceUrl,
          'access.token.claim': 'true',
          'introspection.token.claim': 'true',
          'id.token.claim': 'false',
          'userinfo.token.claim': 'false',
        },
      },
      {
        name: 'mcp-email',
        protocol: 'openid-connect',
        protocolMapper: 'oidc-usermodel-property-mapper',
        config: {
          'user.attribute': 'email',
          'claim.name': 'email',
          'jsonType.label': 'String',
          'access.token.claim': 'true',
          'userinfo.token.claim': 'true',
          'introspection.token.claim': 'true',
          'id.token.claim': 'false',
        },
      },
      {
        name: 'mcp-email-verified',
        protocol: 'openid-connect',
        protocolMapper: 'oidc-usermodel-property-mapper',
        config: {
          'user.attribute': 'emailVerified',
          'claim.name': 'email_verified',
          'jsonType.label': 'boolean',
          'access.token.claim': 'true',
          'userinfo.token.claim': 'true',
          'introspection.token.claim': 'true',
          'id.token.claim': 'false',
        },
      },
    ];
  }

  /**
   * Refuse a declaration that names another app's scope or resource, or a
   * scope of Keycloak's own, before anything is written.
   *
   * The platform API refuses it already, from the apps' records. The realm is
   * asked too, because that is where it counts: a scope converged for the
   * wrong app moves its audience, and with it every token of the app that
   * owned it.
   */
  private async refuseForeignMcpNames(realm: string, appId: string, config: McpConfig): Promise<void> {
    const existing = await this.realmClientScopes(realm);
    for (const { name } of config.scopes) {
      const found = existing.find((scope) => scope.name === name);
      if (found) this.refuseForeignMcpScope(found, appId, config.resourceUrl);
    }
    const other = existing.find((scope) => {
      const owner = scope.attributes?.[MCP_SCOPE_APP_ATTRIBUTE];
      return owner !== undefined && owner !== appId && sameMcpResource(mcpAudienceOf(scope), config.resourceUrl);
    });
    if (other) {
      const owner = other.attributes![MCP_SCOPE_APP_ATTRIBUTE];
      const { code, message } = mcpResourceTaken(config.resourceUrl, owner);
      throw new AppError(`${message} (If that app is gone, DELETE /internal/tenants/${owner}/mcp gives it up.)`, 409, code);
    }
  }

  /**
   * An existing scope an app declares has to be that app's: marked with it, or
   * unmarked and named after it, or unmarked with the app's own audience.
   */
  private refuseForeignMcpScope(scope: KeycloakClientScope, appId: string, resourceUrl: string): void {
    const owner = scope.attributes?.[MCP_SCOPE_APP_ATTRIBUTE];
    if (owner === appId) return;
    const own = owner === undefined && (
      mcpScopeOwner([{ appId, scopes: [] }], scope.name) === appId || sameMcpResource(mcpAudienceOf(scope), resourceUrl)
    );
    if (own) return;
    const why = owner !== undefined
      ? `belongs to the app '${owner}' (if that app is gone, DELETE /internal/tenants/${owner}/mcp gives its scopes up)`
      : carriesMcpAudience(scope)
        ? "exists already, with another resource's audience"
        : 'is a client scope of the realm that is no app\'s';
    const { code, message } = mcpScopeTaken(scope.name, why);
    throw new AppError(message, 409, code);
  }

  /**
   * Create one MCP client scope, or bring an existing one in line; returns
   * its id.
   *
   * `include.in.token.scope` is what puts the scope name into the token's
   * `scope` claim, which is what a resource server reads to enforce it.
   *
   * CONVERGENT, because a scope that exists is not a scope that is right: a
   * 409 used to leave it exactly as it was, so a changed `resourceUrl` never
   * reached the audience and a scope created before the email mappers never
   * got them. Keycloak's scope PUT leaves mappers alone (measured on 26.7.3),
   * so the attributes and each mapper are converged separately, and a mapper
   * is written only when it differs — a boot that changes nothing writes
   * nothing to the mappers.
   *
   * THE CONSENT TEXT. A scope whose `displayName` names more than `en` gets
   * one realm localization text per locale under its own key
   * (`mcpScopeTextKey`), and `consent.screen.text` becomes `${key}`, which
   * Keycloak resolves in the reader's locale: the consent page is then in one
   * language. The texts are converged BEFORE the scope names the key, so no
   * reader meets a bare key. A scope with only `en` keeps the plain text it
   * always had and makes no localization call; one that goes back to `en`
   * drops its texts. The description stays the English text.
   */
  private async upsertMcpClientScope(
    realm: string,
    appId: string,
    scope: McpScopeConfig,
    resourceUrl: string,
  ): Promise<string> {
    const label = scope.displayName?.en ?? scope.name;
    const textKey = mcpScopeTextKey(scope.name);
    let texts = this.mcpScopeConsentTexts(scope);
    if (texts && !textKey) {
      this.logger.warn(
        { realm, scope: scope.name },
        'MCP scope: the name cannot be a realm text key; its consent text stays the English one',
      );
      texts = null;
    }
    const localizedText = texts && textKey ? `\${${textKey}}` : null;
    if (texts && textKey) await this.convergeRealmTexts(realm, textKey, texts);

    const attributes = {
      'include.in.token.scope': 'true',
      'display.on.consent.screen': 'true',
      'consent.screen.text': localizedText ?? label,
      [MCP_SCOPE_APP_ATTRIBUTE]: appId,
    };
    const mappers = this.mcpScopeMappers(resourceUrl);
    const base = adminPath`/admin/realms/${realm}/client-scopes`;

    const res = await this.adminRequest('POST', base, {
      name: scope.name,
      description: label,
      protocol: 'openid-connect',
      attributes,
      protocolMappers: mappers,
    });
    if (res.status === 201) {
      const id = res.headers.get('location')?.split('/').pop() ?? (await this.findClientScopeId(realm, scope.name));
      if (!id) throw new ProviderError('keycloak', `Client scope ${scope.name} was created but cannot be found`);
      return id;
    }
    if (res.status !== 409) {
      await this.handleResponse<void>(res, 'ClientScope', scope.name);
    }

    const existing = (await this.realmClientScopes(realm)).find((s) => s.name === scope.name);
    if (!existing) {
      throw new ProviderError('keycloak', `Client scope ${scope.name} reported as existing but not found`);
    }
    // Another app may have created it since `refuseForeignMcpNames` looked.
    this.refuseForeignMcpScope(existing, appId, resourceUrl);

    const putRes = await this.adminRequest('PUT', adminPath`${base}/${existing.id}`, {
      id: existing.id,
      name: scope.name,
      description: label,
      protocol: existing.protocol ?? 'openid-connect',
      // Merged, so an attribute the stack does not own (a GUI order an
      // operator set) survives.
      attributes: { ...(existing.attributes ?? {}), ...attributes },
    });
    await this.handleResponse<void>(putRes, 'ClientScope', scope.name);

    // Back to plain English: the texts it named go, now that nothing names
    // them. Best effort — the page already shows the plain text, and a text
    // left behind is read by nothing.
    if (!localizedText && textKey && existing.attributes?.['consent.screen.text'] === `\${${textKey}}`) {
      try {
        await this.convergeRealmTexts(realm, textKey, new Map());
      } catch (err) {
        this.logger.warn({ err, realm, scope: scope.name }, 'MCP scope: could not remove the consent texts it no longer uses');
      }
    }

    const modelsPath = adminPath`${base}/${existing.id}/protocol-mappers/models`;
    const currentRes = await this.adminRequest('GET', modelsPath);
    const current = (await this.handleResponse<Array<{
      id: string;
      name: string;
      protocolMapper: string;
      config?: Record<string, string>;
    }>>(currentRes)) ?? [];
    for (const mapper of mappers) {
      const found = current.find((m) => m.name === mapper.name);
      if (!found) {
        const created = await this.adminRequest('POST', modelsPath, mapper);
        if (!created.ok && created.status !== 409) {
          await this.handleResponse<void>(created, 'ProtocolMapper', mapper.name);
        }
        continue;
      }
      const differs =
        found.protocolMapper !== mapper.protocolMapper ||
        Object.entries(mapper.config).some(([k, v]) => found.config?.[k] !== v);
      if (differs) {
        const updated = await this.adminRequest('PUT', adminPath`${modelsPath}/${found.id}`, { ...mapper, id: found.id });
        await this.handleResponse<void>(updated, 'ProtocolMapper', mapper.name);
      }
    }
    this.logger.info({ realm, scope: scope.name }, 'MCP client scope converged');
    return existing.id;
  }

  /**
   * THE LOCALES AN MCP SCOPE'S CONSENT TEXT IS WRITTEN IN: locale -> text as
   * the reader should read it, or null for a scope that stays a plain English
   * text (no valid `displayName` locale besides `en`).
   *
   * Kept in one place on purpose. Only the locales the declaration names are
   * written, with no copies for other locales: Keycloak 26 looks a key up in
   * the reader's locale, then its language, then `en`
   * (LocaleUtil.getApplicableLocales), and dev Keycloak 26.7.3 showed it on
   * 2026-11-04 — texts for `en` and `de` only, and a French reader got the
   * `en` text, not the key. That fallback needs an `en` text, so a
   * declaration without `en` gets the scope's name there, which is what its
   * plain text shows today; without it, a reader of any other language would
   * see the raw key.
   */
  private mcpScopeConsentTexts(scope: McpScopeConfig): Map<string, string> | null {
    const texts = new Map<string, string>();
    for (const [locale, text] of Object.entries(scope.displayName ?? {})) {
      if (!LOCALE_CODE_RE.test(locale)) {
        this.logger.warn(
          { scope: scope.name, locale },
          'MCP scope: a displayName key is no locale code; that text is not written',
        );
        continue;
      }
      if (typeof text === 'string' && text.trim() !== '') texts.set(locale, text);
    }
    if (![...texts.keys()].some((locale) => locale !== 'en')) return null;
    if (!texts.has('en')) texts.set('en', scope.name);
    return texts;
  }

  /**
   * Make the realm's localization texts under ONE key exactly `texts`
   * (locale -> text, stored through `messageFormatLiteral`): a text is PUT
   * only when it differs, and the key is DELETED from a locale that has it
   * but is not in `texts`. Reads the locales that have texts, then each one
   * that does; no other key is written or deleted, whoever made it.
   */
  private async convergeRealmTexts(realm: string, key: string, texts: Map<string, string>): Promise<void> {
    const base = adminPath`/admin/realms/${realm}/localization`;
    const listed = (await this.handleResponse<string[]>(await this.adminRequest('GET', base))) ?? [];
    // A locale Keycloak lists in a shape the stack would not write cannot hold its key.
    const withTexts = new Set(listed.filter((locale) => LOCALE_CODE_RE.test(locale)));

    for (const locale of new Set([...texts.keys(), ...withTexts])) {
      const declared = texts.get(locale);
      const wanted = declared === undefined ? undefined : messageFormatLiteral(declared);
      let current: string | undefined;
      if (withTexts.has(locale)) {
        const res = await this.adminRequest('GET', adminPath`${base}/${locale}`);
        current = (await this.handleResponse<Record<string, string>>(res))?.[key];
      }
      if (current === wanted) continue;

      const path = adminPath`${base}/${locale}/${key}`;
      if (wanted === undefined) {
        const res = await this.adminRequest('DELETE', path);
        if (!res.ok && res.status !== 404) await this.handleResponse<void>(res, 'LocalizationText', `${locale}/${key}`);
        this.logger.info({ realm, key, locale }, 'Realm text removed: the locale is no longer declared');
      } else {
        const res = await this.adminRequest('PUT', path, new PlainText(wanted));
        await this.handleResponse<void>(res, 'LocalizationText', `${locale}/${key}`);
        this.logger.info({ realm, key, locale }, 'Realm text written');
      }
    }
  }

  /** Make a client scope one of the realm's default-OPTIONAL scopes. 409: it already is. */
  private async addRealmOptionalScope(realm: string, scopeId: string, name: string): Promise<void> {
    const res = await this.adminRequest('PUT', adminPath`/admin/realms/${realm}/default-optional-client-scopes/${scopeId}`, {});
    if (!res.ok && res.status !== 409) {
      await this.handleResponse<void>(res, 'ClientScope', name);
    }
  }

  private async findClientScopeId(realm: string, name: string): Promise<string | null> {
    const res = await this.adminRequest('GET', adminPath`/admin/realms/${realm}/client-scopes`);
    const scopes = await this.handleResponse<{ id: string; name: string }[]>(res);
    return scopes?.find((s) => s.name === name)?.id ?? null;
  }

  /** Attach scopes to a client as OPTIONAL, so the client has to ask for them. */
  private async attachOptionalScopes(realm: string, clientId: string, scopeNames: string[]): Promise<void> {
    const findRes = await this.adminRequest(
      'GET',
      adminPath`/admin/realms/${realm}/clients?clientId=${clientId}`,
    );
    const clients = await this.handleResponse<KeycloakClient[]>(findRes);
    if (!clients || clients.length === 0) {
      this.logger.warn({ realm, clientId }, 'MCP scopes not attached to the app client: client not found');
      return;
    }
    const internalId = clients[0].id;

    for (const name of scopeNames) {
      const scopeId = await this.findClientScopeId(realm, name);
      if (!scopeId) {
        continue;
      }
      const res = await this.adminRequest(
        'PUT',
        adminPath`/admin/realms/${realm}/clients/${internalId}/optional-client-scopes/${scopeId}`,
        {},
      );
      if (!res.ok && res.status !== 409) {
        await this.handleResponse<void>(res, 'ClientScope', name);
      }
    }
  }

  /**
   * Give an app's scopes to the clients Keycloak made from metadata documents.
   *
   * A dynamically registered client belongs to one connector and copies the
   * realm's default-optional scopes when it registers. A document's client is
   * ONE client for everybody who uses that product, made when the first of
   * them signed in, so an app that registers later has to bring its scopes to
   * it: without them Keycloak answers `invalid_scope`, for this app alone and
   * for good. Refreshing the document leaves the scopes as they are.
   *
   * Best effort: an app must register whatever happens to these clients, and
   * its next start tries again.
   */
  private async attachToDocumentClients(realm: string, scopeNames: string[]): Promise<void> {
    if (!this.cimdClients.enabled) return;
    try {
      const params = new URLSearchParams({ clientId: 'https://', search: 'true' });
      const res = await this.adminRequest('GET', adminPath`/admin/realms/${realm}/clients?${params}`);
      const clients = (await this.handleResponse<KeycloakClient[]>(res)) ?? [];
      const ours = clients.filter((c) => c.attributes?.[CIMD_CACHE_ATTRIBUTE] !== undefined && this.cimdClients.ids.has(c.clientId));
      if (ours.length === 0) return;
      const scopeIds = await this.realmScopeIds(realm);
      for (const client of ours) {
        const base = adminPath`/admin/realms/${realm}/clients/${client.id}/optional-client-scopes`;
        const held = await this.handleResponse<Array<{ name: string }>>(await this.adminRequest('GET', base));
        const missing = scopeNames.filter((name) => scopeIds.has(name) && !(held ?? []).some((scope) => scope.name === name));
        for (const name of missing) {
          const put = await this.adminRequest('PUT', adminPath`${base}/${scopeIds.get(name)!}`, {});
          await this.handleResponse<void>(put, 'ClientScope', name);
        }
        if (missing.length > 0) this.logger.info({ clientId: client.clientId, scopes: missing }, 'MCP scopes added to a metadata document\'s client');
      }
    } catch (err) {
      this.logger.warn({ err, scopes: scopeNames }, 'Could not bring the MCP scopes to the metadata documents\' clients; the app\'s next registration tries again');
    }
  }

  /**
   * Open anonymous dynamic client registration, bounded by policy.
   *
   * Keycloak ships an anonymous policy set whose `trusted-hosts` entry has an
   * empty allow-list and therefore rejects every anonymous registration. That
   * is the default, and it is why DCR is inert out of the box.
   *
   * TRUSTED HOSTS IS NARROWED, NOT DELETED. An earlier version deleted it,
   * and from then on any redirect URI at all was accepted — a registered
   * client could send the authorization code anywhere. Registrations do come
   * from anywhere (users' machines, the vendors' clouds), so the check on the
   * SENDER is switched off; the check on the client's URIs stays on, against
   * loopback, the MCP client vendors, the operator's list and the app's own.
   *
   * Every list here is a UNION with what the realm already has, because the
   * realm — and so the policy — is shared: a second MCP app used to replace
   * the first one's allowed scopes with its own.
   *
   * The provider id for "Allowed Client Scopes" is `allowed-client-templates`,
   * which is easy to miss.
   */
  private async openAnonymousRegistration(
    realm: string,
    scopeNames: string[],
    dcr: McpDcrConfig,
  ): Promise<void> {
    const anonymous = await this.anonymousPolicies(realm);

    const trusted = anonymous.find((c) => c.providerId === 'trusted-hosts');
    await this.setAnonymousPolicy(realm, anonymous, 'trusted-hosts', {
      'trusted-hosts': union(
        trusted?.config?.['trusted-hosts'],
        MCP_DCR_DEFAULT_TRUSTED_HOSTS,
        this.mcpTrustedHosts,
        dcr.trustedHosts,
      ),
      'host-sending-registration-request-must-match': ['false'],
      'client-uris-must-match': ['true'],
    });

    // The cap is the operator's, and a registration can only raise it — never
    // lower it, not even back to the operator's floor. The policy is
    // realm-wide and counts every client in the realm, so an app that declared
    // a small number used to starve every other app on the stack, and an app
    // registering after one that had raised the cap took it back down again.
    // Lowering it is the operator's act, in Keycloak's own admin console.
    await this.setAnonymousPolicy(realm, anonymous, 'max-clients', {
      'max-clients': [String(Math.max(this.mcpMaxClients, dcr.maxClients ?? 0, this.maxClientsOf(anonymous) ?? 0))],
    });

    // Consent defaults to on. A dynamically registered client that could skip
    // the user would be a client acting without anyone having agreed to it.
    if (dcr.consentRequired !== false) {
      await this.setAnonymousPolicy(realm, anonymous, 'consent-required', {});
    }

    // The important one: without it a registered client could request scopes
    // belonging to a different app in the same realm. Never shrunk here —
    // only `revokeMcp` takes an app's scopes out.
    const allowed = anonymous.find((c) => c.providerId === 'allowed-client-templates');
    await this.setAnonymousPolicy(realm, anonymous, 'allowed-client-templates', {
      'allowed-client-scopes': union(
        allowed?.config?.['allowed-client-scopes'],
        MCP_BASE_CLIENT_SCOPES,
        scopeNames,
      ),
      'allow-default-scopes': ['true'],
    });

    await this.ensureMcpPkcePolicy(realm);
  }

  /**
   * Bring the trusted hosts of this release, and the operator's, into a realm
   * that takes registrations already, at boot.
   *
   * The list is otherwise written only when an app with `mcp.dcr` registers.
   * A Keycloak that checks more URIs than the one before it comes with the
   * same update as the longer list, and until some app registered again it
   * would refuse clients the old one took. Hosts are only added.
   *
   * It opens nothing: a policy that still asks where a registration comes
   * from, as Keycloak ships it and as revoking the last app leaves it, takes
   * none, and opening it is `openAnonymousRegistration`'s business.
   */
  async ensureMcpTrustedHosts(): Promise<void> {
    if (!this.sharedRealmName) return;
    const realm = this.sharedRealmName;
    const anonymous = await this.anonymousPolicies(realm);
    const policy = anonymous.find((c) => c.providerId === 'trusted-hosts');
    if (policy?.config?.['host-sending-registration-request-must-match']?.[0] !== 'false') return;
    const now = policy.config['trusted-hosts'] ?? [];
    const wanted = union(now, MCP_DCR_DEFAULT_TRUSTED_HOSTS, this.mcpTrustedHosts);
    const added = wanted.filter((host) => !now.includes(host));
    if (added.length === 0) return;
    await this.setAnonymousPolicy(realm, anonymous, 'trusted-hosts', { ...policy.config, 'trusted-hosts': wanted });
    this.logger.info({ realm, added }, 'Added hosts that a registered MCP client may name');
  }

  /**
   * Raise the realm's Max Clients policy to the operator's cap, at boot.
   *
   * The policy is otherwise written only when an app with `mcp.dcr` registers,
   * so an operator who raised `MCP_DCR_MAX_CLIENTS` because the realm was
   * filling up would have had to redeploy an app as well before it took
   * effect. RAISE ONLY: an app may have declared more than the operator's
   * floor, and the gateway does not know the apps' declarations here. The cap
   * is never lowered by the gateway at all: lowering it is the operator's
   * act, in Keycloak's admin console.
   *
   * A realm with no Max Clients policy is left alone: registration there has
   * never been opened, and creating a policy is `openAnonymousRegistration`'s
   * business, together with the rest of the set.
   */
  async ensureMcpClientCap(): Promise<void> {
    if (!this.sharedRealmName) return;
    const realm = this.sharedRealmName;
    const anonymous = await this.anonymousPolicies(realm);
    const current = this.maxClientsOf(anonymous);
    if (current === null || current >= this.mcpMaxClients) return;
    await this.setAnonymousPolicy(realm, anonymous, 'max-clients', {
      ...(anonymous.find((c) => c.providerId === 'max-clients')?.config ?? {}),
      'max-clients': [String(this.mcpMaxClients)],
    });
    this.logger.info(
      { realm, from: current, to: this.mcpMaxClients },
      "Raised the realm's MCP client cap to MCP_DCR_MAX_CLIENTS",
    );
  }

  /** The anonymous Max Clients policy's number, or null when there is none or it is not a number. */
  private maxClientsOf(anonymous: KeycloakComponent[]): number | null {
    const raw = anonymous.find((c) => c.providerId === 'max-clients')?.config?.['max-clients']?.[0];
    const value = raw === undefined ? NaN : Number.parseInt(raw, 10);
    return Number.isFinite(value) && value > 0 ? value : null;
  }

  /** The realm's anonymous client-registration policies, as Keycloak holds them. */
  private async anonymousPolicies(realm: string): Promise<KeycloakComponent[]> {
    const res = await this.adminRequest(
      'GET',
      adminPath`/admin/realms/${realm}/components?type=${CLIENT_REGISTRATION_POLICY_TYPE}`,
    );
    const components = await this.handleResponse<KeycloakComponent[]>(res);
    return (components ?? []).filter((c) => c.subType === 'anonymous');
  }

  /**
   * PKCE for every anonymously registered client.
   *
   * A client profile carrying Keycloak's `pkce-enforcer` executor with
   * `auto-configure` on, and a client policy that applies it when the client
   * is created or updated anonymously (`client-updater-context` =
   * `ByAnonymous`). Auto-configure writes `pkce.code.challenge.method=S256`
   * onto the registered client, so from then on Keycloak refuses any
   * authorization request of that client without an S256 challenge.
   *
   * Merged BY NAME into the realm's lists: Keycloak's PUT replaces the whole
   * list, and an operator's own profiles and policies must survive every
   * boot. The profile is written first, because a policy naming a profile
   * that does not exist is refused.
   */
  private async ensureMcpPkcePolicy(realm: string): Promise<void> {
    await this.putClientPolicy(realm, {
      name: MCP_PKCE_POLICY,
      description: 'PKCE (S256) for clients registered anonymously, i.e. MCP clients. Managed by the SaaS Stack.',
      executors: [{ executor: 'pkce-enforcer', configuration: { 'auto-configure': true } }],
    }, {
      name: MCP_PKCE_POLICY,
      description: 'Applies mcp-dcr-pkce to every anonymous registration. Managed by the SaaS Stack.',
      enabled: true,
      conditions: [
        { condition: 'client-updater-context', configuration: { 'update-client-source': ['ByAnonymous'] } },
      ],
      profiles: [MCP_PKCE_POLICY],
    });
  }

  /**
   * One client profile and one client policy, merged by name into the realm's
   * lists. Written only where the realm does not say it already: this is asked
   * twice a minute, and every write throws Keycloak's copy of the realm away.
   */
  private async putClientPolicy(
    realm: string,
    profile: { name: string } & Record<string, unknown>,
    policy: { name: string } & Record<string, unknown>,
  ): Promise<void> {
    const base = adminPath`/admin/realms/${realm}/client-policies`;
    const profiles = await this.clientPolicyList(realm, 'profiles');
    if (!says(profiles.find((p) => p.name === profile.name), profile)) {
      const put = await this.adminRequest('PUT', adminPath`${base}/profiles`, {
        profiles: [...profiles.filter((p) => p.name !== profile.name), profile],
      });
      await this.handleResponse<void>(put, 'ClientProfile', profile.name);
      this.logger.info({ realm, profile: profile.name }, 'Client profile written');
    }

    const policies = await this.clientPolicyList(realm, 'policies');
    if (!says(policies.find((p) => p.name === policy.name), policy)) {
      const put = await this.adminRequest('PUT', adminPath`${base}/policies`, {
        policies: [...policies.filter((p) => p.name !== policy.name), policy],
      });
      await this.handleResponse<void>(put, 'ClientPolicy', policy.name);
      this.logger.info({ realm, policy: policy.name }, 'Client policy written');
    }
  }

  private async clientPolicyList(realm: string, kind: 'profiles' | 'policies'): Promise<Array<Record<string, unknown>>> {
    const res = await this.adminRequest('GET', adminPath`/admin/realms/${realm}/client-policies/${kind}`);
    const lists = await this.handleResponse<Partial<Record<typeof kind, Array<Record<string, unknown>>>>>(res);
    return lists?.[kind] ?? [];
  }

  /**
   * Let the listed clients sign in by their metadata document, or stop it
   * (docs/mcp.md, "Client ID Metadata Documents"). Asked at every start and
   * twice a minute after that (`CimdWatch`); writes only what is not so yet.
   *
   * One client policy does it: its condition says which `client_id`s Keycloak
   * may take for a document — https URLs on the listed documents' hosts — and
   * its executor fetches and checks the document. Keycloak matches hosts only;
   * the exact URLs are held at the authorization endpoint
   * (`checkAuthorizationRequest`).
   *
   * PKCE COMES FROM THE OTHER POLICY. Keycloak's condition for document
   * clients does not answer while a client is being created, so an enforcer
   * beside the document executor never ran. The creation does count as an
   * anonymous registration, and so `ensureMcpPkcePolicy` covers it.
   *
   * THE POLICY AND KEYCLOAK'S FEATURE GO TOGETHER. A Keycloak started without
   * `cimd` that finds this policy answers EVERY authorization request of the
   * realm with a 500, app sign-ins included (measured on 26.8.4). So it is
   * taken out as soon as the feature is not there, whatever the setting says.
   * An auth-gateway from before this policy does not know to: going back to
   * one needs the setting off first (docs/upgrading.md).
   *
   * True when documents work now, so that discovery may offer them.
   */
  async ensureMcpDocumentClients(): Promise<boolean> {
    if (!this.sharedRealmName) return false;
    const realm = this.sharedRealmName;

    const res = await this.fetchImpl(`${this.baseUrl}/realms/${realm}/.well-known/oauth-authorization-server`, {
      signal: AbortSignal.timeout(ADMIN_REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) throw new ProviderError('keycloak', `The realm's discovery document could not be read (${res.status})`);
    const supported = ((await res.json()) as Record<string, unknown>).client_id_metadata_document_supported === true;

    if (this.cimdClients.enabled && supported) {
      await this.ensureMcpPkcePolicy(realm);
      await this.putClientPolicy(realm, {
        name: MCP_CIMD_POLICY,
        description: 'Fetches and checks the metadata document of an MCP client. Managed by the SaaS Stack.',
        executors: [{
          executor: 'client-id-metadata-document',
          configuration: {
            'cimd-allow-http-scheme': false,
            // The hosts any URI in a document may name, not only its own.
            'cimd-allow-permitted-domains': union(this.cimdClients.hosts, MCP_CIMD_DOCUMENT_HOSTS, this.mcpTrustedHosts),
            // One document, one host for all its URIs: no vendor's is like that.
            'cimd-restrict-same-domain': false,
            'only-allow-confidential-client': false,
            // claude.ai's public client also lists the JWT bearer grant.
            'accept-public-client-with-confidential-client-only-grant': true,
          },
        }],
      }, {
        name: MCP_CIMD_POLICY,
        description: 'Applies mcp-cimd to a client_id that is the URL of a listed metadata document. Managed by the SaaS Stack.',
        enabled: true,
        conditions: [{
          condition: 'client-id-uri',
          configuration: {
            'client-id-uri-scheme': ['https'],
            'client-id-uri-allow-permitted-domains': [...this.cimdClients.hosts],
          },
        }],
        profiles: [MCP_CIMD_POLICY],
      });
      return true;
    }

    // The policy first: Keycloak refuses to drop a profile a policy names.
    for (const kind of ['policies', 'profiles'] as const) {
      const list = await this.clientPolicyList(realm, kind);
      const kept = list.filter((entry) => entry.name !== MCP_CIMD_POLICY);
      if (kept.length === list.length) continue;
      const put = await this.adminRequest('PUT', adminPath`/admin/realms/${realm}/client-policies/${kind}`, { [kind]: kept });
      await this.handleResponse<void>(put, 'ClientPolicy', MCP_CIMD_POLICY);
      this.logger.info({ realm, kind }, 'The policy for client metadata documents was taken out of the realm');
    }
    return false;
  }

  /**
   * Write one anonymous client-registration policy.
   *
   * An update REUSES the component Keycloak already has and replaces only its
   * config. Rebuilding the payload from scratch is what broke this the first
   * time: `parentId` has to be the realm's UUID, not its name, and sending the
   * name silently reparents the component — the policy disappears from the
   * realm and the protection it provided is gone with it. Keeping the existing
   * object means never having to know that.
   */
  private async setAnonymousPolicy(
    realm: string,
    existing: KeycloakComponent[],
    providerId: string,
    config: Record<string, string[]>,
  ): Promise<void> {
    const found = existing.find((c) => c.providerId === providerId);

    if (found) {
      const res = await this.adminRequest('PUT', adminPath`/admin/realms/${realm}/components/${found.id}`, {
        ...found,
        config,
      });
      if (!res.ok) {
        await this.handleResponse<void>(res, 'ClientRegistrationPolicy', providerId);
      }
      return;
    }

    const parentId = await this.realmId(realm);
    const res = await this.adminRequest('POST', adminPath`/admin/realms/${realm}/components`, {
      name: providerId,
      providerId,
      providerType: CLIENT_REGISTRATION_POLICY_TYPE,
      subType: 'anonymous',
      parentId,
      config,
    });
    if (!res.ok && res.status !== 409) {
      await this.handleResponse<void>(res, 'ClientRegistrationPolicy', providerId);
    }
  }

  async revokeMcp(tenantId: string, config: McpConfig): Promise<void> {
    const realm = this.getRealmName(tenantId);
    this.logger.info({ tenantId }, 'Revoking MCP authorization');

    // The body says which scopes, and it is only as good as whoever wrote it:
    // what belongs to another app or to Keycloak stays.
    const existing = await this.realmClientScopes(realm);
    const names = config.scopes.map((s) => s.name).filter((name) => {
      const found = existing.find((scope) => scope.name === name);
      if (!found) return true;
      try {
        this.refuseForeignMcpScope(found, tenantId, config.resourceUrl);
        return true;
      } catch (err) {
        this.logger.warn({ err, tenantId, scope: name }, "Not withdrawn: the scope is not this app's");
        return false;
      }
    });

    // Remove the scopes first. That is what actually cuts access: without them
    // no token can carry this app's audience, so every existing client — including
    // ones registered dynamically — loses the resource within one access-token
    // lifetime, without anything having to identify them. Deleting a scope
    // also drops it from the realm's default-optional list (Keycloak 26.7.3);
    // it is taken off that list explicitly first anyway, so the outcome does
    // not depend on the version doing that.
    for (const name of names) {
      const id = await this.findClientScopeId(realm, name);
      if (!id) {
        continue;
      }
      const unlisted = await this.adminRequest('DELETE', adminPath`/admin/realms/${realm}/default-optional-client-scopes/${id}`);
      if (!unlisted.ok && unlisted.status !== 404) {
        await this.handleResponse<void>(unlisted, 'ClientScope', name);
      }
      const res = await this.adminRequest('DELETE', adminPath`/admin/realms/${realm}/client-scopes/${id}`);
      if (!res.ok && res.status !== 404) {
        await this.handleResponse<void>(res, 'ClientScope', name);
      }
    }

    // Then this app's scopes leave the allowed list, and only this app's.
    const anonymous = await this.anonymousPolicies(realm);
    const allowed = anonymous.find((c) => c.providerId === 'allowed-client-templates');
    const remaining = (allowed?.config?.['allowed-client-scopes'] ?? []).filter((s) => !names.includes(s));
    if (allowed) {
      await this.setAnonymousPolicy(realm, anonymous, 'allowed-client-templates', {
        ...(allowed.config ?? {}),
        'allowed-client-scopes': remaining,
      });
    }

    // Registration closes only when nobody still uses it: when no scope left
    // on the allowed list is another app's MCP scope — one carrying the
    // audience mapper. Closing it on every revoke locked out every other MCP
    // app on the stack.
    const mcpScopes = new Set(await this.mcpScopeNames(realm));
    const stillServed = remaining.filter((s) => mcpScopes.has(s));
    if (stillServed.length === 0) {
      await this.closeAnonymousRegistration(realm);
    } else {
      this.logger.info({ tenantId, stillServed }, 'Anonymous registration stays open for the other MCP apps');
    }

    // Last, and best effort: the scopes are already gone, which is what cut
    // access. Their consent texts and the app's CLI client go with the MCP
    // declaration; a failure here must not undo or stop any step above.
    for (const name of names) {
      const key = mcpScopeTextKey(name);
      if (!key) continue;
      try {
        await this.convergeRealmTexts(realm, key, new Map());
      } catch (err) {
        this.logger.warn({ err, tenantId, scope: name }, 'Could not remove an MCP scope\'s consent texts while revoking MCP authorization');
      }
    }
    try {
      await this.deleteMcpCliClients(realm, tenantId);
    } catch (err) {
      this.logger.warn({ err, tenantId }, 'Could not delete the MCP CLI client while revoking MCP authorization');
    }
  }

  /** The names of the realm's client scopes that carry the MCP audience mapper. */
  private async mcpScopeNames(realm: string): Promise<string[]> {
    return (await this.realmClientScopes(realm)).filter(carriesMcpAudience).map((s) => s.name);
  }

  /**
   * Put Keycloak's Trusted Hosts policy back into its locked shape, which is
   * what makes anonymous registration refuse again: an empty host allow-list
   * with both match flags on rejects everything, and is exactly what a fresh
   * realm ships with. A narrowed policy is updated in place; a deleted one
   * (an earlier version of this code deleted it) is recreated.
   */
  private async closeAnonymousRegistration(realm: string): Promise<void> {
    const anonymous = await this.anonymousPolicies(realm);
    await this.setAnonymousPolicy(realm, anonymous, 'trusted-hosts', {
      'trusted-hosts': [],
      'host-sending-registration-request-must-match': ['true'],
      'client-uris-must-match': ['true'],
    });
    this.logger.info({ realm }, 'Anonymous client registration locked again');
  }

  /** The realm's internal id, which is what a component's parentId must be. */
  private async realmId(realm: string): Promise<string> {
    const res = await this.adminRequest('GET', adminPath`/admin/realms/${realm}`);
    const r = await this.handleResponse<{ id: string }>(res, 'Tenant', realm);
    return r.id;
  }

  // ── The client register, for the DCR janitor ─────────────────
  //
  // What `services/dcr-janitor.ts` reads and deletes, and nothing more. Kept
  // off the AuthProvider interface on purpose: "which clients registered
  // themselves, and are they in use" is a question about Keycloak's model,
  // and the janitor is only built in front of this adapter.
  //
  // Every call throws on anything but a clean answer. The janitor treats a
  // throw as "don't know", and a client it does not know about is kept.

  /**
   * Every client in the realm, as `{id, clientId}`, read in pages.
   *
   * A realm near its cap holds thousands of clients, and one unpaged list of
   * full representations is a large answer for a question that needs two
   * fields. A client that appears on two pages (one registered while the
   * pages were read) is listed once.
   */
  async listRealmClients(tenantId: string): Promise<RealmClient[]> {
    const realm = this.getRealmName(tenantId);
    const seen = new Map<string, RealmClient>();
    for (let page = 0; page < CLIENT_LIST_MAX_PAGES; page++) {
      const params = new URLSearchParams({
        briefRepresentation: 'true',
        first: String(page * CLIENT_LIST_PAGE_SIZE),
        max: String(CLIENT_LIST_PAGE_SIZE),
      });
      const res = await this.adminRequest('GET', adminPath`/admin/realms/${realm}/clients?${params}`);
      const clients = (await this.handleResponse<KeycloakClient[]>(res)) ?? [];
      for (const c of clients) {
        if (typeof c.id === 'string' && typeof c.clientId === 'string') {
          const fromDocument = c.attributes?.[CIMD_CACHE_ATTRIBUTE] !== undefined;
          seen.set(c.id, { id: c.id, clientId: c.clientId, ...(fromDocument ? { fromDocument } : {}) });
        }
      }
      if (clients.length < CLIENT_LIST_PAGE_SIZE) return [...seen.values()];
    }
    throw new ProviderError('keycloak', `The realm lists more than ${CLIENT_LIST_MAX_PAGES * CLIENT_LIST_PAGE_SIZE} clients`);
  }

  /**
   * How many user sessions and offline sessions a client holds right now.
   *
   * A registered MCP client that anyone still uses holds one or the other:
   * an online session while a person is working with it, an offline session
   * for as long as it keeps a refresh token issued for `offline_access`.
   */
  async clientSessionCounts(tenantId: string, internalId: string): Promise<{ online: number; offline: number }> {
    const base = adminPath`/admin/realms/${this.getRealmName(tenantId)}/clients/${internalId}`;
    const count = async (path: string): Promise<number> => {
      const res = await this.adminRequest('GET', adminPath`${base}/${path}`);
      const body = await this.handleResponse<{ count?: unknown }>(res, 'Client', internalId);
      const value = Number(body?.count);
      // An answer that is not a count is not a zero: deleting on it would be
      // deleting on a guess.
      if (!Number.isInteger(value) || value < 0) {
        throw new ProviderError('keycloak', `Keycloak answered ${path} for client ${internalId} without a count`);
      }
      return value;
    };
    return { online: await count('session-count'), offline: await count('offline-session-count') };
  }

  /**
   * Delete one client by its internal id. Keycloak takes its consents and
   * sessions with it. A client that is already gone is not an error: gone is
   * what the caller asked for.
   */
  async deleteClientByInternalId(tenantId: string, internalId: string): Promise<void> {
    const res = await this.adminRequest(
      'DELETE',
      adminPath`/admin/realms/${this.getRealmName(tenantId)}/clients/${internalId}`,
    );
    if (res.status === 404) return;
    await this.handleResponse<void>(res, 'Client', internalId);
  }

  // ── The metadata documents' clients, for CimdWatch ──────────────

  /**
   * The clients Keycloak made from a document that is not listed. With
   * `enough`, it stops reading once it has that many: Keycloak answers with
   * everything it knows about each client, and whoever only asks whether there
   * is a crowd should not have to wait for all of it.
   */
  async unlistedDocumentClients(enough = Infinity): Promise<RealmClient[]> {
    if (!this.sharedRealmName) return [];
    const found = new Map<string, RealmClient>();
    for (let first = 0; first < URL_CLIENTS_PER_LOOK && found.size < enough; first += URL_CLIENT_PAGE_SIZE) {
      const params = new URLSearchParams({ clientId: 'https://', search: 'true', first: String(first), max: String(URL_CLIENT_PAGE_SIZE) });
      const res = await this.adminRequest('GET', adminPath`/admin/realms/${this.sharedRealmName}/clients?${params}`);
      const page = (await this.handleResponse<KeycloakClient[]>(res)) ?? [];
      for (const c of page) {
        if (c.attributes?.[CIMD_CACHE_ATTRIBUTE] !== undefined && !this.cimdClients.ids.has(c.clientId)) {
          found.set(c.id, { id: c.id, clientId: c.clientId, fromDocument: true });
        }
      }
      if (page.length < URL_CLIENT_PAGE_SIZE) break;
    }
    return [...found.values()];
  }

  /** The internal ids of the realm's clients that hold an online or an offline session, in one call. */
  async clientsWithSessions(): Promise<ReadonlySet<string>> {
    if (!this.sharedRealmName) return new Set();
    const res = await this.adminRequest('GET', adminPath`/admin/realms/${this.sharedRealmName}/client-session-stats`);
    const stats = await this.handleResponse<Array<{ id?: unknown }>>(res);
    if (!Array.isArray(stats)) throw new ProviderError('keycloak', 'Keycloak answered client-session-stats without a list');
    return new Set(stats.map((s) => s.id).filter((id): id is string => typeof id === 'string'));
  }

  async deleteDocumentClient(client: RealmClient): Promise<void> {
    if (this.sharedRealmName) await this.deleteClientByInternalId(this.sharedRealmName, client.id);
  }

  /** Whether Keycloak is up and serves requests at all. */
  async answers(): Promise<boolean> {
    const up = await this.fetchImpl(`${this.baseUrl}/realms/master`, { signal: AbortSignal.timeout(3_000) })
      .then((res) => res.ok, () => false);
    // The next one may have another database, and another administrator in it.
    if (!up) this.bootstrapAdminRefused = false;
    return up;
  }

  /** The anonymous Max Clients policy's cap, or null when the realm has no such policy. */
  async anonymousMaxClients(tenantId: string): Promise<number | null> {
    return this.maxClientsOf(await this.anonymousPolicies(this.getRealmName(tenantId)));
  }

  // ── Theme Operations ──────────────────────────────────────────

  async setTheme(tenantId: string, theme: ThemeConfig): Promise<void> {
    this.logger.info({ tenantId }, 'Setting theme');

    if (this.sharedRealmName) {
      // Shared realm mode: store theme as client attributes
      const clientId = `${tenantId}-app`;
      const findRes = await this.adminRequest(
        'GET',
        adminPath`/admin/realms/${this.sharedRealmName}/clients?clientId=${clientId}`,
      );
      const clients = await this.handleResponse<KeycloakClient[]>(findRes);

      if (!clients || clients.length === 0) {
        throw new NotFoundError('Client', clientId);
      }

      const internalId = clients[0].id;
      const existingAttrs = (clients[0] as KeycloakClient & { attributes?: Record<string, string> }).attributes ?? {};
      const brandingAttrs = this.themeToAttributes(theme);
      const mergedAttrs = { ...existingAttrs, ...brandingAttrs };

      const res = await this.adminRequest(
        'PUT',
        adminPath`/admin/realms/${this.sharedRealmName}/clients/${internalId}`,
        { attributes: mergedAttrs },
      );
      await this.handleResponse<void>(res, 'Client', clientId);
      return;
    }

    const res = await this.updateRealm(this.getRealmName(tenantId), {
      attributes: this.themeToAttributes(theme),
    });
    await this.handleResponse<void>(res, 'Tenant', tenantId);
  }

  async getTheme(tenantId: string): Promise<ThemeConfig> {
    if (this.sharedRealmName) {
      // Shared realm mode: read theme from client attributes
      const clientId = `${tenantId}-app`;
      const findRes = await this.adminRequest(
        'GET',
        adminPath`/admin/realms/${this.sharedRealmName}/clients?clientId=${clientId}`,
      );
      const clients = await this.handleResponse<KeycloakClient[]>(findRes);

      if (!clients || clients.length === 0) {
        throw new NotFoundError('Client', clientId);
      }

      const attrs = (clients[0] as KeycloakClient & { attributes?: Record<string, string> }).attributes ?? {};
      return this.attributesToTheme(attrs);
    }

    const res = await this.adminRequest('GET', adminPath`/admin/realms/${this.getRealmName(tenantId)}`);
    const realmData = await this.handleResponse<{ attributes?: Record<string, string> }>(
      res,
      'Tenant',
      tenantId,
    );

    return this.attributesToTheme(realmData.attributes ?? {});
  }

  // ── Password Operations ───────────────────────────────────────

  async setPassword(tenantId: string, userId: string, password: string, temporary: boolean): Promise<void> {
    this.logger.info({ tenantId, userId, temporary }, 'Setting password');
    const res = await this.adminRequest(
      'PUT',
      adminPath`/admin/realms/${this.getRealmName(tenantId)}/users/${userId}/reset-password`,
      {
        type: 'password',
        value: password,
        temporary,
      },
    );
    await this.handleResponse<void>(res, 'User', userId);
  }

  async resetPassword(tenantId: string, userId: string): Promise<void> {
    this.logger.info({ tenantId, userId }, 'Sending password reset email');
    const res = await this.adminRequest(
      'PUT',
      adminPath`/admin/realms/${this.getRealmName(tenantId)}/users/${userId}/execute-actions-email`,
      ['UPDATE_PASSWORD'],
    );
    await this.handleResponse<void>(res, 'User', userId);
  }

  async sendVerifyEmail(tenantId: string, userId: string): Promise<void> {
    this.logger.info({ tenantId, userId }, 'Sending email verification');
    const res = await this.adminRequest(
      'PUT',
      adminPath`/admin/realms/${this.getRealmName(tenantId)}/users/${userId}/execute-actions-email`,
      ['VERIFY_EMAIL'],
    );
    await this.handleResponse<void>(res, 'User', userId);
  }

  // ── Private Helpers ───────────────────────────────────────────

  /**
   * Put Keycloak's own terms step in the state this deployment needs, and
   * prove it is in it.
   *
   * ONE RULE: NEVER RETIRE WHAT YOU DO NOT REPLACE. Exactly one mechanism asks
   * for the platform terms on any given realm, and which one it is depends on
   * whether the stack's consent gate actually runs here:
   *
   *   - `gateOwnsPlatformTerms` — the gate is configured AND this deployment
   *     is in shared-realm mode, so the gate is in the sign-in path. Keycloak's
   *     step is DISABLED, for the reasons below.
   *   - otherwise — no gate reaches this realm. Keycloak's own step is ENABLED
   *     and marked default, which is what this method did before the gate
   *     shipped. Worse than the gate in every way listed below, and infinitely
   *     better than nothing.
   *
   * The second case is not hypothetical. It is every per-tenant-realm
   * deployment (`SHARED_REALM_NAME` unset — the gate is only constructed in
   * shared-realm mode), and every stack run with `CONSENT_GATE_ENABLED=false`.
   * Both of those spent one release retiring a step nothing replaced, and so
   * collected no terms acceptance at all.
   *
   * ── Why the gate is the better mechanism where it runs ──
   *
   * Consent is stack state -- two documents, versioned, recorded in
   * `platform_db` and collected by the gateway's own gate -- and two
   * mechanisms for one concept is how they drift. Here they would drift in the
   * worst direction: Keycloak would collect a platform acceptance it records
   * without a version, the gate would find no versioned record and ask again,
   * and a user would accept the platform terms twice on one sign-in.
   *
   * Three things get better by retiring it WHERE THE GATE REPLACES IT, which
   * is why that is not a reluctant trade:
   *
   *   - THE GAP CLOSES. `defaultAction` was applied when a user was CREATED
   *     and never re-evaluated, so every account that predated it signed in
   *     with no terms step for ever, and closing that needed a deliberate
   *     backfill nothing in this repo ran. The gate evaluates consent on every
   *     sign-in, so those users are asked the first time they come back.
   *   - DIRECT GRANTS WORK AGAIN. Keycloak refuses a password grant for a user
   *     with a pending required action (`invalid_grant: Account is not fully
   *     set up`), which is why every service identity had to be excluded from
   *     that backfill and why the e2e suites had to walk a whole browser
   *     sign-in before they could mint a token.
   *   - THE WORDING STOPS BEING A JAVA RESOURCE BUNDLE. The gate renders from
   *     TypeScript in twenty-two locales; the required action rendered from
   *     `messages_*.properties` and needed a Keycloak restart to change.
   *
   * The read-back stays for the reason it was written: a 204 says the request
   * was accepted, not that the realm has the state. A realm that answers
   * otherwise is logged at `error`. It runs in BOTH directions — a realm that
   * did not take the enable is a realm asking nobody for anything, which is
   * the failure this whole method exists to stop.
   *
   * The realm's `termsUrl` theme property, `terms.ftl` and the `termsText`
   * message keys stay in the image. They cost nothing, and they are what a
   * realm the gate does not reach renders its step from.
   */
  private async ensureTermsRequiredAction(realmName: string): Promise<void> {
    const alias = 'TERMS_AND_CONDITIONS';
    const path = adminPath`/admin/realms/${realmName}/authentication/required-actions/${alias}`;
    // The gate replaces it, or it does not. There is no third state, and
    // nothing else in this class may decide differently.
    const wanted = !this.gateOwnsPlatformTerms;

    const res = await this.adminRequest('PUT', path, {
      alias,
      name: 'Terms and Conditions',
      providerId: alias,
      enabled: wanted,
      defaultAction: wanted,
      priority: 20,
    });
    if (!res.ok) {
      this.logger.error(
        { realm: realmName, status: res.status, alias, wanted },
        wanted
          ? "Failed to enable Keycloak's TERMS_AND_CONDITIONS required action; this realm has NO consent gate, so nothing is asking for the platform terms"
          : "Failed to retire Keycloak's TERMS_AND_CONDITIONS required action; users may be asked for the platform terms twice",
      );
      return;
    }

    const check = await this.adminRequest('GET', path);
    if (!check.ok) {
      this.logger.error(
        { realm: realmName, status: check.status, alias },
        "Keycloak's TERMS_AND_CONDITIONS required action could not be read back; its state is unknown",
      );
      return;
    }
    const action = (await check.json()) as { enabled?: boolean; defaultAction?: boolean };
    if (action.enabled === wanted && action.defaultAction === wanted) {
      this.logger.info(
        { realm: realmName, alias, enabled: wanted },
        wanted
          ? "No consent gate reaches this realm, so Keycloak's own terms step owns the platform terms"
          : "Keycloak's own terms step is off; the stack consent gate owns the platform terms",
      );
      return;
    }
    this.logger.error(
      { realm: realmName, alias, wanted, enabled: action.enabled, defaultAction: action.defaultAction },
      wanted
        ? "Keycloak's TERMS_AND_CONDITIONS required action did not read back as enabled; nothing is asking this realm's users for the platform terms"
        : "Keycloak's TERMS_AND_CONDITIONS required action did not read back as disabled; users may be asked for the platform terms twice",
    );
  }

  /**
   * Make the consent gate's return URL a valid redirect on every app client.
   *
   * The gate has to sit BETWEEN Keycloak finishing a login and the app
   * receiving its code, and the only way to be there is for Keycloak to hand
   * the browser back to the gateway. Keycloak only redirects to a URI the
   * client has registered, so the gateway registers one on each of them --
   * once, converged at boot and on every client it creates.
   *
   * The login itself still runs under THE APP'S OWN CLIENT, which is what
   * keeps the login page branded for the app: the stack's login theme's
   * `branding.ftl` reads `client.clientId` and fetches `/branding/<clientId>`.
   * Doing the login hop under the gateway's own client would have avoided this
   * method entirely and shown every user the wrong brand.
   *
   * Keycloak's built-in clients are skipped: nothing signs into an app through
   * `account` or `security-admin-console`, and widening their redirect lists
   * would buy nothing.
   */
  async ensureConsentRedirectUri(realmName: string, returnUri: string): Promise<void> {
    const res = await this.adminRequest('GET', adminPath`/admin/realms/${realmName}/clients`);
    if (!res.ok) {
      this.logger.warn(
        { realm: realmName, status: res.status },
        'Could not list clients to converge the consent gate return URI',
      );
      return;
    }
    const clients = (await res.json()) as ConsentReturnClient[];
    for (const client of clients) await this.registerConsentReturnUri(realmName, client, returnUri);
  }

  /**
   * The same for one client, when a sign-in is about to need it there.
   *
   * The start-up pass covers every client that exists when the gateway
   * starts, and the adapter adds the URI to every client it writes later. The
   * admin portal writes its own client, when IT starts: on a first
   * installation that is after the gateway, and Keycloak refused the portal's
   * first sign-in ("Invalid parameter: redirect_uri") until the gateway was
   * restarted. The gate calls this before its first login hop for a client.
   */
  async ensureConsentRedirectUriOn(realmName: string, clientId: string, returnUri: string): Promise<boolean> {
    const res = await this.adminRequest(
      'GET',
      adminPath`/admin/realms/${realmName}/clients?clientId=${clientId}`,
    );
    if (!res.ok) {
      this.logger.warn(
        { realm: realmName, clientId, status: res.status },
        'Could not read the client to register the consent gate return URI',
      );
      return false;
    }
    const client = ((await res.json()) as ConsentReturnClient[]).find((c) => c.clientId === clientId);
    if (!client) return false;
    return this.registerConsentReturnUri(realmName, client, returnUri);
  }

  /** Add the gate's return URI to one client; true once it carries it or needs none. */
  private async registerConsentReturnUri(
    realmName: string,
    client: ConsentReturnClient,
    returnUri: string,
  ): Promise<boolean> {
    if (CONSENT_RETURN_BUILT_IN_CLIENTS.has(client.clientId)) return true;
    if (client.standardFlowEnabled === false) return true;
    // An app's CLI client signs in on loopback and never through the
    // gate's return URL (an MCP flow's login hop runs under the app's own
    // client); widening it would only make its redirect list drift from
    // what upsertMcpCliClient converges.
    if (client.attributes?.[MCP_CLI_CLIENT_APP_ATTRIBUTE] !== undefined) return true;
    // Nor does a client made from a metadata document, whose redirect list is
    // the document's and is written again whenever Keycloak refreshes it.
    if (client.attributes?.[CIMD_CACHE_ATTRIBUTE] !== undefined) return true;
    const uris = client.redirectUris ?? [];
    if (uris.includes(returnUri)) return true;
    const put = await this.adminRequest('PUT', adminPath`/admin/realms/${realmName}/clients/${client.id}`, {
      redirectUris: [...uris, returnUri],
    });
    if (put.ok) {
      this.logger.info(
        { realm: realmName, clientId: client.clientId },
        'Consent gate return URI registered on client',
      );
      return true;
    }
    this.logger.warn(
      { realm: realmName, clientId: client.clientId, status: put.status },
      'Could not register the consent gate return URI; sign-ins for this client are not gated',
    );
    return false;
  }

  /**
   * Narrow the role scope of every app client of a realm to the realm roles
   * and the client's own roles -- converged at start-up, on every client the
   * adapter creates, and by the consent gate once per client before its first
   * login hop (a client written after the start: the admin portal's, on a
   * first installation).
   *
   * Keycloak's default, `fullScopeAllowed`, puts every role a user holds into
   * every client's token, the `account` client's `manage-account` among them,
   * and that role (with the `account` audience it brings) opens the Account
   * REST API to the token. Any app on the stack that held a user's access
   * token could list and end the user's sessions everywhere, remove their
   * second factor, unlink an identity provider or withdraw their consent to
   * other apps. No app needs it: apps send people to the account console.
   *
   * The realm roles stay, because the SDKs hand them to apps
   * (`realm_access.roles`): they are scope-mapped BEFORE the scope is
   * narrowed, never after, and a realm role created later is mapped at the
   * next start. The one left out is `default-roles-<realm>`, the composite
   * that carries the account roles. Existing refresh and offline tokens keep
   * working -- Keycloak 26 stores no roles in them (checked on 26.8.2) -- and
   * the next refresh simply issues the narrower token.
   *
   * Left alone: Keycloak's own clients, and a client that is narrow without
   * the stack's marker (an MCP CLI client, a dynamically registered one):
   * narrow by design, it must not gain realm roles it never had.
   */
  async ensureNarrowRoleScope(realmName: string): Promise<void> {
    const res = await this.adminRequest('GET', adminPath`/admin/realms/${realmName}/clients`);
    if (!res.ok) {
      this.logger.warn({ realm: realmName, status: res.status }, 'Could not list clients to narrow their role scope');
      return;
    }
    const clients = (await res.json()) as RoleScopeClient[];
    const roles = await this.realmRolesForAppScope(realmName);
    if (!roles) return;
    for (const client of clients) await this.narrowRoleScope(realmName, client, roles);
  }

  /** The same for one client. True once it is narrow or needs no change; false when absent or not written. */
  async ensureNarrowRoleScopeOn(realmName: string, clientId: string): Promise<boolean> {
    const res = await this.adminRequest(
      'GET',
      adminPath`/admin/realms/${realmName}/clients?clientId=${clientId}`,
    );
    if (!res.ok) {
      this.logger.warn({ realm: realmName, clientId, status: res.status }, 'Could not read the client to narrow its role scope');
      return false;
    }
    const client = ((await res.json()) as RoleScopeClient[]).find((c) => c.clientId === clientId);
    if (!client) return false;
    const roles = await this.realmRolesForAppScope(realmName);
    if (!roles) return false;
    return this.narrowRoleScope(realmName, client, roles);
  }

  /** The realm roles an app's token keeps: all of them but the default-roles composite. */
  private async realmRolesForAppScope(realmName: string): Promise<RealmRoleRef[] | null> {
    const res = await this.adminRequest('GET', adminPath`/admin/realms/${realmName}/roles?briefRepresentation=true`);
    if (!res.ok) {
      this.logger.warn({ realm: realmName, status: res.status }, 'Could not list the realm roles; role scopes left as they are');
      return null;
    }
    return ((await res.json()) as RealmRoleRef[])
      .filter((r) => r.name !== `default-roles-${realmName}`)
      .map((r) => ({ id: r.id, name: r.name }));
  }

  private async narrowRoleScope(realmName: string, client: RoleScopeClient, roles: RealmRoleRef[]): Promise<boolean> {
    if (CONSENT_RETURN_BUILT_IN_CLIENTS.has(client.clientId)) return true;
    const marked = client.attributes?.[ROLE_SCOPE_ATTRIBUTE] === ROLE_SCOPE_REALM_ROLES;
    if (client.fullScopeAllowed === false && !marked) return true;

    // Map first: a client narrowed before its realm roles are mapped would
    // issue tokens without them in between, or for good if the mapping failed.
    const mappings = adminPath`/admin/realms/${realmName}/clients/${client.id}/scope-mappings/realm`;
    const held = await this.adminRequest('GET', mappings);
    if (!held.ok) {
      this.logger.warn({ realm: realmName, clientId: client.clientId, status: held.status }, 'Could not read the client\'s role scope; left as it is');
      return false;
    }
    const heldNames = new Set(((await held.json()) as RealmRoleRef[]).map((r) => r.name));
    const missing = roles.filter((r) => !heldNames.has(r.name));
    if (missing.length > 0) {
      const add = await this.adminRequest('POST', mappings, missing);
      if (!add.ok) {
        this.logger.warn(
          { realm: realmName, clientId: client.clientId, status: add.status },
          'Could not map the realm roles onto the client; its role scope stays full',
        );
        return false;
      }
    }
    if (client.fullScopeAllowed === false) return true; // marked: narrow already, realm roles topped up

    // Keycloak merges the attribute map on PUT, so the marker goes alone.
    const put = await this.adminRequest('PUT', adminPath`/admin/realms/${realmName}/clients/${client.id}`, {
      fullScopeAllowed: false,
      attributes: { [ROLE_SCOPE_ATTRIBUTE]: ROLE_SCOPE_REALM_ROLES },
    });
    if (!put.ok) {
      this.logger.warn({ realm: realmName, clientId: client.clientId, status: put.status }, 'Could not narrow the client\'s role scope');
      return false;
    }
    this.logger.info({ realm: realmName, clientId: client.clientId }, 'Role scope narrowed to the realm roles and the client\'s own');
    return true;
  }

  /**
   * Turn off the password grant on a realm's public `admin-cli` client.
   *
   * Keycloak creates it in every realm with the grant on, and it needs no
   * secret: anyone who knows a user's password gets a token for it without a
   * login page -- past the consent gate and every step a browser login adds.
   * Nothing on the stack signs in through it in an app realm; the gateway's
   * own bootstrap uses `admin-cli` in `master`, which this never touches.
   */
  async ensureNoAdminCliPasswordGrant(realmName: string): Promise<void> {
    if (realmName === 'master') return;
    const res = await this.adminRequest('GET', adminPath`/admin/realms/${realmName}/clients?clientId=admin-cli`);
    if (!res.ok) {
      this.logger.warn({ realm: realmName, status: res.status }, 'Could not read admin-cli to turn off its password grant');
      return;
    }
    const client = ((await res.json()) as Array<{ id: string; clientId: string; directAccessGrantsEnabled?: boolean }>)
      .find((c) => c.clientId === 'admin-cli');
    if (!client || client.directAccessGrantsEnabled === false) return;
    const put = await this.adminRequest('PUT', adminPath`/admin/realms/${realmName}/clients/${client.id}`, {
      directAccessGrantsEnabled: false,
    });
    if (put.ok) this.logger.info({ realm: realmName }, 'Password grant turned off on admin-cli');
    else this.logger.warn({ realm: realmName, status: put.status }, 'Could not turn off the password grant on admin-cli');
  }

  /**
   * End every session a user has.
   *
   * What a DECLINE has to do. The user authenticated -- that is how the gate
   * knows who they are -- but they refused the terms, so they must not be left
   * holding a single-sign-on session that every other app on the stack would
   * silently honour.
   */
  async endUserSessions(tenantId: string, userId: string): Promise<void> {
    const res = await this.adminRequest(
      'POST',
      adminPath`/admin/realms/${this.getRealmName(tenantId)}/users/${userId}/logout`,
    );
    if (!res.ok) {
      this.logger.error(
        { tenantId, userId, status: res.status },
        'Could not end the session of a user who declined the terms; they may still be signed in elsewhere',
      );
    }
  }

  /**
   * NO "REVIEW PROFILE" FORM AFTER A SOCIAL LOGIN (2026-10-25).
   *
   * In the default "first broker login" flow the form appears when the
   * identity provider leaves out a required attribute, typically a Microsoft
   * work account with no surname. Submitting it lowercases the email, but
   * Keycloak 26.7.3 compares that with the address exactly as the provider
   * sent it. So `Max.Muster@example.com` counts as CHANGED, `trustEmail` is not
   * applied, and a person who signed in with a verified Microsoft account
   * gets a verification mail. This was reproduced on a local 26.7.3; an
   * all-lowercase address, or one with every attribute present, never hit it.
   *
   * With the form `off`, the user is created at once with the email
   * lowercased and verified. A missing name is asked for by VERIFY_PROFILE
   * right after, and again at the next sign-in if that page was abandoned.
   * Converged on every boot because the flow is the stack's, not the
   * operator's. Never fatal: a form too many costs a mail, not a sign-in.
   */
  private async ensureNoBrokerReviewProfile(realmName: string): Promise<void> {
    const key = 'update.profile.on.first.login';
    try {
      const flow = 'first broker login';
      const execRes = await this.adminRequest('GET', adminPath`/admin/realms/${realmName}/authentication/flows/${flow}/executions`);
      if (!execRes.ok) throw new Error(`the first broker login flow answered ${execRes.status}`);
      const executions = (await execRes.json()) as Array<{ id: string; providerId?: string; authenticationConfig?: string }>;
      const review = executions.find((e) => e.providerId === 'idp-review-profile');
      // An operator who took the step out of the flow has no form to turn off.
      if (!review) return;

      let res: Response;
      if (review.authenticationConfig) {
        const cfgRes = await this.adminRequest('GET', adminPath`/admin/realms/${realmName}/authentication/config/${review.authenticationConfig}`);
        if (!cfgRes.ok) throw new Error(`the review profile config answered ${cfgRes.status}`);
        const cfg = (await cfgRes.json()) as { id: string; alias?: string; config?: Record<string, string> };
        if (cfg.config?.[key] === 'off') return;
        res = await this.adminRequest('PUT', adminPath`/admin/realms/${realmName}/authentication/config/${cfg.id}`, {
          ...cfg,
          config: { ...(cfg.config ?? {}), [key]: 'off' },
        });
      } else {
        res = await this.adminRequest('POST', adminPath`/admin/realms/${realmName}/authentication/executions/${review.id}/config`, {
          alias: 'review profile config',
          config: { [key]: 'off' },
        });
      }
      if (!res.ok) throw new Error(`writing the review profile config answered ${res.status}`);
      this.logger.info({ realm: realmName }, 'First broker login: the review profile form is off');
    } catch (err) {
      this.logger.warn({ err, realm: realmName }, 'Could not turn the review profile form off; a social sign-in may still be asked to verify its email');
    }
  }

  /**
   * A MICROSOFT ACCOUNT'S ADDRESS IS PROVEN BY MAIL, unless the provider is
   * limited to one organisation.
   *
   * Keycloak reads the address from Graph's `mail`, which the administrator of
   * the account's own organisation fills in and Microsoft does not check. The
   * provider takes accounts of any organisation until a tenant is named, so
   * with `trustEmail` a stranger's entry would count as a verified address in
   * every app. Without it Keycloak sends its own verification mail, once, on
   * the first sign-in; accounts that exist are not asked again.
   *
   * An operator whose people all come from one organisation sets the
   * provider's tenant id in Keycloak; `trustEmail` is theirs from there on.
   *
   * Converged on every boot, because the portal wrote `trustEmail` for every
   * provider until this rule. Never fatal, like the step above.
   */
  private async ensureMicrosoftEmailsProven(realmName: string): Promise<void> {
    try {
      const instances = adminPath`/admin/realms/${realmName}/identity-provider/instances`;
      const res = await this.adminRequest('GET', instances);
      if (!res.ok) throw new Error(`the identity providers answered ${res.status}`);
      for (const { alias, providerId, trustEmail, config } of (await res.json()) as KeycloakIdp[]) {
        if (providerId !== 'microsoft' || trustEmail !== true || namesOneTenant(config?.tenantId)) continue;
        const path = adminPath`${instances}/${alias}`;
        const read = await this.adminRequest('GET', path);
        if (!read.ok) throw new Error(`the identity provider ${alias} answered ${read.status}`);
        // The secret comes back masked, and Keycloak keeps the stored one for the mask.
        const written = await this.adminRequest('PUT', path, { ...((await read.json()) as KeycloakIdp), trustEmail: false });
        if (!written.ok) throw new Error(`writing the identity provider ${alias} answered ${written.status}`);
        this.logger.info(
          { realm: realmName, alias },
          'Microsoft sign-in: a new account confirms its address by mail, because any organisation can enter any address',
        );
      }
    } catch (err) {
      this.logger.warn({ err, realm: realmName }, 'Could not check whether Microsoft sign-ins confirm their address; the next start tries again');
    }
  }

  /**
   * KEYCLOAK'S OWN "DELETE ACCOUNT" IS OFF.
   *
   * It removes the Keycloak identity and nothing else: no app is told, and
   * PayGate's subscriptions and the consent records stay under an id nobody
   * can look up any more. A suspension could not reach such an account either.
   * The deletion a person can order is the portal's `/account/delete`, which
   * runs platform-api's erasure over every app before the identity goes (see
   * docs/authentication.md, "Data export and deletion"); the SDKs link there.
   *
   * Earlier releases switched the step on for its button in the account
   * console and led the button to that page. But the step itself takes the
   * form's answer from whoever sends it, so with the step on, the identity
   * alone could still go. Off, Keycloak refuses it and the console does not
   * show the button. The `delete-account` role that everybody was given then
   * opens nothing without the step.
   */
  private async disableDeleteAccount(realmName: string): Promise<void> {
    const path = adminPath`/admin/realms/${realmName}/authentication/required-actions/delete_account`;
    try {
      const res = await this.adminRequest('GET', path);
      if (res.status === 404) return;
      if (!res.ok) throw new Error(`the required action answered ${res.status}`);
      const action = (await res.json()) as { enabled?: boolean };
      if (!action.enabled) return;
      const put = await this.adminRequest('PUT', path, { ...action, enabled: false, defaultAction: false });
      if (!put.ok) throw new Error(`writing the required action answered ${put.status}`);
      this.logger.info({ realm: realmName }, "Keycloak's own account deletion is off; accounts are deleted on the portal's account page");
    } catch (err) {
      this.logger.warn({ err, realm: realmName }, "Could not switch Keycloak's own account deletion off; the next start tries again");
    }
  }

  private async getClientByInternalId(tenantId: string, internalId: string): Promise<ClientResult> {
    const res = await this.adminRequest(
      'GET',
      adminPath`/admin/realms/${this.getRealmName(tenantId)}/clients/${internalId}`,
    );
    const kcClient = await this.handleResponse<KeycloakClient>(res, 'Client', internalId);
    return this.mapClient(kcClient);
  }

  /** The user as `tenantId` is allowed to see it — see "The app's view of a user". */
  private mapUser(kcUser: KeycloakUser, tenantId: string): UserResult {
    return {
      userId: kcUser.id,
      email: kcUser.email ?? kcUser.username,
      firstName: kcUser.firstName,
      lastName: kcUser.lastName,
      emailVerified: kcUser.emailVerified ?? false,
      enabled: kcUser.enabled ?? true,
      attributes: this.presentAttributes(tenantId, kcUser.attributes),
      locale: kcUser.attributes?.locale?.[0] || undefined,
      createdAt: kcUser.createdTimestamp
        ? new Date(kcUser.createdTimestamp).toISOString()
        : new Date().toISOString(),
      lastLogin: undefined,
    };
  }

  private mapClient(kcClient: KeycloakClient): ClientResult {
    return {
      clientId: kcClient.clientId,
      name: kcClient.name ?? kcClient.clientId,
      secret: kcClient.secret,
      redirectUris: kcClient.redirectUris ?? [],
      postLogoutRedirectUris: splitPostLogoutUris(kcClient.attributes?.[POST_LOGOUT_REDIRECT_URIS_ATTRIBUTE]),
      enabled: kcClient.enabled ?? true,
    };
  }

  private mapIdpType(type: string): string {
    const mapping: Record<string, string> = {
      google: 'google',
      github: 'github',
      facebook: 'facebook',
      microsoft: 'microsoft',
      apple: 'apple',
      saml: 'saml',
      oidc: 'oidc',
    };
    return mapping[type.toLowerCase()] ?? 'oidc';
  }

  private themeToAttributes(theme: ThemeConfig): Record<string, string> {
    const attrs: Record<string, string> = {};
    if (theme.primaryColor) attrs['theme.primaryColor'] = theme.primaryColor;
    if (theme.secondaryColor) attrs['theme.secondaryColor'] = theme.secondaryColor;
    if (theme.backgroundColor) attrs['theme.backgroundColor'] = theme.backgroundColor;
    if (theme.logoUrl) attrs['theme.logoUrl'] = theme.logoUrl;
    if (theme.faviconUrl) attrs['theme.faviconUrl'] = theme.faviconUrl;
    if (theme.displayName) attrs['theme.displayName'] = theme.displayName;
    if (theme.supportEmail) attrs['theme.supportEmail'] = theme.supportEmail;
    if (theme.customCss) attrs['theme.customCss'] = theme.customCss;
    return attrs;
  }

  private attributesToTheme(attrs: Record<string, string>): ThemeConfig {
    return {
      primaryColor: attrs['theme.primaryColor'],
      secondaryColor: attrs['theme.secondaryColor'],
      backgroundColor: attrs['theme.backgroundColor'],
      logoUrl: attrs['theme.logoUrl'],
      faviconUrl: attrs['theme.faviconUrl'],
      displayName: attrs['theme.displayName'],
      supportEmail: attrs['theme.supportEmail'],
      customCss: attrs['theme.customCss'],
    };
  }
}

// ── Keycloak API Types ────────────────────────────────────────

interface KeycloakUser {
  id: string;
  username: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  emailVerified?: boolean;
  enabled?: boolean;
  createdTimestamp?: number;
  attributes?: Record<string, string | string[]>;
}

/** One Keycloak `components` entry; used here for client-registration policies. */
interface KeycloakComponent {
  id: string;
  providerId: string;
  subType?: string;
  config?: Record<string, string[]>;
}

interface KeycloakClient {
  id: string;
  clientId: string;
  name?: string;
  secret?: string;
  redirectUris?: string[];
  webOrigins?: string[];
  enabled?: boolean;
  publicClient?: boolean;
  standardFlowEnabled?: boolean;
  implicitFlowEnabled?: boolean;
  directAccessGrantsEnabled?: boolean;
  serviceAccountsEnabled?: boolean;
  consentRequired?: boolean;
  fullScopeAllowed?: boolean;
  attributes?: Record<string, string>;
}

/** A path of Keycloak's admin API; only `adminPath` makes one. */
class AdminPath {
  constructor(readonly value: string) {}
}

/**
 * The admin API's paths are written with this tag, and `adminRequest` takes
 * nothing else: every value put into one is encoded, a path segment as
 * `pathSegment` does it, so an id from a request stays an id. Only a path made
 * by the tag, as the front part of a longer one, and `URLSearchParams` go in
 * as they are.
 */
function adminPath(strings: TemplateStringsArray, ...values: Array<string | AdminPath | URLSearchParams>): AdminPath {
  let path = strings[0];
  values.forEach((value, i) => {
    if (value instanceof AdminPath) path += value.value;
    else if (value instanceof URLSearchParams) path += value.toString();
    else path += path.includes('?') ? encodeURIComponent(value) : pathSegment(value);
    path += strings[i + 1];
  });
  return new AdminPath(path);
}

interface KeycloakClientScope {
  id: string;
  name: string;
  description?: string;
  protocol?: string;
  attributes?: Record<string, string>;
  protocolMappers?: Array<{ name: string; config?: Record<string, string> }>;
}

/** The resource an MCP scope puts into the token's audience. */
function mcpAudienceOf(scope: KeycloakClientScope): string | undefined {
  return scope.protocolMappers?.find((mapper) => mapper.name === MCP_AUDIENCE_MAPPER)?.config?.['included.custom.audience'];
}

/** Whether a client scope is an app's MCP scope: one that puts the app's audience into the token. */
function carriesMcpAudience(scope: KeycloakClientScope): boolean {
  return (scope.protocolMappers ?? []).some((mapper) => mapper.name === MCP_AUDIENCE_MAPPER);
}

interface KeycloakIdp {
  alias: string;
  displayName?: string;
  providerId: string;
  enabled: boolean;
  trustEmail?: boolean;
  config?: Record<string, string>;
}

/** Whether a Microsoft provider's tenant is one organisation; the aliases, and none at all, take any. */
function namesOneTenant(tenantId: string | undefined): boolean {
  const tenant = tenantId?.trim().toLowerCase();
  return !!tenant && !['common', 'organizations', 'consumers'].includes(tenant);
}
