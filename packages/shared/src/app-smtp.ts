import { ValidationError } from './errors.js';
import { encryptSecret, type SecretEnvelopeMessages } from './secrets.js';
import { redactStoresConfig } from './app-stores.js';
import type { AppSmtpConfig } from './mail-templates.js';

/**
 * The app's own mail transport, on the way in and on the way out.
 *
 * Two rules, and everything here exists to make one of them hold:
 *
 * - **The password is encrypted at rest.** It is a live credential to somebody
 *   else's mail server. A database dump must not hand it over, so it is sealed
 *   with the same scrypt → AES-256-GCM envelope the licence roots use. With no
 *   encryption password configured the declaration is REFUSED — storing it in
 *   the clear because the operator forgot a variable is the failure mode this
 *   is meant to prevent.
 * - **The password is never disclosed.** Not in an API response, not in the
 *   admin portal, not in a log line. Everything that reads an app record back
 *   goes through `redactAppConfig`.
 */

/**
 * The password that seals at-rest secrets, for any service that keeps one.
 *
 * `SECRET_ENCRYPTION_PASSWORD` is the general name. It falls back to
 * `LICENSE_ROOT_PASSWORD` — which every deployment that issues licences
 * already sets, and which the local `.env` already carries — so nothing has to
 * be edited for app SMTP to start working. An operator who wants the two
 * separated sets the general one; the roots keep opening with the licence one
 * they were sealed with, because that is read on its own.
 */
export function resolveSecretEncryptionPassword(env: {
  SECRET_ENCRYPTION_PASSWORD?: string;
  LICENSE_ROOT_PASSWORD?: string;
}): string {
  return env.SECRET_ENCRYPTION_PASSWORD || env.LICENSE_ROOT_PASSWORD || '';
}

/**
 * The password that seals licence SIGNING keys — the roots, and the per-app
 * keys minted under them.
 *
 * The sibling of {@link resolveSecretEncryptionPassword}, and deliberately its
 * mirror image. `LICENSE_ROOT_PASSWORD` wins here, because that is what every
 * existing root and app key was sealed with and reading it first is what keeps
 * an upgrade a no-op. `SECRET_ENCRYPTION_PASSWORD` is the fallback.
 *
 * The fallback used to run ONE WAY only: app SMTP fell back to the licence
 * password, but licensing read `LICENSE_ROOT_PASSWORD` with no fallback at
 * all. So an operator who read "SECRET_ENCRYPTION_PASSWORD seals every at-rest
 * secret" and set only that got a stack that generated no roots, minted no app
 * keys, and 503'd on the first sale — with nothing said until somebody paid.
 * One variable set is now enough for both, whichever one it is.
 *
 * Setting BOTH still separates the two, which is the reason the second
 * variable exists: the roots open with the licence password, app SMTP with the
 * general one.
 */
export function resolveLicenseSigningPassword(env: {
  SECRET_ENCRYPTION_PASSWORD?: string;
  LICENSE_ROOT_PASSWORD?: string;
}): string {
  return env.LICENSE_ROOT_PASSWORD || env.SECRET_ENCRYPTION_PASSWORD || '';
}

/** What the API and the portal show in place of a stored password. */
export const SMTP_PASSWORD_REDACTED = '__redacted__';

export class SmtpPasswordNotEncryptableError extends Error {
  constructor() {
    super(
      "This app declared an SMTP password, but no at-rest encryption password is configured, " +
        'so the stack refuses to store it. Set SECRET_ENCRYPTION_PASSWORD (or ' +
        'LICENSE_ROOT_PASSWORD, which it falls back to) on platform-api and paygate, or ' +
        'declare the smtp block without a password for a relay that needs no authentication.',
    );
    this.name = 'SmtpPasswordNotEncryptableError';
  }
}

const SMTP_MESSAGES: SecretEnvelopeMessages = {
  missingPassword: new SmtpPasswordNotEncryptableError().message,
  wrongPassword:
    "An app's stored SMTP password did not decrypt: SECRET_ENCRYPTION_PASSWORD is wrong, or " +
    'the secret was sealed with a different one. The app must re-declare it.',
};

export const SMTP_DECRYPT_MESSAGES = SMTP_MESSAGES;

/** The declaration shape: a plaintext password, which is what an app sends. */
export interface DeclaredAppSmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  requireTls?: boolean;
  user?: string;
  password?: string;
  from: string;
  fromName?: string;
}

/**
 * Seal a declared transport for storage.
 *
 * A declaration that omits `password` — or that echoes the redaction marker
 * back, which is what a read-modify-write through the admin portal produces —
 * keeps whatever was already stored. Re-registering an app without restating
 * its secret must not silently break its mail, and it must not silently store
 * the string `__redacted__` as the password either.
 *
 * It is kept for the server and the login it was given for, and for nothing
 * else: whoever may change the declaration need not know the password, and a
 * new host would be sent the old one.
 */
export function sealAppSmtpConfig(
  declared: DeclaredAppSmtpConfig,
  encryptionPassword: string,
  stored?: AppSmtpConfig,
): AppSmtpConfig {
  const sealed: AppSmtpConfig = {
    host: declared.host,
    port: declared.port,
    secure: declared.secure,
    from: declared.from,
  };
  if (declared.requireTls === false) sealed.requireTls = false;
  if (declared.user) sealed.user = declared.user;
  if (declared.fromName) sealed.fromName = declared.fromName;

  const supplied = declared.password;
  if (supplied && supplied !== SMTP_PASSWORD_REDACTED) {
    if (!encryptionPassword) throw new SmtpPasswordNotEncryptableError();
    sealed.passwordEnc = encryptSecret(supplied, encryptionPassword, SMTP_MESSAGES);
  } else if (stored?.passwordEnc && sealed.user) {
    if (!sameLogin(sealed, stored)) {
      throw new ValidationError(
        'email.smtp names another server, port, user or kind of connection than the stored password was given for. ' +
          'Declare the password again.',
        { path: 'email.smtp.password' },
      );
    }
    sealed.passwordEnc = stored.passwordEnc;
  }

  return sealed;
}

/** Whether the password of `stored` would go to the same place, as the same user, at least as well protected. */
function sameLogin(next: AppSmtpConfig, stored: AppSmtpConfig): boolean {
  return next.host.toLowerCase() === stored.host.toLowerCase()
    && next.port === stored.port
    && next.secure === stored.secure
    && next.user === stored.user
    && (next.requireTls !== false || stored.requireTls === false);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The stored SMTP block of an app config, or undefined. Tolerant of junk. */
export function readAppSmtpConfig(config: unknown): AppSmtpConfig | undefined {
  if (!isRecord(config)) return undefined;
  const email = config.email;
  if (!isRecord(email)) return undefined;
  const smtp = email.smtp;
  if (!isRecord(smtp)) return undefined;
  return smtp as unknown as AppSmtpConfig;
}

/**
 * What the API shows in place of a stored GDPR webhook secret.
 *
 * Deliberately LONGER than the 32 characters the declaration schema demands,
 * so a record that is read back and written back — which is what the admin
 * portal and every read-modify-write client do — still validates, and is then
 * recognised by `resolveDeclaredGdprSecret` as "keep what is stored" rather
 * than being stored as the secret itself.
 */
export const GDPR_WEBHOOK_SECRET_REDACTED = '__redacted__gdpr_webhook_secret__';

export class GdprSecretNotStoredError extends Error {
  constructor() {
    super(
      'gdpr.webhookSecret carries the redaction marker, but this app has no stored secret to ' +
        'keep. Declare the real secret (at least 32 characters).',
    );
    this.name = 'GdprSecretNotStoredError';
  }
}

/** The stored GDPR block of an app config, or undefined. Tolerant of junk. */
function readAppGdprSecret(config: unknown): string | undefined {
  if (!isRecord(config)) return undefined;
  const gdpr = config.gdpr;
  if (!isRecord(gdpr)) return undefined;
  const secret = gdpr.webhookSecret;
  return typeof secret === 'string' && secret !== '' && secret !== GDPR_WEBHOOK_SECRET_REDACTED
    ? secret
    : undefined;
}

/**
 * A declared `gdpr` block with its secret resolved against what is stored.
 *
 * The marker — or no secret at all — means "keep the secret you already
 * have", exactly as an omitted SMTP password does. A marker with nothing
 * behind it is an error, not a secret: storing the marker would make every
 * GDPR webhook the stack signs forgeable by anyone who has read this file.
 */
export function resolveDeclaredGdprSecret<T extends { webhookSecret?: string }>(
  declared: T,
  storedConfig: unknown,
): T & { webhookSecret: string } {
  const supplied = declared.webhookSecret;
  if (supplied && supplied !== GDPR_WEBHOOK_SECRET_REDACTED) {
    return { ...declared, webhookSecret: supplied };
  }
  const stored = readAppGdprSecret(storedConfig);
  if (!stored) throw new GdprSecretNotStoredError();
  return { ...declared, webhookSecret: stored };
}

/**
 * What the API shows in place of an identity provider's client secret.
 *
 * Identity providers are realm-wide and no longer declarable by an app
 * (`REALM_WIDE_SETTING`), so nothing resolves this marker on the way in any
 * more; a record written before that still carries the block, and its secret
 * is still not shown.
 */
export const IDP_CLIENT_SECRET_REDACTED = '__redacted__idp_client_secret__';

/**
 * An app config with its secrets removed, for anything that leaves the
 * process — an API response, an admin-portal view, a log line.
 *
 * Two secrets an app declares live in a config: its SMTP password and its
 * GDPR webhook signing secret (plus identity-provider secrets on records that
 * predate their removal from the declaration). Host, port, user, from and the GDPR URLs survive: an
 * operator has to be able to see WHICH server an app sends through and WHERE
 * its erasure webhook goes in order to debug either. Only the secrets go, and
 * each is replaced with a marker rather than deleted, so a client that
 * round-trips the object back through PATCH does not read as "clear the
 * password" — see `sealAppSmtpConfig` and `resolveDeclaredGdprSecret`.
 */
export function redactAppConfig<T>(config: T): T {
  if (!isRecord(config)) return config;
  let out: Record<string, unknown> = config;

  const smtp = readAppSmtpConfig(config);
  if (smtp) {
    const email = out.email as Record<string, unknown>;
    const redacted: Record<string, unknown> = { ...(smtp as unknown as Record<string, unknown>) };
    delete redacted.passwordEnc;
    delete redacted.password;
    if (smtp.passwordEnc) redacted.password = SMTP_PASSWORD_REDACTED;
    out = { ...out, email: { ...email, smtp: redacted } };
  }

  const gdpr = out.gdpr;
  if (isRecord(gdpr) && typeof gdpr.webhookSecret === 'string' && gdpr.webhookSecret !== '') {
    out = { ...out, gdpr: { ...gdpr, webhookSecret: GDPR_WEBHOOK_SECRET_REDACTED } };
  }

  // The App Store / Google Play credentials (order S15).
  if (isRecord(out.stores)) {
    out = { ...out, stores: redactStoresConfig(out.stores) };
  }

  const auth = out.auth;
  if (isRecord(auth) && Array.isArray(auth.identityProviders)) {
    const providers = auth.identityProviders.map((p) =>
      isRecord(p) && typeof p.clientSecret === 'string' && p.clientSecret !== ''
        ? { ...p, clientSecret: IDP_CLIENT_SECRET_REDACTED }
        : p,
    );
    out = { ...out, auth: { ...auth, identityProviders: providers } };
  }

  return out as unknown as T;
}

