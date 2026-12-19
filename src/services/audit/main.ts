// Audit service: an append-only copy of every event any service publishes, in
// its own database. It answers three questions:
//  - trace: everything that happened under one trace ID, across services, as a
//    tree of causes (an event's causationId is the event whose handling produced it);
//  - history: every event of some types, in the order the audit saw them, so a
//    service can rebuild data it lost (scenario 18) without reading anyone's database;
//  - replay: send stored events again to one consumer's queue. Consumers are
//    idempotent, so a replay only fills in what that consumer is missing.
// It never changes a stored event: a database trigger refuses UPDATE and DELETE.
import { asc, sql } from 'drizzle-orm';
import { z } from 'zod';
import { boot } from '../../lib/service.js';
import { consume } from '../../lib/bus.js';
import { envInt } from '../../lib/config.js';
import { clock } from '../../lib/clock.js';
import { finishApp, h, HttpError, listen, makeApp, requireRole } from '../../lib/http.js';
import { addAdminRoutes } from '../../lib/admin.js';
import { log } from '../../lib/log.js';
import { events } from './schema.js';

const TYPES = z.string().regex(/^[a-z_.]+(,[a-z_.]+)*$/);

export async function main(): Promise<void> {
  const { db, bus } = await boot({ service: 'audit', relay: false });

  // Every event on the exchange. The unique event ID makes a redelivery a no-op.
  await consume(bus, {
    queue: 'audit.events',
    bindings: ['#'],
    prefetch: 50,
    handler: async (e) => {
      await db
        .insert(events)
        .values({
          eventId: e.eventId,
          type: e.type,
          version: e.version,
          aggregateId: e.aggregateId,
          traceId: e.traceId,
          causationId: e.causationId,
          producer: e.producer,
          occurredAt: new Date(e.occurredAt),
          receivedAt: clock.now(),
          envelope: e,
        })
        .onConflictDoNothing();
    },
  });

  const app = makeApp();

  // One trace across services: every event under the ID, oldest first. A consumer handles an
  // event under its trace ID and names it as the cause of what it emits, so the chain
  // request -> event -> consumer -> event can be read from causedBy.
  app.get(
    '/admin/trace/:traceId',
    requireRole('reviewer', 'helpdesk', 'controller'),
    h(async (req, res) => {
      const traceId = z.string().min(1).max(100).parse(req.params.traceId);
      const rows = (
        await db.execute(sql`select seq, event_id, type, version, producer, aggregate_id, trace_id, causation_id, occurred_at
          from events where trace_id = ${traceId} order by seq limit 5000`)
      ).rows as Record<string, unknown>[];
      if (rows.length === 0) throw new HttpError(404, 'no event carries this trace ID (yet)');
      const ids = new Set(rows.map((r) => String(r.event_id)));
      res.json({
        traceId,
        events: rows.map((r) => ({
          seq: Number(r.seq),
          eventId: r.event_id,
          type: r.type,
          version: r.version,
          producer: r.producer,
          aggregateId: r.aggregate_id,
          traceId: r.trace_id,
          causedBy: r.causation_id && ids.has(String(r.causation_id)) ? r.causation_id : null,
          occurredAt: r.occurred_at,
        })),
        producers: [...new Set(rows.map((r) => String(r.producer)))].sort(),
      });
    }),
  );

  // History for rebuilding: envelopes of the given types in the order the audit stored them.
  app.get(
    '/admin/history',
    requireRole('reviewer', 'service'),
    h(async (req, res) => {
      const q = z
        .object({ types: TYPES, after: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(2000).default(500), aggregateId: z.string().max(200).optional() })
        .parse(req.query);
      const types = q.types.split(',');
      const rows = (
        await db.execute(sql`select seq, envelope from events where seq > ${q.after} and type = any(${`{${types.join(',')}}`}::text[])
          ${q.aggregateId ? sql`and aggregate_id = ${q.aggregateId}` : sql``} order by seq limit ${q.limit}`)
      ).rows as { seq: number; envelope: unknown }[];
      res.json({ events: rows.map((r) => r.envelope), last: rows.length ? Number(rows[rows.length - 1].seq) : q.after });
    }),
  );

  // Replay: send stored events again to one consumer's queue (not to everyone: other consumers
  // already have them). The queue must exist; retry and dead-letter queues are refused.
  app.post(
    '/admin/replay',
    requireRole('reviewer'),
    h(async (req, res) => {
      const b = z.object({ queue: z.string().regex(/^[a-z][a-z0-9.-]{1,80}$/), types: z.array(z.string().regex(/^[a-z_.]+$/)).min(1), after: z.number().int().min(0).default(0) }).parse(req.body);
      if (/\.(dlq|retry\.\d+)$/.test(b.queue)) throw new HttpError(400, 'replay goes to a consumer queue, not a retry or dead-letter queue');
      const ch = await bus.conn.createChannel();
      ch.on('error', () => {});
      try {
        await ch.checkQueue(b.queue).catch(() => {
          throw new HttpError(404, `no queue named ${b.queue}`);
        });
        let sent = 0;
        for (let after = b.after; ; ) {
          const rows = await db
            .select({ seq: events.seq, envelope: events.envelope })
            .from(events)
            .where(sql`${events.seq} > ${after} and ${events.type} = any(${`{${b.types.join(',')}}`}::text[])`)
            .orderBy(asc(events.seq))
            .limit(500);
          for (const r of rows) {
            const env = r.envelope as { eventId: string; traceId: string; version: number };
            ch.sendToQueue(b.queue, Buffer.from(JSON.stringify(r.envelope)), { persistent: true, messageId: env.eventId, contentType: 'application/json', headers: { traceId: env.traceId, version: env.version, replayed: true } });
            sent++;
          }
          if (rows.length < 500) break;
          after = rows[rows.length - 1].seq;
        }
        log.info('replayed history', { queue: b.queue, types: b.types, sent });
        res.json({ queue: b.queue, sent });
      } finally {
        await ch.close().catch(() => {});
      }
    }),
  );

  app.get(
    '/admin/audit/stats',
    requireRole('reviewer'),
    h(async (_req, res) => {
      const byType = (await db.execute(sql`select type, version, count(*)::int as n from events group by 1, 2 order by 1, 2`)).rows;
      const [t] = (await db.execute(sql`select count(*)::int as total, coalesce(max(seq), 0)::int as "lastSeq", count(distinct trace_id)::int as traces from events`)).rows;
      res.json({ ...t, byType });
    }),
  );

  // Proves the store is append-only: tries to change and delete one event inside a transaction that is rolled back.
  app.get(
    '/admin/audit/append-only',
    requireRole('reviewer'),
    h(async (_req, res) => {
      const attempt = async (stmt: ReturnType<typeof sql>) => {
        try {
          await db.transaction(async (tx) => {
            await tx.execute(stmt);
            throw new Error('ALLOWED');
          });
          return 'allowed';
        } catch (e) {
          return (e as Error).message === 'ALLOWED' ? 'allowed' : 'refused';
        }
      };
      res.json({
        update: await attempt(sql`update events set type = type where seq = (select min(seq) from events)`),
        delete: await attempt(sql`delete from events where seq = (select min(seq) from events)`),
      });
    }),
  );

  addAdminRoutes(app, db);
  finishApp(app);
  listen(app, envInt('PORT', 8080));
}
