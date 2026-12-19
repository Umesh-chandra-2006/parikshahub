// The scenario runner.
//   runner scenario <n|all> [--seed 42] [--scale N]
//   runner test                         unit and property tests
//   runner seed-demo [--scale N] [--reset]   demo data if the platform is empty (--reset empties it first)
import { spawnSync } from 'node:child_process';
import { login, ok, urls, waitFor, type Component } from './api.js';
import { healthy, resetWorld } from './platform.js';
import { runScenario, SCENARIOS } from './scenarios.js';
import { seedDemo } from './phase2.js';
import { env } from '../lib/config.js';

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

const log = (s: string) => console.log(s);

async function waitHealthy(which?: Component[]): Promise<void> {
  await waitFor('platform health', async () => (await healthy(which)).length === 0, 180_000, 1000).catch(async () => {
    throw new Error(`not healthy: ${(await healthy(which)).join(', ')}`);
  });
}

export async function main(args: string[]): Promise<void> {
  const [cmd, which] = args;
  if (cmd === 'test') {
    const r = spawnSync('npx', ['vitest', 'run'], { stdio: 'inherit' });
    process.exit(r.status ?? 1);
  }
  if (cmd === 'scenario') {
    const seed = Number(flag(args, 'seed') ?? 42);
    const scaleArg = flag(args, 'scale');
    const list = which === 'all' ? SCENARIOS : SCENARIOS.filter((s) => String(s.id) === which);
    if (list.length === 0) {
      console.error(`unknown scenario ${which}; built: ${SCENARIOS.map((s) => s.id).join(', ')}`);
      process.exit(64);
    }
    await waitHealthy([...new Set(list.flatMap((s) => s.needs))]);
    const results: { id: number; pass: boolean; scale: number }[] = [];
    for (const s of list) {
      const scale = scaleArg ? Number(scaleArg) : s.defaultScale;
      const r = await runScenario(s, seed, scale, log);
      results.push({ id: s.id, pass: r.pass, scale });
    }
    log('\nSummary');
    for (const r of results) log(`  scenario ${String(r.id).padStart(2)}  ${r.pass ? 'PASS' : 'FAIL'}  scale ${r.scale}  seed ${seed}`);
    process.exit(results.every((r) => r.pass) ? 0 : 1);
  }
  if (cmd === 'seed-demo') {
    await waitHealthy(['applications', 'payments', 'allocation']);
    const reviewer = await login('reviewer');
    // --reset empties the platform first (allowed only where resets are: local, CI, or DEMO_RESET_ENABLED).
    if (args.includes('--reset')) await resetWorld(reviewer);
    const stats = await ok('GET', `${urls.allocation()}/admin/stats`, { token: reviewer });
    if (stats.candidates > 0) {
      log('demo data already present; nothing to do');
      return;
    }
    const n = Number(flag(args, 'scale') ?? 9000);
    await waitHealthy(['applications', 'payments', 'allocation', 'admitCards', 'scanning', 'scoring', 'hub']);
    await seedDemo(reviewer, n, log, env('DEMO_PASSWORD'));
    process.exit(0); // the settle check keeps a broker connection open

  }
  log(`usage:
  runner scenario <n|all> [--seed 42] [--scale N]   built scenarios: ${SCENARIOS.map((s) => s.id).join(', ')}
  runner test
  runner seed-demo [--scale 9000]`);
}
