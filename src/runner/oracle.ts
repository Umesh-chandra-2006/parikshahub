// An independent re-implementation of the brief's marking rules, used by the
// scenario runner to check the platform's numbers. It shares no code with the
// scoring service: if both agree on every sheet, the rules were applied as written.
//
// Brief: correct +1, wrong -0.25, blank 0; a dropped question gives everyone +1;
// a question with more than one correct answer accepts any of them.
// normalised = (raw - shift mean) / shift sd * overall sd + overall mean, 2 dp.
// Merit: normalised marks, then fewer wrong answers, then earlier date of birth.

export type OracleSheet = { candidateId: string; applicationNo: string; dob: string; shift: number; answers: string };

/** Raw marks in quarter-marks, and the number of wrong answers. */
export function oracleRaw(answers: string, key: string[]): { q: number; wrong: number; perQuestion: number[] } {
  let q = 0;
  let wrong = 0;
  const perQuestion: number[] = [];
  key.forEach((accepted, i) => {
    const a = answers.charAt(i);
    let m: number;
    if (accepted === '#') m = 4;
    else if (a === '-') m = 0;
    else if (a.length === 1 && a !== '*' && accepted.split('').includes(a)) m = 4;
    else m = -1;
    if (m === -1) wrong++;
    q += m;
    perQuestion.push(m);
  });
  return { q, wrong, perQuestion };
}

function stats(values: number[]): { mean: number; sd: number } {
  // Exact integer sums of quarter-marks, then one division each.
  const n = values.length;
  let s = 0n;
  let s2 = 0n;
  for (const v of values) {
    s += BigInt(v);
    s2 += BigInt(v) * BigInt(v);
  }
  const mean = Number(s) / (4 * n);
  const sd = Math.sqrt(Number(BigInt(n) * s2 - s * s)) / (4 * n);
  return { mean, sd };
}

export type OracleMark = { candidateId: string; applicationNo: string; rawQ: number; normalisedC: number; rank: number };

/** `rawOf` lets a unit test supply raw marks directly instead of answers and keys. */
export function oracleMerit(sheets: OracleSheet[], keys: Record<number, string[]>, rawOf?: (s: OracleSheet) => number): OracleMark[] {
  const scored = sheets.map((s) => ({ ...s, ...(rawOf ? { q: rawOf(s), wrong: 0 } : oracleRaw(s.answers, keys[s.shift])) }));
  const byShift = new Map<number, number[]>();
  for (const s of scored) byShift.set(s.shift, [...(byShift.get(s.shift) ?? []), s.q]);
  const shiftStats = new Map([...byShift].map(([k, v]) => [k, stats(v)]));
  const overall = stats(scored.map((s) => s.q));
  const withNorm = scored.map((s) => {
    const st = shiftStats.get(s.shift)!;
    const x = st.sd === 0 ? overall.mean : ((s.q / 4 - st.mean) / st.sd) * overall.sd + overall.mean;
    const c = Math.sign(x) * Math.round(Number(Math.abs(x).toFixed(2)) * 100);
    return { ...s, normalisedC: c };
  });
  withNorm.sort(
    (a, b) =>
      b.normalisedC - a.normalisedC || a.wrong - b.wrong || (a.dob < b.dob ? -1 : a.dob > b.dob ? 1 : 0) || (a.applicationNo < b.applicationNo ? -1 : 1),
  );
  return withNorm.map((s, i) => ({ candidateId: s.candidateId, applicationNo: s.applicationNo, rawQ: s.q, normalisedC: s.normalisedC, rank: i + 1 }));
}

/** Questions whose marks changed for this sheet between two keys. */
export function oracleChangedQuestions(answers: string, oldKey: string[], newKey: string[]): number[] {
  const a = oracleRaw(answers, oldKey).perQuestion;
  const b = oracleRaw(answers, newKey).perQuestion;
  const out: number[] = [];
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i] || oldKey[i] !== newKey[i]) out.push(i + 1);
  return out;
}
