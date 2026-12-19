// The QR code on an admit card holds a signed card ID and version, never any
// personal detail. Anyone can check it; validity is looked up live, so a
// replaced or withdrawn card fails even though its signature is still good.
import { createHmac, timingSafeEqual } from 'node:crypto';

const sig = (key: string, body: string) => createHmac('sha256', key).update(body).digest().subarray(0, 16);

export function signCard(key: string, cardId: string, version: number): string {
  const body = Buffer.from(`${cardId}:${version}`).toString('base64url');
  return `${body}.${sig(key, body).toString('base64url')}`;
}

/** Returns the card ID and version if the signature is ours, otherwise null. */
export function readCardToken(key: string, token: string): { cardId: string; version: number } | null {
  const [body, s] = token.split('.');
  if (!body || !s) return null;
  const given = Buffer.from(s, 'base64url');
  const expected = sig(key, body);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const [cardId, v] = Buffer.from(body, 'base64url').toString().split(':');
  const version = Number(v);
  if (!/^[0-9a-f-]{36}$/.test(cardId ?? '') || !Number.isInteger(version)) return null;
  return { cardId, version };
}
