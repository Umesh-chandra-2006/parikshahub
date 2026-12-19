import { sql } from 'drizzle-orm';
import { index, integer, pgTable, primaryKey, smallint, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';

/** A hub's batch of sheets, created by the hub before it uploads. status: open | complete */
export const batches = pgTable(
  'batches',
  {
    hubId: text('hub_id').notNull(),
    batchId: text('batch_id').notNull(),
    shift: smallint('shift').notNull(),
    centreId: integer('centre_id').notNull(),
    expected: integer('expected').notNull(),
    received: integer('received').notNull().default(0),
    status: text('status').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => ({ pk: primaryKey({ columns: [t.hubId, t.batchId] }) }),
);

/**
 * Every sheet a hub has sent, once per (hub, batch, position). A resumed or
 * repeated upload of the same position finds its row and changes nothing.
 * outcome: new | duplicate (same sheet already held) | conflict (different image for a held sheet)
 */
export const uploads = pgTable(
  'uploads',
  {
    hubId: text('hub_id').notNull(),
    batchId: text('batch_id').notNull(),
    seq: integer('seq').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    shift: smallint('shift').notNull(),
    sha256: text('sha256').notNull(),
    bytes: integer('bytes').notNull(),
    sheetId: uuid('sheet_id').notNull(),
    outcome: text('outcome').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.hubId, t.batchId, t.seq] }) }),
);

/**
 * One answer sheet per candidate and shift (invariant 4): the database refuses
 * a second. The image lives in object storage under its content hash.
 * status: received | read | needs_review | corrupt
 */
export const sheets = pgTable(
  'sheets',
  {
    id: uuid('id').primaryKey(),
    candidateId: uuid('candidate_id').notNull(),
    shift: smallint('shift').notNull(),
    sha256: text('sha256').notNull(),
    imageKey: text('image_key').notNull(),
    status: text('status').notNull(),
    answers: text('answers'),
    problem: text('problem'),
    hubId: text('hub_id').notNull(),
    batchId: text('batch_id').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
    readAt: timestamp('read_at', { withTimezone: true }),
    // Review by a person (scenario 8): a claim is a lease on the platform clock, so a sheet a reviewer
    // walks away from goes back to the queue; reviewedBy is set only by the answer that read the sheet.
    reviewClaimedBy: text('review_claimed_by'),
    reviewClaimedUntil: timestamp('review_claimed_until', { withTimezone: true }),
    reviewedBy: text('reviewed_by'),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  },
  (t) => ({
    onePerShift: unique('one_sheet_per_candidate_shift').on(t.candidateId, t.shift),
    unread: index('sheets_unread').on(t.receivedAt).where(sql`status = 'received'`),
    review: index('sheets_review').on(t.receivedAt).where(sql`status = 'needs_review'`),
  }),
);

/** A different image for a sheet already held: kept for a person to decide, never silently replacing it. */
export const conflicts = pgTable(
  'conflicts',
  {
    id: uuid('id').primaryKey(),
    sheetId: uuid('sheet_id').notNull(),
    sha256: text('sha256').notNull(),
    imageKey: text('image_key').notNull(),
    hubId: text('hub_id').notNull(),
    batchId: text('batch_id').notNull(),
    status: text('status').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
  },
  (t) => ({ once: unique('conflict_once').on(t.sheetId, t.sha256) }),
);

/**
 * Attendance as each centre recorded it, one row per record. A centre numbers its
 * records (seq, rising), so records that arrive hours late or out of order still
 * give one answer: for each candidate and shift, the record with the highest seq.
 * status: present | absent
 */
export const attendance = pgTable(
  'attendance',
  {
    candidateId: uuid('candidate_id').notNull(),
    shift: smallint('shift').notNull(),
    seq: integer('seq').notNull(),
    status: text('status').notNull(),
    centreId: integer('centre_id').notNull(),
    hubId: text('hub_id').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.candidateId, t.shift, t.seq] }), byCentre: index('attendance_centre').on(t.centreId, t.shift) }),
);
