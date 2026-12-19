// allocation-worker: runs one allocation at a time.
//
// Memory: candidates are streamed from a cursor in batches; only compact typed
// arrays (preferences, needs, result) are held, about 20 bytes per candidate.
// Both passes read one REPEATABLE READ snapshot, so the input cannot change
// between them. Results are written in batches; the seat counters' CHECK
// constraint makes the database refuse any overfill (invariant 2).
//
// Crash safety: the message is acknowledged only when the run is finished.
// If this process dies, RabbitMQ redelivers the message and the next attempt
// deletes the partial rows and starts again. A session advisory lock stops two
// workers running the same run at once.
import { createHash } from 'node:crypto';
import type pg from 'pg';
import { eq, sql } from 'drizzle-orm';
import { boot } from '../lib/service.js';
import { consume } from '../lib/bus.js';
import { clock } from '../lib/clock.js';
import { makeEvent } from '../lib/envelope.js';
import { emit } from '../lib/outbox.js';
import { raiseAlert } from '../lib/alerts.js';
import { countJobAndMaybeCrash } from '../lib/crash.js';
import { log } from '../lib/log.js';
import { currentTrace } from '../lib/trace.js';
import type { Tx } from '../lib/db.js';
import { allocate, NEED_GROUND, NEED_SCRIBE, SHIFTS, type Centre, type District } from '../services/allocation/algorithm.js';
import { runs } from '../services/allocation/schema.js';

const READ_BATCH = 10_000;
const WRITE_BATCH = 5_000;
const SEAT_BATCH = 1_000;
const ELIGIBLE = `select candidate_id, application_no, applied_at, pref1, pref2, pref3, needs_ground, needs_scribe
  from candidates where has_application and fee_settled order by applied_at, application_no`;

function lockKey(runId: string): string {
  // 63-bit key from the run ID for pg_try_advisory_lock.
  return BigInt('0x' + runId.replace(/-/g, '').slice(0, 15)).toString();
}

export async function main(): Promise<void> {
  const { db, pool, bus, redis } = await boot({ service: 'allocation', relay: true });

  await consume(bus, {
    queue: 'allocation.runs',
    bindings: ['allocation.run.requested'],
    prefetch: 1,
    maxAttempts: 3,
    handler: async (e) => {
      const { runId } = e.payload as { runId: string };
      const conn = await pool.connect();
      try {
        const { rows } = await conn.query('select pg_try_advisory_lock($1::bigint) as ok', [lockKey(runId)]);
        if (!rows[0].ok) {
          log.info('run is being processed by another worker', { runId });
          return; // that worker holds its own unacknowledged message
        }
        try {
          await execute(conn, runId);
        } finally {
          await conn.query('select pg_advisory_unlock($1::bigint)', [lockKey(runId)]);
        }
      } finally {
        conn.release();
      }
    },
  });

  async function execute(conn: pg.PoolClient, runId: string): Promise<void> {
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    if (!run || !['queued', 'running'].includes(run.status)) return; // already finished: a duplicate message
    await db
      .update(runs)
      .set({ status: 'running', startedAt: clock.now(), attempts: sql`${runs.attempts} + 1`, written: 0 })
      .where(eq(runs.id, runId));
    // Start clean: a previous attempt may have died halfway.
    await db.execute(sql`delete from assignments where run_id = ${runId}`);
    await db.execute(sql`delete from slots where run_id = ${runId}`);

    await conn.query('begin isolation level repeatable read read only');
    try {
      const districts = (await conn.query('select id, x, y from districts order by id')).rows as District[];
      const centres = (
        await conn.query(`select id, district, capacity, ground_capacity as "groundCapacity", scribe
          from centres where status = 'active' order by id`)
      ).rows as Centre[];
      const n = (await conn.query('select count(*)::int as n from candidates where has_application and fee_settled')).rows[0]
        .n as number;

      // Pass 1: compact inputs and the input hash.
      const prefs = new Int16Array(n * 3);
      const needs = new Uint8Array(n);
      const inHash = createHash('sha256');
      for (const c of centres) inHash.update(`C${c.id},${c.district},${c.capacity},${c.groundCapacity},${c.scribe}\n`);
      for (const d of districts) inHash.update(`D${d.id},${d.x},${d.y}\n`);
      let i = 0;
      await conn.query(`declare pass1 no scroll cursor for ${ELIGIBLE}`);
      for (;;) {
        const { rows } = await conn.query(`fetch ${READ_BATCH} from pass1`);
        if (rows.length === 0) break;
        for (const r of rows) {
          prefs[i * 3] = r.pref1;
          prefs[i * 3 + 1] = r.pref2;
          prefs[i * 3 + 2] = r.pref3;
          needs[i] = (r.needs_ground ? NEED_GROUND : 0) | (r.needs_scribe ? NEED_SCRIBE : 0);
          inHash.update(`${r.application_no},${(r.applied_at as Date).toISOString()},${r.pref1},${r.pref2},${r.pref3},${needs[i]}\n`);
          i++;
        }
      }
      await conn.query('close pass1');

      const out = allocate({ districts, centres, n, prefs, needs });
      log.info('allocation computed', { runId, n, placed: out.placed, unplaced: out.unplaced, fallbacks: out.fallbacks });

      await db.execute(sql`insert into slots (run_id, centre_id, shift, capacity, ground_capacity)
        select ${runId}::uuid, c.id, s.shift, c.capacity, c.ground_capacity
        from centres c cross join generate_series(0, ${SHIFTS - 1}) as s(shift) where c.status = 'active'`);

      // Pass 2: same order, same snapshot; write seats in batches and hash the output.
      const outHash = createHash('sha256');
      let j = 0;
      await conn.query(`declare pass2 no scroll cursor for ${ELIGIBLE}`);
      for (;;) {
        const { rows } = await conn.query(`fetch ${WRITE_BATCH} from pass2`);
        if (rows.length === 0) break;
        const batch: { cid: string; centre: number; shift: number; seat: number; fb: boolean }[] = [];
        for (const r of rows) {
          const s = out.slot[j];
          if (s >= 0) {
            const centre = centres[(s / SHIFTS) | 0].id;
            const shift = s % SHIFTS;
            batch.push({ cid: r.candidate_id, centre, shift, seat: out.seat[j], fb: out.fallback[j] === 1 });
            outHash.update(`${r.application_no},${centre},${shift},${out.seat[j]}\n`);
          } else {
            outHash.update(`${r.application_no},unplaced\n`);
          }
          j++;
        }
        await writeBatch(runId, batch);
        await db.update(runs).set({ written: j }).where(eq(runs.id, runId));
        await countJobAndMaybeCrash(redis, 'allocation-worker');
      }
      await conn.query('close pass2');
      await conn.query('commit');

      await finish(runId, {
        inputHash: inHash.digest('hex'),
        outputHash: outHash.digest('hex'),
        eligible: n,
        placed: out.placed,
        unplaced: out.unplaced,
        fallback: out.fallbacks,
      });
    } catch (err) {
      await conn.query('rollback').catch(() => {});
      throw err;
    }
  }

  /** One transaction per batch: seats and their counters together. */
  async function writeBatch(
    runId: string,
    batch: { cid: string; centre: number; shift: number; seat: number; fb: boolean }[],
  ): Promise<void> {
    if (batch.length === 0) return;
    const counts = new Map<string, number>();
    for (const b of batch) counts.set(`${b.centre}:${b.shift}`, (counts.get(`${b.centre}:${b.shift}`) ?? 0) + 1);
    await db.transaction(async (tx) => {
      await tx.execute(sql`insert into assignments (run_id, candidate_id, centre_id, shift, seat_no, fallback)
        select ${runId}::uuid, * from unnest(
          ${`{${batch.map((b) => b.cid).join(',')}}`}::uuid[],
          ${`{${batch.map((b) => b.centre).join(',')}}`}::int[],
          ${`{${batch.map((b) => b.shift).join(',')}}`}::smallint[],
          ${`{${batch.map((b) => b.seat).join(',')}}`}::int[],
          ${`{${batch.map((b) => b.fb).join(',')}}`}::boolean[])`);
      const keys = [...counts.keys()];
      // The CHECK (used <= capacity) on slots rejects this whole batch if any seat would overfill.
      await tx.execute(sql`update slots s set used = s.used + v.n
        from unnest(${`{${keys.map((k) => k.split(':')[0]).join(',')}}`}::int[],
                    ${`{${keys.map((k) => k.split(':')[1]).join(',')}}`}::smallint[],
                    ${`{${keys.map((k) => counts.get(k)).join(',')}}`}::int[]) as v(centre, shift, n)
        where s.run_id = ${runId} and s.centre_id = v.centre and s.shift = v.shift`);
    });
  }

  /**
   * Announces every seat of a published run as `seats.allocated` events of up
   * to 1,000 seats each. Built inside Postgres in the publish transaction, so
   * the run is published if and only if all its seat events are in the outbox,
   * and 9 lakh seats never pass through this process's memory.
   */
  async function emitSeatBatches(tx: Tx, runId: string): Promise<void> {
    const t = currentTrace();
    const total = ((await tx.execute(sql`select count(*)::int as n from assignments where run_id = ${runId}`)).rows[0] as { n: number }).n;
    const batches = Math.ceil(total / SEAT_BATCH);
    await tx.execute(sql`
      insert into outbox (event_id, type, envelope)
      select b.id, 'seats.allocated', jsonb_build_object(
        'eventId', b.id, 'type', 'seats.allocated', 'version', 1,
        'aggregateId', ${runId}::text, 'aggregateVersion', b.batch + 1,
        'traceId', ${t.traceId}::text, 'causationId', ${t.causationId ?? null}::text,
        'occurredAt', ${clock.now().toISOString()}::text, 'producer', ${process.env.COMPONENT ?? 'allocation-worker'}::text,
        'payload', jsonb_build_object('runId', ${runId}::text, 'publishedSeq', ${clock.nowMs()}::bigint,
          'batch', b.batch + 1, 'batches', ${batches}::int, 'seats', b.seats))
      from (select gen_random_uuid() as id, g.* from (
        select (x.rn - 1) / ${SEAT_BATCH} as batch,
          jsonb_agg(jsonb_build_object('candidateId', x.candidate_id, 'applicationNo', x.application_no,
            'centreId', x.centre_id, 'centreCode', x.code, 'district', x.district_name,
            'shift', x.shift, 'seatNo', x.seat_no) order by x.rn) as seats
        from (
          select a.candidate_id, c.application_no, a.centre_id, ce.code, d.name as district_name, a.shift, a.seat_no,
            row_number() over (order by c.application_no) as rn
          from assignments a
          join candidates c on c.candidate_id = a.candidate_id
          join centres ce on ce.id = a.centre_id
          join districts d on d.id = ce.district
          where a.run_id = ${runId}
        ) x group by 1
      ) g) b`); // gen_random_uuid() in the select list: a new ID for every event row
    log.info('seat events written to the outbox', { runId, seats: total, batches });
  }

  async function finish(
    runId: string,
    r: { inputHash: string; outputHash: string; eligible: number; placed: number; unplaced: number; fallback: number },
  ): Promise<void> {
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    let matches: boolean | null = null;
    if (run.mode === 'verify' && run.compareTo) {
      const [ref] = await db.select().from(runs).where(eq(runs.id, run.compareTo));
      matches = ref?.inputHash === r.inputHash && ref?.outputHash === r.outputHash;
    }
    // A run that cannot seat everyone is never published: a person must decide.
    const publish = run.mode === 'publish' && r.unplaced === 0;
    await db.transaction(async (tx) => {
      if (publish) await tx.execute(sql`update runs set status = 'superseded' where status = 'published'`);
      await tx
        .update(runs)
        .set({ ...r, matches, status: publish ? 'published' : 'done', finishedAt: clock.now() })
        .where(eq(runs.id, runId));
      await emit(tx, makeEvent('allocation.completed', 1, runId, 1, { runId, mode: run.mode, published: publish, matches, ...r }));
      if (publish) await emitSeatBatches(tx, runId);
    });
    if (r.unplaced > 0) await raiseAlert('allocation-unplaced', { runId, unplaced: r.unplaced });
    if (matches === false) await raiseAlert('allocation-not-repeatable', { runId, compareTo: run.compareTo });
    log.info('allocation run finished', { runId, ...r, matches, published: publish });
  }
}
