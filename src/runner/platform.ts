// Platform-wide helpers for the runner: wait until every queue and outbox is
// empty, reset to a clean world, and load seeded data through the public APIs.
import { env } from '../lib/config.js';
import { call, control, ok, sleep, urls, waitFor, SERVICES, type Component } from './api.js';
import { makeApplicants, makeCentres } from './world.js';

const rabbitApi = () => env('RABBIT_API_URL', 'http://localhost:15672');
const rabbitAuth = () => 'Basic ' + Buffer.from(`parikshahub:${env('RABBIT_PASS', 'dev-only-rabbit')}`).toString('base64');

type QueueInfo = { name: string; messages: number; messages_unacknowledged?: number };

export async function queues(): Promise<QueueInfo[]> {
  const r = await fetch(`${rabbitApi()}/api/queues/%2F?columns=name,messages,messages_unacknowledged`, {
    headers: { authorization: rabbitAuth() },
  });
  if (!r.ok) throw new Error(`rabbitmq management API: HTTP ${r.status}`);
  return (await r.json()) as QueueInfo[];
}

/** Settled = no messages waiting, in flight or in retry, and no unpublished outbox rows. Seen twice in a row. */
export async function waitSettled(reviewer: string, timeoutMs = 600_000): Promise<void> {
  let calm = 0;
  await waitFor(
    'queues and outboxes to drain',
    async () => {
      const qs = await queues();
      const busy = qs.filter((q) => !q.name.endsWith('.dlq')).reduce((n, q) => n + q.messages + (q.messages_unacknowledged ?? 0), 0);
      let backlog = 0;
      for (const s of await running(SERVICES)) backlog += (await ok(`GET`, `${urls[s]()}/admin/health`, { token: reviewer })).outboxBacklog;
      calm = busy === 0 && backlog === 0 ? calm + 1 : 0;
      // Quiet for 7 polls in a row (about 2.8 s): longer than the broker's 1 s statistics
      // interval, so a message between an outbox and its queue cannot hide behind a stale zero.
      return calm >= 7;
    },
    timeoutMs,
    400,
  );
}

export async function deadLetters(): Promise<number> {
  return (await queues()).filter((q) => q.name.endsWith('.dlq')).reduce((n, q) => n + q.messages, 0);
}

/** Empties every queue, every service database, the simulators and the clock offset. */
export async function resetWorld(reviewer: string): Promise<void> {
  const purge = async () => {
    for (const q of await queues()) {
      await fetch(`${rabbitApi()}/api/queues/%2F/${encodeURIComponent(q.name)}/contents`, {
        method: 'DELETE',
        headers: { authorization: rabbitAuth() },
      });
    }
  };
  // Anything a scenario held down comes back first, so every service can be reset.
  const { cleared } = await ok('DELETE', `${urls.applications()}/admin/faults/down`, { token: reviewer });
  if (cleared.length) await waitUp(reviewer, cleared, true);
  await purge();
  // A reset also empties the service's bucket; on a slow disk that can take minutes.
  for (const s of await running(SERVICES)) await ok('POST', `${urls[s]()}/admin/reset`, { token: reviewer, timeoutMs: 600_000 });
  await ok('POST', `${urls.gateway()}/control/reset`, { headers: control() });
  for (const sim of await running(['hub', 'smsSim', 'whatsappSim', 'departmentSim'] as const)) await ok('POST', `${urls[sim]()}/control/reset`, { headers: control() });
  await ok('POST', `${urls.applications()}/admin/clock/reset`, { token: reviewer });
  await ok('DELETE', `${urls.applications()}/admin/alerts`, { token: reviewer });
  await ok('DELETE', `${urls.applications()}/admin/faults/crash`, { token: reviewer });
  await sleep(500);
  await purge(); // anything a relay published during the reset
}

export type Seeded = { applicants: number; waived: number; challan: number; world: ReturnType<typeof makeCentres> };

/**
 * Loads centres and `n` applicants through the public bulk APIs, pays the
 * non-waived fees by offline challan, then waits until allocation has them all.
 */
export async function seedWorld(reviewer: string, seed: number, n: number, log: (s: string) => void, extraEligible = 0): Promise<Seeded> {
  // Centres are sized for everyone who will be allocated, including candidates who applied through the public API.
  const world = makeCentres(seed, n + extraEligible);
  await ok('POST', `${urls.allocation()}/admin/centres`, { token: reviewer, body: world });
  const BATCH = 2000;
  let waived = 0;
  let challan = 0;
  const started = Date.now();
  const batches = Math.ceil(n / BATCH);
  // Batches go in order, so application numbers follow application time.
  for (let b = 0; b < batches; b++) {
    const from = b * BATCH;
    const list = makeApplicants(seed, world, n, from, Math.min(n, from + BATCH));
    const created = (await ok('POST', `${urls.applications()}/admin/applications/bulk`, { token: reviewer, body: { applications: list } }))
      .created as { candidateId: string; applicationNo: string }[];
    const settlements = created
      .filter((_, k) => !list[k].feeWaiver)
      .map((c) => ({ applicantId: c.candidateId, applicationNo: c.applicationNo, challanRef: `CH-${c.applicationNo}` }));
    waived += created.length - settlements.length;
    challan += settlements.length;
    await ok('POST', `${urls.payments()}/admin/fees/offline`, { token: reviewer, body: { settlements } });
    if (b % 50 === 49) log(`  seeded ${from + list.length}/${n} applicants (${Math.round((Date.now() - started) / 1000)} s)`);
  }
  await waitFor(
    'allocation to know every eligible applicant',
    async () => (await ok('GET', `${urls.allocation()}/admin/stats`, { token: reviewer })).eligible === n + extraEligible,
    1_800_000,
    1000,
  );
  return { applicants: n, waived, challan, world };
}

export async function healthy(which: readonly Component[] = Object.keys(urls) as Component[]): Promise<string[]> {
  const down: string[] = [];
  for (const name of which) {
    const r = await call('GET', `${urls[name]()}/health`, { timeoutMs: 3000 }).catch(() => ({ status: 0 }));
    if (r.status !== 200) down.push(name);
  }
  return down;
}

/** The subset of components that answer right now (a compose profile may run only some modules). */
export async function running<T extends Component>(which: readonly T[]): Promise<T[]> {
  const down = new Set(await healthy(which));
  return which.filter((w) => !down.has(w));
}

/** Waits until each component's heartbeat is present (up = true) or gone (up = false). */
export async function waitUp(reviewer: string, components: string[], up: boolean, timeoutMs = 180_000): Promise<void> {
  await waitFor(
    `${components.join(', ')} to be ${up ? 'up' : 'down'}`,
    async () => {
      const live = new Set((await ok('GET', `${urls.applications()}/admin/faults/up`, { token: reviewer })).up as string[]);
      return components.every((c) => live.has(c) === up);
    },
    timeoutMs,
    500,
  );
}

/** Really stops components: they kill themselves and wait at start-up until released. */
export async function holdDown(reviewer: string, components: string[]): Promise<void> {
  await ok('POST', `${urls.applications()}/admin/faults/down`, { token: reviewer, body: { components } });
  await waitUp(reviewer, components, false);
}

export async function release(reviewer: string, components: string[]): Promise<void> {
  await ok('DELETE', `${urls.applications()}/admin/faults/down`, { token: reviewer });
  await waitUp(reviewer, components, true);
}

export async function alerts(reviewer: string): Promise<{ kind: string; [k: string]: unknown }[]> {
  return ok('GET', `${urls.applications()}/admin/alerts`, { token: reviewer });
}
