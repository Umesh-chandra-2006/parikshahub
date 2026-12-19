// Checks all 10 invariants against the running platform. An invariant whose
// service is not built yet is reported as N/A, never as PASS.
import { call, control, login, ok, urls } from './api.js';

export type Check = { n: number; name: string; status: 'PASS' | 'FAIL' | 'N/A'; detail: string };

const NAMES = [
  'fee charged once; upheld objection refunded once',
  'no centre and shift over capacity',
  'one seat per candidate; allocation repeatable',
  'no sheet lost or scored twice',
  'every mark traces to image, key and normalisation versions',
  'publish only when complete; nothing before the minute',
  'corrections are numbered revisions with reasons',
  'replaced cards and selections invalid everywhere',
  'everyone notified; no duplicate on a channel',
  'no one sees another candidate\'s data',
];

const notBuilt = (n: number, module: string): Check => ({ n, name: NAMES[n - 1], status: 'N/A', detail: `not built yet (${module})` });

export async function checkInvariants(reviewer: string): Promise<Check[]> {
  const out: Check[] = [];

  // 1: payments' own checks plus the gateway simulator's record of real charges.
  const pay = await ok('GET', `${urls.payments()}/admin/invariants`, { token: reviewer });
  const gw = await ok('GET', `${urls.gateway()}/control/state`, { headers: control() });
  out.push({
    n: 1,
    name: NAMES[0],
    status: pay.ok && gw.customersChargedTwice === 0 ? 'PASS' : 'FAIL',
    detail: `ledger ${JSON.stringify(pay.checks)}; gateway customersChargedTwice=${gw.customersChargedTwice}`,
  });

  // 2 and 3: allocation's checks over the published run.
  const alloc = await ok('GET', `${urls.allocation()}/admin/invariants`, { token: reviewer });
  if (!alloc.applicable) {
    out.push({ n: 2, name: NAMES[1], status: 'N/A', detail: alloc.reason });
    out.push({ n: 3, name: NAMES[2], status: 'N/A', detail: alloc.reason });
  } else {
    out.push({ n: 2, name: NAMES[1], status: alloc.invariant2.ok ? 'PASS' : 'FAIL', detail: JSON.stringify(alloc.invariant2.checks) });
    out.push({
      n: 3,
      name: NAMES[2],
      status: alloc.invariant3.ok ? 'PASS' : 'FAIL',
      detail: `${JSON.stringify(alloc.invariant3.checks)}; verify=${alloc.verifyRun ? alloc.verifyRun.matches : 'none run'}`,
    });
  }

  out.push(notBuilt(4, 'M4 scanning'));
  out.push(notBuilt(5, 'M5 scoring'));
  out.push(notBuilt(6, 'M5/M6 scoring and results'));
  out.push(notBuilt(7, 'M5/M6 scoring and results'));
  out.push(notBuilt(8, 'M3 admit cards'));
  out.push(notBuilt(9, 'M7 notifications'));

  // 10: probe with two real candidate logins.
  out.push(await probeOwnership(reviewer));
  return out;
}

async function probeOwnership(_reviewer: string): Promise<Check> {
  const make = async (i: number) =>
    ok('POST', `${urls.applications()}/applications`, {
      body: {
        name: `Probe ${i}`,
        dob: '2000-01-01',
        phone: `90000000${i}0`,
        prefs: [1, 2, 3],
        password: 'probe-password',
      },
    });
  const a = await make(1);
  const b = await make(2);
  const problems: string[] = [];
  const other = await call('GET', `${urls.applications()}/candidates/${b.candidateId}`, { token: a.token });
  if (other.status !== 403) problems.push(`candidate A read candidate B: HTTP ${other.status}`);
  const anon = await call('GET', `${urls.applications()}/candidates/${b.candidateId}`);
  if (anon.status !== 401) problems.push(`anonymous read: HTTP ${anon.status}`);
  const own = await call('GET', `${urls.applications()}/candidates/me`, { token: a.token });
  if (own.status !== 200 || own.body.id !== a.candidateId) problems.push(`own record: HTTP ${own.status}`);
  const adminTry = await call('GET', `${urls.payments()}/admin/fees/${b.candidateId}`, { token: a.token });
  if (adminTry.status !== 403) problems.push(`candidate used finance endpoint: HTTP ${adminTry.status}`);
  const helpdesk = await call('GET', `${urls.applications()}/candidates/${b.candidateId}`, { token: await login('helpdesk') });
  if (helpdesk.status !== 200 || 'dob' in helpdesk.body || 'phone' in helpdesk.body) problems.push('helpdesk saw date of birth or phone');
  return {
    n: 10,
    name: NAMES[9],
    status: problems.length === 0 ? 'PASS' : 'FAIL',
    detail: problems.length === 0 ? 'cross-candidate, anonymous, role and helpdesk probes refused correctly (scope: applications, payments)' : problems.join('; '),
  };
}
