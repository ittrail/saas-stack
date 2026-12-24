-- 007 — what a subscription has settled, and what is left of one that ended (2026-12-23)
--
-- credit_balances.plan_period: what a plan has granted for the running billing
-- period (credit-service.ts, settlePlanCredits). Subscriptions that run today
-- have already been given theirs, so they are recorded as settled for the
-- period in which credits last came; without that, the next event about each
-- of them would grant the period a second time. This happens once, together
-- with the column: later on, an empty plan_period means "nothing granted yet".
--
-- A subscription that ended while a store purchase was live left the store's
-- tier on the row, active and without an end. Those rows are set to the tier
-- the customer bought once from the stack, else to free; a live store purchase
-- answers for itself. Also once: the current version no longer writes them.
--
-- de_notice_end belongs to a scheduled cancellation. Earlier versions left the
-- date on the row after the cancellation was over or taken back.

\connect paygate_db;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'credit_balances' AND column_name = 'plan_period'
  ) THEN
    ALTER TABLE credit_balances ADD COLUMN plan_period JSONB;

    UPDATE credit_balances b
    SET plan_period = jsonb_build_object(
      'subscription', s.provider_subscription_id,
      'tier', s.tier,
      'cycle', CASE WHEN s.billing_cycle = 'yearly' THEN 'yearly' ELSE 'monthly' END,
      -- A renewal that has begun but is not paid yet still brings its credits:
      -- what was granted belongs to the period before, which is over.
      'start', to_char(LEAST(s.current_period_start, b.last_refresh_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'from', to_char(LEAST(s.current_period_start, b.last_refresh_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'until', to_char(CASE WHEN b.last_refresh_at < s.current_period_start THEN s.current_period_start ELSE s.current_period_end END AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'granted', COALESCE((
        SELECT (credit ->> CASE WHEN s.billing_cycle = 'yearly' THEN 'annualReload' ELSE 'monthlyReload' END)::numeric::int
        FROM billing_config c,
             jsonb_array_elements(CASE WHEN jsonb_typeof(c.config_data -> 'credits') = 'array' THEN c.config_data -> 'credits' ELSE '[]'::jsonb END) AS credit
        WHERE c.app_id = s.app_id AND c.config_type = 'tier' AND c.config_key = s.tier AND credit ->> 'id' = b.credit_type_id
        LIMIT 1
      ), 0),
      'owed', 0
    )
    FROM subscriptions s
    WHERE s.app_id = b.app_id AND s.user_id = b.user_id
      AND s.provider_subscription_id IS NOT NULL
      AND s.status IN ('active', 'trialing', 'past_due', 'paused')
      AND s.current_period_start IS NOT NULL AND s.current_period_end IS NOT NULL
      AND b.last_refresh_at IS NOT NULL;

    UPDATE subscriptions s
    SET tier = COALESCE(own.tier, 'free'),
        status = CASE WHEN own.tier IS NULL THEN 'cancelled' ELSE 'active' END,
        provider_subscription_id = CASE WHEN own.tier IS NULL THEN s.provider_subscription_id END,
        updated_at = now()
    FROM subscriptions ended
    LEFT JOIN LATERAL (
      SELECT g.tier
      FROM entitlement_grants g
      LEFT JOIN billing_config c ON c.app_id = g.app_id AND c.config_type = 'tier' AND c.config_key = g.tier
      WHERE g.app_id = ended.app_id AND g.user_id = ended.user_id AND g.source = 'one_time' AND g.kind = 'lifetime' AND g.status = 'active'
      ORDER BY CASE WHEN jsonb_typeof(c.config_data -> 'sortOrder') = 'number' THEN (c.config_data ->> 'sortOrder')::numeric END DESC NULLS LAST
      LIMIT 1
    ) own ON true
    WHERE s.id = ended.id
      AND ended.status = 'active' AND ended.cancelled_at IS NOT NULL
      AND ended.current_period_end IS NULL AND ended.cancel_at_period_end IS NOT TRUE
      AND (
        ended.provider_subscription_id IS NOT NULL
        OR (
          ended.detached_provider_subscription_id IS NULL
          AND EXISTS (
            SELECT 1 FROM entitlement_grants g
            WHERE g.app_id = ended.app_id AND g.user_id = ended.user_id AND g.tier = ended.tier AND g.source IN ('apple', 'google')
          )
        )
      );
  END IF;
END
$$;

UPDATE subscriptions SET de_notice_end = NULL
WHERE de_notice_end IS NOT NULL AND cancel_at_period_end IS NOT TRUE;
