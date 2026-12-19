// Outbox: a state change and its event are saved in one transaction, then a
// relay publishes them. If the process dies between the two, the relay
// publishes on restart, so state and announced events never disagree.
//
// Inbox: a consumer records the event ID in the same transaction as its effect,
// so a duplicate delivery changes nothing.
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import type { Db, Tx } from './db.js';
import type { Envelope } from './envelope.js';
import { inbox, outbox } from './outbox-schema.js';
import { publish, type Bus } from './bus.js';
import { log } from './log.js';

export async function emit(tx: Tx | Db, ...events: Envelope[]): Promise<void> {
  if (events.length === 0) return;
  await tx.insert(outbox).values(events.map((e) => ({ eventId: e.eventId, type: e.type, envelope: e })));
}

/** Returns true the first time a consumer sees an event, false for a duplicate. */
export async function firstTime(tx: Tx, consumer: string, eventId: string): Promise<boolean> {
  const rows = await tx.insert(inbox).values({ consumer, eventId }).onConflictDoNothing().returning();
  return rows.length === 1;
}

/** Publishes unpublished outbox rows in order. Safe to run in several replicas.
 *  Batches of 100: a seat event can be ~150 KB, so this bounds memory to ~15 MB. */
export function startRelay(pool: pg.Pool, bus: Bus, batch = 100): { stop: () => void } {
  let running = true;
  const loop = async () => {
    while (running) {
      let published = 0;
      const client = await pool.connect();
      try {
        await client.query('begin');
        const { rows } = await client.query(
          `select id, envelope from outbox where published_at is null
           order by id limit $1 for update skip locked`,
          [batch],
        );
        for (const r of rows) await publish(bus, r.envelope as Envelope);
        if (rows.length > 0) {
          await client.query('update outbox set published_at = now() where id = any($1::bigint[])', [
            rows.map((r) => r.id),
          ]);
        }
        await client.query('commit');
        published = rows.length;
      } catch (e) {
        await client.query('rollback').catch(() => {});
        log.error('outbox relay error', { err: (e as Error).message });
      } finally {
        client.release();
      }
      if (published < batch) await new Promise((r) => setTimeout(r, published === 0 ? 200 : 20));
    }
  };
  void loop();
  return { stop: () => (running = false) };
}

export async function outboxBacklog(db: Db): Promise<number> {
  const r = await db.execute(sql`select count(*)::int as n from outbox where published_at is null`);
  return (r.rows[0] as { n: number }).n;
}
