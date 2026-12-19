// Normalisation and merit, run by scoring-worker. It runs only when every
// sheet scoring knows of has been read and scored against the latest key of
// its shift; otherwise it waits (decision 7: one missing sheet changes the shift mean).
//
// The result is a new normalisation version with a hash of its exact inputs.
// The same inputs never produce a second version; new inputs always do.
// Statistics use exact integer sums of quarter-marks, ranks are computed in
// SQL on integers, so a rebuild gives the same merit list and hash.
import type pg from 'pg';
import { makeEvent } from '../../lib/envelope.js';
import { log } from '../../lib/log.js';
import { clock } from '../../lib/clock.js';
import { meanSd, normalisedHundredths, type Stats } from './rules.js';

const LATEST = `latest as (select distinct on (shift) shift, version, kind from keys order by shift, version desc)`;
const LOCK = 7300;
const MARKS_BATCH = 1000;

export type NormaliseResult = { status: 'computed'; version: number } | { status: 'waiting'; reason: string } | { status: 'unchanged' | 'busy' };

// A sheet counts only if its candidate is present (scenario 15): an absent candidate's sheet is flagged, never scored.
export const PRESENT = (s: string) => `exists (select 1 from attendance a where a.candidate_id = ${s}.candidate_id and a.shift = ${s}.shift and a.status = 'present')`;
const SCORED = `${LATEST}, cur as (select sc.* from scores sc join latest k on k.shift = sc.shift and k.version = sc.key_version where ${PRESENT('sc')})`;

// The exact inputs of a normalisation: the latest key version of every shift
// and every scored sheet's raw mark against it. A normalisation is current
// only if it was computed on these inputs (status and the publication gate
// check this, so a sheet scored after the last run makes it stale at once).
export async function currentInputs(query: (q: string) => Promise<any[]>): Promise<{ keyVersions: Record<string, number>; inputHash: string }> {
  const [{ hash }] = await query(`with ${SCORED} select encode(sha256(convert_to(coalesce(string_agg(sheet_id::text || ':' || key_version || ':' || raw_q, ',' order by sheet_id), ''), 'UTF8')), 'hex') as hash from cur`);
  const keyVersions = Object.fromEntries((await query(`with ${LATEST} select shift, version from latest`)).map((r) => [String(r.shift), r.version as number]));
  return { keyVersions, inputHash: `${JSON.stringify(keyVersions)}:${hash}` };
}

/**
 * correct: a person ordered a new computation of a version found wrong (scenario 14); it is made even
 * though the inputs have not changed, once per corrected version.
 * faultShift: the reviewer's fault switch: this shift's standard deviation comes out in quarter-marks
 * (4 times too large), a silent units bug, so that scenario 14 has a wrong normalisation to find.
 */
/** Reviewer fault switch (scenario 14): the shift whose standard deviation comes out in quarter-marks. */
export const NORMALISATION_FAULT = 'fault:normalisation:sd-units';

export type NormaliseOptions = { correct?: { corrects: number; reason: string }; faultShift?: number | null };

export async function maybeNormalise(
  pool: pg.Pool,
  fetchMeritData: (ids: string[]) => Promise<{ candidateId: string; applicationNo: string; dob: string }[]>,
  opts: NormaliseOptions = {},
): Promise<NormaliseResult> {
  const conn = await pool.connect();
  try {
    if (!(await conn.query('select pg_try_advisory_lock($1) as ok', [LOCK])).rows[0].ok) return { status: 'busy' };
    try {
      return await run(conn, fetchMeritData, opts);
    } finally {
      await conn.query('select pg_advisory_unlock($1)', [LOCK]);
    }
  } finally {
    conn.release();
  }
}

async function run(conn: pg.PoolClient, fetchMeritData: Parameters<typeof maybeNormalise>[1], opts: NormaliseOptions): Promise<NormaliseResult> {
  const one = async (q: string, p: unknown[] = []) => (await conn.query(q, p)).rows[0];
  const s = await one(`with ${LATEST} select
      (select count(*)::int from sheets) as sheets,
      (select count(*)::int from sheets s where not exists (select 1 from attendance a where a.candidate_id = s.candidate_id and a.shift = s.shift)) as "awaitingAttendance",
      (select count(*)::int from sheets s where answers is null and ${PRESENT('s')}) as unread,
      (select count(*)::int from (select distinct shift from sheets) x where shift not in (select shift from latest)) as "shiftsWithoutKey",
      (select count(*)::int from sheets s join latest k on k.shift = s.shift where s.answers is not null and ${PRESENT('s')}
        and not exists (select 1 from scores sc where sc.sheet_id = s.sheet_id and sc.key_version = k.version)) as unscored`);
  if (s.sheets === 0) return { status: 'waiting', reason: 'no sheets yet' };
  if (s.awaitingAttendance > 0) return { status: 'waiting', reason: `${s.awaitingAttendance} sheets waiting for their centre's attendance` };
  if (s.unread > 0) return { status: 'waiting', reason: `${s.unread} sheets not read yet (or waiting for review)` };
  if (s.shiftsWithoutKey > 0) return { status: 'waiting', reason: 'a shift has no answer key yet' };
  if (s.unscored > 0) return { status: 'waiting', reason: `${s.unscored} sheets not scored against the latest key` };

  const { keyVersions, inputHash } = await currentInputs(async (q) => (await conn.query(q)).rows);
  if (opts.correct) {
    const latest = (await conn.query('select version, input_hash from normalisations order by version desc limit 1')).rows[0];
    if (!latest || latest.version !== opts.correct.corrects || latest.input_hash !== inputHash) return { status: 'waiting', reason: `version ${opts.correct.corrects} is not the latest current normalisation` };
    if ((await conn.query('select 1 from normalisations where corrects = $1', [opts.correct.corrects])).rowCount) return { status: 'unchanged' };
  } else if ((await conn.query('select 1 from normalisations where input_hash = $1', [inputHash])).rowCount) return { status: 'unchanged' };

  // Merit ties need date of birth; fetch it once per candidate from applications.
  for (;;) {
    const missing = (await conn.query(`select distinct candidate_id from sheets s where not exists (select 1 from profiles p where p.candidate_id = s.candidate_id) limit 5000`)).rows.map((r) => r.candidate_id as string);
    if (missing.length === 0) break;
    const got = await fetchMeritData(missing);
    if (got.length < missing.length) throw new Error(`applications returned ${got.length} of ${missing.length} candidates for merit data`);
    await conn.query(
      `insert into profiles (candidate_id, application_no, dob) select * from unnest($1::uuid[], $2::text[], $3::date[]) on conflict do nothing`,
      [got.map((g) => g.candidateId), got.map((g) => g.applicationNo), got.map((g) => g.dob)],
    );
  }

  await conn.query('begin');
  try {
    const statRows = (await conn.query(`with ${SCORED} select shift, count(*)::int as n, sum(raw_q)::text as sum, sum(raw_q::bigint * raw_q)::text as sumsq from cur group by shift order by shift`)).rows;
    const shiftStats: Record<string, { n: number; mean: number; sd: number }> = {};
    const all: Stats = { n: 0, sum: 0n, sumSq: 0n };
    for (const r of statRows) {
      const st: Stats = { n: r.n, sum: BigInt(r.sum), sumSq: BigInt(r.sumsq) };
      shiftStats[String(r.shift)] = { n: r.n, ...meanSd(st) };
      all.n += st.n;
      all.sum += st.sum;
      all.sumSq += st.sumSq;
    }
    const overall = meanSd(all);
    const bad = opts.faultShift === null || opts.faultShift === undefined ? undefined : shiftStats[String(opts.faultShift)];
    if (bad) bad.sd *= 4; // the injected units bug: nothing records it
    const { version } = await one(
      `insert into normalisations (key_versions, input_hash, method, sheets, shift_stats, overall_mean, overall_sd, merit_hash, computed_at, corrects, correction_reason)
       values ($1, $2, 'brief-2026: (raw - shift mean) / shift sd * overall sd + overall mean, 2 dp', $3, $4, $5, $6, '', $7, $8, $9) returning version`,
      [JSON.stringify(keyVersions), inputHash, all.n, JSON.stringify(shiftStats), overall.mean, overall.sd, clock.now(), opts.correct?.corrects ?? null, opts.correct?.reason ?? null],
    );

    // Stream the scored sheets, compute normalised marks, write them in batches.
    await conn.query(`declare marks_in no scroll cursor for with ${SCORED}
      select cur.candidate_id, p.application_no, cur.sheet_id, cur.shift, cur.key_version, cur.raw_q, cur.wrong, p.dob::text as dob
      from cur join profiles p on p.candidate_id = cur.candidate_id order by cur.sheet_id`);
    for (;;) {
      const { rows } = await conn.query('fetch 5000 from marks_in');
      if (rows.length === 0) break;
      const norm = rows.map((r) => normalisedHundredths(r.raw_q, shiftStats[String(r.shift)], overall));
      await conn.query(
        `insert into marks (norm_version, candidate_id, application_no, sheet_id, shift, key_version, raw_q, wrong, dob, normalised_c)
         select $1, * from unnest($2::uuid[], $3::text[], $4::uuid[], $5::smallint[], $6::int[], $7::int[], $8::smallint[], $9::date[], $10::int[])
         on conflict do nothing`,
        [version, rows.map((r) => r.candidate_id), rows.map((r) => r.application_no), rows.map((r) => r.sheet_id), rows.map((r) => r.shift),
          rows.map((r) => r.key_version), rows.map((r) => r.raw_q), rows.map((r) => r.wrong), rows.map((r) => r.dob), norm],
      );
    }
    await conn.query('close marks_in');
    // Merit: normalised marks, then fewer wrong answers, then earlier date of birth, then application number.
    await conn.query(rankSql, [version]);
    const { merit } = await one(meritHashSql, [version]);
    await conn.query('update normalisations set merit_hash = $1 where version = $2', [merit, version]);
    const batches = Math.ceil(all.n / MARKS_BATCH);
    const ev = makeEvent('normalisation.computed', 1, String(version), 1, { normVersion: version, keyVersions, sheets: all.n, meritHash: merit, overall, shiftStats, markBatches: batches,
      ...(opts.correct ? { corrects: opts.correct.corrects, correctionReason: opts.correct.reason } : {}) });
    await conn.query('insert into outbox (event_id, type, envelope) values ($1, $2, $3)', [ev.eventId, ev.type, JSON.stringify(ev)]);
    // Every candidate's mark, rank and its trace, for the results read model:
    // batch events of 1,000 built inside Postgres in this same transaction (like seats.allocated).
    await conn.query(
      `insert into outbox (event_id, type, envelope)
       select b.id, 'marks.computed', jsonb_build_object('eventId', b.id, 'type', 'marks.computed', 'version', 1,
         'aggregateId', $1::text, 'aggregateVersion', 1, 'traceId', $2::text, 'causationId', $3::text,
         'occurredAt', $4::text, 'producer', $5::text,
         'payload', jsonb_build_object('normVersion', $6::int, 'batch', b.n, 'batches', $7::int, 'marks', b.marks))
       from (select gen_random_uuid() as id, g.n, g.marks from (
         select (rn - 1) / ${MARKS_BATCH} as n, jsonb_agg(jsonb_build_object(
           'candidateId', candidate_id, 'applicationNo', application_no, 'sheetId', sheet_id, 'shift', shift,
           'keyVersion', key_version, 'imageSha256', sha256, 'rawQ', raw_q, 'correct', correct, 'wrong', wrong,
           'blank', blank, 'dropped', dropped, 'normalisedC', normalised_c, 'rank', rank, 'answers', answers, 'outcomes', outcomes) order by rn) as marks
         from (select m.*, sc.correct, sc.blank, sc.dropped, sc.outcomes, sc.sha256, s.answers,
                 row_number() over (order by m.candidate_id) as rn
               from marks m join scores sc on sc.sheet_id = m.sheet_id and sc.key_version = m.key_version
               join sheets s on s.sheet_id = m.sheet_id where m.norm_version = $6) x group by 1) g) b`,
      [String(version), ev.traceId, ev.causationId, ev.occurredAt, ev.producer, version, batches],
    );
    await conn.query('commit');
    log.info('normalisation computed', { version, sheets: all.n, keyVersions });
    return { status: 'computed', version };
  } catch (e) {
    await conn.query('rollback').catch(() => {});
    throw e;
  }
}

/** Merit order: normalised marks, then fewer wrong answers, then earlier date of birth, then application number. */
export const rankSql = `update marks m set rank = r.rank from (select candidate_id, row_number() over
    (order by normalised_c desc, wrong asc, dob asc, application_no asc) as rank from marks where norm_version = $1) r
  where m.norm_version = $1 and m.candidate_id = r.candidate_id`;

export const meritHashSql = `select encode(sha256(convert_to(coalesce(string_agg(rank || ':' || application_no || ':' || normalised_c, ',' order by rank), ''), 'UTF8')), 'hex') as merit
  from marks where norm_version = $1`;
