import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type pg from 'pg';

export const MIGRATIONS_DIR = path.resolve(import.meta.dirname, '../../migrations');

// Any constant works; it only has to be the same for every instance of this app.
const MIGRATION_LOCK_ID = 727_274_001;

export interface MigrateOptions {
  dir?: string;
  /** Apply migrations up to and including this file name (e.g. "001_schema.sql"). */
  upTo?: string;
}

/**
 * Minimal, dependable migration runner:
 * - a session-level advisory lock means several app instances can start at the same time and
 *   only one of them migrates; the others wait and then find nothing left to do.
 *   (Even `CREATE TABLE IF NOT EXISTS` is not safe to run concurrently without it: the test suite
 *   caught a duplicate-key error on pg_type when three migrators raced.)
 * - files run in name order, each inside its own transaction (DDL is transactional in Postgres)
 * - applied versions are recorded in schema_migrations, so running it again is a no-op
 */
export async function migrate(pool: pg.Pool, options: MigrateOptions = {}): Promise<string[]> {
  const dir = options.dir ?? MIGRATIONS_DIR;
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const applied: string[] = [];

  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version    TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    const done = new Set((await client.query('SELECT version FROM schema_migrations')).rows.map((r) => r.version as string));

    for (const file of files) {
      if (options.upTo && file > options.upTo) break;
      if (done.has(file)) continue;
      try {
        await client.query('BEGIN');
        await client.query(await readFile(path.join(dir, file), 'utf8'));
        await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
        await client.query('COMMIT');
        applied.push(file);
      } catch (error) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed: ${(error as Error).message}`, { cause: error });
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]).catch(() => undefined);
    client.release();
  }
  return applied;
}
