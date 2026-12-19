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

  // This service's own event history, from its outbox (kept after publishing).
  // A read model rebuilds itself from it through this public API, never from the database.
  app.get(
    '/admin/events',
    requireRole('reviewer', 'service'),
    h(async (req, res) => {
      const q = z
        .object({ types: z.string().regex(/^[a-z_.]+(,[a-z_.]+)*$/), after: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(2000).default(500) })
        .parse(req.query);
      const types = q.types.split(',');
      const rows = (
        await db.execute(sql`select id, envelope from outbox where id > ${q.after} and type = any(${`{${types.join(',')}}`}::text[]) order by id limit ${q.limit}`)
      ).rows as { id: number; envelope: unknown }[];
      res.json({ events: rows.map((r) => r.envelope), last: rows.length ? Number(rows[rows.length - 1].id) : q.after });
    }),
  );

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
      // A reset can race work still in flight (a worker or an upload writing as the tables are emptied):
      // a deadlock aborts the whole truncate, so it is simply tried again.
      for (let attempt = 1; ; attempt++) {
        try {
          await db.transaction(async (tx) => {
            if (tables.length) await tx.execute(sql.raw(`truncate table ${tables.map((t) => `"${t}"`).join(', ')} restart identity cascade`));
            for (const s of seqs) await tx.execute(sql.raw(`alter sequence "${s}" restart`));
          });
          break;
        } catch (e) {
          if ((e as { code?: string }).code !== '40P01' || attempt >= 5) throw e;
          log.warn('demo reset: deadlock, trying again', { attempt });
          await new Promise((r) => setTimeout(r, 500 * attempt));
        }
      }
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
