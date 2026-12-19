// Express helpers shared by every service: trace IDs, auth, errors, and the
// reviewer-only control endpoints (clock).
import express, { type NextFunction, type Request, type Response } from 'express';
import { APP_ENV, env } from './config.js';
import { addOpsRoutes } from './ops.js';
import { verifyToken, type Principal, type Role } from './auth.js';
import { withTrace, newId } from './trace.js';
import { advanceClock, clock, setClockTo } from './clock.js';
import { log } from './log.js';

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      principal?: Principal;
      traceId: string;
    }
  }
}

type Handler = (req: Request, res: Response) => Promise<unknown>;

/** Wraps an async handler so thrown errors reach the error middleware. */
export const h =
  (fn: Handler) =>
  (req: Request, res: Response, next: NextFunction): void => {
    fn(req, res).catch(next);
  };

export function requireRole(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.principal) return next(new HttpError(401, 'login required'));
    if (!roles.includes(req.principal.role)) return next(new HttpError(403, 'forbidden'));
    next();
  };
}

export function makeApp(): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '25mb' }));

  // Trace ID: taken from the caller or created here, echoed back, carried into events.
  app.use((req, res, next) => {
    const traceId = (req.header('x-trace-id') as string | undefined) ?? newId();
    req.traceId = traceId;
    res.setHeader('x-trace-id', traceId);
    withTrace({ traceId }, next);
  });

  // Auth: optional here, enforced per route with requireRole.
  app.use((req, _res, next) => {
    const auth = req.header('authorization');
    if (auth?.startsWith('Bearer ')) {
      const p = verifyToken(env('SESSION_KEY'), auth.slice(7));
      if (p) req.principal = p;
    }
    next();
  });

  app.get('/health', (_req, res) => {
    res.json({ ok: true, component: process.env.COMPONENT, now: clock.now().toISOString() });
  });

  // The controllable clock. Reviewer only, because on the live site that password is public.
  app.get('/admin/clock', (_req, res) => res.json({ now: clock.now().toISOString(), nowMs: clock.nowMs() }));
  app.post(
    '/admin/clock/advance',
    requireRole('reviewer'),
    h(async (req, res) => {
      const { ms, to } = req.body as { ms?: number; to?: string };
      const now = to ? await setClockTo(Date.parse(to)) : await advanceClock(Number(ms));
      res.json({ now: new Date(now).toISOString(), nowMs: now });
    }),
  );
  // Alerts and the down switch (src/lib/ops.ts); faults only where resets are allowed.
  addOpsRoutes(app, requireRole, h, () => APP_ENV === 'local' || APP_ENV === 'ci' || process.env.DEMO_RESET_ENABLED === 'true');
  return app;
}

/** Adds the 404 and error handlers. Call after all routes are registered. */
export function finishApp(app: express.Express): void {
  app.use((_req, _res, next) => next(new HttpError(404, 'not found')));
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const status = err instanceof HttpError ? err.status : typeof (err as { status?: unknown })?.status === 'number' ? (err as { status: number }).status : 500;
    if (status >= 500) log.error('request failed', { path: req.path, err: String(err) });
    res.status(status).json({ error: err instanceof Error ? err.message : String(err), traceId: req.traceId });
  });
}

export function listen(app: express.Express, port: number): void {
  const server = app.listen(port, () => log.info(`listening on ${port}`));
  // Keep idle connections open longer than any client does (Node's fetch drops
  // its own after 4 s). With Node's default of 5 s the server sometimes closes a
  // socket just as a client reuses it, and that request fails with ECONNRESET
  // (seen in CI runs 50460235042 and 50470006059).
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
}
