-- 004 — every file a customer mail carries is a PDF (order S25)
--
-- An app may declare its terms as text, Markdown or HTML
-- (`consents[].documentUrl`). paygate archives that file unchanged, as
-- before, and keeps the PDF it set from it beside it: `pdf` is what the
-- confirmation attaches. A PDF the app delivers is its own rendition, so
-- `pdf` stays NULL for it. A version archived before S25 in another format
-- gets its PDF once, at its next confirmation; the original stays.

\connect paygate_db;

ALTER TABLE legal_document_archive ADD COLUMN IF NOT EXISTS pdf BYTEA;
ALTER TABLE legal_document_archive ADD COLUMN IF NOT EXISTS pdf_sha256 VARCHAR(64);
ALTER TABLE legal_document_archive ADD COLUMN IF NOT EXISTS pdf_rendered_at TIMESTAMPTZ;

GRANT SELECT, INSERT, UPDATE, DELETE ON legal_document_archive TO paygate_role;
