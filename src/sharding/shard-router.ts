import type pg from 'pg';
import { createPool } from '../db/pool.js';
import { HashRing } from './hash-ring.js';

export interface ShardConfig {
  name: string;
  url: string;
}

/**
 * Routes each owner (customer) to one Postgres shard.
 *
 * Shard key = owner_id: every wallet and transaction of a customer lives on the same shard, so
 * the queries a customer makes (balances, statements, transfers between their own wallets) never
 * leave one database. Reports that need everyone use scatter-gather across all shards.
 */
export class ShardRouter {
  private readonly ring: HashRing;
  private readonly pools = new Map<string, pg.Pool>();

  constructor(shards: ShardConfig[], poolSize = 5) {
    if (shards.length === 0) throw new Error('At least one shard is required');
    this.ring = new HashRing(shards.map((s) => s.name));
    for (const shard of shards) this.pools.set(shard.name, createPool(shard.url, poolSize));
  }

  get shardNames(): string[] {
    return [...this.pools.keys()];
  }

  shardFor(ownerId: string): string {
    return this.ring.get(ownerId);
  }

  poolFor(ownerId: string): pg.Pool {
    return this.pools.get(this.shardFor(ownerId))!;
  }

  pool(shard: string): pg.Pool {
    const pool = this.pools.get(shard);
    if (!pool) throw new Error(`Unknown shard ${shard}`);
    return pool;
  }

  /** Scatter-gather: run the same work on every shard in parallel and collect the results. */
  async forEachShard<T>(work: (pool: pg.Pool, shard: string) => Promise<T>): Promise<{ shard: string; result: T }[]> {
    return Promise.all(this.shardNames.map(async (shard) => ({ shard, result: await work(this.pools.get(shard)!, shard) })));
  }

  async close(): Promise<void> {
    await Promise.all([...this.pools.values()].map((p) => p.end()));
  }
}

export function shardsFromEnv(env: NodeJS.ProcessEnv = process.env): ShardConfig[] {
  const urls = env.SHARD_URLS?.split(',').map((u) => u.trim()).filter(Boolean) ?? [
    'postgres://postgres:postgres@localhost:5432/fintech_shard_0',
    'postgres://postgres:postgres@localhost:5432/fintech_shard_1',
    'postgres://postgres:postgres@localhost:5432/fintech_shard_2',
  ];
  return urls.map((url, i) => ({ name: `shard_${i}`, url }));
}
