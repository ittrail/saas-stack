-- 002 — the order page before the payment page (order S21, § 312j BGB / § 8 FAGG)
--
-- Stripe labels the button of a subscription checkout "Subscribe" and nothing
-- else (submit_type accepts only auto|subscribe in subscription mode), which
-- does not name the obligation to pay. So every Stripe checkout first shows
-- the stack's own order page — the summary and a button reading "order with
-- obligation to pay" — and the contract is concluded THERE. This row is that
-- page: what was offered, and when the button was pressed.

\connect paygate_db;

CREATE TABLE IF NOT EXISTS checkout_orders (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  app_id                VARCHAR(50) NOT NULL,
  user_id               UUID NOT NULL,
  -- subscription | one_time | credits
  kind                  VARCHAR(20) NOT NULL,
  tier                  VARCHAR(50),
  credit_pack           VARCHAR(50),
  billing_cycle         VARCHAR(10),
  amount_value          DECIMAL(10, 2),
  amount_currency       VARCHAR(3),
  locale                VARCHAR(35),
  terms_url             TEXT,
  provider_session_id   VARCHAR(255) NOT NULL,
  provider_session_url  TEXT NOT NULL,
  cancel_url            TEXT,
  expires_at            TIMESTAMPTZ,
  confirmed_at          TIMESTAMPTZ,
  confirmed_ip_hash     VARCHAR(64),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_checkout_orders_app_user ON checkout_orders (app_id, user_id);
CREATE INDEX IF NOT EXISTS idx_checkout_orders_session ON checkout_orders (provider_session_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON checkout_orders TO paygate_role;
