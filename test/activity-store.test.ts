import { randomBytes } from 'node:crypto';
import { MongoClient, type Db } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ActivityStore, isValidationError, type ActivityEvent } from '../src/nosql/activity-store.js';

const MONGODB_URL = process.env.MONGODB_URL;

// Runs in CI against a real MongoDB service container. Locally: docker compose up mongo,
// then MONGODB_URL=mongodb://localhost:27017 npm test
describe.skipIf(!MONGODB_URL)('ActivityStore (MongoDB)', () => {
  let client: MongoClient;
  let db: Db;
  let store: ActivityStore;
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

  beforeAll(async () => {
    client = await MongoClient.connect(MONGODB_URL!);
    db = client.db(`fintech_test_${randomBytes(4).toString('hex')}`);
    store = new ActivityStore(db);
    await store.init();
    await store.init(); // idempotent: safe on every deploy
  });

  afterAll(async () => {
    await db?.dropDatabase();
    await client?.close();
  });

  it('creates the history, TTL and partial indexes', async () => {
    const indexes = await store.events.listIndexes().toArray();
    const byName = Object.fromEntries(indexes.map((i) => [i.name, i]));
    expect(byName.wallet_history?.key).toEqual({ walletId: 1, occurredAt: -1 });
    expect(byName.retention_ttl?.expireAfterSeconds).toBe(0);
    expect(byName.failed_logins?.partialFilterExpression).toEqual({ type: 'login_failed' });
  });

  it('rejects documents that break the schema', async () => {
    const bad = (doc: object) => store.events.insertOne(doc as never).then(() => null, (e) => e);
    expect(isValidationError(await bad({ walletId: 'w', type: 'hack', occurredAt: new Date(), expiresAt: new Date() }))).toBe(true);
    expect(isValidationError(await bad({ walletId: 'w', type: 'payment', occurredAt: new Date(), expiresAt: new Date(), amount: '12.50' }))).toBe(true);
  });

  it('keeps an embedded feed of the 20 newest events per wallet', async () => {
    for (let i = 0; i < 25; i++) {
      await store.record({ walletId: 'wal_feed', type: 'payment', occurredAt: minutesAgo(100 - i), amount: String(i + 1), geo: { country: 'MX' } });
    }
    await store.record({ walletId: 'wal_feed', type: 'login', occurredAt: minutesAgo(1) });
    const feed = await store.feed('wal_feed');
    expect(feed!.recent).toHaveLength(20);
    expect(feed!.recent[0]!.type).toBe('login'); // newest first
    expect(feed!.recent[1]!.amount).toBe('25');
    expect(feed!.counts).toEqual({ payment: 25, login: 1 });
  });

  it('paginates history newest-first using the index', async () => {
    const page1 = await store.history('wal_feed', 10);
    const page2 = await store.history('wal_feed', 10, page1.at(-1)!.occurredAt);
    expect(page1).toHaveLength(10);
    expect(page2).toHaveLength(10);
    expect(page1.at(-1)!.occurredAt.getTime()).toBeGreaterThan(page2[0]!.occurredAt.getTime());
    expect(JSON.stringify(await store.explainHistory('wal_feed'))).toContain('IXSCAN');
  });

  it('finds wallets with many failed logins from several countries', async () => {
    const failed = (walletId: string, country: string, minutes: number): ActivityEvent => ({
      walletId,
      type: 'login_failed',
      occurredAt: minutesAgo(minutes),
      device: { id: `dev_${minutes}`, os: 'android', ip: '203.0.113.7' },
      geo: { country },
    });
    for (let i = 0; i < 6; i++) await store.record(failed('wal_attacked', i % 2 ? 'US' : 'MX', i + 1));
    for (let i = 0; i < 2; i++) await store.record(failed('wal_typo', 'MX', i + 1));
    await store.record(failed('wal_old', 'BR', 60 * 48)); // outside the window

    const suspicious = await store.suspiciousWallets(minutesAgo(60));
    expect(suspicious).toHaveLength(1);
    expect(suspicious[0]).toMatchObject({ walletId: 'wal_attacked', failures: 6, countries: ['MX', 'US'] });
  });
});
