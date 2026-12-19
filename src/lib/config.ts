// Reads settings from the environment. Every secret must come from here.
// Outside local and CI, a service refuses to start while a dev-only key is in use.

export const APP_ENV = process.env.APP_ENV ?? 'local';

export function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === '') throw new Error(`missing environment variable ${name}`);
  return v;
}

export function envInt(name: string, fallback: number): number {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : Number.parseInt(v, 10);
}

/**
 * Every dev default for a key or password contains "dev-only" (including the
 * passwords inside DATABASE_URL and AMQP_URL), so one scan finds them all.
 */
export function assertNoDevKeysOutsideDev(): void {
  if (APP_ENV === 'local' || APP_ENV === 'ci') return;
  const bad = Object.entries(process.env)
    .filter(([, v]) => v?.includes('dev-only'))
    .map(([k]) => k);
  if (bad.length > 0) {
    console.error(`refusing to start in APP_ENV=${APP_ENV}: dev-only values in ${bad.join(', ')}`);
    process.exit(78);
  }
}
