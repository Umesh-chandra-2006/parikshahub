// payment-reconciler: confirms every payment with the gateway's status query.
// Callbacks and time-outs only ask for a recheck; money moves only when the
// gateway's own record says the order is paid. If a callback claims success
// but the status query keeps disagreeing, the order goes to finance.
import { and, eq, lt, sql } from 'drizzle-orm';
import { boot } from '../lib/service.js';
import { consume } from '../lib/bus.js';
import { clock } from '../lib/clock.js';
import { makeEvent } from '../lib/envelope.js';
import { emit } from '../lib/outbox.js';
import { raiseAlert } from '../lib/alerts.js';
import { countJobAndMaybeCrash } from '../lib/crash.js';
import { log } from '../lib/log.js';
import { gatewayCallbacks, gatewayOrders, objectionFees } from '../services/payments/schema.js';
import { feeSettledEvent, markOrder, requestRecheck, settleExamFee, settleObjectionFee } from '../services/payments/fees.js';
import { queryOrder, refund } from '../services/payments/gateway-client.js';
import { ledger, refunds } from '../services/payments/schema.js';
import { inArray } from 'drizzle-orm';

const MAX_RECHECKS = 4;
const SWEEP_AFTER_MS = 15 * 60_000; // orders silent for 15 platform minutes are rechecked

export async function main(): Promise<void> {
  const { db, bus, redis } = await boot({ service: 'payments', relay: true });

  await consume(bus, {
    queue: 'payments.recheck',
    bindings: ['payment.recheck.requested'],
    prefetch: 10,
    handler: async (e) => {
      const { merchantOrderId } = e.payload as { merchantOrderId: string };
      await countJobAndMaybeCrash(redis, 'payment-reconciler');
      const [order] = await db.select().from(gatewayOrders).where(eq(gatewayOrders.merchantOrderId, merchantOrderId));
      if (!order || order.status === 'paid' || order.status === 'needs_finance') return; // nothing left to decide

      const g = await queryOrder(merchantOrderId); // throws if the gateway is down: retried with back-off

      if (g.status === 'paid') {
        if (g.amountPaise !== order.amountPaise) {
          await toFinance(merchantOrderId, `amount mismatch: gateway ${g.amountPaise}, expected ${order.amountPaise}`);
          return;
        }
        await db.transaction(async (tx) => {
          if (order.purpose.startsWith('objection:')) {
            await settleObjectionFee(tx, order.purpose.slice('objection:'.length), g.paymentId!, g.amountPaise!);
          } else {
            const s = await settleExamFee(tx, order.applicantId, 'gateway', g.paymentId!, g.amountPaise!);
            if (s) await emit(tx, feeSettledEvent(s));
          }
          await markOrder(tx, merchantOrderId, 'paid');
        });
        log.info('payment confirmed by status query', { merchantOrderId });
        return;
      }

      // The gateway does not (yet) say paid. Did any callback claim it was?
      const [claim] = await db
        .select()
        .from(gatewayCallbacks)
        .where(and(eq(gatewayCallbacks.merchantOrderId, merchantOrderId), eq(gatewayCallbacks.claimedStatus, 'success')));
      const [updated] = await db
        .update(gatewayOrders)
        .set({ rechecks: sql`${gatewayOrders.rechecks} + 1` })
        .where(eq(gatewayOrders.merchantOrderId, merchantOrderId))
        .returning();

      if (g.status === 'failed' && !claim) {
        await db.transaction((tx) => markOrder(tx, merchantOrderId, 'failed'));
        return;
      }
      if (updated.rechecks >= MAX_RECHECKS) {
        if (claim) await toFinance(merchantOrderId, `callback said success, status query says ${g.status}`);
        return; // no claim: the sweep looks again later
      }
      throw new Error(`gateway says ${g.status}; recheck later`); // back-off retry
    },
  });

  // Refunds for upheld objections. Each is asked of the gateway with the same
  // reference until it answers; the refund row moves to done once and the ledger
  // row is unique per objection, so a repeated instruction or a retry refunds nothing more.
  await consume(bus, {
    queue: 'payments.refunds',
    bindings: ['refund.requested'],
    prefetch: 2,
    handler: async (e) => {
      const { objectionIds } = e.payload as { objectionIds: string[] };
      const todo = await db.select().from(refunds).where(and(inArray(refunds.objectionId, objectionIds), eq(refunds.status, 'requested')));
      const pay = new Map<string, string>();
      for (const r of todo) {
        if (!pay.has(r.groupId)) {
          const [f] = await db.select().from(objectionFees).where(eq(objectionFees.groupId, r.groupId));
          if (!f?.paymentId) throw new Error(`objection fee ${r.groupId} has no payment yet`);
          pay.set(r.groupId, f.paymentId);
        }
      }
      // Every refund in the message is attempted (10 at a time); one that fails does not hold up the
      // others. If any failed, the message is retried with back-off and only those still requested
      // are sent again, under the same gateway reference.
      const failed: string[] = [];
      const one = async (r: (typeof todo)[number]) => {
        await db.update(refunds).set({ attempts: sql`${refunds.attempts} + 1` }).where(eq(refunds.objectionId, r.objectionId));
        const g = await refund({ refundId: `RF-${r.objectionId}`, paymentId: pay.get(r.groupId)!, amountPaise: r.amountPaise, reason: `objection:${r.objectionId}` });
        await db.transaction(async (tx) => {
          const [u] = await tx.update(refunds).set({ status: 'done', gatewayRefundId: g.refundId, doneAt: clock.now() }).where(and(eq(refunds.objectionId, r.objectionId), eq(refunds.status, 'requested'))).returning();
          if (!u) return;
          await tx.insert(ledger).values({ applicantId: r.applicantId, kind: 'objection_refund', ref: r.objectionId, amountPaise: -r.amountPaise, externalRef: g.refundId, createdAt: clock.now() }).onConflictDoNothing();
          await emit(tx, makeEvent('objection.refunded', 1, r.objectionId, 1, { objectionId: r.objectionId, applicantId: r.applicantId, amountPaise: r.amountPaise }));
        });
      };
      for (let i = 0; i < todo.length; i += 10) {
        const part = todo.slice(i, i + 10);
        const out = await Promise.allSettled(part.map(one));
        out.forEach((o, k) => { if (o.status === 'rejected') failed.push(`${part[k].objectionId}: ${String(o.reason).slice(0, 120)}`); });
      }
      if (failed.length) throw new Error(`${failed.length} of ${todo.length} refunds not confirmed yet (first: ${failed[0]})`);
    },
  });

  async function toFinance(merchantOrderId: string, reason: string): Promise<void> {
    await db.transaction(async (tx) => {
      await markOrder(tx, merchantOrderId, 'needs_finance');
      await emit(tx, makeEvent('payment.mismatch.flagged', 1, merchantOrderId, 0, { merchantOrderId, reason }));
    });
    await raiseAlert('payment-mismatch', { merchantOrderId, reason });
  }

  // Sweep: orders nobody has heard about for a while get a recheck.
  setInterval(() => {
    void (async () => {
      const cutoff = new Date((await clock.freshNowMs()) - SWEEP_AFTER_MS);
      const stale = await db
        .select({ id: gatewayOrders.merchantOrderId })
        .from(gatewayOrders)
        .where(and(eq(gatewayOrders.status, 'created'), lt(gatewayOrders.createdAt, cutoff), lt(gatewayOrders.rechecks, 20)))
        .limit(500);
      if (stale.length === 0) return;
      await db.transaction(async (tx) => {
        for (const s of stale) {
          await requestRecheck(tx, s.id, 'sweep');
          await tx
            .update(gatewayOrders)
            .set({ rechecks: sql`${gatewayOrders.rechecks} + 1` })
            .where(eq(gatewayOrders.merchantOrderId, s.id));
        }
      });
    })().catch((err) => log.error('sweep failed', { err: String(err) }));
  }, 10_000).unref();
}
