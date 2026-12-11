-- 001: core schema for wallets and their transactions.
-- Money is BIGINT minor units (centavos). Never FLOAT, never NUMERIC-with-rounding surprises.

CREATE TABLE wallets (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  public_id   TEXT        NOT NULL UNIQUE,
  owner_id    TEXT        NOT NULL,
  currency    CHAR(3)     NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- Denormalized running balance for O(1) reads. The CHECK is the last line of defence:
  -- even with a bug in application code, the database refuses a negative balance.
  balance     BIGINT      NOT NULL DEFAULT 0 CHECK (balance >= 0),
  status      TEXT        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'frozen', 'closed')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX wallets_owner_idx ON wallets (owner_id);

-- Transactions grow forever, so the table is range-partitioned by month:
--   * queries for a date range only touch the relevant partitions (partition pruning)
--   * old months can be detached and archived instantly instead of a huge DELETE
--   * each partition (and its indexes) stays small enough to fit in memory
CREATE TABLE transactions (
  id            BIGINT      GENERATED ALWAYS AS IDENTITY,
  wallet_id     BIGINT      NOT NULL REFERENCES wallets (id),
  kind          TEXT        NOT NULL CHECK (kind IN ('deposit', 'withdrawal', 'transfer_in', 'transfer_out', 'fee')),
  status        TEXT        NOT NULL CHECK (status IN ('pending', 'completed', 'failed')),
  amount        BIGINT      NOT NULL CHECK (amount > 0),
  currency      CHAR(3)     NOT NULL,
  counterparty  TEXT,
  reference     TEXT        NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- On a partitioned table every unique constraint must include the partition key.
  PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);

-- Catches rows outside every monthly range instead of failing the insert.
-- Monitor it: rows here mean partition maintenance is behind.
CREATE TABLE transactions_default PARTITION OF transactions DEFAULT;

-- Because of the rule above, "reference is unique across ALL months" cannot be a unique index on
-- transactions. Idempotency keys therefore live in their own small, unpartitioned table.
CREATE TABLE idempotency_keys (
  reference   TEXT        PRIMARY KEY,
  result      JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Creates one partition per month: transactions_2026_01, transactions_2026_02, ...
-- Run it from a scheduled job (or pg_partman) so next month always exists in advance.
CREATE OR REPLACE FUNCTION ensure_monthly_partitions(first_month DATE, months INT)
RETURNS INT
LANGUAGE plpgsql AS $$
DECLARE
  month_start DATE;
  created INT := 0;
BEGIN
  FOR i IN 0 .. months - 1 LOOP
    month_start := (date_trunc('month', first_month) + make_interval(months => i))::date;
    IF to_regclass(format('transactions_%s', to_char(month_start, 'YYYY_MM'))) IS NULL THEN
      EXECUTE format(
        'CREATE TABLE %I PARTITION OF transactions FOR VALUES FROM (%L) TO (%L)',
        format('transactions_%s', to_char(month_start, 'YYYY_MM')),
        month_start,
        (month_start + INTERVAL '1 month')::date
      );
      created := created + 1;
    END IF;
  END LOOP;
  RETURN created;
END;
$$;

-- The last 12 months plus the next 3.
SELECT ensure_monthly_partitions((date_trunc('month', now()) - INTERVAL '12 months')::date, 16);
