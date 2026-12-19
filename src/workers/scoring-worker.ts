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
import { keys, scores, sheets } from '../services/scoring/schema.js';
import { scoreSheet } from '../services/scoring/rules.js';
import { maybeNormalise } from '../services/scoring/normalise.js';

export const SHIFT_LOCK = 7400; // shared by sheet intake, exclusive while a key version is published

type SheetRow = typeof sheets.$inferSelect;

export async function scoreRows(tx: Tx, rows: SheetRow[], shift: number, version: number, items: string[]): Promise<number> {
  const values = rows
    .filter((r) => r.answers !== null && r.shift === shift)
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
  const check = async () => {
    await busy(1).catch(() => {});
    await maybeNormalise(pool, fetchMeritData)
      .then((r) => r.status === 'computed' && log.info('normalisation version computed', r))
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
    bindings: ['sheet.received', 'sheet.read'],
    prefetch: 16,
    handler: async (e) => {
      const p = e.payload as { sheetId: string; candidateId: string; shift: number; imageKey: string; sha256: string; answers?: string };
      await db.transaction(async (tx) => {
        if (!(await firstTime(tx, 'scoring-worker.sheets', e.eventId))) return;
        await tx.execute(sql`select pg_advisory_xact_lock_shared(${SHIFT_LOCK}, ${p.shift})`);
        const row = { sheetId: p.sheetId, candidateId: p.candidateId, shift: p.shift, imageKey: p.imageKey, sha256: p.sha256, answers: p.answers ?? null };
        // Events may arrive in either order: the answers are set once and never replaced.
        await tx
          .insert(sheets)
          .values(row)
          .onConflictDoUpdate({ target: sheets.sheetId, set: { answers: sql`coalesce(${sheets.answers}, excluded.answers)` } });
        if (e.type !== 'sheet.read') return;
        const [latest] = await tx.select().from(keys).where(eq(keys.shift, p.shift)).orderBy(sql`${keys.version} desc`).limit(1);
        if (!latest) return; // scored when the first key for this shift is published
        const [stored] = await tx.select().from(sheets).where(eq(sheets.sheetId, p.sheetId));
        await scoreRows(tx, [stored], p.shift, latest.version, latest.items);
      });
      soon();
    },
  });

  await consume(bus, {
    queue: 'scoring-worker.compute',
    bindings: ['scores.compute.requested'],
    prefetch: 2,
    handler: async (e) => {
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
