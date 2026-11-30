import { z } from 'zod';

/**
 * A Redis connection URL. Must use the redis:// or rediss:// scheme so a
 * misconfigured value fails fast. Prefer rediss:// (TLS) when Redis is reached
 * over an untrusted network; the stack's internal `data` network is isolated
 * and password-authenticated, so plaintext redis:// is acceptable there.
 */
export const redisUrlSchema = z
  .string()
  .refine((v) => /^rediss?:\/\//.test(v), {
    message: 'must be a redis:// or rediss:// URL',
  });

export const baseConfigSchema = z.object({
  environment: z.enum(['sandbox', 'production', 'development']).default('development'),
  logLevel: z.string().default('info'),
  databaseUrl: z.string(),
  redisUrl: redisUrlSchema.default('redis://localhost:6379'),
});

export type BaseConfig = z.infer<typeof baseConfigSchema>;

/**
 * Strength floor for the platform admin key: it grants cross-app admin on
 * every service, so refuse to boot with a short or placeholder value.
 */
export const platformAdminKeySchema = z
  .string()
  .min(32, 'PLATFORM_ADMIN_KEY must be at least 32 characters (use a 256-bit random value)')
  .refine((v) => !/change[_-]?me|placeholder|example|dummy/i.test(v), {
    message: 'PLATFORM_ADMIN_KEY looks like a placeholder — generate a real random key',
  });

// Reject any config value that is still a template placeholder, so a stack can
// never boot with `CHANGE_ME…`/`change-me-in-production` secrets (L-15).
const PLACEHOLDER_RE = /CHANGE_ME|change-me-in-production/i;

export function loadConfig<T extends z.ZodType>(schema: T, env: Record<string, string | undefined> = process.env as Record<string, string | undefined>): z.infer<T> {
  const result = schema.safeParse(env);
  if (!result.success) {
    const formatted = result.error.issues
      .map((i) => `  ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Configuration validation failed:\n${formatted}`);
  }

  const placeholders = Object.entries(result.data as Record<string, unknown>)
    .filter(([, v]) => typeof v === 'string' && PLACEHOLDER_RE.test(v))
    .map(([k]) => k);
  if (placeholders.length > 0) {
    throw new Error(
      `Configuration error: ${placeholders.join(', ')} still contain placeholder values — set real secrets.`,
    );
  }

  return result.data;
}

/**
 * A boolean from an environment variable.
 *
 * NOT `z.coerce.boolean()`: that is `Boolean(value)`, so every non-empty
 * string is true and `FOO=false` sets the flag ON — the exact opposite of what
 * the operator wrote and of what every .env.example in this repo documents.
 */
export const envBoolean = z
  .union([z.boolean(), z.string()])
  .transform((v) => {
    if (typeof v === 'boolean') return v;
    const t = v.trim().toLowerCase();
    if (t === '' ) return false;
    return !(t === 'false' || t === '0' || t === 'no' || t === 'off');
  });

// ── The operator's identity ───────────────────────────────────────────────
//
// WHO RUNS THIS STACK, IN LAW. An identity and billing platform that signs
// people in, records their consent and takes their money is a service provider
// with an imprint duty, a privacy-notice duty and a duty to say who the
// contracting party is — and none of that can be a string in a public repo,
// because the next operator is not this one. So every fact a legal surface
// needs is configuration, read here once and rendered by the admin portal's
// legal pages, the login theme, the consent gate, the account selector, the
// plan page and the mail footer.
//
// Three of them are REQUIRED IN PRODUCTION (`requireOperatorIdentity`): the
// legal name, a postal address and an e-mail address are the floor under an
// imprint in every EU member state, and a production stack that cannot say
// who operates it must not take a user. The rest are optional because they
// depend on the operator's legal form: a sole trader has no register number,
// a non-VAT business has no VAT id.

/** The `BRAND_*` fields, spread into a service's config schema. */
export const brandConfigFields = {
  /** The registered legal name — "Example GmbH", not the product name. */
  BRAND_LEGAL_NAME: z.string().default(''),
  /**
   * The postal address. Lines are separated by a newline or by the two
   * characters `\n`, because an .env file cannot carry a real one.
   */
  BRAND_ADDRESS: z.string().default(''),
  /** The address legal correspondence goes to. */
  BRAND_EMAIL: z.string().default(''),
  BRAND_PHONE: z.string().default(''),
  /** Commercial-register entry, e.g. "FN 123456a, Landesgericht Linz". */
  BRAND_REGISTER: z.string().default(''),
  /** VAT identification number, e.g. "ATU12345678". */
  BRAND_VAT_ID: z.string().default(''),
  /** The natural person who represents the entity (managing director). */
  BRAND_REPRESENTATIVE: z.string().default(''),
  /**
   * Where the imprint, the privacy notice and the platform terms are. Empty
   * means the admin portal's own `/legal/imprint`, `/legal/privacy` and
   * `/legal/terms`, which render an operator-mounted document or, failing
   * that, the shipped template filled from the fields above.
   */
  BRAND_IMPRINT_URL: z.string().default(''),
  BRAND_PRIVACY_URL: z.string().default(''),
  BRAND_TERMS_URL: z.string().default(''),
};

export type BrandConfig = { [K in keyof typeof brandConfigFields]: string };

/** The operator, as the legal surfaces render it. */
export interface OperatorIdentity {
  legalName: string;
  /** The address as one string with real newlines. */
  address: string;
  /** The same address, one entry per line, for templates that iterate. */
  addressLines: string[];
  email: string;
  phone: string;
  register: string;
  vatId: string;
  representative: string;
}

/**
 * Split a `BRAND_ADDRESS` into lines. Both a real newline and the literal
 * two-character `\n` count, so the value works whether it came from an .env
 * file, a compose `environment:` map or a secret store.
 */
export function addressLines(address: string): string[] {
  return address
    .split(/\\n|\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function operatorIdentity(config: BrandConfig): OperatorIdentity {
  const lines = addressLines(config.BRAND_ADDRESS);
  return {
    legalName: config.BRAND_LEGAL_NAME.trim(),
    address: lines.join('\n'),
    addressLines: lines,
    email: config.BRAND_EMAIL.trim(),
    phone: config.BRAND_PHONE.trim(),
    register: config.BRAND_REGISTER.trim(),
    vatId: config.BRAND_VAT_ID.trim(),
    representative: config.BRAND_REPRESENTATIVE.trim(),
  };
}

/**
 * Refuse to run a PRODUCTION stack that cannot say who operates it.
 *
 * Wired into a service's `superRefine`, next to the billing-provider checks,
 * so the message arrives with the rest of the configuration errors at boot
 * rather than as a blank imprint discovered by a customer. Anything but
 * `production` is left alone: a laptop stack has no imprint duty.
 */
export function requireOperatorIdentity(
  data: { ENVIRONMENT?: string } & Pick<BrandConfig, 'BRAND_LEGAL_NAME' | 'BRAND_ADDRESS' | 'BRAND_EMAIL'>,
  ctx: z.RefinementCtx,
): void {
  if (data.ENVIRONMENT !== 'production') return;
  const required: Array<['BRAND_LEGAL_NAME' | 'BRAND_ADDRESS' | 'BRAND_EMAIL', string]> = [
    ['BRAND_LEGAL_NAME', 'the legal name of the operator'],
    ['BRAND_ADDRESS', "the operator's postal address"],
    ['BRAND_EMAIL', "the operator's contact e-mail address"],
  ];
  for (const [key, what] of required) {
    if (!String(data[key] ?? '').trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [key],
        message:
          `${key} is required when ENVIRONMENT=production: ${what} must appear on the ` +
          'imprint, the privacy notice and every mail the stack sends. Refusing to run ' +
          'a production stack that cannot say who operates it.',
      });
    }
  }
}

/** Where the three legal documents live, as absolute URLs. */
export interface LegalUrls {
  imprint: string;
  privacy: string;
  terms: string;
}

/**
 * The legal URLs, with the admin portal's own pages as the default.
 *
 * `portalUrl` is the origin the admin portal answers on — the same hostname
 * Keycloak is served on (`https://auth.<domain>`), which is why a service that
 * knows `KEYCLOAK_PUBLIC_URL` knows the portal too. Empty when neither a URL
 * nor a portal origin is known, and a template renders no link rather than a
 * broken one.
 */
export function resolveLegalUrls(
  config: Pick<BrandConfig, 'BRAND_IMPRINT_URL' | 'BRAND_PRIVACY_URL' | 'BRAND_TERMS_URL'>,
  portalUrl: string | undefined,
): LegalUrls {
  const base = (portalUrl ?? '').trim().replace(/\/+$/, '');
  const pick = (explicit: string, path: string): string => {
    const value = explicit.trim();
    if (value) return value;
    return base ? `${base}/legal/${path}` : '';
  };
  return {
    imprint: pick(config.BRAND_IMPRINT_URL, 'imprint'),
    privacy: pick(config.BRAND_PRIVACY_URL, 'privacy'),
    terms: pick(config.BRAND_TERMS_URL, 'terms'),
  };
}
