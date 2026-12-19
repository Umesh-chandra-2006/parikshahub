// Phase 4 scenarios (M8). Scenario 18: the merit list is deleted and rebuilt
// from the system's own history (the audit service's copy of every event); the
// rebuilt list must match the published one exactly. The same run proves the
// audit store is append-only, that one trace ID follows a request across
// services, and that a replay into a consumer's queue changes nothing it already has.
import { createHash } from 'node:crypto';
import { readSheet, QUESTIONS } from '../lib/omr.js';
import { call, control, login, ok, urls, waitFor } from './api.js';
import { alerts, deadLetters, seedWorld, waitSettled } from './platform.js';
import { rng } from './world.js';
import { oracleMerit, type OracleSheet } from './oracle.js';
import { answersFor, makeBatches, makeKey, photo, publicCandidates, publishAllocation, uploadAll } from './phase2.js';
import { currentNormalisation, pages, publishKeys, revise, seatedWorld } from './phase3.js';
import type { Ctx, Scenario, StepCheck } from './scenarios.js';

const check = (name: string, pass: boolean, detail = ''): StepCheck => ({ name, pass, detail });
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
type Mark = { candidateId: string; applicationNo: string; rawQ: number; normalisedC: number; rank: number };
/** The published merit hash, computed by the runner from a list of marks: rank:applicationNo:normalisedC in rank order. */
const meritHash = (ms: Mark[]) => sha([...ms].sort((a, b) => a.rank - b.rank).map((m) => `${m.rank}:${m.applicationNo}:${m.normalisedC}`).join(','));

/** A world with sheets, revised final keys and a final result published at a minute that has passed. */
export async function publishedWorld(ctx: Ctx, tag: string, people = 5, beforeFinalKeys?: () => Promise<void>) {
  const { seed, reviewer, log } = ctx;
  const w = await seatedWorld(ctx, people, tag);
  await ok('POST', `${urls.admitCards()}/admin/cards/release`, { token: reviewer });
  const keys1 = { 0: makeKey(seed, 0), 1: makeKey(seed, 1), 2: makeKey(seed, 2) } as Record<number, string[]>;
  const keys2 = { 0: revise(keys1[0], 0), 1: revise(keys1[1], 1), 2: revise(keys1[2], 2) } as Record<number, string[]>;
  await publishKeys(keys1, 'provisional', 'provisional key');
  const answers = new Map(w.seats.map((s, i) => [s.candidateId, answersFor(seed, i, keys1[s.shift])]));
  await uploadAll(makeBatches(w.seats, w.centres, answers, tag));
  await waitSettled(reviewer);
  await currentNormalisation(reviewer, 'normalisation on provisional keys');
  if (beforeFinalKeys) await beforeFinalKeys();
  await publishKeys(keys2, 'final', 'revised: 3 answers changed and 1 dropped per shift');
  await waitSettled(reviewer);
  const norm = await currentNormalisation(reviewer, 'normalisation on final keys', true);
  const controller = await login('controller');
  const nowMs = (await ok('GET', `${urls.applications()}/admin/clock`)).nowMs as number;
  const announceAt = Math.ceil((nowMs + 10 * 60_000) / 60_000) * 60_000;
  const pub = await ok('POST', `${urls.scoring()}/admin/publications`, { token: controller, body: { kind: 'final', announceAt: new Date(announceAt).toISOString(), reason: 'final result' } });
  await ok('POST', `${urls.applications()}/admin/clock/advance`, { token: reviewer, body: { to: new Date(announceAt).toISOString() } });
  await waitSettled(reviewer);
  log(`  ${w.seats.length} sheets scored on final keys; final result published as revision ${pub.revision} (normalisation ${norm.version})`);
  return { w, keys1, keys2, answers, norm, revision: pub.revision as number };
}

// ---------------------------------------------------------------- scenario 18
export const s18: Scenario = {
  id: 18,
  title: 'The merit list is deleted; it is rebuilt from the system\'s own history and matches the published one exactly',
  defaultScale: 3_000,
  scaleUnit: 'candidates with sheets',
  needs: ['applications', 'payments', 'allocation', 'admitCards', 'scanning', 'hub', 'scoring', 'results', 'audit'],
  async run(ctx) {
    const { reviewer, log } = ctx;
    const checks: StepCheck[] = [];
    const { w, keys2, answers, norm } = await publishedWorld(ctx, 'S18');
    const v = norm.version as number;
    const listOf = async () => pages<Mark>((o) => `${urls.scoring()}/admin/marks?normVersion=${v}&offset=${o}&limit=10000`, 'marks', reviewer);
    const summary = await ok('GET', `${urls.results()}/admin/results/summary`, { token: reviewer });
    const published = summary.publications.find((p: any) => p.normVersion === v);
    const before = await listOf();
    checks.push(check('the published merit hash (as the results read model received it) is the hash of scoring\'s merit list',
      !!published && meritHash(before) === published.meritHash && before.length === w.seats.length, `${before.length} marks, hash ${published?.meritHash?.slice(0, 12)}`));
    const p0 = w.people[0];
    const lookup0 = await ok('GET', `${urls.results()}/results/me`, { token: p0.token });

    // The fault: the merit list is deleted.
    const del = await ok('DELETE', `${urls.scoring()}/admin/faults/merit/${v}`, { token: reviewer });
    const gone = await listOf();
    const inv = await ok('GET', `${urls.scoring()}/admin/invariants`, { token: reviewer });
    checks.push(check('the merit list is really deleted, and scoring\'s own invariant check notices (invariant 7)', del.deleted === w.seats.length && gone.length === 0 && inv.invariant7.ok === false,
      `deleted ${del.deleted}; left ${gone.length}; invariant 7 ${JSON.stringify(inv.invariant7.checks)}`));
    const lookupDuring = await ok('GET', `${urls.results()}/results/me`, { token: p0.token });
    checks.push(check('candidates still read their published result from the read model meanwhile', lookup0.publications.length === 1 && JSON.stringify(lookupDuring.publications) === JSON.stringify(lookup0.publications)));

    // Rebuilt from the audit service's history: scored again from recorded answers and keys, normalised and ranked.
    const rb = await ok('POST', `${urls.scoring()}/admin/merit/rebuild`, { token: reviewer, body: { normVersion: v }, timeoutMs: 600_000 });
    const after = await listOf();
    const same = before.length === after.length && JSON.stringify([...before].sort((a, b) => a.rank - b.rank)) === JSON.stringify([...after].sort((a, b) => a.rank - b.rank));
    checks.push(check('rebuilt from history: every sheet scored again from its recorded answers, with no disagreement with the record', rb.written === true && rb.disagreements === 0 && rb.marks === w.seats.length,
      `${rb.marks} marks from ${rb.markBatches} batches in ${rb.ms} ms; ${rb.disagreements} disagreements`));
    checks.push(check('the rebuilt merit list matches the published one exactly (same hash; every rank, raw and normalised mark equal)', rb.matches === true && meritHash(after) === published.meritHash && same,
      `rebuilt ${rb.rebuiltHash?.slice(0, 12)}, published ${published.meritHash.slice(0, 12)}`));
    const sheets: OracleSheet[] = w.seats.map((s) => ({ candidateId: s.candidateId, applicationNo: s.applicationNo, dob: w.dob.get(s.candidateId)!, shift: s.shift, answers: answers.get(s.candidateId)! }));
    const oracle = new Map(oracleMerit(sheets, keys2).map((m) => [m.candidateId, m]));
    const oracleDiffers = after.filter((m) => { const e = oracle.get(m.candidateId); return !e || e.rank !== m.rank || e.normalisedC !== m.normalisedC || e.rawQ !== m.rawQ; }).length;
    checks.push(check('the rebuilt list equals the runner\'s independent oracle', oracleDiffers === 0, `${oracleDiffers} of ${after.length} differ`));
    const again = await ok('POST', `${urls.scoring()}/admin/merit/rebuild`, { token: reviewer, body: { normVersion: v } });
    checks.push(check('rebuilding while the list exists only compares, and writes nothing', again.matches === true && again.written === false));
    const inv2 = await ok('GET', `${urls.scoring()}/admin/invariants`, { token: reviewer });
    const pubs = (await ok('GET', `${urls.results()}/admin/results/summary`, { token: reviewer })).publications;
    checks.push(check('no new revision was published: the result never changed, so nothing was silent', inv2.invariant7.ok === true && pubs.length === summary.publications.length,
      `${pubs.length} publications; invariant 7 ${JSON.stringify(inv2.invariant7.checks)}`));

    // The results read model, thrown away and rebuilt from the audit history, is identical.
    const d0 = await ok('GET', `${urls.results()}/admin/results/digest`, { token: reviewer });
    const rr = await ok('POST', `${urls.results()}/admin/results/rebuild?source=audit`, { token: reviewer, timeoutMs: 600_000 });
    await waitSettled(reviewer);
    const d1 = await ok('GET', `${urls.results()}/admin/results/digest`, { token: reviewer });
    checks.push(check('the results read model rebuilt from the audit history is identical', JSON.stringify(d0) === JSON.stringify(d1), `${JSON.stringify(d1.counts)} in ${rr.ms} ms`));

    // Replay: the audit sends stored events to one consumer's queue again; an idempotent consumer changes nothing.
    const rp = await ok('POST', `${urls.audit()}/admin/replay`, { token: reviewer, body: { queue: 'results.projector', types: ['marks.computed', 'result.publication.scheduled', 'cards.issued'] } });
    await waitSettled(reviewer);
    const d2 = await ok('GET', `${urls.results()}/admin/results/digest`, { token: reviewer });
    checks.push(check('replaying history into the projector\'s queue changes nothing (consumers are idempotent)', rp.sent > 0 && JSON.stringify(d1) === JSON.stringify(d2), `${rp.sent} events replayed`));

    // One trace ID across services: a candidate's photo change, from the request to the reissued card.
    const r = await fetch(`${urls.applications()}/candidates/me/photo`, { method: 'PUT', headers: { authorization: `Bearer ${p0.token}`, 'content-type': 'image/png' }, body: new Uint8Array(photo(ctx.seed + 7)) });
    const traceId = r.headers.get('x-trace-id') ?? '';
    await waitSettled(reviewer);
    const tr = await ok('GET', `${urls.audit()}/admin/trace/${traceId}`, { token: reviewer });
    const types = tr.events.map((e: any) => e.type);
    const want = ['candidate.photo.changed', 'cards.superseded', 'cards.generate.urgent', 'cards.issued'];
    const chained = tr.events.filter((e: any) => want.slice(1).includes(e.type)).every((e: any) => e.causedBy);
    checks.push(check('one trace ID follows the photo change across services, each step naming its cause', r.ok && want.every((t) => types.includes(t)) && ['applications', 'admit-cards', 'card-worker'].every((p) => tr.producers.includes(p)) && chained,
      `${types.join(' -> ')}; producers ${tr.producers.join(', ')}`));

    // The audit store refuses to change history.
    const ao = await ok('GET', `${urls.audit()}/admin/audit/append-only`, { token: reviewer });
    const st = await ok('GET', `${urls.audit()}/admin/audit/stats`, { token: reviewer });
    checks.push(check('the audit store is append-only: an UPDATE and a DELETE are refused by the database', ao.update === 'refused' && ao.delete === 'refused', `${st.total} events held, ${st.traces} trace IDs`));
    const other = await call('GET', `${urls.audit()}/admin/trace/${traceId}`, { token: p0.token });
    checks.push(check('a candidate cannot read the audit trail', other.status === 403, `HTTP ${other.status}`));
    log(`  merit list rebuilt in ${rb.ms} ms; results read model rebuilt from the audit history in ${rr.ms} ms`);
    return checks;
  },
};

// ---------------------------------------------------------------- scenario 15
export const s15: Scenario = {
  id: 15,
  title: 'Attendance from an offline centre arrives hours late and out of order; a sheet for a candidate marked absent is flagged, not scored',
  defaultScale: 3_000,
  scaleUnit: 'candidates',
  needs: ['applications', 'payments', 'allocation', 'scanning', 'hub', 'scoring'],
  async run(ctx) {
    const { seed, reviewer, log } = ctx;
    const checks: StepCheck[] = [];
    const w = await seatedWorld(ctx, 0, 'S15');
    const keys = { 0: makeKey(seed, 0), 1: makeKey(seed, 1), 2: makeKey(seed, 2) } as Record<number, string[]>;
    await publishKeys(keys, 'provisional', 'provisional key');
    const answers = new Map(w.seats.map((s, i) => [s.candidateId, answersFor(seed, i, keys[s.shift])]));
    const batches = makeBatches(w.seats, w.centres, answers, 'S15');
    // The offline centre: its largest batch. Some of its candidates were absent; some of those still have a sheet.
    const off = [...batches].sort((a, b) => b.sheets.length - a.sheets.length)[0];
    const k = Math.max(2, Math.floor(off.sheets.length / 40));
    const ids = off.sheets.map((s) => s.candidateId);
    const absentWithSheet = ids.slice(0, k); // [absent 1]
    const nowPresent = ids.slice(k, 2 * k); // [absent 1, present 2]: corrected to present
    const nowAbsent = ids.slice(2 * k, 3 * k); // [present 1, absent 2]: corrected to absent, sheet uploaded
    const absentNoSheet = ids.slice(3 * k, 4 * k); // [absent 1], and no sheet
    const noSheet = new Set(absentNoSheet);
    off.sheets = off.sheets.filter((s) => !noSheet.has(s.candidateId));
    const offline = { ...off, attendance: 'none' as const };
    await uploadAll(batches.map((b) => (b === off ? offline : b)));
    await waitSettled(reviewer);
    const flaggedExpected = new Set([...absentWithSheet, ...nowAbsent]);
    log(`  ${w.seats.length - noSheet.size} sheets uploaded; centre ${off.centreId} shift ${off.shift} is offline: ${off.sheets.length} sheets, attendance not sent`);

    // Before the attendance arrives: the offline centre's sheets are held, not scored, and nothing can be published.
    const st0 = await ok('GET', `${urls.scoring()}/admin/scoring/status`, { token: reviewer });
    const kv = (shift: number) => st0.perShift.find((p: any) => p.shift === shift).keyVersion;
    const scoredIds = async () => new Set((await pages<any>((o) => `${urls.scoring()}/admin/scores?shift=${off.shift}&keyVersion=${kv(off.shift)}&offset=${o}&limit=10000`, 'scores', reviewer)).map((s) => s.candidateId));
    const early = await scoredIds();
    const offScored = off.sheets.filter((s) => early.has(s.candidateId)).length;
    const controller = await login('controller');
    const nowMs = (await ok('GET', `${urls.applications()}/admin/clock`)).nowMs as number;
    const pubTry = await call('POST', `${urls.scoring()}/admin/publications`, { token: controller, body: { kind: 'provisional', announceAt: new Date(Math.ceil((nowMs + 600_000) / 60_000) * 60_000).toISOString(), reason: 'provisional result' } });
    checks.push(check('before its attendance arrives, none of the offline centre\'s sheets is scored, and scoring says it is waiting for attendance', offScored === 0 && st0.awaitingAttendance === off.sheets.length,
      `${offScored} of ${off.sheets.length} scored; status awaitingAttendance=${st0.awaitingAttendance}`));
    checks.push(check('a result cannot be published while attendance is missing', pubTry.status === 409, `HTTP ${pubTry.status}`));

    // Hours later the centre comes back online. Its records arrive in chunks, newest chunk first, shuffled, one chunk twice.
    await ok('POST', `${urls.applications()}/admin/clock/advance`, { token: reviewer, body: { to: new Date(nowMs + 5 * 3_600_000).toISOString() } });
    type Rec = { candidateId: string; status: 'present' | 'absent'; seq: number };
    const first: Rec[] = [];
    const second: Rec[] = [];
    for (const id of [...ids]) {
      if (absentWithSheet.includes(id) || absentNoSheet.includes(id)) first.push({ candidateId: id, status: 'absent', seq: 1 });
      else if (nowPresent.includes(id)) { first.push({ candidateId: id, status: 'absent', seq: 1 }); second.push({ candidateId: id, status: 'present', seq: 2 }); }
      else if (nowAbsent.includes(id)) { first.push({ candidateId: id, status: 'present', seq: 1 }); second.push({ candidateId: id, status: 'absent', seq: 2 }); }
      else first.push({ candidateId: id, status: 'present', seq: 1 });
    }
    const r = rng(seed * 15);
    const shuffle = <T,>(xs: T[]) => xs.map((x) => [r(), x] as const).sort((a, b) => a[0] - b[0]).map(([, x]) => x);
    const half = Math.ceil(first.length / 2);
    const chunks = [shuffle(second), shuffle(first.slice(half)), shuffle(first.slice(0, half))]; // corrections first
    for (const c of [...chunks, chunks[1]]) {
      if (c.length) await ok('POST', `${urls.hub()}/control/attendance`, { headers: control(), body: { hubId: off.hubId, centreId: off.centreId, shift: off.shift, records: c } });
    }
    await waitSettled(reviewer);
    const norm = await currentNormalisation(reviewer, 'normalisation once attendance is in');
    log(`  attendance arrived 5 hours late in ${chunks.length + 1} chunks (corrections first, one chunk twice); normalisation ${norm.version}`);

    // Absent candidates' sheets are flagged and not scored; everyone else is.
    const fl = await call('GET', `${urls.scoring()}/admin/sheets/flagged`, { token: reviewer });
    const flagged = new Set<string>(fl.status === 200 ? fl.body.sheets.map((s: any) => s.candidateId) : []);
    const sameSet = flagged.size === flaggedExpected.size && [...flaggedExpected].every((x) => flagged.has(x));
    checks.push(check('exactly the sheets of candidates whose latest record says absent are flagged (records applied by sequence, not arrival)', fl.status === 200 && sameSet,
      `HTTP ${fl.status}; ${flagged.size} flagged, expected ${flaggedExpected.size} (${absentWithSheet.length} absent, ${nowAbsent.length} corrected to absent); ${nowPresent.length} corrected to present`));
    const late = await scoredIds();
    const flaggedScored = [...flaggedExpected].filter((id) => late.has(id)).length;
    const presentUnscored = off.sheets.filter((s) => !flaggedExpected.has(s.candidateId) && !late.has(s.candidateId)).length;
    checks.push(check('a flagged sheet is not scored; every present candidate\'s sheet is', flaggedScored === 0 && presentUnscored === 0, `${flaggedScored} flagged sheets scored, ${presentUnscored} present sheets unscored`));
    const marks = await pages<Mark>((o) => `${urls.scoring()}/admin/marks?normVersion=${norm.version}&offset=${o}&limit=10000`, 'marks', reviewer);
    const present: OracleSheet[] = w.seats.filter((s) => !noSheet.has(s.candidateId) && !flaggedExpected.has(s.candidateId))
      .map((s) => ({ candidateId: s.candidateId, applicationNo: s.applicationNo, dob: w.dob.get(s.candidateId)!, shift: s.shift, answers: answers.get(s.candidateId)! }));
    const oracle = new Map(oracleMerit(present, keys).map((m) => [m.candidateId, m]));
    const differs = marks.filter((m) => { const e = oracle.get(m.candidateId); return !e || e.rank !== m.rank || e.normalisedC !== m.normalisedC; }).length;
    checks.push(check('normalisation and merit leave the absent out, and equal the oracle over present candidates only', marks.length === present.length && differs === 0, `${marks.length} marks, oracle ${present.length}, ${differs} differ`));
    const al = (await alerts(reviewer)).filter((a) => a.kind === 'sheet-from-absent-candidate');
    checks.push(check('someone is told about each flagged sheet', new Set(al.map((a: any) => a.candidateId)).size === flaggedExpected.size, `${al.length} alerts`));
    const held = await ok('GET', `${urls.scanning()}/admin/sheets?candidateId=${absentWithSheet[0]}`, { token: reviewer });
    checks.push(check('the flagged sheet is kept (not lost): scanning still holds it and its image', held.sheets.length === 1, `status ${held.sheets[0]?.status}`));
    const pub = await call('POST', `${urls.scoring()}/admin/publications`, { token: controller, body: { kind: 'provisional', announceAt: new Date(Math.ceil((nowMs + 5 * 3_600_000 + 600_000) / 60_000) * 60_000).toISOString(), reason: 'provisional result' } });
    checks.push(check('with attendance complete, the result can be published', pub.status === 201, `HTTP ${pub.status}`));
    return checks;
  },
};

// ---------------------------------------------------------------- scenario 17
export const s17: Scenario = {
  id: 17,
  title: 'One event type changes shape (sheet.read v1 -> v2); old and new versions run side by side and nothing breaks',
  defaultScale: 2_000,
  scaleUnit: 'answer sheets',
  needs: ['applications', 'payments', 'allocation', 'scanning', 'hub', 'scoring', 'audit'],
  async run(ctx) {
    const { seed, reviewer, log } = ctx;
    const checks: StepCheck[] = [];
    const w = await seatedWorld(ctx, 0, 'S17');
    const keys = { 0: makeKey(seed, 0), 1: makeKey(seed, 1), 2: makeKey(seed, 2) } as Record<number, string[]>;
    await publishKeys(keys, 'provisional', 'provisional key');
    const answers = new Map(w.seats.map((s, i) => [s.candidateId, answersFor(seed, i, keys[s.shift])]));
    const batches = makeBatches(w.seats, w.centres, answers, 'S17');
    const half = Math.ceil(batches.length / 2);
    const firstHalf = batches.slice(0, half);
    const n1 = firstHalf.reduce((t, b) => t + b.sheets.length, 0);
    const versions = async () => {
      const st = await ok('GET', `${urls.audit()}/admin/audit/stats`, { token: reviewer });
      const v = (n: number) => st.byType.find((t: any) => t.type === 'sheet.read' && t.version === n)?.n ?? 0;
      return { v1: v(1) as number, v2: v(2) as number };
    };
    const unread = async () => (await ok('GET', `${urls.scoring()}/admin/scoring/status`, { token: reviewer })).perShift.reduce((t: number, p: any) => t + p.unread, 0) as number;

    // Phase 1: two scan-workers publish v1 and v2 side by side; the scoring-worker is pinned to v1 (old code).
    await ok('POST', `${urls.applications()}/admin/faults/pin`, { token: reviewer, body: { component: 'scoring-worker', type: 'sheet.read', version: 1 } });
    await uploadAll(firstHalf);
    const seen = await waitFor('every sheet of the first half read and announced', async () => { const v = await versions(); return v.v1 + v.v2 === n1 ? v : null; }, 600_000, 1000);
    // The old consumer reads every v1 sheet; the v2 ones wait for an upgraded consumer.
    const waiting = await waitFor('the old consumer to finish what it can read', async () => { const u = await unread(); return u === seen.v2 ? u + 1 : null; }, 600_000, 1000);
    await new Promise((r) => setTimeout(r, 12_000)); // two more deferral rounds: still waiting, not misread or dropped
    const still = await unread();
    const dl0 = await deadLetters();
    checks.push(check('both shapes were published side by side by the old and the new scan-worker', seen.v1 > 0 && seen.v2 > 0, `v1 ${seen.v1}, v2 ${seen.v2} of ${n1}`));
    checks.push(check('the old consumer (pinned to v1) read every v1 sheet, and left every v2 sheet waiting: none misread, none dropped, no dead letter', waiting - 1 === seen.v2 && still === seen.v2 && dl0 === 0,
      `${still} sheets waiting (v2 ${seen.v2}); ${dl0} dead letters`));
    const st0 = await ok('GET', `${urls.scoring()}/admin/scoring/status`, { token: reviewer });
    checks.push(check('meanwhile nothing is normalised or publishable on part of the sheets', !st0.latestNormalisationIsCurrent));

    // Phase 2: the consumer is upgraded (the pin removed); the waiting v2 sheets are read; the rest uploads with both shapes.
    await ok('DELETE', `${urls.applications()}/admin/faults/pin`, { token: reviewer });
    await waitSettled(reviewer);
    await uploadAll(batches.slice(half));
    await waitSettled(reviewer);
    const norm = await currentNormalisation(reviewer, 'normalisation over all sheets');
    const all = await versions();
    checks.push(check('after the upgrade every sheet of either shape is read and scored', all.v1 + all.v2 === w.seats.length && (await unread()) === 0, `v1 ${all.v1}, v2 ${all.v2}`));
    const scored = new Map<string, number>();
    for (const shift of [0, 1, 2]) {
      for (const sc of await pages<any>((o) => `${urls.scoring()}/admin/scores?shift=${shift}&keyVersion=${norm.keyVersions[String(shift)]}&offset=${o}&limit=10000`, 'scores', reviewer)) scored.set(sc.candidateId, sc.rawQ);
    }
    const sheets: OracleSheet[] = w.seats.map((s) => ({ candidateId: s.candidateId, applicationNo: s.applicationNo, dob: w.dob.get(s.candidateId)!, shift: s.shift, answers: answers.get(s.candidateId)! }));
    const oracle = oracleMerit(sheets, keys);
    const rawDiffers = oracle.filter((m) => scored.get(m.candidateId) !== m.rawQ).length;
    const marks = new Map((await pages<Mark>((o) => `${urls.scoring()}/admin/marks?normVersion=${norm.version}&offset=${o}&limit=10000`, 'marks', reviewer)).map((m) => [m.candidateId, m]));
    const meritDiffers = oracle.filter((m) => { const x = marks.get(m.candidateId); return !x || x.rank !== m.rank || x.normalisedC !== m.normalisedC; }).length;
    checks.push(check('scores and merit equal the oracle, whichever shape each sheet arrived in', rawDiffers === 0 && meritDiffers === 0, `${rawDiffers} raw and ${meritDiffers} merit differ of ${oracle.length}`));

    // v2 carries every marked bubble; it says the same as v1 wherever v1 can say it.
    const hist: any[] = [];
    for (let after = 0; ; ) {
      const page = await ok('GET', `${urls.audit()}/admin/history?types=sheet.read&after=${after}&limit=2000`, { token: reviewer });
      hist.push(...page.events);
      if (page.events.length < 2000) break;
      after = page.last;
    }
    const v2 = hist.filter((e) => e.version === 2);
    const several = v2.flatMap((e) => (e.payload.marks as string[]).filter((m) => m.length > 1));
    const v2Wrong = v2.filter((e) => (e.payload.marks as string[]).map((m) => (m === '' ? '-' : m.length === 1 ? m : '*')).join('') !== answers.get(e.payload.candidateId)).length;
    const v1Wrong = hist.filter((e) => e.version === 1).filter((e) => e.payload.answers !== answers.get(e.payload.candidateId)).length;
    checks.push(check('each shape carries exactly the answers on the sheet; v2 also names the bubbles where several were marked', v2Wrong === 0 && v1Wrong === 0 && v2.length > 0,
      `${v1Wrong} v1 and ${v2Wrong} v2 events differ from the sheet; ${several.length} several-marked questions named in v2 (e.g. ${several[0] ?? 'none'})`));
    log(`  sheet.read v1 ${all.v1}, v2 ${all.v2}; v2 waited ${seen.v2} sheets for the upgraded consumer`);
    return checks;
  },
};

// ---------------------------------------------------------------- scenario 14
type Selection = { departmentId: string; applicationNo: string; rank: number };
/** The runner's own fill of departments in merit order: posts per department, in order. */
function fill(merit: { applicationNo: string; rank: number }[], posts: [string, number][]): Map<string, Set<string>> {
  const ranked = [...merit].sort((a, b) => a.rank - b.rank);
  const out = new Map<string, Set<string>>();
  let at = 0;
  for (const [d, n] of posts) {
    out.set(d, new Set(ranked.slice(at, at + n).map((m) => m.applicationNo)));
    at += n;
  }
  return out;
}
const diff = (a: Set<string>, b: Set<string>) => [...a].filter((x) => !b.has(x)).sort();

export const s14: Scenario = {
  id: 14,
  title: 'After publication one shift\'s normalisation is found wrong; a corrected revision is published, ranks change, and every affected department is notified, one of them down for a day',
  defaultScale: 3_000,
  scaleUnit: 'candidates with sheets',
  needs: ['applications', 'payments', 'allocation', 'admitCards', 'scanning', 'hub', 'scoring', 'results', 'notifications', 'departmentSim'],
  async run(ctx) {
    const { reviewer, log } = ctx;
    const checks: StepCheck[] = [];
    const BAD_SHIFT = 1;
    const POSTS: [string, number][] = [['D01', 150], ['D02', 150], ['D03', 150], ['D04', 150]];
    const dept = (path: string, init: Parameters<typeof ok>[2] = {}) => ok(init.body ? 'POST' : 'GET', `${urls.departmentSim()}${path}`, { headers: control(), ...init });
    // The fault: a units bug in the normalisation code, live when the final normalisation is computed.
    const { w, keys2, answers, norm, revision } = await publishedWorld(ctx, 'S14', 300, async () => {
      await ok('PUT', `${urls.scoring()}/admin/posts`, { token: reviewer, body: { departments: POSTS.map(([departmentId, posts]) => ({ departmentId, posts })) } });
      await ok('POST', `${urls.scoring()}/admin/faults/normalisation`, { token: reviewer, body: { shift: BAD_SHIFT } });
    });
    const v1 = norm.version as number;
    const marksOf = (v: number) => pages<Mark & { shift: number }>((o) => `${urls.scoring()}/admin/marks?normVersion=${v}&offset=${o}&limit=10000`, 'marks', reviewer);
    const wrong = await marksOf(v1);
    const sheets: OracleSheet[] = w.seats.map((s) => ({ candidateId: s.candidateId, applicationNo: s.applicationNo, dob: w.dob.get(s.candidateId)!, shift: s.shift, answers: answers.get(s.candidateId)! }));
    const oracle = oracleMerit(sheets, keys2);
    const oracleBy = new Map(oracle.map((m) => [m.candidateId, m]));
    const before = fill(wrong, POSTS);
    const after = fill(oracle, POSTS);
    const affected = POSTS.map(([d]) => d).filter((d) => diff(before.get(d)!, after.get(d)!).length + diff(after.get(d)!, before.get(d)!).length > 0);
    const unaffected = POSTS.map(([d]) => d).filter((d) => !affected.includes(d));
    const down = affected[0];
    log(`  the runner's oracle says departments ${affected.join(', ') || 'none'} gain or lose people when the normalisation is corrected; ${down ?? 'none'} will be down`);

    // Revision 1 reached every department at its minute.
    await waitFor('every department told of the first selection', async () => {
      const st = await dept('/control/state');
      return POSTS.every(([d]) => st.received[`${d}|selection:${revision}`] === 1) ? st : null;
    }, 120_000, 500).catch(() => null);
    const st1 = await dept('/control/state');
    checks.push(check('every department received its first selection (signed) at the announced minute', POSTS.every(([d]) => st1.received[`${d}|selection:${revision}`] === 1),
      POSTS.map(([d]) => `${d}:${st1.received[`${d}|selection:${revision}`] ?? 0}`).join(' ')));

    // Found: recomputing from the stored raw marks shows exactly one shift disagrees.
    const ver1 = await ok('GET', `${urls.scoring()}/admin/normalisations/${v1}/verify`, { token: reviewer });
    const badShifts = ver1.shifts.filter((s: any) => !s.statsAgree || s.marksDiffering > 0).map((s: any) => s.shift);
    checks.push(check('the published normalisation is found wrong: recomputed from its raw marks, exactly one shift disagrees', ver1.ok === false && badShifts.length === 1 && badShifts[0] === BAD_SHIFT,
      `shifts disagreeing ${JSON.stringify(badShifts)}; shift ${BAD_SHIFT} stored sd ${ver1.shifts[BAD_SHIFT]?.stored.sd.toFixed(3)}, recomputed ${ver1.shifts[BAD_SHIFT]?.recomputed.sd.toFixed(3)}, ${ver1.shifts[BAD_SHIFT]?.marksDiffering} marks differ`));
    const wrongDiffers = wrong.filter((m) => { const e = oracleBy.get(m.candidateId); return !e || e.rank !== m.rank || e.normalisedC !== m.normalisedC; }).length;
    checks.push(check('the runner\'s independent oracle agrees the published list is wrong', wrongDiffers > 0, `${wrongDiffers} of ${wrong.length} differ from the oracle`));

    // The department's endpoint goes down; the bug is fixed and a correction is ordered, with a reason.
    if (down) await dept('/control/faults', { body: { downDepts: [down] } });
    await ok('DELETE', `${urls.scoring()}/admin/faults/normalisation`, { token: reviewer });
    const reason = `shift ${BAD_SHIFT + 1} standard deviation was computed in quarter-marks; corrected`;
    await ok('POST', `${urls.scoring()}/admin/normalisations/${v1}/recompute`, { token: reviewer, body: { reason } });
    await waitSettled(reviewer);
    const norm2 = await currentNormalisation(reviewer, 'corrected normalisation', true);
    const v2 = norm2.version as number;
    const ver2 = await ok('GET', `${urls.scoring()}/admin/normalisations/${v2}/verify`, { token: reviewer });
    checks.push(check('a new normalisation version corrects the old one, says which and why, and verifies', v2 === v1 + 1 && norm2.corrects === v1 && norm2.correctionReason === reason && ver2.ok === true,
      `version ${v2} corrects ${norm2.corrects}: "${norm2.correctionReason}"`));
    const again = await ok('POST', `${urls.scoring()}/admin/normalisations/${v1}/recompute`, { token: reviewer, body: { reason } });
    await waitSettled(reviewer);
    const norm3 = await currentNormalisation(reviewer, 'latest normalisation', true);
    checks.push(check('ordering the same correction again makes no third version', again.already === true && again.correctedBy === v2 && norm3.version === v2,
      `second order: already corrected by v${again.correctedBy}; latest is v${norm3.version}`));

    const right = await marksOf(v2);
    const byCand = new Map(wrong.map((m) => [m.candidateId, m]));
    const changedOther = right.filter((m) => m.shift !== BAD_SHIFT && byCand.get(m.candidateId)?.normalisedC !== m.normalisedC).length;
    const changedBad = right.filter((m) => m.shift === BAD_SHIFT && byCand.get(m.candidateId)?.normalisedC !== m.normalisedC).length;
    const ranksChanged = right.filter((m) => byCand.get(m.candidateId)?.rank !== m.rank).length;
    const oracleDiffers = right.filter((m) => { const e = oracleBy.get(m.candidateId); return !e || e.rank !== m.rank || e.normalisedC !== m.normalisedC || e.rawQ !== m.rawQ; }).length;
    checks.push(check('only the wrong shift\'s normalised marks change, ranks change, and the corrected list equals the oracle', changedOther === 0 && changedBad > 0 && ranksChanged > 0 && oracleDiffers === 0,
      `${changedBad} marks changed in shift ${BAD_SHIFT + 1}, ${changedOther} elsewhere; ${ranksChanged} ranks changed; ${oracleDiffers} of ${right.length} differ from the oracle`));

    // Published as revision 2 at an announced minute; nobody sees it before.
    const controller = await login('controller');
    const nowMs = (await ok('GET', `${urls.applications()}/admin/clock`)).nowMs as number;
    const announceAt = Math.ceil((nowMs + 10 * 60_000) / 60_000) * 60_000;
    const pub = await ok('POST', `${urls.scoring()}/admin/publications`, { token: controller, body: { kind: 'final', announceAt: new Date(announceAt).toISOString(), reason } });
    await waitSettled(reviewer);
    const withdrawnPeople = w.people.filter((p) => [...before.values()].some((s) => s.has(p.applicationNo)) && ![...after.values()].some((s) => s.has(p.applicationNo)));
    const addedPeople = w.people.filter((p) => ![...before.values()].some((s) => s.has(p.applicationNo)) && [...after.values()].some((s) => s.has(p.applicationNo)));
    const early = await Promise.all([...withdrawnPeople, ...addedPeople].map((p) => ok('GET', `${urls.results()}/selections/me`, { token: p.token })));
    const st2early = await dept('/control/state');
    const earlyDept = POSTS.filter(([d]) => st2early.received[`${d}|selection:${pub.revision}`]).length;
    checks.push(check('before the announced minute nobody sees the correction: candidates keep the old selection, no department is told',
      early.every((e, i) => e.state === (i < withdrawnPeople.length ? 'selected' : 'not_selected')) && earlyDept === 0, `${early.length} candidates read; ${earlyDept} departments told early`));
    await ok('POST', `${urls.applications()}/admin/clock/advance`, { token: reviewer, body: { to: new Date(announceAt).toISOString() } });
    await waitSettled(reviewer);
    const sum = await ok('GET', `${urls.results()}/admin/results/summary`, { token: reviewer });
    const pubs = sum.publications as any[];
    checks.push(check('the correction is revision 2, with its reason; revision 1 stays on record (invariant 7)', pub.revision === revision + 1 && pubs.length === 2 && pubs[1].reason === reason && pubs[1].normVersion === v2 && pubs[0].normVersion === v1,
      pubs.map((p) => `r${p.revision} n${p.normVersion} "${p.reason}"`).join('; ')));

    // Departments: the affected ones are told whom they gained and lost; the down one keeps being retried.
    const okDepts = affected.filter((d) => d !== down);
    await waitFor('reachable affected departments told', async () => {
      const st = await dept('/control/state');
      return okDepts.every((d) => st.received[`${d}|selection:${pub.revision}`] === 1) && (!down || st.refused > 0) ? st : null;
    }, 120_000, 500).catch(() => null);
    const bodyRight = async (d: string) => {
      const b = (await dept(`/control/received/${d}/selection:${pub.revision}`)).body;
      return !!b && JSON.stringify(b.added) === JSON.stringify(diff(after.get(d)!, before.get(d)!)) && JSON.stringify(b.withdrawn) === JSON.stringify(diff(before.get(d)!, after.get(d)!))
        && b.reason === reason && b.selected.length === after.get(d)!.size && b.selected.every((s: Selection) => after.get(d)!.has(s.applicationNo));
    };
    const st2 = await dept('/control/state');
    const okRight = await Promise.all(okDepts.map(bodyRight));
    checks.push(check('each reachable affected department is told at the minute exactly whom it gained and lost, and why', affected.length > 0 && okDepts.every((d, i) => st2.received[`${d}|selection:${pub.revision}`] === 1 && okRight[i]),
      `affected ${affected.join(',')}; reachable told ${okDepts.filter((d) => st2.received[`${d}|selection:${pub.revision}`]).join(',') || 'none'}; contents right ${okRight.filter(Boolean).length}/${okDepts.length}`));
    checks.push(check('a department whose selection did not change is not sent a change', unaffected.every((d) => !st2.received[`${d}|selection:${pub.revision}`]),
      unaffected.length ? `unaffected ${unaffected.join(',')}` : 'every department was affected'));

    // A day passes with the department down: the notice waits and is retried, never dropped.
    // Logins last 8 hours of platform time, so after the day everyone logs in again.
    let rv = reviewer;
    let refusedDuringDay = 0;
    if (down) {
      const r0 = (await dept('/control/state')).refused as number;
      for (let h = 6; h <= 24; h += 6) {
        rv = await login('reviewer');
        await ok('POST', `${urls.applications()}/admin/clock/advance`, { token: rv, body: { ms: 6 * 3_600_000 } });
        const target = (await dept('/control/state')).refused as number;
        await waitFor(`retried after ${h} hours`, async () => ((await dept('/control/state')).refused > target ? true : null), 60_000, 250).catch(() => null);
      }
      refusedDuringDay = ((await dept('/control/state')).refused as number) - r0;
      rv = await login('reviewer');
      const hooks = (await ok('GET', `${urls.notifications()}/admin/webhooks`, { token: rv })) as any[];
      // Webhooks go oldest first per department, so the retries fall on the oldest one still waiting.
      const pending = hooks.find((x) => x.departmentId === down && x.key === `selection:${pub.revision}`);
      const head = hooks.filter((x) => x.departmentId === down && x.status === 'pending').sort((a, b) => a.id - b.id)[0];
      checks.push(check(`while ${down} is down for a day its notice waits and is retried, never dropped`, refusedDuringDay >= 4 && pending?.status === 'pending' && head?.attempts >= 4,
        `${refusedDuringDay} refused attempts over the day; selection webhook ${pending?.status}; oldest waiting (${head?.key}) tried ${head?.attempts} times`));
      await dept('/control/faults', { body: { downDepts: [] } });
      await waitFor('the down department catches up', async () => ((await dept('/control/state')).received[`${down}|selection:${pub.revision}`] ? true : null), 120_000, 500).catch(() => null);
      await new Promise((r) => setTimeout(r, 3000));
      const st3 = await dept('/control/state');
      const mine = (st3.order as { dept: string; key: string }[]).filter((o) => o.dept === down).map((o) => o.key);
      const sel = mine.filter((k) => k.startsWith('selection:'));
      checks.push(check(`when ${down} comes back it receives the change once, in order after what it already had, with the right contents`,
        st3.received[`${down}|selection:${pub.revision}`] === 1 && JSON.stringify(sel) === JSON.stringify([`selection:${revision}`, `selection:${pub.revision}`]) && (await bodyRight(down)) && st3.repeats === 0 && st3.badSignature === 0,
        `${down} received in order: ${mine.join(', ')}; repeats ${st3.repeats}; bad signatures ${st3.badSignature}`));
    } else {
      checks.push(check('a department down for a day catches up', false, 'no department was affected, so none could be down'));
    }

    // Everywhere else: candidates and departments read the corrected selection from the read model.
    const relog = async (p: (typeof w.people)[number]) => login(p.applicationNo, `S14-password-${w.people.indexOf(p)}`);
    const now = await Promise.all([...withdrawnPeople, ...addedPeople].map(async (p) => ok('GET', `${urls.results()}/selections/me`, { token: await relog(p) })));
    const wOk = now.slice(0, withdrawnPeople.length).every((s) => s.state === 'withdrawn' && s.reason === reason);
    const aOk = now.slice(withdrawnPeople.length).every((s) => s.state === 'selected' && s.revision === pub.revision);
    checks.push(check('a candidate whose selection was withdrawn sees it as withdrawn, with the reason; a newly selected one sees it (invariant 8)', withdrawnPeople.length > 0 && wOk && aOk,
      `${withdrawnPeople.length} withdrawn and ${addedPeople.length} added among the ${w.people.length} candidates with logins`));
    const lists = await Promise.all(POSTS.map(([d]) => ok('GET', `${urls.results()}/departments/${d}/selections`, { token: rv })));
    const listsOk = lists.every((l, i) => l.revision === pub.revision && l.selected.length === after.get(POSTS[i][0])!.size && l.selected.every((s: Selection) => after.get(POSTS[i][0])!.has(s.applicationNo)));
    const d1 = await login('department');
    const other = await call('GET', `${urls.results()}/departments/D02/selections`, { token: d1 });
    const own = await call('GET', `${urls.results()}/departments/D01/selections`, { token: d1 });
    checks.push(check('each department\'s list in the read model is the corrected one; a department reads only its own', listsOk && own.status === 200 && other.status === 403,
      `lists right ${listsOk}; D01 reading D01 ${own.status}, D02 ${other.status}`));
    const dead = await deadLetters();
    checks.push(check('no message ended in a dead-letter queue', dead === 0, `${dead} dead letters`));
    return checks;
  },
};

// ---------------------------------------------------------------- scenario 8
/** What a person sees on the paper: the letters marked at each question ('' blank, 'AC' for the two the hub draws for '*'). */
const marksOf = (answers: string) => [...answers].map((a) => (a === '-' ? '' : a === '*' ? 'AC' : a));

export const s8: Scenario = {
  id: 8,
  title: '3,000 sheets cannot be read by machine: they go to people, the rest is scored without waiting; normalisation and publication wait',
  defaultScale: 10_000,
  scaleUnit: 'answer sheets',
  needs: ['applications', 'payments', 'allocation', 'scanning', 'hub', 'scoring'],
  async run(ctx) {
    const { seed, scale, reviewer, log } = ctx;
    const checks: StepCheck[] = [];
    const w = await seatedWorld(ctx, 1, 'S08');
    const keys = { 0: makeKey(seed, 0), 1: makeKey(seed, 1), 2: makeKey(seed, 2) } as Record<number, string[]>;
    await publishKeys(keys, 'final', 'final key');
    const answers = new Map(w.seats.map((s, i) => [s.candidateId, answersFor(seed, i, keys[s.shift])]));
    const batches = makeBatches(w.seats, w.centres, answers, 'S08');
    // 3,000 sheets (30% at small scales) get one to three faint marks the machine cannot decide.
    const U = Math.min(3_000, Math.floor(w.seats.length * 0.3));
    const r = rng(seed + 8);
    const all = batches.flatMap((b) => b.sheets);
    const unclear = new Map<string, number[]>();
    while (unclear.size < U) {
      const sh = all[Math.floor(r() * all.length)];
      if (unclear.has(sh.candidateId)) continue;
      const qs = [...new Set(Array.from({ length: 1 + Math.floor(r() * 3) }, () => Math.floor(r() * QUESTIONS)))].sort((a, b) => a - b);
      unclear.set(sh.candidateId, qs);
      sh.unclear = qs;
    }
    const t0 = Date.now();
    await uploadAll(batches);
    await waitSettled(reviewer);
    log(`  ${w.seats.length} sheets uploaded and read in ${Math.round((Date.now() - t0) / 1000)} s; ${U} have unclear marks`);

    const st = await ok('GET', `${urls.scanning()}/admin/scanning/stats`, { token: reviewer });
    checks.push(check('exactly the sheets with unclear marks wait for a person; every other sheet was read by machine', st.sheetsByStatus.needs_review === U && st.sheetsByStatus.read === w.seats.length - U,
      JSON.stringify(st.sheetsByStatus)));
    const sc = await ok('GET', `${urls.scoring()}/admin/scoring/status`, { token: reviewer });
    const scored = sc.perShift.reduce((n: number, p: any) => n + p.scored, 0);
    checks.push(check('the rest of scoring did not wait: every machine-read sheet is already scored', scored === w.seats.length - U, `${scored} scored, ${U} waiting for review`));
    const controller = await login('controller');
    const nowMs = (await ok('GET', `${urls.applications()}/admin/clock`)).nowMs as number;
    const early = await call('POST', `${urls.scoring()}/admin/publications`, { token: controller, body: { kind: 'final', announceAt: new Date(nowMs + 3_600_000).toISOString(), reason: 'should be refused' } });
    checks.push(check('where it must wait, it waits: no normalisation (each sheet moves its shift\'s mean) and publication refused', !sc.latestNormalisation && early.status === 409,
      `normalisation ${sc.latestNormalisation ? 'v' + sc.latestNormalisation.version : 'none'}; publication HTTP ${early.status}`));

    // People: three reviewers. One claims ten sheets and walks away.
    const [r1, r2, r3] = await Promise.all(['scan-reviewer', 'scan-reviewer-2', 'scan-reviewer-3'].map((u) => login(u)));
    const abandoned = (await ok('POST', `${urls.scanning()}/review/claim`, { token: r3, body: { limit: 10 } })).sheets as { sheetId: string }[];
    const image = async (id: string, token: string) => {
      const res = await fetch(`${urls.scanning()}/review/sheets/${id}/image`, { headers: { authorization: `Bearer ${token}` } });
      return { status: res.status, png: Buffer.from(await res.arrayBuffer()) };
    };
    const person = w.people[0];
    const probe = await image(abandoned[0].sheetId, person.token);
    checks.push(check('a candidate cannot open a sheet in the review queue (invariant 10)', probe.status === 403, `HTTP ${probe.status}`));

    // Who wrote which sheet: the runner looks up each claimed sheet's candidate from scanning's staff view.
    const sheetsToReview = (await ok('GET', `${urls.scanning()}/admin/sheets?status=needs_review&limit=10000`, { token: reviewer })).sheets as { id: string; candidateId: string; problem: string }[];
    const byId = new Map(sheetsToReview.map((s) => [s.id, s]));
    const stats: { claims: string[][]; seen: number; problemMatches: number; imageShowsUnclear: number; posted: number; failed: string[] } = { claims: [], seen: 0, problemMatches: 0, imageShowsUnclear: 0, posted: 0, failed: [] };
    const progress: number[] = [];
    const work = async (token: string) => {
      for (;;) {
        const claim = (await ok('POST', `${urls.scanning()}/review/claim`, { token, body: { limit: 50 } })).sheets as { sheetId: string; problem: string }[];
        if (claim.length === 0) return;
        stats.claims.push(claim.map((c) => c.sheetId));
        for (const c of claim) {
          const s = byId.get(c.sheetId)!;
          const want = unclear.get(s.candidateId) ?? [];
          if (c.problem === `unclear marks at questions ${want.map((q) => q + 1).join(', ')}`) stats.problemMatches++;
          const img = await image(c.sheetId, token);
          const read = readSheet(img.png);
          if (img.status === 200 && !read.ok && read.reason === 'unclear' && JSON.stringify(read.questions) === JSON.stringify(want)) stats.imageShowsUnclear++;
          stats.seen++;
          const res = await call('POST', `${urls.scanning()}/review/sheets/${c.sheetId}`, { token, body: { marks: marksOf(answers.get(s.candidateId)!) } });
          if (res.status === 201) stats.posted++;
          else stats.failed.push(`${res.status} ${JSON.stringify(res.body)}`);
        }
      }
    };
    // Progress as a person watching the queue sees it: one reader, one reading at a time.
    let reviewing = true;
    const watcher = (async () => {
      while (reviewing) {
        progress.push((await ok('GET', `${urls.scanning()}/admin/review/stats`, { token: reviewer })).waiting);
        await new Promise((res) => setTimeout(res, 500));
      }
      progress.push((await ok('GET', `${urls.scanning()}/admin/review/stats`, { token: reviewer })).waiting);
    })();
    const t1 = Date.now();
    await Promise.all([work(r1), work(r2)]);
    reviewing = false;
    await watcher;
    log(`  two reviewers answered ${stats.posted} sheets in ${Math.round((Date.now() - t1) / 1000)} s`);
    const flat = stats.claims.flat();
    checks.push(check('reviewers working at once never get the same sheet', new Set(flat).size === flat.length && !flat.some((id) => abandoned.some((a) => a.sheetId === id)),
      `${stats.claims.length} claims, ${flat.length} sheets, ${new Set(flat).size} distinct`));
    checks.push(check('a reviewer sees the image and exactly the questions the machine could not decide', stats.seen === U - abandoned.length && stats.problemMatches === stats.seen && stats.imageShowsUnclear === stats.seen,
      `${stats.seen} seen; problem text right for ${stats.problemMatches}; image unclear at the same questions for ${stats.imageShowsUnclear}`));
    checks.push(check('progress is shown: the waiting count only goes down', progress.every((p, i) => i === 0 || p <= progress[i - 1]) && progress.at(-1) === abandoned.length,
      `waiting ${progress.slice(0, 3).join(', ')} ... ${progress.slice(-2).join(', ')} over ${progress.length} readings`));

    // The ten abandoned sheets: held while the claim lasts, then back in the queue.
    const held = await ok('GET', `${urls.scanning()}/admin/review/stats`, { token: reviewer });
    const sc2 = await ok('GET', `${urls.scoring()}/admin/scoring/status`, { token: reviewer });
    await waitSettled(reviewer);
    const sc3 = await ok('GET', `${urls.scoring()}/admin/scoring/status`, { token: reviewer });
    checks.push(check('while ten sheets are still out with a reviewer, normalisation still waits', held.waiting === abandoned.length && held.claimed === abandoned.length && !sc2.latestNormalisation && !sc3.latestNormalisation,
      `waiting ${held.waiting}, claimed ${held.claimed}; normalisation ${sc3.latestNormalisation ? 'v' + sc3.latestNormalisation.version : 'none'}`));
    const lateAnswer = await call('POST', `${urls.scanning()}/review/sheets/${abandoned[0].sheetId}`, { token: r1, body: { marks: marksOf(answers.get(byId.get(abandoned[0].sheetId)!.candidateId)!) } });
    await ok('POST', `${urls.applications()}/admin/clock/advance`, { token: reviewer, body: { ms: 11 * 60_000 } });
    const reclaimed = (await ok('POST', `${urls.scanning()}/review/claim`, { token: r1, body: { limit: 50 } })).sheets as { sheetId: string }[];
    const expired = await call('POST', `${urls.scanning()}/review/sheets/${abandoned[1].sheetId}`, { token: r3, body: { marks: marksOf(answers.get(byId.get(abandoned[1].sheetId)!.candidateId)!) } });
    checks.push(check('a sheet cannot be answered without a claim; after the lease runs out it returns to the queue and the old claim no longer counts',
      lateAnswer.status === 409 && reclaimed.length === abandoned.length && reclaimed.every((c) => abandoned.some((a) => a.sheetId === c.sheetId)) && expired.status === 409,
      `answer without claim ${lateAnswer.status}; ${reclaimed.length} back in the queue; expired claim ${expired.status}`));
    for (const c of reclaimed) {
      const res = await call('POST', `${urls.scanning()}/review/sheets/${c.sheetId}`, { token: r1, body: { marks: marksOf(answers.get(byId.get(c.sheetId)!.candidateId)!) } });
      if (res.status === 201) stats.posted++;
      else stats.failed.push(`${res.status}`);
    }
    const one = reclaimed[0].sheetId;
    const okMarks = marksOf(answers.get(byId.get(one)!.candidateId)!);
    const again = await call('POST', `${urls.scanning()}/review/sheets/${one}`, { token: r1, body: { marks: okMarks } });
    const other = await call('POST', `${urls.scanning()}/review/sheets/${one}`, { token: r1, body: { marks: okMarks.map((m, i) => (i === 0 ? (m === 'A' ? 'B' : 'A') : m)) } });
    checks.push(check('the same answer sent twice is accepted once; a different answer for a reviewed sheet is refused', again.status === 200 && again.body.already === true && other.status === 409,
      `again ${again.status}, different ${other.status}`));
    await waitSettled(reviewer);

    const done = await ok('GET', `${urls.scanning()}/admin/review/stats`, { token: reviewer });
    checks.push(check('every unreadable sheet was reviewed once, by a person', done.waiting === 0 && done.reviewed === U && stats.posted === U && stats.failed.length === 0,
      `reviewed ${done.reviewed} of ${U} by ${done.reviewers} reviewers; ${stats.failed.length} failed ${stats.failed.slice(0, 2).join('; ')}`));
    const norm = await currentNormalisation(reviewer, 'normalisation after review', true);
    const marks = await pages<Mark>((o) => `${urls.scoring()}/admin/marks?normVersion=${norm.version}&offset=${o}&limit=10000`, 'marks', reviewer);
    const sheets: OracleSheet[] = w.seats.map((s) => ({ candidateId: s.candidateId, applicationNo: s.applicationNo, dob: w.dob.get(s.candidateId)!, shift: s.shift, answers: answers.get(s.candidateId)! }));
    const oracle = new Map(oracleMerit(sheets, keys).map((m) => [m.candidateId, m]));
    const differ = marks.filter((m) => { const e = oracle.get(m.candidateId); return !e || e.rank !== m.rank || e.normalisedC !== m.normalisedC || e.rawQ !== m.rawQ; }).length;
    checks.push(check('once review is done, normalisation runs over every sheet and equals the oracle', marks.length === w.seats.length && differ === 0, `${marks.length} marks, ${differ} differ`));
    const now2 = (await ok('GET', `${urls.applications()}/admin/clock`)).nowMs as number;
    const pub = await call('POST', `${urls.scoring()}/admin/publications`, { token: controller, body: { kind: 'final', announceAt: new Date(now2 + 3_600_000).toISOString(), reason: 'final result' } });
    checks.push(check('and the result can be published', pub.status === 201, `HTTP ${pub.status}`));
    const dead = await deadLetters();
    checks.push(check('no message ended in a dead-letter queue', dead === 0, `${dead} dead letters`));
    return checks;
  },
};

// ---------------------------------------------------------------- scenario 6
export const s6: Scenario = {
  id: 6,
  title: 'Thousands of candidates check and download their admit cards while generation is still running; they see where theirs is, and nothing falls over',
  defaultScale: 20_000,
  scaleUnit: 'admit cards generated',
  needs: ['applications', 'payments', 'allocation', 'admitCards'],
  async run(ctx) {
    const { seed, scale, reviewer, log } = ctx;
    const checks: StepCheck[] = [];
    const K = Math.min(2_000, Math.floor(scale / 5));
    // Candidates with logins apply while the bulk import runs, so their cards are spread through the run.
    const [, people] = await Promise.all([seedWorld(reviewer, seed, scale - K, log, K), publicCandidates(K, 'S06', 20)]);
    await publishAllocation(reviewer, log);
    await waitFor('admit cards to hold every seat', async () => ((await ok('GET', `${urls.admitCards()}/admin/cards/progress`, { token: reviewer })).seatHolders === scale ? true : null), 300_000, 1000);

    type View = { state: string; cardsAhead?: number; message?: string };
    const views = new Map<string, View[]>();
    const lat: number[] = [];
    const errors: string[] = [];
    let requests = 0;
    let pdfs = 0;
    let badPdfs = 0;
    const timed = async (url: string, token: string) => {
      const t = performance.now();
      requests++;
      try {
        const res = await fetch(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
        const body = Buffer.from(await res.arrayBuffer());
        lat.push(performance.now() - t);
        if (res.status >= 500 || res.status === 429) errors.push(`${res.status} ${url.replace(/.*\/cards/, '/cards')}`);
        return { status: res.status, body };
      } catch (e) {
        errors.push(`${(e as Error).name}: ${(e as Error).message}`);
        return { status: 0, body: Buffer.alloc(0) };
      }
    };
    const r = rng(seed + 6);
    let stop = false;
    const user = async (p: (typeof people)[number]) => {
      const seen: View[] = [];
      views.set(p.candidateId, seen);
      await new Promise((res) => setTimeout(res, r() * 2000));
      while (!stop) {
        const { status, body } = await timed(`${urls.admitCards()}/cards/me`, p.token);
        if (status === 200) {
          const v = JSON.parse(body.toString()) as View;
          seen.push({ state: v.state, cardsAhead: v.cardsAhead, message: v.message });
          if (v.state === 'ready') {
            const pdf = await timed(`${urls.admitCards()}/cards/me/pdf`, p.token);
            if (pdf.status === 200 && pdf.body.subarray(0, 5).toString() === '%PDF-') pdfs++;
            else badPdfs++;
            return;
          }
        }
        await new Promise((res) => setTimeout(res, 1000 + r() * 2000)); // a page that refreshes every 1 to 3 s
      }
    };
    const progress: { generated: number; pendingBulk: number }[] = [];
    const watch = (async () => {
      while (!stop) {
        progress.push(await ok('GET', `${urls.admitCards()}/admin/cards/progress`, { token: reviewer }));
        await new Promise((res) => setTimeout(res, 1000));
      }
    })();
    const t0 = Date.now();
    const users = Promise.all(people.map(user));
    await new Promise((res) => setTimeout(res, 3000)); // they are already asking before the release
    await ok('POST', `${urls.admitCards()}/admin/cards/release`, { token: reviewer });
    const finished = await Promise.race([users.then(() => true), new Promise<boolean>((res) => setTimeout(() => res(false), 1_800_000))]);
    stop = true;
    await watch;
    await waitSettled(reviewer);
    const secs = (Date.now() - t0) / 1000;
    const end = await ok('GET', `${urls.admitCards()}/admin/cards/progress`, { token: reviewer });
    lat.sort((a, b) => a - b);
    const pct = (q: number) => Math.round(lat[Math.min(lat.length - 1, Math.floor(q * lat.length))] ?? 0);
    log(`  ${K} candidates made ${requests} requests in ${Math.round(secs)} s while ${scale} cards were generated`);

    checks.push(check('nothing fell over: no request failed, timed out or was turned away', finished && errors.length === 0 && requests > K,
      `${requests} requests (${Math.round(requests / secs)} a second); ${errors.length} failed ${errors.slice(0, 3).join('; ')}; latency p50 ${pct(0.5)} ms, p95 ${pct(0.95)} ms, max ${pct(1)} ms`));
    const all = [...views.values()];
    // Every answer says where the card is: not released yet, its place in the queue, or ready (with the centre and seat).
    const says = (x: View & Record<string, any>) => x.state === 'not_released' || (x.state === 'queued' && typeof x.cardsAhead === 'number' && /ahead/.test(x.message ?? '')) || (x.state === 'ready');
    const allSay = all.filter((v) => v.length > 0 && v.every(says) && v.at(-1)!.state === 'ready').length;
    const sawWait = all.filter((v) => v.length > 1 && v.slice(0, -1).every((x) => x.state === 'not_released' || x.state === 'queued')).length;
    const sawQueue = all.filter((v) => v.some((x) => x.state === 'queued')).length;
    checks.push(check('every answer told the candidate where their card was (not released yet, how many cards are ahead, or ready), ending in ready', allSay === K && sawQueue > K / 2,
      `${allSay} of ${K}; ${sawWait} saw a waiting state before ready (the others' first answer came after their card was made); ${sawQueue} saw their place in the queue`));
    const rises = all.flatMap((v) => v.flatMap((x, i) => (i > 0 && x.state === 'queued' && v[i - 1].state === 'queued' && x.cardsAhead! > v[i - 1].cardsAhead! ? [`${v[i - 1].cardsAhead}->${x.cardsAhead} (answer ${i + 1} of ${v.length})`] : [])));
    const rising = all.filter((v) => v.some((x, i) => i > 0 && x.state === 'queued' && v[i - 1].state === 'queued' && x.cardsAhead! > v[i - 1].cardsAhead!)).length;
    const firstAhead = all.map((v) => v.find((x) => x.state === 'queued')?.cardsAhead).filter((n): n is number => n !== undefined).sort((a, b) => a - b);
    checks.push(check('the place in the queue only goes down', rising === 0, `${rising} candidates saw it rise ${rises.slice(0, 5).join(', ')}; first places seen from ${firstAhead[0]} to ${firstAhead.at(-1)}`));
    checks.push(check('every candidate downloaded their own card as soon as it was ready', pdfs === K && badPdfs === 0, `${pdfs} PDFs, ${badPdfs} bad`));
    const went = progress.every((p, i) => i === 0 || p.generated >= progress[i - 1].generated);
    checks.push(check('generation finished with every card, its progress only going forward', end.generated === scale && end.pendingBulk === 0 && went,
      `${end.generated} of ${scale} generated; ${progress.length} progress readings`));
    const dead = await deadLetters();
    checks.push(check('no message ended in a dead-letter queue', dead === 0, `${dead} dead letters`));
    return checks;
  },
};
