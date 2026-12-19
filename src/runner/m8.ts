// Phase 4 scenarios (M8). Scenario 18: the merit list is deleted and rebuilt
// from the system's own history (the audit service's copy of every event); the
// rebuilt list must match the published one exactly. The same run proves the
// audit store is append-only, that one trace ID follows a request across
// services, and that a replay into a consumer's queue changes nothing it already has.
import { createHash } from 'node:crypto';
import { call, login, ok, urls } from './api.js';
import { waitSettled } from './platform.js';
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
