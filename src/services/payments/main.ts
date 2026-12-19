// Payments service: fees, gateway orders, callbacks and the money ledger.
// The gateway callback never settles money by itself: it asks the
// payment-reconciler worker to confirm with the gateway's status query.
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { boot } from '../../lib/service.js';
import { env, envInt } from '../../lib/config.js';
import { consume } from '../../lib/bus.js';
import { finishApp, h, HttpError, listen, makeApp, requireRole } from '../../lib/http.js';
import { clock } from '../../lib/clock.js';
import { makeEvent } from '../../lib/envelope.js';
import { emit, firstTime } from '../../lib/outbox.js';
import { addAdminRoutes } from '../../lib/admin.js';
import { hmacHex, safeEqualHex } from '../../lib/auth.js';
import { log } from '../../lib/log.js';
import { fees, gatewayCallbacks, gatewayOrders, ledger, objectionFees, refunds } from './schema.js';
import { ensureFee, feeSettledEvent, requestRecheck, settleExamFee, type Settled } from './fees.js';
import { createOrder } from './gateway-client.js';

const OBJECTION_FEE_PAISE = 10_000; // 100 per question

type Candidate = { candidateId: string; applicationNo: string; feeWaiver: boolean };

export async function main(): Promise<void> {
  const { db, bus } = await boot({ service: 'payments', relay: true });
  const webhookKey = env('GATEWAY_WEBHOOK_KEY');
  const gatewayPublicUrl = env('GATEWAY_PUBLIC_URL', env('GATEWAY_URL'));

  // A fee row appears for every application. Handles one or a batch.
  await consume(bus, {
    queue: 'payments.applications',
    bindings: ['application.submitted', 'applications.imported'],
    prefetch: 4,
    handler: async (e) => {
      const list: Candidate[] =
        e.type === 'applications.imported'
          ? (e.payload as { candidates: Candidate[] }).candidates
          : [e.payload as Candidate];
      await db.transaction(async (tx) => {
        if (!(await firstTime(tx, 'payments.applications', e.eventId))) return;
        const settled: Settled[] = [];
        for (const c of list) {
          const s = await ensureFee(tx, c);
          if (s) settled.push(s);
        }
        if (e.type === 'application.submitted') {
          for (const s of settled) await emit(tx, feeSettledEvent(s));
        } else if (settled.length > 0) {
          await emit(tx, makeEvent('fees.settled', 1, e.aggregateId, 1, { applicants: settled }));
        }
      });
    },
  });

  // Objections: a fee to collect when filed; one refund per objection when upheld.
  await consume(bus, {
    queue: 'payments.objections',
    bindings: ['objections.filed', 'objections.upheld'],
    prefetch: 4,
    handler: async (e) => {
      const p = e.payload as any;
      await db.transaction(async (tx) => {
        if (!(await firstTime(tx, 'payments.objections', e.eventId))) return;
        if (e.type === 'objections.filed') {
          await tx.insert(objectionFees).values({ groupId: p.groupId, applicantId: p.candidateId, amountPaise: p.amountPaise, objectionIds: p.objectionIds, status: 'pending' }).onConflictDoNothing();
          return;
        }
        // Upheld: 100 back per objection. A refund row per objection, created once however often this arrives.
        const list = p.objections as { objectionId: string; candidateId: string; groupId: string }[];
        if (list.length === 0) return;
        const fresh = await tx
          .insert(refunds)
          .values(list.map((o) => ({ objectionId: o.objectionId, applicantId: o.candidateId, groupId: o.groupId, amountPaise: OBJECTION_FEE_PAISE, status: 'requested', requestedAt: clock.now() })))
          .onConflictDoNothing()
          .returning({ id: refunds.objectionId });
        // Also ask again for refunds not yet done (an operator's resend is a retry, never a second refund).
        const pending = await tx.select({ id: refunds.objectionId }).from(refunds).where(and(sql`${refunds.objectionId} = any(${`{${list.map((o) => o.objectionId).join(',')}}`}::uuid[])`, eq(refunds.status, 'requested')));
        const ids = [...new Set([...fresh, ...pending].map((r) => r.id))];
        for (let i = 0; i < ids.length; i += 100) await emit(tx, makeEvent('refund.requested', 1, e.aggregateId, 1, { objectionIds: ids.slice(i, i + 100) }));
      });
    },
  });

  const app = makeApp();

  app.get(
    '/fees/objections/me',
    requireRole('candidate'),
    h(async (req, res) => {
      const me = req.principal!.candidateId!;
      res.json({
        fees: await db.select({ groupId: objectionFees.groupId, amountPaise: objectionFees.amountPaise, status: objectionFees.status }).from(objectionFees).where(eq(objectionFees.applicantId, me)),
        refunds: await db.select({ objectionId: refunds.objectionId, amountPaise: refunds.amountPaise, status: refunds.status }).from(refunds).where(eq(refunds.applicantId, me)),
      });
    }),
  );

  // Pay the fee for one filing of objections: one gateway order, reused on every retry.
  app.post(
    '/fees/objections/:groupId/pay',
    requireRole('candidate'),
    h(async (req, res) => {
      const groupId = z.string().uuid().parse(req.params.groupId);
      const [f] = await db.select().from(objectionFees).where(eq(objectionFees.groupId, groupId));
      if (!f) throw new HttpError(409, 'the objection is still being registered, try again shortly');
      if (f.applicantId !== req.principal!.candidateId) throw new HttpError(403, 'not your objection');
      if (f.status !== 'pending') return res.json({ status: f.status });
      const merchantOrderId = `OBJ-${groupId}`;
      await db.insert(gatewayOrders).values({ merchantOrderId, applicantId: f.applicantId, purpose: `objection:${groupId}`, amountPaise: f.amountPaise, status: 'created', createdAt: clock.now() }).onConflictDoNothing();
      const [order] = await db.select().from(gatewayOrders).where(eq(gatewayOrders.merchantOrderId, merchantOrderId));
      if (order.status === 'paid') return res.json({ status: 'paid' });
      try {
        const g = await createOrder({ merchantOrderId, customerRef: f.applicantId, amountPaise: order.amountPaise });
        await db.update(gatewayOrders).set({ gatewayOrderId: g.gatewayOrderId }).where(eq(gatewayOrders.merchantOrderId, merchantOrderId));
        res.json({ status: 'awaiting_payment', merchantOrderId, gatewayOrderId: g.gatewayOrderId, checkoutUrl: `${gatewayPublicUrl}/checkout/${g.gatewayOrderId}` });
      } catch (e) {
        log.warn('gateway create order failed', { merchantOrderId, err: String(e) });
        await db.transaction((tx) => requestRecheck(tx, merchantOrderId, 'create-timeout'));
        res.status(202).json({ status: 'pending_confirmation', merchantOrderId });
      }
    }),
  );

  app.get(
    '/fees/me',
    requireRole('candidate'),
    h(async (req, res) => {
      const [fee] = await db.select().from(fees).where(eq(fees.applicantId, req.principal!.candidateId!));
      if (!fee) throw new HttpError(404, 'no fee yet: the application is still being registered');
      res.json({ status: fee.status, amountPaise: fee.amountPaise, method: fee.method });
    }),
  );

  // Pay the exam fee. Safe to call any number of times: it always reuses the one order.
  app.post(
    '/fees/pay',
    requireRole('candidate'),
    h(async (req, res) => {
      const applicantId = req.principal!.candidateId!;
      const [fee] = await db.select().from(fees).where(eq(fees.applicantId, applicantId));
      if (!fee) throw new HttpError(409, 'application is still being registered, try again shortly');
      if (fee.status !== 'pending') return res.json({ status: fee.status });

      const merchantOrderId = `FEE-${applicantId}`;
      await db
        .insert(gatewayOrders)
        .values({
          merchantOrderId,
          applicantId,
          purpose: 'exam_fee',
          amountPaise: fee.amountPaise,
          status: 'created',
          createdAt: clock.now(),
        })
        .onConflictDoNothing();
      const [order] = await db.select().from(gatewayOrders).where(eq(gatewayOrders.merchantOrderId, merchantOrderId));
      if (order.status === 'paid') return res.json({ status: 'paid' });
      if (order.status === 'needs_finance') throw new HttpError(409, 'payment is under review by finance');

      try {
        const g = await createOrder({ merchantOrderId, customerRef: applicantId, amountPaise: order.amountPaise });
        await db
          .update(gatewayOrders)
          .set({ gatewayOrderId: g.gatewayOrderId })
          .where(eq(gatewayOrders.merchantOrderId, merchantOrderId));
        res.json({
          status: 'awaiting_payment',
          merchantOrderId,
          gatewayOrderId: g.gatewayOrderId,
          checkoutUrl: `${gatewayPublicUrl}/checkout/${g.gatewayOrderId}`,
        });
      } catch (e) {
        // Timeout or gateway error: we do not know what the gateway did.
        // Ask the reconciler to find out; the candidate can safely retry.
        log.warn('gateway create order failed', { merchantOrderId, err: String(e) });
        await db.transaction((tx) => requestRecheck(tx, merchantOrderId, 'create-timeout'));
        res.status(202).json({ status: 'pending_confirmation', merchantOrderId });
      }
    }),
  );

  // Gateway callback: verify, store once, ask for a status-query recheck.
  app.post(
    '/gateway/callback',
    h(async (req, res) => {
      const sig = req.header('x-gateway-signature') ?? '';
      const expected = hmacHex(webhookKey, JSON.stringify(req.body));
      if (!/^[0-9a-f]+$/.test(sig) || !safeEqualHex(sig, expected)) throw new HttpError(401, 'bad signature');
      const body = z
        .object({ callbackId: z.string(), merchantOrderId: z.string(), status: z.string() })
        .passthrough()
        .parse(req.body);
      await db.transaction(async (tx) => {
        const rows = await tx
          .insert(gatewayCallbacks)
          .values({
            callbackId: body.callbackId,
            merchantOrderId: body.merchantOrderId,
            claimedStatus: body.status,
            receivedAt: clock.now(),
            body: req.body,
          })
          .onConflictDoNothing()
          .returning();
        // Every distinct callback triggers a recheck; a repeat of the same callback does not.
        if (rows.length === 1) await requestRecheck(tx, body.merchantOrderId, `callback:${body.status}`);
      });
      res.json({ ok: true });
    }),
  );

  // Offline (bank challan) settlements, imported by finance. Used for demo and scale data.
  app.post(
    '/admin/fees/offline',
    requireRole('finance', 'reviewer'),
    h(async (req, res) => {
      const items = z
        .array(z.object({ applicantId: z.string().uuid(), applicationNo: z.string(), challanRef: z.string() }))
        .max(5000)
        .parse(req.body.settlements);
      const settled = await db.transaction(async (tx) => {
        const out: Settled[] = [];
        for (const it of items) {
          await ensureFee(tx, { candidateId: it.applicantId, applicationNo: it.applicationNo, feeWaiver: false });
          // Never settle offline if an online order exists: that money path is the gateway's.
          const [order] = await tx.select().from(gatewayOrders).where(eq(gatewayOrders.applicantId, it.applicantId));
          if (order) continue;
          const s = await settleExamFee(tx, it.applicantId, 'challan', it.challanRef, 50_000);
          if (s) out.push(s);
        }
        if (out.length > 0) await emit(tx, makeEvent('fees.settled', 1, out[0].applicantId, 1, { applicants: out }));
        return out;
      });
      res.json({ settled: settled.length });
    }),
  );

  // Everything payments knows about one applicant's fee, for finance and the runner.
  app.get(
    '/admin/fees/:applicantId',
    requireRole('finance', 'reviewer'),
    h(async (req, res) => {
      const id = z.string().uuid().parse(req.params.applicantId);
      const [fee] = await db.select().from(fees).where(eq(fees.applicantId, id));
      const orders = await db.select().from(gatewayOrders).where(eq(gatewayOrders.applicantId, id));
      const entries = await db.select().from(ledger).where(and(eq(ledger.applicantId, id), eq(ledger.kind, 'exam_fee')));
      const callbacks = orders.length
        ? await db.select().from(gatewayCallbacks).where(eq(gatewayCallbacks.merchantOrderId, orders[0].merchantOrderId))
        : [];
      const ev = await db.execute(
        sql`select count(*)::int as n from outbox where type = 'fee.settled' and envelope->>'aggregateId' = ${id}`,
      );
      res.json({ fee, orders, ledger: entries, callbacks: callbacks.length, feeSettledEvents: (ev.rows[0] as { n: number }).n });
    }),
  );

  // Invariant 1, checked over this service's whole database.
  app.get(
    '/admin/invariants',
    requireRole('reviewer'),
    h(async (_req, res) => {
      const q = async (s: ReturnType<typeof sql>) => ((await db.execute(s)).rows[0] as { n: number }).n;
      const checks = {
        applicantsWithTwoFeeEntries: await q(sql`select count(*)::int as n from (
          select applicant_id from ledger where kind = 'exam_fee' group by applicant_id having count(*) > 1) x`),
        objectionsRefundedTwice: await q(sql`select count(*)::int as n from (
          select ref from ledger where kind = 'objection_refund' group by applicant_id, ref having count(*) > 1) x`),
        applicantsWithTwoOrders: await q(sql`select count(*)::int as n from (
          select applicant_id from gateway_orders where purpose = 'exam_fee' group by applicant_id having count(*) > 1) x`),
        paidWithoutLedgerEntry: await q(sql`select count(*)::int as n from fees f where f.status = 'paid'
          and not exists (select 1 from ledger l where l.applicant_id = f.applicant_id and l.kind = 'exam_fee')`),
        ledgerEntryWithoutPaidFee: await q(sql`select count(*)::int as n from ledger l where l.kind = 'exam_fee'
          and not exists (select 1 from fees f where f.applicant_id = l.applicant_id and f.status = 'paid')`),
        feeSettledAnnouncedTwice: await q(sql`select count(*)::int as n from (
          select envelope->>'aggregateId' from outbox where type = 'fee.settled'
          group by envelope->>'aggregateId' having count(*) > 1) x`),
        objectionFeePaidWithoutLedger: await q(sql`select count(*)::int as n from objection_fees f where f.status = 'paid'
          and not exists (select 1 from ledger l where l.kind = 'objection_fee' and l.ref = f.group_id::text)`),
        refundDoneWithoutLedger: await q(sql`select count(*)::int as n from refunds r where r.status = 'done'
          and not exists (select 1 from ledger l where l.kind = 'objection_refund' and l.ref = r.objection_id::text)`),
        refundLedgerWithoutRefund: await q(sql`select count(*)::int as n from ledger l where l.kind = 'objection_refund'
          and not exists (select 1 from refunds r where r.objection_id::text = l.ref and r.status = 'done')`),
      };
      res.json({ invariant: 1, ok: Object.values(checks).every((n) => n === 0), checks });
    }),
  );

  app.get(
    '/admin/objections/stats',
    requireRole('finance', 'reviewer'),
    h(async (_req, res) => {
      const r = await db.execute(sql`select
        (select count(*)::int from objection_fees) as filings,
        (select count(*)::int from objection_fees where status = 'paid') as "filingsPaid",
        (select coalesce(sum(amount_paise), 0)::int from objection_fees where status = 'paid') as "feesPaise",
        (select count(*)::int from refunds) as refunds,
        (select count(*)::int from refunds where status = 'done') as "refundsDone",
        (select coalesce(sum(attempts), 0)::int from refunds) as "refundAttempts",
        (select count(*)::int from ledger where kind = 'objection_refund') as "refundLedgerEntries",
        (select coalesce(-sum(amount_paise), 0)::int from ledger where kind = 'objection_refund') as "refundedPaise"`);
      res.json(r.rows[0]);
    }),
  );

  addAdminRoutes(app, db);
  finishApp(app);
  listen(app, envInt('PORT', 8080));
}
