// Records what one CI run published for each scenario, for the web front end's
// "Scenario results" page. It reads only GitHub's public API (no login): the
// run, its jobs and steps (for timings), and each job's annotations, which
// scripts/ci-step.sh writes from the runner's own output. Nothing is edited:
// each line is kept as CI published it.
//
//   node scripts/record-scenarios.mjs <run id> [tag]     writes web/src/scenario-runs.json
import { writeFileSync } from 'node:fs';

const REPO = 'Umesh-chandra-2006/parikshahub';
const [runId, tag = ''] = process.argv.slice(2);
if (!runId) throw new Error('usage: node scripts/record-scenarios.mjs <run id> [tag]');
const get = async (path) => {
  const r = await fetch(`https://api.github.com/repos/${REPO}/${path}`, { headers: { accept: 'application/vnd.github+json' } });
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return r.json();
};

// What each scale means, from the runner's defaults, which ci.yml keeps
// unless a workflow_dispatch input changes them (the recorded run was a push).
const SCALE = {
  1: '20 applicants paying at once', 2: '900,000 applicants', 3: '30,000 candidates', 4: '20,000 admit cards',
  5: '10,000 cards', 6: '20,000 cards, 2,000 candidates checking', 7: '2,000 sheets', 8: '10,000 sheets, 3,000 unreadable',
  9: '12,000 objections', 10: '3,000 candidates', 11: '3,000 candidates', 12: '3,000 candidates', 13: '20,000 SMS recipients',
  14: '3,000 candidates', 15: '3,000 candidates', 16: '2,000 sheets', 17: '2,000 sheets', 18: '3,000 candidates',
  19: '4 random sequences at 600 candidates',
};

const run = await get(`actions/runs/${runId}`);
const { jobs } = await get(`actions/runs/${runId}/jobs?per_page=100`);
const scenarios = [];
const checks = [];
for (const job of jobs) {
  const annotations = await get(`check-runs/${job.id}/annotations?per_page=100`);
  for (const a of annotations) {
    const m = /^(scenario-(\d+)|random-sequences|unit-in-image|seed-demo|k6 result lookups|deploy) (PASSED|FAILED)/.exec(a.title ?? '');
    if (!m) continue;
    const n = m[2] ? Number(m[2]) : m[1] === 'random-sequences' ? 19 : null;
    const step = job.steps.find((s) => (n === 19 ? /^Random sequences/.test(s.name) : n ? new RegExp(`^Scenario ${n} `).test(s.name) : false))
      ?? job.steps.find((s) => m[1] === 'unit-in-image' ? /^Unit/.test(s.name) : m[1] === 'seed-demo' ? /^Demo data/.test(s.name) : m[1] === 'deploy' ? /deploy-local/.test(s.name) : m[1].startsWith('k6') ? /^Load test/.test(s.name) : false);
    const lines = a.message.split('|').map((l) => l.replace(/%25/g, '%')).filter((l) => l.trim() !== '');
    const entry = {
      label: m[1],
      passed: m[3] === 'PASSED',
      step: step?.name ?? null,
      job: job.name,
      jobUrl: job.html_url,
      startedAt: step?.started_at ?? null,
      completedAt: step?.completed_at ?? null,
      seconds: step?.started_at && step?.completed_at ? (Date.parse(step.completed_at) - Date.parse(step.started_at)) / 1000 : null,
      // ci-step.sh keeps the last 3,800 characters; a long scenario's first lines are cut.
      cut: n !== null && !lines[0].startsWith('==='),
      lines,
    };
    // Seed and scale as the runner itself printed them ("=== Scenario 4: PASS in 218 s (seed 42, scale 20000)").
    const end = lines.map((l) => /=== Scenario \d+: (PASS|FAIL) in (\d+) s \(seed (\d+), scale (\d+)\)/.exec(l)).find(Boolean);
    if (n !== null) scenarios.push({ n, scale: SCALE[n], printed: end ? { seed: Number(end[3]), scale: Number(end[4]), seconds: Number(end[2]) } : null, ...entry });
    else checks.push(entry);
  }
}
scenarios.sort((a, b) => a.n - b.n);
const out = {
  recordedFrom: 'GitHub Actions annotations (public API), written by scripts/ci-step.sh from the scenario runner output',
  runId: run.id,
  runUrl: run.html_url,
  commit: run.head_sha,
  tag,
  event: run.event,
  conclusion: run.conclusion,
  startedAt: run.run_started_at,
  updatedAt: run.updated_at,
  scenarios,
  checks,
};
writeFileSync(new URL('../web/src/scenario-runs.json', import.meta.url), JSON.stringify(out, null, 1) + '\n');
console.log(`run ${run.id} (${run.head_sha.slice(0, 7)}, ${run.conclusion}): ${scenarios.length} scenarios [${scenarios.map((s) => s.n).join(', ')}], ${checks.length} other checks`);
