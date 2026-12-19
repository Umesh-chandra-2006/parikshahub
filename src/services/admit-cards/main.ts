// Admit-cards service: owns card versions, their PDFs (in object storage) and
// QR checks. PDFs are rendered by card-worker from two queues: urgent
// (reissues) and bulk (the release run), so a reissue never waits behind 9 lakh.
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { boot } from '../../lib/service.js';
import { env, envInt } from '../../lib/config.js';
import { consume } from '../../lib/bus.js';
import { finishApp, h, HttpError, listen, makeApp, requireRole } from '../../lib/http.js';
import { clock } from '../../lib/clock.js';
import { makeEvent } from '../../lib/envelope.js';
import { emit, firstTime } from '../../lib/outbox.js';
import { addAdminRoutes, addFaultRoutes } from '../../lib/admin.js';
import { openStore } from '../../lib/storage.js';
import { newId } from '../../lib/trace.js';
import type { Tx } from '../../lib/db.js';
import { cards, releases, seats } from './schema.js';
import { readCardToken, signCard } from './qr.js';

export const JOB_SIZE = 100;
const CHUNK = 1000;

type Seat = {
  candidateId: string;
  applicationNo: string;
  centreId: number;
  centreCode: string;
  district: string;
  shift: number;
  seatNo: number;
};

/**
 * Creates a new pending card version for each candidate (from their current
 * seat) and queues the jobs. The caller has already superseded any current card.
 */
async function createCards(tx: Tx, qrKey: string, candidateIds: string[], priority: 'bulk' | 'urgent', reason: string): Promise<number> {
  if (candidateIds.length === 0) return 0;
  const rows = (
    await tx.execute(sql`select s.*, coalesce((select max(version) from cards c where c.candidate_id = s.candidate_id), 0) as max_version
      from seats s where s.candidate_id = any(${`{${candidateIds.join(',')}}`}::uuid[]) order by s.application_no`)
  ).rows as Record<string, any>[];
  const now = clock.now();
  const values = rows.map((r) => {
    const id = newId();
    const version = Number(r.max_version) + 1;
    return {
      id,
      candidateId: r.candidate_id as string,
      version,
      status: 'pending',
      priority,
      reason,
      runId: r.run_id as string,
      centreId: r.centre_id as number,
      centreCode: r.centre_code as string,
      district: r.district as string,
      shift: r.shift as number,
      seatNo: r.seat_no as number,
      qrToken: signCard(qrKey, id, version),
      requestedAt: now,
    };
  });
  if (values.length === 0) return 0;
  await tx.insert(cards).values(values);
  const type = priority === 'urgent' ? 'cards.generate.urgent' : 'cards.generate.bulk';
  for (let i = 0; i < values.length; i += JOB_SIZE) {
    const ids = values.slice(i, i + JOB_SIZE).map((v) => v.id);
    await emit(tx, makeEvent(type, 1, ids[0], 1, { cardIds: ids }));
  }
  return values.length;
}

/** Marks the current cards of these candidates superseded and announces it. Returns how many. */
async function supersede(tx: Tx, candidateIds: string[], reason: string): Promise<number> {
  if (candidateIds.length === 0) return 0;
  const old = await tx
    .update(cards)
    .set({ status: 'superseded', supersededAt: clock.now() })
    .where(and(inArray(cards.candidateId, candidateIds), inArray(cards.status, ['pending', 'generated'])))
    .returning({ cardId: cards.id, candidateId: cards.candidateId, version: cards.version });
  if (old.length > 0) await emit(tx, makeEvent('cards.superseded', 1, old[0].cardId, 1, { reason, cards: old }));
  return old.length;
}

export async function main(): Promise<void> {
  const { db, bus, redis } = await boot({ service: 'admit-cards', relay: true });
  const qrKey = env('QR_SIGNING_KEY');
  const store = await openStore('admit-cards');

  // Seats from allocation. Applies a seat only if it comes from a newer
  // published run, so late or reordered batches cannot move anyone back.
  // A changed seat supersedes the old card at once and reissues it urgently.
  await consume(bus, {
    queue: 'admit-cards.seats',
    bindings: ['seats.allocated'],
    prefetch: 2,
    handler: async (e) => {
      const p = e.payload as { runId: string; publishedSeq: number; seats: Seat[] };
      await db.transaction(async (tx) => {
        if (!(await firstTime(tx, 'admit-cards.seats', e.eventId))) return;
        const applied = (
          await tx.execute(sql`insert into seats (candidate_id, application_no, run_id, published_seq, centre_id, centre_code, district, shift, seat_no)
            select x."candidateId", x."applicationNo", ${p.runId}::uuid, ${p.publishedSeq}::bigint, x."centreId", x."centreCode", x.district, x.shift, x."seatNo"
            from jsonb_to_recordset(${JSON.stringify(p.seats)}::jsonb) as x("candidateId" uuid, "applicationNo" text, "centreId" int,
              "centreCode" text, district text, shift smallint, "seatNo" int)
            on conflict (candidate_id) do update set application_no = excluded.application_no, run_id = excluded.run_id,
              published_seq = excluded.published_seq, centre_id = excluded.centre_id, centre_code = excluded.centre_code,
              district = excluded.district, shift = excluded.shift, seat_no = excluded.seat_no
            where seats.published_seq < excluded.published_seq
            returning candidate_id`)
        ).rows.map((r) => (r as { candidate_id: string }).candidate_id);
        if (applied.length === 0) return;
        // Cards whose seat changed: supersede now, reissue urgently.
        const moved = (
          await tx.execute(sql`select c.candidate_id from cards c join seats s on s.candidate_id = c.candidate_id
            where c.status in ('pending', 'generated') and c.candidate_id = any(${`{${applied.join(',')}}`}::uuid[])
              and (c.centre_id, c.shift, c.seat_no) is distinct from (s.centre_id, s.shift, s.seat_no)`)
        ).rows.map((r) => (r as { candidate_id: string }).candidate_id);
        await supersede(tx, moved, 'seat changed');
        await createCards(tx, qrKey, moved, 'urgent', 'seat changed');
        // After cards are released, a newly seated candidate gets a card in the bulk queue.
        const [released] = await tx.select({ id: releases.id }).from(releases).limit(1);
        if (released) {
          const fresh = (
            await tx.execute(sql`select s.candidate_id from seats s where s.candidate_id = any(${`{${applied.join(',')}}`}::uuid[])
              and not exists (select 1 from cards c where c.candidate_id = s.candidate_id and c.status in ('pending', 'generated'))`)
          ).rows.map((r) => (r as { candidate_id: string }).candidate_id);
          await createCards(tx, qrKey, fresh, 'bulk', 'first issue');
        }
      });
    },
  });

  // A photo change reissues only that candidate's card, in the urgent queue, so it
  // is ready ahead of the bulk run. A card already printed with this photo (or a
  // newer one), or an urgent card not yet rendered, is left alone (it renders the latest photo).
  await consume(bus, {
    queue: 'admit-cards.photos',
    bindings: ['candidate.photo.changed'],
    prefetch: 4,
    handler: async (e) => {
      const p = e.payload as { candidateId: string; photoVersion: number };
      await db.transaction(async (tx) => {
        if (!(await firstTime(tx, 'admit-cards.photos', e.eventId))) return;
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${p.candidateId}))`);
        const [card] = await tx.select().from(cards).where(and(eq(cards.candidateId, p.candidateId), inArray(cards.status, ['pending', 'generated'])));
        if (!card) return; // no card yet: the first card will print the latest photo
        if (card.status === 'generated' && (card.photoVersion ?? 0) >= p.photoVersion) return;
        if (card.status === 'pending' && card.priority === 'urgent') return;
        await supersede(tx, [p.candidateId], 'photo changed');
        await createCards(tx, qrKey, [p.candidateId], 'urgent', 'photo changed');
      });
    },
  });

  // A release creates a pending card for every seat holder without one, 1,000
  // per transaction. If this process dies halfway, the message is redelivered
  // and the loop continues where it stopped: it only picks candidates with no current card.
  await consume(bus, {
    queue: 'admit-cards.release',
    bindings: ['cards.release.requested'],
    prefetch: 1,
    handler: async () => {
      for (;;) {
        const n = await db.transaction(async (tx) => {
          const ids = (
            await tx.execute(sql`select s.candidate_id from seats s
              where not exists (select 1 from cards c where c.candidate_id = s.candidate_id and c.status in ('pending', 'generated'))
              order by s.application_no limit ${CHUNK} for update of s skip locked`)
          ).rows.map((r) => (r as { candidate_id: string }).candidate_id);
          return createCards(tx, qrKey, ids, 'bulk', 'first issue');
        });
        if (n === 0) break;
      }
    },
  });

  const app = makeApp();

  /** Where a candidate's card is: the helpdesk question "where is my admit card?". */
  // One query (seat, current card, and the cards ahead of it), because thousands ask at once during a release (scenario 6).
  async function cardStatus(candidateId: string) {
    const [r] = (await db.execute(sql`select s.candidate_id is not null as "hasSeat", c.status, c.version, c.centre_code as "centreCode", c.district, c.shift,
        c.seat_no as "seatNo", c.generated_at as "generatedAt", c.priority,
        case when c.status = 'pending' then (select count(*)::int from cards x where x.status = 'pending' and x.priority = c.priority and x.queue_seq < c.queue_seq) end as ahead
      from (select ${candidateId}::uuid as id) me
      left join seats s on s.candidate_id = me.id
      left join cards c on c.candidate_id = me.id and c.status in ('pending', 'generated')`)).rows as any[];
    if (!r?.hasSeat) return { state: 'no_seat', message: 'No seat yet: the allocation has not been published for you.' };
    if (!r.status) return { state: 'not_released', message: 'Admit cards have not been released yet.' };
    const base = { cardVersion: r.version, centreCode: r.centreCode, district: r.district, shift: r.shift, seatNo: r.seatNo };
    if (r.status === 'generated') return { state: 'ready', ...base, generatedAt: r.generatedAt };
    return { state: 'queued', ...base, queue: r.priority, cardsAhead: r.ahead, message: `Your card is being prepared; ${r.ahead} cards are ahead of it.` };
  }

  app.get(
    '/cards/me',
    requireRole('candidate'),
    h(async (req, res) => res.json(await cardStatus(req.principal!.candidateId!))),
  );

  // Invariant 10: a candidate downloads only their own card, streamed through this service.
  app.get(
    '/cards/me/pdf',
    requireRole('candidate'),
    h(async (req, res) => {
      const [card] = await db
        .select()
        .from(cards)
        .where(and(eq(cards.candidateId, req.principal!.candidateId!), eq(cards.status, 'generated')));
      if (!card?.pdfKey) throw new HttpError(404, 'your admit card is not ready yet');
      res.type('application/pdf').setHeader('content-disposition', `attachment; filename="admit-card-v${card.version}.pdf"`);
      res.send(await store.get(card.pdfKey));
    }),
  );

  /** Live QR check. Returns only validity and what an invigilator needs, never personal details. */
  async function verify(token: string) {
    const t = readCardToken(qrKey, token);
    if (!t) return { valid: false, reason: 'not a card issued by the board' };
    const [card] = await db.select().from(cards).where(eq(cards.id, t.cardId));
    if (!card || card.version !== t.version) return { valid: false, reason: 'unknown card' };
    if (card.status === 'superseded') return { valid: false, reason: 'replaced by a newer card', cardVersion: card.version };
    if (card.status !== 'generated') return { valid: false, reason: 'card not issued yet' };
    const [seat] = await db.select().from(seats).where(eq(seats.candidateId, card.candidateId));
    return { valid: true, cardVersion: card.version, applicationNo: seat?.applicationNo, centreCode: card.centreCode, shift: card.shift, seatNo: card.seatNo };
  }

  app.get('/verify/:token', h(async (req, res) => res.json(await verify(req.params.token))));

  // The controller releases admit cards: every seat holder gets a card in the bulk queue.
  app.post(
    '/admin/cards/release',
    requireRole('controller', 'reviewer'),
    h(async (req, res) => {
      const pending = ((await db.execute(sql`select count(*)::int as n from seats s where not exists
        (select 1 from cards c where c.candidate_id = s.candidate_id and c.status in ('pending', 'generated'))`)).rows[0] as { n: number }).n;
      const id = newId();
      await db.transaction(async (tx) => {
        await tx.insert(releases).values({ id, requestedAt: clock.now(), requestedBy: req.principal!.sub, cards: pending, jobs: Math.ceil(pending / JOB_SIZE) });
        await emit(tx, makeEvent('cards.release.requested', 1, id, 1, { releaseId: id }));
      });
      res.status(202).json({ releaseId: id, cardsToCreate: pending });
    }),
  );

  // Reissue one card now (urgent queue): the old version is invalid from this moment.
  app.post(
    '/admin/cards/:candidateId/reissue',
    requireRole('controller', 'reviewer'),
    h(async (req, res) => {
      const candidateId = z.string().uuid().parse(req.params.candidateId);
      const { reason } = z.object({ reason: z.string().min(3).max(200) }).parse(req.body);
      const [seat] = await db.select().from(seats).where(eq(seats.candidateId, candidateId));
      if (!seat) throw new HttpError(409, 'this candidate has no seat');
      const n = await db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${candidateId}))`);
        await supersede(tx, [candidateId], reason);
        return createCards(tx, qrKey, [candidateId], 'urgent', reason);
      });
      res.status(202).json({ reissued: n });
    }),
  );

  app.get(
    '/admin/cards/progress',
    requireRole('controller', 'reviewer', 'helpdesk'),
    h(async (_req, res) => {
      const r = await db.execute(sql`select
        (select count(*)::int from seats) as "seatHolders",
        (select count(*)::int from cards where status = 'generated') as generated,
        (select count(*)::int from cards where status = 'pending' and priority = 'bulk') as "pendingBulk",
        (select count(*)::int from cards where status = 'pending' and priority = 'urgent') as "pendingUrgent",
        (select count(*)::int from cards where status = 'superseded') as superseded,
        (select count(*)::int from releases) as releases`);
      res.json(r.rows[0]);
    }),
  );

  // Every version of one candidate's card. Only the reviewer sees QR tokens.
  app.get(
    '/admin/cards/:candidateId',
    requireRole('controller', 'reviewer', 'helpdesk'),
    h(async (req, res) => {
      const candidateId = z.string().uuid().parse(req.params.candidateId);
      const list = await db.select().from(cards).where(eq(cards.candidateId, candidateId)).orderBy(desc(cards.version));
      const showToken = req.principal!.role === 'reviewer';
      res.json({
        status: await cardStatus(candidateId),
        versions: list.map(({ qrToken, pdfKey: _k, ...c }) => ({ ...c, ...(showToken ? { qrToken } : {}) })),
      });
    }),
  );

  // Invariant 8 and the scenario 4 checks (no gaps, no duplicates, every PDF stored).
  app.get(
    '/admin/invariants',
    requireRole('reviewer'),
    h(async (_req, res) => {
      const q = async (s: ReturnType<typeof sql>) => ((await db.execute(s)).rows[0] as { n: number }).n;
      const released = (await db.select({ id: releases.id }).from(releases).limit(1)).length > 0;
      const generated = await q(sql`select count(*)::int as n from cards where pdf_key is not null`);
      const checks = {
        seatHolders: await q(sql`select count(*)::int as n from seats`),
        currentCards: await q(sql`select count(*)::int as n from cards where status in ('pending', 'generated')`),
        seatHoldersWithoutCurrentCard: released
          ? await q(sql`select count(*)::int as n from seats s where not exists
              (select 1 from cards c where c.candidate_id = s.candidate_id and c.status in ('pending', 'generated'))`)
          : 0,
        candidatesWithTwoCurrentCards: await q(sql`select count(*)::int as n from (select candidate_id from cards
          where status in ('pending', 'generated') group by candidate_id having count(*) > 1) x`),
        currentCardNotMatchingSeat: await q(sql`select count(*)::int as n from cards c join seats s on s.candidate_id = c.candidate_id
          where c.status in ('pending', 'generated') and (c.centre_id, c.shift, c.seat_no) is distinct from (s.centre_id, s.shift, s.seat_no)`),
        generatedWithoutPdf: await q(sql`select count(*)::int as n from cards where status = 'generated' and pdf_key is null`),
        pdfObjectsStored: await store.count('cards/'),
        pdfsRecorded: generated,
      };
      // Every replaced card must fail its QR check (sample of up to 50, through the live check).
      const old = await db.select({ token: cards.qrToken }).from(cards).where(eq(cards.status, 'superseded')).limit(50);
      let supersededStillValid = 0;
      for (const o of old) if ((await verify(o.token)).valid) supersededStillValid++;
      const ok =
        checks.seatHoldersWithoutCurrentCard === 0 &&
        checks.candidatesWithTwoCurrentCards === 0 &&
        checks.currentCardNotMatchingSeat === 0 &&
        checks.generatedWithoutPdf === 0 &&
        checks.pdfObjectsStored >= checks.pdfsRecorded &&
        supersededStillValid === 0;
      res.json({ released, ok, checks: { ...checks, supersededChecked: old.length, supersededStillValid } });
    }),
  );

  addAdminRoutes(app, db, [], [store]);
  addFaultRoutes(app, redis, ['card-worker']);
  finishApp(app);
  listen(app, envInt('PORT', 8080));
}
