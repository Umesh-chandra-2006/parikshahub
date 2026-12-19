// The audit service's own database: an append-only copy of every event any
// service publishes. A trigger (migration 0001) refuses UPDATE and DELETE on
// it, so history cannot be edited; only the demo reset may empty it (TRUNCATE).
import { bigserial, index, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const events = pgTable(
  'events',
  {
    seq: bigserial('seq', { mode: 'number' }).primaryKey(),
    eventId: uuid('event_id').notNull().unique(),
    type: text('type').notNull(),
    version: integer('version').notNull(),
    aggregateId: text('aggregate_id').notNull(),
    traceId: text('trace_id').notNull(),
    causationId: text('causation_id'),
    producer: text('producer').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
    envelope: jsonb('envelope').notNull(),
  },
  (t) => ({
    byTrace: index('audit_events_trace').on(t.traceId, t.seq),
    byType: index('audit_events_type').on(t.type, t.seq),
    byAggregate: index('audit_events_aggregate').on(t.aggregateId, t.seq),
  }),
);
