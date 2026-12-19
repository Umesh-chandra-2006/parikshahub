// Crash switch for fault scenarios: a worker can be told to hard-kill itself
// (SIGKILL, no clean-up) after N more jobs. Docker then restarts it.
// The switch is set by the reviewer-only control API. Each firing is counted
// in Redis first, so a scenario can prove the kill really happened.
import type { Redis } from 'ioredis';
import { log } from './log.js';

export async function countJobAndMaybeCrash(redis: Redis, component: string): Promise<void> {
  const key = `crash:${component}`;
  if (!(await redis.exists(key))) return;
  const left = await redis.decr(key);
  if (left === 0) {
    await redis.incr(`crash:fired:${component}`);
    await redis.del(key);
    log.error('crash switch fired: killing this process with SIGKILL', { component });
    process.kill(process.pid, 'SIGKILL');
  }
}

export async function armCrash(redis: Redis, component: string, afterJobs: number): Promise<void> {
  await redis.set(`crash:${component}`, String(afterJobs));
}

export async function crashState(redis: Redis, component: string): Promise<{ armedJobsLeft: number | null; fired: number }> {
  const left = await redis.get(`crash:${component}`);
  return { armedJobsLeft: left === null ? null : Number(left), fired: Number((await redis.get(`crash:fired:${component}`)) ?? 0) };
}

export async function clearCrash(redis: Redis, component: string): Promise<void> {
  await redis.del(`crash:${component}`, `crash:fired:${component}`);
}
