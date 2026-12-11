import { WalletRepository, type TransferResult, type Wallet } from '../wallets/wallet-repository.js';
import type { ShardRouter } from './shard-router.js';

export class CrossShardTransferError extends Error {
  constructor(
    readonly fromShard: string,
    readonly toShard: string,
  ) {
    super(
      `Transfer spans ${fromShard} and ${toShard}. A single database transaction cannot cover two shards; ` +
        'this needs a saga with compensation or an outbox (see the distributed-systems repo of the series).',
    );
  }
}

export interface WalletRef {
  ownerId: string;
  walletId: string;
}

/** Wallet operations on top of the shard router. */
export class ShardedWalletService {
  constructor(private readonly router: ShardRouter) {}

  private repo(ownerId: string) {
    return new WalletRepository(this.router.poolFor(ownerId));
  }

  async createWallet(ownerId: string, currency = 'MXN'): Promise<Wallet & { shard: string }> {
    const wallet = await this.repo(ownerId).createWallet(ownerId, currency);
    return { ...wallet, shard: this.router.shardFor(ownerId) };
  }

  deposit(ref: WalletRef, amount: bigint, reference: string) {
    return this.repo(ref.ownerId).deposit(ref.walletId, amount, reference);
  }

  /** Same-shard transfers are a normal ACID transaction; cross-shard ones are refused explicitly. */
  async transfer(from: WalletRef, to: WalletRef, amount: bigint, reference: string): Promise<TransferResult> {
    const fromShard = this.router.shardFor(from.ownerId);
    const toShard = this.router.shardFor(to.ownerId);
    if (fromShard !== toShard) throw new CrossShardTransferError(fromShard, toShard);
    return this.repo(from.ownerId).transfer({ from: from.walletId, to: to.walletId, amount, reference });
  }

  /** Scatter-gather aggregate: each shard sums locally, the app adds the partial sums. */
  async totalBalances(): Promise<{ currency: string; total: bigint; wallets: number; byShard: Record<string, bigint> }[]> {
    const partials = await this.router.forEachShard(async (pool) => {
      const { rows } = await pool.query('SELECT currency, sum(balance)::bigint AS total, count(*) AS wallets FROM wallets GROUP BY currency');
      return rows as { currency: string; total: bigint; wallets: bigint }[];
    });
    const merged = new Map<string, { currency: string; total: bigint; wallets: number; byShard: Record<string, bigint> }>();
    for (const { shard, result } of partials) {
      for (const row of result) {
        const currency = row.currency.trim();
        const entry = merged.get(currency) ?? { currency, total: 0n, wallets: 0, byShard: {} };
        entry.total += row.total;
        entry.wallets += Number(row.wallets);
        entry.byShard[shard] = row.total;
        merged.set(currency, entry);
      }
    }
    return [...merged.values()];
  }

  /**
   * Global top-N: ask every shard for its own top N, then merge. Correct because the global
   * top N must be inside the union of the per-shard top Ns.
   */
  async topWallets(limit: number): Promise<{ shard: string; publicId: string; ownerId: string; balance: bigint }[]> {
    const partials = await this.router.forEachShard(async (pool, shard) => {
      const { rows } = await pool.query('SELECT public_id, owner_id, balance FROM wallets ORDER BY balance DESC, public_id LIMIT $1', [limit]);
      return rows.map((r) => ({ shard, publicId: r.public_id as string, ownerId: r.owner_id as string, balance: r.balance as bigint }));
    });
    return partials
      .flatMap((p) => p.result)
      .sort((a, b) => (a.balance === b.balance ? a.publicId.localeCompare(b.publicId) : a.balance > b.balance ? -1 : 1))
      .slice(0, limit);
  }
}
