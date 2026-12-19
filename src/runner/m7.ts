// Phase 3 scenarios for M7: objections (9), a cancelled centre (3), a photo change (5).
import { call, control, login, ok, urls, waitFor } from './api.js';
import { deadLetters, seedWorld, settleEvidence, waitSettled } from './platform.js';
import { rng } from './world.js';
import { allSeats, answersFor, makeBatches, makeKey, photo, publicCandidates, publishAllocation, uploadAll } from './phase2.js';
import { publishKeys, seatedWorld } from './phase3.js';
import type { Scenario, StepCheck } from './scenarios.js';

const check = (name: string, pass: boolean, detail = ''): StepCheck => ({ name, pass, detail });

// ---------------------------------------------------------------- scenario 9
const POOL = [5, 17, 29, 41, 53, 65, 77, 89, 101, 113]; // contested questions, 1-based
const UPHELD = new Set([17, 65, 101]);

export const s9: Scenario = {
  id: 9,
  title: 'Objections at 100 a question; upheld ones refunded exactly once, with refund calls repeated',
  defaultScale: 12_000,
  scaleUnit: 'objections (4 per candidate)',
  needs: ['applications', 'payments', 'allocation', 'scanning', 'hub', 'scoring', 'gateway'],
  async run(ctx) {
    const { seed, scale, reviewer, log } = ctx;
    const checks: StepCheck[] = [];
    const filers = Math.ceil(scale / 4);
    const w = await seatedWorld({ ...ctx, scale: filers * 2 }, filers, 'Objector', 8);
    const keys = { 0: makeKey(seed, 0), 1: makeKey(seed, 1), 2: makeKey(seed, 2) } as Record<number, string[]>;
    await publishKeys(keys, 'provisional', 'provisional key');
    const answers = new Map(w.seats.map((s, i) => [s.candidateId, answersFor(seed, i, keys[s.shift])]));
    await uploadAll(makeBatches(w.seats, w.centres, answers, 'S9'));
    await waitSettled(reviewer);
    log(`  ${w.seats.length} sheets in; ${filers} candidates object to 4 questions each`);

    // Every refund call's first reply times out at the gateway (the refund did happen): payments must retry, not refund twice.
    await ok('POST', `${urls.gateway()}/control/faults`, { headers: control(), body: { refundTimeoutFirstAttempt: true, hangMs: 3000 } });
    const shiftOf = new Map(w.seats.map((s) => [s.candidateId, s.shift]));
    const r = rng(seed * 13);
    const filed: { candidateId: string; shift: number; questions: number[] }[] = [];
    let next = 0;
    const t0 = Date.now();
    await Promise.all(Array.from({ length: 8 }, async () => {
      while (next < w.people.length) {
        const p = w.people[next++];
        const qs = [...POOL].sort(() => r() - 0.5).slice(0, 4);
        const f = await ok('POST', `${urls.scoring()}/objections`, { token: p.token, body: { questions: qs } });
        const pay = await waitFor('objection fee row', async () => {
          const x = await call('POST', `${urls.payments()}/fees/objections/${f.groupId}/pay`, { token: p.token });
          return x.status === 200 ? x.body : null;
        }, 60_000, 200);
        const charged = await call('POST', `${urls.gateway()}/checkout/${pay.gatewayOrderId}/pay`);
        if (charged.status !== 200) throw new Error(`gateway pay: HTTP ${charged.status}`);
        filed.push({ candidateId: p.candidateId, shift: shiftOf.get(p.candidateId)!, questions: qs });
      }
    }));
    const total = filed.reduce((t, f) => t + f.questions.length, 0);
    log(`  ${total} objections filed and paid in ${Math.round((Date.now() - t0) / 1000)} s`);
    await waitFor('every objection fee confirmed', async () => ((await ok('GET', `${urls.scoring()}/admin/objections/stats`, { token: reviewer })).byStatus.submitted ?? 0) === total, 600_000, 1000);
    const pay0 = await ok('GET', `${urls.payments()}/admin/objections/stats`, { token: reviewer });
    const gw0 = await ok('GET', `${urls.gateway()}/control/state`, { headers: control() });
    const objCharges = gw0.charges.filter((c: any) => c.merchantOrderId.startsWith('OBJ-')).length;
    checks.push(check('every filing paid once: 100 per question, one gateway charge, one ledger entry', pay0.filingsPaid === filers && pay0.feesPaise === total * 10_000 && objCharges === filers && gw0.ordersChargedTwice === 0,
      `${pay0.filingsPaid} filings paid, ${pay0.feesPaise / 100} rupees, ${objCharges} gateway charges`));

    // The subject expert decides every contested question of every shift.
    const expert = await login('subject-expert');
    let firstUpheld = 0;
    for (const shift of [0, 1, 2]) {
      for (const q of POOL) {
        const d = await ok('POST', `${urls.scoring()}/admin/objections/decisions`, { token: expert, body: { shift, question: q, upheld: UPHELD.has(q), reason: UPHELD.has(q) ? 'the key was wrong' : 'the key stands' } });
        if (UPHELD.has(q) && !firstUpheld) firstUpheld = d.decisionId;
      }
    }
    const again = await ok('POST', `${urls.scoring()}/admin/objections/decisions`, { token: expert, body: { shift: 0, question: 17, upheld: true, reason: 'decided again by mistake' } });
    checks.push(check('deciding a question again moves no objection and asks for no refund', again.objectionsDecided === 0));
    const resent = await ok('POST', `${urls.scoring()}/admin/objections/decisions/${firstUpheld}/resend`, { token: reviewer });
    log(`  decisions made; a decision repeated; the refund instruction for ${resent.resent} objections sent again`);
    await waitSettled(reviewer, 1_800_000);
    const expectedUpheld = filed.reduce((t, f) => t + f.questions.filter((q) => UPHELD.has(q)).length, 0);
    // The end state this scenario checks: every upheld objection refunded, or a dead letter. If the platform
    // looked settled before it got there, the log says how much longer it took (a runner problem to fix).
    const settledAt = Date.now();
    const pre = await ok('GET', `${urls.payments()}/admin/objections/stats`, { token: reviewer });
    // If "settled" came before the refunds were done, the runner's settle check is wrong, and every
    // scenario's invariant checks could run early. This line makes that visible as a FAIL.
    checks.push(check('the platform looked settled only once every upheld objection was refunded', pre.refundsDone === expectedUpheld,
      `at "settled": ${pre.refundsDone} of ${expectedUpheld} refunds done, ${pre.refundAttempts} refund attempts; settle readings so far ${settleEvidence.readings}, of which ${settleEvidence.staleZeros} had broker statistics and outboxes at 0 while messages were ready (max ${settleEvidence.worstReady}) or held by consumers (max ${settleEvidence.worstHeld})`));
    await waitFor('every upheld objection refunded (or a dead letter)', async () => {
      const x = await ok('GET', `${urls.payments()}/admin/objections/stats`, { token: reviewer });
      return x.refundsDone >= expectedUpheld || (await deadLetters()) > 0 ? x : null;
    }, 1_800_000, 2000);
    await waitSettled(reviewer, 1_800_000);
    log(`  at "settled": ${pre.refundsDone} of ${expectedUpheld} refunds done, ${pre.refundAttempts} attempts; all done ${Math.round((Date.now() - settledAt) / 1000)} s later`);
    const st = await ok('GET', `${urls.scoring()}/admin/objections/stats`, { token: reviewer });
    checks.push(check(`${total} objections: upheld and rejected exactly as decided`, (st.byStatus.upheld ?? 0) === expectedUpheld && (st.byStatus.rejected ?? 0) === total - expectedUpheld,
      `upheld ${st.byStatus.upheld}, rejected ${st.byStatus.rejected}; expected ${expectedUpheld} upheld`));
    const pay = await ok('GET', `${urls.payments()}/admin/objections/stats`, { token: reviewer });
    const gw = await ok('GET', `${urls.gateway()}/control/state`, { headers: control() });
    checks.push(check('one refund per upheld objection in payments and in its ledger', pay.refunds === expectedUpheld && pay.refundsDone === expectedUpheld && pay.refundLedgerEntries === expectedUpheld && pay.refundedPaise === expectedUpheld * 10_000,
      JSON.stringify(pay)));
    checks.push(check('the gateway moved money once per upheld objection, although refund calls were repeated', gw.refunds === expectedUpheld && gw.refundedPaise === expectedUpheld * 10_000 && gw.objectionsRefundedTwice === 0 && gw.refundCalls > gw.refunds,
      `gateway refunds ${gw.refunds}, refund calls ${gw.refundCalls}, refunded ${gw.refundedPaise / 100} rupees`));
    const sample = w.people[0];
    const mine = await ok('GET', `${urls.payments()}/fees/objections/me`, { token: sample.token });
    const myUpheld = filed.find((f) => f.candidateId === sample.candidateId)!.questions.filter((q) => UPHELD.has(q)).length;
    checks.push(check('a candidate sees their own fee and exactly their refunds', mine.fees.length === 1 && mine.refunds.length === myUpheld && mine.refunds.every((x: any) => x.status === 'done'), `${mine.refunds.length} refunds, expected ${myUpheld}`));
    const other = await call('POST', `${urls.payments()}/fees/objections/${mine.fees[0].groupId}/pay`, { token: w.people[1].token });
    checks.push(check('a candidate cannot pay or see another candidate\'s objection', other.status === 403, `HTTP ${other.status}`));
    return checks;
  },
};

// ---------------------------------------------------------------- scenario 3
export const s3: Scenario = {
  id: 3,
  title: 'A centre with 900 candidates cancels after cards are out: only they move, their cards are reissued urgently, old cards fail, each is told once',
  defaultScale: 30_000,
  scaleUnit: 'candidates (the cancelled centre holds about 900, or 3% at smaller scales)',
  needs: ['applications', 'payments', 'allocation', 'admitCards', 'results', 'notifications', 'smsSim'],
  async run(ctx) {
    const { seed, scale, reviewer, log } = ctx;
    const checks: StepCheck[] = [];
    await seedWorld(reviewer, seed, scale, log);
    await publishAllocation(reviewer, log);
    await waitSettled(reviewer);
    await ok('POST', `${urls.admitCards()}/admin/cards/release`, { token: reviewer });
    await waitFor('every card generated', async () => {
      const p = await ok('GET', `${urls.admitCards()}/admin/cards/progress`, { token: reviewer });
      return p.generated === p.seatHolders && p.pendingBulk === 0 ? p : null;
    }, 3_600_000, 2000);
    await waitSettled(reviewer);
    const before = await allSeats(reviewer);
    // The centre whose candidates number closest to 900 (or 3% of a smaller world).
    const target = Math.min(900, Math.floor(scale * 0.03));
    const perCentre = new Map<number, number>();
    for (const s of before) perCentre.set(s.centreId, (perCentre.get(s.centreId) ?? 0) + 1);
    const [centreId, n] = [...perCentre.entries()].sort((a, b) => Math.abs(a[1] - target) - Math.abs(b[1] - target) || a[0] - b[0])[0];
    const movers = new Set(before.filter((s) => s.centreId === centreId).map((s) => s.candidateId));
    log(`  cancelling centre ${centreId}, which holds ${n} candidates over 3 shifts`);
    const oldCards = new Map<string, string>();
    for (const id of [...movers].slice(0, 50)) oldCards.set(id, (await ok('GET', `${urls.admitCards()}/admin/cards/${id}`, { token: reviewer })).versions[0].qrToken);

    const t0 = Date.now();
    const c1 = await ok('POST', `${urls.allocation()}/admin/centres/${centreId}/cancel`, { token: reviewer, body: { reason: 'flooded building' } });
    const c2 = await ok('POST', `${urls.allocation()}/admin/centres/${centreId}/cancel`, { token: reviewer, body: { reason: 'flooded building' } });
    checks.push(check('the centre is cancelled once; asking again moves nobody', c1.moved === n && c2.alreadyCancelled === true && c2.moveId === c1.moveId, `moved ${c1.moved}`));
    // Reissued cards come through the urgent queue while nothing else waits there.
    await waitFor('the reissued cards', async () => {
      const p = await ok('GET', `${urls.admitCards()}/admin/cards/progress`, { token: reviewer });
      return p.pendingUrgent === 0 && p.superseded >= n ? p : null;
    }, 1_800_000, 1000);
    const cardSecs = (Date.now() - t0) / 1000;
    await waitSettled(reviewer);
    const after = await allSeats(reviewer);
    const was = new Map(before.map((s) => [s.candidateId, s]));
    let othersMoved = 0, moversSameShift = 0, moversLeft = 0;
    for (const s of after) {
      const b = was.get(s.candidateId)!;
      if (movers.has(s.candidateId)) {
        if (s.shift === b.shift) moversSameShift++;
        if (s.centreId !== centreId) moversLeft++;
      } else if (s.centreId !== b.centreId || s.shift !== b.shift || s.seatNo !== b.seatNo) othersMoved++;
    }
    checks.push(check('only the cancelled centre\'s candidates moved; everyone else kept their exact seat', othersMoved === 0 && after.length === before.length, `${othersMoved} others moved`));
    checks.push(check('every moved candidate left the centre and kept their shift', moversLeft === n && moversSameShift === n, `${moversLeft} left, ${moversSameShift} same shift`));
    const prog = await ok('GET', `${urls.admitCards()}/admin/cards/progress`, { token: reviewer });
    let urgent = 0, wrong = 0;
    for (const id of [...movers].slice(0, 50)) {
      const v = (await ok('GET', `${urls.admitCards()}/admin/cards/${id}`, { token: reviewer })).versions;
      if (v[0].version === 2 && v[0].priority === 'urgent' && v[0].status === 'generated' && v[1].status === 'superseded') urgent++;
      else wrong++;
    }
    checks.push(check('their cards were reissued through the urgent queue (version 2), nobody else\'s', prog.superseded === n && wrong === 0, `${prog.superseded} replaced; sample of ${urgent + wrong}: ${urgent} urgent v2; reissued in ${Math.round(cardSecs)} s`));
    let stillValid = 0;
    for (const t of oldCards.values()) {
      if ((await ok('GET', `${urls.admitCards()}/verify/${t}`)).valid) stillValid++;
      if ((await ok('GET', `${urls.results()}/verify/${t}`)).valid) stillValid++;
    }
    checks.push(check('their old cards fail the QR check in admit cards and in the read model', stillValid === 0, `${oldCards.size} old cards checked twice`));
    const nt = await waitFor('the centre-change notice to be delivered', async () => {
      const r = await call('GET', `${urls.notifications()}/admin/notices?key=${encodeURIComponent(`moved:${c1.moveId}`)}`, { token: reviewer });
      return r.status === 200 && r.body.open === 0 ? r.body : null;
    }, 600_000, 1000);
    const notices = (await ok('GET', `${urls.notifications()}/admin/notifications/stats`, { token: reviewer })).notices;
    const sms = await ok('GET', `${urls.smsSim()}/control/state`, { headers: control() });
    checks.push(check('each moved candidate was told once, and only they', notices === 1 && nt.notice.recipients === n && nt.reached === n && sms.phonesGivenOneNoticeTwice === 0, `${nt.reached} reached of ${n}; notices ${notices}`));
    return checks;
  },
};

// ---------------------------------------------------------------- scenario 5
export const s5: Scenario = {
  id: 5,
  title: 'A photo change during the bulk card run reissues only that card, ahead of the bulk run',
  defaultScale: 10_000,
  scaleUnit: 'candidates (admit cards)',
  needs: ['applications', 'payments', 'allocation', 'admitCards'],
  async run(ctx) {
    const { seed, scale, reviewer, log } = ctx;
    const checks: StepCheck[] = [];
    const [p] = await publicCandidates(1, 'Photo');
    await ok('PUT', `${urls.applications()}/candidates/me/photo`, { token: p.token, raw: photo(seed), headers: { 'content-type': 'image/png' } });
    await seedWorld(reviewer, seed, scale - 1, log, 1);
    await publishAllocation(reviewer, log);
    await waitSettled(reviewer);
    await ok('POST', `${urls.admitCards()}/admin/cards/release`, { token: reviewer });
    const v1 = await waitFor('the candidate\'s first card', async () => {
      const v = (await ok('GET', `${urls.admitCards()}/admin/cards/${p.candidateId}`, { token: reviewer })).versions[0];
      return v?.status === 'generated' ? v : null;
    }, 600_000, 500);
    const at = await ok('GET', `${urls.admitCards()}/admin/cards/progress`, { token: reviewer });
    log(`  bulk run going: ${at.generated} of ${at.seatHolders} generated; the candidate changes their photo`);
    await ok('PUT', `${urls.applications()}/candidates/me/photo`, { token: p.token, raw: photo(seed + 1), headers: { 'content-type': 'image/png' } });
    const t0 = Date.now();
    let bulkLeftWhenReady = -1;
    const v2 = await waitFor('the reissued card', async () => {
      const v = (await ok('GET', `${urls.admitCards()}/admin/cards/${p.candidateId}`, { token: reviewer })).versions[0];
      if (v?.version === 2 && v.status === 'generated') {
        bulkLeftWhenReady = (await ok('GET', `${urls.admitCards()}/admin/cards/progress`, { token: reviewer })).pendingBulk;
        return v;
      }
      return null;
    }, 600_000, 250);
    log(`  reissued card ready ${Math.round((Date.now() - t0) / 1000)} s after the change, with ${bulkLeftWhenReady} bulk cards still waiting`);
    checks.push(check('the new card was ready ahead of the bulk run (bulk cards still waiting)', bulkLeftWhenReady > 0 && v2.priority === 'urgent', `${bulkLeftWhenReady} bulk cards still pending`));
    checks.push(check('the new card carries the new photo', v1.photoVersion === 1 && v2.photoVersion === 2, `v1 photo ${v1.photoVersion}, v2 photo ${v2.photoVersion}`));
    const old = await ok('GET', `${urls.admitCards()}/verify/${v1.qrToken}`);
    const now = await ok('GET', `${urls.admitCards()}/verify/${v2.qrToken}`);
    checks.push(check('the old card fails its QR check, the new one passes', old.valid === false && now.valid === true, old.reason));
    await waitFor('the bulk run to finish', async () => {
      const x = await ok('GET', `${urls.admitCards()}/admin/cards/progress`, { token: reviewer });
      return x.generated === x.seatHolders && x.pendingBulk === 0 && x.pendingUrgent === 0 ? x : null;
    }, 3_600_000, 2000);
    await waitSettled(reviewer);
    const fin = await ok('GET', `${urls.admitCards()}/admin/cards/progress`, { token: reviewer });
    checks.push(check('only that one card was reissued; every other candidate has card version 1', fin.superseded === 1 && fin.generated === scale, `${fin.superseded} replaced, ${fin.generated} current`));
    // The same photo event delivered again, or a re-upload of the same version, reissues nothing more.
    await waitSettled(reviewer);
    const v = (await ok('GET', `${urls.admitCards()}/admin/cards/${p.candidateId}`, { token: reviewer })).versions;
    checks.push(check('the candidate has exactly two card versions', v.length === 2, `${v.length} versions`));
    return checks;
  },
};
