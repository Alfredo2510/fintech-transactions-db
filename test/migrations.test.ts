import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { migrate } from '../src/db/migrate.js';
import { freshDatabase } from './helpers.js';

describe('migrations and schema', () => {
  let pool: pg.Pool;

  beforeAll(async () => {
    ({ pool } = await freshDatabase('fintech_test_migrations', { migrate: false }));
  });
  afterAll(async () => {
    await pool.end();
  });

  it('applies every migration once, even when several instances start at the same time', async () => {
    const results = await Promise.all([migrate(pool), migrate(pool), migrate(pool)]);
    expect(results.flat().sort()).toEqual(['001_schema.sql', '002_indexes.sql']);
    expect(await migrate(pool)).toEqual([]);
  });

  it('creates monthly partitions plus a default partition', async () => {
    const { rows } = await pool.query(`SELECT relid::text AS name FROM pg_partition_tree('transactions') WHERE isleaf ORDER BY 1`);
    const names = rows.map((r) => r.name);
    expect(names).toContain('transactions_default');
    expect(names.filter((n) => /^transactions_\d{4}_\d{2}$/.test(n)).length).toBe(16);
  });

  it('partition maintenance is idempotent and can create future months', async () => {
    const again = await pool.query(`SELECT ensure_monthly_partitions((date_trunc('month', now()) - INTERVAL '12 months')::date, 16) AS n`);
    expect(again.rows[0].n).toBe(0);
    const future = await pool.query(`SELECT ensure_monthly_partitions((date_trunc('month', now()) + INTERVAL '16 months')::date, 2) AS n`);
    expect(future.rows[0].n).toBe(2);
  });

  it('routes rows to the right partition, and unknown dates to the default one', async () => {
    const { rows } = await pool.query(
      `INSERT INTO wallets (public_id, owner_id, currency) VALUES ('wal_mig', 'usr_mig', 'MXN') RETURNING id`,
    );
    const walletId = rows[0].id;
    await pool.query(
      `INSERT INTO transactions (wallet_id, kind, status, amount, currency, reference, created_at) VALUES
         ($1, 'deposit', 'completed', 100, 'MXN', 'r1', now()),
         ($1, 'deposit', 'completed', 100, 'MXN', 'r2', '1999-01-01')`,
      [walletId],
    );
    const placed = await pool.query(`SELECT tableoid::regclass::text AS partition, reference FROM transactions ORDER BY reference`);
    expect(placed.rows[0].partition).toMatch(/^transactions_\d{4}_\d{2}$/);
    expect(placed.rows[1].partition).toBe('transactions_default');
  });

  it('enforces money rules in the database itself', async () => {
    const violation = (sql: string) => pool.query(sql).then(() => null, (e: { code: string }) => e.code);
    expect(await violation(`UPDATE wallets SET balance = -1 WHERE public_id = 'wal_mig'`)).toBe('23514'); // check_violation
    expect(await violation(`INSERT INTO wallets (public_id, owner_id, currency) VALUES ('wal_x', 'u', 'mxn')`)).toBe('23514');
    expect(
      await violation(
        `INSERT INTO transactions (wallet_id, kind, status, amount, currency, reference) SELECT id, 'deposit', 'completed', 0, 'MXN', 'r0' FROM wallets LIMIT 1`,
      ),
    ).toBe('23514');
    expect(
      await violation(`INSERT INTO transactions (wallet_id, kind, status, amount, currency, reference) VALUES (999999, 'deposit', 'completed', 1, 'MXN', 'r')`),
    ).toBe('23503'); // foreign_key_violation
  });
});
