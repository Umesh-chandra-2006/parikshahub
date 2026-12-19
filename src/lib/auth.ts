// Login tokens and password hashing, using only node:crypto.
// A token is base64url(JSON payload) + "." + HMAC-SHA256 signature.
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { clock } from './clock.js';

export const ROLES = [
  'candidate',
  'controller',
  'finance',
  'scan_reviewer',
  'subject_expert',
  'helpdesk',
  'department',
  'reviewer',
  'service',
] as const;
export type Role = (typeof ROLES)[number];

export type Principal = { sub: string; role: Role; candidateId?: string; departmentId?: string; exp: number };

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export function signToken(key: string, p: Omit<Principal, 'exp'>, ttlMs = 8 * 3600_000): string {
  const body = b64(JSON.stringify({ ...p, exp: clock.nowMs() + ttlMs }));
  const sig = createHmac('sha256', key).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifyToken(key: string, token: string): Principal | null {
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = createHmac('sha256', key).update(body).digest();
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const p = JSON.parse(Buffer.from(body, 'base64url').toString()) as Principal;
  return p.exp > clock.nowMs() ? p : null;
}

export function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${scryptSync(pw, salt, 32).toString('hex')}`;
}

export function checkPassword(pw: string, stored: string): boolean {
  const [saltHex, hashHex] = stored.split(':');
  const got = scryptSync(pw, Buffer.from(saltHex, 'hex'), 32);
  return timingSafeEqual(got, Buffer.from(hashHex, 'hex'));
}

/** HMAC signature used for webhooks (gateway callbacks, department notices). */
export function hmacHex(key: string, body: string): string {
  return createHmac('sha256', key).update(body).digest('hex');
}

export function safeEqualHex(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && timingSafeEqual(x, y);
}

/** A short-lived token one service uses to call another service's internal API. */
export function serviceToken(key: string, component: string): string {
  return signToken(key, { sub: component, role: 'service' }, 10 * 60_000);
}
