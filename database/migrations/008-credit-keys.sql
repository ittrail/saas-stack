-- 008 — an idempotency key names one customer's deduction in one app (2026-12-23)
--
-- credit_transactions.idempotency_key was unique for the whole stack: a key
-- one app had used counted as used in every other, and callers' keys shared
-- one list with the stack's own (purchase_…, refund_…). It is unique per app,
-- customer and kind of entry now. The balance category belongs to it because
-- one deduction may take from several balances.
--
-- Earlier versions wrote the entries of such a deduction under the key with
-- "_gifted" or "_tier" behind it; they get the key itself. Their common time
-- (now() is the transaction's) tells them from a key that ends like that. The
-- keys are rewritten once, while the old rule is still there.

\connect paygate_db;

CREATE UNIQUE INDEX IF NOT EXISTS uq_credit_txns_key
  ON credit_transactions (app_id, user_id, type, idempotency_key, balance_category);

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'uq_credit_txns_idempotency' AND conrelid = 'credit_transactions'::regclass
  ) THEN
    ALTER TABLE credit_transactions DROP CONSTRAINT uq_credit_txns_idempotency;

    WITH split AS (
      SELECT id, app_id, user_id, balance_category, created_at,
             left(idempotency_key, length(idempotency_key) - length(balance_category) - 1) AS key
      FROM credit_transactions
      WHERE type = 'deduction' AND balance_category IN ('gifted', 'tier')
        AND right(idempotency_key, length(balance_category) + 1) = '_' || balance_category
    )
    UPDATE credit_transactions t
    SET idempotency_key = split.key
    FROM split
    WHERE t.id = split.id
      AND EXISTS (
        SELECT 1 FROM credit_transactions other
        WHERE other.app_id = split.app_id AND other.user_id = split.user_id AND other.type = 'deduction'
          AND other.created_at = split.created_at AND other.id <> split.id
          AND other.idempotency_key IN (split.key, split.key || '_gifted', split.key || '_tier')
      )
      AND NOT EXISTS (
        SELECT 1 FROM credit_transactions taken
        WHERE taken.app_id = split.app_id AND taken.user_id = split.user_id AND taken.type = 'deduction'
          AND taken.balance_category = split.balance_category AND taken.idempotency_key = split.key
      );
  END IF;
END $$;
