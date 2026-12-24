import { z } from 'zod';
import {
  brandConfigFields,
  envBoolean,
  loadConfig,
  platformAdminKeySchema,
  redisUrlSchema,
  requireOperatorIdentity,
} from '@saas-stack/shared';

const paygateConfigSchema = z.object({
  // ── The operator's identity ──────────────────────────────────────────────
  // Who sends the mail and who sells the thing, in law. The footer of all
  // nineteen templates carries the legal name, the address and the imprint /
  // privacy / terms links (`_layout.html`, `_layout.txt`); the invoice footer
  // and the checkout consent read the same fields. Spread FIRST so a field
  // restated further down with the same schema is an override, not a
  // duplicate. Legal name, address and e-mail are required in production;
  // see `requireOperatorIdentity` below.
  ...brandConfigFields,
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required').default('postgresql://localhost:5432/paygate_db'),
  REDIS_URL: redisUrlSchema.default('redis://localhost:6379'),
  BILLING_PROVIDER: z.enum(['paddle', 'stripe']).default('paddle'),
  // Paddle config (required when BILLING_PROVIDER=paddle)
  PADDLE_API_KEY: z.string().default(''),
  PADDLE_WEBHOOK_SECRET: z.string().default(''),
  PADDLE_ENVIRONMENT: z.enum(['sandbox', 'production']).default('sandbox'),
  // Stripe config (required when BILLING_PROVIDER=stripe)
  STRIPE_SECRET_KEY: z.string().default(''),
  STRIPE_WEBHOOK_SECRET: z.string().default(''),
  // ── Stripe Checkout compliance ───────────────────────────────────────────
  // What every hosted checkout collects and says, for a seller in the EU.
  // Stripe is not merchant of record, so the address, the VAT id, the terms
  // consent and the withdrawal waiver are the seller's job — and therefore
  // the stack's. Paddle does all of this on its own page and ignores these.
  //
  // The terms consent needs a Terms-of-Service URL on the Stripe account
  // (Dashboard → Settings → Business → Public details). Stripe REFUSES the
  // session without one; paygate logs exactly that and lets the refusal
  // through rather than silently dropping the consent.
  STRIPE_CHECKOUT_TOS_CONSENT: envBoolean.default(true),
  // Stripe Tax. Needs a registration and a head-office address on the
  // account, and every price to carry a tax behaviour; off by default because
  // an account without it refuses every checkout.
  STRIPE_AUTOMATIC_TAX: envBoolean.default(false),
  STRIPE_ALLOW_PROMOTION_CODES: envBoolean.default(false),
  // Whether a declared amount INCLUDES tax. `inclusive` (the default) is what
  // lets a consumer pricing page say "incl. VAT" and charge exactly that.
  // Stamped on every price the stack creates; a Stripe price cannot change it
  // afterwards, so existing prices keep whatever they were created with.
  STRIPE_TAX_BEHAVIOR: z.enum(['inclusive', 'exclusive']).default('inclusive'),
  // The seller, as it must appear on an invoice: legal name and VAT id. Put on
  // the invoice footer of every one-time purchase and on every customer the
  // stack learns about, so a Stripe invoice names who sold the thing.
  BRAND_LEGAL_NAME: z.string().default(''),
  BRAND_VAT_ID: z.string().default(''),
  // The terms the checkout consent links to when the app declares none.
  BRAND_TERMS_URL: z.string().default(''),
  PLATFORM_ADMIN_KEY: platformAdminKeySchema,
  // Comma-separated exact origins always allowed for CORS (app domains from
  // the apps table are allowed automatically).
  CORS_ALLOWED_ORIGINS: z.string().default(''),
  // Expected `iss` claim of user JWTs (the Keycloak realm issuer URL).
  // When unset, issuer verification is skipped (signature is still required).
  AUTH_TOKEN_ISSUER: z.string().optional(),
  // THE STACK'S OWN WEB SURFACE, named so it can be told apart from an app.
  //
  // `/public/v1/...` accepts a user token only if it was minted for the app in
  // the URL (`azp === <appId>-app`), which is what stops one tenant's token
  // being replayed against another tenant's billing. The stack now serves the
  // manage-my-plan page itself, from the admin portal, and that page holds a
  // token minted for the PORTAL's client — so under that rule it could not
  // read the plan of any app at all.
  //
  // This names the one client that is allowed to act for a user on any app:
  // the stack's own portal, which the operator runs, on the stack's own
  // hostname. It is still the USER's token and still only ever reaches that
  // user's own subscription — `userId` comes from `sub` either way, so nothing
  // here lets anybody see somebody else's billing. Unset (the default) keeps
  // the strict per-app rule and disables the hosted page's billing calls.
  STACK_PORTAL_CLIENT_ID: z.string().default(''),
  // ── Licensing ────────────────────────────────────────────────────────────
  // Signing lives in platform-api, which holds the root and the app keys;
  // paygate decides WHAT a licence says (from the subscription) and asks for
  // it to be signed.
  PLATFORM_API_URL: z.string().default('http://platform-api:3002'),
  // Used to resolve the holder's name and email for a licence. Without it the
  // licence is still issued — with the user id as the holder — rather than
  // not issued at all.
  AUTH_GATEWAY_URL: z.string().default('http://auth-gateway:3000'),
  // Instance-wide default; an app overrides it with config.licensing.graceMonths.
  LICENSE_GRACE_MONTHS: z.coerce.number().int().min(0).max(60).default(3),
  // ── Transactional mail ───────────────────────────────────────────────────
  // One relay for everything the stack sends about money and licences.
  // Keycloak's own mail (verification, password reset) is configured on the
  // realm and sent by Keycloak; it deliberately does not come through here.
  MAIL_SMTP_HOST: z.string().default(''),
  MAIL_SMTP_PORT: z.coerce.number().int().positive().default(587),
  MAIL_SMTP_SECURE: envBoolean.default(false),
  // A relay that offers no STARTTLS is refused unless this says false, which
  // is for a relay on a trusted network only (MailHog on a laptop). Read
  // here, explicitly, and handed to the transport: the shared mailer no
  // longer consults the environment on paygate's behalf.
  MAIL_SMTP_REQUIRE_TLS: envBoolean.default(true),
  // The mail servers APPS name are reached at public addresses only. true lets
  // them stand in the stack's own network, for an operator whose apps share an
  // internal relay.
  APP_SMTP_ALLOW_PRIVATE: envBoolean.default(false),
  MAIL_SMTP_USER: z.string().default(''),
  MAIL_SMTP_PASSWORD: z.string().default(''),
  MAIL_FROM: z.string().default(''),
  MAIL_FROM_NAME: z.string().default(''),
  // ── At-rest secrets ──────────────────────────────────────────────────────
  // Opens an app's own SMTP password, sealed by platform-api with the same
  // scrypt → AES-256-GCM envelope the licence roots use. It must be the SAME
  // value both services see, or an app's declared transport cannot be used and
  // its mail fails rather than going out through the stack's relay.
  //
  // Unset falls back to LICENSE_ROOT_PASSWORD, so an existing deployment and
  // the local .env keep working without being edited.
  SECRET_ENCRYPTION_PASSWORD: z.string().default(''),
  LICENSE_ROOT_PASSWORD: z.string().default(''),
  // Where the stack's default templates live inside the image. Mount a
  // directory over this path to change any wording without a rebuild.
  MAIL_TEMPLATE_DIR: z.string().default('/app/mail-templates'),
  // The name a customer sees on the mail when the app declares none of its own.
  BRAND_NAME: z.string().default('SaaS Stack'),
  // The admin portal's public origin — `https://auth.<domain>`, the Keycloak
  // hostname — which is where the default legal pages live when no
  // BRAND_*_URL is set. paygate has no other way to know it.
  PORTAL_PUBLIC_URL: z.string().default(''),
  // The operator's reviewed legal wording, shared with the admin portal's
  // legal pages: the checkout's withdrawal notice and terms line per kind
  // and language (checkout-legal-texts.ts). Unset or empty: the built-in.
  LEGAL_DIR: z.string().default(''),
  // Who is told when a cancellation from the public page needs a person:
  // nothing found, extraordinary, a store involved. Empty: BRAND_EMAIL.
  CANCELLATION_NOTIFY_EMAIL: z.string().default(''),
  // The seller on an e-invoice to a public body (S14): the country of
  // BRAND_ADDRESS (else the VAT id's prefix), and where to transfer to.
  BRAND_COUNTRY: z.string().default(''),
  BRAND_IBAN: z.string().default(''),
  BRAND_BIC: z.string().default(''),
  // Order S21: every Stripe checkout is handed out as the stack's order page
  // (summary + "order with obligation to pay"), the provider's page only
  // after that button. false hands out Stripe's URL directly.
  CHECKOUT_ORDER_PAGE: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
  // Order S11: German annual subscriptions cancellable with one month's notice
  // after their first term, the rest refunded. Off until legal review.
  STRIPE_DE_MONTHLY_NOTICE: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  // ── Scheduled reminders ──────────────────────────────────────────────────
  // Four of the nineteen mails are not events at all — nothing happens when a
  // trial is three days from converting. A sweep finds them. 0 disables it.
  MAIL_REMINDER_INTERVAL_MINUTES: z.coerce.number().int().min(0).default(60),
  /** How many days before a trial converts the warning goes out. */
  TRIAL_ENDING_DAYS: z.coerce.number().int().min(1).max(90).default(3),
  /** How many days before `expires_at` the licence warning goes out. */
  LICENSE_EXPIRING_DAYS: z.coerce.number().int().min(1).max(365).default(14),
  /** How many days before `grace_until` the last warning goes out. */
  LICENSE_GRACE_ENDING_DAYS: z.coerce.number().int().min(1).max(365).default(7),
  // ── Retention ────────────────────────────────────────────────────────────
  // A provider's webhook payload carries the customer's name, e-mail and
  // billing address, and nothing reads it once the event is processed — the
  // row only has to exist as the replay ledger. The same sweep that sends the
  // reminders blanks the payload (and `financial_transactions.provider_data`,
  // the same blob) once a row is older than this; the event id, type, status
  // and the accounting fields stay. Storage limitation, GDPR Art. 5(1)(e).
  WEBHOOK_PAYLOAD_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
  PORT: z.coerce.number().default(3001),
  ENVIRONMENT: z.enum(['sandbox', 'production', 'development']).default('development'),
  PLATFORM_DB_URL: z.string().min(1, 'PLATFORM_DB_URL is required'),
}).superRefine((data, ctx) => {
  if (data.BILLING_PROVIDER === 'paddle') {
    if (!data.PADDLE_API_KEY) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'PADDLE_API_KEY is required when BILLING_PROVIDER=paddle', path: ['PADDLE_API_KEY'] });
    }
    if (!data.PADDLE_WEBHOOK_SECRET) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'PADDLE_WEBHOOK_SECRET is required when BILLING_PROVIDER=paddle', path: ['PADDLE_WEBHOOK_SECRET'] });
    }
  }
  if (data.BILLING_PROVIDER === 'stripe') {
    if (!data.STRIPE_SECRET_KEY) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'STRIPE_SECRET_KEY is required when BILLING_PROVIDER=stripe', path: ['STRIPE_SECRET_KEY'] });
    }
    if (!data.STRIPE_WEBHOOK_SECRET) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'STRIPE_WEBHOOK_SECRET is required when BILLING_PROVIDER=stripe', path: ['STRIPE_WEBHOOK_SECRET'] });
    }
  }
  requireOperatorIdentity(data, ctx);
});

export type PaygateConfig = z.infer<typeof paygateConfigSchema>;

export function loadPaygateConfig(): PaygateConfig {
  return loadConfig(paygateConfigSchema);
}

/** The relay the mailer actually uses: MAIL_SMTP_*, with BRAND_NAME as the sender name of last resort. */
export function resolveMailConfig(config: PaygateConfig): {
  host?: string;
  port: number;
  secure: boolean;
  requireTls: boolean;
  user?: string;
  password?: string;
  from?: string;
  fromName?: string;
} {
  return {
    host: config.MAIL_SMTP_HOST || undefined,
    port: config.MAIL_SMTP_PORT,
    secure: config.MAIL_SMTP_SECURE,
    requireTls: config.MAIL_SMTP_REQUIRE_TLS,
    user: config.MAIL_SMTP_USER || undefined,
    password: config.MAIL_SMTP_PASSWORD || undefined,
    from: config.MAIL_FROM || undefined,
    fromName: config.MAIL_FROM_NAME || config.BRAND_NAME || undefined,
  };
}
