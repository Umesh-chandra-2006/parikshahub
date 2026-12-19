// Scenarios 4, 7 and 10: admit cards, scanning, and the revised key.
// Each one seeds a world, acts through the public APIs, injects real faults
// (a SIGKILLed worker, a connection cut mid-upload, a repeated batch), waits
// for the platform to settle, then checks its own claims; every invariant is
// checked afterwards by runScenario.
import { PNG } from 'pngjs';
import { call, control, login, ok, urls, waitFor } from './api.js';
import { seedWorld, waitSettled } from './platform.js';
import { makeApplicants, rng } from './world.js';
import { oracleChangedQuestions, oracleMerit, oracleRaw, type OracleSheet } from './oracle.js';
import type { Scenario, StepCheck } from './scenarios.js';

const check = (name: string, pass: boolean, detail = ''): StepCheck => ({ name, pass, detail });
const QUESTIONS = 150;
const LETTERS = ['A', 'B', 'C', 'D'];

export type Person = { candidateId: string; applicationNo: string; token: string; dob: string };
export type Seat = { candidateId: string; applicationNo: string; centreId: number; shift: number; seatNo: number };

/** Candidates who apply through the public form (with passwords), fee waived so they are eligible at once. */
export async function publicCandidates(k: number, tag: string, parallel = 1): Promise<Person[]> {
  const out: Person[] = new Array(k);
  let next = 0;
  // Several at a time keep the same order of application numbers only when parallel = 1.
  await Promise.all(
    Array.from({ length: Math.min(parallel, k) }, async () => {
      while (next < k) {
        const i = next++;
        const dob = `1998-0${(i % 9) + 1}-1${i % 9}`;
        const a = await ok('POST', `${urls.applications()}/applications`, {
          body: { name: `${tag} ${i + 1}`, dob, phone: `97${String(1000000 + i).padStart(8, '0')}`, prefs: [1, 2, 3], feeWaiver: true, password: `${tag}-password-${i}` },
        });
        out[i] = { candidateId: a.candidateId, applicationNo: a.applicationNo, token: a.token, dob };
      }
    }),
  );
  return out;
}

/** A small generated photo: a PNG with a coloured square. */
export function photo(seed: number): Buffer {
  const png = new PNG({ width: 48, height: 60 });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = (seed * 50) % 255;
    png.data[i + 1] = 120;
    png.data[i + 2] = 200;
    png.data[i + 3] = 255;
  }
  return PNG.sync.write(png);
}

export async function publishAllocation(reviewer: string, log: (s: string) => void): Promise<{ placed: number }> {
  const { runId } = await ok('POST', `${urls.allocation()}/admin/allocation/runs`, { token: reviewer, body: { mode: 'publish' } });
  const run = await waitFor(
    'allocation run',
    async () => {
      const r = await ok('GET', `${urls.allocation()}/admin/allocation/runs/${runId}`, { token: reviewer });
      return ['published', 'done', 'failed'].includes(r.status) ? r : null;
    },
    1_800_000,
    500,
  );
  if (run.status !== 'published') throw new Error(`allocation run ended ${run.status}: unplaced ${run.unplaced}`);
  log(`  allocation published: ${run.placed} placed`);
  return run;
}

export async function allSeats(reviewer: string): Promise<Seat[]> {
  const out: Seat[] = [];
  for (let offset = 0; ; offset += 10_000) {
    const page = (await ok('GET', `${urls.allocation()}/admin/allocation/seats?offset=${offset}&limit=10000`, { token: reviewer })).seats as Seat[];
    out.push(...page);
    if (page.length < 10_000) return out;
  }
}

// ---------------------------------------------------------------- scenario 4
export const s4: Scenario = {
  id: 4,
  title: 'Admit cards for every candidate in the background; a card-worker is killed halfway; no gaps, no duplicates',
  defaultScale: 20_000,
  scaleUnit: 'candidates (admit cards)',
  needs: ['applications', 'payments', 'allocation', 'admitCards'],
  async run({ seed, scale, reviewer, log }) {
    const checks: StepCheck[] = [];
    const people = await publicCandidates(2, 'Card');
    await ok('PUT', `${urls.applications()}/candidates/me/photo`, { token: people[0].token, raw: photo(seed), headers: { 'content-type': 'image/png' } });
    await seedWorld(reviewer, seed, scale - people.length, log, people.length);
    await publishAllocation(reviewer, log);
    await waitSettled(reviewer);
    const before = await ok('GET', `${urls.admitCards()}/admin/cards/progress`, { token: reviewer });
    checks.push(check('admit cards holds every published seat', before.seatHolders === scale, `${before.seatHolders} of ${scale}`));

    const half = Math.floor(scale / 2);
    const bootsBefore = (await ok('GET', `${urls.applications()}/admin/faults/boots/card-worker`, { token: reviewer })).boots;
    await ok('POST', `${urls.admitCards()}/admin/faults/crash`, { token: reviewer, body: { component: 'card-worker', afterJobs: half } });
    const started = Date.now();
    const rel = await ok('POST', `${urls.admitCards()}/admin/cards/release`, { token: reviewer });
    log(`  release requested for ${rel.cardsToCreate} cards; card-worker will be SIGKILLed after ${half} cards`);

    // While the bulk run is going, a candidate asks where their card is.
    const during = await waitFor('a queued or ready card status', async () => {
      const r = await ok('GET', `${urls.admitCards()}/cards/me`, { token: people[1].token });
      return ['queued', 'ready'].includes(r.state) ? r : null;
    }, 60_000);
    checks.push(check('during the run a candidate sees where their card is', true, `${during.state}${during.cardsAhead !== undefined ? `, ${during.cardsAhead} ahead` : ''}`));

    let last = 0;
    const done = await waitFor(
      'every card generated',
      async () => {
        const p = await ok('GET', `${urls.admitCards()}/admin/cards/progress`, { token: reviewer });
        if (p.generated - last >= scale / 5) {
          last = p.generated;
          log(`    ${p.generated}/${p.seatHolders} cards generated (${Math.round((Date.now() - started) / 1000)} s)`);
        }
        return p.generated === p.seatHolders && p.pendingBulk === 0 && p.pendingUrgent === 0 ? p : null;
      },
      3_600_000,
      1000,
    );
    const secs = (Date.now() - started) / 1000;
    log(`  ${done.generated} cards in ${Math.round(secs)} s (${Math.round(done.generated / secs)} a second, worker killed once)`);
    const crash = await ok('GET', `${urls.admitCards()}/admin/faults/crash/card-worker`, { token: reviewer });
    const bootsAfter = (await ok('GET', `${urls.applications()}/admin/faults/boots/card-worker`, { token: reviewer })).boots;
    checks.push(check('a card-worker was really killed (SIGKILL) halfway and restarted', crash.fired === 1 && bootsAfter > bootsBefore, `fired ${crash.fired} time(s); card-worker starts ${bootsBefore} -> ${bootsAfter}`));

    // An urgent reissue while nothing else is running: the old QR must fail at once, the new one pass.
    const a = people[0];
    const v1 = (await ok('GET', `${urls.admitCards()}/admin/cards/${a.candidateId}`, { token: reviewer })).versions[0];
    await ok('POST', `${urls.admitCards()}/admin/cards/${a.candidateId}/reissue`, { token: reviewer, body: { reason: 'scenario 4: lost card' } });
    const oldNow = await ok('GET', `${urls.admitCards()}/verify/${v1.qrToken}`);
    checks.push(check('a replaced card fails its QR check at once', oldNow.valid === false, oldNow.reason));
    const v2 = await waitFor('the reissued card', async () => {
      const r = await ok('GET', `${urls.admitCards()}/admin/cards/${a.candidateId}`, { token: reviewer });
      return r.versions[0].version === 2 && r.versions[0].status === 'generated' ? r.versions[0] : null;
    }, 60_000);
    const newCheck = await ok('GET', `${urls.admitCards()}/verify/${v2.qrToken}`);
    checks.push(check('the reissued card passes its QR check and shows no personal details', newCheck.valid === true && !('name' in newCheck) && !('dob' in newCheck), JSON.stringify(newCheck)));
    const tampered = await ok('GET', `${urls.admitCards()}/verify/${v2.qrToken.slice(0, -2)}xx`);
    checks.push(check('a forged QR token is refused', tampered.valid === false, tampered.reason));
    checks.push(check('the card carries the uploaded photo version', v2.photoVersion === 1, `photo version ${v2.photoVersion}`));

    await waitSettled(reviewer);
    const inv = await ok('GET', `${urls.admitCards()}/admin/invariants`, { token: reviewer });
    const c = inv.checks;
    checks.push(check('no gaps: every seat holder has a current, generated card', c.seatHoldersWithoutCurrentCard === 0 && done.generated === scale, JSON.stringify({ seatHolders: c.seatHolders, without: c.seatHoldersWithoutCurrentCard })));
    checks.push(check('no duplicates: one current card per candidate', c.candidatesWithTwoCurrentCards === 0 && c.currentCards === scale, `current ${c.currentCards}`));
    checks.push(check('every recorded PDF is stored exactly once (one object per card version)', c.pdfObjectsStored === c.pdfsRecorded && c.generatedWithoutPdf === 0, `objects ${c.pdfObjectsStored}, recorded ${c.pdfsRecorded}`));

    const pdf = await fetch(`${urls.admitCards()}/cards/me/pdf`, { headers: { authorization: `Bearer ${a.token}` } });
    const bytes = Buffer.from(await pdf.arrayBuffer());
    checks.push(check('the candidate downloads their own card as a PDF', pdf.status === 200 && bytes.subarray(0, 4).toString() === '%PDF', `HTTP ${pdf.status}, ${bytes.length} bytes`));
    const anon = await call('GET', `${urls.admitCards()}/cards/me/pdf`);
    checks.push(check('no card download without a login', anon.status === 401, `HTTP ${anon.status}`));
    return checks;
  },
};

// ---------------------------------------------------------------- scenario 7
/** Random answers for a candidate: an ability, then per question correct / blank / wrong / multiple. */
export function answersFor(seed: number, i: number, key?: string[]): string {
  const r = rng(seed * 7919 + i);
  const ability = 0.3 + r() * 0.6;
  let s = '';
  for (let q = 0; q < QUESTIONS; q++) {
    const x = r();
    const right = key ? key[q][0] : LETTERS[Math.floor(r() * 4)];
    if (x < ability) s += right === '#' ? 'A' : right;
    else if (x < ability + 0.08) s += '-';
    else if (x < ability + 0.09) s += '*';
    else s += LETTERS.filter((l) => l !== right)[Math.floor(r() * 3)];
  }
  return s;
}

export type Batch = { hubId: string; batchId: string; shift: number; centreId: number; sheets: { candidateId: string; answers: string; corrupt?: boolean; unclear?: number[] }[]; attendance?: 'with-batch' | 'none' };

export function makeBatches(seats: Seat[], centres: { id: number; district: number }[], answers: Map<string, string>, tag: string): Batch[] {
  const district = new Map(centres.map((c) => [c.id, c.district]));
  const groups = new Map<string, Batch>();
  for (const s of seats) {
    const k = `${s.centreId}/${s.shift}`;
    if (!groups.has(k)) {
      groups.set(k, { hubId: `HUB-${String(district.get(s.centreId) ?? 0).padStart(2, '0')}`, batchId: `${tag}-C${s.centreId}-S${s.shift}`, shift: s.shift, centreId: s.centreId, sheets: [] });
    }
    groups.get(k)!.sheets.push({ candidateId: s.candidateId, answers: answers.get(s.candidateId)! });
  }
  return [...groups.values()];
}

export async function uploadAll(batches: Batch[], parallel = 4): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: parallel }, async () => {
      while (next < batches.length) {
        const b = batches[next++];
        // A batch upload is resumable: sent again, the hub sends only the sheets scanning does not hold.
        // So a timeout or a dropped connection (a slow machine) is answered by sending the batch again.
        for (let attempt = 1; ; attempt++) {
          try {
            const r = await ok('POST', `${urls.hub()}/control/batches`, { headers: control(), body: b, timeoutMs: 600_000 });
            if (!r.completed) throw new Error(`batch ${b.batchId} did not complete`);
            break;
          } catch (e) {
            if (attempt >= 5 || !/fetch failed|timeout|aborted|ECONNRESET|did not complete/i.test(String(e) + String((e as any)?.cause?.code ?? ''))) throw e;
          }
        }
      }
    }),
  );
}

export const s7: Scenario = {
  id: 7,
  title: "A hub's upload breaks halfway and resumes; another hub uploads the same batch twice",
  defaultScale: 2_000,
  scaleUnit: 'answer sheets',
  needs: ['applications', 'payments', 'allocation', 'scanning', 'hub'],
  async run({ seed, scale, reviewer, log }) {
    const checks: StepCheck[] = [];
    const { world } = await seedWorld(reviewer, seed, scale, log);
    await publishAllocation(reviewer, log);
    const seats = await allSeats(reviewer);
    const answers = new Map(seats.map((s, i) => [s.candidateId, answersFor(seed, i)]));
    const batches = makeBatches(seats, world.centres, answers, 'S7').sort((a, b) => b.sheets.length - a.sheets.length);
    const [broken, twice, ...rest] = batches;
    log(`  ${seats.length} sheets in ${batches.length} batches from ${new Set(batches.map((b) => b.hubId)).size} hubs`);

    // 1. The connection drops halfway through a sheet, half-way through the batch.
    const cutAt = Math.floor(broken.sheets.length / 2);
    const r1 = await ok('POST', `${urls.hub()}/control/batches`, { headers: control(), body: { ...broken, cutAfter: cutAt }, timeoutMs: 600_000 });
    const view = await ok('GET', `${urls.hub()}/control/batches/${broken.hubId}/${broken.batchId}/server-view`, { headers: control() });
    checks.push(check('upload broke mid-sheet halfway through the batch', r1.broken === true && r1.sent === cutAt && r1.cutBytes > 0, `sent ${r1.sent} of ${broken.sheets.length}, then ${r1.cutBytes} bytes of the next before the cut`));
    checks.push(check('the half-sent sheet was not stored; the batch stays open', view.receivedSeqs.length === cutAt && view.status === 'open', `server holds ${view.receivedSeqs.length}, status ${view.status}`));
    const r2 = await ok('POST', `${urls.hub()}/control/batches/${broken.hubId}/${broken.batchId}/resume`, { headers: control(), timeoutMs: 600_000 });
    checks.push(check('resume sent only the missing sheets and completed the batch', r2.completed && r2.sent === broken.sheets.length - cutAt && (r2.outcomes.new ?? 0) === r2.sent, JSON.stringify(r2.outcomes)));

    // 2. Another hub uploads the same batch twice, then once more under a new batch ID.
    const r3 = await ok('POST', `${urls.hub()}/control/batches`, { headers: control(), body: twice, timeoutMs: 600_000 });
    const r4 = await ok('POST', `${urls.hub()}/control/batches/${twice.hubId}/${twice.batchId}/again`, { headers: control(), body: {}, timeoutMs: 600_000 });
    const r5 = await ok('POST', `${urls.hub()}/control/batches/${twice.hubId}/${twice.batchId}/again`, { headers: control(), body: { asBatchId: `${twice.batchId}-rescan` }, timeoutMs: 600_000 });
    const n = twice.sheets.length;
    checks.push(check('first upload of the batch: every sheet new', (r3.outcomes.new ?? 0) === n, JSON.stringify(r3.outcomes)));
    checks.push(check('same batch again: nothing sent twice (scanning already had all of it)', r4.completed && r4.sent === 0, `sent ${r4.sent}`));
    checks.push(check('same sheets under a new batch ID: every one recognised as a duplicate', (r5.outcomes.duplicate ?? 0) === n, JSON.stringify(r5.outcomes)));

    // 3. Everyone else, four hubs at a time.
    await uploadAll(rest);
    // 4. A different image for a sheet already held: kept for a person, never replacing the first.
    const victim = rest[0].sheets[0];
    const altered = victim.answers.startsWith('A') ? 'B' + victim.answers.slice(1) : 'A' + victim.answers.slice(1);
    const r6 = await ok('POST', `${urls.hub()}/control/batches`, {
      headers: control(),
      body: { hubId: rest[0].hubId, batchId: 'S7-conflict', shift: rest[0].shift, centreId: rest[0].centreId, sheets: [{ candidateId: victim.candidateId, answers: altered }] },
    });
    checks.push(check('a different image for a held sheet is flagged as a conflict', (r6.outcomes.conflict ?? 0) === 1, JSON.stringify(r6.outcomes)));

    await waitSettled(reviewer);
    const st = await ok('GET', `${urls.scanning()}/admin/scanning/stats`, { token: reviewer });
    const inv = (await ok('GET', `${urls.scanning()}/admin/invariants`, { token: reviewer })).checks;
    checks.push(check('every sheet stored once: one sheet per candidate', inv.sheets === seats.length && inv.twoSheetsForOneCandidateShift === 0, `${inv.sheets} sheets for ${seats.length} candidates`));
    checks.push(check('every upload maps to a held sheet', inv.uploadsWithoutSheet === 0, `${inv.uploads} uploads`));
    checks.push(check('each image stored exactly once (content-addressed)', inv.imageObjectsStored === inv.distinctImages && inv.distinctImages === seats.length + 1, `objects ${inv.imageObjectsStored}, distinct images ${inv.distinctImages}`));
    checks.push(check('every sheet read by the scan-worker', (st.sheetsByStatus.read ?? 0) === seats.length, JSON.stringify(st.sheetsByStatus)));
    checks.push(check('all batches complete; one open conflict for review', st.batchesByStatus.complete === batches.length + 2 && st.openConflicts === 1, JSON.stringify(st)));
    let wrong = 0;
    const held = (await ok('GET', `${urls.scanning()}/admin/sheets?limit=10000`, { token: reviewer })).sheets as { candidateId: string; answers: string }[];
    for (const s of held) if (answers.get(s.candidateId) !== s.answers) wrong++;
    checks.push(check('the bubbles read from every image match what the hub drew (the conflict did not replace the first image)', wrong === 0 && held.length === seats.length, `${wrong} mismatches in ${held.length}`));
    return checks;
  },
};

// ---------------------------------------------------------------- scenario 10
export function makeKey(seed: number, shift: number): string[] {
  const r = rng(seed * 31 + shift + 1);
  return Array.from({ length: QUESTIONS }, () => LETTERS[Math.floor(r() * 4)]);
}

export const s10: Scenario = {
  id: 10,
  title: 'The revised key changes 3 answers and drops 1 question: re-score, re-normalise, and each candidate sees why',
  defaultScale: 3_000,
  scaleUnit: 'candidates with sheets (3 shifts)',
  needs: ['applications', 'payments', 'allocation', 'scanning', 'hub', 'scoring'],
  async run({ seed, scale, reviewer, log }) {
    const checks: StepCheck[] = [];
    const expert = await login('subject-expert');
    const controller = await login('controller');
    const people = await publicCandidates(2, 'Scorer');
    const { world } = await seedWorld(reviewer, seed, scale - people.length, log, people.length);
    await publishAllocation(reviewer, log);
    const seats = await allSeats(reviewer);
    const keys1: Record<number, string[]> = { 0: makeKey(seed, 0), 1: makeKey(seed, 1), 2: makeKey(seed, 2) };

    // The revised shift is candidate A's, and A's answers touch every change.
    const a = people[0];
    const aSeat = seats.find((s) => s.candidateId === a.candidateId)!;
    const rs = aSeat.shift;
    const [qChange1, qChange2, qTwoAnswers, qDrop] = [11, 47, 88, 120]; // 0-based question indexes
    const old = keys1[rs];
    const other = (l: string) => LETTERS[(LETTERS.indexOf(l) + 1) % 4];
    const keys2: Record<number, string[]> = { ...keys1, [rs]: [...old] };
    keys2[rs][qChange1] = other(old[qChange1]);
    keys2[rs][qChange2] = other(old[qChange2]);
    keys2[rs][qTwoAnswers] = [old[qTwoAnswers], other(old[qTwoAnswers])].sort().join('');
    keys2[rs][qDrop] = '#';

    // Answers: generated per candidate, correlated with the provisional key.
    const dob = new Map<string, string>();
    const bulk = makeApplicants(seed, world, scale - people.length, 0, scale - people.length);
    seats.forEach((s) => {
      const m = /SSRB26(\d{7})/.exec(s.applicationNo);
      const idx = m ? Number(m[1]) - 1 : -1;
      const p = people.find((x) => x.candidateId === s.candidateId);
      dob.set(s.candidateId, p ? p.dob : bulk[idx - people.length]?.dob ?? '');
    });
    const answers = new Map(seats.map((s, i) => [s.candidateId, answersFor(seed, i, keys1[s.shift])]));
    const aAns = answers.get(a.candidateId)!.split('');
    aAns[qChange1] = keys2[rs][qChange1]; // wrong under v1, right under v2
    aAns[qChange2] = old[qChange2]; // right under v1, wrong under v2
    aAns[qTwoAnswers] = other(old[qTwoAnswers]); // wrong under v1, accepted under v2
    aAns[qDrop] = other(old[qDrop]); // wrong under v1, +1 under v2
    answers.set(a.candidateId, aAns.join(''));
    const missingDob = [...dob.values()].filter((d) => !d).length;
    if (missingDob > 0) throw new Error(`runner could not regenerate ${missingDob} dates of birth`);

    for (const shift of [0, 1, 2]) {
      await ok('POST', `${urls.scoring()}/admin/keys`, { token: expert, body: { shift, kind: 'provisional', items: keys1[shift], reason: 'provisional key' } });
    }
    const batches = makeBatches(seats, world.centres, answers, 'S10');
    await uploadAll(batches);
    log(`  ${seats.length} sheets uploaded in ${batches.length} batches; provisional keys published`);
    await waitSettled(reviewer);
    const st1 = await waitFor('normalisation on the provisional keys', async () => {
      const s = await ok('GET', `${urls.scoring()}/admin/scoring/status`, { token: reviewer });
      return s.latestNormalisationIsCurrent ? s : null;
    }, 300_000, 1000);

    const sheetsOf = (keyset: Record<number, string[]>): OracleSheet[] =>
      seats.map((s) => ({ candidateId: s.candidateId, applicationNo: s.applicationNo, dob: dob.get(s.candidateId)!, shift: s.shift, answers: answers.get(s.candidateId)! }));
    const compare = async (normVersion: number, keyset: Record<number, string[]>, keyVersions: Record<string, number>, label: string) => {
      let rawWrong = 0, scoredCount = 0;
      for (const shift of [0, 1, 2]) {
        for (let offset = 0; ; offset += 10_000) {
          const page = (await ok('GET', `${urls.scoring()}/admin/scores?shift=${shift}&keyVersion=${keyVersions[String(shift)]}&offset=${offset}&limit=10000`, { token: reviewer })).scores;
          for (const sc of page) {
            scoredCount++;
            if (oracleRaw(answers.get(sc.candidateId)!, keyset[shift]).q !== sc.rawQ) rawWrong++;
          }
          if (page.length < 10_000) break;
        }
      }
      checks.push(check(`[${label}] every sheet scored against its shift's key`, scoredCount === seats.length, `${scoredCount} of ${seats.length}`));
      checks.push(check(`[${label}] every raw mark equals the independent oracle`, rawWrong === 0, `${rawWrong} differ`));
      const expected = new Map(oracleMerit(sheetsOf(keyset), keyset).map((m) => [m.candidateId, m]));
      let normWrong = 0, rankWrong = 0, got = 0;
      for (let offset = 0; ; offset += 10_000) {
        const page = (await ok('GET', `${urls.scoring()}/admin/marks?normVersion=${normVersion}&offset=${offset}&limit=10000`, { token: reviewer })).marks;
        for (const m of page) {
          got++;
          const e = expected.get(m.candidateId);
          if (!e || e.normalisedC !== m.normalisedC) normWrong++;
          if (!e || e.rank !== m.rank) rankWrong++;
        }
        if (page.length < 10_000) break;
      }
      checks.push(check(`[${label}] normalised marks equal the oracle for every candidate (2 dp)`, normWrong === 0 && got === seats.length, `${normWrong} differ of ${got}`));
      checks.push(check(`[${label}] merit ranks equal the oracle (normalised, fewer wrong, earlier birth date)`, rankWrong === 0, `${rankWrong} differ`));
    };
    const n1 = st1.latestNormalisation;
    await compare(n1.version, keys1, n1.keyVersions, 'provisional');

    // Provisional publication at an announced minute: nothing visible before, visible after.
    const now1 = (await ok('GET', `${urls.scoring()}/admin/clock`)).nowMs as number;
    await ok('POST', `${urls.scoring()}/admin/publications`, { token: controller, body: { kind: 'provisional', announceAt: new Date(now1 + 30 * 60_000).toISOString(), reason: 'provisional result on the provisional key' } });
    const early = await ok('GET', `${urls.scoring()}/scores/me`, { token: a.token });
    checks.push(check('nothing visible before the announced minute', early.publications.length === 0));
    await ok('POST', `${urls.scoring()}/admin/clock/advance`, { token: reviewer, body: { ms: 30 * 60_000 } });
    const seen1 = await ok('GET', `${urls.scoring()}/scores/me`, { token: a.token });
    checks.push(check('provisional result visible from the announced minute', seen1.publications.length === 1 && seen1.publications[0].result !== null));

    // The revised key: 3 answers changed (one now has two correct answers), 1 dropped. Other shifts confirmed.
    for (const shift of [0, 1, 2]) {
      const reason = shift === rs ? 'revised after objections: Q12 and Q48 corrected, Q89 accepts two answers, Q121 dropped' : 'confirmed unchanged';
      await ok('POST', `${urls.scoring()}/admin/keys`, { token: expert, body: { shift, kind: 'final', items: keys2[shift], reason } });
    }
    await waitSettled(reviewer);
    const st2 = await waitFor('normalisation on the final keys', async () => {
      const s = await ok('GET', `${urls.scoring()}/admin/scoring/status`, { token: reviewer });
      return s.latestNormalisationIsCurrent && s.perShift.every((p: any) => p.kind === 'final') ? s : null;
    }, 300_000, 1000);
    const n2 = st2.latestNormalisation;
    checks.push(check('normalisation recomputed as a new version on the final keys', n2.version > n1.version && n2.inputHash !== n1.inputHash, `v${n1.version} -> v${n2.version}`));
    await compare(n2.version, keys2, n2.keyVersions, 'final');

    // Only the revised shift's marks moved; per sheet, exactly the oracle's affected sheets.
    let changedRevised = 0, expectedChanged = 0, changedOther = 0;
    for (const s of seats) {
      const before = oracleRaw(answers.get(s.candidateId)!, keys1[s.shift]).q;
      const after = oracleRaw(answers.get(s.candidateId)!, keys2[s.shift]).q;
      if (before !== after) (s.shift === rs ? expectedChanged++ : changedOther++);
    }
    for (let offset = 0; ; offset += 10_000) {
      const v1 = (await ok('GET', `${urls.scoring()}/admin/scores?shift=${rs}&keyVersion=${n1.keyVersions[String(rs)]}&offset=${offset}&limit=10000`, { token: reviewer })).scores;
      const v2 = new Map(((await ok('GET', `${urls.scoring()}/admin/scores?shift=${rs}&keyVersion=${n2.keyVersions[String(rs)]}&offset=${offset}&limit=10000`, { token: reviewer })).scores as any[]).map((x) => [x.sheetId, x.rawQ]));
      for (const x of v1) if (v2.get(x.sheetId) !== x.rawQ) changedRevised++;
      if (v1.length < 10_000) break;
    }
    checks.push(check('raw marks changed for exactly the affected sheets in the revised shift', changedRevised === expectedChanged && changedOther === 0, `${changedRevised} changed, oracle ${expectedChanged}; other shifts ${changedOther}`));

    const now2 = (await ok('GET', `${urls.scoring()}/admin/clock`)).nowMs as number;
    await ok('POST', `${urls.scoring()}/admin/publications`, { token: controller, body: { kind: 'final', announceAt: new Date(now2 + 15 * 60_000).toISOString(), reason: 'final result on the revised key' } });
    const before = await ok('GET', `${urls.scoring()}/scores/me`, { token: a.token });
    checks.push(check('final result not visible before its minute', before.publications.length === 1));
    await ok('POST', `${urls.scoring()}/admin/clock/advance`, { token: reviewer, body: { ms: 15 * 60_000 } });
    const seen2 = await ok('GET', `${urls.scoring()}/scores/me`, { token: a.token });
    const fin = seen2.publications[1];
    const qs = (fin?.changesFromPrevious?.questions ?? []).map((q: any) => q.question).sort((x: number, y: number) => x - y);
    const oracleQs = oracleChangedQuestions(answers.get(a.candidateId)!, keys1[rs], keys2[rs]);
    const rawChange = (oracleRaw(answers.get(a.candidateId)!, keys2[rs]).q - oracleRaw(answers.get(a.candidateId)!, keys1[rs]).q) / 4;
    checks.push(check('the candidate sees exactly which questions changed their marks, and why', JSON.stringify(qs) === JSON.stringify(oracleQs) && fin.changesFromPrevious.questions.every((q: any) => q.why.length > 0), `questions ${qs.join(',')}; oracle ${oracleQs.join(',')}`));
    checks.push(check('the change in raw marks and the normalisation change are shown', fin.changesFromPrevious.rawMarksChange === rawChange && fin.changesFromPrevious.normalisationChanged === true, `raw ${fin.changesFromPrevious.rawMarksChange} (oracle ${rawChange})`));
    checks.push(check('each mark shows its trace: sheet image hash, key version, normalisation version', !!fin.result.trace.imageSha256 && fin.result.trace.keyVersion === n2.keyVersions[String(rs)] && fin.result.trace.normalisationVersion === n2.version));
    const other2 = await call('GET', `${urls.scoring()}/scores/me`);
    checks.push(check('no result without a login', other2.status === 401, `HTTP ${other2.status}`));
    return checks;
  },
};

// ---------------------------------------------------------------- demo data
/**
 * Demo data for the live site: one candidate with a known login (the first
 * application number, the published demo password), n - 1 generated
 * applicants, a published allocation, admit cards, scanned sheets on
 * provisional keys and a provisional result announced a minute later.
 */
export async function seedDemo(reviewer: string, n: number, log: (s: string) => void, password: string): Promise<void> {
  const seed = 1;
  const demo = await ok('POST', `${urls.applications()}/applications`, {
    body: { name: 'Demo Candidate', dob: '2000-02-29', phone: '9000000001', prefs: [1, 2, 3], feeWaiver: true, password },
  });
  await ok('PUT', `${urls.applications()}/candidates/me/photo`, { token: demo.token, raw: photo(seed), headers: { 'content-type': 'image/png' } });
  const { world } = await seedWorld(reviewer, seed, n - 1, log, 1);
  await publishAllocation(reviewer, log);
  await waitSettled(reviewer);
  await ok('POST', `${urls.admitCards()}/admin/cards/release`, { token: reviewer });
  const seats = await allSeats(reviewer);
  const keys = { 0: makeKey(seed, 0), 1: makeKey(seed, 1), 2: makeKey(seed, 2) } as Record<number, string[]>;
  const expert = await login('subject-expert');
  for (const shift of [0, 1, 2]) {
    await ok('POST', `${urls.scoring()}/admin/keys`, { token: expert, body: { shift, kind: 'provisional', items: keys[shift], reason: 'provisional key (demo)' } });
  }
  const answers = new Map(seats.map((s, i) => [s.candidateId, answersFor(seed, i, keys[s.shift])]));
  await uploadAll(makeBatches(seats, world.centres, answers, 'DEMO'));
  await waitSettled(reviewer, 1_800_000);
  await waitFor('demo normalisation', async () => (await ok('GET', `${urls.scoring()}/admin/scoring/status`, { token: reviewer })).latestNormalisationIsCurrent, 600_000, 2000);
  const now = (await ok('GET', `${urls.scoring()}/admin/clock`)).nowMs as number;
  await ok('POST', `${urls.scoring()}/admin/publications`, {
    token: await login('controller'),
    body: { kind: 'provisional', announceAt: new Date(now + 60_000).toISOString(), reason: 'provisional result (demo data)' },
  });
  log(`demo data loaded: ${n} candidates; demo candidate ${demo.applicationNo}; provisional result visible from ${new Date(now + 60_000).toISOString()}`);
}
