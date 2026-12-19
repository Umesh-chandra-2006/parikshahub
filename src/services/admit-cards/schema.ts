import { sql } from 'drizzle-orm';
import { bigint, index, integer, pgTable, smallint, text, timestamp, unique, uniqueIndex, uuid, bigserial } from 'drizzle-orm/pg-core';

/** This service's copy of each candidate's current seat, from seats.allocated events. */
export const seats = pgTable('seats', {
  candidateId: uuid('candidate_id').primaryKey(),
  applicationNo: text('application_no').notNull(),
  runId: uuid('run_id').notNull(),
  publishedSeq: bigint('published_seq', { mode: 'number' }).notNull(),
  centreId: integer('centre_id').notNull(),
  centreCode: text('centre_code').notNull(),
  district: text('district').notNull(),
  shift: smallint('shift').notNull(),
  seatNo: integer('seat_no').notNull(),
});

/**
 * One row per card version. status: pending | generated | superseded.
 * At most one current (pending or generated) card per candidate: the database
 * refuses a second one, so a duplicate card cannot exist (scenario 4).
 * priority: bulk | urgent.
 */
export const cards = pgTable(
  'cards',
  {
    id: uuid('id').primaryKey(),
    candidateId: uuid('candidate_id').notNull(),
    version: integer('version').notNull(),
    status: text('status').notNull(),
    priority: text('priority').notNull(),
    reason: text('reason').notNull(),
    runId: uuid('run_id').notNull(),
    centreId: integer('centre_id').notNull(),
    centreCode: text('centre_code').notNull(),
    district: text('district').notNull(),
    shift: smallint('shift').notNull(),
    seatNo: integer('seat_no').notNull(),
    photoVersion: integer('photo_version'),
    pdfKey: text('pdf_key'),
    pdfSha256: text('pdf_sha256'),
    qrToken: text('qr_token').notNull(),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull(),
    generatedAt: timestamp('generated_at', { withTimezone: true }),
    supersededAt: timestamp('superseded_at', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    // Place in the generation queue: assigned in the order cards are requested (application order
    // in a bulk run), the order their jobs are published. "Cards ahead of yours" counts by it (scenario 6).
    queueSeq: bigserial('queue_seq', { mode: 'number' }).notNull(),
  },
  (t) => ({
    versionOnce: unique('card_version_once').on(t.candidateId, t.version),
    oneCurrent: uniqueIndex('one_current_card').on(t.candidateId).where(sql`status in ('pending', 'generated')`),
    pending: index('cards_pending').on(t.requestedAt).where(sql`status = 'pending'`),
    queue: index('cards_queue').on(t.priority, t.queueSeq).where(sql`status = 'pending'`),
  }),
);

/** One row per generation request from the controller ("release admit cards"). */
export const releases = pgTable('releases', {
  id: uuid('id').primaryKey(),
  requestedAt: timestamp('requested_at', { withTimezone: true }).notNull(),
  requestedBy: text('requested_by').notNull(),
  cards: integer('cards').notNull(),
  jobs: integer('jobs').notNull(),
});
