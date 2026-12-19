// Scoring and normalisation rules, as pure functions. Marks are kept as whole
// quarter-marks (correct +4, wrong -1, blank 0), so sums are exact integers
// and never depend on the order sheets were processed in.
//
// A key item is the set of accepted letters ("B", or "BC" when two answers are
// correct), or "#" for a dropped question, which gives everyone +1 (+4 quarters).
// A sheet answer is A-D, "-" for blank, or "*" for more than one bubble filled,
// which is counted as a wrong answer.

export const DROPPED = '#';
export type Outcome = 'c' | 'w' | 'b' | 'd'; // correct, wrong, blank, dropped

export type SheetScore = { rawQ: number; correct: number; wrong: number; blank: number; dropped: number; outcomes: string };

export function scoreSheet(answers: string, items: string[]): SheetScore {
  if (answers.length !== items.length) throw new Error(`sheet has ${answers.length} answers, key has ${items.length}`);
  let rawQ = 0, correct = 0, wrong = 0, blank = 0, dropped = 0;
  let outcomes = '';
  for (let q = 0; q < items.length; q++) {
    const item = items[q];
    const a = answers[q];
    let o: Outcome;
    if (item === DROPPED) o = 'd';
    else if (a === '-') o = 'b';
    else if (a !== '*' && item.includes(a)) o = 'c';
    else o = 'w';
    if (o === 'd') { rawQ += 4; dropped++; }
    else if (o === 'c') { rawQ += 4; correct++; }
    else if (o === 'w') { rawQ -= 1; wrong++; }
    else blank++;
    outcomes += o;
  }
  return { rawQ, correct, wrong, blank, dropped, outcomes };
}

export const QUARTERS: Record<Outcome, number> = { c: 4, d: 4, w: -1, b: 0 };

export type Stats = { n: number; sum: bigint; sumSq: bigint };

/** Mean and population standard deviation in marks, from exact integer sums of quarter-marks. */
export function meanSd(s: Stats): { mean: number; sd: number } {
  if (s.n === 0) return { mean: 0, sd: 0 };
  const n = BigInt(s.n);
  const mean = Number(s.sum) / (4 * s.n);
  const varNum = n * s.sumSq - s.sum * s.sum; // exact: n^2 * 16 * variance
  const sd = Math.sqrt(Number(varNum)) / (4 * s.n);
  return { mean, sd };
}

/**
 * The brief's formula: (raw - shift mean) / shift SD * overall SD + overall mean,
 * rounded to 2 decimal places (half away from zero), returned in hundredths.
 * A shift where everyone has the same raw mark (SD 0) maps everyone to the overall mean.
 */
export function normalisedHundredths(rawQ: number, shift: { mean: number; sd: number }, overall: { mean: number; sd: number }): number {
  const raw = rawQ / 4;
  const x = shift.sd === 0 ? overall.mean : ((raw - shift.mean) / shift.sd) * overall.sd + overall.mean;
  // toFixed rounds the exact binary value, ties away from zero; Math.round(x * 100) can misround at .xx5.
  return Math.sign(x) * Math.round(Number(Math.abs(x).toFixed(2)) * 100);
}

/** Which questions changed between two scorings of one sheet, and why: what a candidate is shown. */
export function explainChange(answers: string, oldItems: string[], newItems: string[], oldOutcomes: string, newOutcomes: string) {
  const changes = [];
  for (let q = 0; q < newItems.length; q++) {
    if (oldItems[q] === newItems[q] && oldOutcomes[q] === newOutcomes[q]) continue;
    const o = oldOutcomes[q] as Outcome;
    const n = newOutcomes[q] as Outcome;
    const why =
      newItems[q] === DROPPED
        ? 'question dropped: everyone gets the mark'
        : oldItems[q] === DROPPED
          ? 'question restored'
          : `answer key changed from ${oldItems[q]} to ${newItems[q]}`;
    changes.push({ question: q + 1, yourAnswer: answers[q], oldKey: oldItems[q], newKey: newItems[q], before: o, after: n, why, changeInMarks: (QUARTERS[n] - QUARTERS[o]) / 4 });
  }
  return changes;
}
