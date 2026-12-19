// Event shapes that have more than one version, and how every consumer reads them.
//
// Rule: a producer may start publishing a new version at any time, and old and new
// producers may run side by side. Every consumer reads each event through one reader
// here, which turns every version it knows into the shape the consumer works with.
// A consumer that does not yet know a version (old code) never guesses: the reader
// throws NewerVersionError and the bus defers the message back to a retry queue
// without counting it as a failure, so it waits for an upgraded consumer (scenario 17).
import { understood } from './ops.js';
import type { Envelope } from './envelope.js';

export class NewerVersionError extends Error {
  constructor(readonly type: string, readonly version: number, readonly max: number) {
    super(`${type} v${version} is newer than this consumer understands (v${max})`);
  }
}

/** The highest version of each type this code can read. */
export const KNOWN: Record<string, number> = { 'sheet.read': 2 };

function check(e: Envelope): void {
  const max = understood(e.type, KNOWN[e.type] ?? 1);
  if (e.version > max) throw new NewerVersionError(e.type, e.version, max);
}

// ---------------------------------------------------------------- sheet.read
// v1: { sheetId, candidateId, shift, imageKey, sha256, answers }
//     answers: 150 characters, A-D, '-' blank, '*' several bubbles marked (which ones is lost)
// v2: { sheetId, candidateId, shift, image: { key, sha256 }, marks: string[150] }
//     marks[i]: the letters of every bubble marked at question i+1 ('' blank, 'AC' two marked),
//     so a person reviewing a sheet sees what was marked. Scoring still counts several marks as wrong.
export type SheetRead = { sheetId: string; candidateId: string; shift: number; imageKey: string; sha256: string; answers: string };

export function sheetReadEvent(version: 1 | 2, s: SheetRead & { marks: string[] }): { version: number; payload: unknown } {
  const { sheetId, candidateId, shift, imageKey, sha256, answers, marks } = s;
  if (version === 1) return { version, payload: { sheetId, candidateId, shift, imageKey, sha256, answers } };
  return { version, payload: { sheetId, candidateId, shift, image: { key: imageKey, sha256 }, marks } };
}

export function readSheetRead(e: Envelope): SheetRead {
  check(e);
  const p = e.payload as any;
  if (e.version === 1) return { sheetId: p.sheetId, candidateId: p.candidateId, shift: p.shift, imageKey: p.imageKey, sha256: p.sha256, answers: p.answers };
  if (e.version === 2) {
    if (!Array.isArray(p.marks) || p.marks.length !== 150) throw new Error('sheet.read v2 without 150 marks');
    const answers = (p.marks as string[]).map((m) => (m.length === 0 ? '-' : m.length === 1 ? m : '*')).join('');
    return { sheetId: p.sheetId, candidateId: p.candidateId, shift: p.shift, imageKey: p.image.key, sha256: p.image.sha256, answers };
  }
  throw new NewerVersionError(e.type, e.version, KNOWN[e.type]);
}
