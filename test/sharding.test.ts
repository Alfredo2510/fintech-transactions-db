import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/db/migrate.js';
import { ShardRouter } from '../src/sharding/shard-router.js';
import { CrossShardTransferError, ShardedWalletService, type WalletRef } from '../src/sharding/sharded-wallets.js';
import { freshDatabase } from './helpers.js';

describe('application-level sharding', () => {
  let router: ShardRouter;
  let service: ShardedWalletService;
  const wallets: (WalletRef & { shard: string; deposited: bigint })[] = [];

  beforeAll(async () => {
    const shards = [];
    for (let i = 0; i < 3; i++) {
      const { url, pool } = await freshDatabase(`fintech_test_shard_${i}`, { migrate: false });
      await migrate(pool);
      await pool.end();
      shards.push({ name: `shard_${i}`, url });
    }
    router = new ShardRouter(shards);
    service = new ShardedWalletService(router);

    for (let i = 0; i < 300; i++) {
      const ownerId = `usr_${i}`;
      const wallet = await service.createWallet(ownerId);
      const deposited = BigInt(1_000 + i);
      await service.deposit({ ownerId, walletId: wallet.publicId }, deposited, `seed-${i}`);
      wallets.push({ ownerId, walletId: wallet.publicId, shard: wallet.shard, deposited });
    }
  }, 120_000);

  afterAll(async () => {
    await router.close();
  });

  it('spreads customers across all shards', async () => {
    const perShard = await router.forEachShard(async (pool) => Number((await pool.query('SELECT count(*) AS n FROM wallets')).rows[0].n));
    expect(perShard.map((s) => s.result).reduce((a, b) => a + b)).toBe(300);
    for (const { result } of perShard) expect(result).toBeGreaterThan(60);
  });

  it('keeps every wallet of a customer on the same shard', async () => {
    const second = await service.createWallet('usr_7');
    expect(second.shard).toBe(wallets[7]!.shard);
    const result = await service.transfer(wallets[7]!, { ownerId: 'usr_7', walletId: second.publicId }, 500n, 'own-wallets');
    expect(result.toBalance).toBe('500');
  });

  it('refuses transfers that would span two shards', async () => {
    const a = wallets[0]!;
    const b = wallets.find((w) => w.shard !== a.shard)!;
    await expect(service.transfer(a, b, 1n, 'cross')).rejects.toBeInstanceOf(CrossShardTransferError);
  });

  it('aggregates balances across shards with scatter-gather', async () => {
    const [mxn] = await service.totalBalances();
    const expected = wallets.reduce((sum, w) => sum + w.deposited, 0n);
    expect(mxn!.total).toBe(expected);
    expect(Object.keys(mxn!.byShard).sort()).toEqual(['shard_0', 'shard_1', 'shard_2']);
  });

  it('computes a correct global top-N from per-shard top-Ns', async () => {
    const top = await service.topWallets(5);
    const expected = [...wallets].sort((a, b) => Number(b.deposited - a.deposited)).slice(0, 5);
    expect(top.map((t) => t.publicId)).toEqual(expected.map((w) => w.walletId));
  });
});
