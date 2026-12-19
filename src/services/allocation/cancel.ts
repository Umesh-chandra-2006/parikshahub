// Cancelling a centre after the allocation is published (decision 6): its
// candidates keep their shift and move to spare seats only; nobody else moves.
// Accessible candidates are placed first, on ground-floor seats, at a centre
// with a scribe room if they need one. Districts are tried in the candidate's
// preference order, then nearest to their first preference; within a district,
// the centre with most free seats in that shift (ties: lower centre ID).
// All or nothing: if anyone cannot be placed, nothing moves and a person decides.
import { sql } from 'drizzle-orm';
import type { Tx } from '../../lib/db.js';
import { clock } from '../../lib/clock.js';
import { makeEvent } from '../../lib/envelope.js';
import { emit } from '../../lib/outbox.js';
import { newId } from '../../lib/trace.js';

export type CancelResult = { moveId: string; moved: number; unplaceable: string[] };

export async function cancelCentre(tx: Tx, runId: string, centreId: number, reason: string): Promise<CancelResult> {
  const r = await moveCandidates(tx, runId, sql`a.centre_id = ${centreId}`, centreId, reason);
  if (r.unplaceable.length === 0) await tx.execute(sql`update centres set status = 'cancelled' where id = ${centreId}`);
  return r;
}

/** Moves one candidate to a spare seat at another centre, same shift (a person's request, a room problem). */
export async function moveOne(tx: Tx, runId: string, candidateId: string, reason: string): Promise<CancelResult> {
  const [{ centre_id }] = (await tx.execute(sql`select centre_id from assignments where run_id = ${runId} and candidate_id = ${candidateId}`)).rows as { centre_id: number }[];
  return moveCandidates(tx, runId, sql`a.candidate_id = ${candidateId}`, centre_id, reason);
}

/** Moves the selected candidates of the published run away from centre `away`, by the rules above. */
async function moveCandidates(tx: Tx, runId: string, which: ReturnType<typeof sql>, away: number, reason: string): Promise<CancelResult> {
  const centreId = away;
  const rows = async <T = any>(q: ReturnType<typeof sql>) => (await tx.execute(q)).rows as T[];
  const dists = await rows<{ id: number; x: number; y: number }>(sql`select id, x, y from districts`);
  const pos = new Map(dists.map((d) => [d.id, d]));
  const movers = await rows(sql`select a.candidate_id, a.shift, a.seat_no, a.centre_id as from_centre, c.application_no, c.pref1, c.pref2, c.pref3, c.needs_ground, c.needs_scribe
    from assignments a join candidates c on c.candidate_id = a.candidate_id
    where a.run_id = ${runId} and ${which}
    order by c.needs_scribe desc, c.needs_ground desc, c.applied_at, c.application_no`);
  const slots = await rows(sql`select s.centre_id, s.shift, s.capacity, s.ground_capacity, s.used, ce.district, ce.scribe, ce.code, d.name as district_name
    from slots s join centres ce on ce.id = s.centre_id join districts d on d.id = ce.district
    where s.run_id = ${runId} and ce.status = 'active' and ce.id <> ${centreId} and s.used < s.capacity`);
  const key = (c: number, s: number) => `${c}/${s}`;
  const taken = new Map<string, Set<number>>();
  for (const r of await rows(sql`select centre_id, shift, array_agg(seat_no) as seats from assignments a
      where a.run_id = ${runId} and exists (select 1 from slots s join centres ce on ce.id = s.centre_id
        where s.run_id = a.run_id and s.centre_id = a.centre_id and s.shift = a.shift and ce.status = 'active' and s.used < s.capacity)
      group by 1, 2`)) taken.set(key(r.centre_id, r.shift), new Set(r.seats as number[]));
  const slot = new Map(slots.map((s) => [key(s.centre_id, s.shift), { ...s, free: s.capacity - s.used, taken: taken.get(key(s.centre_id, s.shift)) ?? new Set<number>() }]));

  const freeSeat = (s: any, ground: boolean): number | null => {
    if (ground) {
      for (let n = 1; n <= s.ground_capacity; n++) if (!s.taken.has(n)) return n;
      return null;
    }
    for (let n = s.ground_capacity + 1; n <= s.capacity; n++) if (!s.taken.has(n)) return n;
    for (let n = 1; n <= s.ground_capacity; n++) if (!s.taken.has(n)) return n; // ground seats left over, last
    return null;
  };
  const order = (m: any): number[] => {
    const first = pos.get(m.pref1)!;
    const prefs = [m.pref1, m.pref2, m.pref3];
    const rest = dists.filter((d) => !prefs.includes(d.id)).sort((a, b) => Math.hypot(a.x - first.x, a.y - first.y) - Math.hypot(b.x - first.x, b.y - first.y) || a.id - b.id);
    return [...new Set([...prefs, ...rest.map((d) => d.id)])];
  };

  const placed: { m: any; to: any; seat: number }[] = [];
  const unplaceable: string[] = [];
  for (const m of movers) {
    let done = false;
    for (const d of order(m)) {
      const options = [...slot.values()]
        .filter((s) => s.district === d && s.shift === m.shift && s.free > 0 && (!m.needs_scribe || s.scribe))
        .map((s) => ({ s, seat: freeSeat(s, m.needs_ground) }))
        .filter((o) => o.seat !== null)
        .sort((a, b) => b.s.free - a.s.free || a.s.centre_id - b.s.centre_id);
      if (options.length === 0) continue;
      const { s, seat } = options[0];
      s.taken.add(seat!);
      s.free--;
      placed.push({ m, to: s, seat: seat! });
      done = true;
      break;
    }
    if (!done) unplaceable.push(m.application_no);
  }
  const moveId = newId();
  if (unplaceable.length > 0) return { moveId, moved: 0, unplaceable };

  const now = clock.now();
  for (const p of placed) {
    await tx.execute(sql`update assignments set centre_id = ${p.to.centre_id}, seat_no = ${p.seat}, fallback = false
      where run_id = ${runId} and candidate_id = ${p.m.candidate_id}`);
  }
  // Seat counters: the database still refuses any overfill (used <= capacity).
  const byOld = new Map<number, number>();
  const byNew = new Map<string, number>();
  for (const p of placed) {
    byOld.set(p.m.shift, (byOld.get(p.m.shift) ?? 0) + 1);
    const k = key(p.to.centre_id, p.m.shift);
    byNew.set(k, (byNew.get(k) ?? 0) + 1);
  }
  for (const [shift, n] of byOld) await tx.execute(sql`update slots set used = used - ${n} where run_id = ${runId} and centre_id = ${centreId} and shift = ${shift}`);
  for (const [k, n] of byNew) {
    const [c, s] = k.split('/').map(Number);
    await tx.execute(sql`update slots set used = used + ${n} where run_id = ${runId} and centre_id = ${c} and shift = ${s}`);
  }
  const moved = placed.map((p) => ({ candidateId: p.m.candidate_id, applicationNo: p.m.application_no, fromCentreId: centreId, toCentreId: p.to.centre_id, centreCode: p.to.code, district: p.to.district_name as string, shift: p.m.shift, fromSeat: p.m.seat_no, seatNo: p.seat }));
  for (let i = 0; i < moved.length; i += 1000) {
    const part = moved.slice(i, i + 1000);
    await tx.execute(sql`insert into moves (move_id, run_id, candidate_id, from_centre_id, to_centre_id, shift, from_seat, to_seat, reason, moved_at)
      select ${moveId}::uuid, ${runId}::uuid, x."candidateId", x."fromCentreId", x."toCentreId", x.shift, x."fromSeat", x."seatNo", ${reason}, ${now.toISOString()}::timestamptz
      from jsonb_to_recordset(${JSON.stringify(part)}::jsonb) as x("candidateId" uuid, "fromCentreId" int, "toCentreId" int, shift smallint, "fromSeat" int, "seatNo" int)`);
    // The new seats reach admit cards like any published seat (a newer publishedSeq), and cards are reissued urgently there.
    await emit(tx, makeEvent('seats.allocated', 1, runId, 1, {
      runId, publishedSeq: clock.nowMs(), batch: i / 1000, batches: Math.ceil(moved.length / 1000), reason: `centre ${centreId} cancelled`,
      seats: part.map((m) => ({ candidateId: m.candidateId, applicationNo: m.applicationNo, centreId: m.toCentreId, centreCode: m.centreCode, district: m.district, shift: m.shift, seatNo: m.seatNo })),
    }));
  }
  await emit(tx, makeEvent('candidates.moved', 1, moveId, 1, { moveId, centreId, reason, moves: moved.map((m) => ({ candidateId: m.candidateId, toCentreId: m.toCentreId, shift: m.shift, seatNo: m.seatNo })) }));
  return { moveId, moved: moved.length, unplaceable };
}
