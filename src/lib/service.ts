// Common start-up for a service or worker: refuse dev keys outside dev,
// start the clock, connect to its own database (migrating it), and the broker.
import path from 'node:path';
import { Redis } from 'ioredis';
import { assertNoDevKeysOutsideDev, env } from './config.js';
import { startClock } from './clock.js';
import { initAlerts } from './alerts.js';
import { initOps } from './ops.js';
import { connect, runMigrations, waitForDb, type Db } from './db.js';
import { connectBus, type Bus } from './bus.js';
import { startRelay } from './outbox.js';
import { log } from './log.js';
import type pg from 'pg';

export type Runtime = { db: Db; pool: pg.Pool; bus: Bus; redis: Redis };

export async function boot(opts: { service: string; relay: boolean }): Promise<Runtime> {
  assertNoDevKeysOutsideDev();
  const redisUrl = env('REDIS_URL');
  await startClock(redisUrl);
  initAlerts(redisUrl);
  // Held here while the reviewer keeps this component down (scenario 12).
  await initOps(redisUrl, process.env.COMPONENT ?? opts.service);
  const redis = new Redis(redisUrl, { maxRetriesPerRequest: null });
  const { db, pool } = connect(env('DATABASE_URL'));
  await waitForDb(pool);
  await runMigrations(pool, path.resolve('drizzle', opts.service));
  const bus = await connectBus(env('AMQP_URL'));
  if (opts.relay) startRelay(pool, bus);
  log.info('booted', { service: opts.service });
  return { db, pool, bus, redis };
}
