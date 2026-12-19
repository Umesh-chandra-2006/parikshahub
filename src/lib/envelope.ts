// The versioned event envelope every service publishes and consumes.
import { z } from 'zod';
import { clock } from './clock.js';
import { currentTrace, newId } from './trace.js';

export const EnvelopeSchema = z.object({
  eventId: z.string().uuid(),
  type: z.string().min(1),
  version: z.number().int().positive(),
  aggregateId: z.string().min(1),
  aggregateVersion: z.number().int().nonnegative(),
  traceId: z.string().min(1),
  causationId: z.string().nullable(),
  occurredAt: z.string(),
  producer: z.string(),
  payload: z.unknown(),
});
export type Envelope<P = unknown> = Omit<z.infer<typeof EnvelopeSchema>, 'payload'> & { payload: P };

export function makeEvent<P>(
  type: string,
  version: number,
  aggregateId: string,
  aggregateVersion: number,
  payload: P,
): Envelope<P> {
  const t = currentTrace();
  return {
    eventId: newId(),
    type,
    version,
    aggregateId,
    aggregateVersion,
    traceId: t.traceId,
    causationId: t.causationId ?? null,
    occurredAt: clock.now().toISOString(),
    producer: process.env.COMPONENT ?? 'unknown',
    payload,
  };
}
