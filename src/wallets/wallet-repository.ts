import { randomBytes } from 'node:crypto';
import type pg from 'pg';

export interface Wallet {
  id: bigint;
  publicId: string;
  ownerId: string;
  currency: string;
  balance: bigint;
  status: 'active' | 'frozen' | 'closed';
}

export interface StatementLine {
  id: bigint;
  kind: string;
  status: string;
  amount: bigint;
  currency: string;
  counterparty: string | null;
  reference: string;
  createdAt: Date;
}

/**
 * created_at is kept as an ISO string with MICROseconds. A JS Date only has milliseconds, and a
 * cursor rounded to the millisecond silently skips rows (the test suite caught exactly that).
 */
export interface StatementCursor {
  createdAt: string;
  id: bigint;
}

export class WalletError extends Error {
  constructor(
    readonly code: 'WALLET_NOT_FOUND' | 'WALLET_NOT_ACTIVE' | 'INSUFFICIENT_FUNDS' | 'CURRENCY_MISMATCH' | 'SAME_WALLET',
    message: string,
  ) {
    super(message);
  }
}

export interface TransferResult {
  reference: string;
  replayed: boolean;
  fromBalance: string;
  toBalance: string;
}

const toWallet = (row: Record<string, unknown>): Wallet => ({
  id: row.id as bigint,
  publicId: row.public_id as string,
  ownerId: row.owner_id as string,
  currency: (row.currency as string).trim(),
  balance: row.balance as bigint,
  status: row.status as Wallet['status'],
});

async function inTransaction<T>(pool: pg.Pool, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Money movements with plain SQL and explicit locking (READ COMMITTED + SELECT ... FOR UPDATE).
 *
 * Why this is safe under concurrency:
 *  1. Both wallets are locked with FOR UPDATE before reading balances, so two transfers cannot
 *     both see the same "old" balance (no lost updates, no double spending).
 *  2. Rows are always locked in ascending id order, so A→B and B→A running at the same time
 *     wait for each other instead of deadlocking.
 *  3. The idempotency key is inserted in the same transaction: a retry either sees the committed
 *     key (and gets the stored result) or waits for the first attempt to finish.
 *  4. CHECK (balance >= 0) backs everything up at the database level.
 */
export class WalletRepository {
  constructor(private readonly pool: pg.Pool) {}

  async createWallet(ownerId: string, currency = 'MXN'): Promise<Wallet> {
    const { rows } = await this.pool.query(
      `INSERT INTO wallets (public_id, owner_id, currency) VALUES ($1, $2, $3) RETURNING *`,
      [`wal_${randomBytes(10).toString('hex')}`, ownerId, currency],
    );
    return toWallet(rows[0]!);
  }

  async getWallet(publicId: string): Promise<Wallet> {
    const { rows } = await this.pool.query('SELECT * FROM wallets WHERE public_id = $1', [publicId]);
    if (!rows[0]) throw new WalletError('WALLET_NOT_FOUND', `Wallet ${publicId} not found`);
    return toWallet(rows[0]);
  }

  async deposit(publicId: string, amount: bigint, reference: string, counterparty = 'SPEI'): Promise<{ replayed: boolean; balance: string }> {
    return inTransaction(this.pool, async (client) => {
      const replay = await this.claimReference(client, reference);
      if (replay) return { replayed: true, balance: String(replay.balance) };

      const { rows } = await client.query(
        `UPDATE wallets SET balance = balance + $2, updated_at = now()
          WHERE public_id = $1 AND status = 'active'
          RETURNING id, balance, currency`,
        [publicId, amount],
      );
      const wallet = rows[0];
      if (!wallet) throw new WalletError('WALLET_NOT_FOUND', `Active wallet ${publicId} not found`);
      await client.query(
        `INSERT INTO transactions (wallet_id, kind, status, amount, currency, counterparty, reference)
         VALUES ($1, 'deposit', 'completed', $2, $3, $4, $5)`,
        [wallet.id, amount, wallet.currency, counterparty, reference],
      );
      const balance = String(wallet.balance);
      await this.storeResult(client, reference, { balance });
      return { replayed: false, balance };
    });
  }

  async transfer(input: { from: string; to: string; amount: bigint; reference: string }): Promise<TransferResult> {
    if (input.from === input.to) throw new WalletError('SAME_WALLET', 'Cannot transfer to the same wallet');
    if (input.amount <= 0n) throw new RangeError('amount must be positive');

    return inTransaction(this.pool, async (client) => {
      const replay = await this.claimReference(client, input.reference);
      if (replay) return { ...(replay as Omit<TransferResult, 'replayed'>), replayed: true };

      // Lock both rows in a fixed order (by id) to rule out deadlocks.
      const { rows } = await client.query(
        `SELECT id, public_id, currency, balance, status FROM wallets
          WHERE public_id = ANY($1::text[])
          ORDER BY id
          FOR UPDATE`,
        [[input.from, input.to]],
      );
      const from = rows.find((r) => r.public_id === input.from);
      const to = rows.find((r) => r.public_id === input.to);
      if (!from || !to) throw new WalletError('WALLET_NOT_FOUND', 'One of the wallets does not exist');
      if (from.status !== 'active' || to.status !== 'active') throw new WalletError('WALLET_NOT_ACTIVE', 'Both wallets must be active');
      if (from.currency !== to.currency) throw new WalletError('CURRENCY_MISMATCH', 'Wallets use different currencies');
      if ((from.balance as bigint) < input.amount) throw new WalletError('INSUFFICIENT_FUNDS', 'Not enough balance');

      const updated = await client.query(
        `UPDATE wallets AS w
            SET balance = w.balance + v.delta, updated_at = now()
           FROM (VALUES ($1::bigint, -$3::bigint), ($2::bigint, $3::bigint)) AS v(id, delta)
          WHERE w.id = v.id
          RETURNING w.id, w.balance`,
        [from.id, to.id, input.amount],
      );
      await client.query(
        `INSERT INTO transactions (wallet_id, kind, status, amount, currency, counterparty, reference) VALUES
           ($1, 'transfer_out', 'completed', $3, $4, $6, $5),
           ($2, 'transfer_in',  'completed', $3, $4, $7, $5)`,
        [from.id, to.id, input.amount, from.currency, input.reference, input.to, input.from],
      );

      const balanceOf = (id: bigint) => String(updated.rows.find((r) => r.id === id)!.balance);
      const result = { reference: input.reference, fromBalance: balanceOf(from.id), toBalance: balanceOf(to.id) };
      await this.storeResult(client, input.reference, result);
      return { ...result, replayed: false };
    });
  }

  /**
   * Keyset pagination: "rows older than the last one I saw". Uses the composite index
   * (wallet_id, created_at DESC, id DESC) and costs the same on page 1 and page 1,000,
   * unlike OFFSET, which reads and throws away every skipped row.
   */
  async statement(publicId: string, limit = 50, after?: StatementCursor): Promise<{ lines: StatementLine[]; next: StatementCursor | null }> {
    const wallet = await this.getWallet(publicId);
    const columns = `id, kind, status, amount, currency, counterparty, reference, created_at,
      to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts`;
    const { rows } = after
      ? await this.pool.query(
          `SELECT ${columns} FROM transactions
            WHERE wallet_id = $1 AND (created_at, id) < ($2::timestamptz, $3::bigint)
            ORDER BY created_at DESC, id DESC LIMIT $4`,
          [wallet.id, after.createdAt, after.id, limit],
        )
      : await this.pool.query(
          `SELECT ${columns} FROM transactions WHERE wallet_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`,
          [wallet.id, limit],
        );
    const lines: (StatementLine & { cursorTs: string })[] = rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      status: r.status,
      amount: r.amount,
      currency: r.currency.trim(),
      counterparty: r.counterparty,
      reference: r.reference,
      createdAt: r.created_at,
      cursorTs: r.cursor_ts,
    }));
    const last = lines.at(-1);
    return {
      lines: lines.map(({ cursorTs: _cursor, ...line }) => line),
      next: lines.length === limit && last ? { createdAt: last.cursorTs, id: last.id } : null,
    };
  }

  /** Returns the stored result if this reference was already processed, otherwise claims it. */
  private async claimReference(client: pg.PoolClient, reference: string): Promise<Record<string, unknown> | null> {
    const inserted = await client.query(
      'INSERT INTO idempotency_keys (reference) VALUES ($1) ON CONFLICT (reference) DO NOTHING RETURNING reference',
      [reference],
    );
    if (inserted.rowCount) return null;
    // A concurrent first attempt has committed (the insert above waited for it), so read its result.
    const { rows } = await client.query('SELECT result FROM idempotency_keys WHERE reference = $1', [reference]);
    return (rows[0]?.result as Record<string, unknown>) ?? {};
  }

  private async storeResult(client: pg.PoolClient, reference: string, result: Record<string, unknown>) {
    await client.query('UPDATE idempotency_keys SET result = $2 WHERE reference = $1', [reference, JSON.stringify(result)]);
  }
}
