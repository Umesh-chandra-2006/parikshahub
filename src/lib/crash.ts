// Crash switch for fault scenarios: a worker can be told to hard-kill itself
// (SIGKILL, no clean-up) after N more jobs. Docker then restarts it.
// The switch is set by the reviewer-only control API.
import type { Redis } from 'ioredis';
import { log } from './log.js';

export async function countJobAndMaybeCrash(redis: Redis, component: string): Promise<void> {
  const key = `crash:${component}`;
  if (!(await redis.exists(key))) return;
  const left = await redis.decr(key);
  if (left <= 0) {
    await redis.del(key);
    log.error('crash switch fired: killing this process with SIGKILL', { component });
    process.kill(process.pid, 'SIGKILL');
  }
}

export async function armCrash(redis: Redis, component: string, afterJobs: number): Promise<void> {
  await redis.set(`crash:${component}`, String(afterJobs));
}
