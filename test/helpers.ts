import { DEFAULTS, createPool, recreateDatabase } from '../src/db/pool.js';
import { migrate } from '../src/db/migrate.js';

export const ADMIN_URL = process.env.PG_ADMIN_URL ?? DEFAULTS.adminUrl;

/** Each test file gets its own database, so files can run in parallel without interfering. */
export async function freshDatabase(name: string, options: { migrate?: boolean | string } = { migrate: true }) {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${name}`;
  await recreateDatabase(url.toString());
  const pool = createPool(url.toString(), 12);
  if (options.migrate) await migrate(pool, typeof options.migrate === 'string' ? { upTo: options.migrate } : {});
  return { url: url.toString(), pool };
}
