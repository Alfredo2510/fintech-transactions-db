import type pg from 'pg';

export interface Variant {
  label: string;
  sql: string;
  /** Which of the case params this query uses, by position (default: all of them). */
  pick?: number[];
  /** Statements to run before measuring (create / drop indexes...). */
  setup?: string[];
}

export interface BenchCase {
  id: string;
  title: string;
  topic: 'composite index' | 'covering index' | 'partial index' | 'sargable predicate' | 'expression index' | 'keyset pagination';
  lesson: string;
  params: (pool: pg.Pool) => Promise<unknown[]>;
  before: Variant;
  after: Variant;
  /** Index whose size is reported after the change. */
  indexName?: string;
  /** An alternative index to build only to compare its size with indexName. */
  sizeComparison?: { label: string; ddl: string; indexName: string };
}

/** The busiest wallet: with the skewed seed it holds ~4-5% of all rows. */
const hotWallet = async (pool: pg.Pool) => {
  const { rows } = await pool.query('SELECT min(id) AS id FROM wallets');
  return rows[0].id as bigint;
};

const STATEMENT_INDEX = `CREATE INDEX IF NOT EXISTS lab_wallet_created_idx ON transactions (wallet_id, created_at DESC, id DESC)`;
const COVERING_INDEX = `CREATE INDEX IF NOT EXISTS lab_wallet_created_covering_idx ON transactions (wallet_id, created_at DESC, id DESC) INCLUDE (amount, kind, status)`;

export const LAB_INDEXES = [
  'lab_wallet_created_idx',
  'lab_wallet_created_covering_idx',
  'lab_pending_idx',
  'lab_status_created_idx',
  'lab_counterparty_lower_idx',
];

export const cases: BenchCase[] = [
  {
    id: 'statement',
    title: 'Wallet statement: last 50 movements',
    topic: 'composite index',
    lesson:
      'Without an index Postgres reads every partition and sorts all rows of the wallet. ' +
      'A composite index on (wallet_id, created_at DESC, id DESC) returns rows already in order, so it stops after 50.',
    params: async (pool) => [await hotWallet(pool)],
    before: {
      label: 'no index',
      sql: 'SELECT id, amount, kind, created_at FROM transactions WHERE wallet_id = $1 ORDER BY created_at DESC, id DESC LIMIT 50',
    },
    after: {
      label: 'composite index',
      sql: 'SELECT id, amount, kind, created_at FROM transactions WHERE wallet_id = $1 ORDER BY created_at DESC, id DESC LIMIT 50',
      setup: [STATEMENT_INDEX],
    },
    indexName: 'lab_wallet_created_idx',
  },
  {
    id: 'covering',
    title: 'Last 30 days of a busy wallet (amount and kind only)',
    topic: 'covering index',
    lesson:
      'With a plain index, every matching entry still needs a visit to the table (heap) to read amount and kind. ' +
      'INCLUDE (amount, kind, status) stores those columns in the index, giving an Index Only Scan with zero heap fetches.',
    params: async (pool) => [await hotWallet(pool)],
    before: {
      label: 'plain composite index',
      sql: `SELECT created_at, amount, kind FROM transactions WHERE wallet_id = $1 AND created_at >= now() - INTERVAL '30 days'`,
      setup: [STATEMENT_INDEX],
    },
    after: {
      label: 'covering index (INCLUDE)',
      sql: `SELECT created_at, amount, kind FROM transactions WHERE wallet_id = $1 AND created_at >= now() - INTERVAL '30 days'`,
      setup: ['DROP INDEX IF EXISTS lab_wallet_created_idx', COVERING_INDEX, 'VACUUM (ANALYZE) transactions'],
    },
    indexName: 'lab_wallet_created_covering_idx',
  },
  {
    id: 'pending',
    title: 'Work queue: oldest 100 pending transactions',
    topic: 'partial index',
    lesson:
      'Only ~0.5% of rows are pending. A full index on (status, created_at) would also store the 99.5% that never get queried here. ' +
      'A partial index WHERE status = \'pending\' answers the query and is a fraction of the size.',
    params: async () => [],
    before: {
      label: 'no index',
      sql: `SELECT id, wallet_id, amount FROM transactions WHERE status = 'pending' ORDER BY created_at LIMIT 100`,
    },
    after: {
      label: 'partial index',
      sql: `SELECT id, wallet_id, amount FROM transactions WHERE status = 'pending' ORDER BY created_at LIMIT 100`,
      setup: [`CREATE INDEX IF NOT EXISTS lab_pending_idx ON transactions (created_at) WHERE status = 'pending'`],
    },
    indexName: 'lab_pending_idx',
    sizeComparison: {
      label: 'full index on (status, created_at)',
      ddl: 'CREATE INDEX IF NOT EXISTS lab_status_created_idx ON transactions (status, created_at)',
      indexName: 'lab_status_created_idx',
    },
  },
  {
    id: 'monthly-report',
    title: 'Monthly volume report',
    topic: 'sargable predicate',
    lesson:
      'Wrapping the column in a function (to_char(created_at, ...)) hides it from the planner: no partition pruning, every month is scanned. ' +
      'Rewriting it as a range on the raw column lets Postgres skip every partition except one.',
    params: async (pool) => {
      const { rows } = await pool.query(`
        SELECT to_char(m, 'YYYY-MM') AS month, m AS month_start, m + INTERVAL '1 month' AS next_month
          FROM (SELECT date_trunc('month', now()) - INTERVAL '2 months' AS m) AS t`);
      return [rows[0].month, rows[0].month_start, rows[0].next_month];
    },
    before: {
      label: 'function on column',
      sql: `SELECT count(*), sum(amount) FROM transactions WHERE to_char(created_at, 'YYYY-MM') = $1 AND status = 'completed'`,
      pick: [0],
    },
    after: {
      label: 'range predicate',
      sql: `SELECT count(*), sum(amount) FROM transactions
             WHERE created_at >= $1 AND created_at < $2 AND status = 'completed'`,
      pick: [1, 2],
    },
  },
  {
    id: 'counterparty',
    title: 'Case-insensitive search by counterparty',
    topic: 'expression index',
    lesson:
      'lower(counterparty) = $1 cannot use a normal index on counterparty. An index on the expression lower(counterparty) can.',
    params: async () => ['merchant-42'],
    before: {
      label: 'no usable index',
      sql: 'SELECT count(*) FROM transactions WHERE lower(counterparty) = $1',
    },
    after: {
      label: 'expression index',
      sql: 'SELECT count(*) FROM transactions WHERE lower(counterparty) = $1',
      setup: ['CREATE INDEX IF NOT EXISTS lab_counterparty_lower_idx ON transactions (lower(counterparty))', 'ANALYZE transactions'],
    },
    indexName: 'lab_counterparty_lower_idx',
  },
  {
    id: 'deep-page',
    title: 'Deep page of a busy wallet statement',
    topic: 'keyset pagination',
    lesson:
      'OFFSET N makes Postgres read and throw away N rows on every request, so deep pages get slower and slower. ' +
      'Keyset pagination (WHERE (created_at, id) < last row seen) jumps straight to the right spot in the index.',
    params: async (pool) => {
      await pool.query(STATEMENT_INDEX);
      const wallet = await hotWallet(pool);
      const { rows: counted } = await pool.query('SELECT count(*) AS n FROM transactions WHERE wallet_id = $1', [wallet]);
      const offset = Math.min(40_000, Math.floor(Number(counted[0].n) * 0.85));
      const { rows } = await pool.query(
        // created_at as text keeps microsecond precision (a JS Date would round to milliseconds).
        'SELECT created_at::text AS created_at, id FROM transactions WHERE wallet_id = $1 ORDER BY created_at DESC, id DESC OFFSET $2 LIMIT 1',
        [wallet, offset - 1],
      );
      return [wallet, rows[0].created_at, rows[0].id, offset];
    },
    before: {
      label: 'OFFSET (deep page)',
      sql: 'SELECT id, amount, created_at FROM transactions WHERE wallet_id = $1 ORDER BY created_at DESC, id DESC OFFSET $2 LIMIT 50',
      pick: [0, 3],
      setup: [STATEMENT_INDEX],
    },
    after: {
      label: 'keyset cursor',
      sql: `SELECT id, amount, created_at FROM transactions
             WHERE wallet_id = $1 AND (created_at, id) < ($2::timestamptz, $3::bigint)
             ORDER BY created_at DESC, id DESC LIMIT 50`,
      pick: [0, 1, 2],
      setup: [STATEMENT_INDEX],
    },
    indexName: 'lab_wallet_created_idx',
  },
];
