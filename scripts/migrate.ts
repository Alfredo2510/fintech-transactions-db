// npm run db:migrate — creates the database if needed and applies pending migrations.
import '../src/env.js';
import { DEFAULTS, createPool, ensureDatabase } from '../src/db/pool.js';
import { migrate } from '../src/db/migrate.js';

const url = process.env.DATABASE_URL ?? DEFAULTS.databaseUrl;
await ensureDatabase(url);
const pool = createPool(url, 2);
try {
  const applied = await migrate(pool);
  console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Database is up to date');
} finally {
  await pool.end();
}
