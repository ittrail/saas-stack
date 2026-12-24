import { sql } from 'drizzle-orm';
import {
  pgTable,
  varchar,
  text,
  timestamp,
  uuid,
  index,
  uniqueIndex,
  jsonb,
  boolean,
  date,
  primaryKey,
} from 'drizzle-orm/pg-core';

export const apps = pgTable('apps', {
  appId: varchar('app_id', { length: 50 }).primaryKey(),
  displayName: varchar('display_name', { length: 255 }).notNull(),
  domain: varchar('domain', { length: 255 }),
  status: varchar('status', { length: 20 }).notNull().default('active'),
  config: jsonb('config').notNull().default({}),
  authTenantId: varchar('auth_tenant_id', { length: 255 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const apiKeys = pgTable(
  'api_keys',
  {
    keyId: uuid('key_id').primaryKey().defaultRandom(),
    appId: varchar('app_id', { length: 50 })
      .notNull()
      .references(() => apps.appId),
    keyHash: varchar('key_hash', { length: 255 }).notNull(),
    keyPrefix: varchar('key_prefix', { length: 12 }).notNull(),
    name: varchar('name', { length: 255 }).notNull(),
    scopes: text('scopes').array().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (table) => [
    index('idx_api_keys_app').on(table.appId),
    index('idx_api_keys_prefix').on(table.keyPrefix),
  ],
);

// ── Licensing ───────────────────────────────────────────────────────────────
// The stack is a small certificate authority: one root per instance, a signing
// keypair per registered app, and a certificate binding the two. Private halves
// live here and nowhere else — no API returns them, and they are never part of
// an app registration response.

/**
 * The stack's root keypairs. N of them, generated at first bootstrap, exactly
 * one ACTIVE — the one that signs. Every app bakes in all of their public
 * keys, so retiring a root is activating the next one and nothing is rebuilt
 * or redistributed.
 *
 * Three states, and they are not the same thing:
 *
 * - `active` — the root new certificates are signed with. One row at a time.
 * - `revokedAt` — the root may no longer SIGN. It does NOT invalidate licences
 *   already signed by it: an offline verifier cannot be told anything, so
 *   revocation is an issuing control and never a recall.
 * - neither — trusted for verification, available to be activated.
 *
 * `privateKeyEnc` is the scrypt + AES-256-GCM envelope from
 * `@saas-stack/shared`, sealed with LICENSE_ROOT_PASSWORD. It is NULL only for
 * a root supplied through LICENSE_ROOT_PRIVATE_KEY, whose private half lives
 * in the operator's secret store and is never written here.
 */
export const licenseRoots = pgTable(
  'license_roots',
  {
    rootId: uuid('root_id').primaryKey().defaultRandom(),
    /** Operator-facing name, so ten pre-generated roots are tellable apart. */
    label: varchar('label', { length: 100 }),
    publicKey: text('public_key').notNull(),
    /** JSON envelope, never a bare key. NULL for an env-supplied root. */
    privateKeyEnc: text('private_key_enc'),
    source: varchar('source', { length: 20 }).notNull().default('generated'),
    active: boolean('active').notNull().default(false),
    /** Where the encrypted backup file was written, when LICENSE_ROOT_EXPORT_DIR is set. */
    exportedTo: text('exported_to'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    activatedAt: timestamp('activated_at', { withTimezone: true }),
    /** When it stopped being the active signer. Says nothing about trust. */
    retiredAt: timestamp('retired_at', { withTimezone: true }),
    /** When it was barred from signing. Still trusted for verification. */
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (table) => [
    index('idx_license_roots_active').on(table.active),
    index('idx_license_roots_revoked').on(table.revokedAt),
    // At most one signing root, as a database invariant rather than a
    // convention: a half-finished activation must not leave the stack signing
    // with two.
    uniqueIndex('uq_license_roots_one_active').on(table.active).where(sql`${table.active}`),
  ],
);

/**
 * An app's own signing keypair and the root-signed certificate for it.
 *
 * One row per app, created when the app first registers and never replaced:
 * re-minting the key would invalidate every licence already issued under it.
 */
export const appLicenseKeys = pgTable('app_license_keys', {
  appId: varchar('app_id', { length: 50 })
    .primaryKey()
    .references(() => apps.appId),
  rootId: uuid('root_id')
    .notNull()
    .references(() => licenseRoots.rootId),
  publicKey: text('public_key').notNull(),
  // Sealed with the same scrypt + AES-256-GCM envelope as the roots. An app
  // signing key mints licences for its app, and its certificate is public
  // (it travels inside every licence), so leaving this in the clear would make
  // a database dump a licence factory just as surely as a leaked root would.
  privateKeyEnc: text('private_key_enc').notNull(),
  /** base64url JSON — the first segment of every licence this app issues. */
  certPayload: text('cert_payload').notNull(),
  /** base64url Ed25519 signature over certPayload, made by the root. */
  certSig: text('cert_sig').notNull(),
  issuedAt: timestamp('issued_at', { withTimezone: true }).notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// ── Consent ─────────────────────────────────────────────────────────────────
// Two documents, one flow: the PLATFORM terms every user accepts once
// ever, and the terms of each app they sign into. Stack state rather than a
// Keycloak attribute, because an attribute cannot hold a version, cannot hold
// two documents, and cannot answer an audit question without crawling every
// user in the realm. See docs/authentication.md.

/**
 * WHAT was accepted.
 *
 * Immutable once written: an app that changes its terms raises its version,
 * and the row for the old version stays exactly as it was, so a consent
 * recorded against it still means something. `contentHash` is what makes that
 * checkable — re-declaring a (scope, version) with different content is
 * refused rather than quietly overwritten.
 *
 * `scope` is the literal string `platform` or an app id. `platform` is
 * RESERVED: the app registration schema rejects it as an app_id, so there is
 * no payload an app can send that rewrites the operator's document.
 *
 * `documentKey` is the document's identity WITHIN that scope — `terms`, `dpa`,
 * `marketing` — because an app declares a LIST of documents, not one. It is a
 * column of its own rather than a suffix packed into `scope` for three
 * reasons: `scope` is `VARCHAR(50)` and already holds app ids up to that
 * length, so a `app:key` composite would truncate; every "what does this app
 * hold" query stays a plain equality on `scope` instead of a prefix match that
 * cannot tell the app `foo` from an app called `foo:dpa`; and a document
 * declared without a key — the `terms` shorthand — is the `terms` document,
 * which is what the column defaults to. Identity is
 * `(scope, document_key, version)`.
 */
export const consentDocuments = pgTable(
  'consent_documents',
  {
    scope: varchar('scope', { length: 50 }).notNull(),
    /** `terms`, `dpa`, `marketing`, … The document's identity within the scope. */
    documentKey: varchar('document_key', { length: 64 }).notNull().default('terms'),
    version: varchar('version', { length: 64 }).notNull(),
    url: text('url').notNull(),
    /** locale -> heading shown on the gate. Falls back to the app's name. */
    title: jsonb('title').notNull().default({}),
    /** sha256 over url + canonical title. Immutability, made checkable. */
    contentHash: varchar('content_hash', { length: 64 }).notNull(),
    /** 'operator' | 'app' | 'stack-default' — where the declaration came from. */
    source: varchar('source', { length: 20 }).notNull(),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.scope, table.documentKey, table.version] })],
);

/**
 * WHO accepted it, and when.
 *
 * APPEND-ONLY, and not as a convention: `auth_gateway_role` is granted SELECT
 * and INSERT on this table and nothing else, so the service that writes
 * consent is incapable of rewriting or deleting one. Accepting a new version
 * inserts a second row; the first is never touched.
 *
 * A DECLINE is a row too. It is not the absence of a consent, it is a
 * decision, and the difference matters when somebody asks why an account
 * exists with nothing accepted against it. The unique index below covers
 * accepted rows only, so accepting is idempotent while declining can repeat.
 *
 * The columns past `accepted_at` are there because a consent record is
 * evidence: which app asked, in which language the person read it, and from
 * where. `appId` is recorded for the `platform` scope too — which product's
 * sign-in was the first one a user ever completed is exactly what an audit
 * asks.
 */
export const consentRecords = pgTable(
  'consent_records',
  {
    consentId: uuid('consent_id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    scope: varchar('scope', { length: 50 }).notNull(),
    /** Which of that scope's documents. `terms` for the one-document shorthand. */
    documentKey: varchar('document_key', { length: 64 }).notNull().default('terms'),
    documentVersion: varchar('document_version', { length: 64 }).notNull(),
    /** 'accepted' | 'declined'. */
    decision: varchar('decision', { length: 10 }).notNull(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }).notNull().defaultNow(),
    appId: varchar('app_id', { length: 50 }),
    locale: varchar('locale', { length: 16 }),
    userAgent: text('user_agent'),
    ip: varchar('ip', { length: 45 }),
  },
  (table) => [
    index('idx_consent_records_user').on(table.userId),
    index('idx_consent_records_scope').on(table.scope, table.documentKey, table.documentVersion),
    uniqueIndex('uq_consent_accepted')
      .on(table.userId, table.scope, table.documentKey, table.documentVersion)
      .where(sql`${table.decision} = 'accepted'`),
  ],
);

/**
 * What survives an erasure.
 *
 * Erasure DELETES a user's consent rows — the proof exists to show that a
 * named person agreed, and once that person is gone there is no longer a
 * person whose agreement is in question. What is kept is an anonymous count:
 * no user id, no app id, no email, no IP, no user agent, no time of day, and
 * no key anywhere that could put them back. That is anonymisation rather than
 * pseudonymisation, so it is outside the Regulation and can be kept
 * indefinitely, and it preserves the only question still legitimately askable
 * about a person who has erased: how many people accepted version X.
 */
export const consentErasures = pgTable('consent_erasures', {
  erasureId: uuid('erasure_id').primaryKey().defaultRandom(),
  scope: varchar('scope', { length: 50 }).notNull(),
  /** Which document. Not personal data: it names a text, never a person. */
  documentKey: varchar('document_key', { length: 64 }).notNull().default('terms'),
  documentVersion: varchar('document_version', { length: 64 }).notNull(),
  decision: varchar('decision', { length: 10 }).notNull(),
  /** The DAY, not the instant. A timestamp would re-identify in a small tenant. */
  acceptedOn: date('accepted_on').notNull(),
  erasedAt: timestamp('erased_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * The apps that were asked to delete a person and have not confirmed it.
 *
 * An app the account carries no membership of does not hold up an erasure, and
 * with the identity the way to ask about the person is gone. This list is what
 * the order can be given again from. It holds the user id and nothing else
 * about the person; a row goes when its app confirms, or with the app itself.
 */
export const openErasures = pgTable(
  'open_erasures',
  {
    userId: uuid('user_id').notNull(),
    appId: varchar('app_id', { length: 50 })
      .notNull()
      .references(() => apps.appId, { onDelete: 'cascade' }),
    /** When the app was first asked. */
    since: timestamp('since', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.appId] })],
);
