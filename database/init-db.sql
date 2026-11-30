-- ── Per-service least-privilege roles (M-8) ──────────────────────────────
-- Passwords come from the postgres container environment (set in the stack's
-- .env). This block runs only on a fresh cluster (first init). For an existing
-- cluster, create the roles and grants out of band.
\getenv kc_pw KEYCLOAK_DB_PASSWORD
\getenv authgw_pw AUTH_GATEWAY_DB_PASSWORD
\getenv paygate_pw PAYGATE_DB_PASSWORD
\getenv platform_pw PLATFORM_API_DB_PASSWORD

CREATE ROLE keycloak_role     LOGIN PASSWORD :'kc_pw';
CREATE ROLE auth_gateway_role LOGIN PASSWORD :'authgw_pw';
CREATE ROLE paygate_role      LOGIN PASSWORD :'paygate_pw';
CREATE ROLE platform_api_role LOGIN PASSWORD :'platform_pw';

-- Keycloak owns and manages its own schema (needs DDL for Liquibase migrations).
CREATE DATABASE keycloak_db OWNER keycloak_role;
CREATE DATABASE paygate_db;
CREATE DATABASE platform_db;

REVOKE CONNECT ON DATABASE keycloak_db FROM PUBLIC;
REVOKE CONNECT ON DATABASE paygate_db  FROM PUBLIC;
REVOKE CONNECT ON DATABASE platform_db FROM PUBLIC;
GRANT  CONNECT ON DATABASE keycloak_db TO keycloak_role;
GRANT  CONNECT ON DATABASE paygate_db  TO paygate_role;
GRANT  CONNECT ON DATABASE platform_db TO platform_api_role, auth_gateway_role, paygate_role;

\connect paygate_db;

CREATE TABLE subscriptions (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  app_id                  VARCHAR(50) NOT NULL,
  user_id                 UUID NOT NULL,
  tier                    VARCHAR(50) NOT NULL,
  status                  VARCHAR(20) NOT NULL,
  billing_cycle           VARCHAR(10),
  current_period_start    TIMESTAMPTZ,
  current_period_end      TIMESTAMPTZ,
  cancel_at_period_end    BOOLEAN DEFAULT FALSE,
  provider_subscription_id VARCHAR(255),
  provider_customer_id    VARCHAR(255),
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  cancelled_at            TIMESTAMPTZ,
  -- Marks that the subscription's first charge has been seen, so the payment
  -- that starts a subscription is never announced as a renewal.
  initial_charge_seen     BOOLEAN NOT NULL DEFAULT FALSE,
  -- The provider subscription an operator's plan change onto a priceless
  -- tier detached this row from. It may run on until the paid period ends;
  -- a GDPR erasure ends it and deletes the provider customer behind it.
  detached_provider_subscription_id VARCHAR(255),
  CONSTRAINT uq_subscriptions_app_user UNIQUE (app_id, user_id)
);
CREATE INDEX idx_subscriptions_app_user ON subscriptions (app_id, user_id);
CREATE INDEX idx_subscriptions_provider ON subscriptions (provider_subscription_id);

CREATE TABLE credit_balances (
  app_id          VARCHAR(50) NOT NULL,
  user_id         UUID NOT NULL,
  credit_type_id  VARCHAR(50) NOT NULL,
  tier_balance    INTEGER NOT NULL DEFAULT 0,
  bought_balance  INTEGER NOT NULL DEFAULT 0,
  last_refresh_at TIMESTAMPTZ,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (app_id, user_id, credit_type_id),
  CONSTRAINT positive_tier_balance CHECK (tier_balance >= 0),
  CONSTRAINT positive_bought_balance CHECK (bought_balance >= 0)
);

CREATE TABLE gifted_credits (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  app_id          VARCHAR(50) NOT NULL,
  user_id         UUID NOT NULL,
  credit_type_id  VARCHAR(50) NOT NULL,
  original_amount INTEGER NOT NULL,
  remaining       INTEGER NOT NULL,
  description     TEXT NOT NULL,
  reason          VARCHAR(50) NOT NULL,
  expires_at      TIMESTAMPTZ,
  gifted_by       VARCHAR(255),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT positive_remaining CHECK (remaining >= 0),
  CONSTRAINT positive_original_amount CHECK (original_amount > 0)
);
CREATE INDEX idx_gifted_app_user_type ON gifted_credits (app_id, user_id, credit_type_id);
CREATE INDEX idx_gifted_expires ON gifted_credits (expires_at);

CREATE TABLE credit_transactions (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  app_id            VARCHAR(50) NOT NULL,
  user_id           UUID NOT NULL,
  credit_type_id    VARCHAR(50),
  balance_category  VARCHAR(20),
  type              VARCHAR(30) NOT NULL,
  amount            INTEGER NOT NULL,
  balance_after     INTEGER NOT NULL,
  reason            VARCHAR(255),
  idempotency_key   VARCHAR(255),
  provider_reference VARCHAR(255),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_credit_txns_idempotency UNIQUE (idempotency_key)
);
CREATE INDEX idx_credit_txns_app_user ON credit_transactions (app_id, user_id);
CREATE INDEX idx_credit_txns_created ON credit_transactions (created_at);

CREATE TABLE financial_transactions (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  app_id            VARCHAR(50) NOT NULL,
  user_id           UUID NOT NULL,
  type              VARCHAR(30) NOT NULL,
  description       VARCHAR(255),
  amount_value      DECIMAL(10, 2) NOT NULL,
  amount_currency   VARCHAR(3) NOT NULL DEFAULT 'EUR',
  credits_affected  INTEGER,
  status            VARCHAR(20) NOT NULL,
  provider_reference VARCHAR(255),
  provider_data     JSONB,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_fin_txns_app ON financial_transactions (app_id);
CREATE INDEX idx_fin_txns_app_user ON financial_transactions (app_id, user_id);
CREATE INDEX idx_fin_txns_created ON financial_transactions (created_at);

CREATE TABLE billing_config (
  app_id              VARCHAR(50) NOT NULL,
  config_type         VARCHAR(20) NOT NULL,
  config_key          VARCHAR(50) NOT NULL,
  display_name        JSONB,
  billing_name        VARCHAR(255),
  config_data         JSONB NOT NULL,
  provider_product_id VARCHAR(255),
  provider_price_ids  JSONB,
  active              BOOLEAN DEFAULT TRUE,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (app_id, config_type, config_key)
);

CREATE TABLE webhook_events (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  app_id            VARCHAR(50) NOT NULL,
  provider          VARCHAR(30) NOT NULL,
  event_type        VARCHAR(100) NOT NULL,
  provider_event_id VARCHAR(255),
  payload           JSONB NOT NULL,
  status            VARCHAR(20) NOT NULL DEFAULT 'received',
  error_message     TEXT,
  processed_at      TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_webhook_events_provider_event UNIQUE (provider_event_id)
);
CREATE INDEX idx_webhook_events_app ON webhook_events (app_id);
CREATE INDEX idx_webhook_events_status ON webhook_events (status);

-- The licence currently in force for one app/user pair. Issuance follows the
-- subscription, so it lives here rather than in platform_db; renewal overwrites
-- the row in place.
CREATE TABLE licenses (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  app_id        VARCHAR(50) NOT NULL,
  user_id       UUID NOT NULL,
  holder        VARCHAR(255) NOT NULL,
  plan          VARCHAR(50) NOT NULL,
  license_key   TEXT NOT NULL,
  entitlements  JSONB NOT NULL DEFAULT '{}',
  issued_at     TIMESTAMPTZ NOT NULL,
  expires_at    TIMESTAMPTZ NOT NULL,
  grace_until   TIMESTAMPTZ NOT NULL,
  delivered_to  VARCHAR(255),
  delivered_at  TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_licenses_app_user UNIQUE (app_id, user_id)
);
CREATE INDEX idx_licenses_app_user ON licenses (app_id, user_id);
CREATE INDEX idx_licenses_expires ON licenses (expires_at);

-- One row per transactional mail the stack decided to send.
--
-- It is a claim as much as a log: the row is inserted BEFORE the SMTP
-- conversation, and (app_id, user_id, template_key, dedupe_key) is unique, so
-- a webhook the provider retries and a reminder sweep that runs hourly cannot
-- mail the same customer twice. A failed send deletes its own claim, because a
-- transient relay outage must not permanently suppress the mail.
--
-- dedupe_key is whatever makes "the same mail" the same: the provider event id
-- for an event-driven mail, the deadline being warned about for a reminder.
-- origin records WHICH layer produced the template (app override, the stack
-- defaults on disk, or the built-in last resort), so a silent fallback to an
-- uglier mail is still visible afterwards.
CREATE TABLE mail_deliveries (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  app_id        VARCHAR(50) NOT NULL,
  user_id       UUID NOT NULL,
  template_key  VARCHAR(60) NOT NULL,
  dedupe_key    VARCHAR(255) NOT NULL,
  recipient     VARCHAR(255),
  subject       TEXT,
  origin        VARCHAR(20),
  -- 'claimed' or 'sent'. A failed send DELETES its row (the row is a dedupe
  -- claim, and keeping it would suppress the retry), so there is deliberately
  -- no error column here: the failure is in the paygate log.
  status        VARCHAR(24) NOT NULL DEFAULT 'claimed',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at       TIMESTAMPTZ,
  CONSTRAINT uq_mail_deliveries_dedupe UNIQUE (app_id, user_id, template_key, dedupe_key)
);
CREATE INDEX idx_mail_deliveries_app_user ON mail_deliveries (app_id, user_id);
CREATE INDEX idx_mail_deliveries_created ON mail_deliveries (created_at);

-- paygate owns its runtime data (full DML, no DDL/superuser).
GRANT USAGE ON SCHEMA public TO paygate_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES    IN SCHEMA public TO paygate_role;
GRANT USAGE, SELECT                  ON ALL SEQUENCES IN SCHEMA public TO paygate_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES    TO paygate_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT                  ON SEQUENCES TO paygate_role;

\connect platform_db;

CREATE TABLE apps (
  app_id          VARCHAR(50) PRIMARY KEY,
  display_name    VARCHAR(255) NOT NULL,
  domain          VARCHAR(255),
  status          VARCHAR(20) NOT NULL DEFAULT 'active',
  config          JSONB NOT NULL DEFAULT '{}',
  auth_tenant_id  VARCHAR(255),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at      TIMESTAMPTZ
);

CREATE TABLE api_keys (
  key_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  app_id      VARCHAR(50) NOT NULL REFERENCES apps(app_id),
  key_hash    VARCHAR(255) NOT NULL,
  key_prefix  VARCHAR(12) NOT NULL,
  name        VARCHAR(255) NOT NULL,
  scopes      TEXT[] NOT NULL,
  expires_at  TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at  TIMESTAMPTZ,
  CONSTRAINT uq_api_keys_hash UNIQUE (key_hash)
);
CREATE INDEX idx_api_keys_app ON api_keys (app_id);
CREATE INDEX idx_api_keys_prefix ON api_keys (key_prefix);

-- Licensing: the stack is a small certificate authority. One root per instance,
-- a signing keypair per app, a root-signed certificate binding the two. The
-- private halves live here and are never returned by any API.

-- N roots, generated at first bootstrap (LICENSE_ROOT_COUNT, default 10), of
-- which exactly one is ACTIVE. Every app bakes in ALL the public keys, so
-- rotating is activating the next row -- nothing is rebuilt or redistributed.
--
-- active     -- the root that SIGNS. The partial unique index below makes
--               "exactly one" a database invariant, not a convention.
-- revoked_at -- barred from signing. It does NOT invalidate licences already
--               signed by it; an offline verifier cannot be told anything.
--               Revocation is an issuing control, never a recall.
-- retired_at -- when it stopped being the active signer. Says nothing about trust.
--
-- private_key_enc holds the scrypt + AES-256-GCM envelope sealed with
-- LICENSE_ROOT_PASSWORD, never a bare key: a database dump must not be a
-- licence-minting kit. It is NULL only for a root supplied through
-- LICENSE_ROOT_PRIVATE_KEY, whose private half stays in the secret store.
CREATE TABLE license_roots (
  root_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  label           VARCHAR(100),
  public_key      TEXT NOT NULL,
  private_key_enc TEXT,
  source          VARCHAR(20) NOT NULL DEFAULT 'generated',
  active          BOOLEAN NOT NULL DEFAULT FALSE,
  exported_to     TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  activated_at    TIMESTAMPTZ,
  retired_at      TIMESTAMPTZ,
  revoked_at      TIMESTAMPTZ
);
CREATE INDEX idx_license_roots_active ON license_roots (active);
CREATE INDEX idx_license_roots_revoked ON license_roots (revoked_at);
-- At most one signing root, enforced here so a half-finished activation cannot
-- leave the stack signing with two.
CREATE UNIQUE INDEX uq_license_roots_one_active ON license_roots (active) WHERE active;

-- One row per app, created at first registration and never replaced:
-- re-minting would invalidate every licence already issued under it.
CREATE TABLE app_license_keys (
  app_id       VARCHAR(50) PRIMARY KEY REFERENCES apps(app_id),
  root_id      UUID NOT NULL REFERENCES license_roots(root_id),
  public_key   TEXT NOT NULL,
  private_key_enc TEXT NOT NULL,   -- sealed like the roots; never plaintext
  cert_payload TEXT NOT NULL,
  cert_sig     TEXT NOT NULL,
  issued_at    TIMESTAMPTZ NOT NULL,
  expires_at   TIMESTAMPTZ NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ── Consent ─────────────────────────────────────────────────────────────────
-- Two documents, one flow: the PLATFORM terms a user accepts once
-- ever, and the terms of each app they sign into. Stack state, not a Keycloak
-- attribute -- an attribute cannot hold a version, cannot hold two documents,
-- and cannot be queried for an audit. See docs/authentication.md.

-- WHAT was accepted. Immutable once written: changing a document means raising
-- its version, and the old row stays exactly as it was so a consent recorded
-- against it still means something. content_hash makes that checkable.
-- scope is 'platform' or an app_id; 'platform' is reserved and rejected as an
-- app_id, so no registration payload can rewrite the operator's document.
-- document_key is the document's identity WITHIN a scope: an app declares an
-- ORDERED LIST (terms, dpa, marketing, ...), not one document. A column of its
-- own rather than a suffix on scope, because scope is VARCHAR(50) and already
-- holds app ids of that length, and because "everything this app holds" must
-- stay a plain equality rather than a prefix match. DEFAULT 'terms' backfills
-- every row written when there could only be one.
CREATE TABLE consent_documents (
  scope         VARCHAR(50) NOT NULL,
  document_key  VARCHAR(64) NOT NULL DEFAULT 'terms',
  version       VARCHAR(64) NOT NULL,
  url           TEXT        NOT NULL,
  title         JSONB       NOT NULL DEFAULT '{}',
  content_hash  VARCHAR(64) NOT NULL,
  source        VARCHAR(20) NOT NULL,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (scope, document_key, version)
);

-- WHO accepted it. APPEND-ONLY, and not by convention: auth_gateway_role is
-- granted SELECT and INSERT below and nothing else, so the service that writes
-- consent cannot rewrite or delete one. Accepting a new version inserts a
-- second row; the first is never touched.
--
-- A decline is a row too -- it is a decision, not the absence of one. The
-- unique index covers accepted rows only, so accepting is idempotent while
-- declining may repeat.
CREATE TABLE consent_records (
  consent_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          UUID        NOT NULL,
  scope            VARCHAR(50) NOT NULL,
  document_key     VARCHAR(64) NOT NULL DEFAULT 'terms',
  document_version VARCHAR(64) NOT NULL,
  decision         VARCHAR(10) NOT NULL,
  accepted_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  app_id           VARCHAR(50),
  locale           VARCHAR(16),
  user_agent       TEXT,
  ip               VARCHAR(45)
);
CREATE INDEX idx_consent_records_user  ON consent_records (user_id);
CREATE INDEX idx_consent_records_scope ON consent_records (scope, document_key, document_version);
CREATE UNIQUE INDEX uq_consent_accepted
  ON consent_records (user_id, scope, document_key, document_version)
  WHERE decision = 'accepted';

-- What survives an erasure. No user id, no app id, no email, no IP, no user
-- agent, no time of day, and no key anywhere that could put them back: this is
-- anonymisation, not pseudonymisation. It preserves the only question still
-- legitimately askable about a person who has erased -- how many people
-- accepted version X, and how many refused it.
CREATE TABLE consent_erasures (
  erasure_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scope            VARCHAR(50) NOT NULL,
  document_key     VARCHAR(64) NOT NULL DEFAULT 'terms',
  document_version VARCHAR(64) NOT NULL,
  decision         VARCHAR(10) NOT NULL,
  accepted_on      DATE        NOT NULL,
  erased_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- platform-api has full DML; auth-gateway + paygate read apps/api_keys and
-- update api_keys.last_used_at only.
GRANT USAGE ON SCHEMA public TO platform_api_role, auth_gateway_role, paygate_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES    IN SCHEMA public TO platform_api_role;
GRANT USAGE, SELECT                  ON ALL SEQUENCES IN SCHEMA public TO platform_api_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO platform_api_role;
GRANT SELECT ON apps, api_keys TO auth_gateway_role, paygate_role;
GRANT UPDATE ON api_keys       TO auth_gateway_role, paygate_role;

-- Consent. The gateway may READ every document and record and may INSERT one,
-- and that is the whole of its power over them: no UPDATE and no DELETE, so
-- "consent history is append-only" is a privilege rather than a promise. Only
-- platform-api can erase, which is where the GDPR flow lives.
GRANT SELECT, INSERT ON consent_documents, consent_records TO auth_gateway_role;

-- license_roots and app_license_keys are deliberately NOT granted to
-- auth_gateway_role or paygate_role: platform-api alone reads the private
-- halves, and it signs on the other services' behalf.
