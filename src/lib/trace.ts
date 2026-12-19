// Carries one trace ID through every request, job and event, so a single ID
// can be followed across services in the logs and the audit trail.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

type TraceCtx = { traceId: string; causationId?: string };
const store = new AsyncLocalStorage<TraceCtx>();

export function currentTrace(): TraceCtx {
  return store.getStore() ?? { traceId: randomUUID() };
}

export function withTrace<T>(ctx: TraceCtx, fn: () => T): T {
  return store.run(ctx, fn);
}

export function newId(): string {
  return randomUUID();
}
