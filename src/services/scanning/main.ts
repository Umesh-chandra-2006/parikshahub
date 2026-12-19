// Scanning service: owns hub batches, uploaded sheets and their images.
// Hubs upload over poor networks, so every call is safe to repeat:
//  - a batch is created once per (hub, batch ID) and reports what it already has,
//    so a broken upload resumes with only the missing sheets;
//  - a sheet is checked against the hash the hub sent, so a cut-off upload is
//    never stored;
//  - one sheet per (candidate, shift): the same image again is a duplicate,
//    a different image goes to a person (a conflict), never replacing the first.
// Reading the bubbles is done by scan-worker, one `sheet.received` event per new sheet.
import { createHash } from 'node:crypto';
import express from 'express';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { boot } from '../../lib/service.js';
import { env, envInt } from '../../lib/config.js';
import { finishApp, h, HttpError, listen, makeApp, requireRole } from '../../lib/http.js';
import { hmacHex, safeEqualHex } from '../../lib/auth.js';
import { clock } from '../../lib/clock.js';
import { makeEvent } from '../../lib/envelope.js';
import { emit } from '../../lib/outbox.js';
import { addAdminRoutes, addFaultRoutes } from '../../lib/admin.js';
import { raiseAlert } from '../../lib/alerts.js';
import { openStore } from '../../lib/storage.js';
import { newId } from '../../lib/trace.js';
import { attendance, batches, conflicts, sheets, uploads } from './schema.js';
import { sheetReadEvent } from '../../lib/event-versions.js';
import { QUESTIONS } from '../../lib/omr.js';

export async function main(): Promise<void> {
  const { db, redis } = await boot({ service: 'scanning', relay: true });
  const store = await openStore('sheets');
  const hubKey = env('HUB_KEY');
  const app = makeApp();

  /** Each hub has its own key, derived from the board's hub secret. */
  const hubAuth = (req: express.Request): string => {
    const hubId = req.header('x-hub-id') ?? '';
    const key = req.header('x-hub-key') ?? '';
    if (!/^[A-Za-z0-9-]{1,40}$/.test(hubId) || !/^[0-9a-f]{64}$/.test(key) || !safeEqualHex(key, hmacHex(hubKey, hubId))) {
      throw new HttpError(401, 'unknown hub');
    }
    return hubId;
  };

  const receivedSeqs = async (hubId: string, batchId: string) =>
    (await db.select({ seq: uploads.seq }).from(uploads).where(and(eq(uploads.hubId, hubId), eq(uploads.batchId, batchId))).orderBy(uploads.seq)).map(
      (r) => r.seq,
    );

  const BatchId = z.string().regex(/^[A-Za-z0-9._-]{1,80}$/);

  app.post(
    '/hub/batches',
    h(async (req, res) => {
      const hubId = hubAuth(req);
      const b = z
        .object({ batchId: BatchId, shift: z.number().int().min(0).max(2), centreId: z.number().int(), expected: z.number().int().min(1).max(5000) })
        .parse(req.body);
      await db
        .insert(batches)
        .values({ hubId, ...b, status: 'open', createdAt: clock.now() })
        .onConflictDoNothing();
      const [row] = await db.select().from(batches).where(and(eq(batches.hubId, hubId), eq(batches.batchId, b.batchId)));
      if (row.expected !== b.expected || row.shift !== b.shift) throw new HttpError(409, 'a batch with this ID exists with different details');
      res.json({ ...row, receivedSeqs: await receivedSeqs(hubId, b.batchId) });
    }),
  );

  app.get(
    '/hub/batches/:batchId',
    h(async (req, res) => {
      const hubId = hubAuth(req);
      const batchId = BatchId.parse(req.params.batchId);
      const [row] = await db.select().from(batches).where(and(eq(batches.hubId, hubId), eq(batches.batchId, batchId)));
      if (!row) throw new HttpError(404, 'no such batch');
      res.json({ ...row, receivedSeqs: await receivedSeqs(hubId, batchId) });
    }),
  );

  app.put(
    '/hub/batches/:batchId/sheets/:seq',
    express.raw({ type: () => true, limit: '1mb' }),
    h(async (req, res) => {
      const hubId = hubAuth(req);
      const batchId = BatchId.parse(req.params.batchId);
      const seq = z.coerce.number().int().min(0).parse(req.params.seq);
      const candidateId = z.string().uuid().parse(req.header('x-candidate-id'));
      const claimed = z.string().regex(/^[0-9a-f]{64}$/).parse(req.header('x-content-sha256'));
      const body = req.body as Buffer;
      const sha = createHash('sha256').update(body).digest('hex');
      if (sha !== claimed) throw new HttpError(400, 'sheet incomplete or damaged in transit (hash mismatch): send it again');

      const [batch] = await db.select().from(batches).where(and(eq(batches.hubId, hubId), eq(batches.batchId, batchId)));
      if (!batch) throw new HttpError(404, 'create the batch first');
      if (seq >= batch.expected) throw new HttpError(400, `position ${seq} is outside this batch`);
      const [prev] = await db
        .select()
        .from(uploads)
        .where(and(eq(uploads.hubId, hubId), eq(uploads.batchId, batchId), eq(uploads.seq, seq)));
      if (prev) {
        if (prev.sha256 !== sha) throw new HttpError(409, 'a different sheet was already received at this position');
        return res.json({ outcome: 'already_received', sheetId: prev.sheetId });
      }

      // Content-addressed: the same image is stored once, however often it is sent.
      const imageKey = `sheets/${sha}.png`;
      await store.put(imageKey, body, 'image/png');

      const now = clock.now();
      const result = await db.transaction(async (tx) => {
        // Serialise uploads for one (candidate, shift), so two hubs cannot both create it.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${candidateId}), ${batch.shift})`);
        const [again] = await tx
          .select()
          .from(uploads)
          .where(and(eq(uploads.hubId, hubId), eq(uploads.batchId, batchId), eq(uploads.seq, seq)));
        if (again) return { outcome: 'already_received', sheetId: again.sheetId };
        const [existing] = await tx.select().from(sheets).where(and(eq(sheets.candidateId, candidateId), eq(sheets.shift, batch.shift)));
        let outcome: 'new' | 'duplicate' | 'conflict';
        let sheetId: string;
        if (!existing) {
          sheetId = newId();
          outcome = 'new';
          await tx.insert(sheets).values({ id: sheetId, candidateId, shift: batch.shift, sha256: sha, imageKey, status: 'received', hubId, batchId, receivedAt: now });
          await emit(tx, makeEvent('sheet.received', 1, sheetId, 1, { sheetId, candidateId, shift: batch.shift, imageKey, sha256: sha }));
        } else if (existing.sha256 === sha) {
          sheetId = existing.id;
          outcome = 'duplicate';
        } else {
          sheetId = existing.id;
          outcome = 'conflict';
          await tx
            .insert(conflicts)
            .values({ id: newId(), sheetId, sha256: sha, imageKey, hubId, batchId, status: 'open', receivedAt: now })
            .onConflictDoNothing();
          await emit(tx, makeEvent('sheet.conflict', 1, sheetId, 1, { sheetId, candidateId, shift: batch.shift, hubId, batchId, seq }));
        }
        await tx.insert(uploads).values({ hubId, batchId, seq, candidateId, shift: batch.shift, sha256: sha, bytes: body.length, sheetId, outcome, receivedAt: now });
        await tx.update(batches).set({ received: sql`${batches.received} + 1` }).where(and(eq(batches.hubId, hubId), eq(batches.batchId, batchId)));
        return { outcome, sheetId };
      });
      if (result.outcome === 'conflict') await raiseAlert('sheet-conflict', { sheetId: result.sheetId, hubId, batchId, seq });
      res.status(result.outcome === 'new' ? 201 : 200).json(result);
    }),
  );

  app.post(
    '/hub/batches/:batchId/complete',
    h(async (req, res) => {
      const hubId = hubAuth(req);
      const batchId = BatchId.parse(req.params.batchId);
      const [row] = await db.select().from(batches).where(and(eq(batches.hubId, hubId), eq(batches.batchId, batchId)));
      if (!row) throw new HttpError(404, 'no such batch');
      const have = new Set(await receivedSeqs(hubId, batchId));
      const missing = Array.from({ length: row.expected }, (_, i) => i).filter((i) => !have.has(i));
      if (missing.length > 0) throw new HttpError(409, `batch incomplete: ${missing.length} sheets missing (first: ${missing.slice(0, 10).join(', ')})`);
      await db.transaction(async (tx) => {
        const [u] = await tx
          .update(batches)
          .set({ status: 'complete', completedAt: clock.now() })
          .where(and(eq(batches.hubId, hubId), eq(batches.batchId, batchId), eq(batches.status, 'open')))
          .returning();
        if (u) await emit(tx, makeEvent('scan.batch.completed', 1, `${hubId}/${batchId}`, 1, { hubId, batchId, shift: u.shift, centreId: u.centreId, sheets: u.expected }));
      });
      res.json({ status: 'complete', sheets: row.expected });
    }),
  );

  // Attendance from a centre, sent through its district hub, possibly hours late and out of order
  // (scenario 15). Each record is kept as sent; a record already held is ignored, so a resend is
  // harmless. New records are announced once (attendance.recorded); scoring decides from the
  // highest seq per candidate and shift. The same seq with a different status is refused.
  app.post(
    '/hub/attendance',
    h(async (req, res) => {
      const hubId = hubAuth(req);
      const b = z
        .object({
          centreId: z.number().int(),
          shift: z.number().int().min(0).max(2),
          records: z.array(z.object({ candidateId: z.string().uuid(), status: z.enum(['present', 'absent']), seq: z.number().int().min(1) })).min(1).max(5000),
        })
        .parse(req.body);
      const now = clock.now();
      const out = await db.transaction(async (tx) => {
        const fresh = await tx
          .insert(attendance)
          .values(b.records.map((r) => ({ ...r, shift: b.shift, centreId: b.centreId, hubId, receivedAt: now })))
          .onConflictDoNothing()
          .returning({ candidateId: attendance.candidateId, seq: attendance.seq, status: attendance.status });
        const freshKey = new Set(fresh.map((f) => `${f.candidateId}:${f.seq}`));
        const old = b.records.filter((r) => !freshKey.has(`${r.candidateId}:${r.seq}`));
        if (old.length) {
          const held = (await tx.execute(sql`select candidate_id, seq, status from attendance where shift = ${b.shift}
            and (candidate_id, seq) in (select * from unnest(${`{${old.map((r) => r.candidateId).join(',')}}`}::uuid[], ${`{${old.map((r) => r.seq).join(',')}}`}::int[]))`)).rows as { candidate_id: string; seq: number; status: string }[];
          const heldStatus = new Map(held.map((r) => [`${r.candidate_id}:${r.seq}`, r.status]));
          const clash = old.find((r) => heldStatus.get(`${r.candidateId}:${r.seq}`) !== r.status);
          if (clash) throw new HttpError(409, `record ${clash.seq} for a candidate was already received with a different status`);
        }
        if (fresh.length) await emit(tx, makeEvent('attendance.recorded', 1, `${b.centreId}/${b.shift}`, 1, { centreId: b.centreId, shift: b.shift, hubId, records: fresh }));
        return { received: b.records.length, new: fresh.length };
      });
      res.json(out);
    }),
  );

  // Invariant 10: a candidate sees only their own sheet image.
  app.get(
    '/sheets/me/:shift/image',
    requireRole('candidate'),
    h(async (req, res) => {
      const shift = z.coerce.number().int().min(0).max(2).parse(req.params.shift);
      const [s] = await db.select().from(sheets).where(and(eq(sheets.candidateId, req.principal!.candidateId!), eq(sheets.shift, shift)));
      if (!s) throw new HttpError(404, 'no sheet received for you in this shift');
      res.type('image/png').send(await store.get(s.imageKey));
    }),
  );

  app.get(
    '/admin/scanning/stats',
    requireRole('reviewer', 'controller', 'scan_reviewer'),
    h(async (_req, res) => {
      const count = async (s: ReturnType<typeof sql>) => (await db.execute(s)).rows;
      res.json({
        sheetsByStatus: Object.fromEntries((await count(sql`select status, count(*)::int as n from sheets group by status`)).map((r: any) => [r.status, r.n])),
        uploadsByOutcome: Object.fromEntries((await count(sql`select outcome, count(*)::int as n from uploads group by outcome`)).map((r: any) => [r.outcome, r.n])),
        batchesByStatus: Object.fromEntries((await count(sql`select status, count(*)::int as n from batches group by status`)).map((r: any) => [r.status, r.n])),
        openConflicts: ((await count(sql`select count(*)::int as n from conflicts where status = 'open'`))[0] as any).n,
        attendanceRecords: ((await count(sql`select count(*)::int as n from attendance`))[0] as any).n,
      });
    }),
  );

  // ---------------------------------------------------------------- review by people (scenario 8)
  // A sheet the machine could not read waits here. Reviewers claim a few at a time (a lease of
  // REVIEW_LEASE_MS on the platform clock, so a sheet nobody finishes comes back), look at the
  // image and the questions the machine found unclear, and key in what is marked. The answer is
  // announced as sheet.read in the same transaction, exactly once per sheet.
  const leaseMs = envInt('REVIEW_LEASE_MS', 10 * 60_000);
  const sheetReadVersion = envInt('SHEET_READ_VERSION', 1) === 2 ? 2 : 1;
  app.post(
    '/review/claim',
    requireRole('scan_reviewer', 'reviewer'),
    h(async (req, res) => {
      const { limit } = z.object({ limit: z.number().int().min(1).max(100).default(20) }).parse(req.body ?? {});
      // Read fresh: a lease decision must not use a clock that has not yet heard of a jump.
      const nowMs = await clock.freshNowMs();
      const now = new Date(nowMs).toISOString();
      const until = new Date(nowMs + leaseMs).toISOString();
      const rows = (await db.execute(sql`update sheets set review_claimed_by = ${req.principal!.sub}, review_claimed_until = ${until}::timestamptz
        where id in (select id from sheets where status = 'needs_review' and (review_claimed_until is null or review_claimed_until < ${now}::timestamptz)
          order by received_at, id limit ${limit} for update skip locked)
        returning id as "sheetId", shift, problem`)).rows;
      res.json({ claimedUntil: until, sheets: rows });
    }),
  );

  app.get(
    '/review/sheets/:id/image',
    requireRole('scan_reviewer', 'reviewer'),
    h(async (req, res) => {
      const [s] = await db.select().from(sheets).where(eq(sheets.id, z.string().uuid().parse(req.params.id)));
      if (!s) throw new HttpError(404, 'no such sheet');
      res.type('image/png').send(await store.get(s.imageKey));
    }),
  );

  const Marks = z.array(z.string().regex(/^A?B?C?D?$/)).length(QUESTIONS);
  app.post(
    '/review/sheets/:id',
    requireRole('scan_reviewer', 'reviewer'),
    h(async (req, res) => {
      const id = z.string().uuid().parse(req.params.id);
      const marks = Marks.parse((req.body as { marks?: unknown }).marks);
      const answers = marks.map((m) => (m.length === 0 ? '-' : m.length === 1 ? m : '*')).join('');
      const me = req.principal!.sub;
      const at = new Date(await clock.freshNowMs());
      const out = await db.transaction(async (tx) => {
        const [u] = await tx.update(sheets)
          .set({ status: 'read', answers, reviewedBy: me, reviewedAt: at, readAt: at, reviewClaimedUntil: null })
          .where(and(eq(sheets.id, id), eq(sheets.status, 'needs_review'), eq(sheets.reviewClaimedBy, me), sql`${sheets.reviewClaimedUntil} >= ${at.toISOString()}::timestamptz`))
          .returning();
        if (u) {
          const ev = sheetReadEvent(sheetReadVersion, { sheetId: id, candidateId: u.candidateId, shift: u.shift, imageKey: u.imageKey, sha256: u.sha256, answers, marks });
          await emit(tx, makeEvent('sheet.read', ev.version, id, 1, ev.payload));
          return { status: 201, body: { sheetId: id, read: true } };
        }
        const [s] = await tx.select().from(sheets).where(eq(sheets.id, id));
        if (!s) return { status: 404, body: { error: 'no such sheet' } };
        // The same answer again (a retry) is accepted and changes nothing; a different one is refused.
        if (s.status === 'read' && s.reviewedBy && s.answers === answers) return { status: 200, body: { sheetId: id, read: true, already: true } };
        if (s.status === 'read') return { status: 409, body: { error: 'this sheet was already reviewed with different answers' } };
        return { status: 409, body: { error: 'claim the sheet first (or your claim has expired)' } };
      });
      res.status(out.status).json(out.body);
    }),
  );

  // Progress of the review queue.
  app.get(
    '/admin/review/stats',
    requireRole('scan_reviewer', 'reviewer', 'controller'),
    h(async (_req, res) => {
      const now = new Date(await clock.freshNowMs()).toISOString();
      const r = (await db.execute(sql`select
        count(*) filter (where status = 'needs_review')::int as waiting,
        count(*) filter (where status = 'needs_review' and review_claimed_until >= ${now}::timestamptz)::int as claimed,
        count(*) filter (where reviewed_by is not null)::int as reviewed,
        count(distinct reviewed_by)::int as reviewers
        from sheets`)).rows[0];
      res.json(r);
    }),
  );

  // One sheet's record (for staff and the runner); never the image itself.
  app.get(
    '/admin/sheets',
    requireRole('reviewer', 'scan_reviewer'),
    h(async (req, res) => {
      const { candidateId, status, limit } = z
        .object({ candidateId: z.string().uuid().optional(), status: z.string().optional(), limit: z.coerce.number().int().min(1).max(10_000).default(100) })
        .parse(req.query);
      const rows = await db
        .select({ id: sheets.id, candidateId: sheets.candidateId, shift: sheets.shift, status: sheets.status, sha256: sheets.sha256, imageKey: sheets.imageKey, answers: sheets.answers, problem: sheets.problem })
        .from(sheets)
        .where(and(candidateId ? eq(sheets.candidateId, candidateId) : undefined, status ? eq(sheets.status, status) : undefined))
        .limit(limit);
      res.json({ sheets: rows });
    }),
  );

  // Invariant 4, scanning side: every upload maps to a held sheet, every sheet's image is stored, none is stuck unread.
  app.get(
    '/admin/invariants',
    requireRole('reviewer'),
    h(async (_req, res) => {
      const q = async (s: ReturnType<typeof sql>) => ((await db.execute(s)).rows[0] as { n: number }).n;
      const checks = {
        sheets: await q(sql`select count(*)::int as n from sheets`),
        uploads: await q(sql`select count(*)::int as n from uploads`),
        uploadsWithoutSheet: await q(sql`select count(*)::int as n from uploads u where not exists (select 1 from sheets s where s.id = u.sheet_id)`),
        twoSheetsForOneCandidateShift: await q(sql`select count(*)::int as n from (select 1 from sheets group by candidate_id, shift having count(*) > 1) x`),
        sheetsNotYetRead: await q(sql`select count(*)::int as n from sheets where status = 'received'`),
        distinctImages: await q(sql`select count(*)::int as n from (select sha256 from sheets union select sha256 from conflicts) x`),
        imageObjectsStored: await store.count('sheets/'),
        uploadHashNotMatchingSheet: await q(sql`select count(*)::int as n from uploads u join sheets s on s.id = u.sheet_id
          where u.outcome in ('new', 'duplicate') and u.sha256 <> s.sha256`),
      };
      const ok =
        checks.uploadsWithoutSheet === 0 &&
        checks.twoSheetsForOneCandidateShift === 0 &&
        checks.sheetsNotYetRead === 0 &&
        checks.uploadHashNotMatchingSheet === 0 &&
        checks.imageObjectsStored >= checks.distinctImages;
      res.json({ ok, checks });
    }),
  );

  addAdminRoutes(app, db, [], [store]);
  addFaultRoutes(app, redis, ['scan-worker']);
  finishApp(app);
  listen(app, envInt('PORT', 8080));
}
