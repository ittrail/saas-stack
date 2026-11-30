import { z } from 'zod';
import { envBoolean, loadConfig, platformAdminKeySchema, redisUrlSchema } from '@saas-stack/shared';

const platformApiConfigSchema = z.object({
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required').default('postgresql://localhost:5432/platform_db'),
  REDIS_URL: redisUrlSchema.default('redis://localhost:6379'),
  AUTH_GATEWAY_URL: z.string().default('http://auth-gateway:3000'),
  PAYGATE_URL: z.string().default('http://paygate:3001'),
  // Mirrors paygate's BILLING_PROVIDER — reported by GET /api/v1/providers.
  // Keep both in sync; paygate is the one that actually selects the adapter.
  BILLING_PROVIDER: z.enum(['paddle', 'stripe']).default('paddle'),
  PLATFORM_ADMIN_KEY: platformAdminKeySchema,
  // Comma-separated exact origins allowed for CORS (empty = no cross-origin
  // browser access; platform-api is normally called server-to-server).
  CORS_ALLOWED_ORIGINS: z.string().default(''),
  // ── GDPR webhooks ────────────────────────────────────────────────────────
  // The SSRF guard on an app's deleteUserUrl / exportUserDataUrl refuses any
  // hostname that resolves to a private, loopback or link-local address, and
  // pins the connection to the address it checked. On a laptop every
  // *.localtest.me name resolves to 127.0.0.1, so the stack could never place
  // a real webhook call there; this is the testbed's escape hatch and nothing
  // else. Redirects are still refused and the pin still holds. Never true on
  // a stack that faces the internet.
  GDPR_WEBHOOK_ALLOW_PRIVATE: envBoolean.default(false),
  // ── Licensing ────────────────────────────────────────────────────────────
  // Encrypts EVERY root private key at rest (scrypt → AES-256-GCM, per-key
  // salt and nonce). Without it the stack refuses to generate or use roots
  // rather than storing signing keys in the clear: a database dump must not be
  // a licence-minting kit.
  //
  // LOSING THIS LOSES EVERY ROOT, and with them the ability to issue any
  // licence a shipped binary will accept. Back it up, and not beside the
  // database.
  LICENSE_ROOT_PASSWORD: z.string().default(''),
  // ── At-rest secrets ──────────────────────────────────────────────────────
  // The general password for anything the stack must KEEP but must not store
  // in the clear — today, an app's own SMTP password. Same envelope as the
  // licence roots (scrypt → AES-256-GCM), different variable, so an operator
  // can separate the two. Unset falls back to LICENSE_ROOT_PASSWORD, which
  // every deployment that issues licences already has, so existing instances
  // and the local .env keep working untouched.
  //
  // With NEITHER set, an app declaring an SMTP password is refused rather than
  // having its mail-server credential written to the database in the clear.
  SECRET_ENCRYPTION_PASSWORD: z.string().default(''),
  // How many roots the first bootstrap generates. Apps bake in all of them, so
  // rotating later is activating the next one — no rebuild, no redistribution.
  // Generating more after the fact works, but a new root's public key only
  // reaches customers in the next release.
  LICENSE_ROOT_COUNT: z.coerce.number().int().min(1).max(100).default(10),
  // When set, every root is written there as an encrypted file at generation
  // time, so the operator can back the roots up without going near the
  // database. Same ciphertext as the column; the password is never written.
  LICENSE_ROOT_EXPORT_DIR: z.string().default(''),
  // Escape hatch, kept: an operator-supplied root, base64 of the raw 32 bytes.
  // It wins over the stored roots for SIGNING, so the crown jewel can live in
  // a secret store. Its private half is never written to the database — only
  // the public one, so the admin portal can still hand it out — and while it
  // is set, activating a stored root from the portal is refused rather than
  // silently ignored. The public half is derived, never configured: two values
  // could disagree.
  LICENSE_ROOT_PRIVATE_KEY: z
    .string()
    .default('')
    .refine(
      (v) => v === '' || Buffer.from(v, 'base64').length === 32,
      'LICENSE_ROOT_PRIVATE_KEY must be base64 of a raw 32-byte Ed25519 key',
    ),
  // How long an app's certificate is good for. It bounds every licence signed
  // under it, so it is deliberately long: an expired certificate invalidates
  // licences that are themselves still in date.
  LICENSE_CERT_LIFETIME_DAYS: z.coerce.number().int().positive().default(3650),
  PORT: z.coerce.number().default(3002),
  ENVIRONMENT: z.enum(['sandbox', 'production', 'development']).default('development'),
});

export type PlatformApiConfig = z.infer<typeof platformApiConfigSchema>;

export function loadPlatformApiConfig(): PlatformApiConfig {
  return loadConfig(platformApiConfigSchema);
}
