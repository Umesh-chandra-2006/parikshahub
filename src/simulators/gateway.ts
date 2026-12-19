// Payment gateway simulator. Behaves like a real gateway: our merchant order
// ID is its idempotency key, an order can be charged only once, and callbacks
// are signed and retried until delivered. Fault switches make it time out,
// repeat callbacks and deliver them late (late = on the platform clock).
//
// State is in memory: it is a stand-in for an external system.
import express from 'express';
import { listen } from '../lib/http.js';
import { randomUUID } from 'node:crypto';
import { env, envInt } from '../lib/config.js';
import { clock, startClock } from '../lib/clock.js';
import { hmacHex } from '../lib/auth.js';
import { log } from '../lib/log.js';

type Order = {
  gatewayOrderId: string;
  merchantOrderId: string;
  customerRef: string;
  amountPaise: number;
  status: 'created' | 'paid' | 'failed';
  paymentId?: string;
  createAttempts: number;
  payAttempts: number;
};
type Charge = { customerRef: string; merchantOrderId: string; amountPaise: number; paymentId: string; atMs: number };
type PendingCallback = { dueAtMs: number; body: Record<string, unknown>; attempts: number };

type Faults = {
  createTimeoutFirstAttempt: boolean; // first create call per order: order is made, reply comes too late
  payTimeoutFirstAttempt: boolean; // first pay per order: charged, reply comes too late
  callbackDelaysMs: number[]; // one callback per entry, delays on the platform clock
  distinctCallbackIds: boolean; // false: repeats share one callback ID (a true duplicate)
  statusDown: boolean; // status query returns 503
  hangMs: number; // how long a "timeout" reply is held
  refundTimeoutFirstAttempt: boolean; // first refund call per reference: refunded, reply comes too late
};
const DEFAULT_FAULTS: Faults = {
  createTimeoutFirstAttempt: false,
  payTimeoutFirstAttempt: false,
  callbackDelaysMs: [0],
  distinctCallbackIds: false,
  statusDown: false,
  hangMs: 5000,
  refundTimeoutFirstAttempt: false,
};

export async function main(): Promise<void> {
  await startClock(env('REDIS_URL'));
  const controlToken = env('CONTROL_TOKEN');
  const webhookKey = env('GATEWAY_WEBHOOK_KEY');
  const callbackUrl = env('CALLBACK_URL');

  let faults: Faults = { ...DEFAULT_FAULTS };
  const byGatewayId = new Map<string, Order>();
  const byMerchantId = new Map<string, Order>();
  let charges: Charge[] = [];
  let pending: PendingCallback[] = [];
  let delivered = 0;

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const app = express();
  app.use(express.json());

  app.post('/orders', async (req, res) => {
    const { merchantOrderId, customerRef, amountPaise } = req.body as Order;
    let o = byMerchantId.get(merchantOrderId);
    if (!o) {
      o = { gatewayOrderId: `GW-${randomUUID()}`, merchantOrderId, customerRef, amountPaise, status: 'created', createAttempts: 0, payAttempts: 0 };
      byMerchantId.set(merchantOrderId, o);
      byGatewayId.set(o.gatewayOrderId, o);
    }
    o.createAttempts++;
    if (faults.createTimeoutFirstAttempt && o.createAttempts === 1) await sleep(faults.hangMs);
    res.json({ gatewayOrderId: o.gatewayOrderId, status: o.status });
  });

  app.get('/orders/by-merchant/:id', (req, res) => {
    if (faults.statusDown) return res.status(503).json({ error: 'unavailable' });
    const o = byMerchantId.get(req.params.id);
    if (!o) return res.status(404).json({ status: 'not_found' });
    res.json({ status: o.status, gatewayOrderId: o.gatewayOrderId, paymentId: o.paymentId, amountPaise: o.amountPaise });
  });

  app.get('/checkout/:gid', (req, res) => {
    const o = byGatewayId.get(req.params.gid);
    if (!o) return res.status(404).send('unknown order');
    res.type('html').send(`<h1>Demo gateway</h1><p>Order ${o.merchantOrderId}: ₹${o.amountPaise / 100}, ${o.status}</p>
      <form method="post" action="/checkout/${o.gatewayOrderId}/pay"><button>Pay</button></form>`);
  });

  // The candidate pays at the gateway. An order is charged at most once.
  app.post('/checkout/:gid/pay', async (req, res) => {
    const o = byGatewayId.get(req.params.gid);
    if (!o) return res.status(404).json({ error: 'unknown order' });
    o.payAttempts++;
    if (o.status === 'paid') return res.status(409).json({ error: 'order already paid', paymentId: o.paymentId });
    o.status = 'paid';
    o.paymentId = `PAY-${randomUUID()}`;
    charges.push({ customerRef: o.customerRef, merchantOrderId: o.merchantOrderId, amountPaise: o.amountPaise, paymentId: o.paymentId, atMs: clock.nowMs() });
    const sharedId = `CB-${randomUUID()}`;
    for (const delay of faults.callbackDelaysMs) {
      pending.push({
        dueAtMs: clock.nowMs() + delay,
        attempts: 0,
        body: {
          callbackId: faults.distinctCallbackIds ? `CB-${randomUUID()}` : sharedId,
          merchantOrderId: o.merchantOrderId,
          gatewayOrderId: o.gatewayOrderId,
          paymentId: o.paymentId,
          amountPaise: o.amountPaise,
          status: 'success',
        },
      });
    }
    if (faults.payTimeoutFirstAttempt && o.payAttempts === 1) await sleep(faults.hangMs);
    res.json({ status: 'paid', paymentId: o.paymentId });
  });

  // Refunds. The refund reference is the idempotency key: asking again returns the
  // same refund and moves no money. Money moved per objection is counted separately,
  // so two different references for one objection would show as a double refund.
  type Refund = { refundId: string; paymentId: string; amountPaise: number; reason: string; calls: number };
  let refunds = new Map<string, Refund>();
  app.post('/refunds', async (req, res) => {
    const { refundId, paymentId, amountPaise, reason } = req.body as Refund;
    const paid = charges.find((c) => c.paymentId === paymentId);
    if (!paid) return void res.status(404).json({ error: 'unknown payment' });
    let r = refunds.get(refundId);
    if (!r) {
      const already = [...refunds.values()].filter((x) => x.paymentId === paymentId).reduce((t, x) => t + x.amountPaise, 0);
      if (already + amountPaise > paid.amountPaise) return void res.status(409).json({ error: 'refunds would exceed the payment' });
      r = { refundId, paymentId, amountPaise, reason, calls: 0 };
      refunds.set(refundId, r);
    }
    r.calls++;
    if (faults.refundTimeoutFirstAttempt && r.calls === 1) await sleep(faults.hangMs);
    res.json({ refundId, status: 'refunded', amountPaise: r.amountPaise });
  });

  // Delivers due callbacks; keeps retrying any that fail, like a real gateway.
  let busy = false;
  setInterval(() => {
    if (busy) return;
    busy = true;
    void (async () => {
      const now = clock.nowMs();
      const due = pending.filter((p) => p.dueAtMs <= now);
      for (const p of due) {
        const raw = JSON.stringify(p.body);
        try {
          const r = await fetch(callbackUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-gateway-signature': hmacHex(webhookKey, raw) },
            body: raw,
            signal: AbortSignal.timeout(3000),
          });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          pending = pending.filter((x) => x !== p);
          delivered++;
        } catch (e) {
          p.attempts++;
          p.dueAtMs = now + Math.min(60_000, 1000 * 2 ** p.attempts);
          log.warn('callback delivery failed, will retry', { err: String(e) });
        }
      }
    })().finally(() => (busy = false));
  }, 200);

  // Control endpoints, protected by the control token.
  const control = express.Router();
  control.use((req, res, next) => (req.header('x-control-token') === controlToken ? next() : res.status(403).end()));
  control.post('/faults', (req, res) => {
    faults = { ...DEFAULT_FAULTS, ...(req.body as Partial<Faults>) };
    res.json(faults);
  });
  control.get('/state', (req, res) => {
    const ref = req.query.customerRef as string | undefined;
    const list = ref ? charges.filter((c) => c.customerRef === ref) : charges;
    const perCustomer = new Map<string, number>();
    // The exam fee: one per applicant. Objection fees are separate orders of their own.
    for (const c of charges) if (c.merchantOrderId.startsWith('FEE-')) perCustomer.set(c.customerRef, (perCustomer.get(c.customerRef) ?? 0) + 1);
    const perOrder = new Map<string, number>();
    for (const c of charges) perOrder.set(c.merchantOrderId, (perOrder.get(c.merchantOrderId) ?? 0) + 1);
    const perReason = new Map<string, number>();
    for (const r of refunds.values()) perReason.set(r.reason, (perReason.get(r.reason) ?? 0) + 1);
    res.json({
      faults,
      orders: byMerchantId.size,
      charges: list,
      customersChargedTwice: [...perCustomer.values()].filter((n) => n > 1).length,
      ordersChargedTwice: [...perOrder.values()].filter((n) => n > 1).length,
      refunds: refunds.size,
      refundedPaise: [...refunds.values()].reduce((t, r) => t + r.amountPaise, 0),
      refundCalls: [...refunds.values()].reduce((t, r) => t + r.calls, 0),
      objectionsRefundedTwice: [...perReason.values()].filter((n) => n > 1).length,
      pendingCallbacks: pending.length,
      deliveredCallbacks: delivered,
    });
  });
  control.post('/reset', (_req, res) => {
    faults = { ...DEFAULT_FAULTS };
    byGatewayId.clear();
    byMerchantId.clear();
    charges = [];
    refunds = new Map();
    pending = [];
    delivered = 0;
    res.json({ ok: true });
  });
  app.use('/control', control);
  app.get('/health', (_req, res) => res.json({ ok: true }));

  listen(app, envInt('PORT', 8080));
}
