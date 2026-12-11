import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { explainPlan } from '../src/bench/explain.js';
import { renderReport, runBenchmark } from '../src/bench/run.js';
import { seed } from '../src/seed/seed.js';
import { freshDatabase } from './helpers.js';

/** Asserts on the plans the optimizer picks with the production indexes (migration 002). */
describe('query plans with production indexes', () => {
  let pool: pg.Pool;
  let hotWallet: bigint;

  beforeAll(async () => {
    ({ pool } = await freshDatabase('fintech_test_plans'));
    await seed(pool, { wallets: 3_000, transactions: 150_000 });
    hotWallet = (await pool.query('SELECT min(id) AS id FROM wallets')).rows[0].id;
  }, 120_000);
  afterAll(async () => {
    await pool.end();
  });

  it('serves the wallet statement from the covering index, without a sort or a seq scan', async () => {
    const plan = await explainPlan(
      pool,
      'SELECT id, amount, kind, created_at FROM transactions WHERE wallet_id = $1 ORDER BY created_at DESC, id DESC LIMIT 50',
      [hotWallet],
    );
    expect(plan.nodeTypes).not.toContain('Seq Scan');
    expect(plan.nodeTypes).not.toContain('Sort');
    expect(plan.nodeTypes.some((t) => t === 'Index Only Scan' || t === 'Index Scan')).toBe(true);
  });

  it('uses the partial index for the pending queue', async () => {
    const plan = await explainPlan(pool, `SELECT id FROM transactions WHERE status = 'pending' ORDER BY created_at LIMIT 100`);
    expect(plan.nodeTypes).not.toContain('Seq Scan');
    expect(plan.indexes.every((name) => name.includes('created_at'))).toBe(true);
  });

  it('prunes partitions for a range predicate but not for a function on the column', async () => {
    const pruned = await explainPlan(
      pool,
      `SELECT sum(amount) FROM transactions WHERE created_at >= date_trunc('month', now()) - INTERVAL '2 months'
          AND created_at < date_trunc('month', now()) - INTERVAL '1 month'`,
    );
    const notPruned = await explainPlan(
      pool,
      `SELECT sum(amount) FROM transactions WHERE to_char(created_at, 'YYYY-MM') = to_char(now() - INTERVAL '2 months', 'YYYY-MM')`,
    );
    // EXPLAIN without ANALYZE shows every partition when pruning happens at execution time,
    // so compare with the number of partitions that exist.
    const total = Number((await pool.query(`SELECT count(*) AS n FROM pg_partition_tree('transactions') WHERE isleaf`)).rows[0].n);
    expect(notPruned.partitionsScanned).toBe(total);
    expect(pruned.partitionsScanned).toBeLessThan(total);
  });

  it('uses the expression index for case-insensitive search', async () => {
    const plan = await explainPlan(pool, 'SELECT count(*) FROM transactions WHERE lower(counterparty) = $1', ['merchant-7']);
    // Every populated month uses its copy of the expression index. (Empty partitions, like the
    // default and future months, may still show a trivial Seq Scan.)
    expect(plan.indexes.filter((name) => name.includes('lower')).length).toBeGreaterThanOrEqual(12);
  });
});

/** The benchmark itself, on a database WITHOUT the production indexes (it adds them case by case). */
describe('benchmark harness', () => {
  let pool: pg.Pool;

  beforeAll(async () => {
    ({ pool } = await freshDatabase('fintech_test_bench', { migrate: '001_schema.sql' }));
    await seed(pool, { wallets: 3_000, transactions: 120_000 });
  }, 120_000);
  afterAll(async () => {
    await pool.end();
  });

  it('runs every case, and each technique touches fewer pages than the baseline', async () => {
    const results = await runBenchmark(pool, { runs: 1 });
    expect(results.map((r) => r.id)).toEqual(['statement', 'covering', 'pending', 'monthly-report', 'counterparty', 'deep-page']);
    for (const r of results) {
      expect(r.after.sharedBuffers, r.id).toBeLessThanOrEqual(r.before.sharedBuffers);
      if (r.id !== 'covering') expect(r.speedup, r.id).toBeGreaterThan(2);
    }
    expect(results.find((r) => r.id === 'covering')!.after.nodeTypes).toContain('Index Only Scan');
    expect(results.find((r) => r.id === 'monthly-report')!.after.partitionsScanned).toBe(1);

    const report = renderReport(results, {
      rows: 120_000,
      wallets: 3_000,
      tableSize: '-',
      partitions: 17,
      postgres: '16',
      machine: 'test',
      runs: 1,
      date: '2026-01-01',
    });
    expect(report).toContain('| Case | Technique |');
  }, 120_000);
});
