// results-projector (belongs to results; uses only its database). Builds the
// results read model from events: admit cards issued and replaced, answer
// keys, normalisations with every mark, and scheduled publications.
// One queue, inbox-guarded, every effect idempotent and order-independent.
import { boot } from '../lib/service.js';
import { consume } from '../lib/bus.js';
import { firstTime } from '../lib/outbox.js';
import { project, ALL_TYPES } from '../services/results/project.js';

export async function main(): Promise<void> {
  const { db, bus } = await boot({ service: 'results', relay: false });
  await consume(bus, {
    queue: 'results.projector',
    bindings: [...ALL_TYPES],
    prefetch: 8,
    handler: async (e) => {
      await db.transaction(async (tx) => {
        if (await firstTime(tx, 'results.projector', e.eventId)) await project(tx, e);
      });
    },
  });
}
