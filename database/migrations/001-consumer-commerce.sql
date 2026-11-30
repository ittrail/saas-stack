-- 001 — consumer commerce (docs/paygate-api.md)
--
-- Run by the one-shot `db-migrate` service on EVERY `docker compose up`, after
-- init-db.sql on a fresh cluster and on its own on an existing one. Every
-- statement is idempotent: a second run changes nothing. The service roles
-- hold DML rights only, which is why this runs as the cluster superuser and
-- why each table is granted explicitly below.

\connect paygate_db;

-- The language a customer chose at the checkout, remembered so the mail they
-- get later is in that language (step 1 of the recipient-language order).
CREATE TABLE IF NOT EXISTS customer_settings (
  app_id      VARCHAR(50) NOT NULL,
  user_id     UUID NOT NULL,
  locale      VARCHAR(35),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (app_id, user_id)
);

-- Entitlements that are NOT a Stripe subscription: a one-time purchase that
-- unlocks a tier for good, and App Store / Google Play purchases. The Stripe
-- subscription stays where it always was (subscriptions); the entitlement
-- query merges the two.
--   source        one_time | apple | google
--   kind          lifetime | subscription
--   status        active | grace | billing_retry | expired | revoked
--   external_id   the provider's handle: the invoice or checkout session of a
--                 one-time purchase, Apple's originalTransactionId, Google's
--                 purchase token (long, hence TEXT)
CREATE TABLE IF NOT EXISTS entitlement_grants (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  app_id                 VARCHAR(50) NOT NULL,
  user_id                UUID NOT NULL,
  source                 VARCHAR(20) NOT NULL,
  tier                   VARCHAR(50) NOT NULL,
  kind                   VARCHAR(20) NOT NULL,
  status                 VARCHAR(20) NOT NULL,
  billing_cycle          VARCHAR(10),
  product_id             VARCHAR(255),
  external_id            TEXT NOT NULL,
  latest_transaction_id  VARCHAR(255),
  ownership              VARCHAR(20),
  environment            VARCHAR(20),
  auto_renew             BOOLEAN,
  expires_at             TIMESTAMPTZ,
  acknowledged           BOOLEAN NOT NULL DEFAULT TRUE,
  amount_value           DECIMAL(10, 2),
  amount_currency        VARCHAR(3),
  revoked_at             TIMESTAMPTZ,
  revoke_reason          VARCHAR(255),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_entitlement_grants_source_external UNIQUE (source, external_id)
);
CREATE INDEX IF NOT EXISTS idx_entitlement_grants_app_user ON entitlement_grants (app_id, user_id);
CREATE INDEX IF NOT EXISTS idx_entitlement_grants_ack ON entitlement_grants (source, acknowledged);

-- Every submission of the public cancellation page (§ 312k BGB). The row is
-- the proof of receipt: when it came in, what was asked for, what was done.
CREATE TABLE IF NOT EXISTS cancellation_requests (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  app_id        VARCHAR(50) NOT NULL,
  received_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  name          VARCHAR(255) NOT NULL,
  email         VARCHAR(320) NOT NULL,
  kind          VARCHAR(20) NOT NULL,
  reason        TEXT,
  contract_ref  VARCHAR(255),
  locale        VARCHAR(10),
  user_id       UUID,
  outcome       VARCHAR(30) NOT NULL,
  details       JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS idx_cancellation_requests_app ON cancellation_requests (app_id, received_at);
CREATE INDEX IF NOT EXISTS idx_cancellation_requests_user ON cancellation_requests (user_id);

-- Entitlement-change webhooks to apps, delivered at once and retried by the
-- reminder sweep until they are accepted or give up.
CREATE TABLE IF NOT EXISTS app_webhook_outbox (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  app_id           VARCHAR(50) NOT NULL,
  user_id          UUID,
  event            VARCHAR(60) NOT NULL,
  payload          JSONB NOT NULL,
  attempts         INTEGER NOT NULL DEFAULT 0,
  next_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  delivered_at     TIMESTAMPTZ,
  gave_up_at       TIMESTAMPTZ,
  last_error       TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_app_webhook_outbox_due ON app_webhook_outbox (delivered_at, gave_up_at, next_attempt_at);

-- Invoices sold to organisations (schools, associations) to be paid by bank
-- transfer, and the status an app asks after.
CREATE TABLE IF NOT EXISTS org_invoices (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  app_id                VARCHAR(50) NOT NULL,
  provider_invoice_id   VARCHAR(255) NOT NULL,
  provider_customer_id  VARCHAR(255),
  status                VARCHAR(30) NOT NULL,
  organisation          JSONB NOT NULL,
  buyer_reference       VARCHAR(255),
  amount_due            DECIMAL(12, 2),
  amount_paid           DECIMAL(12, 2),
  currency              VARCHAR(3),
  due_date              TIMESTAMPTZ,
  paid_at               TIMESTAMPTZ,
  hosted_invoice_url    TEXT,
  pdf_url               TEXT,
  number                VARCHAR(100),
  metadata              JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_org_invoices_provider UNIQUE (provider_invoice_id)
);
CREATE INDEX IF NOT EXISTS idx_org_invoices_app ON org_invoices (app_id, created_at);

-- S11: when a German annual subscription was cancelled with one month's
-- notice after its first term, the moment it actually ends. The rest of the
-- paid term is refunded pro rata when Stripe ends it at that moment.
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS de_notice_end TIMESTAMPTZ;

GRANT SELECT, INSERT, UPDATE, DELETE
  ON customer_settings, entitlement_grants, cancellation_requests, app_webhook_outbox, org_invoices
  TO paygate_role;
