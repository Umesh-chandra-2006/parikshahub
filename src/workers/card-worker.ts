// card-worker (belongs to admit-cards; uses only its database and bucket).
// Two queues on separate channels: urgent reissues are never stuck behind
// the bulk release. A job is up to 100 card IDs.
//
// Crash safety: a job is acknowledged only after its cards are marked
// generated. If the process dies halfway, the job is redelivered; cards still
// pending are rendered again and written to the same object key (one key per
// card version), and the conditional update marks each card exactly once.
import { createHash } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { boot } from '../lib/service.js';
import { consume } from '../lib/bus.js';
import { env, envInt } from '../lib/config.js';
import { clock } from '../lib/clock.js';
import { makeEvent } from '../lib/envelope.js';
import { emit } from '../lib/outbox.js';
import { serviceToken } from '../lib/auth.js';
import { countJobAndMaybeCrash } from '../lib/crash.js';
import { openStore } from '../lib/storage.js';
import { currentTrace } from '../lib/trace.js';
import { log } from '../lib/log.js';
import { cards } from '../services/admit-cards/schema.js';
import { renderCard } from '../services/admit-cards/pdf.js';

type Details = { candidateId: string; applicationNo: string; name: string; photoVersion: number; photo: string | null };

export async function main(): Promise<void> {
  const { db, bus, redis } = await boot({ service: 'admit-cards', relay: true });
  const store = await openStore('admit-cards');
  const applicationsUrl = env('APPLICATIONS_URL', 'http://applications:8080');
  const publicUrl = env('PUBLIC_URL', 'http://localhost:8080');
  const sessionKey = env('SESSION_KEY');
  const concurrency = envInt('CARD_CONCURRENCY', 4);

  async function details(candidateIds: string[]): Promise<Map<string, Details>> {
    const r = await fetch(`${applicationsUrl}/internal/card-details`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${serviceToken(sessionKey, 'card-worker')}`,
        'x-trace-id': currentTrace().traceId,
      },
      body: JSON.stringify({ candidateIds }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) throw new Error(`applications card-details: HTTP ${r.status}`);
    const body = (await r.json()) as { candidates: Details[] };
    return new Map(body.candidates.map((c) => [c.candidateId, c]));
  }

  async function generate(cardIds: string[]): Promise<void> {
    const todo = await db.select().from(cards).where(and(inArray(cards.id, cardIds), eq(cards.status, 'pending')));
    if (todo.length === 0) return; // a duplicate or already-finished job
    const info = await details(todo.map((c) => c.candidateId));
    const done: { id: string; pdfKey: string; sha: string; photoVersion: number }[] = [];
    let next = 0;
    const one = async () => {
      while (next < todo.length) {
        const c = todo[next++];
        const d = info.get(c.candidateId);
        if (!d) throw new Error(`applications has no record of candidate ${c.candidateId}`);
        const pdf = await renderCard({
          applicationNo: d.applicationNo,
          name: d.name,
          photo: d.photo ? Buffer.from(d.photo, 'base64') : null,
          photoVersion: d.photoVersion,
          centreCode: c.centreCode,
          district: c.district,
          shift: c.shift,
          seatNo: c.seatNo,
          version: c.version,
          verifyUrl: `${publicUrl}/verify/${c.qrToken}`,
          issuedAt: c.requestedAt,
        });
        const pdfKey = `cards/${c.candidateId}/v${c.version}.pdf`;
        await store.put(pdfKey, pdf, 'application/pdf');
        done.push({ id: c.id, pdfKey, sha: createHash('sha256').update(pdf).digest('hex'), photoVersion: d.photoVersion });
        // Counted per card, so a crash switch can fire in the middle of a job.
        await countJobAndMaybeCrash(redis, 'card-worker');
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, one));

    await db.transaction(async (tx) => {
      const issued = [];
      for (const d of done) {
        // Only a card that is still pending is marked: a card superseded meanwhile stays superseded.
        const [u] = await tx
          .update(cards)
          .set({ status: 'generated', pdfKey: d.pdfKey, pdfSha256: d.sha, photoVersion: d.photoVersion, generatedAt: clock.now() })
          .where(and(eq(cards.id, d.id), eq(cards.status, 'pending')))
          .returning({ cardId: cards.id, candidateId: cards.candidateId, version: cards.version, centreId: cards.centreId, shift: cards.shift,
            centreCode: cards.centreCode, district: cards.district, seatNo: cards.seatNo, qrToken: cards.qrToken });
        // The read model gets a hash of the QR token, never the token or the signing key:
        // it can recognise a genuine card but cannot make one.
        if (u) {
          const { qrToken, ...rest } = u;
          issued.push({ ...rest, applicationNo: info.get(u.candidateId)!.applicationNo, qrTokenSha256: createHash('sha256').update(qrToken).digest('hex') });
        }
      }
      if (issued.length > 0) await emit(tx, makeEvent('cards.issued', 1, issued[0].cardId, 1, { cards: issued }));
    });
    log.info('cards generated', { cards: done.length });
  }

  const handler = async (e: { payload: unknown }) => generate((e.payload as { cardIds: string[] }).cardIds);
  await consume(bus, { queue: 'card-worker.urgent', bindings: ['cards.generate.urgent'], prefetch: 2, handler });
  await consume(bus, { queue: 'card-worker.bulk', bindings: ['cards.generate.bulk'], prefetch: 1, handler });
}
