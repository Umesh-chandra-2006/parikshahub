// Applications service: owns candidates, their logins and staff logins.
// Publishes application.submitted (one) and applications.imported (a batch).
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { boot } from '../../lib/service.js';
import { env, envInt } from '../../lib/config.js';
import { checkPassword, hashPassword, signToken, type Role } from '../../lib/auth.js';
import { finishApp, h, HttpError, listen, makeApp, requireRole } from '../../lib/http.js';
import { clock } from '../../lib/clock.js';
import { makeEvent } from '../../lib/envelope.js';
import { emit } from '../../lib/outbox.js';
import { newId } from '../../lib/trace.js';
import { addAdminRoutes } from '../../lib/admin.js';
import { openStore } from '../../lib/storage.js';
import express from 'express';
import { inArray } from 'drizzle-orm';
import { candidates, staffUsers } from './schema.js';

const STAFF: { username: string; role: Role; departmentId?: string }[] = [
  { username: 'controller', role: 'controller' },
  { username: 'finance', role: 'finance' },
  { username: 'scan-reviewer', role: 'scan_reviewer' },
  { username: 'scan-reviewer-2', role: 'scan_reviewer' },
  { username: 'scan-reviewer-3', role: 'scan_reviewer' },
  { username: 'subject-expert', role: 'subject_expert' },
  { username: 'helpdesk', role: 'helpdesk' },
  { username: 'department', role: 'department', departmentId: 'D01' },
  { username: 'reviewer', role: 'reviewer' },
];

const Application = z.object({
  name: z.string().min(1).max(100),
  dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  phone: z.string().min(6).max(20),
  prefs: z.array(z.number().int().min(1).max(99)).length(3),
  needsGroundFloor: z.boolean().default(false),
  needsScribe: z.boolean().default(false),
  feeWaiver: z.boolean().default(false),
});

/** What other services need. Name, phone and date of birth stay here. */
function publicView(c: typeof candidates.$inferSelect) {
  return {
    candidateId: c.id,
    applicationNo: c.applicationNo,
    appliedAt: c.appliedAt.toISOString(),
    prefs: [c.pref1, c.pref2, c.pref3],
    needsGroundFloor: c.needsGroundFloor,
    needsScribe: c.needsScribe,
    feeWaiver: c.feeWaiver,
  };
}

function toRow(a: z.infer<typeof Application>, appliedAt: Date, passwordHash: string | null) {
  return {
    id: newId(),
    name: a.name,
    dob: a.dob,
    phone: a.phone,
    pref1: a.prefs[0],
    pref2: a.prefs[1],
    pref3: a.prefs[2],
    // A scribe is only useful in a ground-floor room, so a scribe need implies it.
    needsGroundFloor: a.needsGroundFloor || a.needsScribe,
    needsScribe: a.needsScribe,
    feeWaiver: a.feeWaiver,
    appliedAt,
    passwordHash,
  };
}

export async function main(): Promise<void> {
  const { db } = await boot({ service: 'applications', relay: true });
  const photos = await openStore('photos');
  const sessionKey = env('SESSION_KEY');

  // Staff demo logins. Their password is public on the demo site; see CLAUDE.md.
  const demoHash = hashPassword(env('DEMO_PASSWORD'));
  for (const s of STAFF) {
    await db
      .insert(staffUsers)
      .values({ ...s, passwordHash: demoHash })
      .onConflictDoNothing();
  }

  const app = makeApp();

  app.post(
    '/applications',
    h(async (req, res) => {
      const body = Application.extend({ password: z.string().min(8) }).parse(req.body);
      if (new Set(body.prefs).size !== 3) throw new HttpError(400, 'three different districts are required');
      const row = toRow(body, clock.now(), hashPassword(body.password));
      const created = await db.transaction(async (tx) => {
        const [c] = await tx.insert(candidates).values(row).returning();
        await emit(tx, makeEvent('application.submitted', 1, c.id, 1, publicView(c)));
        return c;
      });
      const token = signToken(sessionKey, { sub: created.applicationNo, role: 'candidate', candidateId: created.id });
      res.status(201).json({ candidateId: created.id, applicationNo: created.applicationNo, token });
    }),
  );

  app.post(
    '/auth/login',
    h(async (req, res) => {
      const { username, password } = z.object({ username: z.string(), password: z.string() }).parse(req.body);
      const [staff] = await db.select().from(staffUsers).where(eq(staffUsers.username, username));
      if (staff && checkPassword(password, staff.passwordHash)) {
        const role = staff.role as Role;
        return res.json({ token: signToken(sessionKey, { sub: username, role, departmentId: staff.departmentId ?? undefined }), role });
      }
      const [c] = await db.select().from(candidates).where(eq(candidates.applicationNo, username));
      if (c?.passwordHash && checkPassword(password, c.passwordHash)) {
        return res.json({ token: signToken(sessionKey, { sub: username, role: 'candidate', candidateId: c.id }), role: 'candidate' });
      }
      throw new HttpError(401, 'wrong username or password');
    }),
  );

  // Invariant 10: a candidate sees only their own record.
  app.get(
    '/candidates/:id',
    requireRole('candidate', 'helpdesk', 'controller'),
    h(async (req, res) => {
      const p = req.principal!;
      const id = req.params.id === 'me' ? p.candidateId : req.params.id;
      if (p.role === 'candidate' && id !== p.candidateId) throw new HttpError(403, 'forbidden');
      if (!id || !z.string().uuid().safeParse(id).success) throw new HttpError(404, 'not found');
      const [c] = await db.select().from(candidates).where(eq(candidates.id, id));
      if (!c) throw new HttpError(404, 'not found');
      const { passwordHash: _ph, ...rest } = c;
      // Helpdesk sees status-level details only, not date of birth or phone.
      if (p.role === 'helpdesk') return res.json({ ...publicView(c), name: c.name });
      res.json(rest);
    }),
  );

  // Bulk import used to load demo and scale-test data (up to 2,000 per call, under the Postgres parameter limit).
  app.post(
    '/admin/applications/bulk',
    requireRole('controller', 'reviewer'),
    h(async (req, res) => {
      const items = z
        .array(Application.extend({ appliedAt: z.string().datetime() }))
        .max(2000)
        .parse(req.body.applications);
      const rows = items.map((a) => toRow(a, new Date(a.appliedAt), null));
      const created = await db.transaction(async (tx) => {
        const out = await tx.insert(candidates).values(rows).returning();
        for (let i = 0; i < out.length; i += 1000) {
          const chunk = out.slice(i, i + 1000);
          await emit(tx, makeEvent('applications.imported', 1, chunk[0].id, 1, { candidates: chunk.map(publicView) }));
        }
        return out;
      });
      res.status(201).json({ created: created.map((c) => ({ candidateId: c.id, applicationNo: c.applicationNo })) });
    }),
  );

  // A candidate uploads or replaces their photo (PNG or JPEG, up to 2 MB). The
  // file goes to object storage; the event tells admit cards to reissue.
  app.put(
    '/candidates/me/photo',
    requireRole('candidate'),
    express.raw({ type: ['image/png', 'image/jpeg'], limit: '2mb' }),
    h(async (req, res) => {
      const id = req.principal!.candidateId!;
      if (!Buffer.isBuffer(req.body) || req.body.length < 8) throw new HttpError(400, 'send the photo as image/png or image/jpeg');
      const isPng = req.body.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const isJpeg = req.body[0] === 0xff && req.body[1] === 0xd8;
      if (!isPng && !isJpeg) throw new HttpError(400, 'not a PNG or JPEG file');
      const [c] = await db.select().from(candidates).where(eq(candidates.id, id));
      if (!c) throw new HttpError(404, 'not found');
      const next = c.photoVersion + 1;
      const key = `${id}/${next}.${isPng ? 'png' : 'jpg'}`;
      await photos.put(key, req.body, isPng ? 'image/png' : 'image/jpeg');
      await db.transaction(async (tx) => {
        const [u] = await tx
          .update(candidates)
          .set({ photoKey: key, photoVersion: next, version: sql`${candidates.version} + 1` })
          .where(eq(candidates.id, id))
          .returning();
        await emit(tx, makeEvent('candidate.photo.changed', 1, id, u.version, { candidateId: id, photoVersion: next }));
      });
      res.json({ photoVersion: next });
    }),
  );

  // Internal: what an admit card prints (name and photo). Other services never
  // receive the name or photo in events; the card-worker asks here, by ID.
  app.post(
    '/internal/card-details',
    requireRole('service'),
    h(async (req, res) => {
      const ids = z.array(z.string().uuid()).max(500).parse(req.body.candidateIds);
      const rows = ids.length ? await db.select().from(candidates).where(inArray(candidates.id, ids)) : [];
      const out = [];
      for (const c of rows) {
        const photo = c.photoKey ? (await photos.get(c.photoKey)).toString('base64') : null;
        out.push({ candidateId: c.id, applicationNo: c.applicationNo, name: c.name, photoVersion: c.photoVersion, photo });
      }
      res.json({ candidates: out });
    }),
  );

  // Internal: phone numbers, only for the notification channel workers, only at send time.
  app.post(
    '/internal/contacts',
    requireRole('service'),
    h(async (req, res) => {
      if (!['sms-worker', 'whatsapp-worker'].includes(req.principal!.sub)) throw new HttpError(403, 'only the notification workers may read phone numbers');
      const ids = z.array(z.string().uuid()).max(1000).parse(req.body.candidateIds);
      const rows = ids.length ? await db.select({ candidateId: candidates.id, phone: candidates.phone }).from(candidates).where(inArray(candidates.id, ids)) : [];
      res.json({ contacts: rows });
    }),
  );

  // Internal: the date of birth breaks merit ties (brief: fewer wrong answers,
  // then earlier date of birth). Scoring asks for it only when ranking.
  app.post(
    '/internal/merit-data',
    requireRole('service'),
    h(async (req, res) => {
      const ids = z.array(z.string().uuid()).max(5000).parse(req.body.candidateIds);
      const rows = ids.length
        ? await db
            .select({ candidateId: candidates.id, applicationNo: candidates.applicationNo, dob: candidates.dob })
            .from(candidates)
            .where(inArray(candidates.id, ids))
        : [];
      res.json({ candidates: rows });
    }),
  );

  app.get(
    '/admin/stats',
    requireRole('reviewer', 'controller'),
    h(async (_req, res) => {
      const r = await db.execute(sql`select count(*)::int as candidates from candidates`);
      res.json(r.rows[0]);
    }),
  );

  addAdminRoutes(app, db, ['staff_users'], [photos]);
  finishApp(app);
  listen(app, envInt('PORT', 8080));
}
