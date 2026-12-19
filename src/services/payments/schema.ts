import { bigserial, integer, jsonb, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';

/** One exam fee per applicant. status: pending | paid | waived */
export const fees = pgTable('fees', {
  applicantId: uuid('applicant_id').primaryKey(),
  applicationNo: text('application_no').notNull(),
  amountPaise: integer('amount_paise').notNull(),
  status: text('status').notNull(),
  method: text('method'),
  settledAt: timestamp('settled_at', { withTimezone: true }),
  version: integer('version').notNull().default(1),
});

/**
 * One gateway order per (applicant, purpose), reused on every retry: the gateway
 * can never be asked to charge the same fee under two different orders.
 * status: created | paid | failed | needs_finance
 */
export const gatewayOrders = pgTable(
  'gateway_orders',
  {
    merchantOrderId: text('merchant_order_id').primaryKey(),
    applicantId: uuid('applicant_id').notNull(),
    purpose: text('purpose').notNull(),
    amountPaise: integer('amount_paise').notNull(),
    gatewayOrderId: text('gateway_order_id'),
    status: text('status').notNull(),
    rechecks: integer('rechecks').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => ({ onePerPurpose: unique('one_order_per_purpose').on(t.applicantId, t.purpose) }),
);

/** Every callback the gateway sends, kept once per gateway event ID. */
export const gatewayCallbacks = pgTable('gateway_callbacks', {
  callbackId: text('callback_id').primaryKey(),
  merchantOrderId: text('merchant_order_id').notNull(),
  claimedStatus: text('claimed_status').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
  body: jsonb('body').notNull(),
});

/**
 * Money ledger. The unique key makes a second exam-fee entry, or a second
 * refund for one objection, impossible at the database level (invariant 1).
 */
export const ledger = pgTable(
  'ledger',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    applicantId: uuid('applicant_id').notNull(),
    kind: text('kind').notNull(),
    ref: text('ref').notNull(),
    amountPaise: integer('amount_paise').notNull(),
    externalRef: text('external_ref').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => ({ once: unique('ledger_once').on(t.kind, t.applicantId, t.ref) }),
);
