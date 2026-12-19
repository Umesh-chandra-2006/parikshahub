// Phase 4 scenarios (M8). Scenario 18: the merit list is deleted and rebuilt
// from the system's own history (the audit service's copy of every event); the
// rebuilt list must match the published one exactly. The same run proves the
// audit store is append-only, that one trace ID follows a request across
// services, and that a replay into a consumer's queue changes nothing it already has.
import { createHash } from 'node:crypto';
import { call, control, login, ok, urls, waitFor } from './api.js';
import { alerts, deadLetters, waitSettled } from './platform.js';
import { rng } from './world.js';
import { oracleMerit, type OracleSheet } from './oracle.js';
import { answersFor, makeBatches, makeKey, photo, uploadAll } from './phase2.js';
import { currentNormalisation, pages, publishKeys, revise, seatedWorld } from './phase3.js';
import type { Ctx, Scenario, StepCheck } from './scenarios.js';

const check = (name: string, pass: boolean, detail = ''): StepCheck => ({ name, pass, detail });
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
type Mark = { candidateId: string; applicationNo: string; rawQ: number; normalisedC: number; rank: number };
/** The published merit hash, computed by the runner from a list of marks: rank:applicationNo:normalisedC in rank order. */
const meritHash = (ms: Mark[]) => sha([...ms].sort((a, b) => a.rank - b.rank).map((m) => `${m.rank}:${m.applicationNo}:${m.normalisedC}`).join(','));

/** A world with sheets, revised final keys and a final result published at a minute that has passed. */
export async function publishedWorld(ctx: Ctx, tag: string, people = 5) {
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
