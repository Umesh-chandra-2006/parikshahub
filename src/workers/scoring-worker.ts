// scoring-worker (belongs to scoring; uses only its database).
//  - keeps scoring's copy of every sheet (from sheet.received / sheet.read),
//    and scores a newly read sheet against the latest key of its shift;
//  - runs re-score jobs (scores.compute.requested) after a new key version;
//  - then, once every sheet is scored against the latest keys, computes the
//    next normalisation version and merit list.
// Every score insert is "on conflict do nothing" on (sheet, key version), so a
// redelivered job or a crash halfway never scores a sheet twice.
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { boot } from '../lib/service.js';
import { consume } from '../lib/bus.js';
import { env } from '../lib/config.js';
import { clock } from '../lib/clock.js';
import { firstTime } from '../lib/outbox.js';
import { serviceToken } from '../lib/auth.js';
import { countJobAndMaybeCrash } from '../lib/crash.js';
import { currentTrace } from '../lib/trace.js';
import { log } from '../lib/log.js';
import { busy } from '../lib/ops.js';
import type { Tx } from '../lib/db.js';
import { attendance, keys, scores, sheets } from '../services/scoring/schema.js';
import { raiseAlert } from '../lib/alerts.js';
import { readSheetRead } from '../lib/event-versions.js';
import { scoreSheet } from '../services/scoring/rules.js';
import { maybeNormalise, NORMALISATION_FAULT } from '../services/scoring/normalise.js';

export const SHIFT_LOCK = 7400; // shared by sheet intake, exclusive while a key version is published

type SheetRow = typeof sheets.$inferSelect;

/** Scores read sheets of present candidates only: a sheet without attendance waits, an absent candidate's sheet is never scored. */
export async function scoreRows(tx: Tx, rows: SheetRow[], shift: number, version: number, items: string[]): Promise<number> {
  const read = rows.filter((r) => r.answers !== null && r.shift === shift);
  if (read.length === 0) return 0;
  const present = new Set(
    (await tx.select({ id: attendance.candidateId }).from(attendance)
      .where(and(eq(attendance.shift, shift), eq(attendance.status, 'present'), inArray(attendance.candidateId, read.map((r) => r.candidateId))))).map((r) => r.id),
  );
  const values = read
    .filter((r) => present.has(r.candidateId))
    .map((r) => {
      const s = scoreSheet(r.answers!, items);
      return { sheetId: r.sheetId, keyVersion: version, shift, candidateId: r.candidateId, ...s, imageKey: r.imageKey, sha256: r.sha256, computedAt: clock.now() };
    });
  if (values.length === 0) return 0;
  return (await tx.insert(scores).values(values).onConflictDoNothing().returning({ id: scores.sheetId })).length;
}

export async function main(): Promise<void> {
  const { db, pool, bus, redis } = await boot({ service: 'scoring', relay: true });
  const applicationsUrl = env('APPLICATIONS_URL', 'http://applications:8080');
  const sessionKey = env('SESSION_KEY');

  async function fetchMeritData(ids: string[]) {
    const r = await fetch(`${applicationsUrl}/internal/merit-data`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${serviceToken(sessionKey, 'scoring-worker')}`, 'x-trace-id': currentTrace().traceId },
      body: JSON.stringify({ candidateIds: ids }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) throw new Error(`applications merit-data: HTTP ${r.status}`);
    return ((await r.json()) as { candidates: { candidateId: string; applicationNo: string; dob: string }[] }).candidates;
  }

  // Normalisation is checked shortly after activity stops, and every 10 s as a safety net.
  // It runs outside any queue message, so it counts itself as busy while it is due or running:
  // the runner's "settled" check must not read a quiet platform in the middle of it.
  let timer: NodeJS.Timeout | undefined;
  const faultShift = async () => {
    const f = await redis.get(NORMALISATION_FAULT);
    return f === null ? null : Number(f);
  };
  const check = async () => {
    await busy(1).catch(() => {});
    await faultShift()
      .then((f) => maybeNormalise(pool, fetchMeritData, { faultShift: f }))
      .then(async (r) => {
        // The last attempt and its answer, so status (and a stuck test) can say why nothing was computed.
        await redis.set('normalise:last', JSON.stringify({ at: clock.now().toISOString(), ...r }));
        if (r.status === 'computed') log.info('normalisation version computed', r);
      })
      .catch((e) => log.error('normalisation failed, will retry', { err: String(e) }))
      .finally(() => busy(-1).catch(() => {}));
  };
  // One busy mark per pending timer: taken when a timer is set with none pending, given back after its check.
  const soon = () => {
    if (timer) clearTimeout(timer);
    else void busy(1).catch(() => {});
    timer = setTimeout(() => {
      timer = undefined;
      void check().finally(() => busy(-1).catch(() => {}));
    }, 1500);
  };
  setInterval(check, 10_000).unref();

  await consume(bus, {
    queue: 'scoring-worker.sheets',
    bindings: ['sheet.received', 'sheet.read', 'attendance.recorded'],
    prefetch: 16,
    handler: async (e) => {
      if (e.type === 'attendance.recorded') return onAttendance(e.payload as Attendance);
      // sheet.read comes in more than one shape (old and new scan-workers side by side); one reader for all.
      const p: { sheetId: string; candidateId: string; shift: number; imageKey: string; sha256: string; answers?: string } =
        e.type === 'sheet.read' ? readSheetRead(e) : (e.payload as any);
      // Returns the attendance record if this read sheet belongs to a candidate marked absent (it is flagged, not scored).
      const absent = await db.transaction(async (tx) => {
        if (!(await firstTime(tx, 'scoring-worker.sheets', e.eventId))) return;
        await tx.execute(sql`select pg_advisory_xact_lock_shared(${SHIFT_LOCK}, ${p.shift})`);
        const row = { sheetId: p.sheetId, candidateId: p.candidateId, shift: p.shift, imageKey: p.imageKey, sha256: p.sha256, answers: p.answers ?? null };
        // Events may arrive in either order: the answers are set once and never replaced.
        await tx
          .insert(sheets)
          .values(row)
          .onConflictDoUpdate({ target: sheets.sheetId, set: { answers: sql`coalesce(${sheets.answers}, excluded.answers)` } });
        if (e.type !== 'sheet.read') return;
        const [a] = await tx.select().from(attendance).where(and(eq(attendance.candidateId, p.candidateId), eq(attendance.shift, p.shift)));
        const [latest] = await tx.select().from(keys).where(eq(keys.shift, p.shift)).orderBy(sql`${keys.version} desc`).limit(1);
        if (latest) {
          const [stored] = await tx.select().from(sheets).where(eq(sheets.sheetId, p.sheetId));
          await scoreRows(tx, [stored], p.shift, latest.version, latest.items);
        } // else scored when the first key for this shift is published
        return a?.status === 'absent' ? a : undefined;
      });
      if (absent) await raiseAlert('sheet-from-absent-candidate', { sheetId: p.sheetId, candidateId: p.candidateId, shift: p.shift, centreId: absent.centreId });
      soon();
    },
  });

  // Attendance, possibly hours late and out of order: for each candidate and shift the record with
  // the highest centre sequence wins. A candidate who becomes present has their read sheet scored now;
  // one who becomes absent has their sheet flagged (never scored), and someone is told.
  type Attendance = { centreId: number; shift: number; records: { candidateId: string; status: string; seq: number }[] };
  // No inbox needed: applying the same record again changes no row (its seq is not higher), so it scores and tells nobody twice.
  async function onAttendance(a: Attendance): Promise<void> {
    const latest = new Map<string, { status: string; seq: number }>();
    for (const r of a.records) if ((latest.get(r.candidateId)?.seq ?? 0) < r.seq) latest.set(r.candidateId, r);
    const ids = [...latest.keys()];
    const changed = await db.transaction(async (tx) => {
      // Exclusive, as sheet intake takes this lock shared: otherwise a sheet read at the same moment
      // checks attendance before this commits, this looks for sheets before that commits, and the
      // sheet is never scored (seen in CI: one sheet unscored, normalisation waiting for ever).
      await tx.execute(sql`select pg_advisory_xact_lock(${SHIFT_LOCK}, ${a.shift})`);
      const applied = (await tx.execute(sql`insert into attendance (candidate_id, shift, seq, status, centre_id)
          select x.id, ${a.shift}, x.seq, x.status, ${a.centreId}
          from unnest(${`{${ids.join(',')}}`}::uuid[], ${`{${ids.map((i) => latest.get(i)!.seq).join(',')}}`}::int[], ${`{${ids.map((i) => latest.get(i)!.status).join(',')}}`}::text[]) as x(id, seq, status)
        on conflict (candidate_id, shift) do update set seq = excluded.seq, status = excluded.status, centre_id = excluded.centre_id
          where attendance.seq < excluded.seq
        returning candidate_id, status`)).rows as { candidate_id: string; status: string }[];
      if (applied.length === 0) return [];
      const touched = await tx.select().from(sheets).where(and(eq(sheets.shift, a.shift), inArray(sheets.candidateId, applied.map((r) => r.candidate_id))));
      const [key] = await tx.select().from(keys).where(eq(keys.shift, a.shift)).orderBy(sql`${keys.version} desc`).limit(1);
      if (key) await scoreRows(tx, touched, a.shift, key.version, key.items);
      const absent = new Set(applied.filter((r) => r.status === 'absent').map((r) => r.candidate_id));
      return touched.filter((s) => absent.has(s.candidateId) && s.answers !== null);
    });
    for (const s of changed) await raiseAlert('sheet-from-absent-candidate', { sheetId: s.sheetId, candidateId: s.candidateId, shift: s.shift, centreId: a.centreId });
    soon();
  }

  await consume(bus, {
    queue: 'scoring-worker.compute',
    bindings: ['scores.compute.requested', 'normalisation.recompute.requested'],
    prefetch: 2,
    handler: async (e) => {
      if (e.type === 'normalisation.recompute.requested') {
        // A person found a published normalisation wrong and ordered a correction (scenario 14).
        const { corrects, reason } = e.payload as { corrects: number; reason: string };
        const r = await maybeNormalise(pool, fetchMeritData, { correct: { corrects, reason }, faultShift: await faultShift() });
        if (r.status === 'busy') throw new Error('normalisation busy; the correction will be tried again');
        log.info('normalisation correction', { corrects, ...r });
        return;
      }
      const p = e.payload as { shift: number; keyVersion: number; sheetIds: string[] };
      const [key] = await db.select().from(keys).where(and(eq(keys.shift, p.shift), eq(keys.version, p.keyVersion)));
      if (!key) throw new Error(`key ${p.shift}/${p.keyVersion} not found`);
      const n = await db.transaction(async (tx) => {
        const rows = await tx.select().from(sheets).where(and(inArray(sheets.sheetId, p.sheetIds), isNotNull(sheets.answers)));
        const scored = await scoreRows(tx, rows, p.shift, p.keyVersion, key.items);
        // Crash switch: counted per job, fired with this job's scores written but not committed,
        // so a kill really lands halfway through a job (Postgres rolls it back; the job is redelivered).
        await countJobAndMaybeCrash(redis, 'scoring-worker');
        return scored;
      });
      log.info('scored a batch', { shift: p.shift, keyVersion: p.keyVersion, sheets: p.sheetIds.length, newScores: n });
      soon();
    },
  });
}
