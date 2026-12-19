// HTTP client for the runner: it talks to the platform only through its
// documented interfaces, exactly as a reviewer's own scenarios would.
import { request as httpRequest } from 'node:http';
import { env } from '../lib/config.js';

export const urls = {
  applications: () => env('APPLICATIONS_URL', 'http://localhost:8081'),
  payments: () => env('PAYMENTS_URL', 'http://localhost:8082'),
  allocation: () => env('ALLOCATION_URL', 'http://localhost:8083'),
  admitCards: () => env('ADMIT_CARDS_URL', 'http://localhost:8084'),
  scanning: () => env('SCANNING_URL', 'http://localhost:8085'),
  scoring: () => env('SCORING_URL', 'http://localhost:8086'),
  results: () => env('RESULTS_URL', 'http://localhost:8087'),
  notifications: () => env('NOTIFICATIONS_URL', 'http://localhost:8088'),
  audit: () => env('AUDIT_URL', 'http://localhost:8089'),
  smsSim: () => env('SMS_SIM_URL', 'http://localhost:8092'),
  whatsappSim: () => env('WHATSAPP_SIM_URL', 'http://localhost:8093'),
  departmentSim: () => env('DEPARTMENT_SIM_URL', 'http://localhost:8094'),
  gateway: () => env('GATEWAY_URL', 'http://localhost:8090'),
  hub: () => env('HUB_URL', 'http://localhost:8091'),
};
export type Component = keyof typeof urls;
/** Services with a database, an outbox and the admin reset. */
export const SERVICES = ['applications', 'payments', 'allocation', 'admitCards', 'scanning', 'scoring', 'results', 'notifications', 'audit'] as const;

export type Res<T = any> = { status: number; body: T };

export async function call<T = any>(
  method: string,
  url: string,
  opts: { token?: string; body?: unknown; raw?: Buffer; headers?: Record<string, string>; timeoutMs?: number } = {},
): Promise<Res<T>> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  const payload = opts.raw ? new Uint8Array(opts.raw) : opts.body === undefined ? undefined : JSON.stringify(opts.body);
  const timeoutMs = opts.timeoutMs ?? 120_000;
  // fetch gives up after 5 minutes without response headers, whatever the signal says; longer
  // calls (a reset emptying a bucket on a slow disk, a large upload) go through node:http.
  const r = timeoutMs > 290_000 ? await longCall(method, url, headers, payload, timeoutMs) : await fetch(url, { method, headers, body: payload, signal: AbortSignal.timeout(timeoutMs) });
  const text = await r.text();
  let body: any = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    /* not JSON */
  }
  return { status: r.status, body };
}

function longCall(method: string, url: string, headers: Record<string, string>, payload: string | Uint8Array | undefined, timeoutMs: number): Promise<{ status: number; text(): Promise<string> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method, headers, timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: async () => Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error(`timeout after ${timeoutMs} ms: ${method} ${url}`)));
    req.on('error', reject);
    req.end(payload);
  });
}

/** Like call, but throws on any status outside 2xx. */
export async function ok<T = any>(method: string, url: string, opts: Parameters<typeof call>[2] = {}): Promise<T> {
  const r = await call<T>(method, url, opts);
  if (r.status < 200 || r.status >= 300) throw new Error(`${method} ${url} -> ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

export async function login(username: string, password = env('DEMO_PASSWORD')): Promise<string> {
  const r = await ok<{ token: string }>('POST', `${urls.applications()}/auth/login`, { body: { username, password } });
  return r.token;
}

export const control = () => ({ 'x-control-token': env('CONTROL_TOKEN') });

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Polls until fn returns a truthy value, or fails after timeoutMs. */
export async function waitFor<T>(what: string, fn: () => Promise<T | undefined | null | false>, timeoutMs = 120_000, everyMs = 250): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(everyMs);
  }
}
