-- 002: indexes chosen with the benchmark in docs/benchmark-report.md.
-- Every index speeds up reads but slows down writes and uses memory, so each one
-- below exists because a real query needs it.
--
-- Note: CREATE INDEX on a partitioned table creates the index on every partition.
-- On a live system with big tables, create it CONCURRENTLY on each partition first and
-- then attach, so writes are not blocked.

-- Wallet statement ("my last 50 movements") and keyset pagination.
-- Column order matters: equality column first (wallet_id), then the sort columns.
-- INCLUDE makes it a covering index: the query is answered from the index alone (Index Only Scan).
CREATE INDEX transactions_wallet_created_idx
  ON transactions (wallet_id, created_at DESC, id DESC)
  INCLUDE (amount, kind, status);

-- Work queue of pending transactions. A partial index only stores the ~0.5% of rows that are
-- pending, so it is tiny and stays hot in memory.
CREATE INDEX transactions_pending_idx
  ON transactions (created_at)
  WHERE status = 'pending';

-- Case-insensitive search by counterparty. A plain index on counterparty cannot be used for
-- lower(counterparty) = ..., so the index stores the expression itself.
CREATE INDEX transactions_counterparty_lower_idx
  ON transactions (lower(counterparty));
