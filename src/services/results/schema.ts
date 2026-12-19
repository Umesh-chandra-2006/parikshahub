// The results read model. Every row here is built from events and can be
// thrown away and rebuilt from the producers' event history; nothing here is
// the record of anything. It keeps answering when scoring and admit-cards are down.
import { boolean, doublePrecision, index, integer, jsonb, pgTable, primaryKey, smallint, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/**
 * Card versions from cards.issued and cards.superseded. Either event may come
 * first: "superseded" is sticky, so a late issued event never revives a card.
 */
export const cards = pgTable(
  'cards',
  {
    cardId: uuid('card_id').primaryKey(),
    candidateId: uuid('candidate_id').notNull(),
    version: integer('version').notNull(),
    issued: boolean('issued').notNull().default(false),
    superseded: boolean('superseded').notNull().default(false),
    supersededReason: text('superseded_reason'),
    applicationNo: text('application_no'),
    centreId: integer('centre_id'),
    centreCode: text('centre_code'),
    district: text('district'),
    shift: smallint('shift'),
    seatNo: integer('seat_no'),
    qrTokenSha256: text('qr_token_sha256'),
  },
  (t) => ({ byCandidate: index('results_cards_candidate').on(t.candidateId), byToken: index('results_cards_token').on(t.qrTokenSha256) }),
);

export const keys = pgTable(
  'keys',
  { shift: smallint('shift').notNull(), version: integer('version').notNull(), kind: text('kind').notNull(), items: jsonb('items').$type<string[]>().notNull() },
  (t) => ({ pk: primaryKey({ columns: [t.shift, t.version] }) }),
);

export const normalisations = pgTable('normalisations', {
  version: integer('version').primaryKey(),
  sheets: integer('sheets').notNull(),
  markBatches: integer('mark_batches').notNull(),
  meritHash: text('merit_hash').notNull(),
  overallMean: doublePrecision('overall_mean').notNull(),
  overallSd: doublePrecision('overall_sd').notNull(),
  shiftStats: jsonb('shift_stats').$type<Record<string, { n: number; mean: number; sd: number }>>().notNull(),
});

/** Which marks.computed batches have arrived: a normalisation is shown only when all have. */
export const markBatches = pgTable(
  'mark_batches',
  { normVersion: integer('norm_version').notNull(), batch: integer('batch').notNull(), batches: integer('batches').notNull() },
  (t) => ({ pk: primaryKey({ columns: [t.normVersion, t.batch] }) }),
);

export const marks = pgTable(
  'marks',
  {
    normVersion: integer('norm_version').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    applicationNo: text('application_no').notNull(),
    sheetId: uuid('sheet_id').notNull(),
    shift: smallint('shift').notNull(),
    keyVersion: integer('key_version').notNull(),
    imageSha256: text('image_sha256').notNull(),
    rawQ: integer('raw_q').notNull(),
    correct: smallint('correct').notNull(),
    wrong: smallint('wrong').notNull(),
    blank: smallint('blank').notNull(),
    dropped: smallint('dropped').notNull(),
    normalisedC: integer('normalised_c').notNull(),
    rank: integer('rank').notNull(),
    answers: text('answers').notNull(),
    outcomes: text('outcomes').notNull(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.normVersion, t.candidateId] }) }),
);

export const publications = pgTable('publications', {
  revision: integer('revision').primaryKey(),
  kind: text('kind').notNull(),
  normVersion: integer('norm_version').notNull(),
  meritHash: text('merit_hash').notNull(),
  announceAt: timestamp('announce_at', { withTimezone: true }).notNull(),
  reason: text('reason').notNull(),
});

/**
 * Department selections from selections.published, one round per (revision, department). The selection a
 * department and candidate see is the latest round whose announced minute has passed; anyone in an
 * earlier round but not that one shows as withdrawn, with the round's reason (invariant 8).
 */
export const selectionRounds = pgTable(
  'selection_rounds',
  {
    revision: integer('revision').notNull(),
    departmentId: text('department_id').notNull(),
    normVersion: integer('norm_version').notNull(),
    announceAt: timestamp('announce_at', { withTimezone: true }).notNull(),
    reason: text('reason').notNull(),
    selected: integer('selected').notNull(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.revision, t.departmentId] }) }),
);

export const selections = pgTable(
  'selections',
  {
    revision: integer('revision').notNull(),
    departmentId: text('department_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    applicationNo: text('application_no').notNull(),
    rank: integer('rank').notNull(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.revision, t.candidateId] }), byCandidate: index('selections_candidate').on(t.candidateId) }),
);
