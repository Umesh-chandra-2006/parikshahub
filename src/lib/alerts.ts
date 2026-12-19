// Alerts: "someone is told". Kept in Redis so the control room and the
// runner can read them; also written to the log at error level.
import { Redis } from 'ioredis';
import { clock } from './clock.js';
import { log } from './log.js';

let redis: Redis | undefined;

export function initAlerts(url: string): void {
  redis = new Redis(url, { maxRetriesPerRequest: null });
}

export async function raiseAlert(kind: string, detail: Record<string, unknown>): Promise<void> {
  const alert = { kind, at: clock.now().toISOString(), component: process.env.COMPONENT, ...detail };
  log.error(`ALERT ${kind}`, detail);
  if (redis) await redis.lpush('alerts', JSON.stringify(alert));
}

export async function listAlerts(r: Redis, limit = 200): Promise<unknown[]> {
  return (await r.lrange('alerts', 0, limit - 1)).map((s) => JSON.parse(s));
}
