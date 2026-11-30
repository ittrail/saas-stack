import crypto from 'node:crypto';
import type { SecretEnvelopeMessages } from './secrets.js';

/**
 * Ed25519 primitives and the licence string format.
 *
 * Keys travel as base64 of the RAW 32 bytes — not PEM, not DER — because the
 * value that ends up baked into an app's build has to be pasteable into a
 * constant in any language. Node insists on DER, so the fixed ASN.1 prefixes
 * below wrap and unwrap it; they are constant for Ed25519 and nothing else
 * about the encoding varies.
 */
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export const ED25519_KEY_BYTES = 32;

export interface Ed25519Keypair {
  /** base64 of the raw 32-byte public key. */
  publicKey: string;
  /** base64 of the raw 32-byte private seed. Never leaves the stack. */
  privateKey: string;
}

function privateKeyObject(privateKeyB64: string): crypto.KeyObject {
  const seed = Buffer.from(privateKeyB64, 'base64');
  if (seed.length !== ED25519_KEY_BYTES) {
    throw new Error(`Ed25519 private key must be ${ED25519_KEY_BYTES} raw bytes, got ${seed.length}`);
  }
  return crypto.createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
}

function publicKeyObject(publicKeyB64: string): crypto.KeyObject {
  const raw = Buffer.from(publicKeyB64, 'base64');
  if (raw.length !== ED25519_KEY_BYTES) {
    throw new Error(`Ed25519 public key must be ${ED25519_KEY_BYTES} raw bytes, got ${raw.length}`);
  }
  return crypto.createPublicKey({
    key: Buffer.concat([SPKI_ED25519_PREFIX, raw]),
    format: 'der',
    type: 'spki',
  });
}

function rawPublicKey(key: crypto.KeyObject): string {
  const der = key.export({ format: 'der', type: 'spki' });
  return Buffer.from(der.subarray(der.length - ED25519_KEY_BYTES)).toString('base64');
}

function rawPrivateKey(key: crypto.KeyObject): string {
  const der = key.export({ format: 'der', type: 'pkcs8' });
  return Buffer.from(der.subarray(der.length - ED25519_KEY_BYTES)).toString('base64');
}

export function generateEd25519Keypair(): Ed25519Keypair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    publicKey: rawPublicKey(publicKey),
    privateKey: rawPrivateKey(privateKey),
  };
}

/** The public half of a private key, so an operator only ever supplies one value. */
export function publicKeyFromPrivate(privateKeyB64: string): string {
  return rawPublicKey(crypto.createPublicKey(privateKeyObject(privateKeyB64)));
}

/** base64url signature (no padding) over the UTF-8 bytes of `data`. */
export function signEd25519(privateKeyB64: string, data: string): string {
  const sig = crypto.sign(null, Buffer.from(data, 'utf8'), privateKeyObject(privateKeyB64));
  return sig.toString('base64url');
}

export function verifyEd25519(publicKeyB64: string, data: string, signatureB64Url: string): boolean {
  try {
    return crypto.verify(
      null,
      Buffer.from(data, 'utf8'),
      publicKeyObject(publicKeyB64),
      Buffer.from(signatureB64Url, 'base64url'),
    );
  } catch {
    return false;
  }
}

// ── The licence string ──────────────────────────────────────────────────────

/** Signed by the ROOT. Binds an app id to the key that signs its licences. */
export interface CertPayload {
  app_id: string;
  /** base64 of the app's raw 32-byte Ed25519 public key. */
  pubkey: string;
  issued_at: string;
  expires_at: string;
}

/**
 * What a plan grants beyond its name. An OBJECT rather than a set of flat
 * fields, so a limit added later does not have to be backfilled into every
 * licence already in the field — a verifier that has never heard of a key
 * simply ignores it.
 *
 * Absent, empty, or zero all mean UNLIMITED. A plan with nothing configured
 * therefore emits `{}` and the verifier is not told a number nobody chose.
 */
export type Entitlements = Record<string, number>;

/** Signed by the APP key named in the certificate that travels with it. */
export interface LicPayload {
  app_id: string;
  /**
   * The stack's own id for the holder — the user id the subscription is keyed
   * on. It is what lets a licence authenticate ITSELF at the renewal endpoint:
   * the holder of a self-hosted installation has no app id and no API key, so
   * the only credential they can present is the licence, and the stack has to
   * be able to find the subscription from it. Opaque, and disclosed only to
   * the holder it already belongs to.
   */
  holder_id?: string;
  holder: string;
  plan: string;
  issued_at: string;
  expires_at: string;
  grace_until: string;
  entitlements?: Entitlements;
  /**
   * The installation (cluster) this licence is bound to: 26 lowercase base32
   * characters. Absent means unbound. Never `null`, never an empty string.
   */
  cluster_id?: string;
}

function encodeSegment(payload: unknown): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeSegment<T>(segment: string): T {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as T;
}

/** `<certPayload>.<certSig>` — the half the root signs, stored once per app. */
export function buildCertificate(
  rootPrivateKeyB64: string,
  payload: CertPayload,
): { certPayload: string; certSig: string } {
  const certPayload = encodeSegment(payload);
  return { certPayload, certSig: signEd25519(rootPrivateKeyB64, certPayload) };
}

/**
 * `<certPayload>.<certSig>.<licPayload>.<licSig>` — the certificate travels
 * inside the licence so verification is two Ed25519 checks and no network.
 */
export function buildLicense(
  cert: { certPayload: string; certSig: string },
  appPrivateKeyB64: string,
  payload: LicPayload,
): string {
  const licPayload = encodeSegment(payload);
  const licSig = signEd25519(appPrivateKeyB64, licPayload);
  return `${cert.certPayload}.${cert.certSig}.${licPayload}.${licSig}`;
}

export interface DecodedLicense {
  cert: CertPayload;
  lic: LicPayload;
  certPayload: string;
  certSig: string;
  licPayload: string;
  licSig: string;
}

/** Structural decode only — says nothing about validity. See `verifyLicense`. */
export function decodeLicense(license: string): DecodedLicense {
  const parts = license.split('.');
  if (parts.length !== 4) {
    throw new Error(`Malformed licence: expected 4 segments, got ${parts.length}`);
  }
  const [certPayload, certSig, licPayload, licSig] = parts;
  return {
    cert: decodeSegment<CertPayload>(certPayload),
    lic: decodeSegment<LicPayload>(licPayload),
    certPayload,
    certSig,
    licPayload,
    licSig,
  };
}

/**
 * The full check, in the order the design fixes: four segments, cert signed by
 * one of the trusted roots, cert unexpired, licence signed by the certified
 * key, and both app ids equal to the product's own. A licence minted for
 * another app on the same stack must not work here.
 *
 * The stack itself never needs this — an app verifying offline does — but it
 * lives beside the builder so the two formats can never drift apart.
 */
export function verifyLicense(
  license: string,
  trustedRootPublicKeys: string[],
  expectedAppId: string,
  now: Date = new Date(),
): { ok: true; decoded: DecodedLicense } | { ok: false; reason: string } {
  let decoded: DecodedLicense;
  try {
    decoded = decodeLicense(license);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'Malformed licence' };
  }

  const rootOk = trustedRootPublicKeys.some((root) =>
    verifyEd25519(root, decoded.certPayload, decoded.certSig),
  );
  if (!rootOk) return { ok: false, reason: 'Certificate is not signed by a trusted root' };

  if (new Date(decoded.cert.expires_at).getTime() <= now.getTime()) {
    return { ok: false, reason: 'Certificate has expired' };
  }

  if (!verifyEd25519(decoded.cert.pubkey, decoded.licPayload, decoded.licSig)) {
    return { ok: false, reason: 'Licence is not signed by the certified app key' };
  }

  if (decoded.lic.app_id !== decoded.cert.app_id) {
    return { ok: false, reason: 'Licence and certificate name different apps' };
  }
  if (decoded.lic.app_id !== expectedAppId) {
    return { ok: false, reason: `Licence is for '${decoded.lic.app_id}', not '${expectedAppId}'` };
  }

  return { ok: true, decoded };
}

// ── Root private keys at rest ───────────────────────────────────────────────

/**
 * A root private key never sits in the database in the clear: a database dump
 * must not be a licence-minting kit. The envelope is `encryptSecret` /
 * `decryptSecret` in `./secrets.js` — shared with every other secret the
 * stack keeps — sealed with LICENSE_ROOT_PASSWORD. These are the messages the
 * licensing service passes it, so the error an operator sees names the
 * variable THEY set.
 */
export const LICENSE_ROOT_KEY_MESSAGES: SecretEnvelopeMessages = {
  missingPassword:
    'LICENSE_ROOT_PASSWORD is not set. The stack refuses to generate or use licence roots ' +
    'rather than storing signing keys in the clear.',
  wrongPassword: 'Wrong LICENSE_ROOT_PASSWORD: the stored root key did not decrypt',
};
