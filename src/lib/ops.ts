// Operations switches every booted component shares (reviewer-only, demo and CI only):
//  - "down": keeps a component really stopped. The component SIGKILLs itself
//    within half a second; Docker restarts it, and it waits at start-up, not
//    listening and not consuming, until the switch is cleared. Scenario 12 uses
//    it to stop scoring and admit-cards while results keep answering.
//  - a heartbeat key per component, so the runner can see it is really down or up again.
//  - alerts: read and (on reset) clear the list raised with raiseAlert.
import type express from 'express';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { log } from './log.js';
import { hardKill } from './crash.js';

let redis: Redis | undefined;
let me = '';
let inFlight = 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function initOps(url: string, component: string): Promise<void> {
  redis = new Redis(url, { maxRetriesPerRequest: null });
  let said = false;
  while (await redis.exists(`down:${component}`)) {
    if (!said) log.warn('held down by the reviewer: waiting before start-up', { component });
    said = true;
    await sleep(500);
  }
  // Counted at every start, so a scenario can prove a killed worker really restarted.
  await redis.incr(`boots:${component}`);
  me = `busy:${component}:${process.pid}`;
  const beat = async () => {
    if (await redis!.exists(`down:${component}`)) {
      log.error('down switch set: killing this process with SIGKILL', { component });
      hardKill();
    }
    await redis!.set(`up:${component}`, String(process.pid), 'PX', 3000);
    if (inFlight > 0) await redis!.set(me, String(inFlight), 'PX', BUSY_TTL_MS);
  };
  await beat();
  setInterval(() => void beat().catch(() => {}), 500).unref();
}

// Messages this process holds and has not yet acknowledged. The runner's "settled" check reads it:
// RabbitMQ's management statistics are sampled and can show an empty queue while a consumer still
// holds a message. Written before a handler starts and after its ack, so there is no gap between
// "in the queue" and "being handled". The key expires if the process dies holding messages.
const BUSY_TTL_MS = 5000;
export async function busy(delta: 1 | -1): Promise<void> {
  inFlight += delta;
  if (!redis || !me) return;
  if (inFlight > 0) await redis.set(me, String(inFlight), 'PX', BUSY_TTL_MS);
  else await redis.del(me);
}

export function addOpsRoutes(
  app: express.Express,
  requireRole: (...r: any[]) => express.RequestHandler,
  h: (fn: (req: express.Request, res: express.Response) => Promise<unknown>) => express.RequestHandler,
  allowed: () => boolean,
): void {
  const r = () => {
    if (!redis) throw Object.assign(new Error('operations switches are not available here'), { status: 503 });
    return redis;
  };
  const guard = () => {
    if (!allowed()) throw Object.assign(new Error('fault injection is disabled here'), { status: 403 });
  };
  app.get('/admin/alerts', requireRole('reviewer', 'controller'), h(async (_req, res) => res.json((await r().lrange('alerts', 0, 499)).map((s) => JSON.parse(s)))));
  app.delete('/admin/alerts', requireRole('reviewer'), h(async (_req, res) => {
    guard();
    res.json({ cleared: await r().del('alerts') });
  }));
  const Component = z.string().regex(/^[a-z][a-z-]{1,40}$/);
  app.post('/admin/faults/down', requireRole('reviewer'), h(async (req, res) => {
    guard();
    const { components } = z.object({ components: z.array(Component).min(1) }).parse(req.body);
    for (const c of components) await r().set(`down:${c}`, '1');
    res.json({ down: components });
  }));
  app.delete('/admin/faults/down', requireRole('reviewer'), h(async (_req, res) => {
    const keys = await r().keys('down:*');
    if (keys.length) await r().del(...keys);
    res.json({ cleared: keys.map((k) => k.slice(5)) });
  }));
  // Disarms every crash switch (a reset: a switch armed but never fired must not carry into the next scenario).
  app.delete('/admin/faults/crash', requireRole('reviewer'), h(async (_req, res) => {
    guard();
    const keys = await r().keys('crash:*');
    if (keys.length) await r().del(...keys);
    res.json({ cleared: keys.length });
  }));
  app.get('/admin/faults/boots/:component', requireRole('reviewer'), h(async (req, res) => {
    const c = Component.parse(req.params.component);
    res.json({ component: c, boots: Number((await r().get(`boots:${c}`)) ?? 0) });
  }));
  // Messages held by consumers right now, per process (see busy above).
  app.get('/admin/faults/busy', requireRole('reviewer'), h(async (_req, res) => {
    const keys = await r().keys('busy:*');
    const values = keys.length ? await r().mget(...keys) : [];
    const held = Object.fromEntries(keys.map((k, i) => [k.slice(5), Number(values[i] ?? 0)]).filter(([, n]) => (n as number) > 0));
    res.json({ held, total: Object.values(held).reduce((t: number, n) => t + (n as number), 0) });
  }));
  app.get('/admin/faults/up', requireRole('reviewer'), h(async (_req, res) => {
    const keys = await r().keys('up:*');
    res.json({ up: keys.map((k) => k.slice(3)).sort() });
  }));
}
