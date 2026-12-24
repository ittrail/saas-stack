-- 009 — a store purchase is worth what the store said last (2026-12-23)
--
-- entitlement_grants.state_at: when the store signed, or answered, the state
-- the row holds. A state that is older is not applied, so what was signed
-- before a refund does not bring a purchase back. Empty on the rows of earlier
-- versions; for a revoked one, revoked_at answers instead.
--
-- entitlement_grants.member_id: whose share of a family's App Store purchase
-- the row is, as Apple names the family member. One member's share belongs to
-- one account. Empty until the app reports the purchase again.

\connect paygate_db;

ALTER TABLE entitlement_grants ADD COLUMN IF NOT EXISTS state_at TIMESTAMPTZ;
ALTER TABLE entitlement_grants ADD COLUMN IF NOT EXISTS member_id VARCHAR(255);
