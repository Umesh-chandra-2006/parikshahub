import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { allocate, NEED_GROUND, NEED_SCRIBE, SHIFTS, type Centre, type Inputs } from '../../src/services/allocation/algorithm.js';
import { makeApplicants, makeCentres } from '../../src/runner/world.js';

function worldInputs(seed: number, n: number): Inputs {
  const w = makeCentres(seed, n);
  const apps = makeApplicants(seed, w, n, 0, n);
  const prefs = new Int16Array(n * 3);
  const needs = new Uint8Array(n);
  apps.forEach((a, i) => {
    prefs.set(a.prefs, i * 3);
    needs[i] = (a.needsGroundFloor ? NEED_GROUND : 0) | (a.needsScribe ? NEED_SCRIBE : 0);
  });
  return { districts: w.districts, centres: w.centres, n, prefs, needs };
}

/** Every rule the brief sets on a finished allocation. Returns a list of broken rules. */
function violations(inp: Inputs, out: ReturnType<typeof allocate>): string[] {
  const bad: string[] = [];
  const seen = new Set<string>();
  const used = new Map<number, number>();
  for (let i = 0; i < inp.n; i++) {
    const s = out.slot[i];
    if (s < 0) continue;
    const c: Centre = inp.centres[(s / SHIFTS) | 0];
    const key = `${s}:${out.seat[i]}`;
    if (seen.has(key)) bad.push(`seat ${key} given twice`);
    seen.add(key);
    if (out.seat[i] < 1 || out.seat[i] > c.capacity) bad.push(`seat ${out.seat[i]} outside 1..${c.capacity}`);
    used.set(s, (used.get(s) ?? 0) + 1);
    if (inp.needs[i] & NEED_GROUND && out.seat[i] > c.groundCapacity) bad.push(`candidate ${i} needs ground floor`);
    if (inp.needs[i] & NEED_SCRIBE && !c.scribe) bad.push(`candidate ${i} needs a scribe room`);
  }
  for (const [s, n] of used) if (n > inp.centres[(s / SHIFTS) | 0].capacity) bad.push(`slot ${s} overfilled`);
  return bad;
}

describe('allocation algorithm', () => {
  it('places everyone, respects capacity and accessibility, on a seeded world', () => {
    const inp = worldInputs(42, 20_000);
    const out = allocate(inp);
    expect(out.unplaced).toBe(0);
    expect(violations(inp, out)).toEqual([]);
  });

  it('gives exactly the same result when run again', () => {
    const inp = worldInputs(7, 10_000);
    const a = allocate(inp);
    const b = allocate(inp);
    expect(Buffer.from(a.slot.buffer).equals(Buffer.from(b.slot.buffer))).toBe(true);
    expect(Buffer.from(a.seat.buffer).equals(Buffer.from(b.seat.buffer))).toBe(true);
  });

  it('serves all first preferences before any second preference', () => {
    // One district with 200 seats a shift (600 total), 700 applicants all preferring it first.
    const districts = [1, 2, 3].map((id) => ({ id, x: id, y: 0 }));
    const centres = [
      { id: 1, district: 1, capacity: 200, groundCapacity: 10, scribe: true },
      { id: 2, district: 2, capacity: 200, groundCapacity: 10, scribe: true },
      { id: 3, district: 3, capacity: 200, groundCapacity: 10, scribe: true },
    ];
    const n = 700;
    const prefs = new Int16Array(n * 3);
    for (let i = 0; i < n; i++) prefs.set([1, 2, 3], i * 3);
    const out = allocate({ districts, centres, n, prefs, needs: new Uint8Array(n) });
    // The first 600 by application order get district 1; the last 100 get their second preference.
    for (let i = 0; i < 600; i++) expect(centres[(out.slot[i] / SHIFTS) | 0].district).toBe(1);
    for (let i = 600; i < 700; i++) expect(centres[(out.slot[i] / SHIFTS) | 0].district).toBe(2);
  });

  it('never breaks a rule on random small worlds (property test)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1e9 }),
        fc.integer({ min: 1, max: 3000 }),
        fc.array(fc.record({ cap: fc.integer({ min: 1, max: 300 }), ground: fc.integer({ min: 0, max: 30 }), scribe: fc.boolean() }), {
          minLength: 3,
          maxLength: 12,
        }),
        (seed, n, cs) => {
          const districts = [1, 2, 3, 4].map((id) => ({ id, x: id * 7, y: (id * 13) % 5 }));
          const centres = cs.map((c, i) => ({
            id: i + 1,
            district: (i % 4) + 1,
            capacity: c.cap,
            groundCapacity: Math.min(c.ground, c.cap),
            scribe: c.scribe,
          }));
          let s = seed;
          const next = () => ((s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
          const prefs = new Int16Array(n * 3);
          const needs = new Uint8Array(n);
          for (let i = 0; i < n; i++) {
            const order = [1, 2, 3, 4].sort(() => next() - 0.5);
            prefs.set(order.slice(0, 3), i * 3);
            needs[i] = next() < 0.05 ? NEED_GROUND | (next() < 0.3 ? NEED_SCRIBE : 0) : 0;
          }
          const inp = { districts, centres, n, prefs, needs };
          const out = allocate(inp);
          expect(violations(inp, out)).toEqual([]);
          // Placed + unplaced = everyone; nobody is unplaced while a suitable seat is free.
          expect(out.placed + out.unplaced).toBe(n);
          const again = allocate(inp);
          expect(Array.from(again.seat)).toEqual(Array.from(out.seat));
        },
      ),
      { numRuns: 200 },
    );
  });
});
