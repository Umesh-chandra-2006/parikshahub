// Deterministic demo and test data. The same seed and scale always give the
// same districts, centres and applicants.
//
// At reduced scale there are fewer centres of realistic size (200 to 1,200
// seats), not 450 nearly empty ones. Seats per shift are about 5% more than a
// third of the applicants, as in the brief's numbers (9 lakh over 3 shifts).

export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type WorldDistrict = { id: number; name: string; x: number; y: number };
export type WorldCentre = { id: number; code: string; district: number; capacity: number; groundCapacity: number; scribe: boolean };
export type Applicant = {
  name: string;
  dob: string;
  phone: string;
  prefs: number[];
  needsGroundFloor: boolean;
  needsScribe: boolean;
  feeWaiver: boolean;
  appliedAt: string;
};

export function makeCentres(seed: number, applicants: number): { districts: WorldDistrict[]; centres: WorldCentre[] } {
  const r = rng(seed ^ 0x51ab);
  const nCentres = Math.min(450, Math.max(3, Math.round(applicants / 2000)));
  const nDistricts = Math.min(30, Math.max(3, Math.round(nCentres / 15)));
  const districts = Array.from({ length: nDistricts }, (_, i) => ({
    id: i + 1,
    name: `District ${String(i + 1).padStart(2, '0')}`,
    x: Math.round(r() * 1000) / 10,
    y: Math.round(r() * 1000) / 10,
  }));
  const target = Math.ceil(applicants / 3 / 0.95);
  const raw = Array.from({ length: nCentres }, () => 200 + r() * 1000);
  const sum = raw.reduce((a, b) => a + b, 0);
  const caps = raw.map((c) => Math.min(1200, Math.max(200, Math.round((c * target) / sum))));
  // Top up (within 1,200) until there are enough seats.
  for (let i = 0; caps.reduce((a, b) => a + b, 0) < target && i < 100 * nCentres; i++) {
    if (caps[i % nCentres] < 1200) caps[i % nCentres]++;
  }
  const centres = caps.map((capacity, i) => {
    const district = (i % nDistricts) + 1;
    return {
      id: i + 1,
      code: `C${String(i + 1).padStart(3, '0')}`,
      district,
      capacity,
      groundCapacity: Math.max(10, Math.round(capacity * 0.08)),
      scribe: i < nDistricts || r() < 0.3, // every district has at least one scribe room
    };
  });
  return { districts, centres };
}

/** Applicants i in [from, to), generated independently of each other so batches can stream. */
export function makeApplicants(
  seed: number,
  world: { districts: WorldDistrict[]; centres: WorldCentre[] },
  total: number,
  from: number,
  to: number,
): Applicant[] {
  // Demand per district follows its seats, so most first preferences can be met.
  const seats = new Map<number, number>();
  for (const c of world.centres) seats.set(c.district, (seats.get(c.district) ?? 0) + c.capacity);
  const ids = world.districts.map((d) => d.id);
  const weights = ids.map((id) => seats.get(id) ?? 0);
  const start = Date.UTC(2026, 9, 1); // applications open 1 Oct 2026
  const span = 30 * 24 * 3600_000;
  const out: Applicant[] = [];
  for (let i = from; i < to; i++) {
    const r = rng(seed * 1_000_003 + i);
    const prefs: number[] = [];
    while (prefs.length < 3) {
      const w = weights.map((x, k) => (prefs.includes(ids[k]) ? 0 : x));
      const total = w.reduce((a, b) => a + b, 0);
      let pick = r() * total;
      let k = 0;
      while (pick >= w[k]) pick -= w[k++];
      prefs.push(ids[k]);
    }
    const scribe = r() < 0.003;
    const ground = scribe || r() < 0.015;
    out.push({
      name: `Applicant ${i + 1}`,
      dob: `${1990 + Math.floor(r() * 15)}-${String(1 + Math.floor(r() * 12)).padStart(2, '0')}-${String(1 + Math.floor(r() * 28)).padStart(2, '0')}`,
      phone: `9${String(Math.floor(r() * 1e9)).padStart(9, '0')}`,
      prefs,
      needsGroundFloor: ground,
      needsScribe: scribe,
      feeWaiver: r() < 0.1,
      // Whole seconds, so some applicants share an application time (ties broken by application number).
      appliedAt: new Date(start + Math.floor((i / total) * span / 1000) * 1000).toISOString(),
    });
  }
  return out;
}
