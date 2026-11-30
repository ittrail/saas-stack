-- 003 — the contract confirmation on a durable medium (order S22,
-- Art. 8(7) Consumer Rights Directive, CJEU C-49/11)
--
-- The confirmation mail of a purchase carries the terms in the version the
-- customer accepted. An app names the document's file per version
-- (`consents[].documentUrl`); paygate fetches it ONCE per version and keeps
-- it here, so every confirmation of that version carries the same bytes,
-- whatever the URL serves later. `mail_deliveries.documents` records which
-- documents (key, version, sha256) went out with which mail.

\connect paygate_db;

CREATE TABLE IF NOT EXISTS legal_document_archive (
  app_id        VARCHAR(50) NOT NULL,
  doc_key       VARCHAR(64) NOT NULL,
  version       VARCHAR(64) NOT NULL,
  source_url    TEXT NOT NULL,
  content_type  VARCHAR(100) NOT NULL,
  filename      VARCHAR(255) NOT NULL,
  content       BYTEA NOT NULL,
  sha256        VARCHAR(64) NOT NULL,
  fetched_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (app_id, doc_key, version)
);

ALTER TABLE mail_deliveries ADD COLUMN IF NOT EXISTS documents JSONB;

GRANT SELECT, INSERT, UPDATE, DELETE ON legal_document_archive TO paygate_role;
