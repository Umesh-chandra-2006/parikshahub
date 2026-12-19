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
import { gatewayCallbacks, gatewayOrders } from '../services/payments/schema.js';
import { feeSettledEvent, markOrder, requestRecheck, settleExamFee } from '../services/payments/fees.js';
import { queryOrder } from '../services/payments/gateway-client.js';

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
          const s = await settleExamFee(tx, order.applicantId, 'gateway', g.paymentId!, g.amountPaise!);
          await markOrder(tx, merchantOrderId, 'paid');
          if (s) await emit(tx, feeSettledEvent(s));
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
