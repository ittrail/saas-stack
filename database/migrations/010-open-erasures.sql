-- 010 — an app that has not confirmed an erasure is asked again (2026-12-23)
--
-- An app the account carries no membership of does not hold up an erasure when
-- it cannot confirm. Afterwards the identity is gone, and this list is what
-- the order can be given again from. It holds the user id and nothing else
-- about the person; a row goes when its app confirms, or with the app itself.

\connect platform_db;

CREATE TABLE IF NOT EXISTS open_erasures (
  user_id UUID        NOT NULL,
  app_id  VARCHAR(50) NOT NULL REFERENCES apps (app_id) ON DELETE CASCADE,
  since   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, app_id)
);

GRANT SELECT, INSERT, DELETE ON open_erasures TO platform_api_role;
