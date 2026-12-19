// Checks all 10 invariants against the running platform. An invariant whose
// service is not built yet is reported as N/A, never as PASS.
import { call, control, login, ok, urls } from './api.js';
import { running } from './platform.js';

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

  const up = new Set(await running(['scanning', 'scoring', 'admitCards', 'results'] as const));
  const res = up.has('results') ? await ok('GET', `${urls.results()}/admin/invariants`, { token: reviewer }) : null;
  const scan = up.has('scanning') ? await ok('GET', `${urls.scanning()}/admin/invariants`, { token: reviewer }) : null;
  const score = up.has('scoring') ? await ok('GET', `${urls.scoring()}/admin/invariants`, { token: reviewer }) : null;

  // 4: scanning holds every upload as one sheet; scoring knows every sheet and never scores one twice against a key.
  if (!scan) out.push(notBuilt(4, 'scanning not running'));
  else if (scan.checks.uploads === 0 && (!score || score.invariant4.checks.sheetsKnown === 0)) out.push({ n: 4, name: NAMES[3], status: 'N/A', detail: 'no sheets uploaded in this scenario' });
  else {
    const crossOk = !score || score.invariant4.checks.sheetsKnown === scan.checks.sheets;
    const pass = scan.ok && (!score || score.invariant4.ok) && crossOk;
    out.push({
      n: 4,
      name: NAMES[3],
      status: pass ? 'PASS' : 'FAIL',
      detail: `scanning ${JSON.stringify(scan.checks)}${score ? `; scoring ${JSON.stringify(score.invariant4.checks)}; sheets known to scoring = held by scanning: ${crossOk}` : ''}`,
    });
  }
  // 5: every score and mark traces to its image hash, key version and normalisation version.
  if (!score) out.push(notBuilt(5, 'scoring not running'));
  else if (score.invariant5.checks.scores === 0) out.push({ n: 5, name: NAMES[4], status: 'N/A', detail: 'no marks in this scenario' });
  else out.push({ n: 5, name: NAMES[4], status: score.invariant5.ok ? 'PASS' : 'FAIL', detail: JSON.stringify(score.invariant5.checks) });
  // 6 and 7: over every publication (scoring side; the results read model comes in M6).
  // 6 and 7: over every publication, in scoring (the record) and in the results read model (what candidates see).
  for (const [n, k] of [[6, 'invariant6'], [7, 'invariant7']] as const) {
    if (!score) out.push(notBuilt(n, 'scoring not running'));
    else if (!score[k].applicable) out.push({ n, name: NAMES[n - 1], status: 'N/A', detail: 'no publication yet' });
    else {
      // The read model must hold every publication scoring made, and pass its own checks.
      const readOk = !res || (res[k].ok && (k !== 'invariant6' || res[k].checks.publications === score[k].checks.publications));
      out.push({
        n,
        name: NAMES[n - 1],
        status: score[k].ok && readOk ? 'PASS' : 'FAIL',
        detail: `scoring ${JSON.stringify(score[k].checks)}${res ? `; results read model ${JSON.stringify(res[k].checks)}` : '; results read model not running'}`,
      });
    }
  }
  // 8: admit cards (selections arrive with M6/M7).
  if (!up.has('admitCards')) out.push(notBuilt(8, 'admit-cards not running'));
  else {
    const cards = await ok('GET', `${urls.admitCards()}/admin/invariants`, { token: reviewer });
    if (cards.checks.currentCards === 0 && cards.checks.supersededChecked === 0) out.push({ n: 8, name: NAMES[7], status: 'N/A', detail: 'no admit cards yet' });
    else {
      // The read model must agree: as many valid cards as admit cards has generated, none valid twice.
      const prog = await ok('GET', `${urls.admitCards()}/admin/cards/progress`, { token: reviewer });
      const readOk = !res || (res.invariant8.ok && res.invariant8.checks.validCards === prog.generated);
      out.push({
        n: 8,
        name: NAMES[7],
        status: cards.ok && readOk ? 'PASS' : 'FAIL',
        detail: `${JSON.stringify(cards.checks)}${res ? `; results read model ${JSON.stringify(res.invariant8.checks)}, admit cards generated ${prog.generated}` : ''} (scope: admit cards; selections in M7)`,
      });
    }
  }
  // 9: notifications' own record, and what the vendors themselves received.
  if (!(await running(['notifications'])).length) out.push(notBuilt(9, 'notifications not running'));
  else {
    const nt = await ok('GET', `${urls.notifications()}/admin/invariants`, { token: reviewer });
    if (!nt.applicable) out.push({ n: 9, name: NAMES[8], status: 'N/A', detail: 'no notice sent in this scenario' });
    else {
      const sims = await running(['smsSim', 'whatsappSim'] as const);
      const twice: string[] = [];
      for (const v of sims) twice.push(`${v} ${(await ok('GET', `${urls[v]()}/control/state`, { headers: control() })).phonesGivenOneNoticeTwice}`);
      const vendorsOk = twice.every((t) => t.endsWith(' 0'));
      out.push({ n: 9, name: NAMES[8], status: nt.ok && vendorsOk ? 'PASS' : 'FAIL', detail: `${JSON.stringify(nt.checks)}; phones given one notice twice: ${twice.join(', ')}` });
    }
  }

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
  const up = await running(['admitCards', 'scanning', 'scoring', 'results'] as const);
  const staffOnly: [string, string][] = [
    ['admitCards', `${urls.admitCards()}/admin/cards/${b.candidateId}`],
    ['scanning', `${urls.scanning()}/admin/sheets?candidateId=${b.candidateId}`],
    ['scoring', `${urls.scoring()}/admin/marks?normVersion=1`],
    ['results', `${urls.results()}/admin/results/summary`],
  ];
  for (const [svc, u] of staffOnly) {
    if (!up.includes(svc as never)) continue;
    const r = await call('GET', u, { token: a.token });
    if (r.status !== 403) problems.push(`candidate used a staff endpoint on ${svc}: HTTP ${r.status}`);
  }
  for (const [svc, u] of [['admitCards', `${urls.admitCards()}/cards/me/pdf`], ['scanning', `${urls.scanning()}/sheets/me/0/image`], ['scoring', `${urls.scoring()}/scores/me`], ['results', `${urls.results()}/results/me`], ['results', `${urls.results()}/cards/me`]]) {
    if (!up.includes(svc as never)) continue;
    const r = await call('GET', u);
    if (r.status !== 401) problems.push(`anonymous read on ${svc}: HTTP ${r.status}`);
  }
  const helpdesk = await call('GET', `${urls.applications()}/candidates/${b.candidateId}`, { token: await login('helpdesk') });
  if (helpdesk.status !== 200 || 'dob' in helpdesk.body || 'phone' in helpdesk.body) problems.push('helpdesk saw date of birth or phone');
  return {
    n: 10,
    name: NAMES[9],
    status: problems.length === 0 ? 'PASS' : 'FAIL',
    detail: problems.length === 0 ? `cross-candidate, anonymous, role and helpdesk probes refused correctly (scope: applications, payments${up.map((u) => `, ${u}`).join('')})` : problems.join('; '),
  };
}
