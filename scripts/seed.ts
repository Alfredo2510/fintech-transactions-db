// npm run db:seed -- --rows 1000000 --wallets 10000
import '../src/env.js';
import { parseArgs } from 'node:util';
import { DEFAULTS, createPool, ensureDatabase } from '../src/db/pool.js';
import { migrate } from '../src/db/migrate.js';
import { seed } from '../src/seed/seed.js';

const { values } = parseArgs({ options: { rows: { type: 'string', default: '1000000' }, wallets: { type: 'string', default: '10000' } } });
const url = process.env.DATABASE_URL ?? DEFAULTS.databaseUrl;
await ensureDatabase(url);
const pool = createPool(url, 2);
try {
  await migrate(pool);
  const started = Date.now();
  await seed(pool, {
    wallets: Number(values.wallets),
    transactions: Number(values.rows),
    onProgress: (n) => process.stdout.write(`\rInserted ${n.toLocaleString('en-US')} transactions`),
  });
  console.log(`\nDone in ${((Date.now() - started) / 1000).toFixed(1)} s`);
} finally {
  await pool.end();
}
