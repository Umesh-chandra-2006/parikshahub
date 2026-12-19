// The answer sheet image format, shared by the scanning hub simulator (which
// draws sheets) and the scan-worker (which reads them back from the pixels).
//
// A sheet is a greyscale PNG: a header row with a fixed alignment pattern,
// then one row per question with four bubbles (A to D). A bubble is read as
// filled when its centre is dark, empty when light, and anything in between
// is "unclear", which sends the whole sheet to a person.
//
// Answers are a string with one character per question:
//   A B C D  one bubble filled   -  blank   *  more than one bubble filled
import { PNG } from 'pngjs';

export const QUESTIONS = 150;
export const OPTIONS = ['A', 'B', 'C', 'D'] as const;
const CELL = 8;
const WIDTH = CELL * (1 + OPTIONS.length);
const HEADER = CELL * 2;
const HEIGHT = HEADER + CELL * QUESTIONS;
const PATTERN = [0, 255, 0, 255, 0]; // header cells: dark, light, dark, light, dark

export type DrawOptions = { unclear?: number[] }; // question indexes drawn with a faint, half-filled mark

export function drawSheet(answers: string, opts: DrawOptions = {}): Buffer {
  if (answers.length !== QUESTIONS) throw new Error(`answers must have ${QUESTIONS} characters`);
  const png = new PNG({ width: WIDTH, height: HEIGHT });
  png.data.fill(255);
  const fill = (cx: number, cy: number, grey: number, inset = 1) => {
    for (let y = cy * CELL + inset; y < (cy + 1) * CELL - inset; y++) {
      for (let x = cx * CELL + inset; x < (cx + 1) * CELL - inset; x++) {
        const i = (y * WIDTH + x) * 4;
        png.data[i] = png.data[i + 1] = png.data[i + 2] = grey;
        png.data[i + 3] = 255;
      }
    }
  };
  PATTERN.forEach((g, c) => fill(c, 0, g, 0));
  const unclear = new Set(opts.unclear ?? []);
  for (let q = 0; q < QUESTIONS; q++) {
    const row = HEADER / CELL + q;
    fill(0, row, 0, 3); // timing mark on the left edge of every row
    const a = answers[q];
    const marked = a === '*' ? [0, 2] : a === '-' ? [] : [OPTIONS.indexOf(a as (typeof OPTIONS)[number])];
    if (marked.some((m) => m < 0)) throw new Error(`bad answer '${a}' at question ${q + 1}`);
    for (const m of marked) fill(1 + m, row, unclear.has(q) ? 140 : 20);
    if (unclear.has(q) && marked.length === 0) fill(1, row, 140);
  }
  return PNG.sync.write(png);
}

export type ReadResult =
  | { ok: true; answers: string; marks: string[] }
  | { ok: false; reason: 'corrupt'; detail: string }
  | { ok: false; reason: 'unclear'; questions: number[] };

export function readSheet(image: Buffer): ReadResult {
  let png: PNG;
  try {
    png = PNG.sync.read(image);
  } catch (e) {
    return { ok: false, reason: 'corrupt', detail: `not a readable PNG: ${(e as Error).message}` };
  }
  if (png.width !== WIDTH || png.height !== HEIGHT) {
    return { ok: false, reason: 'corrupt', detail: `wrong size ${png.width}x${png.height}` };
  }
  // Mean grey of a cell's centre (the middle 4x4 pixels).
  const centre = (cx: number, cy: number) => {
    let sum = 0;
    for (let y = cy * CELL + 2; y < cy * CELL + 6; y++) {
      for (let x = cx * CELL + 2; x < cx * CELL + 6; x++) sum += png.data[(y * WIDTH + x) * 4];
    }
    return sum / 16;
  };
  for (let c = 0; c < PATTERN.length; c++) {
    if (Math.abs(centre(c, 0) - PATTERN[c]) > 60) return { ok: false, reason: 'corrupt', detail: 'alignment pattern not found' };
  }
  let answers = '';
  const marks: string[] = [];
  const unclear: number[] = [];
  for (let q = 0; q < QUESTIONS; q++) {
    const row = HEADER / CELL + q;
    const filled: number[] = [];
    for (let o = 0; o < OPTIONS.length; o++) {
      const g = centre(1 + o, row);
      if (g < 90) filled.push(o);
      else if (g < 200) unclear.push(q);
    }
    answers += filled.length === 0 ? '-' : filled.length === 1 ? OPTIONS[filled[0]] : '*';
    marks.push(filled.map((o) => OPTIONS[o]).join(''));
  }
  if (unclear.length > 0) return { ok: false, reason: 'unclear', questions: [...new Set(unclear)] };
  return { ok: true, answers, marks };
}
