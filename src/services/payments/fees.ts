// Fee rules shared by the payments API and the payment-reconciler worker.
import { and, eq, sql } from 'drizzle-orm';
import type { Tx } from '../../lib/db.js';
import { clock } from '../../lib/clock.js';
import { makeEvent, type Envelope } from '../../lib/envelope.js';
import { emit } from '../../lib/outbox.js';
import { fees, gatewayOrders, ledger, objectionFees } from './schema.js';

export const EXAM_FEE_PAISE = 50_000; // ₹500

export type Settled = { applicantId: string; applicationNo: string; method: string; amountPaise: number };

/** Creates the fee row for an applicant if it does not exist. Waived fees settle at once. */
export async function ensureFee(
  tx: Tx,
  c: { candidateId: string; applicationNo: string; feeWaiver: boolean },
): Promise<Settled | null> {
  const now = clock.now();
  const rows = await tx
    .insert(fees)
    .values({
      applicantId: c.candidateId,
      applicationNo: c.applicationNo,
      amountPaise: c.feeWaiver ? 0 : EXAM_FEE_PAISE,
      status: c.feeWaiver ? 'waived' : 'pending',
      method: c.feeWaiver ? 'waiver' : null,
      settledAt: c.feeWaiver ? now : null,
    })
    .onConflictDoNothing()
    .returning();
  if (rows.length === 1 && c.feeWaiver) {
    return { applicantId: c.candidateId, applicationNo: c.applicationNo, method: 'waiver', amountPaise: 0 };
  }
  return null;
}

/**
 * Settles an exam fee exactly once. The conditional update (only from
 * "pending") and the unique ledger key both stop a second settlement, so
 * a duplicate or late confirmation changes nothing.
 */
export async function settleExamFee(
  tx: Tx,
  applicantId: string,
  method: 'gateway' | 'challan',
  externalRef: string,
  amountPaise: number,
): Promise<Settled | null> {
  const now = clock.now();
  const updated = await tx
    .update(fees)
    .set({ status: 'paid', method, settledAt: now, version: sql`${fees.version} + 1` })
    .where(and(eq(fees.applicantId, applicantId), eq(fees.status, 'pending')))
    .returning();
  if (updated.length === 0) return null;
  await tx
    .insert(ledger)
    .values({ applicantId, kind: 'exam_fee', ref: 'exam_fee', amountPaise, externalRef, createdAt: now })
    .onConflictDoNothing();
  return { applicantId, applicationNo: updated[0].applicationNo, method, amountPaise };
}

export function feeSettledEvent(s: Settled): Envelope {
  return makeEvent('fee.settled', 1, s.applicantId, 2, s);
}

export async function markOrder(tx: Tx, merchantOrderId: string, status: string): Promise<void> {
  await tx.update(gatewayOrders).set({ status }).where(eq(gatewayOrders.merchantOrderId, merchantOrderId));
}

export async function requestRecheck(tx: Tx, merchantOrderId: string, reason: string): Promise<void> {
  await emit(tx, makeEvent('payment.recheck.requested', 1, merchantOrderId, 0, { merchantOrderId, reason }));
}

/** Settles an objection fee exactly once (same guards as the exam fee) and announces it. */
export async function settleObjectionFee(tx: Tx, groupId: string, paymentId: string, amountPaise: number): Promise<boolean> {
  const now = clock.now();
  const [u] = await tx
    .update(objectionFees)
    .set({ status: 'paid', paymentId, paidAt: now })
    .where(and(eq(objectionFees.groupId, groupId), eq(objectionFees.status, 'pending')))
    .returning();
  if (!u) return false;
  await tx.insert(ledger).values({ applicantId: u.applicantId, kind: 'objection_fee', ref: groupId, amountPaise, externalRef: paymentId, createdAt: now }).onConflictDoNothing();
  await emit(tx, makeEvent('objection.fee.settled', 1, groupId, 1, { groupId, applicantId: u.applicantId, amountPaise }));
  return true;
}
