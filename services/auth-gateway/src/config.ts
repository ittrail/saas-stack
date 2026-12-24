import { z } from 'zod';
import {
  brandConfigFields,
  envBoolean,
  loadConfig,
  platformAdminKeySchema,
  redisUrlSchema,
  requireOperatorIdentity,
} from '@saas-stack/shared';

const authGatewayConfigSchema = z.object({
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  REDIS_URL: redisUrlSchema.default('redis://localhost:6379'),
  AUTH_PROVIDER: z.enum(['keycloak']).default('keycloak'),
  KEYCLOAK_BASE_URL: z.string().min(1, 'KEYCLOAK_BASE_URL is required'),
  KEYCLOAK_PUBLIC_URL: z.string().optional(),
  // Bootstrap admin — used ONLY to provision the service account on first
  // run (ensureServiceAccount). Never per request: with it unset the service
  // account has to exist already, and that is the only consequence.
  KEYCLOAK_ADMIN_USER: z.string().optional(),
  KEYCLOAK_ADMIN_PASSWORD: z.string().optional(),
  // The dedicated admin service account (client-credentials). REQUIRED: it is
  // the one credential this service talks to Keycloak with at runtime. The
  // gateway used to fall back to `admin-cli` with the master admin password
  // when these were unset, which is the H-5 finding one missing variable
  // away from returning.
  KEYCLOAK_SVC_CLIENT_ID: z.string().min(1, 'KEYCLOAK_SVC_CLIENT_ID is required'),
  KEYCLOAK_SVC_CLIENT_SECRET: z.string().min(1, 'KEYCLOAK_SVC_CLIENT_SECRET is required'),
  // The login, email and account theme the realm is converged to. It has to
  // be a theme the Keycloak image ships; the stack's own is `saas-stack`
  // (keycloak/themes). A name Keycloak does not have is
  // refused at convergence time, logged at error, and the realm keeps the
  // theme it has — never written, because a realm pointed at a missing theme
  // renders Keycloak's bare pages for every app.
  KEYCLOAK_THEME: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/i).default('saas-stack'),
  PLATFORM_ADMIN_KEY: platformAdminKeySchema,
  // Comma-separated exact origins always allowed for CORS (app domains from
  // the apps table are allowed automatically).
  CORS_ALLOWED_ORIGINS: z.string().default(''),
  SHARED_REALM_NAME: z.string().optional(),
  SHARED_REALM_DISPLAY_NAME: z.string().default('SaaS Stack'),
  PORT: z.coerce.number().default(3000),
  // Where Traefik asks whether a sign-in may go on to Keycloak (the
  // `keycloak-authorize` middleware in the compose file). It answers from the
  // start; PORT opens once Keycloak has been reached and set up.
  EDGE_PORT: z.coerce.number().default(3010),
  ENVIRONMENT: z.enum(['sandbox', 'production', 'development']).default('development'),
  ACCOUNT_SELECTOR_ENABLED: envBoolean.default(true),
  AUTH_GATEWAY_PUBLIC_URL: z.string().optional(),
  // ── Consent ──────────────────────────────────────────────────────────────
  // The gate that collects the PLATFORM terms and the app's own,
  // once each, versioned, in the sign-in path. See docs/authentication.md.
  //
  // It needs AUTH_GATEWAY_PUBLIC_URL: the gate is a page a browser is sent to,
  // so a gateway that does not know its own public address cannot host one and
  // logs that it is off rather than pretending otherwise.
  CONSENT_GATE_ENABLED: envBoolean.default(true),
  // The PLATFORM document. Operator configuration and nothing else: no app may
  // declare it, and the scope name `platform` is refused as an app id.
  // Unset means the platform terms are not asked for at all -- the same
  // deliberate no-op the rest of the stack uses for things nobody has written
  // yet, rather than inventing a document.
  PLATFORM_TERMS_URL: z.string().default(''),
  // Opaque. Raising it asks every user again and leaves every record of what
  // they accepted before exactly as it was.
  PLATFORM_TERMS_VERSION: z.string().default(''),
  // Optional JSON map of locale -> heading, e.g. {"en":"...","de":"..."}.
  PLATFORM_TERMS_TITLE: z.string().default(''),
  // The STACK DEFAULT for an app's own terms, used by any app that declares no
  // `terms` block -- layer 1 of the same two-layer resolution mail-templates
  // uses. Unset by default: an operator who has not written a standard product
  // terms document should not have one invented for them.
  APP_TERMS_DEFAULT_URL: z.string().default(''),
  APP_TERMS_DEFAULT_VERSION: z.string().default(''),
  APP_TERMS_DEFAULT_TITLE: z.string().default(''),
  // ── MCP dynamic client registration ──────────────────────────────────────
  // Comma-separated hostnames a dynamically registered MCP client's redirect
  // and other URIs (logo, terms, keys) may name, ADDED to the stack's own list
  // (loopback and the MCP client vendors, MCP_DCR_DEFAULT_TRUSTED_HOSTS in the
  // Keycloak adapter). Written to the realm's Trusted Hosts policy whenever an
  // app with `mcp.dcr.enabled` registers, and at every start once one has. A
  // `*.example.com` entry trusts the whole domain, as Keycloak reads it.
  MCP_DCR_TRUSTED_HOSTS: z
    .string()
    .default('')
    .transform((value) => value.split(',').map((h) => h.trim()).filter(Boolean)),
  // How many clients the shared realm may hold before Keycloak refuses every
  // new anonymous registration (the Max Clients policy, which counts EVERY
  // client in the realm, not only the MCP ones). The operator's number: an
  // app's `mcp.dcr.maxClients` can raise it and never lower it, because one
  // app lowering a realm-wide cap would starve every other app. Raised on the
  // realm at every gateway boot, never lowered there.
  MCP_DCR_MAX_CLIENTS: z.coerce.number().int().positive().default(5000),
  // The cleanup of dynamically registered clients nobody uses
  // (services/dcr-janitor.ts). Without it every connector anyone ever added
  // stays in the realm, and the realm fills up to the cap above. Deleting a
  // client strands a connector that still holds its id (claude.ai never
  // re-registers; its user has to remove and re-add it), so the defaults
  // follow the one authorization server that expires registrations on its
  // own, Cloudflare's workers-oauth-provider: 90 days, renewed on use.
  //
  // How often it runs, in minutes. 0 disables it, like paygate's reminder
  // sweep. Replicas take turns through a Redis lock.
  MCP_DCR_CLEANUP_INTERVAL_MINUTES: z.coerce.number().int().min(0).default(60),
  // A client never seen in use is deleted this many hours after the cleanup
  // first saw it. Long enough for a person who adds a connector today and
  // only authorizes it tomorrow.
  MCP_DCR_ABANDONED_HOURS: z.coerce.number().int().min(0).default(72),
  // A client that was in use is deleted this many days after the cleanup last
  // saw it holding a session or an offline session.
  MCP_DCR_INACTIVE_DAYS: z.coerce.number().int().min(1).default(90),
  // Log what would be deleted, delete nothing.
  MCP_DCR_CLEANUP_DRY_RUN: envBoolean.default(false),
  // Who is mailed when the realm nears the cap, comma-separated; empty sends
  // nothing. The mail goes through the KEYCLOAK_SMTP_* relay below, at most
  // once a day, after a cleanup run that left the realm at or above
  // MCP_DCR_ALERT_PERCENT of its cap. An address that is not one is refused
  // at boot rather than found out when the realm is already full.
  MCP_DCR_ALERT_EMAIL: z
    .string()
    .default('')
    .transform((value) => value.split(',').map((a) => a.trim()).filter(Boolean))
    .refine((list) => list.every((a) => /^[^\s<>,;]+@[^\s<>,;]+$/.test(a)), {
      message: 'MCP_DCR_ALERT_EMAIL must be plain e-mail addresses, comma-separated',
    }),
  MCP_DCR_ALERT_PERCENT: z.coerce.number().int().min(1).max(100).default(80),
  // ── MCP client metadata documents (CIMD) ─────────────────────────────────
  // Whether an MCP client may sign in by the document that describes it
  // instead of registering. It also needs Keycloak's `cimd` feature, which the
  // compose file switches with this same variable; without that the setting
  // does nothing. Off, a restart of this service is all it takes: the policy
  // leaves the realm, discovery stops offering it, clients register dynamically.
  MCP_CIMD_ENABLED: envBoolean.default(true),
  // Comma-separated client metadata documents, ADDED to the stack's own list
  // (MCP_CIMD_DEFAULT_CLIENT_IDS: Claude, ChatGPT, Codex, VS Code and others). Whole
  // URLs, compared character for character; there are no wildcards, because
  // every URL accepted is a client Keycloak keeps for good. An entry that can
  // never match is left out with an error in the log (`usableClientIds`).
  MCP_CIMD_CLIENT_IDS: z
    .string()
    .default('')
    .transform((value) => value.split(',').map((id) => id.trim()).filter(Boolean)),
  // The stack's bootstrap super-admin (the admin portal reads the same
  // variable to hand out the role on first sign-in). No suspension may touch
  // this account, even if the role has been taken from it; anyone holding
  // the super-admin role is protected regardless (docs/operations.md).
  BOOTSTRAP_SUPER_ADMIN_EMAIL: z.string().default('').transform((v) => v.trim().toLowerCase()),
  // ── The operator's identity ──────────────────────────────────────────────
  // The consent gate and the account selector are pages a browser is shown
  // inside a sign-in, and a page that shows a stranger a checkbox needs a
  // footer that says who is asking. The imprint and privacy links come from
  // BRAND_IMPRINT_URL / BRAND_PRIVACY_URL, defaulting to the admin portal's own
  // legal pages on the Keycloak hostname (`resolveLegalUrls`). Required in
  // production; see `requireOperatorIdentity`.
  ...brandConfigFields,
  // ── Keycloak's own outgoing mail ─────────────────────────────────────────
  // Email verification and password reset are sent BY Keycloak, from the
  // realm's own SMTP settings. Without them those flows silently send nothing,
  // which is how a user ends up unable to reset a password and with no error
  // to show for it. Configured here so a fresh stack has working mail on the
  // first boot rather than after somebody remembers the admin portal form.
  //
  // The realm is filled in, never overwritten: an operator who has since set
  // SMTP in the admin portal keeps their settings.
  KEYCLOAK_SMTP_HOST: z.string().default(''),
  KEYCLOAK_SMTP_PORT: z.coerce.number().int().positive().default(587),
  /** 'none', 'starttls' or 'ssl'. Anything else is treated as 'none'. */
  KEYCLOAK_SMTP_ENCRYPTION: z.enum(['none', 'starttls', 'ssl']).default('starttls'),
  KEYCLOAK_SMTP_USER: z.string().default(''),
  KEYCLOAK_SMTP_PASSWORD: z.string().default(''),
  KEYCLOAK_MAIL_FROM: z.string().default(''),
  KEYCLOAK_MAIL_FROM_NAME: z.string().default(''),
  KEYCLOAK_MAIL_REPLY_TO: z.string().default(''),
}).superRefine((data, ctx) => {
  requireOperatorIdentity(data, ctx);
});

export type AuthGatewayConfig = z.infer<typeof authGatewayConfigSchema>;

export function loadAuthGatewayConfig(): AuthGatewayConfig {
  return loadConfig(authGatewayConfigSchema);
}
