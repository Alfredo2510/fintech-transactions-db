import type pg from 'pg';

export interface SeedOptions {
  wallets: number;
  transactions: number;
  /** Rows per INSERT statement; keeps each statement and its WAL burst bounded. */
  batchSize?: number;
  onProgress?: (inserted: number) => void;
}

/**
 * Generates realistic-looking data entirely inside Postgres (generate_series), which is
 * orders of magnitude faster than sending rows from Node:
 *   - activity is skewed: wallet_id = 1 + floor(W * random()^3), so a few wallets are very busy
 *     (like real merchants) and most are quiet. That skew is what makes index choice matter.
 *   - ~98.5% completed, ~0.5% pending, ~1% failed
 *   - timestamps spread over the last 365 days
 */
export async function seed(pool: pg.Pool, options: SeedOptions): Promise<void> {
  const batchSize = options.batchSize ?? 250_000;

  const { rows } = await pool.query<{ first: bigint }>(
    `WITH inserted AS (
       INSERT INTO wallets (public_id, owner_id, currency, balance, created_at)
       SELECT 'wal_seed_' || g, 'usr_' || g, 'MXN', (random() * 10000000)::bigint, now() - INTERVAL '400 days'
         FROM generate_series(1, $1::int) AS g
       RETURNING id
     )
     SELECT min(id) AS first FROM inserted`,
    [options.wallets],
  );
  const firstWalletId = rows[0]!.first;

  for (let done = 0; done < options.transactions; done += batchSize) {
    const count = Math.min(batchSize, options.transactions - done);
    await pool.query(
      `INSERT INTO transactions (wallet_id, kind, status, amount, currency, counterparty, reference, created_at)
       SELECT
         $1::bigint + floor($2::int * power(random(), 3))::bigint,
         (ARRAY['deposit', 'withdrawal', 'transfer_in', 'transfer_out', 'fee'])[1 + floor(random() * 5)::int],
         CASE WHEN r < 0.985 THEN 'completed' WHEN r < 0.99 THEN 'pending' ELSE 'failed' END,
         1 + floor(random() * 2000000)::bigint,
         'MXN',
         'Merchant-' || floor(random() * 5000)::int,
         'ref_seed_' || ($3::bigint + g),
         now() - random() * INTERVAL '365 days'
       FROM (SELECT g, random() AS r FROM generate_series(1, $4::int) AS g) AS s`,
      [firstWalletId, options.wallets, done, count],
    );
    options.onProgress?.(done + count);
  }

  // Fresh statistics for the planner and a visibility map so index-only scans can skip the heap.
  await pool.query('VACUUM (ANALYZE) wallets');
  await pool.query('VACUUM (ANALYZE) transactions');
}
