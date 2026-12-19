import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { EnvelopeSchema } from '../../src/lib/envelope.js';
import { hmacHex, safeEqualHex } from '../../src/lib/auth.js';

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = path.join(dir, f);
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
  });
}

describe('working rules', () => {
  it('business logic never calls Date.now() or new Date() for the current time', () => {
    // Allowed: the clock itself, and the runner/simulator plumbing that measures real elapsed time.
    const allowed = [path.join('src', 'lib', 'clock.ts'), path.join('src', 'runner')];
    const offenders = files('src')
      .filter((f) => !allowed.some((a) => f.startsWith(a)))
      .filter((f) => /Date\.now\(\)|new Date\(\)/.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('no service imports another service', () => {
    const services = readdirSync(path.join('src', 'services'));
    const bad: string[] = [];
    for (const s of services) {
      for (const f of files(path.join('src', 'services', s))) {
        const src = readFileSync(f, 'utf8');
        for (const other of services) if (other !== s && src.includes(`/services/${other}/`)) bad.push(`${f} -> ${other}`);
      }
    }
    expect(bad).toEqual([]);
  });
});

describe('event envelope', () => {
  it('rejects a message without the required fields', () => {
    expect(EnvelopeSchema.safeParse({ type: 'x' }).success).toBe(false);
  });
});

describe('webhook signatures', () => {
  it('accepts the right key and refuses another', () => {
    const body = JSON.stringify({ a: 1 });
    expect(safeEqualHex(hmacHex('k1', body), hmacHex('k1', body))).toBe(true);
    expect(safeEqualHex(hmacHex('k1', body), hmacHex('k2', body))).toBe(false);
  });
});
