// Notifications: who can be told, what to tell them, and every delivery attempt.
import { sql } from 'drizzle-orm';
import { bigserial, index, integer, jsonb, pgTable, smallint, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';

/** Everyone who applied (from application events). Phone numbers stay in applications. */
export const recipients = pgTable('recipients', {
  candidateId: uuid('candidate_id').primaryKey(),
  applicationNo: text('application_no').notNull(),
});

/** One notice to many people. key makes creating it idempotent. priority: urgent | bulk */
export const notices = pgTable('notices', {
  id: uuid('id').primaryKey(),
  key: text('key').notNull().unique(),
  kind: text('kind').notNull(),
  text: text('text').notNull(),
  priority: text('priority').notNull(),
  recipients: integer('recipients').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
});

/**
 * One row per (notice, candidate, channel): the database refuses a second
 * delivery on the same channel (invariant 9). The table is also the queue the
 * channel workers pull from at their vendor's rate, urgent first.
 * channel: sms | whatsapp. status: queued | sending | sent | delivered | no_receipt
 */
export const deliveries = pgTable(
  'deliveries',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    noticeId: uuid('notice_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    channel: text('channel').notNull(),
    prio: smallint('prio').notNull(),
    status: text('status').notNull(),
    attempts: integer('attempts').notNull().default(0),
    providerId: text('provider_id'),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    receiptAt: timestamp('receipt_at', { withTimezone: true }),
    lateReceipts: integer('late_receipts').notNull().default(0),
  },
  (t) => ({
    oncePerChannel: unique('one_delivery_per_channel').on(t.noticeId, t.candidateId, t.channel),
    queue: index('deliveries_queue').on(t.channel, t.prio, t.id).where(sql`status = 'queued'`),
    waiting: index('deliveries_waiting').on(t.channel, t.sentAt).where(sql`status = 'sent'`),
  }),
);

/** Department webhooks: one per (department, key), retried with back-off until acknowledged. */
export const webhooks = pgTable(
  'webhooks',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    departmentId: text('department_id').notNull(),
    key: text('key').notNull(),
    body: jsonb('body').notNull(),
    status: text('status').notNull(),
    attempts: integer('attempts').notNull().default(0),
    nextAt: timestamp('next_at', { withTimezone: true }).notNull(),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  },
  (t) => ({ once: unique('one_webhook_per_key').on(t.departmentId, t.key) }),
);
