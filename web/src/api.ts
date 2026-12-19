// Calls the platform through the web server's /api/<service>/... forwarder.
export type Session = { token: string; role: string; username: string };

export function session(): Session | null {
  const s = localStorage.getItem('session');
  return s ? (JSON.parse(s) as Session) : null;
}
export function saveSession(s: Session | null): void {
  if (s) localStorage.setItem('session', JSON.stringify(s));
  else localStorage.removeItem('session');
}

export async function api<T = any>(service: string, path: string, opts: { method?: string; body?: unknown; raw?: Blob } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  const s = session();
  if (s) headers.authorization = `Bearer ${s.token}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (opts.raw) headers['content-type'] = opts.raw.type;
  const r = await fetch(`/api/${service}${path}`, {
    method: opts.method ?? (opts.body !== undefined || opts.raw ? 'POST' : 'GET'),
    headers,
    body: opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
  });
  const text = await r.text();
  const data = text ? (() => { try { return JSON.parse(text); } catch { return text; } })() : null;
  if (!r.ok) throw new Error(typeof data === 'object' && data?.error ? `${data.error} (HTTP ${r.status})` : `HTTP ${r.status}`);
  return data as T;
}

/** Downloads a binary response (an admit card PDF) with the login token. */
export async function download(service: string, path: string, filename: string): Promise<void> {
  const s = session();
  const r = await fetch(`/api/${service}${path}`, { headers: s ? { authorization: `Bearer ${s.token}` } : {} });
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const url = URL.createObjectURL(await r.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}
