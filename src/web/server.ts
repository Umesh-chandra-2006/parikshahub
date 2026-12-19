// The web front end's server: serves the built React app, forwards /api/<service>/...
// to that service unchanged (the browser holds the login token), and gives the
// control room queue depths and alerts. It holds no data of its own.
import path from 'node:path';
import { existsSync } from 'node:fs';
import express from 'express';
import { listen } from '../lib/http.js';
import { Redis } from 'ioredis';
import { env, envInt } from '../lib/config.js';
import { verifyToken } from '../lib/auth.js';
import { listAlerts } from '../lib/alerts.js';
import { log } from '../lib/log.js';

const SERVICES: Record<string, string> = {
  applications: 'APPLICATIONS_URL',
  payments: 'PAYMENTS_URL',
  allocation: 'ALLOCATION_URL',
  'admit-cards': 'ADMIT_CARDS_URL',
  scanning: 'SCANNING_URL',
  scoring: 'SCORING_URL',
  results: 'RESULTS_URL',
  audit: 'AUDIT_URL',
  notifications: 'NOTIFICATIONS_URL',
};

export async function main(): Promise<void> {
  const app = express();
  app.disable('x-powered-by');
  const sessionKey = env('SESSION_KEY');
  const redis = new Redis(env('REDIS_URL'), { maxRetriesPerRequest: null });
  const rabbit = env('RABBIT_API_URL', 'http://rabbitmq:15672');
  const rabbitAuth = 'Basic ' + Buffer.from(`parikshahub:${env('RABBIT_PASS')}`).toString('base64');

  const reviewerOnly: express.RequestHandler = (req, res, next) => {
    const t = req.header('authorization')?.slice(7) ?? '';
    const p = t ? verifyToken(sessionKey, t) : null;
    if (p?.role !== 'reviewer') return void res.status(403).json({ error: 'reviewer login required' });
    next();
  };

  app.get('/api/control/queues', reviewerOnly, async (_req, res) => {
    try {
      const r = await fetch(`${rabbit}/api/queues/%2F?columns=name,messages,messages_unacknowledged,consumers`, { headers: { authorization: rabbitAuth } });
      res.status(r.status).json(await r.json());
    } catch (e) {
      res.status(502).json({ error: String(e) });
    }
  });
  app.get('/api/control/alerts', reviewerOnly, async (_req, res) => res.json(await listAlerts(redis, 100)));

  // Forward to a service: method, body and the headers a service reads.
  app.use('/api/:service', express.raw({ type: () => true, limit: '25mb' }), async (req, res) => {
    const base = SERVICES[req.params.service];
    if (!base) return void res.status(404).json({ error: 'unknown service' });
    const headers: Record<string, string> = {};
    for (const h of ['authorization', 'content-type', 'x-trace-id', 'accept']) {
      const v = req.header(h);
      if (v) headers[h] = v;
    }
    try {
      const r = await fetch(`${env(base)}${req.url}`, {
        method: req.method,
        headers,
        body: ['GET', 'HEAD'].includes(req.method) || !Buffer.isBuffer(req.body) || req.body.length === 0 ? undefined : new Uint8Array(req.body),
        signal: AbortSignal.timeout(60_000),
      });
      res.status(r.status);
      for (const h of ['content-type', 'content-disposition', 'x-trace-id']) {
        const v = r.headers.get(h);
        if (v) res.setHeader(h, v);
      }
      res.send(Buffer.from(await r.arrayBuffer()));
    } catch (e) {
      log.warn('service unreachable', { service: req.params.service, err: String(e) });
      res.status(502).json({ error: `${req.params.service} is unreachable right now` });
    }
  });

  app.get('/health', (_req, res) => res.json({ ok: true, component: 'web' }));
  const dist = path.resolve('web', 'dist');
  if (existsSync(dist)) {
    app.use(express.static(dist));
    app.get('*', (_req, res) => res.sendFile(path.join(dist, 'index.html')));
  }
  listen(app, envInt('PORT', 8080));
}
