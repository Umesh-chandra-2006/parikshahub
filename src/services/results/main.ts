// Results service: the read model candidates and invigilators use on result
// day and exam day. It answers result lookups, "where is my admit card" and
// QR checks from its own database, built by results-projector from events, so
// it keeps answering when scoring and admit-cards are stopped.
//
// Invariant 6: a publication is shown only from its announced minute (platform
// clock, read fresh on every request) and only once every mark of its
// normalisation has arrived; never part of a result.
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { boot } from '../../lib/service.js';
import { env, envInt } from '../../lib/config.js';
import { finishApp, h, HttpError, listen, makeApp, requireRole } from '../../lib/http.js';
import { clock } from '../../lib/clock.js';
import { addAdminRoutes } from '../../lib/admin.js';
import { firstTime } from '../../lib/outbox.js';
import { serviceToken } from '../../lib/auth.js';
import { EnvelopeSchema, type Envelope } from '../../lib/envelope.js';
import { log } from '../../lib/log.js';
import { explainChange } from '../../lib/marking.js';
import { cards, keys, marks, normalisations, publications, selectionRounds, selections } from './schema.js';
import { ALL_TYPES, project, PROJECTED_TYPES } from './project.js';

export const CONSUMER = 'results.projector';

export async function main(): Promise<void> {
  const { db } = await boot({ service: 'results', relay: false });
  const app = makeApp();
  const sessionKey = env('SESSION_KEY');
  const producers: Record<keyof typeof PROJECTED_TYPES, string> = {
    'admit-cards': env('ADMIT_CARDS_URL', 'http://admit-cards:8080'),
    scoring: env('SCORING_URL', 'http://scoring:8080'),
  };
  const auditUrl = env('AUDIT_URL', 'http://audit:8080');

  /** Normalisation versions whose every mark batch has arrived. */
  async function completeVersions(): Promise<Set<number>> {
    const rows = (
      await db.execute(sql`select n.version from normalisations n
        where n.mark_batches = (select count(*) from mark_batches b where b.norm_version = n.version)`)
    ).rows as { version: number }[];
    return new Set(rows.map((r) => r.version));
  }

  async function visiblePublications(nowMs: number) {
    const complete = await completeVersions();
    const pubs = await db.select().from(publications).where(sql`${publications.announceAt} <= ${new Date(nowMs).toISOString()}`).orderBy(asc(publications.revision));
    return { shown: pubs.filter((p) => complete.has(p.normVersion)), waiting: pubs.filter((p) => !complete.has(p.normVersion)) };
  }

  // A candidate's own results with the reason for every change between revisions.
  app.get(
    '/results/me',
    requireRole('candidate'),
    h(async (req, res) => {
      const me = req.principal!.candidateId!;
      const { shown, waiting } = await visiblePublications(await clock.freshNowMs());
      if (shown.length === 0) {
        return res.json({ publications: [], message: waiting.length ? 'The result is being prepared; please try again in a few minutes.' : 'No result has been published yet.' });
      }
      const out = [];
      let prev: { mark: any; norm: any; items: string[] } | null = null;
      for (const p of shown) {
        const [norm] = await db.select().from(normalisations).where(eq(normalisations.version, p.normVersion));
        const [mark] = await db.select().from(marks).where(and(eq(marks.normVersion, p.normVersion), eq(marks.candidateId, me)));
        if (!mark) {
          out.push({ revision: p.revision, kind: p.kind, announceAt: p.announceAt, reason: p.reason, result: null, note: 'No scored answer sheet for you (absent, or not yet scored).' });
          continue;
        }
        const [key] = await db.select().from(keys).where(and(eq(keys.shift, mark.shift), eq(keys.version, mark.keyVersion)));
        const stats = norm.shiftStats[String(mark.shift)];
        const result = {
          shift: mark.shift,
          rawMarks: mark.rawQ / 4,
          correct: mark.correct,
          wrong: mark.wrong,
          blank: mark.blank,
          dropped: mark.dropped,
          normalisedMarks: mark.normalisedC / 100,
          rank: mark.rank,
          trace: { sheetId: mark.sheetId, imageSha256: mark.imageSha256, keyVersion: mark.keyVersion, normalisationVersion: p.normVersion },
          normalisation: { shiftMean: stats.mean, shiftSd: stats.sd, overallMean: norm.overallMean, overallSd: norm.overallSd },
        };
        let changes = null;
        if (prev) {
          changes = {
            questions: prev.mark.keyVersion === mark.keyVersion || !key ? [] : explainChange(mark.answers, prev.items, key.items, prev.mark.outcomes, mark.outcomes),
            rawMarksChange: (mark.rawQ - prev.mark.rawQ) / 4,
            normalisedChange: (mark.normalisedC - prev.mark.normalisedC) / 100,
            normalisationChanged: prev.norm.version !== norm.version,
            why: prev.norm.version === norm.version ? 'same normalisation' : 'normalised marks are recomputed from every sheet: the shift and overall mean and standard deviation changed',
          };
        }
        out.push({ revision: p.revision, kind: p.kind, announceAt: p.announceAt, reason: p.reason, result, changesFromPrevious: changes });
        prev = { mark, norm, items: key?.items ?? [] };
      }
      res.json({ publications: out });
    }),
  );

  // "Where is my admit card?" from the read model: the current card, or why there is none.
  app.get(
    '/cards/me',
    requireRole('candidate'),
    h(async (req, res) => {
      const list = await db.select().from(cards).where(eq(cards.candidateId, req.principal!.candidateId!)).orderBy(desc(cards.version));
      const current = list.find((c) => c.issued && !c.superseded);
      if (current) {
        return res.json({ state: 'ready', cardVersion: current.version, centreCode: current.centreCode, district: current.district, shift: current.shift, seatNo: current.seatNo });
      }
      if (list.some((c) => c.superseded)) return res.json({ state: 'replaced', message: 'Your card was replaced; the new card is being prepared. The old one is no longer valid.' });
      res.json({ state: 'not_issued', message: 'No admit card has been issued to you yet.' });
    }),
  );

  // Selections as of now: per department, the latest round whose minute has passed.
  async function liveRounds(now: number) {
    return (await db.execute(sql`select distinct on (department_id) revision, department_id as "departmentId", reason, announce_at as "announceAt"
      from selection_rounds where announce_at <= ${new Date(now).toISOString()}::timestamptz order by department_id, revision desc`)).rows as
      { revision: number; departmentId: string; reason: string; announceAt: string }[];
  }

  // "Am I selected?": the current selection, or that an earlier one was withdrawn and why.
  app.get(
    '/selections/me',
    requireRole('candidate'),
    h(async (req, res) => {
      const me = req.principal!.candidateId!;
      const now = await clock.freshNowMs();
      const rounds = await liveRounds(now);
      const mine = await db.select().from(selections).where(eq(selections.candidateId, me));
      const current = mine.find((s) => rounds.some((r) => r.departmentId === s.departmentId && r.revision === s.revision));
      if (current) return res.json({ state: 'selected', departmentId: current.departmentId, rank: current.rank, revision: current.revision });
      const visible = await db.select().from(selectionRounds);
      const earlier = mine.filter((s) => visible.some((r) => r.revision === s.revision && r.departmentId === s.departmentId && r.announceAt.getTime() <= now));
      if (earlier.length) {
        const r = rounds.find((x) => x.departmentId === earlier[earlier.length - 1].departmentId);
        return res.json({ state: 'withdrawn', departmentId: earlier[earlier.length - 1].departmentId, revision: r?.revision ?? null, reason: r?.reason ?? null,
          message: 'Your earlier selection was withdrawn by a corrected result. It is no longer valid.' });
      }
      res.json({ state: 'not_selected' });
    }),
  );

  // A department's current selection; a department sees only its own.
  app.get(
    '/departments/:dept/selections',
    requireRole('department', 'controller', 'reviewer'),
    h(async (req, res) => {
      const dept = req.params.dept;
      if (req.principal!.role === 'department' && req.principal!.departmentId !== dept) throw new HttpError(403, 'another department');
      const round = (await liveRounds(await clock.freshNowMs())).find((r) => r.departmentId === dept);
      if (!round) return res.json({ departmentId: dept, revision: null, selected: [] });
      const list = await db.select({ applicationNo: selections.applicationNo, rank: selections.rank }).from(selections)
        .where(and(eq(selections.revision, round.revision), eq(selections.departmentId, dept))).orderBy(asc(selections.rank));
      res.json({ departmentId: dept, revision: round.revision, reason: round.reason, selected: list });
    }),
  );

  // QR check from the read model. It knows only a hash of each genuine token, so it can
  // recognise a card but could not make one. Shows no name, photo or date of birth.
  app.get(
    '/verify/:token',
    h(async (req, res) => {
      const hash = createHash('sha256').update(req.params.token).digest('hex');
      const [c] = await db.select().from(cards).where(eq(cards.qrTokenSha256, hash));
      if (!c) return res.json({ valid: false, reason: 'not a card issued by the board' });
      if (c.superseded) return res.json({ valid: false, reason: 'replaced by a newer card', cardVersion: c.version });
      res.json({ valid: true, cardVersion: c.version, applicationNo: c.applicationNo, centreCode: c.centreCode, shift: c.shift, seatNo: c.seatNo });
    }),
  );

  // What the controller sees on result day: per publication, is it live, and is every mark in?
  app.get(
    '/admin/results/summary',
    requireRole('controller', 'reviewer'),
    h(async (_req, res) => {
      const now = await clock.freshNowMs();
      const complete = await completeVersions();
      const pubs = await db.select().from(publications).orderBy(asc(publications.revision));
      const out = [];
      for (const p of pubs) {
        const { n } = (await db.execute(sql`select count(*)::int as n from marks where norm_version = ${p.normVersion}`)).rows[0] as { n: number };
        out.push({ revision: p.revision, kind: p.kind, normVersion: p.normVersion, meritHash: p.meritHash, reason: p.reason, announceAt: p.announceAt, pastMinute: p.announceAt.getTime() <= now,
          marksComplete: complete.has(p.normVersion), marks: n, visibleToCandidates: p.announceAt.getTime() <= now && complete.has(p.normVersion) ? n : 0 });
      }
      const c = (await db.execute(sql`select count(*) filter (where issued and not superseded)::int as valid,
        count(*) filter (where superseded)::int as superseded from cards`)).rows[0];
      res.json({ now: new Date(now).toISOString(), publications: out, cards: c });
    }),
  );

  // A digest of the whole read model, to compare a rebuild with the live one.
  app.get(
    '/admin/results/digest',
    requireRole('reviewer'),
    h(async (_req, res) => {
      const d = async (q: string) => ((await db.execute(sql.raw(`select encode(sha256(convert_to(coalesce(string_agg(x, ',' order by x), ''), 'UTF8')), 'hex') as d from (${q}) t(x)`))).rows[0] as { d: string }).d;
      res.json({
        marks: await d(`select norm_version || ':' || application_no || ':' || raw_q || ':' || normalised_c || ':' || rank || ':' || image_sha256 || ':' || key_version from marks`),
        publications: await d(`select revision || ':' || kind || ':' || norm_version || ':' || merit_hash || ':' || announce_at from publications`),
        cards: await d(`select card_id || ':' || version || ':' || issued || ':' || superseded || ':' || coalesce(qr_token_sha256, '') from cards`),
        selections: await d(`select revision || ':' || department_id || ':' || application_no || ':' || rank from selections
          union all select 'round:' || revision || ':' || department_id || ':' || selected || ':' || announce_at from selection_rounds`),
        counts: (await db.execute(sql`select (select count(*)::int from marks) as marks, (select count(*)::int from publications) as publications,
          (select count(*)::int from cards) as cards, (select count(*)::int from normalisations) as normalisations`)).rows[0],
      });
    }),
  );

  // Throw the read model away and rebuild it from event history: the producers' own
  // (their public /admin/events API), or with ?source=audit the audit service's copy
  // of every event. Safe while live events keep arriving: every effect is idempotent
  // and order-independent.
  app.post(
    '/admin/results/rebuild',
    requireRole('reviewer'),
    h(async (req, res) => {
      const source = z.enum(['producers', 'audit']).default('producers').parse(req.query.source);
      const started = process.hrtime.bigint();
      await db.transaction(async (tx) => {
        await tx.execute(sql`truncate table cards, keys, normalisations, mark_batches, marks, publications, selection_rounds, selections`);
        await tx.execute(sql`delete from inbox where consumer = ${CONSUMER}`);
      });
      const applied: Record<string, number> = {};
      const sources: [string, readonly string[]][] = source === 'audit'
        ? [[`${auditUrl}/admin/history`, ALL_TYPES]]
        : (Object.entries(PROJECTED_TYPES) as [keyof typeof PROJECTED_TYPES, readonly string[]][]).map(([p, t]) => [`${producers[p]}/admin/events`, t]);
      for (const [producer, types] of sources) {
        for (let after = 0; ; ) {
          const r = await fetch(`${producer}?types=${types.join(',')}&after=${after}&limit=500`, {
            headers: { authorization: `Bearer ${serviceToken(sessionKey, 'results')}` },
            signal: AbortSignal.timeout(60_000),
          });
          if (!r.ok) throw new HttpError(502, `${producer} event history: HTTP ${r.status}`);
          const page = (await r.json()) as { events: unknown[]; last: number };
          for (const raw of page.events) {
            const e = EnvelopeSchema.parse(raw) as Envelope;
            await db.transaction(async (tx) => {
              if (await firstTime(tx, CONSUMER, e.eventId)) await project(tx, e);
            });
            applied[e.type] = (applied[e.type] ?? 0) + 1;
          }
          if (page.events.length < 500) break;
          after = page.last;
        }
      }
      log.info('results read model rebuilt', { applied, ms: Number((process.hrtime.bigint() - started) / 1_000_000n) });
      res.json({ source, applied, ms: Number((process.hrtime.bigint() - started) / 1_000_000n) });
    }),
  );

  // Selections for invariant 8: nobody is selected twice at once, and each department's live round is its
  // latest announced one (so a withdrawn selection is shown nowhere as valid).
  async function selectionChecks(now: number) {
    const rounds = await liveRounds(now);
    const live = rounds.map((r) => sql`(${r.revision}::int, ${r.departmentId}::text)`);
    const twice = live.length === 0 ? 0 : ((await db.execute(sql`select count(*)::int as n from (select candidate_id from selections
      where (revision, department_id) in (${sql.join(live, sql`, `)}) group by candidate_id having count(*) > 1) x`)).rows[0] as { n: number }).n;
    const all = await db.select().from(selectionRounds);
    const latestPast = new Map<string, number>();
    for (const r of all) if (r.announceAt.getTime() <= now) latestPast.set(r.departmentId, Math.max(latestPast.get(r.departmentId) ?? 0, r.revision));
    return { selectionRounds: all.length, liveSelectionRounds: rounds.length, candidatesInTwoLiveSelections: twice,
      liveRoundsNotLatest: rounds.filter((r) => latestPast.get(r.departmentId) !== r.revision).length };
  }

  // Invariants 6 to 8 on the read model.
  app.get(
    '/admin/invariants',
    requireRole('reviewer'),
    h(async (_req, res) => {
      const n = async (s: ReturnType<typeof sql>) => ((await db.execute(s)).rows[0] as { n: number }).n;
      const complete = await completeVersions();
      const now = await clock.freshNowMs();
      const pubs = await db.select().from(publications).orderBy(asc(publications.revision));
      let liveButIncomplete = 0, gapsInRevisions = 0, meritDiffers = 0, marksCountDiffers = 0;
      for (const [i, p] of pubs.entries()) {
        if (p.revision !== i + 1) gapsInRevisions++;
        if (p.announceAt.getTime() <= now && !complete.has(p.normVersion)) liveButIncomplete++;
        if (!complete.has(p.normVersion)) continue;
        const merit = ((await db.execute(sql`select encode(sha256(convert_to(coalesce(string_agg(rank || ':' || application_no || ':' || normalised_c, ',' order by rank), ''), 'UTF8')), 'hex') as merit
          from marks where norm_version = ${p.normVersion}`)).rows[0] as { merit: string }).merit;
        if (merit !== p.meritHash) meritDiffers++;
        const [norm] = await db.select().from(normalisations).where(eq(normalisations.version, p.normVersion));
        if ((await n(sql`select count(*)::int as n from marks where norm_version = ${p.normVersion}`)) !== norm.sheets) marksCountDiffers++;
      }
      const inv8 = {
        validCards: await n(sql`select count(*)::int as n from cards where issued and not superseded`),
        supersededCards: await n(sql`select count(*)::int as n from cards where superseded`),
        candidatesWithTwoValidCards: await n(sql`select count(*)::int as n from (select candidate_id from cards where issued and not superseded group by candidate_id having count(*) > 1) x`),
        ...(await selectionChecks(now)),
      };
      res.json({
        invariant6: { applicable: pubs.length > 0, ok: liveButIncomplete === 0 && marksCountDiffers === 0, checks: { publications: pubs.length, liveButIncomplete, marksCountDiffers } },
        invariant7: { applicable: pubs.length > 0, ok: gapsInRevisions === 0 && meritDiffers === 0, checks: { gapsInRevisions, meritDiffers } },
        invariant8: { applicable: inv8.validCards + inv8.supersededCards + inv8.selectionRounds > 0,
          ok: inv8.candidatesWithTwoValidCards === 0 && inv8.candidatesInTwoLiveSelections === 0 && inv8.liveRoundsNotLatest === 0, checks: inv8 },
      });
    }),
  );

  addAdminRoutes(app, db);
  finishApp(app);
  listen(app, envInt('PORT', 8080));
}
