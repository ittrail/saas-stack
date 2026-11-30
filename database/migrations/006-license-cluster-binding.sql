-- 006 — a licence binds to one installation (2026-11-07)
--
-- Cluster mode, milestone 0: an installation renews its licence daily and
-- presents a cluster id. The first one to do so owns the licence; every other
-- is refused (409 LICENSE_BOUND) until the holder releases it. A release
-- remembers the cluster it freed in previous_cluster_id, which may not bind
-- again until the next release.
-- The binding and release invariants are pinned by the license-service tests.

\connect paygate_db;

ALTER TABLE licenses ADD COLUMN IF NOT EXISTS cluster_id VARCHAR(26);
ALTER TABLE licenses ADD COLUMN IF NOT EXISTS cluster_bound_at TIMESTAMPTZ;
ALTER TABLE licenses ADD COLUMN IF NOT EXISTS previous_cluster_id VARCHAR(26);
ALTER TABLE licenses ADD COLUMN IF NOT EXISTS cluster_released_at TIMESTAMPTZ;

GRANT SELECT, INSERT, UPDATE ON licenses TO paygate_role;
