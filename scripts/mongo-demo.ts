// npm run mongo:demo — needs MongoDB (docker compose up -d mongo).
import '../src/env.js';
import { MongoClient } from 'mongodb';
import { ActivityStore } from '../src/nosql/activity-store.js';

const client = await MongoClient.connect(process.env.MONGODB_URL ?? 'mongodb://localhost:27017');
try {
  const store = new ActivityStore(client.db('fintech'));
  await store.init();
  const now = Date.now();
  await store.record({ walletId: 'wal_demo', type: 'login', occurredAt: new Date(now - 60_000), geo: { country: 'MX', city: 'CDMX' } });
  await store.record({ walletId: 'wal_demo', type: 'payment', occurredAt: new Date(now - 30_000), amount: '25000' });
  for (let i = 0; i < 6; i++) {
    await store.record({ walletId: 'wal_target', type: 'login_failed', occurredAt: new Date(now - i * 1000), geo: { country: i % 2 ? 'US' : 'MX' } });
  }
  console.log('Feed (one read):', JSON.stringify(await store.feed('wal_demo'), null, 2));
  console.log('Suspicious wallets (last hour):', await store.suspiciousWallets(new Date(now - 3_600_000)));
} finally {
  await client.close();
}
