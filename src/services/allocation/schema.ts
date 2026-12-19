import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  real,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const districts = pgTable('districts', {
  id: smallint('id').primaryKey(),
  name: text('name').notNull(),
  x: real('x').notNull(),
  y: real('y').notNull(),
});

/** Seats are numbered 1..capacity per shift; seats 1..groundCapacity are on the ground floor. */
export const centres = pgTable(
  'centres',
  {
    id: integer('id').primaryKey(),
    code: text('code').notNull().unique(),
    district: smallint('district').notNull(),
    capacity: integer('capacity').notNull(),
    groundCapacity: integer('ground_capacity').notNull(),
    scribe: boolean('scribe').notNull(),
    status: text('status').notNull().default('active'),
  },
  (t) => ({
    sane: check('centre_capacity_sane', sql`${t.capacity} > 0 and ${t.groundCapacity} between 0 and ${t.capacity}`),
  }),
);

/** This service's own copy of what it needs from applications and payments. */
export const candidates = pgTable(
  'candidates',
  {
    candidateId: uuid('candidate_id').primaryKey(),
    applicationNo: text('application_no'),
    appliedAt: timestamp('applied_at', { withTimezone: true }),
    pref1: smallint('pref1'),
    pref2: smallint('pref2'),
    pref3: smallint('pref3'),
    needsGround: boolean('needs_ground').notNull().default(false),
    needsScribe: boolean('needs_scribe').notNull().default(false),
    hasApplication: boolean('has_application').notNull().default(false),
    feeSettled: boolean('fee_settled').notNull().default(false),
  },
  (t) => ({
    order: index('candidates_eligible_order')
      .on(t.appliedAt, t.applicationNo)
      .where(sql`has_application and fee_settled`),
  }),
);

/** status: queued | running | done | published | superseded | failed. mode: publish | verify */
export const runs = pgTable(
  'runs',
  {
    id: uuid('id').primaryKey(),
    mode: text('mode').notNull(),
    status: text('status').notNull(),
    compareTo: uuid('compare_to'),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    inputHash: text('input_hash'),
    outputHash: text('output_hash'),
    eligible: integer('eligible'),
    placed: integer('placed'),
    unplaced: integer('unplaced'),
    fallback: integer('fallback'),
    written: integer('written').notNull().default(0),
    matches: boolean('matches'),
    error: text('error'),
  },
  (t) => ({ onePublished: uniqueIndex('one_published_run').on(t.status).where(sql`status = 'published'`) }),
);

/** Seat counter per run, centre and shift. The database refuses to overfill (invariant 2). */
export const slots = pgTable(
  'slots',
  {
    runId: uuid('run_id').notNull(),
    centreId: integer('centre_id').notNull(),
    shift: smallint('shift').notNull(),
    capacity: integer('capacity').notNull(),
    groundCapacity: integer('ground_capacity').notNull(),
    used: integer('used').notNull().default(0),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.runId, t.centreId, t.shift] }),
    notOverfilled: check('slot_not_overfilled', sql`${t.used} between 0 and ${t.capacity}`),
  }),
);

/** One row per candidate per run, one candidate per seat (invariants 2 and 3). */
export const assignments = pgTable(
  'assignments',
  {
    runId: uuid('run_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    centreId: integer('centre_id').notNull(),
    shift: smallint('shift').notNull(),
    seatNo: integer('seat_no').notNull(),
    fallback: boolean('fallback').notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.runId, t.candidateId] }),
    seatOnce: unique('one_candidate_per_seat').on(t.runId, t.centreId, t.shift, t.seatNo),
    seatPositive: check('seat_positive', sql`${t.seatNo} >= 1`),
  }),
);

/** One row per candidate moved off a cancelled centre: who, from where, to where, why. */
export const moves = pgTable(
  'moves',
  {
    moveId: uuid('move_id').notNull(),
    runId: uuid('run_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    fromCentreId: integer('from_centre_id').notNull(),
    toCentreId: integer('to_centre_id').notNull(),
    shift: smallint('shift').notNull(),
    fromSeat: integer('from_seat').notNull(),
    toSeat: integer('to_seat').notNull(),
    reason: text('reason').notNull(),
    movedAt: timestamp('moved_at', { withTimezone: true }).notNull(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.moveId, t.candidateId] }) }),
);
