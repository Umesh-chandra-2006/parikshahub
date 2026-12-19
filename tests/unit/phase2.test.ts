import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { drawSheet, readSheet, QUESTIONS } from '../../src/lib/omr.js';
import { readCardToken, signCard } from '../../src/services/admit-cards/qr.js';
import { explainChange, meanSd, normalisedHundredths, scoreSheet } from '../../src/services/scoring/rules.js';
import { oracleChangedQuestions, oracleMerit, oracleRaw } from '../../src/runner/oracle.js';

const answer = fc.constantFrom('A', 'B', 'C', 'D', '-', '*');
const answers = fc.array(answer, { minLength: QUESTIONS, maxLength: QUESTIONS }).map((a) => a.join(''));
const keyItem = fc.oneof(
  { weight: 8, arbitrary: fc.constantFrom('A', 'B', 'C', 'D') },
  { weight: 1, arbitrary: fc.constantFrom('AB', 'AC', 'BD', 'CD', 'ABC') },
  { weight: 1, arbitrary: fc.constant('#') },
);
const key = fc.array(keyItem, { minLength: QUESTIONS, maxLength: QUESTIONS });

describe('answer sheet images (OMR)', () => {
  it('reads back exactly what was drawn, for random sheets', () => {
    fc.assert(fc.property(answers, (a) => {
      expect(readSheet(drawSheet(a))).toMatchObject({ ok: true, answers: a });
    }), { numRuns: 60 });
  });
  it('sends a faint mark to a person, and refuses a corrupt image', () => {
    const a = 'A'.repeat(QUESTIONS);
    expect(readSheet(drawSheet(a, { unclear: [4, 9] }))).toEqual({ ok: false, reason: 'unclear', questions: [4, 9] });
    expect(readSheet(Buffer.from('not a png at all')).ok).toBe(false);
    const png = drawSheet(a);
    expect(readSheet(png.subarray(0, png.length / 2))).toMatchObject({ ok: false, reason: 'corrupt' });
  });
});

describe('admit card QR tokens', () => {
  it('verifies our signature and refuses a forged or altered token', () => {
    const t = signCard('k1', '00000000-0000-4000-8000-000000000001', 3);
    expect(readCardToken('k1', t)).toEqual({ cardId: '00000000-0000-4000-8000-000000000001', version: 3 });
    expect(readCardToken('k2', t)).toBeNull();
    const [body, sig] = t.split('.');
    const otherBody = Buffer.from('00000000-0000-4000-8000-000000000001:4').toString('base64url');
    expect(readCardToken('k1', `${otherBody}.${sig}`)).toBeNull();
    expect(readCardToken('k1', `${body}.`)).toBeNull();
  });
});

describe('scoring rules', () => {
  it('agree with the independent oracle on random sheets and keys', () => {
    fc.assert(
      fc.property(answers, key, (a, k) => {
        const s = scoreSheet(a, k);
        const o = oracleRaw(a, k);
        expect(s.rawQ).toBe(o.q);
        expect(s.wrong).toBe(o.wrong);
        expect(s.correct + s.wrong + s.blank + s.dropped).toBe(QUESTIONS);
      }),
      { numRuns: 300 },
    );
  });
  it('a dropped question gives everyone the mark, even a blank', () => {
    const k = Array(QUESTIONS).fill('A');
    k[0] = '#';
    expect(scoreSheet('-' + 'A'.repeat(QUESTIONS - 1), k).rawQ).toBe(QUESTIONS * 4);
  });
  it('explains exactly the questions whose marks or key changed', () => {
    fc.assert(
      fc.property(answers, key, key, (a, k1, k2) => {
        const s1 = scoreSheet(a, k1);
        const s2 = scoreSheet(a, k2);
        const qs = explainChange(a, k1, k2, s1.outcomes, s2.outcomes).map((c) => c.question);
        expect(qs).toEqual(oracleChangedQuestions(a, k1, k2));
        const total = explainChange(a, k1, k2, s1.outcomes, s2.outcomes).reduce((n, c) => n + c.changeInMarks, 0);
        expect(total).toBeCloseTo((s2.rawQ - s1.rawQ) / 4, 10);
      }),
      { numRuns: 200 },
    );
  });
  it('normalisation matches the oracle for random cohorts, independent of order', () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.integer({ min: -150, max: 600 }), fc.integer({ min: 0, max: 2 })), { minLength: 3, maxLength: 200 }), (rows) => {
        const by = [0, 1, 2].map((sh) => rows.filter((r) => r[1] === sh).map((r) => r[0]));
        const st = (v: number[]) => meanSd({ n: v.length, sum: BigInt(v.reduce((a, b) => a + b, 0)), sumSq: BigInt(v.reduce((a, b) => a + b * b, 0)) });
        const overall = st(rows.map((r) => r[0]));
        const mine = rows.map((r) => normalisedHundredths(r[0], st(by[r[1]]), overall));
        // The oracle computes the same marks through its own code path.
        const sheets = rows.map((r, i) => ({ candidateId: String(i), applicationNo: String(i).padStart(6, '0'), dob: '2000-01-01', shift: r[1], answers: '' }));
        const oracle = oracleMerit(sheets, {}, (s) => rows[Number(s.candidateId)][0]);
        const byId = new Map(oracle.map((o) => [o.candidateId, o.normalisedC]));
        rows.forEach((_, i) => expect(mine[i]).toBe(byId.get(String(i))));
      }),
      { numRuns: 200 },
    );
  });
});
