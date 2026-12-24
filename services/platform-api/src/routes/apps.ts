import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import {
  AppError,
  ValidationError,
  MAIL_TEMPLATE_KEYS,
  MAIL_LOCALES,
  PLATFORM_CONSENT_SCOPE,
  CONSENT_KEY_PATTERN,
  MAX_APP_CONSENT_DOCUMENTS,
  APP_DOMAIN_PATTERN,
  themeDeclarationSchema,
  LEGAL_LANGUAGES,
  LEGAL_CHECKOUT_TEXT_MAX,
  LEGAL_DOCUMENT_TEXT_MAX,
  isLegalTextUrl,
  STATEMENT_DESCRIPTOR_SUFFIX_RE,
  STATEMENT_DESCRIPTOR_SUFFIX_RULE,
  CLI_CLIENT_ID_RE,
  cliClientIdProblem,
  type AppLegalText,
} from '@saas-stack/shared';
import type { OrchestratorService } from '../services/orchestrator.js';
import type { createAdminAuthMiddleware } from '../middleware/admin-auth.js';
import { refuseForeignApp, type createRegistrantAuth } from '../middleware/registrant-auth.js';
import { APP_ID_MAX_LENGTH, APP_ID_PATTERN } from '../services/app-id.js';

/**
 * An absolute http(s) URL. Where a browser is SENT, a `javascript:` or
 * `data:` URL is a URL to `new URL()` and never one to redirect to.
 */
function httpUrl(field: string) {
  return z
    .string()
    .url()
    .refine((value) => {
      // Zod runs a refinement even after `.url()` has failed, so a value
      // that is no URL at all must not throw here.
      try {
        return /^https?:$/.test(new URL(value).protocol);
      } catch {
        return false;
      }
    }, `${field}: must be an absolute http(s) URL`);
}

/**
 * A registration, in full.
 *
 * STRICT, and deliberately so. Zod's default is to strip a key it does not
 * know, which meant a payload could name a block this schema never heard of --
 * a typo, a field from a newer release, a block sent to the wrong endpoint --
 * and get a `201` back saying the declaration had been made. Convergence is a
 * promise that the stack ends up in the state the app declared, and silently
 * discarding half of that declaration breaks the promise where nobody can see
 * it. An unknown key is now a `400` that names it.
 */
/**
 * STRICT ALL THE WAY DOWN. Every object in the declaration — each block,
 * each tier, each consent document, each mail template — refuses a key it
 * does not know, with the FULL path in the error (`billing.tiers.1.desciption`).
 * Strictness that stopped at the top level caught a misspelt block and let a
 * misspelt field inside one vanish; convergence is a promise about the whole
 * declaration, not its first level.
 */
/** Store product ids per tier key: subscriptions by term, and a one-time purchase. */
const storeProductsSchema = z.record(
  z.string().min(1).max(50),
  z.object({
    monthly: z.string().min(1).max(200).optional(),
    yearly: z.string().min(1).max(200).optional(),
    once: z.string().min(1).max(200).optional(),
  }).strict().refine((p) => Boolean(p.monthly || p.yearly || p.once), 'a product entry names at least one of monthly, yearly, once'),
);

/**
 * One legal text of the app's checkout (order S24): a map of language → text
 * (any of en/de/fr/es; a text that is itself an https URL is fetched), or a
 * single https URL for all four with `{lang}` standing for the language.
 * Issues name the language they are about, so a too-long German waiver is
 * `legal.checkoutWaiver.subscription.de`.
 */
function legalText(max: number, opts: { needsUrlPlaceholder?: boolean } = {}) {
  return z
    .unknown()
    .superRefine((value, ctx) => {
      const issue = (message: string, path: string[] = []) => ctx.addIssue({ code: 'custom', message, path });
      if (typeof value === 'string') {
        if (!isLegalTextUrl(value) || value.length > 2000) {
          issue('a single value is an https URL ({lang} = the language); give texts per language as {"de": "…", "en": "…"}');
        }
        return;
      }
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        issue('a map of language to text, or one https URL');
        return;
      }
      const entries = Object.entries(value as Record<string, unknown>);
      if (entries.length === 0) issue('names at least one of en, de, fr, es');
      for (const [lang, text] of entries) {
        if (!(LEGAL_LANGUAGES as readonly string[]).includes(lang)) {
          issue(`"${lang}" is not one of en, de, fr, es`, [lang]);
          continue;
        }
        if (typeof text !== 'string' || !text.trim()) {
          issue('a text, or an https URL to fetch it from', [lang]);
          continue;
        }
        if (isLegalTextUrl(text)) {
          if (text.length > 2000) issue('a URL of at most 2000 characters', [lang]);
          continue;
        }
        if (text.length > max) {
          issue(`at most ${max} characters${max === LEGAL_CHECKOUT_TEXT_MAX ? ' (Stripe refuses a longer checkout text)' : ''}`, [lang]);
        }
        if (opts.needsUrlPlaceholder && !text.includes('{url}')) {
          issue('must contain {url}, where the link to the terms goes', [lang]);
        }
      }
    })
    .optional() as unknown as z.ZodOptional<z.ZodType<AppLegalText>>;
}

/** A mail template part: a string, or a per-language map of strings. */
function localizedPart(max: number) {
  return z.union([
    z.string().min(1).max(max),
    z.partialRecord(z.enum(MAIL_LOCALES), z.string().min(1).max(max))
      .refine((m) => Object.keys(m).length > 0, 'a per-language part names at least one language'),
  ]);
}

export const createAppSchema = z.object({
  app_id: z
    .string()
    .min(2)
    .max(APP_ID_MAX_LENGTH)
    .regex(APP_ID_PATTERN, 'app_id must be lowercase alphanumeric with hyphens, cannot start or end with a hyphen')
    // `platform` is the consent scope of the PLATFORM terms, which
    // are the operator's and are configured from the environment. An app that
    // could take this id could declare a `terms` block that rewrote them.
    .refine((v) => v !== PLATFORM_CONSENT_SCOPE, '"platform" is a reserved app id'),
  display_name: z.string().min(1).max(255),
  // A registrable hostname, optionally with a port. It feeds the CORS
  // allowlist of the gateway and paygate, where `com` or `localhost` would
  // allow-list the internet with credentials (audit F-21).
  domain: z
    .string()
    .max(255)
    .regex(APP_DOMAIN_PATTERN, 'domain must be a registrable hostname such as app.example.com, optionally with a port')
    .optional(),
  // The same schema the gateway's theme route and its internal tenant route
  // validate with: a colour lands in a <style> block on the login page, so
  // the three entry points refuse the same values (audit F-15).
  theme: themeDeclarationSchema.optional(),
  // The app's HALF of its OIDC client, and only its half. A password policy,
  // MFA, identity providers and realm self-registration are the REALM's —
  // in shared-realm mode one app writing them rewrites them for every app on
  // the stack, on every restart — so they are not declarable at all; a
  // payload that carries one is refused by name (`describeRealmWideKeys`).
  auth: z.object({
    redirectUris: z.array(z.string().url()).min(1, 'At least one redirect URI is required'),
    webOrigins: z.array(z.string().url()).optional(),
    // Where the app sends the browser after an RP-initiated logout
    // (`post_logout_redirect_uri` on the realm's end_session_endpoint). OPTIONAL:
    // omitted or empty, the client accepts any of its `redirectUris` there —
    // Keycloak's `+` — and a registration converges it either way, so what
    // the app declares now is what the realm allows.
    postLogoutRedirectUris: z.array(httpUrl('auth.postLogoutRedirectUris')).optional(),
    // Where the app starts a sign-in of its own accord -- OpenID Connect Core
    // § 4's `initiate_login_uri`. OPTIONAL. The consent gate sends the browser
    // here when a login comes back to a flow that expired under the login
    // form, so the sign-in starts again instead of ending on an error; without
    // it the person gets the gate's error page with a link to `domain`
    // (docs/authentication.md).
    initiateLoginUri: httpUrl('auth.initiateLoginUri').optional(),
  }).strict(),
  mcp: z
    .object({
      resourceUrl: z.string().url(),
      scopes: z
        .array(
          z.object({
            name: z.string().min(1),
            displayName: z.record(z.string(), z.string()).optional(),
          }).strict(),
        )
        .min(1),
      dcr: z
        .object({
          enabled: z.boolean(),
          maxClients: z.number().int().positive().optional(),
          consentRequired: z.boolean().optional(),
          // Hostnames this app's MCP clients register redirect URIs on, beyond
          // loopback and the MCP client vendors the stack trusts already.
          // Added to the realm's Trusted Hosts policy, never replacing it.
          trustedHosts: z.array(z.string().min(1)).optional(),
        })
        .strict()
        .optional(),
      // A static public client for the app's command-line tool (Git
      // Credential Manager): loopback redirect, device flow where declared, tokens with
      // the app's MCP scopes. Converged; dropping it disables the client
      // (declaring it again re-enables it), and only revoking the app's MCP
      // or renaming the client deletes it.
      cliClient: z
        .object({
          clientId: z
            .string()
            .regex(CLI_CLIENT_ID_RE, 'a CLI client id is 3 to 64 lowercase letters, digits or "-"')
            .refine((id) => cliClientIdProblem(id) === null, {
              message: 'a CLI client id may not be "<appId>-app" or a client the stack or Keycloak manages',
            }),
          displayName: z.string().min(1),
          deviceFlow: z.boolean().optional(),
        })
        .strict()
        .optional(),
    })
    .strict()
    .optional(),
  gdpr: z
    .object({
      deleteUserUrl: z.string().url(),
      exportUserDataUrl: z.string().url(),
      // OPTIONAL. Where the platform tells the app that the operator suspended
      // (or reinstated) one of its users, signed exactly like the two above:
      // `{"userId","email","suspended","reason"}`. An app that does not
      // declare it is not told. docs/operations.md.
      suspendUserUrl: z.string().url().optional(),
      // The signing secret for the erasure and export webhooks. OPTIONAL on the
      // wire, exactly like `email.smtp.password`: omitted, or echoed back as
      // the marker `GET /api/v1/apps/{id}` shows, keeps the secret already
      // stored. An app that has none stored must declare one, at least 32
      // characters — the orchestrator refuses the block otherwise.
      webhookSecret: z.string().min(32).optional(),
    })
    .strict()
    .optional(),
  // What a licence for this app is worth, and how long it stays usable after
  // it lapses. Both per app and in one block, so an operator sets them
  // together: `plans` maps a tier key to the entitlements its licence carries,
  // and a tier that is not listed carries none — which means unlimited, not
  // zero. Never invent a number nobody configured.
  licensing: z
    .object({
      graceMonths: z.number().int().min(0).max(60).optional(),
      plans: z
        .record(z.string().min(1), z.record(z.string().min(1), z.number().int().min(0)))
        .optional(),
    })
    .strict()
    .optional(),
  // What this app's transactional mail says, and who it says it is from.
  //
  // The same shape as `mcp` and `licensing`: declared at registration, so
  // deploying the app changes its mail with no admin portal visit. Every key
  // is optional and every one that is absent falls back to the stack defaults
  // shipped in the image, so an app that only wants to reword one mail
  // overrides one key and inherits the other twelve. A template body may
  // supply only the subject, only one part, or all three — the parts it does
  // not supply come from the defaults, because a mail with an HTML part and no
  // text alternative is worse than one with neither customised.
  email: z
    .object({
      fromName: z.string().max(255).optional(),
      replyTo: z.string().email().optional(),
      brandName: z.string().max(255).optional(),
      supportEmail: z.string().email().optional(),
      // The app's own language for mail (order S3). A mail is written in the
      // language of the customer's checkout, else of their account, else
      // this, else English — one of the four the stack ships.
      defaultLocale: z.enum(MAIL_LOCALES).optional(),
      // The app's OWN mail server.
      //
      // Without this block the app keeps using the stack's transport and the
      // stack's from-address, exactly as before. With it, the app sends its
      // own transactional mail through its own relay — which is the only way
      // mail claiming to be from the app's domain passes SPF and DKIM, since
      // the platform's relay is not authorised for it. `from` is therefore the
      // envelope and header From ADDRESS, not a display name: with its own
      // server the app owns the address too, and that is the whole point.
      //
      // `password` is a live credential to a third-party server. It is sealed
      // before it is stored, never returned by any endpoint, and never logged.
      // Omit it when re-declaring to keep the one already stored.
      //
      // `host` and `from` are REQUIRED once the block is present, and `from`
      // must parse as an email address -- it is the envelope and header From
      // ADDRESS, not a display name. A display name goes in `fromName`.
      //
      // NULLABLE, and the three cases differ:
      //   omitted   -- keep whatever transport is already stored
      //   an object -- use this transport
      //   null      -- remove the transport; the app returns to the stack relay
      // See OrchestratorService.sealAppMail for why omission is sticky.
      smtp: z
        .object({
          host: z.string().min(1).max(255),
          port: z.number().int().min(1).max(65535).optional().default(587),
          secure: z.boolean().optional().default(false),
          // With `secure: false` the relay MUST offer STARTTLS or the mail
          // is refused, because the alternative is the relay credential and
          // every message in the clear. `false` is for a relay on a trusted
          // network only, and it is written here so it can be seen.
          requireTls: z.boolean().optional().default(true),
          user: z.string().max(255).optional(),
          password: z.string().max(1024).optional(),
          from: z.string().email(),
          fromName: z.string().max(255).optional(),
        })
        .strict()
        .nullable()
        .optional(),
      // partialRecord, not record: with an enum key type Zod 4 makes every key
      // REQUIRED, so `z.record` here would force an app that rewords one mail
      // to restate all of them — the opposite of the documented rule that an
      // app overriding one key inherits the defaults for the others.
      //
      // Each part is one string for every language, or a map from a language
      // to its text (order S3). A language the map leaves out gets the stack's
      // own wording in that language, never the app's text in another.
      templates: z
        .partialRecord(
          z.enum(MAIL_TEMPLATE_KEYS),
          z.object({
            subject: localizedPart(500).optional(),
            html: localizedPart(200_000).optional(),
            text: localizedPart(200_000).optional(),
          }).strict(),
        )
        .optional(),
    })
    .strict()
    .optional(),
  // THE APP'S OWN TERMS OF SERVICE.
  //
  // The second of the two documents a user accepts. The first is the
  // PLATFORM terms, which are the operator's, arrive from the environment, and
  // are not declarable here at any price — see docs/authentication.md.
  //
  // The same shape as `email` and `licensing`: declared at registration, so
  // deploying the app changes what its users are asked, with no admin portal
  // visit and no page for the app to render. The stack hosts the gate, themed
  // for this app, in the sign-in path.
  //
  // NULLABLE, and the three cases differ exactly as `email.smtp`'s do:
  //   omitted   -- keep whatever is already stored (convergence merges)
  //   an object -- these terms, at this version
  //   null      -- no app terms; the user is asked for the platform's alone,
  //                even on a stack that configures a default app document
  //
  // `version` is opaque and is the whole mechanism: RAISING IT ASKS EVERY USER
  // AGAIN, and leaves every record of what they accepted before exactly as it
  // was. Editing a document WITHOUT raising it is refused with
  // TERMS_VERSION_IMMUTABLE, because the consents already recorded name that
  // version and would otherwise stop meaning what they said.
  terms: z
    .object({
      version: z.string().min(1).max(64),
      url: z.string().url(),
      /** locale -> heading shown on the gate. Falls back to the app's name. */
      title: z.record(z.string(), z.string()).optional(),
      // The document itself (PDF, text or Markdown, https), attached to the
      // contract confirmation mail (order S22). See AppTermsConfig.documentUrl.
      documentUrl: z.string().url().refine((u) => u.startsWith('https://'), 'documentUrl must be https').optional(),
    })
    .strict()
    .nullable()
    .optional(),
  // THE GENERAL FORM: an ORDERED LIST of documents.
  //
  // `terms` above is the shorthand for the common case, and it stays: it is
  // exactly this list with one entry keyed `terms`. `consents` is what an app
  // sends when one document is not enough -- a product's Terms AND a separate
  // Art. 28 processing agreement, or a marketing consent beside them -- which
  // is the whole reason this exists: an app that has to build its own second
  // gate is an app the stack failed.
  //
  // `key` is the document's IDENTITY within this app. `(app, key, version)`
  // identifies a document, so a key is what makes "raise the DPA's version"
  // mean the DPA and nothing else. It is stable for ever: changing a key does
  // not rename a document, it declares a NEW one and asks everybody again.
  //
  // ORDER IS THE PRESENTATION ORDER. The platform's document always comes
  // first -- it is stack-owned and no payload can move, rename or replace it --
  // and these follow in the order they are written here.
  //
  // `required` DEFAULTS TO TRUE. A `false` entry is shown, is recordable and
  // does not block: that is what a marketing or analytics consent needs, and
  // the refusal of one is recorded exactly as an acceptance is, because "asked
  // and declined" is a materially different fact from "never asked".
  //
  // The three states are `terms`' own, and none of them ever deletes history:
  //   omitted    -- keep whatever is already stored
  //   a list     -- exactly these documents; anything DROPPED from it simply
  //                 stops being asked, and its records stay
  //   [] or null -- this app asks for nothing of its own
  consents: z
    .array(
      z.object({
        key: z
          .string()
          .min(1)
          .max(64)
          .refine(
            (v) => CONSENT_KEY_PATTERN.test(v),
            'a consent key must be lowercase letters, digits, "-" or "_" (e.g. "terms", "dpa")',
          ),
        version: z.string().min(1).max(64),
        url: z.string().url(),
        title: z.record(z.string(), z.string()).optional(),
        required: z.boolean().optional(),
        documentUrl: z.string().url().refine((u) => u.startsWith('https://'), 'documentUrl must be https').optional(),
      }).strict(),
    )
    .max(MAX_APP_CONSENT_DOCUMENTS)
    .refine(
      (list) => new Set(list.map((c) => c.key)).size === list.length,
      'each consent key may appear once: a key IS the document within this app',
    )
    .nullable()
    .optional(),
  // THE APP'S OWN CHECKOUT WORDING (order S24): the withdrawal notice above
  // Pay per kind, the terms line, and the withdrawal instructions and model
  // form of the contract confirmation. Each wins over the operator's file in
  // LEGAL_DIR, which wins over the built-in text. Omitted keeps, an object
  // replaces, null removes.
  legal: z
    .object({
      checkoutWaiver: z.object({
        subscription: legalText(LEGAL_CHECKOUT_TEXT_MAX),
        payment: legalText(LEGAL_CHECKOUT_TEXT_MAX),
      }).strict().optional(),
      termsLine: legalText(LEGAL_CHECKOUT_TEXT_MAX, { needsUrlPlaceholder: true }),
      withdrawalInstructions: z.object({
        subscription: legalText(LEGAL_DOCUMENT_TEXT_MAX),
        payment: legalText(LEGAL_DOCUMENT_TEXT_MAX),
      }).strict().optional(),
      modelForm: legalText(LEGAL_DOCUMENT_TEXT_MAX),
    })
    .strict()
    .nullable()
    .optional(),
  // THE APP STORES (order S15). Per store: the identifiers, the credential
  // the stack calls the store's API with (sealed at rest, redacted on read,
  // omitted to keep the stored one), and which store product is which tier
  // and term. Prices live in the store consoles. Three states like `email`:
  // omitted keeps, an object replaces, null removes.
  stores: z
    .object({
      apple: z.object({
        bundleId: z.string().min(1).max(255),
        issuerId: z.string().min(1).max(100),
        keyId: z.string().min(1).max(50),
        privateKey: z.string().min(1).max(10_000).optional(),
        appAppleId: z.number().int().positive().optional(),
        environment: z.enum(['production', 'sandbox']).optional(),
        products: storeProductsSchema,
      }).strict().optional(),
      google: z.object({
        packageName: z.string().min(1).max(255),
        serviceAccountJson: z.string().min(1).max(20_000).optional(),
        pubsubAudience: z.string().min(1).max(500).optional(),
        pushToken: z.string().min(16).max(200).optional(),
        products: storeProductsSchema,
      }).strict().optional(),
    })
    .strict()
    .nullable()
    .optional(),
  billing: z
    .object({
      provider: z.string().optional(),
      tierAfterRegistration: z.string().optional(),
      // The reminder a consumer gets before a subscription renews (order S5):
      // days before the renewal, per cycle. Omitted: 14 days for a yearly
      // subscription, none for a monthly one. 0 switches it off.
      renewalReminder: z
        .object({
          yearlyDays: z.number().int().min(0).max(90).optional(),
          monthlyDays: z.number().int().min(0).max(27).optional(),
        })
        .strict()
        .optional(),
      // Where the app is told that a user's entitlement changed (order S13),
      // signed with `gdpr.webhookSecret` exactly like the GDPR webhooks.
      entitlementWebhookUrl: z.string().url().optional(),
      // The app's name on its customers' card statements, after the stack
      // account's prefix: "OPERATOR* DEMOAPP" (shared statement-descriptor.ts).
      statementDescriptorSuffix: z
        .string()
        .regex(STATEMENT_DESCRIPTOR_SUFFIX_RE, STATEMENT_DESCRIPTOR_SUFFIX_RULE)
        .optional(),
      creditTypes: z
        .array(
          z.object({
            id: z.string().min(1),
            displayName: z.record(z.string(), z.string()),
          }).strict(),
        )
        .optional(),
      tiers: z
        .array(
          z.object({
            key: z.string().min(1),
            displayName: z.record(z.string(), z.string()),
            billingName: z.string().optional(),
            monthlyPrice: z.string().optional(),
            annualPrice: z.string().optional(),
            // A price paid once that unlocks the tier for good (order S10).
            oneTimePrice: z.string().optional(),
            currency: z.string().length(3).optional().default('EUR'),
            // false keeps the tier off the public price list and the widgets;
            // it is sold through the app-key checkout only (order S9).
            listed: z.boolean().optional(),
            credits: z
              .array(
                z.object({
                  id: z.string().min(1),
                  addOnSubscription: z.number().int().min(0).optional(),
                  monthlyReload: z.number().int().min(0).optional(),
                  monthlyCap: z.number().int().min(0).optional(),
                  annualReload: z.number().int().min(0).optional(),
                  annualCap: z.number().int().min(0).optional(),
                }).strict(),
              )
              .optional(),
            features: z.array(z.record(z.string(), z.string())).optional(),
            // Which plan the pricing table leads with. Declared, because only
            // the app knows which of its plans it wants to sell. The tier
            // ORDER is the order of this array and needs no field of its own.
            featured: z.boolean().optional(),
          }).strict(),
        )
        .optional(),
      creditPacks: z
        .array(
          z.object({
            key: z.string().min(1),
            displayName: z.record(z.string(), z.string()),
            billingName: z.string().optional(),
            credits: z.array(
              z.object({
                id: z.string().min(1),
                amount: z.number().int().min(1),
              }).strict(),
            ),
            price: z.string().min(1),
            currency: z.string().length(3).optional().default('EUR'),
          }).strict(),
        )
        .optional(),
    })
    .strict()
    .optional(),
}).strict();

/**
 * The keys of `auth` that used to be accepted and applied to the REALM.
 *
 * Every one of them is shared by every app in shared-realm mode (docs/authentication.md,
 * "Shared realm and per-tenant mode"), and an app that sent them rewrote the login
 * page and the password rules of every other app on each of its restarts.
 * The schema no longer knows them; this names them, so the 400 says what the
 * key is and where it actually belongs rather than "unrecognized key".
 */
export const REALM_WIDE_AUTH_KEYS = ['passwordPolicy', 'mfa', 'identityProviders', 'registrationEnabled'] as const;

export function describeRealmWideKeys(body: unknown): Array<{ path: string; message: string }> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return [];
  const auth = (body as { auth?: unknown }).auth;
  if (!auth || typeof auth !== 'object' || Array.isArray(auth)) return [];
  return Object.keys(auth as Record<string, unknown>)
    .filter((key): key is (typeof REALM_WIDE_AUTH_KEYS)[number] =>
      (REALM_WIDE_AUTH_KEYS as readonly string[]).includes(key),
    )
    .map((key) => ({
      path: `auth.${key}`,
      message:
        `auth.${key} is a realm-wide setting, not an app declaration: in shared-realm mode it applies to ` +
        'every app on the stack. It is set by the operator on the realm (docs/authentication.md, "Operator pages and policy"). Remove it ' +
        'from the declaration.',
    }));
}

/**
 * Zod's issues, with an unrecognised key named by its FULL path.
 *
 * An `unrecognized_keys` issue carries the path of the OBJECT that refused
 * (`billing.tiers.1`) and the keys in a separate field; joined naively that
 * reads as "billing.tiers.1: Unrecognized key" and sends the reader looking
 * at the tier rather than at the typo inside it. One issue per key, at the
 * key's own path, is what a 400 owes the person who typed it.
 */
export function describeIssues(issues: z.ZodError['issues']): Array<{ path: string; message: string }> {
  const out: Array<{ path: string; message: string }> = [];
  for (const issue of issues) {
    if (issue.code === 'unrecognized_keys') {
      for (const key of issue.keys) {
        out.push({
          path: [...issue.path, key].join('.'),
          message: `Unrecognized key "${key}"${issue.path.length ? ` in ${issue.path.join('.')}` : ''}`,
        });
      }
    } else {
      out.push({ path: issue.path.join('.'), message: issue.message });
    }
  }
  return out;
}

/**
 * The blocks a registration declares that a PATCH can also converge on its
 * own, because they are APP RECORD STATE and nothing else: the platform reads
 * them out of `apps.config` when it needs them, and writing them changes no
 * Keycloak realm, no Paddle product and no consent document.
 *
 * They are taken from `createAppSchema.shape` rather than restated, so the
 * shape a PATCH accepts cannot drift from the shape a registration accepts.
 */
const CONVERGEABLE_BLOCKS = ['gdpr', 'licensing', 'email'] as const;

/**
 * The blocks that are a registration's business alone.
 *
 * Each one is a declaration about something OUTSIDE this database -- `auth`
 * and `theme` and `mcp` are Keycloak clients, realm attributes and client
 * scopes; `billing` is paygate and a payment provider's product catalogue;
 * `terms` is a consent document that can REFUSE the call outright when a
 * version is reused for different text. Storing any of them in `apps.config`
 * without making the remote call would leave the record claiming a state the
 * stack is not in, which is the same lie this endpoint was just fixed for.
 *
 * `POST /api/v1/apps` is convergent -- it is the call an app already makes on
 * every boot -- so there is nothing a PATCH would add except a second, worse
 * way to do it. Naming them here is what turns "your block vanished" into an
 * error message that says where to send it.
 */
const REGISTRATION_ONLY_BLOCKS = [
  'auth',
  'theme',
  'mcp',
  'terms',
  'consents',
  'legal',
  'billing',
] as const;

/**
 * An update to an app's stored record.
 *
 * STRICT, like `createAppSchema` and for the same reason. This schema used to
 * accept `display_name`, `domain` and `config` and STRIP everything else: an
 * app PATCHing the top-level `gdpr` block that the GDPR integration guide's
 * own shape encourages had it silently discarded and was answered `200 OK`.
 * One consumer sent its GDPR webhook URLs and its signing secret on every boot
 * for months; none of it ever landed, and nothing anywhere said so.
 */
export const updateAppSchema = z.object({
  display_name: z.string().min(1).max(255).optional(),
  domain: createAppSchema.shape.domain,
  /**
   * The free-form escape hatch, unchanged: shallow-merged into the stored
   * config, top-level keys replaced. A block named BOTH here and at the top
   * level is taken from the top level, where it was validated.
   */
  config: z.record(z.string(), z.unknown()).optional(),
  // Nullable, because the three-state rule for a config block -- omitted
  // keeps, a value replaces, null clears -- has to hold on the verb people
  // actually use to change one block. Without it `{"gdpr": null}` was a 400
  // while `{"config": {"gdpr": null}}` cleared it, so the documented way
  // failed and the undocumented way worked.
  gdpr: createAppSchema.shape.gdpr.nullable(),
  licensing: createAppSchema.shape.licensing.nullable(),
  email: createAppSchema.shape.email.nullable(),
}).strict();

/**
 * Say what was wrong with the top-level keys, by name, before Zod says
 * "unrecognized key".
 *
 * A registration-only block gets an error that names the endpoint that can
 * actually converge it; anything else gets told it is not a field of this
 * endpoint at all. Either way the caller learns which key, which is the whole
 * point -- the defect this replaces was not that the block was refused, it was
 * that nothing was said.
 */
function describeRejectedKeys(body: unknown): Array<{ path: string; message: string }> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return [];
  const known = new Set(Object.keys(updateAppSchema.shape));
  const issues: Array<{ path: string; message: string }> = [];
  for (const key of Object.keys(body as Record<string, unknown>)) {
    if (known.has(key)) continue;
    if ((REGISTRATION_ONLY_BLOCKS as readonly string[]).includes(key)) {
      issues.push({
        path: key,
        message:
          `"${key}" is declared at registration, not by PATCH: converging it changes state ` +
          'outside this database. Send it to POST /api/v1/apps, which is convergent and may ' +
          'be called on every boot.',
      });
    } else {
      issues.push({
        path: key,
        message:
          `"${key}" is not a field of PATCH /api/v1/apps/{app_id}. It accepts display_name, ` +
          `domain, config and the ${CONVERGEABLE_BLOCKS.join(', ')} blocks.`,
      });
    }
  }
  return issues;
}

export function appsRoutes(
  orchestrator: OrchestratorService,
  adminAuth: ReturnType<typeof createAdminAuthMiddleware>,
  registrantAuth: ReturnType<typeof createRegistrantAuth>,
) {
  return async function (fastify: FastifyInstance): Promise<void> {
    // POST /api/v1/apps - Create/onboard a new app
    //
    // Two credentials open this one route: the platform key, for any app,
    // and the app's own key with the `register` scope, for its own app
    // (audit F-04). Everything else on this API stays platform-key only.
    fastify.post(
      '/api/v1/apps',
      { preHandler: registrantAuth },
      async (request, reply) => {
        const realmWide = describeRealmWideKeys(request.body);
        if (realmWide.length > 0) {
          throw new AppError(
            realmWide.map((i) => i.message).join(' '),
            400,
            'REALM_WIDE_SETTING',
            { issues: realmWide },
          );
        }

        const parsed = createAppSchema.safeParse(request.body);

        if (!parsed.success) {
          throw new ValidationError('Invalid app configuration', {
            issues: describeIssues(parsed.error.issues),
          });
        }

        const data = parsed.data;
        const registrant = request.registrant!;
        refuseForeignApp(registrant, data.app_id);

        // One declaration or the other, never both in the same payload. They
        // are two spellings of the same thing, and a payload that sends both
        // is a payload whose author believes something about the precedence
        // between them -- so the only safe answer is to say which one to send
        // rather than to pick.
        if (data.consents !== undefined && data.terms !== undefined) {
          throw new ValidationError(
            'Declare either `terms` (the one-document shorthand) or `consents` (the ordered ' +
              'list), not both. `terms` is exactly `consents: [{ key: "terms", ... }]`, so a ' +
              'payload carrying both is ambiguous about which document is meant.',
            { code: 'CONSENT_DECLARATION_AMBIGUOUS' },
          );
        }

        const result = await orchestrator.onboardApp(
          {
            appId: data.app_id,
            displayName: data.display_name,
            domain: data.domain,
            theme: data.theme,
            auth: {
              redirectUris: data.auth.redirectUris,
              webOrigins: data.auth.webOrigins,
              postLogoutRedirectUris: data.auth.postLogoutRedirectUris,
              initiateLoginUri: data.auth.initiateLoginUri,
            },
            gdpr: data.gdpr,
            licensing: data.licensing,
            email: data.email,
            terms: data.terms,
            consents: data.consents,
            billing: data.billing,
            mcp: data.mcp,
            stores: data.stores,
            legal: data.legal,
          },
          registrant,
        );

        reply.status(201).send(result);
      },
    );

    // GET /api/v1/apps - List all apps
    fastify.get(
      '/api/v1/apps',
      { preHandler: adminAuth },
      async (_request, reply) => {
        const result = await orchestrator.listApps();
        reply.send({ apps: result });
      },
    );

    // GET /api/v1/apps/:appId - Get app details
    fastify.get<{ Params: { appId: string } }>(
      '/api/v1/apps/:appId',
      { preHandler: adminAuth },
      async (request, reply) => {
        const { appId } = request.params;
        const result = await orchestrator.getApp(appId);
        reply.send(result);
      },
    );

    // PATCH /api/v1/apps/:appId - Update app
    fastify.patch<{ Params: { appId: string } }>(
      '/api/v1/apps/:appId',
      { preHandler: adminAuth },
      async (request, reply) => {
        const { appId } = request.params;

        // Named first, so a rejected key is rejected by NAME rather than by
        // Zod's generic "unrecognized key(s)".
        const named = describeRejectedKeys(request.body);
        if (named.length > 0) {
          throw new ValidationError('Invalid update payload', { issues: named });
        }

        const parsed = updateAppSchema.safeParse(request.body);

        if (!parsed.success) {
          throw new ValidationError('Invalid update payload', {
            issues: describeIssues(parsed.error.issues),
          });
        }

        const data = parsed.data;

        // The accepted blocks are app-record state, so they go where app-record
        // state lives -- into `config`, through the SAME shallow merge and the
        // SAME `email` sealing that convergence and a `config` PATCH already
        // use. A block named at the top level wins over one inside `config`:
        // it is the one that was validated.
        const record: Record<string, unknown> | undefined =
          data.config !== undefined || CONVERGEABLE_BLOCKS.some((k) => data[k] !== undefined)
            ? { ...(data.config ?? {}) }
            : undefined;
        if (record) {
          for (const key of CONVERGEABLE_BLOCKS) {
            if (data[key] !== undefined) record[key] = data[key];
          }
        }

        const result = await orchestrator.updateApp(appId, {
          displayName: data.display_name,
          domain: data.domain,
          config: record,
        });

        reply.send(result);
      },
    );

    // DELETE /api/v1/apps/:appId - Delete app
    //
    // `?hard=true` removes the app and everything that references it. It is
    // REFUSED with a 409 when the app holds a licence signing key, because
    // destroying that key ends any chance of renewing or re-issuing a licence
    // sold under it. `?purge_licensing=true` is the caller saying so on the
    // record; there is deliberately no way to do it by accident.
    fastify.delete<{
      Params: { appId: string };
      Querystring: { hard?: string; purge_licensing?: string };
    }>(
      '/api/v1/apps/:appId',
      { preHandler: adminAuth },
      async (request, reply) => {
        const { appId } = request.params;
        const hard = request.query.hard === 'true';
        const purgeLicensing = request.query.purge_licensing === 'true';

        await orchestrator.deleteApp(appId, hard, { purgeLicensing });

        reply.status(204).send();
      },
    );
  };
}
