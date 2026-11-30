import { decryptSecret, encryptSecret, type SecretEnvelopeMessages } from './secrets.js';

/**
 * AN APP'S APP STORE AND GOOGLE PLAY SETUP (order S15), as declared and as
 * stored.
 *
 * Declared in the registration's `stores` block: per store the identifiers,
 * the credential the stack calls the store's API with, and which store
 * product is which tier and term. The credentials are sealed exactly like the
 * SMTP password (scrypt → AES-256-GCM with SECRET_ENCRYPTION_PASSWORD), come
 * back from every read as a marker, and are STICKY: a declaration that omits
 * one — or echoes the marker — keeps the one already stored, so a converging
 * boot never has to restate a secret it may not even hold any more.
 * The prices themselves live in the store consoles; the stack only maps.
 */

/** What a read shows in place of a stored store credential. */
export const STORE_SECRET_REDACTED = '__redacted__store_secret__';

/** Store product ids per tier: `monthly`/`yearly` subscriptions, a `once` purchase. */
export type StoreProducts = Record<string, { monthly?: string; yearly?: string; once?: string }>;

export interface DeclaredAppleStore {
  bundleId: string;
  issuerId: string;
  keyId: string;
  /** The App Store Connect API key (.p8, PKCS#8 PEM). Omit to keep the stored one. */
  privateKey?: string;
  appAppleId?: number;
  environment?: 'production' | 'sandbox';
  products: StoreProducts;
}

export interface DeclaredGoogleStore {
  packageName: string;
  /** The service account's JSON key. Omit to keep the stored one. */
  serviceAccountJson?: string;
  /** The audience of the RTDN push's OIDC token, when the push authenticates that way. */
  pubsubAudience?: string;
  /** A shared secret in the push URL (`?token=`), when it authenticates that way. Omit to keep. */
  pushToken?: string;
  products: StoreProducts;
}

export interface DeclaredStoresConfig {
  apple?: DeclaredAppleStore;
  google?: DeclaredGoogleStore;
}

export interface StoredAppleStore extends Omit<DeclaredAppleStore, 'privateKey'> {
  privateKeyEnc?: string;
}

export interface StoredGoogleStore extends Omit<DeclaredGoogleStore, 'serviceAccountJson' | 'pushToken'> {
  serviceAccountJsonEnc?: string;
  pushTokenEnc?: string;
}

export interface StoredStoresConfig {
  apple?: StoredAppleStore;
  google?: StoredGoogleStore;
}

export class StoreSecretNotEncryptableError extends Error {
  constructor() {
    super(
      'This app declared an App Store or Google Play credential, but no at-rest encryption password is ' +
        'configured, so the stack refuses to store it. Set SECRET_ENCRYPTION_PASSWORD (or LICENSE_ROOT_PASSWORD) ' +
        'on platform-api and paygate.',
    );
    this.name = 'StoreSecretNotEncryptableError';
  }
}

const MESSAGES: SecretEnvelopeMessages = {
  missingPassword: new StoreSecretNotEncryptableError().message,
  wrongPassword:
    "An app's stored store credential did not decrypt: SECRET_ENCRYPTION_PASSWORD is wrong, or the " +
    'secret was sealed with a different one. The app must re-declare it.',
};

function seal(supplied: string | undefined, stored: string | undefined, password: string): string | undefined {
  if (supplied && supplied !== STORE_SECRET_REDACTED) {
    if (!password) throw new StoreSecretNotEncryptableError();
    return encryptSecret(supplied, password, MESSAGES);
  }
  return stored;
}

/** Seal a declared `stores` block for storage, carrying stored secrets the declaration omits. */
export function sealAppStoresConfig(
  declared: DeclaredStoresConfig,
  encryptionPassword: string,
  stored?: StoredStoresConfig,
): StoredStoresConfig {
  const out: StoredStoresConfig = {};
  if (declared.apple) {
    const { privateKey, ...rest } = declared.apple;
    const privateKeyEnc = seal(privateKey, stored?.apple?.privateKeyEnc, encryptionPassword);
    out.apple = { ...rest, ...(privateKeyEnc ? { privateKeyEnc } : {}) };
  }
  if (declared.google) {
    const { serviceAccountJson, pushToken, ...rest } = declared.google;
    const serviceAccountJsonEnc = seal(serviceAccountJson, stored?.google?.serviceAccountJsonEnc, encryptionPassword);
    const pushTokenEnc = seal(pushToken, stored?.google?.pushTokenEnc, encryptionPassword);
    out.google = {
      ...rest,
      ...(serviceAccountJsonEnc ? { serviceAccountJsonEnc } : {}),
      ...(pushTokenEnc ? { pushTokenEnc } : {}),
    };
  }
  return out;
}

/** The stored block with every credential replaced by the marker. */
export function redactStoresConfig(stores: unknown): unknown {
  if (!stores || typeof stores !== 'object' || Array.isArray(stores)) return stores;
  const s = stores as StoredStoresConfig;
  const out: Record<string, unknown> = { ...s };
  if (s.apple) {
    const { privateKeyEnc, ...rest } = s.apple;
    out.apple = { ...rest, ...(privateKeyEnc ? { privateKey: STORE_SECRET_REDACTED } : {}) };
  }
  if (s.google) {
    const { serviceAccountJsonEnc, pushTokenEnc, ...rest } = s.google;
    out.google = {
      ...rest,
      ...(serviceAccountJsonEnc ? { serviceAccountJson: STORE_SECRET_REDACTED } : {}),
      ...(pushTokenEnc ? { pushToken: STORE_SECRET_REDACTED } : {}),
    };
  }
  return out;
}

/** Open a sealed store credential. */
export function openStoreSecret(sealed: string, encryptionPassword: string): string {
  return decryptSecret(sealed, encryptionPassword, MESSAGES);
}
