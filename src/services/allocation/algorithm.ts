// Seat allocation: a pure function. Same input, same output, every time.
// It never reads the clock, randomness or the database.
//
// Rules (see docs/solution.md, decision on "preference, then time"):
//  1. Candidates with an accessibility need are placed first, in application
//     order, on ground-floor seats (and at a centre with a scribe room if
//     they need a scribe): preference 1, 2, 3, then the nearest district.
//  2. Everyone else: all first preferences in application order, then all
//     second preferences, then third. Anyone still unplaced goes to the
//     nearest district (to their first preference) with space, flagged.
//  3. Within a district, the centre and shift with the most free seats wins;
//     ties go to the lower centre ID, then the earlier shift.
//
// Seats in a centre and shift are numbered 1..capacity; seats
// 1..groundCapacity are on the ground floor.

export const SHIFTS = 3;
export const NEED_GROUND = 1;
export const NEED_SCRIBE = 2;

export type District = { id: number; x: number; y: number };
export type Centre = { id: number; district: number; capacity: number; groundCapacity: number; scribe: boolean };
export type Inputs = {
  districts: District[];
  centres: Centre[]; // sorted by id
  n: number;
  prefs: Uint8Array | Int16Array; // n * 3 district IDs
  needs: Uint8Array; // n flags: NEED_GROUND | NEED_SCRIBE
};
export type Output = {
  slot: Int32Array; // centreIndex * SHIFTS + shift, or -1 if unplaced
  seat: Int32Array;
  fallback: Uint8Array;
  placed: number;
  unplaced: number;
  fallbacks: number;
};

export function allocate(inp: Inputs): Output {
  const { centres, n, prefs, needs } = inp;
  const nSlots = centres.length * SHIFTS;
  const groundUsed = new Int32Array(nSlots);
  const generalUsed = new Int32Array(nSlots);
  const cap = (s: number) => centres[(s / SHIFTS) | 0].capacity;
  const ground = (s: number) => centres[(s / SHIFTS) | 0].groundCapacity;
  const freeGround = (s: number) => ground(s) - groundUsed[s];
  const freeGeneral = (s: number) => cap(s) - ground(s) - generalUsed[s];

  // Slots of each district, in centre-ID then shift order.
  const slotsOf = new Map<number, number[]>();
  for (const d of inp.districts) slotsOf.set(d.id, []);
  centres.forEach((c, ci) => {
    const list = slotsOf.get(c.district);
    if (!list) throw new Error(`centre ${c.id} is in unknown district ${c.district}`);
    for (let sh = 0; sh < SHIFTS; sh++) list.push(ci * SHIFTS + sh);
  });

  // Other districts by distance, nearest first (ties: lower ID).
  const byDistance = new Map<number, number[]>();
  for (const a of inp.districts) {
    const others = inp.districts
      .filter((b) => b.id !== a.id)
      .map((b) => ({ id: b.id, d: (a.x - b.x) ** 2 + (a.y - b.y) ** 2 }))
      .sort((p, q) => p.d - q.d || p.id - q.id)
      .map((p) => p.id);
    byDistance.set(a.id, others);
  }

  const slot = new Int32Array(n).fill(-1);
  const seat = new Int32Array(n);
  const fallback = new Uint8Array(n);

  /** Best slot in a district for this need, or -1. Pure scan: deterministic. */
  function pick(district: number, accessible: boolean, scribe: boolean): number {
    const list = slotsOf.get(district);
    if (!list) return -1;
    let best = -1;
    let bestFree = 0;
    if (accessible) {
      for (const s of list) {
        if (scribe && !centres[(s / SHIFTS) | 0].scribe) continue;
        const f = freeGround(s);
        if (f > bestFree) [best, bestFree] = [s, f];
      }
      return best;
    }
    // General seats first; ground-floor seats left over after rule 1 are used last.
    for (const s of list) {
      const f = freeGeneral(s);
      if (f > bestFree) [best, bestFree] = [s, f];
    }
    if (best >= 0) return best;
    for (const s of list) {
      const f = freeGround(s);
      if (f > bestFree) [best, bestFree] = [s, f];
    }
    return best;
  }

  function place(i: number, s: number, accessible: boolean, isFallback: boolean): void {
    slot[i] = s;
    fallback[i] = isFallback ? 1 : 0;
    if (accessible || freeGeneral(s) <= 0) seat[i] = ++groundUsed[s];
    else seat[i] = ground(s) + ++generalUsed[s];
  }

  function tryDistricts(i: number, list: number[], accessible: boolean, scribe: boolean, isFallback: boolean): boolean {
    for (const d of list) {
      const s = pick(d, accessible, scribe);
      if (s >= 0) {
        place(i, s, accessible, isFallback);
        return true;
      }
    }
    return false;
  }

  // Rule 1: accessibility needs first.
  for (let i = 0; i < n; i++) {
    if (!needs[i]) continue;
    const scribe = (needs[i] & NEED_SCRIBE) !== 0;
    const p = [prefs[i * 3], prefs[i * 3 + 1], prefs[i * 3 + 2]];
    if (tryDistricts(i, p, true, scribe, false)) continue;
    tryDistricts(i, byDistance.get(p[0]) ?? [], true, scribe, true);
  }
  // Rule 2: preference rounds, then nearest district.
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < n; i++) {
      if (needs[i] || slot[i] >= 0) continue;
      tryDistricts(i, [prefs[i * 3 + round]], false, false, false);
    }
  }
  for (let i = 0; i < n; i++) {
    if (needs[i] || slot[i] >= 0) continue;
    tryDistricts(i, byDistance.get(prefs[i * 3]) ?? [], false, false, true);
  }

  let placed = 0;
  let fallbacks = 0;
  for (let i = 0; i < n; i++) {
    if (slot[i] >= 0) placed++;
    fallbacks += fallback[i];
  }
  return { slot, seat, fallback, placed, unplaced: n - placed, fallbacks };
}
