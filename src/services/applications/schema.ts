import { sql } from 'drizzle-orm';
import { boolean, date, integer, pgSequence, pgTable, smallint, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const applicationSeq = pgSequence('application_seq', { startWith: 1 });

export const candidates = pgTable('candidates', {
  id: uuid('id').primaryKey(),
  applicationNo: text('application_no')
    .notNull()
    .unique()
    .default(sql`'SSRB26' || lpad(nextval('application_seq')::text, 7, '0')`),
  name: text('name').notNull(),
  dob: date('dob').notNull(),
  phone: text('phone').notNull(),
  pref1: smallint('pref1').notNull(),
  pref2: smallint('pref2').notNull(),
  pref3: smallint('pref3').notNull(),
  needsGroundFloor: boolean('needs_ground_floor').notNull().default(false),
  needsScribe: boolean('needs_scribe').notNull().default(false),
  feeWaiver: boolean('fee_waiver').notNull().default(false),
  appliedAt: timestamp('applied_at', { withTimezone: true }).notNull(),
  passwordHash: text('password_hash'),
  photoKey: text('photo_key'),
  photoVersion: integer('photo_version').notNull().default(0),
  version: integer('version').notNull().default(1),
});

export const staffUsers = pgTable('staff_users', {
  username: text('username').primaryKey(),
  role: text('role').notNull(),
  departmentId: text('department_id'),
  passwordHash: text('password_hash').notNull(),
});
