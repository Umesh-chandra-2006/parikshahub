// Scoring service: answer keys (versioned data), scores, normalisation
// versions, merit lists and publications. Heavy work runs in scoring-worker.
//
// The long process "revised key -> re-score -> re-normalise -> publish" is
// driven by events: publishing a key version writes its re-score jobs to the
// outbox in the same transaction; the worker scores them and, once every sheet
// is scored against the latest keys, writes a new normalisation version. A
// publication is accepted only for a complete, current normalisation.
// If a step fails, its message retries with back-off and then dead-letters
// with an alert; nothing later runs on partial data, because each step checks
// completeness itself. /admin/scoring/status shows where the process is.
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { boot } from '../../lib/service.js';
import { env, envInt } from '../../lib/config.js';
import { serviceToken } from '../../lib/auth.js';
import { raiseAlert } from '../../lib/alerts.js';
import { finishApp, h, HttpError, listen, makeApp, requireRole } from '../../lib/http.js';
import { clock } from '../../lib/clock.js';
import { makeEvent } from '../../lib/envelope.js';
import { emit } from '../../lib/outbox.js';
import { addAdminRoutes, addFaultRoutes, resetAllowed } from '../../lib/admin.js';
import { currentTrace } from '../../lib/trace.js';
import { QUESTIONS } from '../../lib/omr.js';
import { keys, marks, normalisations, objectionDecisions, objections, publications, scores, sheets } from './schema.js';
import { consume } from '../../lib/bus.js';
import { firstTime } from '../../lib/outbox.js';
import { newId } from '../../lib/trace.js';
import { DROPPED, explainChange } from './rules.js';
import { currentInputs, meritHashSql, PRESENT } from './normalise.js';
import { rebuildMerit } from './rebuild.js';

const JOB = 500;
const SHIFT_LOCK = 7400;
const LATEST = sql.raw(`latest as (select distinct on (shift) shift, version, kind from keys order by shift, version desc)`);

export async function main(): Promise<void> {
  const { db, pool, redis, bus } = await boot({ service: 'scoring', relay: true });
  const app = makeApp();
  const one = async <T = any>(s: ReturnType<typeof sql>) => (await db.execute(s)).rows[0] as T;

  const KeyBody = z.object({
    shift: z.number().int().min(0).max(2),
    kind: z.enum(['provisional', 'final']),
    items: z.array(z.string().regex(/^(#|[ABCD]{1,4})$/)).length(QUESTIONS),
    reason: z.string().min(3).max(500),
  });

  // A subject expert publishes a key version. Its re-score jobs are written in the same transaction.
  app.post(
    '/admin/keys',
    requireRole('subject_expert', 'reviewer'),
    h(async (req, res) => {
      const k = KeyBody.parse(req.body);
      const out = await db.transaction(async (tx) => {
        // Exclusive per shift: no sheet can be taken in while the key changes, so none is missed.
        await tx.execute(sql`select pg_advisory_xact_lock(${SHIFT_LOCK}, ${k.shift})`);
        const { v } = (await tx.execute(sql`select coalesce(max(version), 0) + 1 as v from keys where shift = ${k.shift}`)).rows[0] as { v: number };
        await tx.insert(keys).values({ ...k, version: v, publishedBy: req.principal!.sub, publishedAt: clock.now() });
        await emit(tx, makeEvent('answer_key.published', 1, `key-${k.shift}`, v, { shift: k.shift, version: v, kind: k.kind, reason: k.reason, items: k.items }));
        const t = currentTrace();
        const jobs = await tx.execute(sql`
          insert into outbox (event_id, type, envelope)
          select b.id, 'scores.compute.requested', jsonb_build_object('eventId', b.id, 'type', 'scores.compute.requested', 'version', 1,
            'aggregateId', ${`key-${k.shift}`}::text, 'aggregateVersion', ${v}::int, 'traceId', ${t.traceId}::text,
            'causationId', ${t.causationId ?? null}::text, 'occurredAt', ${clock.now().toISOString()}::text, 'producer', 'scoring',
            'payload', jsonb_build_object('shift', ${k.shift}::int, 'keyVersion', ${v}::int, 'sheetIds', b.ids))
          from (select gen_random_uuid() as id, g.ids from (select (rn - 1) / ${JOB} as n, jsonb_agg(sheet_id order by rn) as ids
                from (select sheet_id, row_number() over (order by sheet_id) as rn from sheets where shift = ${k.shift}) x group by 1) g) b
          returning 1`);
        return { version: v, rescoreJobs: jobs.rows.length };
      });
      res.status(201).json(out);
    }),
  );

  // Keys are public once published (candidates object to them).
  app.get(
    '/keys',
    h(async (_req, res) => res.json(await db.select().from(keys).orderBy(asc(keys.shift), asc(keys.version)))),
  );

  async function status() {
    const perShift = (
      await db.execute(sql`with ${LATEST} select l.shift, l.version as "keyVersion", l.kind,
        (select count(*)::int from sheets s where s.shift = l.shift) as "allSheets",
        (select count(*)::int from sheets s where s.shift = l.shift and ${sql.raw(PRESENT('s'))}) as sheets,
        (select count(*)::int from sheets s where s.shift = l.shift and not exists (select 1 from attendance a where a.candidate_id = s.candidate_id and a.shift = s.shift)) as "awaitingAttendance",
        (select count(*)::int from sheets s join attendance a on a.candidate_id = s.candidate_id and a.shift = s.shift and a.status = 'absent' where s.shift = l.shift) as "flaggedAbsent",
        (select count(*)::int from sheets s where s.shift = l.shift and s.answers is null and ${sql.raw(PRESENT('s'))}) as unread,
        (select count(*)::int from scores sc where sc.shift = l.shift and sc.key_version = l.version and ${sql.raw(PRESENT('sc'))}) as scored
        from latest l order by l.shift`)
    ).rows;
    const [norm] = await db.select().from(normalisations).orderBy(desc(normalisations.version)).limit(1);
    const pubs = await db.select().from(publications).orderBy(asc(publications.revision));
    const { n: allSheets } = (await db.execute(sql`select count(*)::int as n from sheets`)).rows[0] as { n: number };
    const complete = allSheets === perShift.reduce((t: number, s: any) => t + s.allSheets, 0) && perShift.every((s: any) => s.unread === 0 && s.scored === s.sheets && s.awaitingAttendance === 0);
    // Current means computed on exactly today's inputs, not merely on the same key versions.
    const now = await currentInputs(async (q) => (await db.execute(sql.raw(q))).rows);
    const current = !!norm && complete && norm.inputHash === now.inputHash;
    const sum = (f: string) => perShift.reduce((t: number, s: any) => t + s[f], 0);
    return { perShift, awaitingAttendance: sum('awaitingAttendance'), flaggedAbsent: sum('flaggedAbsent'), latestNormalisation: norm ? { ...norm } : null, latestNormalisationIsCurrent: current, publications: pubs };
  }

  app.get('/admin/scoring/status', requireRole('controller', 'reviewer', 'subject_expert'), h(async (_req, res) => res.json(await status())));

  // Publish results: only for a complete, current normalisation; final needs final keys for every shift.
  app.post(
    '/admin/publications',
    requireRole('controller', 'reviewer'),
    h(async (req, res) => {
      const b = z.object({ kind: z.enum(['provisional', 'final']), announceAt: z.string().datetime(), reason: z.string().min(3).max(500) }).parse(req.body);
      const announceAt = new Date(b.announceAt);
      if (announceAt.getTime() < (await clock.freshNowMs())) throw new HttpError(400, 'the announced minute must not be in the past');
      const st = await status();
      if (!st.latestNormalisation || !st.latestNormalisationIsCurrent) {
        throw new HttpError(409, 'not every sheet is scored against the latest keys and normalised yet: see /admin/scoring/status');
      }
      if (b.kind === 'final' && st.perShift.some((s: any) => s.kind !== 'final')) throw new HttpError(409, 'a final result needs a final key for every shift');
      const norm = st.latestNormalisation;
      const [dup] = await db.select().from(publications).where(and(eq(publications.kind, b.kind), eq(publications.normVersion, norm.version)));
      if (dup) throw new HttpError(409, `normalisation ${norm.version} is already published as revision ${dup.revision} (${b.kind})`);
      const rev = await db.transaction(async (tx) => {
        const { r } = (await tx.execute(sql`select coalesce(max(revision), 0) + 1 as r from publications`)).rows[0] as { r: number };
        await tx.insert(publications).values({
          revision: r,
          kind: b.kind,
          normVersion: norm.version,
          meritHash: norm.meritHash,
          announceAt,
          reason: b.reason,
          createdBy: req.principal!.sub,
          createdAt: clock.now(),
        });
        await emit(tx, makeEvent('result.publication.scheduled', 1, `publication-${r}`, 1, { revision: r, kind: b.kind, normVersion: norm.version, meritHash: norm.meritHash, announceAt: b.announceAt, reason: b.reason }));
        return r;
      });
      res.status(201).json({ revision: rev, normVersion: norm.version, announceAt: b.announceAt });
    }),
  );

  /**
   * A candidate's own results, only from publications whose announced minute
   * has passed, with the reason for every change between them: which
   * questions' keys changed or were dropped, and how the normalisation moved.
   */
  app.get(
    '/scores/me',
    requireRole('candidate'),
    h(async (req, res) => {
      const me = req.principal!.candidateId!;
      const now = new Date(await clock.freshNowMs());
      const pubs = await db.select().from(publications).where(sql`${publications.announceAt} <= ${now.toISOString()}`).orderBy(asc(publications.revision));
      if (pubs.length === 0) return res.json({ publications: [], message: 'No result has been published yet.' });
      const out = [];
      let prev: { score: any; norm: any; mark: any; items: string[] } | null = null;
      for (const p of pubs) {
        const [norm] = await db.select().from(normalisations).where(eq(normalisations.version, p.normVersion));
        const [mark] = await db.select().from(marks).where(and(eq(marks.normVersion, p.normVersion), eq(marks.candidateId, me)));
        if (!mark) {
          out.push({ revision: p.revision, kind: p.kind, announceAt: p.announceAt, reason: p.reason, result: null, note: 'No scored answer sheet for you (absent, or not yet scored).' });
          continue;
        }
        const [score] = await db.select().from(scores).where(and(eq(scores.sheetId, mark.sheetId), eq(scores.keyVersion, mark.keyVersion)));
        const [key] = await db.select().from(keys).where(and(eq(keys.shift, mark.shift), eq(keys.version, mark.keyVersion)));
        const [sheet] = await db.select().from(sheets).where(eq(sheets.sheetId, mark.sheetId));
        const stats = norm.shiftStats[String(mark.shift)];
        const result = {
          shift: mark.shift,
          rawMarks: score.rawQ / 4,
          correct: score.correct,
          wrong: score.wrong,
          blank: score.blank,
          dropped: score.dropped,
          normalisedMarks: mark.normalisedC / 100,
          rank: mark.rank,
          trace: { sheetId: mark.sheetId, imageSha256: score.sha256, keyVersion: mark.keyVersion, normalisationVersion: p.normVersion },
          normalisation: { shiftMean: stats.mean, shiftSd: stats.sd, overallMean: norm.overallMean, overallSd: norm.overallSd },
        };
        let changes = null;
        if (prev) {
          changes = {
            questions: prev.score.keyVersion === score.keyVersion ? [] : explainChange(sheet.answers!, prev.items, key.items, prev.score.outcomes, score.outcomes),
            rawMarksChange: (score.rawQ - prev.score.rawQ) / 4,
            normalisedChange: (mark.normalisedC - prev.mark.normalisedC) / 100,
            normalisationChanged: prev.norm.version !== norm.version,
            why:
              prev.norm.version === norm.version
                ? 'same normalisation'
                : 'normalised marks are recomputed from every sheet: the shift and overall mean and standard deviation changed',
          };
        }
        out.push({ revision: p.revision, kind: p.kind, announceAt: p.announceAt, reason: p.reason, result, changesFromPrevious: changes });
        prev = { score, norm, mark, items: key.items };
      }
      res.json({ publications: out });
    }),
  );

  const Page = z.object({ offset: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(10_000).default(1000) });

  app.get(
    '/admin/scores',
    requireRole('reviewer'),
    h(async (req, res) => {
      const q = Page.extend({ shift: z.coerce.number().int(), keyVersion: z.coerce.number().int() }).parse(req.query);
      const rows = await db
        .select({ sheetId: scores.sheetId, candidateId: scores.candidateId, rawQ: scores.rawQ, wrong: scores.wrong, outcomes: scores.outcomes, imageKey: scores.imageKey, sha256: scores.sha256 })
        .from(scores)
        .where(and(eq(scores.shift, q.shift), eq(scores.keyVersion, q.keyVersion)))
        .orderBy(asc(scores.sheetId))
        .offset(q.offset)
        .limit(q.limit);
      res.json({ scores: rows });
    }),
  );

  app.get(
    '/admin/marks',
    requireRole('reviewer'),
    h(async (req, res) => {
      const q = Page.extend({ normVersion: z.coerce.number().int() }).parse(req.query);
      const rows = await db
        .select({ candidateId: marks.candidateId, applicationNo: marks.applicationNo, shift: marks.shift, rawQ: marks.rawQ, normalisedC: marks.normalisedC, rank: marks.rank })
        .from(marks)
        .where(eq(marks.normVersion, q.normVersion))
        .orderBy(asc(marks.rank))
        .offset(q.offset)
        .limit(q.limit);
      res.json({ marks: rows });
    }),
  );

  // Invariants 4 to 7, scoring side.
  app.get(
    '/admin/invariants',
    requireRole('reviewer'),
    h(async (_req, res) => {
      const n = async (s: ReturnType<typeof sql>) => (await one<{ n: number }>(s)).n;
      const inv4 = {
        sheetsKnown: await n(sql`select count(*)::int as n from sheets`),
        scoredTwiceAgainstOneKey: await n(sql`select count(*)::int as n from (select 1 from scores group by sheet_id, key_version having count(*) > 1) x`),
        twoSheetsOneCandidateShift: await n(sql`select count(*)::int as n from (select 1 from sheets group by candidate_id, shift having count(*) > 1) x`),
      };
      const inv5 = {
        scores: await n(sql`select count(*)::int as n from scores`),
        scoresWithoutImageTrace: await n(sql`select count(*)::int as n from scores sc left join sheets s on s.sheet_id = sc.sheet_id
          where sc.image_key = '' or sc.sha256 = '' or s.sheet_id is null or s.sha256 <> sc.sha256`),
        scoresWithUnknownKeyVersion: await n(sql`select count(*)::int as n from scores sc where not exists (select 1 from keys k where k.shift = sc.shift and k.version = sc.key_version)`),
        marksWithoutScore: await n(sql`select count(*)::int as n from marks m where not exists (select 1 from scores sc where sc.sheet_id = m.sheet_id and sc.key_version = m.key_version)`),
        marksWithUnknownNormalisation: await n(sql`select count(*)::int as n from marks m where not exists (select 1 from normalisations v where v.version = m.norm_version)`),
        marksNotMatchingTheirScore: await n(sql`select count(*)::int as n from marks m join scores sc on sc.sheet_id = m.sheet_id and sc.key_version = m.key_version where sc.raw_q <> m.raw_q`),
      };
      const pubs = await db.select().from(publications).orderBy(asc(publications.revision));
      let finalOnProvisionalKey = 0, incompleteNormalisation = 0, meritChangedSilently = 0, gapsInRevisions = 0, missingReason = 0;
      for (const [i, p] of pubs.entries()) {
        if (p.revision !== i + 1) gapsInRevisions++;
        if (!p.reason) missingReason++;
        const [norm] = await db.select().from(normalisations).where(eq(normalisations.version, p.normVersion));
        if (p.kind === 'final') {
          for (const [shift, v] of Object.entries(norm.keyVersions)) {
            const [k] = await db.select().from(keys).where(and(eq(keys.shift, Number(shift)), eq(keys.version, v)));
            if (k?.kind !== 'final') finalOnProvisionalKey++;
          }
        }
        const scored = await n(sql`select count(*)::int as n from marks where norm_version = ${p.normVersion}`);
        if (scored !== norm.sheets) incompleteNormalisation++;
        const { merit } = (await pool.query(meritHashSql, [p.normVersion])).rows[0];
        if (merit !== p.meritHash) meritChangedSilently++;
      }
      const inv6 = { publications: pubs.length, finalOnProvisionalKey, incompleteNormalisation };
      const inv7 = { gapsInRevisions, missingReason, meritChangedSilently };
      const zero = (o: Record<string, number>, skip: string[] = []) => Object.entries(o).every(([k, v]) => skip.includes(k) || v === 0);
      res.json({
        invariant4: { ok: zero(inv4, ['sheetsKnown']), checks: inv4 },
        invariant5: { ok: zero(inv5, ['scores']), checks: inv5 },
        invariant6: { applicable: pubs.length > 0, ok: zero(inv6, ['publications']), checks: inv6 },
        invariant7: { applicable: pubs.length > 0, ok: zero(inv7), checks: inv7 },
      });
    }),
  );

  // Sheets flagged for a person: the candidate's latest attendance record says absent (scenario 15). Never scored.
  app.get(
    '/admin/sheets/flagged',
    requireRole('reviewer', 'scan_reviewer', 'controller'),
    h(async (_req, res) => {
      const rows = (await db.execute(sql`select s.sheet_id as "sheetId", s.candidate_id as "candidateId", s.shift, a.centre_id as "centreId", a.seq as "attendanceSeq",
          'candidate marked absent' as reason from sheets s join attendance a on a.candidate_id = s.candidate_id and a.shift = s.shift
        where a.status = 'absent' order by s.shift, s.sheet_id limit 10000`)).rows;
      res.json({ sheets: rows });
    }),
  );

  // ---------------------------------------------------------------- merit list rebuild (scenario 18)
  const sessionKey = env('SESSION_KEY');
  const auditUrl = env('AUDIT_URL', 'http://audit:8080');
  const applicationsUrl = env('APPLICATIONS_URL', 'http://applications:8080');
  const asService = () => ({ authorization: `Bearer ${serviceToken(sessionKey, 'scoring')}`, 'x-trace-id': currentTrace().traceId });

  /** Every event of the given types the audit service holds, oldest first, through its public history API. */
  async function history(types: string, aggregateId?: string) {
    const out: { type: string; payload: any }[] = [];
    for (let after = 0; ; ) {
      const r = await fetch(`${auditUrl}/admin/history?types=${types}&after=${after}&limit=500${aggregateId ? `&aggregateId=${encodeURIComponent(aggregateId)}` : ''}`, { headers: asService(), signal: AbortSignal.timeout(60_000) });
      if (!r.ok) throw new HttpError(502, `audit history: HTTP ${r.status}`);
      const page = (await r.json()) as { events: { type: string; payload: any }[]; last: number };
      out.push(...page.events);
      if (page.events.length < 500) return out;
      after = page.last;
    }
  }
  async function fetchMeritData(ids: string[]) {
    const r = await fetch(`${applicationsUrl}/internal/merit-data`, { method: 'POST', headers: { ...asService(), 'content-type': 'application/json' }, body: JSON.stringify({ candidateIds: ids }), signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new HttpError(502, `applications merit-data: HTTP ${r.status}`);
    return ((await r.json()) as { candidates: { candidateId: string; applicationNo: string; dob: string }[] }).candidates;
  }

  // The fault of scenario 18: the merit list (normalised marks and ranks) of one normalisation version is deleted.
  app.delete(
    '/admin/faults/merit/:normVersion',
    requireRole('reviewer'),
    h(async (req, res) => {
      if (!resetAllowed()) throw new HttpError(403, 'fault injection is disabled here');
      const v = z.coerce.number().int().min(1).parse(req.params.normVersion);
      const r = await pool.query('delete from marks where norm_version = $1', [v]);
      res.json({ normVersion: v, deleted: r.rowCount });
    }),
  );

  // Rebuild a merit list from history (see rebuild.ts). If the list still exists, the rebuilt one is only
  // compared with the published hash. A rebuilt list that does not match is never written, and raises an alert.
  app.post(
    '/admin/merit/rebuild',
    requireRole('reviewer', 'controller'),
    h(async (req, res) => {
      const { normVersion } = z.object({ normVersion: z.number().int().min(1) }).parse(req.body);
      const started = process.hrtime.bigint();
      const out = await rebuildMerit(pool, normVersion, history, fetchMeritData).catch((e) => {
        throw new HttpError((e as { status?: number }).status ?? 500, (e as Error).message);
      });
      if (!out.matches) await raiseAlert('merit-rebuild-mismatch', { normVersion, published: out.publishedHash, rebuilt: out.rebuiltHash });
      res.status(out.matches ? 200 : 409).json({ ...out, ms: Number((process.hrtime.bigint() - started) / 1_000_000n) });
    }),
  );

  // ---------------------------------------------------------------- objections
  // A candidate objects to questions of their shift's provisional key, 100 per question,
  // until the final key of that shift is published. The fee is paid in payments.
  const FEE_PER_QUESTION_PAISE = 10_000;
  app.post(
    '/objections',
    requireRole('candidate'),
    h(async (req, res) => {
      const me = req.principal!.candidateId!;
      const { questions } = z.object({ questions: z.array(z.number().int().min(1).max(QUESTIONS)).min(1).max(20) }).parse(req.body);
      const qs = [...new Set(questions)].sort((a, b) => a - b);
      const [sheet] = await db.select().from(sheets).where(eq(sheets.candidateId, me));
      if (!sheet) throw new HttpError(409, 'no answer sheet of yours has been received yet');
      const [latest] = await db.select().from(keys).where(eq(keys.shift, sheet.shift)).orderBy(desc(keys.version)).limit(1);
      if (!latest || latest.kind !== 'provisional') throw new HttpError(409, 'objections are open only while the provisional key is the latest key');
      const groupId = newId();
      const rows = qs.map((q) => ({ id: newId(), groupId, candidateId: me, shift: sheet.shift, question: q, keyVersion: latest.version, status: 'awaiting_fee', filedAt: clock.now() }));
      await db.transaction(async (tx) => {
        const ins = await tx.insert(objections).values(rows).onConflictDoNothing().returning({ id: objections.id });
        if (ins.length !== rows.length) throw new HttpError(409, 'you have already objected to one of these questions');
        await emit(tx, makeEvent('objections.filed', 1, groupId, 1, { groupId, candidateId: me, shift: sheet.shift, objectionIds: rows.map((r) => r.id), questions: qs, amountPaise: qs.length * FEE_PER_QUESTION_PAISE }));
      });
      res.status(201).json({ groupId, questions: qs, amountPaise: qs.length * FEE_PER_QUESTION_PAISE, status: 'awaiting_fee' });
    }),
  );

  app.get(
    '/objections/me',
    requireRole('candidate'),
    h(async (req, res) => res.json({ objections: await db.select({ id: objections.id, groupId: objections.groupId, shift: objections.shift, question: objections.question, status: objections.status }).from(objections).where(eq(objections.candidateId, req.principal!.candidateId!)).orderBy(asc(objections.question)) })),
  );

  // A paid fee makes the group's objections count.
  await consume(bus, {
    queue: 'scoring.objections',
    bindings: ['objection.fee.settled'],
    prefetch: 8,
    handler: async (e) => {
      const { groupId } = e.payload as { groupId: string };
      await db.transaction(async (tx) => {
        if (!(await firstTime(tx, 'scoring.objections', e.eventId))) return;
        await tx.update(objections).set({ status: 'submitted' }).where(and(eq(objections.groupId, groupId), eq(objections.status, 'awaiting_fee')));
      });
    },
  });

  type Upheld = { objectionId: string; candidateId: string; groupId: string };
  async function emitUpheld(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], decisionId: number, shift: number, question: number, list: Upheld[]) {
    for (let i = 0; i < list.length; i += 1000) {
      await emit(tx, makeEvent('objections.upheld', 1, `decision-${decisionId}`, 1, { decisionId, shift, question, objections: list.slice(i, i + 1000) }));
    }
  }

  // The subject expert decides a question. Only submitted objections move, so repeating a decision changes nothing.
  app.post(
    '/admin/objections/decisions',
    requireRole('subject_expert', 'reviewer'),
    h(async (req, res) => {
      const d = z.object({ shift: z.number().int().min(0).max(2), question: z.number().int().min(1).max(QUESTIONS), upheld: z.boolean(), reason: z.string().min(3).max(500) }).parse(req.body);
      const out = await db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(7500, ${d.shift * 1000 + d.question})`);
        const [row] = await tx.insert(objectionDecisions).values({ ...d, decidedBy: req.principal!.sub, decidedAt: clock.now(), objections: 0 }).returning({ id: objectionDecisions.id });
        const moved = await tx
          .update(objections)
          .set({ status: d.upheld ? 'upheld' : 'rejected', decisionId: row.id })
          .where(and(eq(objections.shift, d.shift), eq(objections.question, d.question), eq(objections.status, 'submitted')))
          .returning({ objectionId: objections.id, candidateId: objections.candidateId, groupId: objections.groupId });
        await tx.update(objectionDecisions).set({ objections: moved.length }).where(eq(objectionDecisions.id, row.id));
        if (d.upheld) await emitUpheld(tx, row.id, d.shift, d.question, moved);
        return { decisionId: row.id, objectionsDecided: moved.length };
      });
      res.status(201).json(out);
    }),
  );

  // Sends a decision's refund instruction again, as new events (an operator's retry). Payments must refund only once.
  app.post(
    '/admin/objections/decisions/:id/resend',
    requireRole('reviewer'),
    h(async (req, res) => {
      const id = z.coerce.number().int().parse(req.params.id);
      const [d] = await db.select().from(objectionDecisions).where(eq(objectionDecisions.id, id));
      if (!d?.upheld) throw new HttpError(404, 'no upheld decision with that number');
      const list = await db.select({ objectionId: objections.id, candidateId: objections.candidateId, groupId: objections.groupId }).from(objections).where(eq(objections.decisionId, id));
      await db.transaction((tx) => emitUpheld(tx, id, d.shift, d.question, list));
      res.json({ resent: list.length });
    }),
  );

  app.get(
    '/admin/objections/stats',
    requireRole('subject_expert', 'reviewer', 'controller'),
    h(async (_req, res) => {
      const by = (await db.execute(sql`select status, count(*)::int as n from objections group by status`)).rows as { status: string; n: number }[];
      const perQuestion = (await db.execute(sql`select shift, question, status, count(*)::int as n from objections group by 1, 2, 3 order by 1, 2, 3`)).rows;
      res.json({ byStatus: Object.fromEntries(by.map((r) => [r.status, r.n])), perQuestion, decisions: await db.select().from(objectionDecisions).orderBy(asc(objectionDecisions.id)) });
    }),
  );

  addAdminRoutes(app, db);
  addFaultRoutes(app, redis, ['scoring-worker']);
  finishApp(app);
  listen(app, envInt('PORT', 8080));
}

export { DROPPED };
