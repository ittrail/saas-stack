-- 005 — a plan change is an order too (2026-10-25)
--
-- A customer who already pays and moves to another tier or billing cycle
-- takes on a new or higher obligation to pay, so the change goes through the
-- same order page as a first purchase (S21): what is bought, what is charged
-- today from the provider's preview, "Zahlungspflichtig bestellen". The
-- columns below are that preview, frozen when the order was made. For an
-- order of kind 'change', provider_session_id holds the provider
-- subscription being changed, and provider_session_url is where the
-- customer goes once the change is made (the plan page).
-- See docs/paygate-api.md.

\connect paygate_db;

ALTER TABLE checkout_orders ADD COLUMN IF NOT EXISTS previous_tier VARCHAR(50);
ALTER TABLE checkout_orders ADD COLUMN IF NOT EXISTS previous_cycle VARCHAR(10);
-- The moment the provider prorates for; the change is made with the same one.
ALTER TABLE checkout_orders ADD COLUMN IF NOT EXISTS proration_date TIMESTAMPTZ;
-- What the change invoices at once; negative when it is credited instead.
ALTER TABLE checkout_orders ADD COLUMN IF NOT EXISTS due_now DECIMAL(10, 2);
ALTER TABLE checkout_orders ADD COLUMN IF NOT EXISTS next_billing_at TIMESTAMPTZ;
-- Why the provider refused the change the last time it was confirmed.
ALTER TABLE checkout_orders ADD COLUMN IF NOT EXISTS failure TEXT;

GRANT SELECT, INSERT, UPDATE, DELETE ON checkout_orders TO paygate_role;
