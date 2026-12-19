// Messaging vendor and department simulators, with fault switches.
//   sms-sim        100 a second (VENDOR_RATE_PER_SEC); silently drops DROP_RATE of messages:
//                  accepts them, never delivers, never sends a receipt
//   whatsapp-sim   400 a second (our assumption, configuration)
//   department-sim receives signed department webhooks; can be switched down
// A vendor accepts each reference once: the same reference again is not delivered again.
// It also counts what matters to a person: two different messages of one
// notice to one phone are a duplicate the platform sent.
// Control API (x-control-token): GET /control/state, GET /control/dropped,
// POST /control/faults, POST /control/reset.
import { createHash, randomUUID } from 'node:crypto';
import express from 'express';
import { env, envInt } from '../lib/config.js';
import { hmacHex, safeEqualHex } from '../lib/auth.js';
import { listen } from '../lib/http.js';
import { log } from '../lib/log.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function main(): Promise<void> {
  const component = process.env.COMPONENT ?? 'sms-sim';
  const controlToken = env('CONTROL_TOKEN');
  const app = express();
  app.use(express.json());
  app.use('/control', (req, res, next) => (req.header('x-control-token') === controlToken ? next() : void res.status(401).json({ error: 'control token required' })));
  app.get('/health', (_req, res) => res.json({ ok: true, component }));
  if (component === 'department-sim') return department(app);

  const channel = component === 'whatsapp-sim' ? 'whatsapp' : 'sms';
  const apiKey = env(channel === 'sms' ? 'VENDOR_KEY_SMS' : 'VENDOR_KEY_WHATSAPP');
  const callbackUrl = env('RECEIPT_URL', `http://notifications:8080/receipts/${channel}`);
  const defaults = () => ({ ratePerSec: envInt('VENDOR_RATE_PER_SEC', channel === 'sms' ? 100 : 400), dropRate: Number(process.env.DROP_RATE ?? (channel === 'sms' ? 0.02 : 0)), receiptDelayMs: 300, down: false, seed: 42 });
  let faults = defaults();
  type Msg = { to: string; noticeId: string; dropped: boolean; delivered: boolean };
  let byRef = new Map<string, Msg>();
  let perPair = new Map<string, number>();
  let stats = { accepted: 0, repeatedRef: 0, rejected429: 0, maxPerSecond: 0, receiptsSent: 0, receiptFailures: 0 };
  let second = 0, inSecond = 0;

  const dropped = (ref: string) => {
    const x = createHash('sha256').update(`${faults.seed}:${ref}`).digest().readUInt32BE(0) / 2 ** 32;
    return x < faults.dropRate;
  };

  async function receipt(ref: string): Promise<void> {
    await sleep(faults.receiptDelayMs);
    const body = JSON.stringify({ ref, status: 'delivered' });
    for (let i = 0; i < 6; i++) {
      const r = await fetch(callbackUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'x-vendor-signature': hmacHex(apiKey, body) }, body, signal: AbortSignal.timeout(10_000) }).catch(() => null);
      if (r?.ok) return void stats.receiptsSent++;
      await sleep(1000 * 2 ** i);
    }
    stats.receiptFailures++;
  }

  app.post('/send', (req, res) => {
    if (req.header('x-api-key') !== apiKey) return void res.status(401).json({ error: 'bad api key' });
    if (faults.down) return void res.status(503).json({ error: 'vendor unavailable' });
    const { ref, to, noticeId } = req.body as { ref: string; to: string; noticeId: string };
    const old = byRef.get(ref);
    if (old) {
      stats.repeatedRef++;
      return void res.json({ messageId: `${channel.toUpperCase()}-${ref}`, repeated: true });
    }
    const s = Number(process.hrtime.bigint() / 1_000_000_000n); // the vendor's own real-time rate limit
    if (s !== second) {
      second = s;
      inSecond = 0;
    }
    if (inSecond >= faults.ratePerSec) {
      stats.rejected429++;
      return void res.status(429).json({ error: 'rate limit' });
    }
    inSecond++;
    stats.maxPerSecond = Math.max(stats.maxPerSecond, inSecond);
    const m: Msg = { to, noticeId, dropped: dropped(ref), delivered: false };
    byRef.set(ref, m);
    stats.accepted++;
    if (!m.dropped) {
      m.delivered = true;
      const pair = `${to}|${noticeId}`;
      perPair.set(pair, (perPair.get(pair) ?? 0) + 1);
      void receipt(ref);
    }
    res.json({ messageId: `${channel.toUpperCase()}-${ref}` });
  });

  app.get('/control/state', (_req, res) => {
    const duplicates = [...perPair.values()].filter((n) => n > 1).length;
    res.json({ channel, faults, ...stats, delivered: [...byRef.values()].filter((m) => m.delivered).length, dropped: [...byRef.values()].filter((m) => m.dropped).length, phonesGivenOneNoticeTwice: duplicates });
  });
  app.get('/control/dropped', (_req, res) => res.json({ refs: [...byRef.entries()].filter(([, m]) => m.dropped).map(([r]) => r) }));
  app.post('/control/faults', (req, res) => {
    faults = { ...faults, ...(req.body as object) };
    res.json(faults);
  });
  app.post('/control/reset', (_req, res) => {
    faults = defaults();
    byRef = new Map();
    perPair = new Map();
    stats = { accepted: 0, repeatedRef: 0, rejected429: 0, maxPerSecond: 0, receiptsSent: 0, receiptFailures: 0 };
    res.json({ ok: true });
  });
  listen(app, envInt('PORT', 8080));
  log.info('vendor simulator ready', { channel, ...faults, id: randomUUID() });
}

function department(app: express.Express): void {
  let down = false;
  let downDepts = new Set<string>(); // one department's endpoint down, the others up
  let received = new Map<string, number>();
  let order: { dept: string; key: string }[] = [];
  let bodies = new Map<string, unknown>();
  let refused = 0;
  let badSignature = 0;
  app.post('/webhooks/:dept', (req, res) => {
    if (down || downDepts.has(req.params.dept)) {
      refused++;
      return void res.status(503).json({ error: 'department system down' });
    }
    const key = process.env[`DEPT_KEY_${req.params.dept}`];
    const sig = req.header('x-signature') ?? '';
    if (!key || !/^[0-9a-f]+$/.test(sig) || !safeEqualHex(sig, hmacHex(key, JSON.stringify(req.body)))) {
      badSignature++;
      return void res.status(401).json({ error: 'bad signature' });
    }
    const k = `${req.params.dept}|${req.header('x-idempotency-key')}`;
    received.set(k, (received.get(k) ?? 0) + 1);
    order.push({ dept: req.params.dept, key: String(req.header('x-idempotency-key')) });
    bodies.set(k, req.body);
    res.json({ ok: true });
  });
  app.get('/control/state', (_req, res) => res.json({ down, downDepts: [...downDepts], refused, badSignature, received: Object.fromEntries(received), order, repeats: [...received.values()].filter((n) => n > 1).length }));
  app.get('/control/received/:dept/:key', (req, res) => res.json({ body: bodies.get(`${req.params.dept}|${req.params.key}`) ?? null }));
  app.post('/control/faults', (req, res) => {
    const b = req.body as { down?: boolean; downDepts?: string[] };
    down = Boolean(b.down);
    downDepts = new Set(b.downDepts ?? []);
    res.json({ down, downDepts: [...downDepts] });
  });
  app.post('/control/reset', (_req, res) => {
    down = false;
    downDepts = new Set();
    received = new Map();
    order = [];
    bodies = new Map();
    refused = 0;
    badSignature = 0;
    res.json({ ok: true });
  });
  listen(app, envInt('PORT', 8080));
}
