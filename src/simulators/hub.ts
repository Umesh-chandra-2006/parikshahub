// Scanning hub simulator. Draws answer sheet images from the answers it is
// given and uploads them to scanning through the public hub API, with faults:
//   cutAfter N   after N sheets, the connection drops halfway through sheet N+1
//                (the request body stops mid-stream), and the upload stops
//   resume       asks scanning what it already has and sends only the rest
//   again        uploads the whole batch again, under the same or a new batch ID
//   attendance   by default the centre's attendance (everyone in the batch present) is sent
//                before the sheets; 'none' holds it back (the centre was offline), and
//                POST /control/attendance sends records later, in whatever order they are given
// Control API (x-control-token): POST /control/batches, /control/batches/:hub/:batch/resume,
// /control/batches/:hub/:batch/again, GET /control/state, POST /control/reset.
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { env, envInt } from '../lib/config.js';
import { hmacHex } from '../lib/auth.js';
import { drawSheet, QUESTIONS } from '../lib/omr.js';
import { finishApp, h, HttpError, listen, makeApp } from '../lib/http.js';
import { log } from '../lib/log.js';

const Sheet = z.object({
  candidateId: z.string().uuid(),
  answers: z.string().length(QUESTIONS),
  unclear: z.array(z.number().int().min(0).max(QUESTIONS - 1)).optional(),
  corrupt: z.boolean().optional(),
});
const Batch = z.object({
  hubId: z.string(),
  batchId: z.string(),
  shift: z.number().int(),
  centreId: z.number().int(),
  sheets: z.array(Sheet).min(1).max(5000),
  cutAfter: z.number().int().min(0).optional(),
  attendance: z.enum(['with-batch', 'none']).default('with-batch'),
});
const Attendance = z.object({
  hubId: z.string(),
  centreId: z.number().int(),
  shift: z.number().int(),
  records: z.array(z.object({ candidateId: z.string().uuid(), status: z.enum(['present', 'absent']), seq: z.number().int().min(1) })).min(1).max(5000),
});
type BatchT = z.infer<typeof Batch> & { images: Buffer[] };
type Report = { batchId: string; sent: number; outcomes: Record<string, number>; broken: boolean; completed: boolean; cutBytes?: number };

export async function main(): Promise<void> {
  const scanningUrl = env('SCANNING_URL', 'http://scanning:8080');
  const hubKey = env('HUB_KEY');
  const controlToken = env('CONTROL_TOKEN');
  const held = new Map<string, BatchT>();
  const reports: Report[] = [];
  const app = makeApp();

  app.use('/control', (req, _res, next) => (req.header('x-control-token') === controlToken ? next() : next(new HttpError(401, 'control token required'))));

  const headers = (hubId: string) => ({ 'x-hub-id': hubId, 'x-hub-key': hmacHex(hubKey, hubId) });

  function image(s: z.infer<typeof Sheet>): Buffer {
    if (s.corrupt) return Buffer.from(`not an image: ${s.candidateId}`.padEnd(400, '#'));
    return drawSheet(s.answers, { unclear: s.unclear });
  }

  // A real hub resends when the network fails (not on an HTTP error): every
  // call here is idempotent on the server, keyed by hub, batch and position.
  async function send(what: string, url: string, init: RequestInit): Promise<Response> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fetch(url, init);
      } catch (e) {
        const cause = (e as { cause?: { code?: string; message?: string } }).cause;
        if (attempt >= 3) throw new Error(`${what}: network error after ${attempt} attempts: ${cause?.code ?? cause?.message ?? (e as Error).message}`);
        log.warn('hub send failed, retrying', { what, attempt, cause: cause?.code ?? cause?.message ?? String(e) });
        await new Promise((r) => setTimeout(r, 200 * attempt));
      }
    }
  }

  async function putSheet(b: BatchT, batchId: string, seq: number): Promise<string> {
    const img = b.images[seq];
    const r = await send(`sheet ${seq}`, `${scanningUrl}/hub/batches/${batchId}/sheets/${seq}`, {
      method: 'PUT',
      headers: {
        ...headers(b.hubId),
        'content-type': 'image/png',
        'x-candidate-id': b.sheets[seq].candidateId,
        'x-content-sha256': createHash('sha256').update(img).digest('hex'),
      },
      body: new Uint8Array(img),
      signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) throw new Error(`sheet ${seq}: HTTP ${r.status} ${await r.text()}`);
    return ((await r.json()) as { outcome: string }).outcome;
  }

  /** Sends half of the sheet's bytes, then the connection dies. */
  async function cutSheet(b: BatchT, batchId: string, seq: number): Promise<number> {
    const img = b.images[seq];
    const half = img.subarray(0, Math.floor(img.length / 2));
    const body = new ReadableStream({
      start(c) {
        c.enqueue(half);
        setTimeout(() => c.error(new Error('network cut')), 100);
      },
    });
    await fetch(`${scanningUrl}/hub/batches/${batchId}/sheets/${seq}`, {
      method: 'PUT',
      headers: {
        ...headers(b.hubId),
        'content-type': 'image/png',
        'content-length': String(img.length),
        'x-candidate-id': b.sheets[seq].candidateId,
        'x-content-sha256': createHash('sha256').update(img).digest('hex'),
      },
      body,
      duplex: 'half',
    } as RequestInit).then(
      (r) => log.warn('cut upload unexpectedly got a reply', { status: r.status }),
      () => undefined,
    );
    return half.length;
  }

  async function sendAttendance(a: z.infer<typeof Attendance>): Promise<unknown> {
    const r = await send('attendance', `${scanningUrl}/hub/attendance`, {
      method: 'POST',
      headers: { ...headers(a.hubId), 'content-type': 'application/json' },
      body: JSON.stringify({ centreId: a.centreId, shift: a.shift, records: a.records }),
    });
    if (!r.ok) throw new Error(`attendance: HTTP ${r.status} ${await r.text()}`);
    return r.json();
  }

  async function upload(b: BatchT, batchId: string, cutAfter?: number): Promise<Report> {
    const rep: Report = { batchId, sent: 0, outcomes: {}, broken: false, completed: false };
    const created = await send('create batch', `${scanningUrl}/hub/batches`, {
      method: 'POST',
      headers: { ...headers(b.hubId), 'content-type': 'application/json' },
      body: JSON.stringify({ batchId, shift: b.shift, centreId: b.centreId, expected: b.sheets.length }),
    });
    if (!created.ok) throw new Error(`create batch: HTTP ${created.status} ${await created.text()}`);
    const have = new Set(((await created.json()) as { receivedSeqs: number[] }).receivedSeqs);
    for (let seq = 0; seq < b.sheets.length; seq++) {
      if (have.has(seq)) continue;
      if (cutAfter !== undefined && rep.sent === cutAfter) {
        rep.cutBytes = await cutSheet(b, batchId, seq);
        rep.broken = true;
        reports.push(rep);
        return rep;
      }
      const outcome = await putSheet(b, batchId, seq);
      rep.outcomes[outcome] = (rep.outcomes[outcome] ?? 0) + 1;
      rep.sent++;
    }
    const done = await send('complete batch', `${scanningUrl}/hub/batches/${batchId}/complete`, { method: 'POST', headers: headers(b.hubId) });
    if (!done.ok) throw new Error(`complete batch: HTTP ${done.status} ${await done.text()}`);
    rep.completed = true;
    reports.push(rep);
    return rep;
  }

  const find = (hub: string, batch: string) => {
    const b = held.get(`${hub}/${batch}`);
    if (!b) throw new HttpError(404, 'this hub does not hold that batch');
    return b;
  };

  app.post(
    '/control/batches',
    h(async (req, res) => {
      const body = Batch.parse(req.body);
      const b: BatchT = { ...body, images: body.sheets.map(image) };
      held.set(`${b.hubId}/${b.batchId}`, b);
      if (body.attendance === 'with-batch') {
        await sendAttendance({ hubId: b.hubId, centreId: b.centreId, shift: b.shift, records: b.sheets.map((s) => ({ candidateId: s.candidateId, status: 'present' as const, seq: 1 })) });
      }
      res.json(await upload(b, b.batchId, body.cutAfter));
    }),
  );
  app.post(
    '/control/batches/:hub/:batch/resume',
    h(async (req, res) => {
      const b = find(req.params.hub, req.params.batch);
      res.json(await upload(b, b.batchId));
    }),
  );
  app.post(
    '/control/batches/:hub/:batch/again',
    h(async (req, res) => {
      const b = find(req.params.hub, req.params.batch);
      const asBatchId = z.object({ asBatchId: z.string().optional() }).parse(req.body ?? {}).asBatchId ?? b.batchId;
      res.json(await upload(b, asBatchId));
    }),
  );
  // What scanning says it holds for one of this hub's batches (asked with the hub's own key).
  app.get(
    '/control/batches/:hub/:batch/server-view',
    h(async (req, res) => {
      const r = await fetch(`${scanningUrl}/hub/batches/${req.params.batch}`, { headers: headers(req.params.hub) });
      res.status(r.status).json(await r.json());
    }),
  );
  // The centre's attendance, sent late (records in the order given).
  app.post(
    '/control/attendance',
    h(async (req, res) => res.json(await sendAttendance(Attendance.parse(req.body)))),
  );
  app.get('/control/state', (_req, res) => res.json({ batches: held.size, reports }));
  app.post('/control/reset', (_req, res) => {
    held.clear();
    reports.length = 0;
    res.json({ ok: true });
  });

  finishApp(app);
  listen(app, envInt('PORT', 8080));
}
