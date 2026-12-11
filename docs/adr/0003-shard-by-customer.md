# ADR 0003 — Shard by customer with consistent hashing

**Status:** accepted

## Context
One Postgres server eventually runs out of write throughput or storage. Sharding splits the data
across several independent servers, but picking the wrong key turns everyday queries into
cross-server operations.

## Decision
- **Shard key: `owner_id`** (the customer). Everything a customer does (their wallets, statements,
  transfers between their own wallets) stays on one shard and keeps full ACID transactions.
- **Routing: consistent hashing with 160 virtual nodes** (`src/sharding/hash-ring.ts`). Adding a 5th
  shard to 4 moves 20.7% of customers (theoretical minimum: 20%), versus 79.9% with `hash % N`
  (`npm run shard:rebalance`).
- **Global reads use scatter-gather**: totals are summed per shard and added in the app; a global
  top-N merges each shard's top-N.
- **Cross-shard transfers are refused explicitly** (`CrossShardTransferError`). One database
  transaction cannot span two servers; doing it safely needs a saga with compensations or a
  transactional outbox, which is the topic of the distributed-systems repo in this series.

## Alternatives considered
- **Citus** (distributed Postgres): handles routing and distributed queries for you; a good choice in
  production, but it hides the mechanics this repo is meant to show.
- **Range sharding by id**: simple, but new customers all land on the newest shard (hot spot).
- **A directory service** (lookup table customer → shard): most flexible for moving customers, at the cost
  of one more lookup and one more component to keep available.

## Consequences
- Rebalancing still means copying the moved customers' rows to their new shard before switching
  the ring (dual reads or a short per-customer write freeze).
- Unique constraints are per shard; global identifiers must be generated without coordination
  (random/ULID ids, as done here).
