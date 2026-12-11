# ADR 0001 — Partition transactions by month

**Status:** accepted

## Context
A wallet platform writes transactions forever. Most reads are recent (statements, pending queue),
reports work per month, and regulation requires keeping years of history that is rarely read.

## Decision
`transactions` is `PARTITION BY RANGE (created_at)` with one partition per month plus a `DEFAULT`
partition. `ensure_monthly_partitions(first_month, months)` creates missing partitions and is safe to
re-run; a scheduled job (or `pg_partman`) keeps the next months created in advance.

## Consequences
- **Partition pruning**: a query with a range on `created_at` scans one month instead of all of them
  (10× faster and 12× fewer pages in the [benchmark](../benchmark-report.md#monthly-report)).
- **Cheap retention**: archiving a month is `ALTER TABLE ... DETACH PARTITION`, not a multi-hour `DELETE`.
- **Smaller indexes per partition**, which stay in memory more easily.
- **Trade-offs**:
  - every unique constraint must include `created_at`, so global uniqueness of `reference`
    lives in a separate `idempotency_keys` table;
  - queries that do not filter by date (e.g. "last 50 movements of a wallet") touch every partition.
    With the right index each partition answers in a few pages and a Merge Append combines them,
    so this stays fast, but it is something to watch as the number of partitions grows;
  - rows landing in `transactions_default` mean maintenance is late, and they block creating that month's partition. Alert on it.
