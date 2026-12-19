// Rebuilds a lost merit list (scenario 18) from the system's own history, kept
// by the audit service, never from another service's database.
//
// The history holds, for the normalisation version, every candidate's recorded
// answers and the key version they were scored against (marks.computed), and
// every key version's items (answer_key.published). The rebuild does not copy
// the recorded marks or ranks: it scores every sheet again from its answers,
// recomputes the shift statistics, the normalised marks and the ranks with the
// same published rules, and checks the result against what was published.
// It writes nothing unless the rebuilt merit hash equals the published one.
import type pg from 'pg';
import { meanSd, normalisedHundredths, scoreSheet, type Stats } from './rules.js';
import { meritHashSql, rankSql } from './normalise.js';

type HistoryMark = { candidateId: string; applicationNo: string; sheetId: string; shift: number; keyVersion: number; rawQ: number; wrong: number; answers: string };
type Envelope = { type: string; payload: any };

export type RebuildResult = {
  normVersion: number;
  marks: number;
  markBatches: number;
  publishedHash: string;
  rebuiltHash: string;
  matches: boolean;
  written: boolean;
  disagreements: number;
};

export async function rebuildMerit(
  pool: pg.Pool,
  normVersion: number,
  history: (types: string, aggregateId?: string) => Promise<Envelope[]>,
  fetchMeritData: (ids: string[]) => Promise<{ candidateId: string; applicationNo: string; dob: string }[]>,
): Promise<RebuildResult> {
  const norm = (await pool.query('select version, merit_hash, sheets from normalisations where version = $1', [normVersion])).rows[0];
  if (!norm) throw Object.assign(new Error(`no normalisation version ${normVersion}`), { status: 404 });
  const pub = (await pool.query('select merit_hash from publications where norm_version = $1 order by revision limit 1', [normVersion])).rows[0];
  const publishedHash: string = pub?.merit_hash ?? norm.merit_hash;

  // Every mark batch of this version, once each (a batch may be stored once however often it was delivered).
  const batches = new Map<number, HistoryMark[]>();
  let expectedBatches = -1;
  for (const e of await history('marks.computed', String(normVersion))) {
    if (e.payload.normVersion !== normVersion) continue;
    expectedBatches = e.payload.batches;
    batches.set(e.payload.batch, e.payload.marks);
  }
  if (expectedBatches < 0 || batches.size !== expectedBatches) {
    throw Object.assign(new Error(`history holds ${batches.size} of ${expectedBatches} mark batches of version ${normVersion}`), { status: 409 });
  }
  const items = new Map<string, string[]>();
  for (const e of await history('answer_key.published')) items.set(`${e.payload.shift}:${e.payload.version}`, e.payload.items);

  // Score every sheet again from its recorded answers and the key version it was scored against.
  const marks = [...batches.values()].flat();
  if (marks.length !== norm.sheets) throw Object.assign(new Error(`history holds ${marks.length} marks, the normalisation counted ${norm.sheets}`), { status: 409 });
  let disagreements = 0;
  const rescored = marks.map((m) => {
    const key = items.get(`${m.shift}:${m.keyVersion}`);
    if (!key) throw Object.assign(new Error(`history has no key ${m.shift}/${m.keyVersion}`), { status: 409 });
    const s = scoreSheet(m.answers, key);
    if (s.rawQ !== m.rawQ || s.wrong !== m.wrong) disagreements++;
    return { ...m, rawQ: s.rawQ, wrong: s.wrong };
  });

  // Statistics from exact integer sums, as in the original computation.
  const perShift = new Map<number, Stats>();
  const all: Stats = { n: 0, sum: 0n, sumSq: 0n };
  for (const m of rescored) {
    const st = perShift.get(m.shift) ?? { n: 0, sum: 0n, sumSq: 0n };
    for (const t of [st, all]) {
      t.n++;
      t.sum += BigInt(m.rawQ);
      t.sumSq += BigInt(m.rawQ) * BigInt(m.rawQ);
    }
    perShift.set(m.shift, st);
  }
  const overall = meanSd(all);
  const shiftStats = new Map([...perShift].map(([k, v]) => [k, meanSd(v)]));

  // Dates of birth break ties; scoring keeps its own copy (profiles), and asks applications for any it lacks.
  const ids = rescored.map((m) => m.candidateId);
  const known = new Set((await pool.query('select candidate_id from profiles where candidate_id = any($1::uuid[])', [ids])).rows.map((r) => r.candidate_id as string));
  const missing = ids.filter((id) => !known.has(id));
  for (let i = 0; i < missing.length; i += 5000) {
    const got = await fetchMeritData(missing.slice(i, i + 5000));
    await pool.query(`insert into profiles (candidate_id, application_no, dob) select * from unnest($1::uuid[], $2::text[], $3::date[]) on conflict do nothing`,
      [got.map((g) => g.candidateId), got.map((g) => g.applicationNo), got.map((g) => g.dob)]);
  }

  const conn = await pool.connect();
  try {
    await conn.query('begin');
    const existing = (await conn.query('select count(*)::int as n from marks where norm_version = $1', [normVersion])).rows[0].n as number;
    // Into a scratch version number when the list still exists, so the stored list is only compared, never touched.
    const target = existing > 0 ? -normVersion : normVersion;
    await conn.query('delete from marks where norm_version = $1', [-normVersion]);
    for (let i = 0; i < rescored.length; i += 5000) {
      const part = rescored.slice(i, i + 5000);
      await conn.query(
        `insert into marks (norm_version, candidate_id, application_no, sheet_id, shift, key_version, raw_q, wrong, dob, normalised_c)
         select $1, x.candidate_id, x.application_no, x.sheet_id, x.shift, x.key_version, x.raw_q, x.wrong, p.dob, x.normalised_c
         from unnest($2::uuid[], $3::text[], $4::uuid[], $5::smallint[], $6::int[], $7::int[], $8::smallint[], $9::int[])
           as x(candidate_id, application_no, sheet_id, shift, key_version, raw_q, wrong, normalised_c)
         join profiles p on p.candidate_id = x.candidate_id`,
        [target, part.map((m) => m.candidateId), part.map((m) => m.applicationNo), part.map((m) => m.sheetId), part.map((m) => m.shift),
          part.map((m) => m.keyVersion), part.map((m) => m.rawQ), part.map((m) => m.wrong),
          part.map((m) => normalisedHundredths(m.rawQ, shiftStats.get(m.shift)!, overall))],
      );
    }
    await conn.query(rankSql, [target]);
    const { merit } = (await conn.query(meritHashSql, [target])).rows[0];
    const matches = merit === publishedHash;
    const written = matches && target === normVersion;
    if (written) await conn.query('commit');
    else await conn.query('rollback');
    return { normVersion, marks: rescored.length, markBatches: batches.size, publishedHash, rebuiltHash: merit, matches, written, disagreements };
  } catch (e) {
    await conn.query('rollback').catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}
