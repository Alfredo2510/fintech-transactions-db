import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { WalletError, WalletRepository, type StatementCursor } from '../src/wallets/wallet-repository.js';
import { freshDatabase } from './helpers.js';

describe('WalletRepository (transactions, locking, idempotency)', () => {
  let pool: pg.Pool;
  let repo: WalletRepository;
  let seq = 0;
  const ref = (label: string) => `${label}-${++seq}`;

  beforeAll(async () => {
    ({ pool } = await freshDatabase('fintech_test_wallets'));
    repo = new WalletRepository(pool);
  });
  afterAll(async () => {
    await pool.end();
  });

  const funded = async (amount: bigint) => {
    const wallet = await repo.createWallet(`usr_${++seq}`);
    if (amount > 0n) await repo.deposit(wallet.publicId, amount, ref('fund'));
    return wallet.publicId;
  };
  const balance = async (publicId: string) => (await repo.getWallet(publicId)).balance;

  it('deposits are idempotent by reference', async () => {
    const wallet = await funded(0n);
    const first = await repo.deposit(wallet, 5000n, 'dep-unique-1');
    const retry = await repo.deposit(wallet, 5000n, 'dep-unique-1');
    expect(first).toEqual({ replayed: false, balance: '5000' });
    expect(retry).toEqual({ replayed: true, balance: '5000' });
    expect(await balance(wallet)).toBe(5000n);
  });

  it('transfers atomically and records both sides', async () => {
    const a = await funded(10_000n);
    const b = await funded(0n);
    const result = await repo.transfer({ from: a, to: b, amount: 2_500n, reference: 'trf-1' });
    expect(result).toMatchObject({ replayed: false, fromBalance: '7500', toBalance: '2500' });
    const { rows } = await pool.query(`SELECT kind, amount FROM transactions WHERE reference = 'trf-1' ORDER BY kind`);
    expect(rows).toEqual([
      { kind: 'transfer_in', amount: 2500n },
      { kind: 'transfer_out', amount: 2500n },
    ]);
    expect(await repo.transfer({ from: a, to: b, amount: 2_500n, reference: 'trf-1' })).toMatchObject({ replayed: true });
    expect(await balance(a)).toBe(7_500n);
  });

  it('rejects overdrafts and leaves both balances untouched', async () => {
    const a = await funded(1_000n);
    const b = await funded(0n);
    await expect(repo.transfer({ from: a, to: b, amount: 1_001n, reference: ref('od') })).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    expect([await balance(a), await balance(b)]).toEqual([1_000n, 0n]);
    // The failed attempt released its reference, so it can be retried later.
    const { rowCount } = await pool.query(`SELECT 1 FROM idempotency_keys WHERE reference LIKE 'od-%'`);
    expect(rowCount).toBe(0);
  });

  it('never double-spends under concurrent withdrawals', async () => {
    const source = await funded(1_000n);
    const sink = await funded(0n);
    const attempts = await Promise.allSettled(
      Array.from({ length: 10 }, () => repo.transfer({ from: source, to: sink, amount: 300n, reference: ref('race') })),
    );
    const ok = attempts.filter((a) => a.status === 'fulfilled');
    const rejected = attempts.filter((a) => a.status === 'rejected') as PromiseRejectedResult[];
    expect(ok).toHaveLength(3);
    expect(rejected.every((r) => r.reason instanceof WalletError && r.reason.code === 'INSUFFICIENT_FUNDS')).toBe(true);
    expect([await balance(source), await balance(sink)]).toEqual([100n, 900n]);
  });

  it('does not deadlock when transfers go both ways at the same time', async () => {
    const a = await funded(100_000n);
    const b = await funded(100_000n);
    const transfers = Array.from({ length: 40 }, (_, i) =>
      i % 2 === 0
        ? repo.transfer({ from: a, to: b, amount: 1_000n, reference: ref('ab') })
        : repo.transfer({ from: b, to: a, amount: 1_000n, reference: ref('ba') }),
    );
    await expect(Promise.all(transfers)).resolves.toHaveLength(40);
    expect([await balance(a), await balance(b)]).toEqual([100_000n, 100_000n]);
  });

  it('processes a retried transfer exactly once even when retries race each other', async () => {
    const a = await funded(10_000n);
    const b = await funded(0n);
    const results = await Promise.all(Array.from({ length: 6 }, () => repo.transfer({ from: a, to: b, amount: 1_000n, reference: 'same-ref' })));
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(await balance(b)).toBe(1_000n);
  });

  it('paginates a statement with keyset cursors in a stable order', async () => {
    const wallet = await funded(0n);
    for (let i = 0; i < 120; i++) await repo.deposit(wallet, BigInt(i + 1), ref('stmt'));
    const seen: bigint[] = [];
    let cursor: StatementCursor | null | undefined;
    do {
      const page = await repo.statement(wallet, 50, cursor ?? undefined);
      seen.push(...page.lines.map((l) => l.amount));
      cursor = page.next;
    } while (cursor);
    expect(seen).toHaveLength(120);
    expect(seen[0]).toBe(120n); // newest first
    expect(new Set(seen).size).toBe(120);
  });
});
