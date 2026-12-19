// Channel workers (belong to notifications; use only its database):
//   sms-worker, whatsapp-worker   pull queued deliveries at the vendor's rate
//                                 (urgent first) and send them
//   webhook-worker                sends department webhooks, retrying with back-off
//
// Crash safety: each message goes to the vendor with its delivery ID as the
// idempotency reference. A worker killed after the vendor accepted a message,
// but before marking it sent, sends it again with the same reference, and the
// vendor does not deliver it twice.
import { and, eq, inArray, sql } from 'drizzle-orm';
import { boot } from '../lib/service.js';
import { env, envInt } from '../lib/config.js';
import { clock } from '../lib/clock.js';
import { hmacHex, serviceToken } from '../lib/auth.js';
import { countJobAndMaybeCrash } from '../lib/crash.js';
import { currentTrace } from '../lib/trace.js';
import { log } from '../lib/log.js';
import { deliveries, notices, webhooks } from '../services/notifications/schema.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function main(): Promise<void> {
  const component = process.env.COMPONENT ?? 'sms-worker';
  const { db, redis } = await boot({ service: 'notifications', relay: false });
  if (component === 'webhook-worker') return webhookLoop(db);
  const channel = component === 'whatsapp-worker' ? 'whatsapp' : 'sms';
  const rate = envInt(channel === 'sms' ? 'SMS_RATE_PER_SEC' : 'WHATSAPP_RATE_PER_SEC', channel === 'sms' ? 100 : 400);
  const vendorUrl = env(channel === 'sms' ? 'SMS_VENDOR_URL' : 'WHATSAPP_VENDOR_URL');
  const vendorKey = env(channel === 'sms' ? 'VENDOR_KEY_SMS' : 'VENDOR_KEY_WHATSAPP');
  const applicationsUrl = env('APPLICATIONS_URL', 'http://applications:8080');
  const sessionKey = env('SESSION_KEY');
  const texts = new Map<string, string>();

  async function phones(ids: string[]): Promise<Map<string, string>> {
    const r = await fetch(`${applicationsUrl}/internal/contacts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${serviceToken(sessionKey, component)}`, 'x-trace-id': currentTrace().traceId },
      body: JSON.stringify({ candidateIds: ids }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) throw new Error(`applications contacts: HTTP ${r.status}`);
    return new Map(((await r.json()) as { contacts: { candidateId: string; phone: string }[] }).contacts.map((c) => [c.candidateId, c.phone]));
  }

  // Rows a dead worker left "sending" go back to the queue (the vendor reference makes a resend safe).
  setInterval(() => {
    void db
      .update(deliveries)
      .set({ status: 'queued' })
      .where(and(eq(deliveries.channel, channel), eq(deliveries.status, 'sending'), sql`${deliveries.claimedAt} < ${new Date(clock.nowMs() - 30_000).toISOString()}::timestamptz`))
      .catch(() => {});
  }, 10_000).unref();

  // Ten ticks a second, each sending at most rate/10 messages, so the vendor's limit is never exceeded.
  const perTick = rate / 10;
  let budget = 0;
  for (;;) {
    const tickStart = process.hrtime.bigint();
    budget = Math.min(budget + perTick, perTick * 2);
    const n = Math.floor(budget);
    if (n > 0) {
      try {
        budget -= await sendSome(n);
      } catch (e) {
        log.warn('send tick failed', { err: String(e) });
        await sleep(500);
      }
    }
    const spent = Number(process.hrtime.bigint() - tickStart) / 1e6;
    await sleep(Math.max(0, 100 - spent));
  }

  async function sendSome(n: number): Promise<number> {
    const claimed = (
      await db.execute(sql`update deliveries set status = 'sending', claimed_at = ${clock.now().toISOString()}::timestamptz, attempts = attempts + 1
        where id in (select id from deliveries where channel = ${channel} and status = 'queued' order by prio, id limit ${n} for update skip locked)
        returning id, notice_id, candidate_id`)
    ).rows as { id: number; notice_id: string; candidate_id: string }[];
    if (claimed.length === 0) return 0;
    for (const c of claimed) {
      if (!texts.has(c.notice_id)) {
        const [nt] = await db.select({ text: notices.text }).from(notices).where(eq(notices.id, c.notice_id));
        texts.set(c.notice_id, nt.text);
      }
    }
    let contacts: Map<string, string>;
    try {
      contacts = await phones([...new Set(claimed.map((c) => c.candidate_id))]);
    } catch (e) {
      await db.update(deliveries).set({ status: 'queued' }).where(inArray(deliveries.id, claimed.map((c) => c.id)));
      throw e;
    }
    let sent = 0;
    await Promise.all(
      claimed.map(async (c) => {
        const ref = `D${c.id}`;
        const to = contacts.get(c.candidate_id);
        let ok = false;
        let providerId: string | null = null;
        if (to) {
          const body = JSON.stringify({ ref, to, noticeId: c.notice_id, text: texts.get(c.notice_id) });
          const r = await fetch(`${vendorUrl}/send`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': vendorKey }, body, signal: AbortSignal.timeout(10_000) }).catch(() => null);
          if (r?.ok) {
            ok = true;
            providerId = ((await r.json()) as { messageId: string }).messageId;
            // Crash switch: the vendor has the message, we have not recorded it yet.
            await countJobAndMaybeCrash(redis, component);
          }
        }
        if (ok) {
          sent++;
          // Only from "sending": a receipt that already arrived (delivered) is never overwritten.
          await db.update(deliveries).set({ status: 'sent', providerId, sentAt: clock.now() }).where(and(eq(deliveries.id, c.id), eq(deliveries.status, 'sending')));
        } else {
          await db.update(deliveries).set({ status: 'queued' }).where(and(eq(deliveries.id, c.id), eq(deliveries.status, 'sending')));
        }
      }),
    );
    void sent;
    return claimed.length; // every attempt counts against the rate, accepted or not
  }
}

/** Department webhooks: each department has its own signing key; failures back off up to a minute. */
async function webhookLoop(db: Awaited<ReturnType<typeof boot>>['db']): Promise<never> {
  const deptUrl = env('DEPARTMENT_URL', 'http://department-sim:8080');
  for (;;) {
    const due = (
      // Oldest first per department: a department that was down gets its notices in the order they were made.
      await db.execute(sql`select * from webhooks w where status = 'pending' and next_at <= ${clock.now().toISOString()}::timestamptz
        and id = (select min(id) from webhooks x where x.department_id = w.department_id and x.status = 'pending') order by id limit 20`)
    ).rows as any[];
    for (const w of due) {
      const key = env(`DEPT_KEY_${w.department_id}`);
      const body = JSON.stringify(w.body);
      const r = await fetch(`${deptUrl}/webhooks/${w.department_id}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-signature': hmacHex(key, body), 'x-idempotency-key': w.key },
        body,
        signal: AbortSignal.timeout(10_000),
      }).catch(() => null);
      if (r?.ok) {
        await db.update(webhooks).set({ status: 'delivered', deliveredAt: clock.now(), attempts: sql`${webhooks.attempts} + 1` }).where(eq(webhooks.id, w.id));
      } else {
        const wait = Math.min(60_000, 1000 * 2 ** Math.min(6, w.attempts));
        await db.update(webhooks).set({ attempts: sql`${webhooks.attempts} + 1`, nextAt: new Date(clock.nowMs() + wait) }).where(eq(webhooks.id, w.id));
        log.warn('department webhook failed, will retry', { department: w.department_id, key: w.key, status: r?.status ?? 'no answer', waitMs: wait });
      }
    }
    await sleep(500);
  }
}
