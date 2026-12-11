// Builds a fresh database, loads N transactions and measures each tuning technique.
//   npm run bench                         # 1,000,000 rows (a few minutes)
//   npm run bench -- --rows 200000        # quicker
import '../src/env.js';
import { writeFile } from 'node:fs/promises';
import os from 'node:os';
import { parseArgs } from 'node:util';
import { runBenchmark, renderReport } from '../src/bench/run.js';
import { DEFAULTS, createPool, recreateDatabase } from '../src/db/pool.js';
import { migrate } from '../src/db/migrate.js';
import { seed } from '../src/seed/seed.js';

const { values } = parseArgs({
  options: {
    rows: { type: 'string', default: '1000000' },
    wallets: { type: 'string', default: '10000' },
    runs: { type: 'string', default: '5' },
    output: { type: 'string', default: 'docs/benchmark-report.md' },
  },
});

const rows = Number(values.rows);
const wallets = Number(values.wallets);
const runs = Number(values.runs);
const base = new URL(process.env.DATABASE_URL ?? DEFAULTS.databaseUrl);
base.pathname = '/fintech_bench';
const url = base.toString();

console.log(`Recreating ${base.pathname.slice(1)} and loading ${rows.toLocaleString('en-US')} transactions...`);
await recreateDatabase(url);
const pool = createPool(url, 4);
try {
  // Only the schema: the benchmark adds and removes indexes itself.
  await migrate(pool, { upTo: '001_schema.sql' });
  const started = Date.now();
  await seed(pool, { wallets, transactions: rows, onProgress: (n) => process.stdout.write(`\r  inserted ${n.toLocaleString('en-US')}`) });
  console.log(`\n  seeded in ${((Date.now() - started) / 1000).toFixed(1)} s`);

  const results = await runBenchmark(pool, { runs, log: console.log });

  const { rows: info } = await pool.query(`
    SELECT current_setting('server_version') AS version,
           (SELECT pg_size_pretty(sum(pg_total_relation_size(relid))) FROM pg_partition_tree('transactions')) AS size,
           (SELECT count(*) FROM pg_partition_tree('transactions') WHERE isleaf) AS partitions`);
  const meta = {
    rows,
    wallets,
    runs,
    tableSize: info[0].size,
    partitions: Number(info[0].partitions),
    postgres: info[0].version,
    machine: `${os.cpus().length} vCPU, ${Math.round(os.totalmem() / 1024 ** 3)} GB RAM, ${os.platform()} (shared cloud VM; compare ratios, not absolute times)`,
    date: new Date().toISOString().slice(0, 10),
  };
  await writeFile(values.output!, renderReport(results, meta) + '\n');
  await writeFile(values.output!.replace(/\.md$/, '.json'), JSON.stringify({ meta, results }, null, 2) + '\n');
  console.log(`Report written to ${values.output}`);
} finally {
  await pool.end();
}
