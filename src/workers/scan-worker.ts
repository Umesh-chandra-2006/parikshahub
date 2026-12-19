// scan-worker (belongs to scanning; uses only its database and bucket).
// Reads the bubbles of each new sheet from its image. A readable sheet is
// announced as `sheet.read` for scoring; an unclear one goes to a person
// (`sheet.needs_review`); a corrupt image is set aside and someone is told,
// without blocking the sheets behind it.
//
// Idempotent: the status moves from `received` only once, in the same
// transaction as the event, so a redelivered message announces nothing twice.
import { and, eq } from 'drizzle-orm';
import { boot } from '../lib/service.js';
import { consume } from '../lib/bus.js';
import { clock } from '../lib/clock.js';
import { makeEvent } from '../lib/envelope.js';
import { emit } from '../lib/outbox.js';
import { raiseAlert } from '../lib/alerts.js';
import { countJobAndMaybeCrash } from '../lib/crash.js';
import { openStore } from '../lib/storage.js';
import { readSheet } from '../lib/omr.js';
import { sheets } from '../services/scanning/schema.js';
import { sheetReadEvent } from '../lib/event-versions.js';
import { envInt } from '../lib/config.js';

export async function main(): Promise<void> {
  const { db, bus, redis } = await boot({ service: 'scanning', relay: true });
  const store = await openStore('sheets');
  // Which shape of sheet.read this worker publishes (scenario 17: old and new workers run side by side).
  const sheetReadVersion = envInt('SHEET_READ_VERSION', 1) === 2 ? 2 : 1;

  await consume(bus, {
    queue: 'scan-worker.sheets',
    bindings: ['sheet.received'],
    prefetch: 8,
    handler: async (e) => {
      const { sheetId } = e.payload as { sheetId: string };
      const [s] = await db.select().from(sheets).where(eq(sheets.id, sheetId));
      if (!s || s.status !== 'received') return;
      const result = readSheet(await store.get(s.imageKey));
      await countJobAndMaybeCrash(redis, 'scan-worker');
      const status = result.ok ? 'read' : result.reason === 'corrupt' ? 'corrupt' : 'needs_review';
      const problem = result.ok ? null : result.reason === 'corrupt' ? result.detail : `unclear marks at questions ${result.questions.map((q) => q + 1).join(', ')}`;
      const moved = await db.transaction(async (tx) => {
        const [u] = await tx
          .update(sheets)
          .set({ status, answers: result.ok ? result.answers : null, problem, readAt: clock.now() })
          .where(and(eq(sheets.id, sheetId), eq(sheets.status, 'received')))
          .returning();
        if (!u) return false;
        const base = { sheetId, candidateId: s.candidateId, shift: s.shift, imageKey: s.imageKey, sha256: s.sha256 };
        if (result.ok) {
          const ev = sheetReadEvent(sheetReadVersion, { ...base, answers: result.answers, marks: result.marks });
          await emit(tx, makeEvent('sheet.read', ev.version, sheetId, 1, ev.payload));
        }
        else await emit(tx, makeEvent('sheet.needs_review', 1, sheetId, 1, { ...base, reason: result.reason, problem }));
        return true;
      });
      if (moved && status === 'corrupt') await raiseAlert('corrupt-sheet-image', { sheetId, problem });
    },
  });
}
