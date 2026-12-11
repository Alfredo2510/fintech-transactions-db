import pg from 'pg';

// BIGINT (int8) comes back as a string by default to avoid precision loss. Parse it as bigint
// so money stays exact in application code too.
pg.types.setTypeParser(pg.types.builtins.INT8, (value) => BigInt(value));

export const DEFAULTS = {
  adminUrl: 'postgres://postgres:postgres@localhost:5432/postgres',
  databaseUrl: 'postgres://postgres:postgres@localhost:5432/fintech',
};

export function createPool(connectionString: string, max = 10): pg.Pool {
  const pool = new pg.Pool({ connectionString, max, application_name: 'fintech-transactions-db' });
  pool.on('error', (error) => console.error('idle client error', error));
  return pool;
}

/** Same server, but the maintenance database: used to CREATE/DROP databases. */
export function adminUrlFor(databaseUrl: string): string {
  const url = new URL(databaseUrl);
  url.pathname = '/postgres';
  return url.toString();
}

export function databaseName(databaseUrl: string): string {
  return decodeURIComponent(new URL(databaseUrl).pathname.slice(1));
}

const safeIdentifier = (name: string) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`Unsafe database name: ${name}`);
  return name;
};

export async function ensureDatabase(databaseUrl: string): Promise<void> {
  const name = safeIdentifier(databaseName(databaseUrl));
  const admin = new pg.Client({ connectionString: adminUrlFor(databaseUrl) });
  await admin.connect();
  try {
    const { rowCount } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (!rowCount) await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }
}

export async function recreateDatabase(databaseUrl: string): Promise<void> {
  const name = safeIdentifier(databaseName(databaseUrl));
  const admin = new pg.Client({ connectionString: adminUrlFor(databaseUrl) });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }
}
