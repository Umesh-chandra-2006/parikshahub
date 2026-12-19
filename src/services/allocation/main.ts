// Allocation service: centres, its own copy of eligible candidates, and
// allocation runs. The heavy work runs in allocation-worker.
import { desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { boot } from '../../lib/service.js';
import { envInt } from '../../lib/config.js';
import { consume } from '../../lib/bus.js';
import { finishApp, h, HttpError, listen, makeApp, requireRole } from '../../lib/http.js';
import { clock } from '../../lib/clock.js';
import { makeEvent } from '../../lib/envelope.js';
import { emit, firstTime } from '../../lib/outbox.js';
import { addAdminRoutes } from '../../lib/admin.js';
import { newId } from '../../lib/trace.js';
import { candidates, centres, districts, moves, runs } from './schema.js';
import { cancelCentre, moveOne } from './cancel.js';

type AppPayload = {
  candidateId: string;
  applicationNo: string;
  appliedAt: string;
  prefs: number[];
  needsGroundFloor: boolean;
  needsScribe: boolean;
};

export async function main(): Promise<void> {
  const { db, bus } = await boot({ service: 'allocation', relay: true });

  // Keeps this service's candidate copy up to date. Events may arrive in any
  // order (a fee before its application): each upsert sets only its own fields.
  await consume(bus, {
    queue: 'allocation.candidates',
    bindings: ['application.submitted', 'applications.imported', 'fee.settled', 'fees.settled'],
    prefetch: 4,
    handler: async (e) => {
      await db.transaction(async (tx) => {
        if (!(await firstTime(tx, 'allocation.candidates', e.eventId))) return;
        if (e.type === 'application.submitted' || e.type === 'applications.imported') {
          const list =
            e.type === 'applications.imported' ? (e.payload as { candidates: AppPayload[] }).candidates : [e.payload as AppPayload];
          await tx
            .insert(candidates)
            .values(
              list.map((c) => ({
                candidateId: c.candidateId,
                applicationNo: c.applicationNo,
                appliedAt: new Date(c.appliedAt),
                pref1: c.prefs[0],
                pref2: c.prefs[1],
                pref3: c.prefs[2],
                needsGround: c.needsGroundFloor,
                needsScribe: c.needsScribe,
                hasApplication: true,
              })),
            )
            .onConflictDoUpdate({
              target: candidates.candidateId,
              set: {
                applicationNo: sql`excluded.application_no`,
                appliedAt: sql`excluded.applied_at`,
                pref1: sql`excluded.pref1`,
                pref2: sql`excluded.pref2`,
                pref3: sql`excluded.pref3`,
                needsGround: sql`excluded.needs_ground`,
                needsScribe: sql`excluded.needs_scribe`,
                hasApplication: true,
              },
            });
        } else {
          const ids =
            e.type === 'fees.settled'
              ? (e.payload as { applicants: { applicantId: string }[] }).applicants.map((a) => a.applicantId)
              : [(e.payload as { applicantId: string }).applicantId];
          await tx
            .insert(candidates)
            .values(ids.map((id) => ({ candidateId: id, feeSettled: true })))
            .onConflictDoUpdate({ target: candidates.candidateId, set: { feeSettled: true } });
        }
      });
    },
  });

  const app = makeApp();

  const CentresBody = z.object({
    districts: z.array(z.object({ id: z.number().int(), name: z.string(), x: z.number(), y: z.number() })),
    centres: z.array(
      z.object({
        id: z.number().int(),
        code: z.string(),
        district: z.number().int(),
        capacity: z.number().int().min(1).max(5000),
        groundCapacity: z.number().int().min(0),
        scribe: z.boolean(),
      }),
    ),
  });

  app.post(
    '/admin/centres',
    requireRole('controller', 'reviewer'),
    h(async (req, res) => {
      const body = CentresBody.parse(req.body);
      await db.transaction(async (tx) => {
        for (const d of body.districts) await tx.insert(districts).values(d).onConflictDoUpdate({ target: districts.id, set: d });
        for (const c of body.centres) await tx.insert(centres).values(c).onConflictDoUpdate({ target: centres.id, set: c });
      });
      res.json({ districts: body.districts.length, centres: body.centres.length });
    }),
  );

  // Request a run. "publish" makes it the live allocation; "verify" reruns
  // on the same data and compares its hash with the published run.
  app.post(
    '/admin/allocation/runs',
    requireRole('controller', 'reviewer'),
    h(async (req, res) => {
      const { mode } = z.object({ mode: z.enum(['publish', 'verify']) }).parse(req.body);
      let compareTo: string | null = null;
      if (mode === 'verify') {
        const [pub] = await db.select().from(runs).where(eq(runs.status, 'published'));
        if (!pub) throw new HttpError(409, 'no published run to verify');
        compareTo = pub.id;
      }
      const id = newId();
      await db.transaction(async (tx) => {
        await tx.insert(runs).values({ id, mode, status: 'queued', compareTo, requestedAt: clock.now() });
        await emit(tx, makeEvent('allocation.run.requested', 1, id, 1, { runId: id, mode }));
      });
      res.status(202).json({ runId: id });
    }),
  );

  app.get(
    '/admin/allocation/runs',
    requireRole('controller', 'reviewer'),
    h(async (_req, res) => res.json(await db.select().from(runs).orderBy(desc(runs.requestedAt)).limit(50))),
  );

  app.get(
    '/admin/allocation/runs/:id',
    requireRole('controller', 'reviewer'),
    h(async (req, res) => {
      const [r] = await db.select().from(runs).where(eq(runs.id, z.string().uuid().parse(req.params.id)));
      if (!r) throw new HttpError(404, 'no such run');
      res.json(r);
    }),
  );

  // Seats of the published run, in application-number order, a page at a time.
  app.get(
    '/admin/allocation/seats',
    requireRole('controller', 'reviewer'),
    h(async (req, res) => {
      const { offset, limit } = z
        .object({ offset: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(10_000).default(1000) })
        .parse(req.query);
      const [pub] = await db.select().from(runs).where(eq(runs.status, 'published'));
      if (!pub) throw new HttpError(409, 'no published allocation');
      const r = await db.execute(sql`select a.candidate_id as "candidateId", c.application_no as "applicationNo",
          a.centre_id as "centreId", a.shift, a.seat_no as "seatNo"
        from assignments a join candidates c on c.candidate_id = a.candidate_id
        where a.run_id = ${pub.id} order by c.application_no offset ${offset} limit ${limit}`);
      res.json({ runId: pub.id, seats: r.rows });
    }),
  );

  // A centre cancels after the allocation is published: only its candidates move (same shift, spare seats).
  app.post(
    '/admin/centres/:id/cancel',
    requireRole('controller', 'reviewer'),
    h(async (req, res) => {
      const centreId = z.coerce.number().int().parse(req.params.id);
      const { reason } = z.object({ reason: z.string().min(3).max(200) }).parse(req.body);
      const out = await db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(7600)`);
        const [pub] = await tx.select().from(runs).where(eq(runs.status, 'published'));
        if (!pub) throw new HttpError(409, 'no published allocation');
        const [c] = await tx.select().from(centres).where(eq(centres.id, centreId));
        if (!c) throw new HttpError(404, 'no such centre');
        if (c.status === 'cancelled') {
          // Asking again changes nothing: the earlier move is the answer.
          const r = (await tx.execute(sql`select move_id, count(*)::int as n from moves where from_centre_id = ${centreId} group by 1`)).rows[0] as any;
          return { moveId: r?.move_id ?? null, moved: r?.n ?? 0, alreadyCancelled: true };
        }
        const r = await cancelCentre(tx, pub.id, centreId, reason);
        if (r.unplaceable.length) throw new HttpError(409, `not enough spare seats for ${r.unplaceable.length} candidates (for example ${r.unplaceable.slice(0, 5).join(', ')}): nothing was moved; a person must decide`);
        return { moveId: r.moveId, moved: r.moved, alreadyCancelled: false };
      });
      res.json(out);
    }),
  );

  // Move one candidate to a spare seat at another centre in the same shift.
  app.post(
    '/admin/candidates/:id/move',
    requireRole('controller', 'reviewer'),
    h(async (req, res) => {
      const candidateId = z.string().uuid().parse(req.params.id);
      const { reason } = z.object({ reason: z.string().min(3).max(200) }).parse(req.body);
      const out = await db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(7600)`);
        const [pub] = await tx.select().from(runs).where(eq(runs.status, 'published'));
        if (!pub) throw new HttpError(409, 'no published allocation');
        const seated = (await tx.execute(sql`select 1 from assignments where run_id = ${pub.id} and candidate_id = ${candidateId}`)).rows.length;
        if (!seated) throw new HttpError(404, 'this candidate has no seat');
        const r = await moveOne(tx, pub.id, candidateId, reason);
        if (r.unplaceable.length) throw new HttpError(409, 'no spare seat for this candidate in that shift: nothing was moved');
        return { moveId: r.moveId, moved: r.moved };
      });
      res.json(out);
    }),
  );

  app.get(
    '/admin/moves',
    requireRole('controller', 'reviewer'),
    h(async (_req, res) => res.json({ moves: await db.select().from(moves).orderBy(moves.movedAt).limit(10_000) })),
  );

  app.get(
    '/admin/stats',
    requireRole('controller', 'reviewer'),
    h(async (_req, res) => {
      const r = await db.execute(sql`select
        (select count(*)::int from candidates) as candidates,
        (select count(*)::int from candidates where has_application and fee_settled) as eligible,
        (select count(*)::int from centres where status = 'active') as centres,
        (select coalesce(sum(capacity), 0)::int from centres where status = 'active') as seats_per_shift`);
      res.json(r.rows[0]);
    }),
  );

  // Invariants 2 and 3 over the published run, plus the latest verify run.
  app.get(
    '/admin/invariants',
    requireRole('reviewer'),
    h(async (_req, res) => {
      const [pub] = await db.select().from(runs).where(eq(runs.status, 'published'));
      if (!pub) return res.json({ applicable: false, reason: 'no published allocation yet' });
      const q = async (s: ReturnType<typeof sql>) => ((await db.execute(s)).rows[0] as { n: number }).n;
      const run = pub.id;
      const inv2 = {
        overfilledCentreShifts: await q(sql`select count(*)::int as n from (
          select a.centre_id, a.shift, count(*) as c, max(s.capacity) as cap
          from assignments a join slots s on s.run_id = a.run_id and s.centre_id = a.centre_id and s.shift = a.shift
          where a.run_id = ${run} group by a.centre_id, a.shift having count(*) > max(s.capacity)) x`),
        seatsBeyondCapacity: await q(sql`select count(*)::int as n from assignments a
          join slots s on s.run_id = a.run_id and s.centre_id = a.centre_id and s.shift = a.shift
          where a.run_id = ${run} and a.seat_no > s.capacity`),
        counterDisagreesWithSeats: await q(sql`select count(*)::int as n from slots s where s.run_id = ${run}
          and s.used <> (select count(*) from assignments a where a.run_id = s.run_id and a.centre_id = s.centre_id and a.shift = s.shift)`),
      };
      const inv3 = {
        eligibleInRun: pub.eligible ?? 0,
        seatsInRun: await q(sql`select count(*)::int as n from assignments where run_id = ${run}`),
        unplaced: pub.unplaced ?? 0,
        candidatesWithTwoSeats: await q(sql`select count(*)::int as n from (
          select candidate_id from assignments where run_id = ${run} group by candidate_id having count(*) > 1) x`),
        accessibleNotOnGroundFloor: await q(sql`select count(*)::int as n from assignments a
          join candidates c on c.candidate_id = a.candidate_id
          join slots s on s.run_id = a.run_id and s.centre_id = a.centre_id and s.shift = a.shift
          where a.run_id = ${run} and c.needs_ground and a.seat_no > s.ground_capacity`),
        scribeAtCentreWithoutScribe: await q(sql`select count(*)::int as n from assignments a
          join candidates c on c.candidate_id = a.candidate_id join centres ce on ce.id = a.centre_id
          where a.run_id = ${run} and c.needs_scribe and not ce.scribe`),
        seatsAtCancelledCentre: await q(sql`select count(*)::int as n from assignments a join centres ce on ce.id = a.centre_id
          where a.run_id = ${run} and ce.status = 'cancelled'`),
        eligibleSinceRun: await q(sql`select count(*)::int as n from candidates c where c.has_application and c.fee_settled
          and not exists (select 1 from assignments a where a.run_id = ${run} and a.candidate_id = c.candidate_id)`),
      };
      const [verify] = await db
        .select()
        .from(runs)
        .where(sql`${runs.compareTo} = ${run} and ${runs.status} = 'done'`)
        .orderBy(desc(runs.finishedAt))
        .limit(1);
      const ok2 = Object.values(inv2).every((n) => n === 0);
      const ok3 =
        inv3.seatsInRun === inv3.eligibleInRun &&
        inv3.unplaced === 0 &&
        inv3.candidatesWithTwoSeats === 0 &&
        inv3.accessibleNotOnGroundFloor === 0 &&
        inv3.scribeAtCentreWithoutScribe === 0 &&
        inv3.seatsAtCancelledCentre === 0 &&
        (verify ? verify.matches === true : true);
      res.json({
        applicable: true,
        publishedRun: { id: pub.id, inputHash: pub.inputHash, outputHash: pub.outputHash },
        verifyRun: verify ? { id: verify.id, inputHash: verify.inputHash, outputHash: verify.outputHash, matches: verify.matches } : null,
        invariant2: { ok: ok2, checks: inv2 },
        invariant3: { ok: ok3, checks: inv3 },
      });
    }),
  );

  addAdminRoutes(app, db);
  finishApp(app);
  listen(app, envInt('PORT', 8080));
}
