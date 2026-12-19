// Scenarios: seed, act through the public APIs, inject real faults, wait
// for the platform to settle, then check every invariant.
import { call, control, login, ok, sleep, urls, waitFor, type Component } from './api.js';
import { deadLetters, resetWorld, running, seedWorld, waitSettled } from './platform.js';
import { checkInvariants, type Check } from './invariants.js';
import { rng } from './world.js';
import { s10, s4, s7 } from './phase2.js';
import { s11, s12, s13, s16 } from './phase3.js';
import { s3, s5, s9 } from './m7.js';
import { sRandom } from './sequences.js';
import { s6, s8, s14, s15, s17, s18 } from './m8.js';

export type Ctx = { seed: number; scale: number; reviewer: string; log: (s: string) => void };
export type StepCheck = { name: string; pass: boolean; detail: string };
export type Scenario = {
  id: number;
  title: string;
  defaultScale: number;
  scaleUnit: string;
  /** Components that must be up (the runner waits for them). */
  needs: Component[];
  run: (ctx: Ctx) => Promise<StepCheck[]>;
};

const check = (name: string, pass: boolean, detail = ''): StepCheck => ({ name, pass, detail });

// ---------------------------------------------------------------- scenario 1
const s1: Scenario = {
  id: 1,
  title: 'Gateway times out, then sends the success callback twice, one an hour late',
  defaultScale: 20,
  scaleUnit: 'applicants paying at once',
  needs: ['applications', 'payments', 'gateway'],
  async run({ seed, scale, reviewer, log }) {
    const r = rng(seed);
    const checks: StepCheck[] = [];
    // Half the applicants get a true duplicate (same callback ID), half get two distinct callbacks.
    const groups = [
      { distinctCallbackIds: false, n: Math.ceil(scale / 2) },
      { distinctCallbackIds: true, n: Math.floor(scale / 2) },
    ];
    const people: { id: string; token: string; gid?: string; distinct: boolean }[] = [];

    for (const g of groups) {
      if (g.n === 0) continue;
      await ok('POST', `${urls.gateway()}/control/faults`, {
        headers: control(),
        body: {
          createTimeoutFirstAttempt: true,
          payTimeoutFirstAttempt: true,
          callbackDelaysMs: [0, 3_600_000],
          distinctCallbackIds: g.distinctCallbackIds,
          hangMs: 4000,
        },
      });
      const batch = await Promise.all(
        Array.from({ length: g.n }, async (_, k) => {
          const a = await ok('POST', `${urls.applications()}/applications`, {
            body: {
              name: `Payer ${people.length + k + 1}`,
              dob: '1999-05-05',
              phone: `98${String(Math.floor(r() * 1e8)).padStart(8, '0')}`,
              prefs: [1, 2, 3],
              password: 'payer-password',
            },
          });
          const p = { id: a.candidateId as string, token: a.token as string, distinct: g.distinctCallbackIds, gid: undefined as string | undefined };
          await waitFor('fee row', async () => (await call('GET', `${urls.payments()}/fees/me`, { token: p.token })).status === 200, 60_000);

          // 1st pay: the gateway hangs past our 2 s timeout (it did create the order).
          const first = await ok('POST', `${urls.payments()}/fees/pay`, { token: p.token });
          // 2nd pay: same order comes back; no second order is created.
          const second = await ok('POST', `${urls.payments()}/fees/pay`, { token: p.token });
          p.gid = second.gatewayOrderId;
          // Pay at the gateway: the reply times out for the candidate (the charge happened).
          const timedOut = await call('POST', `${urls.gateway()}/checkout/${p.gid}/pay`, { timeoutMs: 1000 }).then(
            () => false,
            () => true,
          );
          // The candidate tries again at the gateway, then again through us.
          const again = await call('POST', `${urls.gateway()}/checkout/${p.gid}/pay`);
          const third = await ok('POST', `${urls.payments()}/fees/pay`, { token: p.token });
          return {
            p,
            firstTimedOut: first.status === 'pending_confirmation',
            sameOrder: second.status === 'awaiting_payment' && (third.status === 'paid' || third.gatewayOrderId === p.gid),
            payTimedOut: timedOut,
            secondPayRefused: again.status === 409,
          };
        }),
      );
      for (const b of batch) people.push(b.p);
      checks.push(check(`[${g.distinctCallbackIds ? 'distinct' : 'same'} callback IDs] first pay call timed out at the gateway`, batch.every((b) => b.firstTimedOut)));
      checks.push(check(`[${g.distinctCallbackIds ? 'distinct' : 'same'} callback IDs] retries reuse the one order`, batch.every((b) => b.sameOrder)));
      checks.push(check(`[${g.distinctCallbackIds ? 'distinct' : 'same'} callback IDs] candidate saw the gateway time out, retry was refused`, batch.every((b) => b.payTimedOut && b.secondPayRefused)));
    }

    log(`  ${people.length} applicants paid; waiting for confirmation`);
    await waitFor(
      'every fee to be confirmed',
      async () => {
        for (const p of people) if ((await ok('GET', `${urls.payments()}/fees/me`, { token: p.token })).status !== 'paid') return false;
        return true;
      },
      120_000,
      500,
    );
    checks.push(check('every fee confirmed paid before the late callback', true));

    log('  moving the platform clock forward 61 minutes for the late callbacks');
    await ok('POST', `${urls.applications()}/admin/clock/advance`, { token: reviewer, body: { ms: 61 * 60_000 } });
    await waitFor('late callbacks to be delivered', async () => (await ok('GET', `${urls.gateway()}/control/state`, { headers: control() })).pendingCallbacks === 0, 60_000);
    await waitSettled(reviewer);

    let oneCharge = true, oneEntry = true, oneOrder = true, oneEvent = true, callbacksSeen = true;
    const gw = await ok('GET', `${urls.gateway()}/control/state`, { headers: control() });
    for (const p of people) {
      const f = await ok('GET', `${urls.payments()}/admin/fees/${p.id}`, { token: reviewer });
      const charges = gw.charges.filter((c: { customerRef: string }) => c.customerRef === p.id).length;
      oneCharge &&= charges === 1;
      oneEntry &&= f.ledger.length === 1 && f.fee.status === 'paid';
      oneOrder &&= f.orders.length === 1;
      oneEvent &&= f.feeSettledEvents === 1;
      callbacksSeen &&= f.callbacks === (p.distinct ? 2 : 1);
    }
    checks.push(check('gateway charged each applicant exactly once', oneCharge));
    checks.push(check('exactly one ledger entry per applicant, fee paid', oneEntry));
    checks.push(check('exactly one gateway order per applicant', oneOrder));
    checks.push(check('fee.settled announced exactly once per applicant', oneEvent));
    checks.push(check('both callbacks received (the late one did nothing)', callbacksSeen, 'distinct IDs: 2 stored; same ID: 1 stored'));
    return checks;
  },
};

// ---------------------------------------------------------------- scenario 2
const s2: Scenario = {
  id: 2,
  title: 'Allocation for 9 lakh: no overfill, every accessibility need met, identical on re-run',
  defaultScale: 900_000,
  scaleUnit: 'applicants',
  needs: ['applications', 'payments', 'allocation'],
  async run({ seed, scale, reviewer, log }) {
    const checks: StepCheck[] = [];
    let t = Date.now();
    const seeded = await seedWorld(reviewer, seed, scale, log);
    log(`  seeded ${seeded.applicants} applicants (${seeded.waived} waived, ${seeded.challan} paid by challan) in ${Math.round((Date.now() - t) / 1000)} s`);

    const runAndWait = async (mode: 'publish' | 'verify') => {
      const started = Date.now();
      const { runId } = await ok('POST', `${urls.allocation()}/admin/allocation/runs`, { token: reviewer, body: { mode } });
      const run = await waitFor(
        `${mode} run`,
        async () => {
          const r = await ok('GET', `${urls.allocation()}/admin/allocation/runs/${runId}`, { token: reviewer });
          return ['published', 'done', 'failed'].includes(r.status) ? r : null;
        },
        3_600_000,
        1000,
      );
      log(`  ${mode} run ${run.status} in ${Math.round((Date.now() - started) / 1000)} s: placed ${run.placed}, unplaced ${run.unplaced}, nearest-district fallbacks ${run.fallback}`);
      return run;
    };
    t = Date.now();
    const first = await runAndWait('publish');
    const second = await runAndWait('verify');
    checks.push(check('first run published', first.status === 'published', `status ${first.status}`));
    checks.push(check('every eligible applicant placed', first.eligible === scale && first.unplaced === 0, `eligible ${first.eligible}, unplaced ${first.unplaced}`));
    checks.push(check('second run on the same data: identical input hash', first.inputHash === second.inputHash));
    checks.push(check('second run on the same data: identical output hash', first.outputHash === second.outputHash, first.outputHash));
    await waitSettled(reviewer);
    // The published seats reach admit cards as batch events (900 events of 1,000 at full scale).
    if ((await running(['admitCards'])).length) {
      const p = await ok('GET', `${urls.admitCards()}/admin/cards/progress`, { token: reviewer });
      checks.push(check('admit cards received every published seat through seats.allocated events', p.seatHolders === first.placed, `${p.seatHolders} of ${first.placed}`));
    }
    return checks;
  },
};

export const SCENARIOS: Scenario[] = [s1, s2, s4, s7, s10, s11, s12, s16, s13, s9, s3, s5, sRandom, s18, s15, s17, s14, s8, s6];

export async function runScenario(s: Scenario, seed: number, scale: number, log: (s: string) => void): Promise<{ pass: boolean; checks: StepCheck[]; invariants: Check[] }> {
  const reviewer = await login('reviewer');
  log(`\n=== Scenario ${s.id}: ${s.title}`);
  log(`    seed ${seed}, scale ${scale} ${s.scaleUnit}`);
  await resetWorld(reviewer);
  const started = Date.now();
  let checks: StepCheck[];
  try {
    checks = await s.run({ seed, scale, reviewer, log });
  } catch (e) {
    checks = [check('scenario completed without error', false, String(e))];
  }
  // Invariants are checked on a settled platform: read models may lag their producers by a moment.
  // A fresh login: a scenario may move the platform clock past the first token's 8 hours.
  const fresh = await login('reviewer');
  await waitSettled(fresh).catch((e) => checks.push(check('the platform settled before the invariant checks', false, String(e))));
  const dlq = await deadLetters();
  checks.push(check('no message ended in a dead-letter queue', dlq === 0, `${dlq} dead letters`));
  const invariants = await checkInvariants(fresh);
  for (const c of checks) log(`  ${c.pass ? 'PASS' : 'FAIL'}  ${c.name}${c.detail ? `  (${c.detail})` : ''}`);
  log('  -- invariants --');
  for (const i of invariants) log(`  ${i.status.padEnd(4)}  ${String(i.n).padStart(2)}. ${i.name}  (${i.detail})`);
  const pass = checks.every((c) => c.pass) && invariants.every((i) => i.status !== 'FAIL');
  log(`=== Scenario ${s.id}: ${pass ? 'PASS' : 'FAIL'} in ${Math.round((Date.now() - started) / 1000)} s (seed ${seed}, scale ${scale})`);
  return { pass, checks, invariants };
}

export { sleep };
