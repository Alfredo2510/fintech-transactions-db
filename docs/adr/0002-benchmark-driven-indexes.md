# ADR 0002 — Every index must be justified by a measured query

**Status:** accepted

## Context
Indexes speed up reads but slow down every insert and update, use disk and compete for memory.
"Index everything" hurts a write-heavy ledger; "index nothing" makes statements and queues slow.

## Decision
Indexes are added only for a real query, with before/after evidence from `EXPLAIN (ANALYZE, BUFFERS)`
recorded in [`docs/benchmark-report.md`](../benchmark-report.md) (`npm run bench` reproduces it).
The production set (migration `002_indexes.sql`) is:

| Index | Query it serves | Technique |
|---|---|---|
| `(wallet_id, created_at DESC, id DESC) INCLUDE (amount, kind, status)` | statements, keyset pagination, recent activity | composite + covering |
| `(created_at) WHERE status = 'pending'` | pending work queue | partial (≈1% of the size of a full index) |
| `(lower(counterparty))` | case-insensitive search | expression |

Rules followed:
- equality columns first, then range/sort columns;
- `INCLUDE` the few columns hot queries read, to get Index Only Scans;
- partial indexes for small, hot subsets;
- never wrap an indexed column in a function in `WHERE`; rewrite as a range instead;
- paginate with keyset cursors, never deep `OFFSET`.

## Consequences
- Each index has an owner query; unused ones can be found with `pg_stat_user_indexes.idx_scan = 0`.
- The test suite asserts the planner keeps using them (`test/query-plans.test.ts`), so a schema or
  query change that silently breaks an index fails CI.
