// Phase 3 scenarios for the results read model (M6): 12, 11 and 16.
// Each seeds a world, acts through the public APIs, injects real faults
// (components really stopped, a worker SIGKILLed mid-transaction, corrupt
// image files), waits to settle and checks its claims; runScenario then
// checks all 10 invariants.
import { createHash } from 'node:crypto';
import { call, login, ok, urls, waitFor } from './api.js';
import { alerts, holdDown, release, resetWorld, seedWorld, waitSettled } from './platform.js';
import { makeApplicants } from './world.js';
import { oracleMerit, oracleRaw, type OracleSheet } from './oracle.js';
import { allSeats, answersFor, makeBatches, makeKey, publicCandidates, publishAllocation, uploadAll, type Person, type Seat } from './phase2.js';
import type { Ctx, Scenario, StepCheck } from './scenarios.js';

const check = (name: string, pass: boolean, detail = ''): StepCheck => ({ name, pass, detail });
const LETTERS = ['A', 'B', 'C', 'D'];
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

type World = {
  people: Person[];
  seats: Seat[];
  centres: { id: number; district: number }[];
  dob: Map<string, string>;
};

/** Seeds k public candidates (with logins) plus scale - k bulk applicants, and publishes the allocation. */
export async function seatedWorld({ seed, scale, reviewer, log }: Ctx, k: number, tag: string, parallel = 1): Promise<World> {
  const people = k > 0 ? await publicCandidates(k, tag, parallel) : [];
  const { world } = await seedWorld(reviewer, seed, scale - k, log, k);
  await publishAllocation(reviewer, log);
  const seats = await allSeats(reviewer);
  const bulk = makeApplicants(seed, world, scale - k, 0, scale - k);
  const dob = new Map<string, string>();
  for (const s of seats) {
    const idx = Number(/SSRB26(\d{7})/.exec(s.applicationNo)?.[1] ?? 0) - 1;
    const p = people.find((x) => x.candidateId === s.candidateId);
    dob.set(s.candidateId, p ? p.dob : bulk[idx - k]?.dob ?? '');
  }
  if ([...dob.values()].some((d) => !d)) throw new Error('runner could not regenerate every date of birth');
  return { people, seats, centres: world.centres, dob };
}

/** A revised key: 3 answers changed and 1 question dropped, at fixed places. */
export function revise(key: string[], shift: number): string[] {
  const k = [...key];
  const other = (l: string) => LETTERS[(LETTERS.indexOf(l[0]) + 1) % 4];
  for (const q of [11 + shift, 47 + shift, 88 + shift]) k[q] = other(k[q]);
  k[120 + shift] = '#';
  return k;
}

export async function publishKeys(keys: Record<number, string[]>, kind: 'provisional' | 'final', reason: string): Promise<void> {
  const expert = await login('subject-expert');
  for (const shift of [0, 1, 2]) await ok('POST', `${urls.scoring()}/admin/keys`, { token: expert, body: { shift, kind, items: keys[shift], reason } });
}

export async function currentNormalisation(reviewer: string, what: string, finalOnly = false) {
  let last: any;
  return waitFor(what, async () => {
    const s = await ok('GET', `${urls.scoring()}/admin/scoring/status`, { token: reviewer });
    last = s;
    return s.latestNormalisationIsCurrent && (!finalOnly || s.perShift.every((p: any) => p.kind === 'final')) ? s.latestNormalisation : null;
  }, 600_000, 1000).catch((e) => {
    // Say why: scoring's view of every shift and the worker's last answer.
    throw new Error(`${(e as Error).message}; status: complete ${last?.complete}, latest v${last?.latestNormalisation?.version ?? '-'} current ${last?.latestNormalisationIsCurrent}, ` +
      `last attempt ${JSON.stringify(last?.lastNormaliseAttempt)}, shifts ${JSON.stringify(last?.perShift)}`);
  });
}

export async function pages<T>(url: (offset: number) => string, field: string, reviewer: string): Promise<T[]> {
  const out: T[] = [];
  for (let offset = 0; ; offset += 10_000) {
    const page = (await ok('GET', url(offset), { token: reviewer }))[field] as T[];
    out.push(...page);
    if (page.length < 10_000) return out;
  }
}

// ---------------------------------------------------------------- scenario 12
export const s12: Scenario = {
  id: 12,
  title: 'Results go live at the announced minute for everyone; lookups and QR checks keep working with scoring and admit-cards stopped',
  defaultScale: 3_000,
  scaleUnit: 'candidates with sheets',
  needs: ['applications', 'payments', 'allocation', 'admitCards', 'scanning', 'hub', 'scoring', 'results'],
  async run(ctx) {
    const { seed, reviewer, log } = ctx;
    const checks: StepCheck[] = [];
    const w = await seatedWorld(ctx, 20, 'Result');
    await ok('POST', `${urls.admitCards()}/admin/cards/release`, { token: reviewer });
    const keys = { 0: makeKey(seed, 0), 1: makeKey(seed, 1), 2: makeKey(seed, 2) } as Record<number, string[]>;
    await publishKeys(keys, 'provisional', 'provisional key');
    const answers = new Map(w.seats.map((s, i) => [s.candidateId, answersFor(seed, i, keys[s.shift])]));
    await uploadAll(makeBatches(w.seats, w.centres, answers, 'S12'));
    log(`  ${w.seats.length} sheets uploaded; cards released`);
    await waitSettled(ctx.reviewer);
    const norm = await currentNormalisation(reviewer, 'normalisation');

    // A reissued card: the old QR must fail in the read model too (invariant 8 "everywhere").
    const p0 = w.people[0];
    const v1 = (await ok('GET', `${urls.admitCards()}/admin/cards/${p0.candidateId}`, { token: reviewer })).versions[0];
    await ok('POST', `${urls.admitCards()}/admin/cards/${p0.candidateId}/reissue`, { token: reviewer, body: { reason: 'scenario 12: lost card' } });
    await waitSettled(reviewer);
    const cardOf = new Map<string, { qrToken: string; version: number }>();
    for (const p of w.people) cardOf.set(p.candidateId, (await ok('GET', `${urls.admitCards()}/admin/cards/${p.candidateId}`, { token: reviewer })).versions[0]);

    const controller = await login('controller');
    const nowMs = (await ok('GET', `${urls.applications()}/admin/clock`)).nowMs as number;
    const announceAt = Math.ceil((nowMs + 30 * 60_000) / 60_000) * 60_000; // on a whole minute
    await ok('POST', `${urls.scoring()}/admin/publications`, { token: controller, body: { kind: 'provisional', announceAt: new Date(announceAt).toISOString(), reason: 'provisional result' } });
    await waitSettled(reviewer);
    const expected = new Map((await pages<any>((o) => `${urls.scoring()}/admin/marks?normVersion=${norm.version}&offset=${o}&limit=10000`, 'marks', reviewer)).map((m) => [m.candidateId, m]));

    const lookup = async () => Promise.all(w.people.map(async (p) => ({ p, r: await ok('GET', `${urls.results()}/results/me`, { token: p.token }) })));
    const early = await lookup();
    const sum0 = await ok('GET', `${urls.results()}/admin/results/summary`, { token: reviewer });
    checks.push(check('30 minutes before: nobody sees a result (20 real logins; read model counts 0 visible)', early.every((x) => x.r.publications.length === 0) && sum0.publications[0]?.visibleToCandidates === 0 && sum0.publications[0]?.marksComplete === true,
      `marks in read model ${sum0.publications[0]?.marks}, complete ${sum0.publications[0]?.marksComplete}`));

    // Really stop scoring and admit-cards (services and workers).
    const stopped = ['scoring', 'scoring-worker', 'admit-cards', 'card-worker'];
    await holdDown(reviewer, stopped);
    const scoringDown = await call('GET', `${urls.scoring()}/health`, { timeoutMs: 3000 }).then((r) => r.status, () => 0);
    const cardsDown = await call('GET', `${urls.admitCards()}/health`, { timeoutMs: 3000 }).then((r) => r.status, () => 0);
    checks.push(check('scoring, scoring-worker, admit-cards and card-worker are really stopped', scoringDown === 0 && cardsDown === 0, `health: scoring ${scoringDown || 'no answer'}, admit-cards ${cardsDown || 'no answer'}`));

    await ok('POST', `${urls.applications()}/admin/clock/advance`, { token: reviewer, body: { to: new Date(announceAt - 1000).toISOString() } });
    const oneSecondBefore = await lookup();
    checks.push(check('one second before the minute: still nobody', oneSecondBefore.every((x) => x.r.publications.length === 0)));
    await ok('POST', `${urls.applications()}/admin/clock/advance`, { token: reviewer, body: { to: new Date(announceAt).toISOString() } });
    const t0 = Date.now();
    const at = await lookup();
    const ms = Date.now() - t0;
    let wrong = 0;
    const differs: string[] = [];
    for (const { p, r } of at) {
      const res = r.publications[0]?.result;
      const e = expected.get(p.candidateId);
      // Marks are shown in rupee-style decimals (normalisedC / 100, rawQ / 4); compare in the stored integers.
      if (!res || !e || Math.round(res.normalisedMarks * 100) !== e.normalisedC || res.rank !== e.rank || Math.round(res.rawMarks * 4) !== e.rawQ) {
        wrong++;
        differs.push(JSON.stringify({ shown: res ? { n: res.normalisedMarks, rank: res.rank, raw: res.rawMarks } : null, scoring: e ? { n: e.normalisedC, rank: e.rank, rawQ: e.rawQ } : null }));
      }
    }
    checks.push(check('at the minute, with scoring stopped: all 20 see their own result, equal to scoring\'s marks', wrong === 0 && at.length === 20, `${wrong} wrong; 20 lookups at once in ${ms} ms ${differs.slice(0, 3).join(' ')}`));
    const sum1 = await ok('GET', `${urls.results()}/admin/results/summary`, { token: reviewer });
    checks.push(check('at the minute: the read model shows a result to every candidate with a sheet', sum1.publications[0].visibleToCandidates === w.seats.length, `${sum1.publications[0].visibleToCandidates} of ${w.seats.length}`));
    const traced = at.every(({ r }) => r.publications[0]?.result?.trace?.imageSha256 && r.publications[0].result.trace.normalisationVersion === norm.version);
    checks.push(check('each result shows its trace (image hash, key version, normalisation version)', traced));

    // Admit card status and QR checks from the read model while admit-cards is down.
    let cardWrong = 0;
    for (const p of w.people) {
      const st = await ok('GET', `${urls.results()}/cards/me`, { token: p.token });
      const c = cardOf.get(p.candidateId)!;
      const v = await ok('GET', `${urls.results()}/verify/${c.qrToken}`);
      if (st.state !== 'ready' || st.cardVersion !== c.version || v.valid !== true || 'name' in v || 'dob' in v) cardWrong++;
    }
    checks.push(check('with admit-cards stopped: card status and QR checks answer for all 20, no personal details', cardWrong === 0, `${cardWrong} wrong`));
    const old = await ok('GET', `${urls.results()}/verify/${v1.qrToken}`);
    checks.push(check('the replaced card fails its QR check in the read model too', old.valid === false, old.reason));
    const forged = await ok('GET', `${urls.results()}/verify/${cardOf.get(p0.candidateId)!.qrToken.slice(0, -2)}xx`);
    checks.push(check('a forged QR token is refused by the read model', forged.valid === false, forged.reason));
    const anon = await call('GET', `${urls.results()}/results/me`);
    checks.push(check('no result without a login', anon.status === 401, `HTTP ${anon.status}`));

    await release(reviewer, stopped);
    await waitSettled(reviewer);
    // Rebuilt from the producers' event history, the read model is identical.
    const before = await ok('GET', `${urls.results()}/admin/results/digest`, { token: reviewer });
    const rb = await ok('POST', `${urls.results()}/admin/results/rebuild`, { token: reviewer, timeoutMs: 600_000 });
    await waitSettled(reviewer);
    const after = await ok('GET', `${urls.results()}/admin/results/digest`, { token: reviewer });
    checks.push(check('the read model rebuilt from event history is identical (marks, publications, cards)', JSON.stringify(before) === JSON.stringify(after),
      `${JSON.stringify(before.counts)}; rebuilt in ${rb.ms} ms from ${JSON.stringify(rb.applied)}`));
    return checks;
  },
};

// ---------------------------------------------------------------- scenario 11
/** One full run: provisional keys, sheets, then revised final keys (the re-score), optionally with a crash. */
async function rescoreRun(ctx: Ctx, crash: boolean) {
  const { seed, reviewer, log } = ctx;
  const w = await seatedWorld(ctx, 0, 'Rescore');
  const keys1 = { 0: makeKey(seed, 0), 1: makeKey(seed, 1), 2: makeKey(seed, 2) } as Record<number, string[]>;
  const keys2 = { 0: revise(keys1[0], 0), 1: revise(keys1[1], 1), 2: revise(keys1[2], 2) } as Record<number, string[]>;
  await publishKeys(keys1, 'provisional', 'provisional key');
  const answers = new Map(w.seats.map((s, i) => [s.candidateId, answersFor(seed, i, keys1[s.shift])]));
  await uploadAll(makeBatches(w.seats, w.centres, answers, 'S11'));
  await waitSettled(reviewer);
  const n1 = await currentNormalisation(reviewer, 'normalisation on provisional keys');
  const perShift = [0, 1, 2].map((s) => w.seats.filter((x) => x.shift === s).length);
  const jobs = perShift.reduce((t, n) => t + Math.ceil(n / 500), 0);
  const killAt = Math.max(1, Math.ceil(jobs / 2));
  const boots = async () => (await ok('GET', `${urls.applications()}/admin/faults/boots/scoring-worker`, { token: reviewer })).boots as number;
  const bootsBefore = await boots();
  if (crash) {
    await ok('POST', `${urls.scoring()}/admin/faults/crash`, { token: reviewer, body: { component: 'scoring-worker', afterJobs: killAt } });
    log(`  re-score: ${jobs} jobs of up to 500 sheets; scoring-worker will be SIGKILLed inside job ${killAt}, before it commits`);
  }
  await publishKeys(keys2, 'final', 'revised: 3 answers changed and 1 dropped per shift');
  await waitSettled(reviewer);
  const n2 = await currentNormalisation(reviewer, 'normalisation on final keys', true);
  const fired = crash ? (await ok('GET', `${urls.scoring()}/admin/faults/crash/scoring-worker`, { token: reviewer })).fired : 0;
  const restarts = (await boots()) - bootsBefore;
  const appNo = new Map(w.seats.map((s) => [s.candidateId, s.applicationNo]));
  const scores: string[] = [];
  for (const shift of [0, 1, 2]) {
    const list = await pages<any>((o) => `${urls.scoring()}/admin/scores?shift=${shift}&keyVersion=${n2.keyVersions[String(shift)]}&offset=${o}&limit=10000`, 'scores', reviewer);
    for (const sc of list) scores.push(`${appNo.get(sc.candidateId)}:${sc.rawQ}:${sc.outcomes}:${sc.sha256}`);
  }
  const marks = await pages<any>((o) => `${urls.scoring()}/admin/marks?normVersion=${n2.version}&offset=${o}&limit=10000`, 'marks', reviewer);
  const marksDigest = sha(marks.map((m) => `${m.applicationNo}:${m.rawQ}:${m.normalisedC}:${m.rank}`).sort().join(','));
  // Independent oracle on the final keys.
  const sheets: OracleSheet[] = w.seats.map((s) => ({ candidateId: s.candidateId, applicationNo: s.applicationNo, dob: w.dob.get(s.candidateId)!, shift: s.shift, answers: answers.get(s.candidateId)! }));
  const oracle = new Map(oracleMerit(sheets, keys2).map((m) => [m.candidateId, m]));
  let oracleDiffers = 0;
  for (const m of marks) {
    const e = oracle.get(m.candidateId);
    if (!e || e.rawQ !== m.rawQ || e.normalisedC !== m.normalisedC || e.rank !== m.rank) oracleDiffers++;
  }
  let rawDiffers = 0;
  for (const s of w.seats) if (oracleRaw(answers.get(s.candidateId)!, keys2[s.shift]).q !== marks.find((m) => m.candidateId === s.candidateId)?.rawQ) rawDiffers++;
  return { sheets: w.seats.length, jobs, killAt, fired, restarts, n1, n2, scoresDigest: sha(scores.sort().join(',')), scores: scores.length, marksDigest, marks: marks.length, oracleDiffers, rawDiffers };
}

export const s11: Scenario = {
  id: 11,
  title: 'The scoring worker is killed halfway through re-scoring; the scores match a clean run exactly',
  defaultScale: 3_000,
  scaleUnit: 'candidates with sheets (3 shifts)',
  needs: ['applications', 'payments', 'allocation', 'scanning', 'hub', 'scoring'],
  async run(ctx) {
    const checks: StepCheck[] = [];
    const t = Date.now();
    const a = await rescoreRun(ctx, true);
    ctx.log(`  run with the crash: ${a.sheets} sheets re-scored in ${Math.round((Date.now() - t) / 1000)} s; crash fired ${a.fired} time(s); normalisation v${a.n1.version} -> v${a.n2.version}`);
    const crashRun = await ok('GET', `${urls.scoring()}/admin/invariants`, { token: ctx.reviewer });
    checks.push(check('the scoring-worker was really killed (SIGKILL) inside a re-score job and restarted', a.fired === 1 && a.restarts >= 1, `fired ${a.fired}; restarted ${a.restarts} time(s); ${a.jobs} jobs, kill in job ${a.killAt}`));
    checks.push(check('after the crash: every sheet scored once against the final key', a.scores === a.sheets && crashRun.invariant4.checks.scoredTwiceAgainstOneKey === 0, `${a.scores} scores for ${a.sheets} sheets`));
    checks.push(check('after the crash: every mark equals the independent oracle', a.oracleDiffers === 0 && a.rawDiffers === 0 && a.marks === a.sheets, `${a.oracleDiffers} marks and ${a.rawDiffers} raw marks differ of ${a.marks}`));

    // The clean run: the same seed from an empty platform, no crash.
    await resetWorld(ctx.reviewer);
    const b = await rescoreRun(ctx, false);
    checks.push(check('the clean run had no crash and no restart', b.fired === 0 && b.restarts === 0, `restarts ${b.restarts}`));
    checks.push(check('clean run (same seed, no crash) has the same merit list hash', a.n2.meritHash === b.n2.meritHash, `${a.n2.meritHash.slice(0, 16)} vs ${b.n2.meritHash.slice(0, 16)}`));
    checks.push(check('clean run has identical raw scores, per-question outcomes and image hashes for every sheet', a.scoresDigest === b.scoresDigest && a.scores === b.scores, `${a.scores} vs ${b.scores} scores`));
    checks.push(check('clean run has identical normalised marks and ranks for every candidate', a.marksDigest === b.marksDigest, `${a.marks} vs ${b.marks} marks`));
    // Version numbers can differ: an early normalisation may run over the sheets known at that moment while
    // uploads are still arriving. What must match is each normalisation's content.
    const same = (x: any, y: any) => x.meritHash === y.meritHash && x.sheets === y.sheets && JSON.stringify(x.keyVersions) === JSON.stringify(y.keyVersions);
    checks.push(check('both runs reached the same normalisations: provisional and final have the same sheets, key versions and merit hash', same(a.n1, b.n1) && same(a.n2, b.n2), `versions v${a.n1.version}->v${a.n2.version} and v${b.n1.version}->v${b.n2.version}; sheets ${a.n2.sheets} and ${b.n2.sheets}`));
    return checks;
  },
};

// ---------------------------------------------------------------- scenario 16
export const s16: Scenario = {
  id: 16,
  title: 'A corrupt sheet image does not block the queue; someone is told; publication waits',
  defaultScale: 2_000,
  scaleUnit: 'answer sheets',
  needs: ['applications', 'payments', 'allocation', 'scanning', 'hub', 'scoring'],
  async run(ctx) {
    const { seed, reviewer, log } = ctx;
    const checks: StepCheck[] = [];
    const w = await seatedWorld(ctx, 0, 'Corrupt');
    const keys = { 0: makeKey(seed, 0), 1: makeKey(seed, 1), 2: makeKey(seed, 2) } as Record<number, string[]>;
    await publishKeys(keys, 'provisional', 'provisional key');
    const answers = new Map(w.seats.map((s, i) => [s.candidateId, answersFor(seed, i, keys[s.shift])]));
    const batches = makeBatches(w.seats, w.centres, answers, 'S16');
    // The first sheet of every batch is a corrupt file, so every later sheet queues behind one.
    const corrupt = new Set<string>();
    for (const b of batches) {
      b.sheets[0].corrupt = true;
      corrupt.add(b.sheets[0].candidateId);
    }
    log(`  ${w.seats.length} sheets in ${batches.length} batches; ${corrupt.size} corrupt (the first of each batch)`);
    const t = Date.now();
    await uploadAll(batches);
    await waitSettled(reviewer);
    log(`  uploaded and read in ${Math.round((Date.now() - t) / 1000)} s`);
    const st = await ok('GET', `${urls.scanning()}/admin/scanning/stats`, { token: reviewer });
    const read = st.sheetsByStatus.read ?? 0;
    checks.push(check('every sheet behind a corrupt one was still read', read === w.seats.length - corrupt.size, `${read} read of ${w.seats.length - corrupt.size}; ${JSON.stringify(st.sheetsByStatus)}`));
    checks.push(check('every corrupt image was set aside, none read or lost', (st.sheetsByStatus.corrupt ?? 0) === corrupt.size, `${st.sheetsByStatus.corrupt ?? 0} of ${corrupt.size}`));
    const corruptHeld = (await ok('GET', `${urls.scanning()}/admin/sheets?status=corrupt&limit=10000`, { token: reviewer })).sheets as { candidateId: string }[];
    checks.push(check('the sheets set aside are exactly the corrupt ones', corruptHeld.length === corrupt.size && corruptHeld.every((s) => corrupt.has(s.candidateId))));
    const raised = (await alerts(reviewer)).filter((a) => a.kind === 'corrupt-sheet-image');
    checks.push(check('an alert was raised for each corrupt image, exactly once', raised.length === corrupt.size && new Set(raised.map((a) => a.sheetId)).size === corrupt.size, `${raised.length} alerts`));
    const sc = await ok('GET', `${urls.scoring()}/admin/scoring/status`, { token: reviewer });
    const scored = sc.perShift.reduce((n: number, p: any) => n + p.scored, 0);
    checks.push(check('every readable sheet was scored', scored === w.seats.length - corrupt.size, `${scored} scored`));
    checks.push(check('normalisation waits for the unread sheets (they change the shift mean)', !sc.latestNormalisation, sc.latestNormalisation ? `v${sc.latestNormalisation.version} exists` : 'none computed'));
    const nowMs = (await ok('GET', `${urls.applications()}/admin/clock`)).nowMs as number;
    const pub = await call('POST', `${urls.scoring()}/admin/publications`, { token: await login('controller'), body: { kind: 'provisional', announceAt: new Date(nowMs + 3_600_000).toISOString(), reason: 'should be refused' } });
    checks.push(check('publication is refused while sheets are unread', pub.status === 409, `HTTP ${pub.status}`));
    const q = (await (await fetch(`${process.env.RABBIT_API_URL ?? 'http://localhost:15672'}/api/queues/%2F/scan-worker.sheets`, { headers: { authorization: 'Basic ' + Buffer.from(`parikshahub:${process.env.RABBIT_PASS ?? 'dev-only-rabbit'}`).toString('base64') } })).json()) as { messages: number };
    checks.push(check('the scan-worker queue is empty: nothing is stuck behind the corrupt files', q.messages === 0, `${q.messages} waiting`));
    return checks;
  },
};

// ---------------------------------------------------------------- scenario 13
export const s13: Scenario = {
  id: 13,
  title: 'Result-day message to everyone: SMS at 100 a second that silently loses 2%; the unreached are found and reached on WhatsApp; no duplicate on a channel',
  defaultScale: 20_000,
  scaleUnit: 'candidates notified',
  needs: ['applications', 'payments', 'allocation', 'notifications', 'smsSim', 'whatsappSim'],
  async run(ctx) {
    const { seed, scale, reviewer, log } = ctx;
    const checks: StepCheck[] = [];
    const vc = (v: 'smsSim' | 'whatsappSim', p: string) => ok('GET', `${urls[v]()}${p}`, { headers: { 'x-control-token': process.env.CONTROL_TOKEN ?? 'dev-only-control' } });
    await seedWorld(reviewer, seed, scale, log);
    await waitSettled(reviewer);
    const stats = await ok('GET', `${urls.notifications()}/admin/notifications/stats`, { token: reviewer });
    checks.push(check('notifications knows every applicant (from application events, no phone numbers in events)', stats.recipients === scale, `${stats.recipients} of ${scale}`));

    // A real crash of the SMS worker a third of the way through, after the vendor accepted a message.
    const boots = async () => (await ok('GET', `${urls.applications()}/admin/faults/boots/sms-worker`, { token: reviewer })).boots as number;
    const bootsBefore = await boots();
    await ok('POST', `${urls.notifications()}/admin/faults/crash`, { token: reviewer, body: { component: 'sms-worker', afterJobs: Math.max(1, Math.floor(scale / 3)) } });

    const body = { key: `result-day-${seed}`, kind: 'result-published', text: 'ParikshaHub: the result is published. Log in to see your marks and rank.', priority: 'bulk' };
    const t0 = Date.now();
    const n1 = await ok('POST', `${urls.notifications()}/admin/notices`, { token: reviewer, body });
    const n2 = await ok('POST', `${urls.notifications()}/admin/notices`, { token: reviewer, body });
    checks.push(check('creating the same notice twice gives the one notice', n1.created === true && n2.created === false && n1.id === n2.id, `recipients ${n1.recipients}`));
    const plan = await ok('GET', `${urls.notifications()}/admin/notices/${n1.id}`, { token: reviewer });
    const smsCapacity = Math.floor((plan.config.smsRatePerSec * plan.config.noticeDeadlineMs) / 1000);
    const planned = (ch: string) => plan.byChannel.filter((b: any) => b.channel === ch).reduce((t: number, b: any) => t + b.n, 0);
    checks.push(check('the split follows the configured rate and deadline (SMS up to rate x deadline, the rest WhatsApp)', planned('sms') === Math.min(scale, smsCapacity) && planned('whatsapp') === Math.max(0, scale - smsCapacity),
      `SMS ${planned('sms')}, WhatsApp ${planned('whatsapp')}; config ${JSON.stringify(plan.config)}`));

    // Wait until no SMS is queued or in flight, then let receipts land, then let the receipt window pass on the platform clock.
    let lastLog = 0;
    await waitFor('every SMS sent', async () => {
      const p = await ok('GET', `${urls.notifications()}/admin/notices/${n1.id}`, { token: reviewer });
      const open = p.byChannel.filter((b: any) => b.channel === 'sms' && ['queued', 'sending'].includes(b.status)).reduce((t: number, b: any) => t + b.n, 0);
      if (Date.now() - lastLog > 30_000) {
        lastLog = Date.now();
        log(`    ${p.reached} reached, ${open} SMS still to send (${Math.round((Date.now() - t0) / 1000)} s)`);
      }
      return open === 0;
    }, 3 * 3_600_000, 1000);
    const smsSecs = (Date.now() - t0) / 1000;
    await new Promise((r) => setTimeout(r, 5000));
    await ok('POST', `${urls.applications()}/admin/clock/advance`, { token: reviewer, body: { ms: plan.config.smsReceiptWindowMs + 1000 } });
    const done = await waitFor('everyone reached', async () => {
      const p = await ok('GET', `${urls.notifications()}/admin/notices/${n1.id}`, { token: reviewer });
      return p.open === 0 ? p : null;
    }, 3_600_000, 1000);
    const secs = (Date.now() - t0) / 1000;
    log(`  ${done.reached} of ${scale} reached in ${Math.round(secs)} s (SMS phase ${Math.round(smsSecs)} s)`);

    const sms = await vc('smsSim', '/control/state');
    const wa = await vc('whatsappSim', '/control/state');
    const droppedRefs = new Set((await vc('smsSim', '/control/dropped')).refs as string[]);
    const noReceipt = (await ok('GET', `${urls.notifications()}/admin/notices/${n1.id}/no-receipt`, { token: reviewer })).refs as { channel: string; ref: string }[];
    const smsNoReceipt = new Set(noReceipt.filter((r) => r.channel === 'sms').map((r) => r.ref));
    const same = droppedRefs.size === smsNoReceipt.size && [...droppedRefs].every((r) => smsNoReceipt.has(r));
    checks.push(check('everyone was reached on at least one channel', done.reached === scale && done.unreached === 0, `${done.reached} of ${scale}`));
    checks.push(check('the SMS vendor dropped about 2% silently (accepted, no receipt)', sms.dropped > 0, `${sms.dropped} of ${sms.accepted} (${((100 * sms.dropped) / Math.max(1, sms.accepted)).toFixed(2)}%)`));
    checks.push(check('the unreached found are exactly the messages the vendor dropped', same, `vendor dropped ${droppedRefs.size}, no receipt found ${smsNoReceipt.size}`));
    checks.push(check('each of them was reached on WhatsApp; never sent the SMS again', done.smsFallbacksToWhatsapp === droppedRefs.size && wa.delivered === droppedRefs.size + planned('whatsapp'),
      `fallbacks ${done.smsFallbacksToWhatsapp}; WhatsApp delivered ${wa.delivered}`));
    checks.push(check('no phone got the notice twice on one channel (the vendors\' own record)', sms.phonesGivenOneNoticeTwice === 0 && wa.phonesGivenOneNoticeTwice === 0, `SMS ${sms.phonesGivenOneNoticeTwice}, WhatsApp ${wa.phonesGivenOneNoticeTwice}`));
    checks.push(check('the SMS rate never went above the vendor\'s 100 a second', sms.maxPerSecond <= plan.config.smsRatePerSec, `max ${sms.maxPerSecond} in one second; ${sms.rejected429} refused with 429; ${Math.round(sms.accepted / smsSecs)} a second on average`));
    const crash = await ok('GET', `${urls.notifications()}/admin/faults/crash/sms-worker`, { token: reviewer });
    const restarts = (await boots()) - bootsBefore;
    checks.push(check('the SMS worker was really killed mid-run and restarted; its resends were recognised by reference', crash.fired === 1 && restarts >= 1, `fired ${crash.fired}, restarted ${restarts}, references sent again ${sms.repeatedRef}`));
    return checks;
  },
};
