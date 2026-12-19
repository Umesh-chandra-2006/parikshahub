import { sql } from 'drizzle-orm';
import { boolean, check, date, doublePrecision, index, integer, jsonb, pgTable, primaryKey, serial, smallint, text, timestamp, uuid, unique } from 'drizzle-orm/pg-core';

/** Answer keys are versioned data. kind: provisional | final. items: 150 strings ("B", "BC", or "#" for dropped). */
export const keys = pgTable(
  'keys',
  {
    shift: smallint('shift').notNull(),
    version: integer('version').notNull(),
    kind: text('kind').notNull(),
    items: jsonb('items').$type<string[]>().notNull(),
    reason: text('reason').notNull(),
    publishedBy: text('published_by').notNull(),
    publishedAt: timestamp('published_at', { withTimezone: true }).notNull(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.shift, t.version] }) }),
);

/**
 * This service's copy of each sheet. A row appears when scanning receives the
 * sheet (answers still null) and gets its answers when it is read, so scoring
 * knows of sheets still waiting for a person and will not normalise without them.
 */
export const sheets = pgTable(
  'sheets',
  {
    sheetId: uuid('sheet_id').primaryKey(),
    candidateId: uuid('candidate_id').notNull(),
    shift: smallint('shift').notNull(),
    imageKey: text('image_key').notNull(),
    sha256: text('sha256').notNull(),
    answers: text('answers'),
  },
  (t) => ({ byShift: index('scoring_sheets_shift').on(t.shift, t.sheetId) }),
);

/** One score per sheet per key version (invariant 4: never scored twice), with its trace (invariant 5). */
export const scores = pgTable(
  'scores',
  {
    sheetId: uuid('sheet_id').notNull(),
    keyVersion: integer('key_version').notNull(),
    shift: smallint('shift').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    rawQ: integer('raw_q').notNull(),
    correct: smallint('correct').notNull(),
    wrong: smallint('wrong').notNull(),
    blank: smallint('blank').notNull(),
    dropped: smallint('dropped').notNull(),
    outcomes: text('outcomes').notNull(),
    imageKey: text('image_key').notNull(),
    sha256: text('sha256').notNull(),
    computedAt: timestamp('computed_at', { withTimezone: true }).notNull(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.sheetId, t.keyVersion] }), byKey: index('scores_shift_key').on(t.shift, t.keyVersion) }),
);

/**
 * A normalisation is versioned data: which key version per shift, the statistics, and a hash of its inputs.
 * The same inputs give one version, unless a person orders a correction of a version found wrong
 * (corrects names it, reason says why; scenario 14).
 */
export const normalisations = pgTable('normalisations', {
  version: serial('version').primaryKey(),
  keyVersions: jsonb('key_versions').$type<Record<string, number>>().notNull(),
  inputHash: text('input_hash').notNull(),
  corrects: integer('corrects'),
  correctionReason: text('correction_reason'),
  method: text('method').notNull(),
  sheets: integer('sheets').notNull(),
  shiftStats: jsonb('shift_stats').$type<Record<string, { n: number; mean: number; sd: number }>>().notNull(),
  overallMean: doublePrecision('overall_mean').notNull(),
  overallSd: doublePrecision('overall_sd').notNull(),
  meritHash: text('merit_hash').notNull(),
  computedAt: timestamp('computed_at', { withTimezone: true }).notNull(),
}, (t) => ({ inputsOnce: unique('normalisation_inputs_once').on(t.inputHash, t.corrects).nullsNotDistinct() }));

/** Normalised marks and merit rank per normalisation version. Insert-only. */
export const marks = pgTable(
  'marks',
  {
    normVersion: integer('norm_version').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    applicationNo: text('application_no').notNull(),
    sheetId: uuid('sheet_id').notNull(),
    shift: smallint('shift').notNull(),
    keyVersion: integer('key_version').notNull(),
    rawQ: integer('raw_q').notNull(),
    wrong: smallint('wrong').notNull(),
    dob: date('dob').notNull(),
    normalisedC: integer('normalised_c').notNull(),
    rank: integer('rank'),
  },
  (t) => ({ pk: primaryKey({ columns: [t.normVersion, t.candidateId] }) }),
);

/** Application number and date of birth, fetched from applications to break merit ties. */
export const profiles = pgTable('profiles', {
  candidateId: uuid('candidate_id').primaryKey(),
  applicationNo: text('application_no').notNull(),
  dob: date('dob').notNull(),
});

/**
 * Each publication is a numbered revision with a reason, never edited
 * (invariant 7). Nobody sees it before announceAt (invariant 6).
 * kind: provisional | final
 */
export const publications = pgTable(
  'publications',
  {
    revision: integer('revision').primaryKey(),
    kind: text('kind').notNull(),
    normVersion: integer('norm_version').notNull(),
    meritHash: text('merit_hash').notNull(),
    announceAt: timestamp('announce_at', { withTimezone: true }).notNull(),
    reason: text('reason').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => ({ normOnce: unique('publication_norm_kind_once').on(t.kind, t.normVersion), reasonGiven: check('publication_reason_given', sql`length(${t.reason}) > 0`) }),
);

/**
 * Objections to a provisional key: one per candidate, shift and question.
 * status: awaiting_fee | submitted | upheld | rejected. The fee is 100 per question (payments).
 */
export const objections = pgTable(
  'objections',
  {
    id: uuid('id').primaryKey(),
    groupId: uuid('group_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    shift: smallint('shift').notNull(),
    question: smallint('question').notNull(),
    keyVersion: integer('key_version').notNull(),
    status: text('status').notNull(),
    filedAt: timestamp('filed_at', { withTimezone: true }).notNull(),
    decisionId: integer('decision_id'),
  },
  (t) => ({ once: unique('one_objection_per_question').on(t.candidateId, t.shift, t.question), byQuestion: index('objections_question').on(t.shift, t.question, t.status), byGroup: index('objections_group').on(t.groupId) }),
);

/** A subject expert's decision on one question; each is recorded with its reason. */
export const objectionDecisions = pgTable('objection_decisions', {
  id: serial('id').primaryKey(),
  shift: smallint('shift').notNull(),
  question: smallint('question').notNull(),
  upheld: boolean('upheld').notNull(),
  reason: text('reason').notNull(),
  decidedBy: text('decided_by').notNull(),
  decidedAt: timestamp('decided_at', { withTimezone: true }).notNull(),
  objections: integer('objections').notNull(),
});

/**
 * Each candidate's attendance per shift, from attendance.recorded: the record with the
 * highest centre sequence wins, whatever order records arrive in. A sheet counts (is
 * scored, normalised and ranked) only if its candidate is present; a sheet whose
 * candidate is absent is flagged for a person and never scored. status: present | absent
 */
export const attendance = pgTable(
  'attendance',
  {
    candidateId: uuid('candidate_id').notNull(),
    shift: smallint('shift').notNull(),
    seq: integer('seq').notNull(),
    status: text('status').notNull(),
    centreId: integer('centre_id').notNull(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.candidateId, t.shift] }) }),
);

/** Posts per recruiting department, filled in merit order, departments in fill order (data, not code). */
export const posts = pgTable('posts', {
  departmentId: text('department_id').primaryKey(),
  posts: integer('posts').notNull(),
  fillOrder: integer('fill_order').notNull(),
});

/** Who each final publication selects for each department. A later revision replaces the earlier selection. */
export const selections = pgTable(
  'selections',
  {
    revision: integer('revision').notNull(),
    departmentId: text('department_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    applicationNo: text('application_no').notNull(),
    rank: integer('rank').notNull(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.revision, t.candidateId] }) }),
);
