// Random sequences against the running system (fast-check). Each run starts
// from an empty platform with a small seeded world, then applies a random
// sequence of real operations: publish an allocation, cancel a centre, move a
// candidate, upload a batch of sheets, upload one again (same or new batch ID),
// crash a worker, and re-score with a new key version. After every step it
// waits for the platform to settle and checks invariants 2 to 4.
import fc from 'fast-check';
import { call, control, login, ok, urls } from './api.js';
import { resetWorld, seedWorld, waitSettled } from './platform.js';
import { makeCentres } from './world.js';
import { allSeats, answersFor, makeBatches, makeKey, publishAllocation, type Batch } from './phase2.js';
import type { Scenario, StepCheck } from './scenarios.js';

type Action =
  | { a: 'allocate' }
  | { a: 'cancel'; i: number }
  | { a: 'move'; i: number }
  | { a: 'upload'; i: number }
  | { a: 'reupload'; i: number; newId: boolean }
  | { a: 'crash'; worker: 'scan-worker' | 'scoring-worker' }
  | { a: 'rescore'; shift: number };

const action: fc.Arbitrary<Action> = fc.oneof(
  fc.constant({ a: 'allocate' as const }),
  fc.record({ a: fc.constant('cancel' as const), i: fc.nat(50) }),
  fc.record({ a: fc.constant('move' as const), i: fc.nat(10_000) }),
  fc.record({ a: fc.constant('upload' as const), i: fc.nat(50) }),
  fc.record({ a: fc.constant('reupload' as const), i: fc.nat(50), newId: fc.boolean() }),
  fc.record({ a: fc.constant('crash' as const), worker: fc.constantFrom('scan-worker' as const, 'scoring-worker' as const) }),
  fc.record({ a: fc.constant('rescore' as const), shift: fc.integer({ min: 0, max: 2 }) }),
);

async function invariants234(reviewer: string): Promise<{ ok: boolean; detail: string }> {
  const alloc = await ok('GET', `${urls.allocation()}/admin/invariants`, { token: reviewer });
  const scan = await ok('GET', `${urls.scanning()}/admin/invariants`, { token: reviewer });
  const score = await ok('GET', `${urls.scoring()}/admin/invariants`, { token: reviewer });
  const known = score.invariant4.checks.sheetsKnown === scan.checks.sheets;
  const okAll = alloc.applicable && alloc.invariant2.ok && alloc.invariant3.ok && scan.ok && score.invariant4.ok && known;
  return {
    ok: okAll,
    detail: okAll ? 'ok' : JSON.stringify({ inv2: alloc.invariant2, inv3: alloc.invariant3, scanning: scan.checks, scoring: score.invariant4.checks, sheetsKnownMatch: known }),
  };
}

export const sRandom: Scenario = {
  id: 19,
  title: 'Random sequences (fast-check): allocate, cancel centre, move, upload, re-upload, crash, re-score; invariants 2 to 4 after every step',
  defaultScale: 600,
  scaleUnit: 'candidates per run (4 runs of 4 to 8 steps)',
  needs: ['applications', 'payments', 'allocation', 'admitCards', 'scanning', 'hub', 'scoring'],
  async run({ seed, scale, reviewer, log }) {
    const checks: StepCheck[] = [];
    const expert = await login('subject-expert');
    let runNo = 0;
    let steps = 0;
    const failures: string[] = [];
    await fc.assert(
      fc.asyncProperty(fc.array(action, { minLength: 4, maxLength: 8 }), async (actions) => {
        runNo++;
        await resetWorld(reviewer);
        await seedWorld(reviewer, seed + runNo, scale, () => {});
        await publishAllocation(reviewer, () => {});
        const keyVersion: Record<number, number> = {};
        for (const shift of [0, 1, 2]) {
          await ok('POST', `${urls.scoring()}/admin/keys`, { token: expert, body: { shift, kind: 'provisional', items: makeKey(seed, shift), reason: 'provisional key' } });
          keyVersion[shift] = 1;
        }
        const world = makeCentres(seed + runNo, scale);
        const uploaded: Batch[] = [];
        log(`  run ${runNo}: ${actions.map((a) => a.a).join(', ')}`);
        for (const [k, act] of actions.entries()) {
          let note = '';
          if (act.a === 'allocate') {
            const r = await call('POST', `${urls.allocation()}/admin/allocation/runs`, { token: reviewer, body: { mode: 'publish' } });
            note = `run requested (HTTP ${r.status})`;
          } else if (act.a === 'cancel') {
            const seats = await allSeats(reviewer);
            const centres = [...new Set(seats.map((s) => s.centreId))].sort((a, b) => a - b);
            const c = centres[act.i % centres.length];
            const r = await call('POST', `${urls.allocation()}/admin/centres/${c}/cancel`, { token: reviewer, body: { reason: 'random sequence' } });
            note = `centre ${c}: HTTP ${r.status} ${r.status === 200 ? `moved ${r.body.moved}` : 'not enough spare seats, nothing moved'}`;
          } else if (act.a === 'move') {
            const seats = await allSeats(reviewer);
            const s = seats[act.i % seats.length];
            const r = await call('POST', `${urls.allocation()}/admin/candidates/${s.candidateId}/move`, { token: reviewer, body: { reason: 'random sequence' } });
            note = `HTTP ${r.status}`;
          } else if (act.a === 'upload' || act.a === 'reupload') {
            const seats = await allSeats(reviewer);
            const answers = new Map(seats.map((s, i) => [s.candidateId, answersFor(seed, i, makeKey(seed, s.shift))]));
            const batches = makeBatches(seats, world.centres, answers, `R${runNo}`);
            const b = act.a === 'reupload' && uploaded.length ? uploaded[act.i % uploaded.length] : batches[act.i % batches.length];
            const body = act.a === 'reupload' && act.newId ? { ...b, batchId: `${b.batchId}-again-${k}` } : b;
            const r = await ok('POST', `${urls.hub()}/control/batches`, { headers: control(), body, timeoutMs: 600_000 });
            if (act.a === 'upload') uploaded.push(b);
            note = `${b.sheets.length} sheets: ${JSON.stringify(r.outcomes)}`;
          } else if (act.a === 'crash') {
            const svc = act.worker === 'scan-worker' ? urls.scanning() : urls.scoring();
            await ok('POST', `${svc}/admin/faults/crash`, { token: reviewer, body: { component: act.worker, afterJobs: 1 } });
            note = `${act.worker} dies on its next job`;
          } else if (act.a === 'rescore') {
            keyVersion[act.shift]++;
            const items = makeKey(seed, act.shift);
            items[keyVersion[act.shift] % 150] = '#';
            await ok('POST', `${urls.scoring()}/admin/keys`, { token: expert, body: { shift: act.shift, kind: 'provisional', items, reason: `random re-score ${keyVersion[act.shift]}` } });
            note = `shift ${act.shift} key v${keyVersion[act.shift]}`;
          }
          await waitSettled(reviewer);
          // Wait for any allocation run to finish before checking.
          for (let t = 0; t < 600; t++) {
            const runs = await ok('GET', `${urls.allocation()}/admin/allocation/runs`, { token: reviewer });
            if (!runs.some((r: any) => ['queued', 'running'].includes(r.status))) break;
            await new Promise((r) => setTimeout(r, 1000));
          }
          await waitSettled(reviewer);
          const inv = await invariants234(reviewer);
          steps++;
          log(`    step ${k + 1} ${act.a}: ${note}; invariants 2-4 ${inv.ok ? 'hold' : 'BROKEN'}`);
          if (!inv.ok) {
            failures.push(`run ${runNo} step ${k + 1} (${act.a}): ${inv.detail}`);
            return false;
          }
        }
        return true;
      }),
      { numRuns: 4, seed, endOnFailure: true },
    ).catch((e) => failures.push(String(e).slice(0, 2000)));
    checks.push(check(`invariants 2 to 4 held after every one of ${steps} random steps in ${runNo} runs`, failures.length === 0, failures.join(' | ') || `fast-check seed ${seed}`));
    return checks;
  },
};

const check = (name: string, pass: boolean, detail = ''): StepCheck => ({ name, pass, detail });
