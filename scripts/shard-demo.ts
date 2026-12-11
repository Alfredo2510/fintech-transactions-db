// npm run shard:demo — creates customers on 3 shards and runs single-shard and scatter-gather operations.
import '../src/env.js';
import { randomBytes } from 'node:crypto';
import { createPool, ensureDatabase } from '../src/db/pool.js';
import { migrate } from '../src/db/migrate.js';
import { ShardRouter, shardsFromEnv } from '../src/sharding/shard-router.js';
import { CrossShardTransferError, ShardedWalletService, type WalletRef } from '../src/sharding/sharded-wallets.js';

const shards = shardsFromEnv();
for (const shard of shards) {
  await ensureDatabase(shard.url);
  const pool = createPool(shard.url, 1);
  await migrate(pool);
  await pool.end();
}

const router = new ShardRouter(shards);
const service = new ShardedWalletService(router);
const run = randomBytes(3).toString('hex');
const refs: (WalletRef & { shard: string })[] = [];
try {
  for (let i = 0; i < 1_000; i++) {
    const ownerId = `usr_${run}_${i}`;
    const wallet = await service.createWallet(ownerId);
    await service.deposit({ ownerId, walletId: wallet.publicId }, BigInt(10_000 + i * 7), `demo-${run}-${i}`);
    refs.push({ ownerId, walletId: wallet.publicId, shard: wallet.shard });
  }
  const perShard: Record<string, number> = {};
  for (const r of refs) perShard[r.shard] = (perShard[r.shard] ?? 0) + 1;
  console.log('Customers per shard:', perShard);
  console.log('Total balances (scatter-gather):', await service.totalBalances());
  console.log('Top 3 wallets across shards:', await service.topWallets(3));

  const a = refs[0]!;
  const b = refs.find((r) => r.shard !== a.shard)!;
  await service.transfer(a, b, 100n, `x-${run}`).catch((e) => {
    if (e instanceof CrossShardTransferError) console.log(`Cross-shard transfer refused: ${e.fromShard} → ${e.toShard}`);
    else throw e;
  });
} finally {
  await router.close();
}
