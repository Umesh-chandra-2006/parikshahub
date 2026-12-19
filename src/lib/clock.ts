// The controllable clock. Business logic reads time only from here, never
// from Date.now(), so tests can move the publication minute and deadlines.
//
// Platform time = real time + an offset kept in Redis. Moving the clock sets the
// offset and publishes it; every process listens and updates at once. Time only
// ever moves forward, so a deadline that has passed cannot "un-pass".
import { Redis } from 'ioredis';

const KEY = 'clock:offset_ms';
const CHANNEL = 'clock:changed';
let offsetMs = 0;
let redis: Redis | undefined;

function realNowMs(): number {
  return Date.now(); // the only allowed call: see tests/unit/no-date-now.test.ts
}

export const clock = {
  nowMs(): number {
    return realNowMs() + offsetMs;
  },
  now(): Date {
    return new Date(this.nowMs());
  },
  /** Reads the offset from Redis first: use this right before a deadline check. */
  async freshNowMs(): Promise<number> {
    if (redis) offsetMs = Number((await redis.get(KEY)) ?? 0);
    return this.nowMs();
  },
};

export async function startClock(redisUrl: string): Promise<void> {
  redis = new Redis(redisUrl, { maxRetriesPerRequest: null });
  const sub = new Redis(redisUrl, { maxRetriesPerRequest: null });
  offsetMs = Number((await redis.get(KEY)) ?? 0);
  await sub.subscribe(CHANNEL);
  sub.on('message', (_ch, msg) => {
    offsetMs = Number(msg);
  });
  // Safety net in case a pub/sub message is missed during a reconnect.
  setInterval(() => {
    redis!.get(KEY).then((v) => (offsetMs = Number(v ?? 0))).catch(() => {});
  }, 1000).unref();
}

/** Moves platform time forward by ms. Returns the new platform time. */
export async function advanceClock(ms: number): Promise<number> {
  if (!redis) throw new Error('clock not started');
  if (ms < 0) throw new Error('the clock only moves forward');
  const next = await redis.incrby(KEY, Math.round(ms));
  await redis.publish(CHANNEL, String(next));
  offsetMs = next;
  return clock.nowMs();
}

/** Moves platform time forward to an absolute instant (never backwards). */
export async function setClockTo(targetMs: number): Promise<number> {
  const delta = targetMs - (await clock.freshNowMs());
  if (delta <= 0) return clock.nowMs();
  return advanceClock(delta);
}

/** Resets the clock to real time. Only used by the demo reset. */
export async function resetClock(): Promise<void> {
  if (!redis) throw new Error('clock not started');
  await redis.set(KEY, '0');
  await redis.publish(CHANNEL, '0');
  offsetMs = 0;
}
