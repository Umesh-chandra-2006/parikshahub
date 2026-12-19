// Admin routes every service has: health with outbox backlog, and the demo
// reset (reviewer only, and only where resets are enabled).
import type express from 'express';
import { sql } from 'drizzle-orm';
import type { Db } from './db.js';
import { APP_ENV } from './config.js';
import { h, HttpError, requireRole } from './http.js';
import { outboxBacklog } from './outbox.js';
import { resetClock } from './clock.js';
import { log } from './log.js';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import type { Store } from './storage.js';
import { armCrash, clearCrash, crashState } from './crash.js';

export function resetAllowed(): boolean {
  return APP_ENV === 'local' || APP_ENV === 'ci' || process.env.DEMO_RESET_ENABLED === 'true';
}

export function addAdminRoutes(app: express.Express, db: Db, keepTables: string[] = [], stores: Store[] = []): void {
  app.get('/admin/health', requireRole('reviewer'), h(async (_req, res) => res.json({ outboxBacklog: await outboxBacklog(db) })));

  // Empties this service's own tables and restarts its sequences, so a seeded
  // scenario produces identical data every time.
  app.post(
    '/admin/reset',
    requireRole('reviewer'),
    h(async (_req, res) => {
      if (!resetAllowed()) throw new HttpError(403, 'reset is disabled here');
      const tables = (
        await db.execute(sql`select tablename from pg_tables where schemaname = 'public'`)
      ).rows.map((r) => (r as { tablename: string }).tablename).filter((t) => !keepTables.includes(t));
      const seqs = (
        await db.execute(sql`select sequence_name from information_schema.sequences where sequence_schema = 'public'`)
      ).rows.map((r) => (r as { sequence_name: string }).sequence_name);
      await db.transaction(async (tx) => {
        if (tables.length) await tx.execute(sql.raw(`truncate table ${tables.map((t) => `"${t}"`).join(', ')} restart identity cascade`));
        for (const s of seqs) await tx.execute(sql.raw(`alter sequence "${s}" restart`));
      });
      let objects = 0;
      for (const st of stores) objects += await st.clear();
      log.warn('demo reset: service data emptied', { tables: tables.length, objects });
      res.json({ ok: true, tables: tables.length, objects });
    }),
  );

  app.post(
    '/admin/clock/reset',
    requireRole('reviewer'),
    h(async (_req, res) => {
      if (!resetAllowed()) throw new HttpError(403, 'reset is disabled here');
      await resetClock();
      res.json({ ok: true });
    }),
  );
}

/**
 * Crash switches for this service's workers (reviewer only): arm one to make a
 * worker SIGKILL itself after N more jobs, and read how often it has fired.
 */
export function addFaultRoutes(app: express.Express, redis: Redis, components: string[]): void {
  const Body = z.object({ component: z.enum(components as [string, ...string[]]), afterJobs: z.number().int().min(1) });
  app.post(
    '/admin/faults/crash',
    requireRole('reviewer'),
    h(async (req, res) => {
      if (!resetAllowed()) throw new HttpError(403, 'fault injection is disabled here');
      const { component, afterJobs } = Body.parse(req.body);
      await clearCrash(redis, component);
      await armCrash(redis, component, afterJobs);
      res.json({ component, ...(await crashState(redis, component)) });
    }),
  );
  app.get(
    '/admin/faults/crash/:component',
    requireRole('reviewer'),
    h(async (req, res) => {
      const component = Body.shape.component.parse(req.params.component);
      res.json({ component, ...(await crashState(redis, component)) });
    }),
  );
}
