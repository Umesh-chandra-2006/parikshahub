// Notifications service: tells candidates by SMS and WhatsApp, and departments by webhook.
//
// A notice becomes one delivery row per candidate and channel. The channel
// workers (sms-worker, whatsapp-worker) pull from that table at their vendor's
// rate, urgent first. The unique (notice, candidate, channel) row means nobody
// can get the same notice twice on one channel (invariant 9).
//
// SMS cannot reach 9 lakh in 30 minutes at 100 a second, so a notice puts the
// first SMS_RATE x NOTICE_DEADLINE recipients on SMS and the rest on WhatsApp.
// The SMS vendor silently drops some messages: if no receipt arrives within
// SMS_RECEIPT_WINDOW_MS (platform clock), that person is moved to WhatsApp,
// never sent the SMS again. Rates and windows are configuration.
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { boot } from '../../lib/service.js';
import { env, envInt } from '../../lib/config.js';
import { consume } from '../../lib/bus.js';
import { finishApp, h, HttpError, listen, makeApp, requireRole } from '../../lib/http.js';
import { clock } from '../../lib/clock.js';
import { firstTime } from '../../lib/outbox.js';
import { addAdminRoutes, addFaultRoutes } from '../../lib/admin.js';
import { hmacHex, safeEqualHex } from '../../lib/auth.js';
import { raiseAlert } from '../../lib/alerts.js';
import { newId } from '../../lib/trace.js';
import { log } from '../../lib/log.js';
import type { Db, Tx } from '../../lib/db.js';
import { deliveries, notices, recipients, webhooks } from './schema.js';

export function config() {
  return {
    smsRatePerSec: envInt('SMS_RATE_PER_SEC', 100),
    whatsappRatePerSec: envInt('WHATSAPP_RATE_PER_SEC', 400),
    noticeDeadlineMs: envInt('NOTICE_DEADLINE_MS', 30 * 60_000),
    smsReceiptWindowMs: envInt('SMS_RECEIPT_WINDOW_MS', 2 * 60_000),
    whatsappReceiptWindowMs: envInt('WHATSAPP_RECEIPT_WINDOW_MS', 10 * 60_000),
    departments: env('DEPARTMENTS', 'D01').split(','),
  };
}

type NoticeIn = { key: string; kind: string; text: string; priority: 'urgent' | 'bulk'; candidateIds?: string[] };

/** Creates a notice and its deliveries once; the same key returns the existing notice. */
export async function createNotice(tx: Tx | Db, n: NoticeIn): Promise<{ id: string; created: boolean }> {
  const cfg = config();
  const id = newId();
  const ins = await tx
    .insert(notices)
    .values({ id, key: n.key, kind: n.kind, text: n.text, priority: n.priority, recipients: 0, createdAt: clock.now() })
    .onConflictDoNothing()
    .returning({ id: notices.id });
  if (ins.length === 0) {
    const [old] = await tx.select({ id: notices.id }).from(notices).where(eq(notices.key, n.key));
    return { id: old.id, created: false };
  }
  const smsCapacity = Math.floor((cfg.smsRatePerSec * cfg.noticeDeadlineMs) / 1000);
  const prio = n.priority === 'urgent' ? 0 : 1;
  const filter = n.candidateIds ? sql`where r.candidate_id = any(${`{${n.candidateIds.join(',')}}`}::uuid[])` : sql``;
  const r = await tx.execute(sql`insert into deliveries (notice_id, candidate_id, channel, prio, status)
    select ${id}::uuid, r.candidate_id,
      case when row_number() over (order by r.application_no) <= ${smsCapacity} then 'sms' else 'whatsapp' end, ${prio}, 'queued'
    from recipients r ${filter} returning 1`);
  await tx.update(notices).set({ recipients: r.rows.length }).where(eq(notices.id, id));
  return { id, created: true };
}

export async function main(): Promise<void> {
  const { db, bus, redis } = await boot({ service: 'notifications', relay: true });
  const cfg = config();
  const vendorKeys: Record<string, string> = { sms: env('VENDOR_KEY_SMS'), whatsapp: env('VENDOR_KEY_WHATSAPP') };

  // Everyone who applied can be told; phones stay in applications.
  await consume(bus, {
    queue: 'notifications.recipients',
    bindings: ['application.submitted', 'applications.imported'],
    prefetch: 4,
    handler: async (e) => {
      const list = e.type === 'applications.imported' ? (e.payload as { candidates: any[] }).candidates : [e.payload as any];
      await db.transaction(async (tx) => {
        if (!(await firstTime(tx, 'notifications.recipients', e.eventId))) return;
        await tx.insert(recipients).values(list.map((c) => ({ candidateId: c.candidateId, applicationNo: c.applicationNo }))).onConflictDoNothing();
      });
    },
  });

  // Events that someone must be told about.
  await consume(bus, {
    queue: 'notifications.events',
    bindings: ['candidates.moved', 'result.publication.scheduled', 'selections.published'],
    prefetch: 2,
    handler: async (e) => {
      const p = e.payload as any;
      await db.transaction(async (tx) => {
        if (!(await firstTime(tx, 'notifications.events', e.eventId))) return;
        if (e.type === 'candidates.moved') {
          // One notice per cancellation: each moved candidate is told once, urgently.
          await createNotice(tx, {
            key: `moved:${p.moveId}`,
            kind: 'centre-changed',
            text: `ParikshaHub: your exam centre has changed (${p.reason}). Download your new admit card; the old one is no longer valid.`,
            priority: 'urgent',
            candidateIds: (p.moves as { candidateId: string }[]).map((m) => m.candidateId),
          });
        }
        const unchanged = e.type === 'selections.published' && p.previousRevision !== null && p.added.length === 0 && p.withdrawn.length === 0;
        if (e.type === 'selections.published' && !unchanged) {
          // The department's selection for this revision: whom it gained and lost, and why. Sent at the
          // announced minute (nobody sees a result early), retried until the department acknowledges it.
          // A revision that does not change this department's selection is not sent to it.
          await tx
            .insert(webhooks)
            .values({ departmentId: p.departmentId, key: `selection:${p.revision}`, body: { type: 'selections.published', ...p }, status: 'pending', nextAt: new Date(p.announceAt) })
            .onConflictDoNothing();
        }
        if (e.type === 'result.publication.scheduled') {
          for (const d of cfg.departments) {
            await tx
              .insert(webhooks)
              .values({ departmentId: d, key: `publication:${p.revision}`, body: { type: 'result.publication.scheduled', revision: p.revision, kind: p.kind, normVersion: p.normVersion, meritHash: p.meritHash, announceAt: p.announceAt, reason: p.reason }, status: 'pending', nextAt: clock.now() })
              .onConflictDoNothing();
          }
        }
      });
    },
  });

  // No receipt within the window: SMS moves to WhatsApp (never resent on SMS); WhatsApp raises an alert.
  setInterval(() => {
    void (async () => {
      const now = await clock.freshNowMs();
      const smsCut = new Date(now - cfg.smsReceiptWindowMs).toISOString();
      const moved = await db.execute(sql`with x as (
          update deliveries set status = 'no_receipt' where id in (select id from deliveries where channel = 'sms' and status = 'sent' and sent_at < ${smsCut}::timestamptz limit 20000)
          returning notice_id, candidate_id, prio)
        insert into deliveries (notice_id, candidate_id, channel, prio, status)
        select notice_id, candidate_id, 'whatsapp', prio, 'queued' from x on conflict do nothing returning 1`);
      if (moved.rows.length) log.info('no SMS receipt in the window: moved to WhatsApp', { n: moved.rows.length });
      const waCut = new Date(now - cfg.whatsappReceiptWindowMs).toISOString();
      const lost = await db.execute(sql`update deliveries set status = 'no_receipt' where channel = 'whatsapp' and status = 'sent' and sent_at < ${waCut}::timestamptz returning notice_id`);
      if (lost.rows.length) await raiseAlert('notice-unreached', { channel: 'whatsapp', n: lost.rows.length });
    })().catch((err) => log.error('receipt sweep failed', { err: String(err) }));
  }, 1000).unref();

  const app = makeApp();

  const NoticeBody = z.object({
    key: z.string().min(3).max(200),
    kind: z.string().min(1).max(50),
    text: z.string().min(1).max(300),
    priority: z.enum(['urgent', 'bulk']).default('bulk'),
    candidateIds: z.array(z.string().uuid()).max(100_000).optional(),
  });
  app.post(
    '/admin/notices',
    requireRole('controller', 'reviewer'),
    h(async (req, res) => {
      const n = NoticeBody.parse(req.body);
      const r = await db.transaction((tx) => createNotice(tx, n));
      const [row] = await db.select().from(notices).where(eq(notices.id, r.id));
      res.status(r.created ? 201 : 200).json({ ...row, created: r.created });
    }),
  );

  async function progress(id: string) {
    const [n] = await db.select().from(notices).where(eq(notices.id, id));
    if (!n) throw new HttpError(404, 'no such notice');
    const by = (await db.execute(sql`select channel, status, count(*)::int as n from deliveries where notice_id = ${id} group by 1, 2`)).rows as any[];
    const one = async (q: ReturnType<typeof sql>) => ((await db.execute(q)).rows[0] as { n: number }).n;
    const reached = await one(sql`select count(distinct candidate_id)::int as n from deliveries where notice_id = ${id} and status = 'delivered'`);
    const open = await one(sql`select count(*)::int as n from deliveries where notice_id = ${id} and status in ('queued', 'sending', 'sent')`);
    const fallbacks = await one(sql`select count(*)::int as n from deliveries s where s.notice_id = ${id} and s.channel = 'sms' and s.status = 'no_receipt'
      and exists (select 1 from deliveries w where w.notice_id = s.notice_id and w.candidate_id = s.candidate_id and w.channel = 'whatsapp')`);
    const late = await one(sql`select coalesce(sum(late_receipts), 0)::int as n from deliveries where notice_id = ${id}`);
    const t = (await db.execute(sql`select min(sent_at) as first, max(receipt_at) as last from deliveries where notice_id = ${id}`)).rows[0] as any;
    return { notice: n, byChannel: by, reached, unreached: n.recipients - reached, open, smsFallbacksToWhatsapp: fallbacks, lateReceipts: late, firstSentAt: t.first, lastReceiptAt: t.last, config: cfg };
  }
  app.get('/admin/notices', requireRole('controller', 'reviewer', 'helpdesk'), h(async (req, res) => {
    const key = z.string().min(1).parse(req.query.key);
    const [n] = await db.select().from(notices).where(eq(notices.key, key));
    if (!n) throw new HttpError(404, 'no notice with that key');
    res.json(await progress(n.id));
  }));
  app.get('/admin/notices/:id', requireRole('controller', 'reviewer', 'helpdesk'), h(async (req, res) => res.json(await progress(z.string().uuid().parse(req.params.id)))));

  // The SMS deliveries that got no receipt (their vendor references), for comparison with the vendor's own record.
  app.get(
    '/admin/notices/:id/no-receipt',
    requireRole('reviewer'),
    h(async (req, res) => {
      const rows = (await db.execute(sql`select channel, id from deliveries where notice_id = ${z.string().uuid().parse(req.params.id)} and status = 'no_receipt'`)).rows as any[];
      res.json({ refs: rows.map((r) => ({ channel: r.channel, ref: `D${r.id}` })) });
    }),
  );

  // Delivery receipts from the vendors, signed with each vendor's key.
  app.post(
    '/receipts/:channel',
    h(async (req, res) => {
      const channel = z.enum(['sms', 'whatsapp']).parse(req.params.channel);
      const sig = req.header('x-vendor-signature') ?? '';
      if (!/^[0-9a-f]+$/.test(sig) || !safeEqualHex(sig, hmacHex(vendorKeys[channel], JSON.stringify(req.body)))) throw new HttpError(401, 'bad signature');
      const { ref } = z.object({ ref: z.string().regex(/^D\d+$/), status: z.literal('delivered') }).parse(req.body);
      const id = Number(ref.slice(1));
      const now = clock.now();
      const [d] = await db
        .update(deliveries)
        .set({ status: 'delivered', receiptAt: now })
        .where(and(eq(deliveries.id, id), eq(deliveries.channel, channel), sql`${deliveries.status} in ('sending', 'sent')`))
        .returning({ id: deliveries.id });
      // A receipt after the window (already moved to the other channel) is recorded and nothing else.
      if (!d) await db.update(deliveries).set({ lateReceipts: sql`${deliveries.lateReceipts} + 1` }).where(and(eq(deliveries.id, id), eq(deliveries.channel, channel)));
      res.json({ ok: true });
    }),
  );

  app.get('/admin/webhooks', requireRole('reviewer', 'controller'), h(async (_req, res) => res.json(await db.select().from(webhooks).orderBy(webhooks.id).limit(500))));

  // Invariant 9 over every notice.
  app.get(
    '/admin/invariants',
    requireRole('reviewer'),
    h(async (_req, res) => {
      const list = await db.select().from(notices);
      const one = async (q: ReturnType<typeof sql>) => ((await db.execute(q)).rows[0] as { n: number }).n;
      let unreachedSettled = 0, stillOpen = 0;
      for (const n of list) {
        const p = await progress(n.id);
        stillOpen += p.open;
        if (p.open === 0) unreachedSettled += p.unreached;
      }
      const checks = {
        notices: list.length,
        deliveries: await one(sql`select count(*)::int as n from deliveries`),
        twoDeliveriesOnOneChannel: await one(sql`select count(*)::int as n from (select 1 from deliveries group by notice_id, candidate_id, channel having count(*) > 1) x`),
        smsAndWhatsappBothDeliveredForOneNotice: await one(sql`select count(*)::int as n from (select 1 from deliveries where status = 'delivered' group by notice_id, candidate_id having count(*) > 1) x`),
        stillOpen,
        unreachedAfterAllChannels: unreachedSettled,
        webhooksPending: await one(sql`select count(*)::int as n from webhooks where status <> 'delivered'`),
      };
      res.json({ applicable: list.length > 0, ok: checks.twoDeliveriesOnOneChannel === 0 && checks.unreachedAfterAllChannels === 0 && checks.stillOpen === 0, checks });
    }),
  );

  app.get('/admin/notifications/stats', requireRole('reviewer', 'controller'), h(async (_req, res) => {
    res.json((await db.execute(sql`select (select count(*)::int from recipients) as recipients, (select count(*)::int from notices) as notices`)).rows[0]);
  }));

  addAdminRoutes(app, db);
  addFaultRoutes(app, redis, ['sms-worker', 'whatsapp-worker', 'webhook-worker']);
  finishApp(app);
  listen(app, envInt('PORT', 8080));
}
