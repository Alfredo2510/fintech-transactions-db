# ADR 0005 — Pessimistic row locks in a fixed order for transfers

**Status:** accepted

## Context
Two concurrent withdrawals from the same wallet can both read the old balance and both succeed
(double spend). Two transfers in opposite directions can deadlock.

## Decision
- Isolation level `READ COMMITTED` (Postgres default) plus `SELECT ... FOR UPDATE` on both wallets
  before checking the balance.
- Lock rows **ordered by id**, so A→B and B→A wait for each other instead of deadlocking.
- Insert the idempotency key in the same transaction; a retry with the same reference waits for the
  first attempt and then returns its stored result.
- `CHECK (balance >= 0)` as a safety net.

## Alternatives considered
- `SERIALIZABLE` isolation: also correct, but conflicting transactions fail with serialization errors
  that the app must retry; under contention on hot wallets (merchants) that means many retries.
- Optimistic locking with a version column: good for rarely-conflicting edits (profiles),
  wasteful for hot balances.
- A single `UPDATE wallets SET balance = balance - $x WHERE id = $1 AND balance >= $x`: atomic and fast for one
  wallet, but a transfer also needs the second wallet and the ledger rows in the same unit of work.

## Evidence
`test/wallet-repository.test.ts`: 10 concurrent withdrawals of 300 from a balance of 1,000 → exactly 3 succeed;
40 concurrent transfers in both directions → no deadlock, balances conserved; 6 racing retries with one
reference → money moves once.
