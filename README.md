# Fintech Transactions DB

[![CI](https://github.com/Alfredo2510/fintech-transactions-db/actions/workflows/ci.yml/badge.svg)](https://github.com/Alfredo2510/fintech-transactions-db/actions/workflows/ci.yml)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169e1)
![MongoDB](https://img.shields.io/badge/MongoDB-8-47a248)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6)
![License](https://img.shields.io/badge/license-MIT-blue)

**The data layer of a digital wallet: PostgreSQL partitioning, indexing and query tuning backed by a reproducible 1M-row benchmark, application-level sharding with consistent hashing, safe concurrent transfers, and MongoDB for activity data.**

> 🇲🇽 [Leer en español](README.es.md)

Project **3 of 11** in my *Fintech Backend* series (one backend skill per repo, same payments domain).
This one covers **databases: SQL, NoSQL, sharding, indexing and query tuning**.

## Results (1,000,000 transactions)

| Query | Technique | Before | After | Speed-up | Pages read |
|---|---|---:|---:|---:|---:|
| Wallet statement, last 50 | composite index | 34.3 ms | 0.13 ms | **266×** | 15,164 → 108 |
| Busy wallet, last 30 days | covering index (`INCLUDE`) | 1.71 ms | 0.72 ms | **2.4×** | 1,516 → 42 |
| Pending work queue | partial index (416 kB vs 39 MB) | 32.6 ms | 0.14 ms | **234×** | 15,150 → 140 |
| Monthly volume report | sargable range → partition pruning | 123 ms | 11.7 ms | **10×** | 15,076 → 1,274 |
| Case-insensitive counterparty search | expression index | 102 ms | 0.26 ms | **391×** | 15,076 → 230 |
| Deep page of a statement | keyset instead of `OFFSET` | 37.4 ms | 0.09 ms | **398×** | 14,685 → 99 |

Full report with plans, index sizes and queries: **[docs/benchmark-report.md](docs/benchmark-report.md)**.
Reproduce it with `npm run bench`.

Sharding: adding a 5th shard to 4 moves **20.7%** of customers with consistent hashing vs **79.9%** with `hash % N`.

## What it demonstrates

| Skill | Where |
|---|---|
| **Schema design** | `BIGINT` money, `CHECK` constraints (no negative balances even with app bugs), FKs, identity keys — [`migrations/001_schema.sql`](migrations/001_schema.sql) |
| **Partitioning** | Monthly range partitions, default partition, idempotent maintenance function, pruning — [ADR 0001](docs/adr/0001-monthly-partitioning.md) |
| **Indexing** | Composite, covering, partial and expression indexes, each justified by a measurement — [ADR 0002](docs/adr/0002-benchmark-driven-indexes.md) |
| **Query tuning** | `EXPLAIN (ANALYZE, BUFFERS)` harness, sargable rewrites, keyset pagination — [`src/bench`](src/bench) |
| **Transactions & concurrency** | `SELECT … FOR UPDATE` in id order, idempotency keys, proven against double spend and deadlocks — [ADR 0005](docs/adr/0005-locking-for-transfers.md) |
| **Sharding** | Consistent hash ring with virtual nodes, shard router, scatter-gather aggregates, global top-N — [ADR 0003](docs/adr/0003-shard-by-customer.md) |
| **NoSQL (MongoDB)** | `$jsonSchema` validation, TTL retention, partial index, embedded feed with `$push/$sort/$slice`, aggregation pipeline — [ADR 0004](docs/adr/0004-postgres-for-money-mongodb-for-activity.md) |
| **Migrations** | Small runner with advisory locks, safe when several instances start at once — [`src/db/migrate.ts`](src/db/migrate.ts) |

## Architecture

```mermaid
flowchart LR
  App[Wallet services] -->|owner_id| Router[ShardRouter<br/>consistent hash ring]
  Router --> S0[(Postgres shard 0)]
  Router --> S1[(Postgres shard 1)]
  Router --> S2[(Postgres shard 2)]
  App -->|reports| SG[Scatter-gather] --> S0 & S1 & S2
  App -->|activity events| M[(MongoDB<br/>wallet_events + wallet_feeds)]
  subgraph "Each shard"
    W[wallets] --- T["transactions<br/>partitioned by month"]
    I[idempotency_keys]
  end
```

## Quick start

```bash
git clone https://github.com/Alfredo2510/fintech-transactions-db.git
cd fintech-transactions-db
npm install
docker compose up -d          # Postgres, 3 Postgres shards, MongoDB
cp .env.example .env

npm run db:migrate            # schema + production indexes
npm run db:seed -- --rows 1000000
npm test                      # 31 tests (Postgres + MongoDB)
npm run bench                 # regenerates docs/benchmark-report.md
npm run shard:demo            # 1,000 customers across 3 shards, scatter-gather, cross-shard guard
npm run shard:rebalance       # modulo vs consistent hashing when adding a shard
npm run mongo:demo            # feed document and fraud aggregation
```

Without Docker, any local Postgres 16 works: set `PG_ADMIN_URL` and `DATABASE_URL`, leave `SHARD_URLS` unset
(three databases on the same server are used) and skip the MongoDB parts.

## Bugs the tests caught (and what they taught)

1. **Keyset pagination silently skipped a row.** JavaScript `Date` keeps milliseconds, Postgres
   `timestamptz` keeps microseconds. A cursor built from a JS `Date` pointed slightly before the real last row,
   so rows in the same millisecond were lost. Fix: the cursor carries the timestamp as an ISO string with
   microseconds. ([`wallet-repository.ts`](src/wallets/wallet-repository.ts))
2. **Concurrent migrations crashed** with a duplicate key on `pg_type`: `CREATE TABLE IF NOT EXISTS` is not safe
   to run in parallel. Fix: a session-level advisory lock around the whole run. ([`migrate.ts`](src/db/migrate.ts))

## Project structure

```
migrations/      001 schema + partitions, 002 production indexes
src/
  db/            pool (BIGINT → bigint), migration runner, database helpers
  wallets/       deposits, transfers with row locks, keyset statements
  seed/          server-side data generator (generate_series, skewed activity)
  bench/         EXPLAIN harness, benchmark cases, markdown report
  sharding/      hash ring, shard router, sharded wallet service
  nosql/         MongoDB activity store
scripts/         migrate, seed, bench, shard demo, rebalance analysis, Mongo demo
test/            vitest suites, one database per file
docs/            benchmark report and ADRs
```

## The Fintech Backend series

| # | Skill | Repo |
|---|---|---|
| 1 | API design (REST / gRPC) | [fintech-ledger-api](https://github.com/Alfredo2510/fintech-ledger-api) |
| 2 | Authentication & authorization | [fintech-auth-service](https://github.com/Alfredo2510/fintech-auth-service) |
| 3 | Databases (SQL, NoSQL, sharding, indexing) | **fintech-transactions-db** (this repo) |
| 4–11 | Caching, events, concurrency, distributed systems, security, observability, cloud, AI | coming soon |

## License

MIT
