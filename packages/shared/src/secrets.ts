import crypto from 'node:crypto';

/**
 * The one envelope the stack uses for a secret it has to keep but must not
 * store in the clear.
 *
 * It began as the wrapper around a licence signing root and is now also what
 * seals an app's SMTP password. Both are live credentials whose loss is a
 * different disaster but the same kind of disaster: a database dump must not
 * hand over the ability to mint licences, and it must not hand over the
 * ability to send mail as somebody else either. One implementation, so a fix
 * to the KDF parameters or a bug in the tag handling is fixed once.
 *
 * Everything except the password is stored alongside the ciphertext — salt,
 * nonce, tag and the KDF parameters — so a secret sealed by an older build
 * still opens under a newer one, and so an exported file is self-contained.
 */
export interface EncryptedSecretEnvelope {
  v: 1;
  alg: 'aes-256-gcm';
  kdf: 'scrypt';
  /** scrypt cost parameters, recorded so they can be raised without a re-wrap. */
  n: number;
  r: number;
  p: number;
  /** base64 */
  salt: string;
  /** base64, 12 bytes — GCM's nonce. */
  nonce: string;
  /** base64 of the ciphertext. */
  ct: string;
  /** base64 of the 16-byte GCM tag. */
  tag: string;
}

const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEY_BYTES = 32;
const SCRYPT_SALT_BYTES = 16;
const GCM_NONCE_BYTES = 12;
/** scrypt's default 32 MB budget is below what N=32768,r=8 needs. */
const SCRYPT_MAXMEM = 128 * 1024 * 1024;

/**
 * What to say when the password is missing or wrong.
 *
 * The caller supplies the wording because the operator's next action differs:
 * a licence root that will not open means `LICENSE_ROOT_PASSWORD` changed, an
 * app SMTP password that will not open means `SECRET_ENCRYPTION_PASSWORD` did.
 * Naming the wrong variable in that message costs an hour.
 */
export interface SecretEnvelopeMessages {
  missingPassword?: string;
  wrongPassword?: string;
}

const DEFAULT_MISSING =
  'No at-rest encryption password is configured (SECRET_ENCRYPTION_PASSWORD, or ' +
  'LICENSE_ROOT_PASSWORD as its fallback). The stack refuses to store this secret ' +
  'rather than storing it in the clear.';
const DEFAULT_WRONG = 'The stored secret did not decrypt: the encryption password is wrong.';

function deriveKey(password: string, salt: Buffer, n: number, r: number, p: number): Buffer {
  return crypto.scryptSync(Buffer.from(password, 'utf8'), salt, SCRYPT_KEY_BYTES, {
    N: n,
    r,
    p,
    maxmem: SCRYPT_MAXMEM,
  });
}

function requirePassword(password: string, messages?: SecretEnvelopeMessages): void {
  if (!password) {
    throw new Error(messages?.missingPassword ?? DEFAULT_MISSING);
  }
}

/** The envelope as the compact JSON string that goes into the column or the file. */
export function encryptSecret(
  plaintext: string,
  password: string,
  messages?: SecretEnvelopeMessages,
): string {
  requirePassword(password, messages);
  const salt = crypto.randomBytes(SCRYPT_SALT_BYTES);
  const nonce = crypto.randomBytes(GCM_NONCE_BYTES);
  const key = deriveKey(password, salt, SCRYPT_N, SCRYPT_R, SCRYPT_P);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  const ct = Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf8')), cipher.final()]);
  const envelope: EncryptedSecretEnvelope = {
    v: 1,
    alg: 'aes-256-gcm',
    kdf: 'scrypt',
    n: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    salt: salt.toString('base64'),
    nonce: nonce.toString('base64'),
    ct: ct.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  };
  return JSON.stringify(envelope);
}

/**
 * Opens an envelope. A wrong password fails the GCM tag check, which is what
 * makes this usable as a password *verifier* — the licence root export route
 * submits a password and this is what says whether it is the one the keys were
 * sealed with. There is nothing else to check it against.
 */
export function decryptSecret(
  envelopeJson: string,
  password: string,
  messages?: SecretEnvelopeMessages,
): string {
  requirePassword(password, messages);

  let envelope: EncryptedSecretEnvelope;
  try {
    envelope = JSON.parse(envelopeJson) as EncryptedSecretEnvelope;
  } catch {
    throw new Error('Stored secret is not a readable encrypted envelope');
  }
  if (envelope.alg !== 'aes-256-gcm' || envelope.kdf !== 'scrypt') {
    throw new Error(`Unsupported secret envelope (alg=${envelope.alg}, kdf=${envelope.kdf})`);
  }

  const key = deriveKey(
    password,
    Buffer.from(envelope.salt, 'base64'),
    envelope.n ?? SCRYPT_N,
    envelope.r ?? SCRYPT_R,
    envelope.p ?? SCRYPT_P,
  );
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(envelope.nonce, 'base64'),
  );
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));

  let plaintext: Buffer;
  try {
    plaintext = Buffer.concat([
      decipher.update(Buffer.from(envelope.ct, 'base64')),
      decipher.final(),
    ]);
  } catch {
    throw new Error(messages?.wrongPassword ?? DEFAULT_WRONG);
  }
  return plaintext.toString('utf8');
}

/** True when a stored value looks like an envelope this module wrote. */
export function isEncryptedSecretEnvelope(value: string): boolean {
  try {
    const parsed = JSON.parse(value) as Partial<EncryptedSecretEnvelope>;
    return parsed.alg === 'aes-256-gcm' && parsed.kdf === 'scrypt' && typeof parsed.ct === 'string';
  } catch {
    return false;
  }
}
