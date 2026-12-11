# ADR 0004 — PostgreSQL for money, MongoDB for activity data

**Status:** accepted

## Context
Balances and transfers need transactions, constraints and exact arithmetic. Security and activity events
(logins, devices, geo, risk signals) are high-volume, have different fields per event type, are read
per wallet in time order, and should expire after a retention period.

## Decision
- **PostgreSQL is the source of truth for money**: `BIGINT` minor units, `CHECK (balance >= 0)`,
  foreign keys, row locks, idempotency keys.
- **MongoDB stores activity events** (`src/nosql/activity-store.ts`):
  - flexible documents, but still validated with `$jsonSchema` (bad documents are rejected);
  - index `{ walletId: 1, occurredAt: -1 }` for history (verified to be an `IXSCAN`);
  - **TTL index** on `expiresAt`: retention without a cleanup job;
  - **partial index** on failed logins for the fraud report;
  - a denormalized **feed document per wallet** with the 20 newest events embedded (`$push` + `$sort` + `$slice`),
    so the app's home screen is a single document read;
  - an aggregation pipeline that flags wallets with many failed logins from several countries.

## Consequences
- Two databases to operate, back up and monitor.
- No transaction spans both stores: an event can be recorded even if the money movement later fails.
  Events are therefore informational; anything that must be consistent with balances stays in Postgres
  (or is published from Postgres through an outbox, covered in the event-driven repo of the series).
