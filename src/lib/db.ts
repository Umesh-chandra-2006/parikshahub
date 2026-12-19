// Database connection for one service. Each service connects only to its own
// database with its own role: Postgres refuses connections to any other.
import pg from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { envInt } from './config.js';
import { log } from './log.js';

export type Db = NodePgDatabase<Record<string, never>>;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export function connect(url: string): { db: Db; pool: pg.Pool } {
  // Small pools: a dozen processes share one Postgres on a 3.6 GB machine.
  const pool = new pg.Pool({ connectionString: url, max: envInt('DB_POOL_MAX', 5) });
  pool.on('error', (e) => log.error('pg pool error', { err: e.message }));
  return { db: drizzle(pool), pool };
}

export async function waitForDb(pool: pg.Pool): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await pool.query('select 1');
      return;
    } catch (e) {
      if (i > 60) throw e;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

/**
 * Runs migrations under an advisory lock, so a service and its workers can
 * start together. Lock, migrate and unlock all use one connection: an
 * advisory lock belongs to the connection that took it.
 */
export async function runMigrations(pool: pg.Pool, folder: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('select pg_advisory_lock(7100)');
    try {
      await migrate(drizzle(client), { migrationsFolder: folder });
    } finally {
      await client.query('select pg_advisory_unlock(7100)');
    }
  } finally {
    client.release();
  }
}
