/**
 * Self-registration against the IT-Trail SaaS Stack.
 *
 * The point is that deploying the app is enough: it announces itself to the
 * stack on every start, and auth, billing, MCP, licensing and mail are
 * configured from what it declares. Nobody opens the stack's admin portal to
 * wire up a new instance, and no Node app hand-rolls `POST /api/v1/apps`.
 *
 * Two rules shape what may be in a declaration, and both are enforced here by
 * TYPES rather than by a comment — the same way `sdk/go/register.go`,
 * `sdk/python/.../registration.py` and the .NET `AppDeclaration` enforce them.
 *
 * **An app declares only what it alone knows**: its identity, the OIDC redirect
 * URIs it will actually use, its tier catalogue, its MCP resource and scopes,
 * its licence entitlements and its own mail wording. Identity providers,
 * password policy, MFA and realm registration are realm-WIDE settings shared
 * with every other app on the stack — an app that declared them would overwrite
 * an operator's choice on every restart, and every other app's with it. The
 * stack's own API accepts those fields; {@link AppRegistration} gives you
 * nowhere to put them, which is the point.
 *
 * **It declares AMOUNTS, never a provider price id.** The stack creates the
 * product in whatever processor it uses. A tier with no amount creates none,
 * which is how a free tier and a not-yet-priced plan declare themselves. A
 * hand-made `price_…` does not even TYPE-CHECK against {@link Amount}, and is
 * refused again at runtime — a deploy must not be able to change what a
 * customer is charged by naming someone else's price object.
 *
 * And one operational rule: **registration must never block or fail startup**.
 * The call is convergent, so a stack that is briefly unreachable costs nothing
 * — the next restart makes the same declaration true again. See
 * {@link Registrar.registerInBackground}.
 */
import { OidcError } from './errors.js';

/**
 * A decimal money AMOUNT, as a string.
 *
 * The template literal type is the enforcement: `'9.00'` is a `${number}` and
 * `'price_1QxYz'` is not, so pasting a payment provider's price id into a tier
 * is a compile error rather than a product created at a price nobody reviewed.
 * A string is used rather than a number because money is not a binary fraction.
 */
export type Amount = `${number}`;

/** Text keyed by locale, e.g. `{ en: 'Pro', de: 'Pro' }`. */
export type Localized = Record<string, string>;

/**
 * The app's half of its OIDC client, and only its half.
 *
 * There is deliberately no field here for identity providers, password policy,
 * MFA or realm registration: those are the realm's, shared with every other app,
 * and an app that set them on every boot would fight the operator and every
 * sibling app for them.
 */
export interface AuthDeclaration {
  /**
   * The callbacks this app will actually use. Build them the same way the app
   * builds the URL it redirects to, from the same configuration, so a declared
   * URI and a used URI cannot disagree.
   *
   * Registered redirect URIs are written once at onboarding and a later domain
   * change does not revisit them anywhere but here — moving the app's URL
   * without re-declaring leaves every sign-in dying on Keycloak's
   * `Invalid parameter: redirect_uri`.
   */
  redirectUris: string[];
  /** The browser origins allowed to call the realm with CORS. */
  webOrigins?: string[];
  /**
   * Where an RP-initiated logout may send the browser back
   * (`post_logout_redirect_uri`). Omitted, the client accepts any of its
   * `redirectUris` there (Keycloak's `+`); every registration converges it.
   */
  postLogoutRedirectUris?: string[];
  /**
   * Where this app starts a sign-in of its own accord -- OpenID Connect Core
   * § 4's `initiate_login_uri`, a plain GET into the app's usual sign-in. The
   * stack's consent gate sends the browser here when a login comes back to a
   * flow that expired under the login form, so the sign-in starts again and
   * completes from the session that login created. Omitted, that person gets
   * the gate's error page instead.
   */
  initiateLoginUri?: string;
}

/** How many of a credit type a tier includes, and how it reloads. */
export interface TierCredit {
  id: string;
  addOnSubscription?: number;
  monthlyReload?: number;
  monthlyCap?: number;
  annualReload?: number;
  annualCap?: number;
}

/** One plan in the app's catalogue. */
export interface Tier {
  key: string;
  /** Per locale — at least one. */
  displayName: Localized;
  /** What the payment processor calls this plan, if not the display name. */
  billingName?: string;
  /** The human lines a pricing page or consent screen shows, per locale. */
  features?: Localized[];
  /**
   * The AMOUNT. A tier with neither price creates no product at the processor,
   * which is how a free or not-yet-priced tier declares itself.
   */
  monthlyPrice?: Amount;
  annualPrice?: Amount;
  /** A three-letter ISO 4217 code. The stack defaults to EUR. */
  currency?: string;
  /** Which plan the pricing table leads with. Tier ORDER is array order. */
  featured?: boolean;
  /**
   * A price paid ONCE that unlocks the tier for good — sold through the
   * app-key checkout with `interval: 'once'` and on the plan page.
   */
  oneTimePrice?: Amount;
  /**
   * `false` keeps the tier off the public price list and the widgets; it is
   * sold through the app-key checkout only (a promotion handed out with the
   * app's own codes). Omitted: listed.
   */
  listed?: boolean;
  credits?: TierCredit[];
}

/** One unit of consumption this app sells. */
export interface CreditType {
  id: string;
  displayName: Localized;
}

/** How many of a credit type a pack carries. */
export interface CreditPackItem {
  id: string;
  amount: number;
}

/** A one-off purchase of credits. */
export interface CreditPack {
  key: string;
  displayName: Localized;
  billingName?: string;
  credits: CreditPackItem[];
  /** An AMOUNT, with the same rule as {@link Tier.monthlyPrice}. */
  price: Amount;
  currency?: string;
}

/** The app's plan catalogue, and what a brand-new user lands on. */
export interface BillingDeclaration {
  /**
   * The payment processor, when the app has an opinion. Left unset the stack
   * uses whatever it is configured with, which is the normal case — an app has
   * no business choosing the operator's processor.
   */
  provider?: string;
  tierAfterRegistration?: string;
  /**
   * Days before a renewal the stack mails the reminder consumer law asks for.
   * Omitted: 14 for yearly subscriptions, none for monthly ones; 0 is off.
   */
  renewalReminder?: { yearlyDays?: number; monthlyDays?: number };
  /**
   * Where the stack tells this app that a user's entitlement changed, signed
   * with `gdpr.webhookSecret` like the GDPR webhooks.
   */
  entitlementWebhookUrl?: string;
  /**
   * The app's name on its customers' card statements, after the stack's
   * account prefix: `DEMOAPP` reads "OPERATOR* DEMOAPP". 1–10 Latin letters,
   * digits, spaces and . & -, with a letter.
   */
  statementDescriptorSuffix?: string;
  /** The catalogue, in the order a pricing table should show it. */
  tiers?: Tier[];
  creditTypes?: CreditType[];
  creditPacks?: CreditPack[];
}

/** One scope an MCP client may ask for. */
export interface McpScope {
  name: string;
  displayName?: Localized;
}

/** Whether MCP clients may register themselves, and how many. */
export interface DcrDeclaration {
  enabled: boolean;
  maxClients?: number;
  consentRequired?: boolean;
  /**
   * Hostnames your MCP clients' redirect URIs may name, beyond loopback and
   * the MCP client vendors the stack already trusts.
   */
  trustedHosts?: string[];
}

/**
 * Makes this app a Model Context Protocol server on the stack.
 *
 * `resourceUrl` must be the same string this app's own resource server
 * validates the audience against, or every agent gets an audience it cannot
 * use.
 */
export interface McpDeclaration {
  resourceUrl: string;
  scopes: McpScope[];
  dcr?: DcrDeclaration;
  /**
   * A static public client for a command-line tool of this app (the Git
   * Credential Manager, say): authorization code + PKCE on a loopback
   * redirect, with tokens carrying this app's MCP scopes. `deviceFlow: true`
   * adds the device flow for machines without a browser; whoever gets a person
   * to confirm a code there is signed in as them, so leave it out unless you
   * need it. `clientId` is lowercase letters, digits and "-", 3 to 64 long,
   * and never `<appId>-app`. A later registration without the field only
   * DISABLES the client (declaring it again re-enables it); a changed
   * `clientId` deletes the old client.
   */
  cliClient?: { clientId: string; displayName: string; deviceFlow?: boolean };
}

/**
 * What a licence for this app is worth, and how long it stays usable after it
 * lapses.
 *
 * `plans` maps a tier key to the entitlements its licence carries. A tier that
 * is not listed carries none — which means UNLIMITED, not zero. Never invent a
 * number nobody configured.
 */
export interface LicensingDeclaration {
  graceMonths?: number;
  plans?: Record<string, Record<string, number>>;
}

/**
 * The app's OWN mail server.
 *
 * Without it the app keeps using the stack's transport and from-address. With
 * it, the app sends its own transactional mail through its own relay — the only
 * way mail claiming to be from the app's domain passes SPF and DKIM, since the
 * platform's relay is not authorised for it. `from` is therefore the envelope
 * and header From ADDRESS, not a display name.
 *
 * `password` is a live credential to a third-party server. The stack seals it
 * before storing, never returns it and never logs it. OMIT it when re-declaring
 * to keep the one already stored — which is what an app should do on a boot
 * that has no secret to hand.
 */
export interface SmtpDeclaration {
  host: string;
  port?: number;
  secure?: boolean;
  user?: string;
  password?: string;
  from: string;
  fromName?: string;
}

/**
 * An override for one transactional mail. A template may supply only the
 * subject, only one part, or all three; the parts it does not supply come from
 * the stack defaults, because a mail with an HTML part and no text alternative
 * is worse than one with neither customised.
 */
/** The languages the stack's mail ships in. */
export const MAIL_LOCALES = ['en', 'de', 'fr', 'es'] as const;
export type MailLocale = (typeof MAIL_LOCALES)[number];

/** One string for every language, or one per language (a language left out gets the stack's own wording). */
export type LocalizedTemplatePart = string | Partial<Record<MailLocale, string>>;

export interface MailTemplate {
  subject?: LocalizedTemplatePart;
  html?: LocalizedTemplatePart;
  text?: LocalizedTemplatePart;
}

/**
 * What this app's transactional mail says, and who it says it is from.
 *
 * Every key is optional and every one that is absent falls back to the stack
 * defaults, so an app that only wants to reword one mail overrides one key and
 * inherits the rest.
 */
export interface EmailDeclaration {
  fromName?: string;
  replyTo?: string;
  brandName?: string;
  supportEmail?: string;
  /**
   * The app's own language for mail: used when neither the customer's
   * checkout nor their account names one of the four.
   */
  defaultLocale?: MailLocale;
  smtp?: SmtpDeclaration;
  templates?: Partial<Record<MailTemplateKey, MailTemplate>>;
}

/**
 * The mails the stack ships (`packages/shared/src/mail-templates.ts`).
 * Overriding one inherits the defaults for the rest.
 */
export const MAIL_TEMPLATE_KEYS = [
  'subscription.started',
  'subscription.renewed',
  'subscription.upgraded',
  'subscription.downgraded',
  'subscription.cancel_scheduled',
  'subscription.ended',
  'payment.failed',
  'trial.ending',
  'credits.purchased',
  'license.issued',
  'license.renewed',
  'license.expiring',
  'license.grace_ending',
  'license.bound_elsewhere',
  'license.released',
  'subscription.renewal_upcoming',
  'subscription.cancellation_received',
  'purchase.lifetime',
  'subscription.changed',
] as const;

export type MailTemplateKey = (typeof MAIL_TEMPLATE_KEYS)[number];

/**
 * How the login, consent and account pages look for this app's users.
 *
 * Per app, not realm-wide: in shared-realm mode the stack stores these as
 * attributes on this app's OWN OIDC client, so one app's colours are not
 * another app's. Colours are CSS colour forms (hex, rgb()/hsl(), a name);
 * the URLs are absolute http(s).
 */
export interface ThemeDeclaration {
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
 * Where the stack calls this app to delete or export a user's data
 * (`docs/gdpr.md`).
 *
 * `suspendUserUrl` is where it tells the app that the operator has suspended or
 * reinstated a user. Declare it if the app keeps sessions, tokens or public
 * content of its own: the stack ends only the realm's sessions. The block is
 * stored as declared, so an address that is left out is gone.
 *
 * `webhookSecret` signs every call (HMAC-SHA256 over `${timestamp}.${body}`)
 * and is at least 32 characters. OMIT it when re-declaring to keep the one
 * already stored — the stack never returns it, and a converging boot has no
 * business restating a secret.
 */
export interface GdprDeclaration {
  deleteUserUrl: string;
  exportUserDataUrl: string;
  suspendUserUrl?: string;
  webhookSecret?: string;
}

/**
 * One document this app's users accept on the stack's consent gate, in the
 * sign-in path, before they reach the app. `key` is the document's identity
 * within the app (`terms`, `dpa`, `marketing`); `version` is opaque and
 * RAISING IT ASKS EVERY USER AGAIN. `required` defaults to true; a false one
 * is shown and recorded either way, which is what a marketing consent needs.
 */
export interface ConsentDeclaration {
  key: string;
  version: string;
  url: string;
  /** locale -> heading shown on the gate. Falls back to the app's name. */
  title?: Localized;
  required?: boolean;
  /**
   * The document itself (https: PDF, text, Markdown or HTML). The stack
   * fetches it once per version and attaches it to the purchase confirmation
   * as a PDF — the terms on a durable medium; anything but a PDF it sets as
   * one itself. Not part of the version's identity.
   */
  documentUrl?: string;
}

/**
 * Everything this app declares about itself.
 *
 * Build it from the app's OWN running configuration — the redirect URI from the
 * same place the callback route is mounted, the tiers from the same table the
 * app enforces quotas with — so the declaration cannot drift from what the app
 * actually does.
 *
 * The fields the stack owns are absent by design, not by omission. Because this
 * is an interface and not an index signature, TypeScript's excess-property check
 * rejects an object literal that tries to add them.
 */
export interface AppRegistration {
  /**
   * Lowercase alphanumerics and hyphens, 2–50 characters, not starting or
   * ending with one. It becomes the realm client `<appId>-app`, the
   * `app_access_<appId>` marker and the plan page's path. It is permanent:
   * renaming it makes a different app.
   */
  appId: string;
  /** What a user sees on the consent screen, the plan page and the "Back to <app>" link. */
  displayName: string;
  /** The app's own public domain, if it has one. */
  domain?: string;
  auth: AuthDeclaration;
  billing?: BillingDeclaration;
  mcp?: McpDeclaration;
  licensing?: LicensingDeclaration;
  email?: EmailDeclaration;
  theme?: ThemeDeclaration;
  gdpr?: GdprDeclaration;
  /**
   * The app's own documents, in the order they are presented after the
   * platform's. Omit to keep what is stored; an empty list means the app asks
   * for nothing of its own.
   */
  consents?: ConsentDeclaration[];
  /**
   * The app's own legal wording at the checkout (order S24). Each text wins
   * over the operator's file and the stack's built-in wording.
   */
  legal?: LegalDeclaration;
}

/** The languages the stack's legal texts come in. */
export const LEGAL_LANGUAGES = ['en', 'de', 'fr', 'es'] as const;
export type LegalLanguage = (typeof LEGAL_LANGUAGES)[number];

/**
 * One legal text: per language (any of en/de/fr/es; a text that is itself an
 * https URL is fetched by the stack), or ONE https URL for every language,
 * with `{lang}` standing for the language. A fetched page is plain text or
 * Markdown.
 */
export type LegalText = string | Partial<Record<LegalLanguage, string>>;

/** The `legal` block (order S24). */
export interface LegalDeclaration {
  /** Above the Pay button and on the order page, per kind of purchase. ≤ 1200 characters (Stripe). */
  checkoutWaiver?: { subscription?: LegalText; payment?: LegalText };
  /** Beside the terms checkbox; `{url}` is the link to the terms. ≤ 1200 characters. */
  termsLine?: LegalText;
  /** The withdrawal instructions of the contract confirmation, per kind. */
  withdrawalInstructions?: { subscription?: LegalText; payment?: LegalText };
  /** The model withdrawal form of the contract confirmation. */
  modelForm?: LegalText;
}

/** What the platform API gives back from `POST /api/v1/apps`. */
export interface RegistrationResult {
  appId: string;
  status?: string;
  /** The realm client this app signs users in with, always `<appId>-app`. */
  clientId?: string;
  /** The OIDC client secret — the value to feed to `OidcClientConfig.clientSecret`. */
  clientSecret?: string;
  /**
   * The platform API key, issued on the FIRST registration only.
   *
   * A converging call returns a body with no `apiKey` at all, because the key is
   * not reissued. Treat its absence as "already registered", never as an error.
   */
  apiKey?: string;
  /** The whole body, for a field this type does not model. */
  raw: Record<string, unknown>;
}

/** Where a background registration reports its outcome. Defaults to `console`. */
export interface RegistrationLogger {
  info(message: string, detail?: unknown): void;
  error(message: string, detail?: unknown): void;
}

export interface RegistrarConfig {
  /** The platform API's origin, `https://platform.saas-stack.<domain>`. */
  platformUrl: string;
  /**
   * The app's OWN `ssk_` API key — the one a first registration returned,
   * which carries the `register` scope. It can declare this app and no
   * other, and opens nothing else on the platform API. The credential an app
   * should run on from its second boot onward; preferred over `adminKey`
   * when both are set.
   */
  appKey?: string;
  /**
   * `PLATFORM_ADMIN_KEY`. An OPERATOR secret that opens every app on the
   * stack: for the FIRST registration, which is the one that creates the app
   * and hands back its own key. After that, drop it from the app's
   * environment and set `appKey`.
   */
  adminKey?: string;
  /** How long one attempt may take. Default 30 000 ms. */
  timeoutMs?: number;
  /** Injected for tests. Default: global `fetch`. */
  fetch?: typeof globalThis.fetch;
  /** Default `console`. */
  logger?: RegistrationLogger;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const APP_ID_RE = /^[a-z0-9][a-z0-9-]*[a-z0-9]$/;
/**
 * An amount is a decimal number. Anything else — most of all a provider's own
 * `price_…` / `plan_…` / `prod_…` identifier — is refused, at runtime as well
 * as by {@link Amount}, because a value read from JSON or an environment
 * variable never met the compiler.
 */
const AMOUNT_RE = /^\d+(\.\d{1,4})?$/;

function invalid(message: string): OidcError {
  return new OidcError('invalid_declaration', message);
}

function require_(condition: boolean, message: string): void {
  if (!condition) throw invalid(message);
}

function absoluteUrl(value: string, what: string): void {
  require_(
    /^https?:\/\/[^/]/.test(value),
    `${what} must be an absolute http(s) URL, got ${JSON.stringify(value)}`,
  );
}

/**
 * Drop unset keys, so convergence MERGES rather than erases.
 *
 * The stack keeps whatever a declaration does not mention. Sending an explicit
 * `null` for a block the app has no opinion about is how an app wipes its own
 * licence entitlements on its next boot — so an absent value must come out
 * ABSENT, never as `null`.
 */
function omitUnset<T extends Record<string, unknown>>(obj: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    out[key] = value;
  }
  return out;
}

function amount(value: string | undefined, what: string): string | undefined {
  if (value === undefined) return undefined;
  require_(
    AMOUNT_RE.test(value),
    `${what} is ${JSON.stringify(value)}; declare an AMOUNT like "6.00". A catalogue is declared, ` +
      'never a hand-made provider price id — a deploy must not be able to change what a customer is charged',
  );
  return value;
}

function currency(value: string | undefined, what: string): string | undefined {
  if (value === undefined) return undefined;
  require_(value.length === 3, `${what} is ${JSON.stringify(value)}; a currency is a 3-letter ISO 4217 code`);
  return value;
}

function tierPayload(tier: Tier): Record<string, unknown> {
  require_(tier.key.trim() !== '', 'a tier has no `key`');
  require_(
    Object.keys(tier.displayName ?? {}).length > 0,
    `tier ${JSON.stringify(tier.key)} has no displayName; at least one locale is required`,
  );
  return omitUnset({
    key: tier.key,
    displayName: tier.displayName,
    billingName: tier.billingName,
    features: tier.features,
    monthlyPrice: amount(tier.monthlyPrice, `tier ${JSON.stringify(tier.key)} monthlyPrice`),
    annualPrice: amount(tier.annualPrice, `tier ${JSON.stringify(tier.key)} annualPrice`),
    oneTimePrice: amount(tier.oneTimePrice, `tier ${JSON.stringify(tier.key)} oneTimePrice`),
    currency: currency(tier.currency, `tier ${JSON.stringify(tier.key)} currency`),
    featured: tier.featured,
    listed: tier.listed,
    credits: tier.credits?.map((credit) => {
      require_(credit.id.trim() !== '', `tier ${JSON.stringify(tier.key)} has a credit with no id`);
      return omitUnset({ ...credit });
    }),
  });
}

function billingPayload(billing: BillingDeclaration): Record<string, unknown> {
  const keys = (billing.tiers ?? []).map((tier) => tier.key);
  require_(new Set(keys).size === keys.length, `billing declares a duplicate tier key in [${keys.join(', ')}]`);
  if (billing.tierAfterRegistration !== undefined && keys.length > 0) {
    require_(
      keys.includes(billing.tierAfterRegistration),
      `billing.tierAfterRegistration is ${JSON.stringify(billing.tierAfterRegistration)}, ` +
        `which is not one of the declared tiers [${keys.join(', ')}]`,
    );
  }
  if (billing.entitlementWebhookUrl !== undefined) absoluteUrl(billing.entitlementWebhookUrl, 'billing.entitlementWebhookUrl');
  if (billing.statementDescriptorSuffix !== undefined) {
    require_(
      /^(?=.{1,10}$)(?=.*[A-Za-z])[A-Za-z0-9][A-Za-z0-9 .&-]*$/.test(billing.statementDescriptorSuffix),
      `billing.statementDescriptorSuffix is ${JSON.stringify(billing.statementDescriptorSuffix)}; the stack accepts 1–10 Latin letters, digits, spaces and . & -, with at least one letter`,
    );
  }
  for (const [cycle, days] of Object.entries(billing.renewalReminder ?? {})) {
    const max = cycle === 'yearlyDays' ? 90 : 27;
    require_(Number.isInteger(days) && days >= 0 && days <= max, `billing.renewalReminder.${cycle} is ${days}; the stack accepts 0–${max}`);
  }
  return omitUnset({
    provider: billing.provider,
    tierAfterRegistration: billing.tierAfterRegistration,
    renewalReminder: billing.renewalReminder ? omitUnset({ ...billing.renewalReminder }) : undefined,
    entitlementWebhookUrl: billing.entitlementWebhookUrl,
    statementDescriptorSuffix: billing.statementDescriptorSuffix,
    creditTypes: billing.creditTypes?.map((type) => {
      require_(type.id.trim() !== '', 'a credit type has no id');
      return { id: type.id, displayName: type.displayName };
    }),
    tiers: billing.tiers?.map(tierPayload),
    creditPacks: billing.creditPacks?.map((pack) => {
      require_(pack.credits.length > 0, `credit pack ${JSON.stringify(pack.key)} grants no credits`);
      return omitUnset({
        key: pack.key,
        displayName: pack.displayName,
        billingName: pack.billingName,
        credits: pack.credits,
        price: amount(pack.price, `credit pack ${JSON.stringify(pack.key)} price`),
        currency: currency(pack.currency, `credit pack ${JSON.stringify(pack.key)} currency`),
      });
    }),
  });
}

function mcpPayload(mcp: McpDeclaration): Record<string, unknown> {
  absoluteUrl(mcp.resourceUrl, 'mcp.resourceUrl');
  require_(mcp.scopes.length > 0, 'mcp.scopes must name at least one scope');
  if (mcp.cliClient !== undefined) {
    require_(
      /^[a-z0-9-]{3,64}$/.test(mcp.cliClient.clientId),
      `mcp.cliClient.clientId ${JSON.stringify(mcp.cliClient.clientId)} must be 3 to 64 lowercase letters, digits or "-"`,
    );
    require_(!mcp.cliClient.clientId.endsWith('-app'), 'mcp.cliClient.clientId may not end in "-app": that is reserved for the app client');
    require_(mcp.cliClient.displayName.trim() !== '', 'mcp.cliClient.displayName is required');
  }
  return omitUnset({
    resourceUrl: mcp.resourceUrl,
    scopes: mcp.scopes.map((scope) => {
      require_(scope.name.trim() !== '', 'an MCP scope has no name');
      return omitUnset({ name: scope.name, displayName: scope.displayName });
    }),
    dcr: mcp.dcr ? omitUnset({ ...mcp.dcr }) : undefined,
    cliClient: mcp.cliClient
      ? omitUnset({
          clientId: mcp.cliClient.clientId,
          displayName: mcp.cliClient.displayName,
          deviceFlow: mcp.cliClient.deviceFlow,
        })
      : undefined,
  });
}

const CONSENT_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function themePayload(theme: ThemeDeclaration): Record<string, unknown> {
  if (theme.logoUrl !== undefined) absoluteUrl(theme.logoUrl, 'theme.logoUrl');
  if (theme.faviconUrl !== undefined) absoluteUrl(theme.faviconUrl, 'theme.faviconUrl');
  return omitUnset({ ...theme });
}

function gdprPayload(gdpr: GdprDeclaration): Record<string, unknown> {
  absoluteUrl(gdpr.deleteUserUrl, 'gdpr.deleteUserUrl');
  absoluteUrl(gdpr.exportUserDataUrl, 'gdpr.exportUserDataUrl');
  if (gdpr.suspendUserUrl !== undefined) absoluteUrl(gdpr.suspendUserUrl, 'gdpr.suspendUserUrl');
  if (gdpr.webhookSecret !== undefined) {
    require_(gdpr.webhookSecret.length >= 32, 'gdpr.webhookSecret must be at least 32 characters');
  }
  return omitUnset({ ...gdpr });
}

function consentsPayload(consents: ConsentDeclaration[]): Record<string, unknown>[] {
  const keys = consents.map((c) => c.key);
  require_(new Set(keys).size === keys.length, `consents declares a duplicate key in [${keys.join(', ')}]`);
  return consents.map((doc) => {
    require_(CONSENT_KEY_RE.test(doc.key), `consents: key ${JSON.stringify(doc.key)} must be lowercase letters, digits, "-" or "_"`);
    require_(doc.version.trim() !== '', `consents.${doc.key}: version is required`);
    absoluteUrl(doc.url, `consents.${doc.key}.url`);
    if (doc.documentUrl !== undefined) {
      require_(doc.documentUrl.startsWith('https://'), `consents.${doc.key}.documentUrl must be https`);
    }
    return omitUnset({ ...doc });
  });
}

const LEGAL_URL_RE = /^https:\/\/\S+$/;

function legalText(value: LegalText | undefined, what: string, max: number, needsUrl = false): void {
  if (value === undefined) return;
  if (typeof value === 'string') {
    require_(LEGAL_URL_RE.test(value), `${what} is a single https URL ({lang} = the language), or texts per language`);
    return;
  }
  const entries = Object.entries(value);
  require_(entries.length > 0, `${what} names at least one of [${LEGAL_LANGUAGES.join(', ')}]`);
  for (const [lang, text] of entries) {
    require_((LEGAL_LANGUAGES as readonly string[]).includes(lang), `${what}.${lang}: the language must be one of [${LEGAL_LANGUAGES.join(', ')}]`);
    require_(typeof text === 'string' && text.trim() !== '', `${what}.${lang} is empty`);
    if (LEGAL_URL_RE.test(text as string)) continue;
    require_((text as string).length <= max, `${what}.${lang} is ${(text as string).length} characters; the stack accepts ${max}`);
    if (needsUrl) require_((text as string).includes('{url}'), `${what}.${lang} must contain {url}, where the link to the terms goes`);
  }
}

function legalPayload(legal: LegalDeclaration): Record<string, unknown> {
  legalText(legal.checkoutWaiver?.subscription, 'legal.checkoutWaiver.subscription', 1200);
  legalText(legal.checkoutWaiver?.payment, 'legal.checkoutWaiver.payment', 1200);
  legalText(legal.termsLine, 'legal.termsLine', 1200, true);
  legalText(legal.withdrawalInstructions?.subscription, 'legal.withdrawalInstructions.subscription', 20_000);
  legalText(legal.withdrawalInstructions?.payment, 'legal.withdrawalInstructions.payment', 20_000);
  legalText(legal.modelForm, 'legal.modelForm', 20_000);
  return omitUnset({
    checkoutWaiver: legal.checkoutWaiver ? omitUnset({ ...legal.checkoutWaiver }) : undefined,
    termsLine: legal.termsLine,
    withdrawalInstructions: legal.withdrawalInstructions ? omitUnset({ ...legal.withdrawalInstructions }) : undefined,
    modelForm: legal.modelForm,
  });
}

function emailPayload(email: EmailDeclaration): Record<string, unknown> {
  if (email.defaultLocale !== undefined) {
    require_(
      (MAIL_LOCALES as readonly string[]).includes(email.defaultLocale),
      `email.defaultLocale must be one of [${MAIL_LOCALES.join(', ')}]`,
    );
  }
  const templates = email.templates
    ? Object.fromEntries(
        Object.entries(email.templates).map(([key, template]) => {
          require_(
            (MAIL_TEMPLATE_KEYS as readonly string[]).includes(key),
            `email.templates: ${JSON.stringify(key)} is not a stack mail template; ` +
              `known keys are [${MAIL_TEMPLATE_KEYS.join(', ')}]`,
          );
          const parts = omitUnset({ ...template });
          require_(
            Object.keys(parts).length > 0,
            `email.templates.${key}: declare at least one of subject, html, text`,
          );
          for (const [part, value] of Object.entries(parts)) {
            if (value && typeof value === 'object') {
              const langs = Object.keys(value as Record<string, unknown>);
              require_(
                langs.length > 0 && langs.every((l) => (MAIL_LOCALES as readonly string[]).includes(l)),
                `email.templates.${key}.${part}: a per-language part names languages from [${MAIL_LOCALES.join(', ')}]`,
              );
            }
          }
          return [key, parts];
        }),
      )
    : undefined;
  return omitUnset({
    fromName: email.fromName,
    replyTo: email.replyTo,
    brandName: email.brandName,
    supportEmail: email.supportEmail,
    defaultLocale: email.defaultLocale,
    smtp: email.smtp
      ? (() => {
          require_(email.smtp!.host.trim() !== '', 'email.smtp.host is required');
          require_(email.smtp!.from.includes('@'), 'email.smtp.from must be an email ADDRESS, not a display name');
          return omitUnset({ ...email.smtp });
        })()
      : undefined,
    templates,
  });
}

/**
 * The declaration exactly as it goes on the wire, validated.
 *
 * Exported so a test — or an operator debugging a 400 — can see the payload
 * without making the call, the same way the .NET SDK exposes
 * `StackRegistrationClient.SerializeDeclaration`.
 *
 * @throws {OidcError} `invalid_declaration` if the declaration is malformed. A
 * boot-time typo should be a readable message in this app's log, not a 400
 * nobody reads.
 */
export function registrationPayload(registration: AppRegistration): Record<string, unknown> {
  const { appId, displayName, auth } = registration;
  require_(
    appId.length >= 2 && appId.length <= 50 && APP_ID_RE.test(appId),
    `appId ${JSON.stringify(appId)} must be 2–50 characters of lowercase letters, digits and hyphens, ` +
      'not starting or ending with a hyphen',
  );
  require_(displayName.trim() !== '', 'displayName is required');
  require_(
    Array.isArray(auth?.redirectUris) && auth.redirectUris.length > 0,
    'auth.redirectUris must name at least one callback, or no sign-in can come back',
  );
  for (const uri of auth.redirectUris) absoluteUrl(uri, 'auth.redirectUris');
  for (const origin of auth.webOrigins ?? []) absoluteUrl(origin, 'auth.webOrigins');
  for (const uri of auth.postLogoutRedirectUris ?? []) absoluteUrl(uri, 'auth.postLogoutRedirectUris');
  if (auth.initiateLoginUri !== undefined) absoluteUrl(auth.initiateLoginUri, 'auth.initiateLoginUri');

  if (registration.licensing?.graceMonths !== undefined) {
    const months = registration.licensing.graceMonths;
    require_(months >= 0 && months <= 60, `licensing.graceMonths is ${months}; the stack accepts 0–60`);
  }

  // Snake case at the top level, camel case inside the blocks — the platform
  // API's own shape. Its schema is strict at every depth, so a key it does
  // not know is a 400 naming it; these names are the ones it knows.
  //
  // `consents` is the one block an EMPTY list must reach the stack for: it
  // means "this app asks for nothing of its own", where omitting it keeps
  // what is stored.
  const payload = omitUnset({
    app_id: appId,
    display_name: displayName,
    domain: registration.domain,
    auth: omitUnset({
      redirectUris: auth.redirectUris,
      webOrigins: auth.webOrigins,
      postLogoutRedirectUris: auth.postLogoutRedirectUris,
      initiateLoginUri: auth.initiateLoginUri,
    }),
    theme: registration.theme ? themePayload(registration.theme) : undefined,
    billing: registration.billing ? billingPayload(registration.billing) : undefined,
    mcp: registration.mcp ? mcpPayload(registration.mcp) : undefined,
    licensing: registration.licensing ? omitUnset({ ...registration.licensing }) : undefined,
    email: registration.email ? emailPayload(registration.email) : undefined,
    gdpr: registration.gdpr ? gdprPayload(registration.gdpr) : undefined,
    legal: registration.legal ? legalPayload(registration.legal) : undefined,
  });
  if (registration.consents !== undefined) payload.consents = consentsPayload(registration.consents);
  return payload;
}

/**
 * A registration in flight.
 *
 * It is the shape a boot path wants: start it, keep serving, and read the
 * client secret out of it whenever the first sign-in needs one — which is what
 * `OidcClientConfig.clientSecret` accepting a function is for.
 */
export class BackgroundRegistration {
  /** Settles when the registration has finished. It NEVER rejects. */
  readonly done: Promise<void>;
  #result?: RegistrationResult;
  #error?: OidcError;

  /** @internal — built by {@link Registrar.registerInBackground}. */
  constructor(run: () => Promise<RegistrationResult>, logger: RegistrationLogger, appId: string) {
    this.done = run().then(
      (result) => {
        this.#result = result;
        logger.info(
          `registered with the saas stack: app=${result.appId} client=${result.clientId ?? '(none)'} ` +
            `new_api_key=${result.apiKey !== undefined}`,
        );
      },
      (err: unknown) => {
        // Nothing here may reach the caller's startup path. The declaration is
        // convergent, so the next restart makes it true again.
        this.#error =
          err instanceof OidcError
            ? err
            : new OidcError('registration_failed', `self-registration for ${appId} failed`, { cause: err });
        logger.error(`saas-stack self-registration for ${appId} failed; the app is serving anyway`, this.#error);
      },
    );
  }

  /** The outcome so far, or `undefined` while it is still in flight or it failed. */
  result(): RegistrationResult | undefined {
    return this.#result;
  }

  /** Why it failed, or `undefined` while it is in flight or it succeeded. */
  error(): OidcError | undefined {
    return this.#error;
  }

  /**
   * The registered client's secret.
   *
   * Written to be handed straight to `OidcClientConfig.clientSecret`, unbound:
   *
   * ```ts
   * const registration = registrar.registerInBackground(declaration);
   * const client = new OidcClient({ …, clientSecret: registration.clientSecret });
   * ```
   *
   * It AWAITS the registration rather than returning an empty string early, so
   * a sign-in that arrives during a cold start waits for the secret instead of
   * failing with `unauthorized_client`. The attempt has its own timeout, so
   * this always settles; on a failure it resolves to `''`, which is a public
   * client — the same non-fatal shape a missing secret has everywhere else.
   */
  readonly clientSecret = async (): Promise<string> => {
    await this.done;
    return this.#result?.clientSecret ?? '';
  };

  /** This app's platform API key — first registration only. Awaits, like {@link clientSecret}. */
  readonly apiKey = async (): Promise<string | undefined> => {
    await this.done;
    return this.#result?.apiKey;
  };
}

/**
 * Posts an {@link AppRegistration} to the stack's convergent `POST /api/v1/apps`.
 *
 * The call is CONVERGENT: it is safe — and intended — to make on every boot.
 * The stack creates what is missing and brings what exists in line with the
 * declaration, so a redeploy with a new callback URL updates the realm client
 * rather than doing nothing, and an omitted block keeps its stored value rather
 * than being erased.
 */
export class Registrar {
  readonly #platformUrl: string;
  readonly #credential: string;
  readonly #credentialKind: 'app' | 'platform';
  readonly #timeoutMs: number;
  readonly #fetch: typeof globalThis.fetch;
  readonly #logger: RegistrationLogger;

  /**
   * Validate the configuration. Makes no network call.
   *
   * @throws {OidcError} `invalid_declaration` if the platform URL is missing,
   * or neither `appKey` nor `adminKey` is set.
   */
  constructor(config: RegistrarConfig) {
    require_(!!config.platformUrl?.trim(), 'RegistrarConfig.platformUrl is required');
    absoluteUrl(config.platformUrl.trim(), 'RegistrarConfig.platformUrl');
    const appKey = config.appKey?.trim();
    const adminKey = config.adminKey?.trim();
    require_(
      !!appKey || !!adminKey,
      'RegistrarConfig needs appKey (the app\'s own key from its first registration) or adminKey (PLATFORM_ADMIN_KEY, for the first registration)',
    );
    // Checked here, because fetch repeats a header value it refuses.
    require_(
      /^[!-~]+$/.test(appKey || adminKey!),
      'RegistrarConfig: the key contains a space, a line break or another character that no key has',
    );
    this.#platformUrl = config.platformUrl.trim().replace(/\/$/, '');
    // The app's own key whenever there is one: it reaches this app and
    // nothing else, which is the whole point of having it.
    this.#credential = appKey || adminKey!;
    this.#credentialKind = appKey ? 'app' : 'platform';
    this.#timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#fetch = config.fetch ?? globalThis.fetch;
    this.#logger = config.logger ?? {
      info: (message) => console.log(`[saas-stack] ${message}`),
      error: (message, detail) => console.error(`[saas-stack] ${message}`, detail ?? ''),
    };
  }

  /**
   * Make the declaration, waiting for the stack to answer.
   *
   * Prefer {@link registerInBackground} on a boot path: a stack that is briefly
   * unreachable must not stop the app from serving.
   *
   * @throws {OidcError} `invalid_declaration` for a malformed declaration —
   * a bug in your code, which should be loud — and `registration_failed` for
   * anything the stack or the network did.
   */
  async register(registration: AppRegistration): Promise<RegistrationResult> {
    const payload = registrationPayload(registration);
    const url = `${this.#platformUrl}/api/v1/apps`;

    let response: Response;
    try {
      response = await this.#fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: `Bearer ${this.#credential}`,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (cause) {
      throw new OidcError('registration_failed', `the stack at ${url} could not be reached`, { cause });
    }

    if (response.status === 403 && this.#credentialKind === 'app') {
      const body = await response.text();
      throw new OidcError(
        'registration_failed',
        `the stack refused this app's own key for ${url} (403): the key either lacks the register scope or ` +
          'belongs to a different app. A key from a first registration carries the scope; otherwise register ' +
          'once with PLATFORM_ADMIN_KEY, or mint a key with the register scope.',
        { status: 403, details: body.slice(0, 600) },
      );
    }

    const body = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(body) as unknown;
    } catch {
      parsed = undefined;
    }

    if (!response.ok) {
      throw new OidcError('registration_failed', `the stack returned ${response.status} for ${url}`, {
        status: response.status,
        details: parsed ?? body.slice(0, 600),
      });
    }
    if (typeof parsed !== 'object' || parsed === null) {
      throw new OidcError('registration_failed', `the stack's answer to ${url} is not a registration result`, {
        status: response.status,
        details: body.slice(0, 600),
      });
    }

    const raw = parsed as Record<string, unknown>;
    const auth = raw.auth as { client?: Record<string, unknown> } | undefined;
    const client = auth?.client ?? {};
    return {
      appId: String(raw.appId ?? raw.app_id ?? registration.appId),
      status: typeof raw.status === 'string' ? raw.status : undefined,
      clientId: typeof client.clientId === 'string' ? client.clientId : undefined,
      clientSecret: typeof client.secret === 'string' ? client.secret : undefined,
      apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : undefined,
      raw,
    };
  }

  /**
   * Announce this app to the stack without blocking startup, and without ever
   * being able to fail it.
   *
   * Every failure — a network error, a 400, and a malformed declaration, which
   * will never converge on its own — is logged and swallowed. Nothing reaches
   * the caller.
   */
  registerInBackground(registration: AppRegistration): BackgroundRegistration {
    return new BackgroundRegistration(
      () => this.register(registration),
      this.#logger,
      registration.appId,
    );
  }
}
