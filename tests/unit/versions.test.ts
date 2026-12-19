import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { drawSheet, readSheet, QUESTIONS } from '../../src/lib/omr.js';
import { NewerVersionError, readSheetRead, sheetReadEvent } from '../../src/lib/event-versions.js';
import type { Envelope } from '../../src/lib/envelope.js';

const answers = fc.array(fc.constantFrom('A', 'B', 'C', 'D', '-', '*'), { minLength: QUESTIONS, maxLength: QUESTIONS }).map((a) => a.join(''));
const env = (version: number, payload: unknown): Envelope => ({
  eventId: '00000000-0000-4000-8000-000000000000', type: 'sheet.read', version, aggregateId: 's', aggregateVersion: 1,
  traceId: 't', causationId: null, occurredAt: new Date(0).toISOString(), producer: 'test', payload,
});

describe('sheet.read versions (scenario 17)', () => {
  it('v1 and v2 of the same read sheet give a consumer the same sheet', () => {
    fc.assert(fc.property(answers, (a) => {
      const read = readSheet(drawSheet(a));
      if (!read.ok) throw new Error('unreadable');
      const base = { sheetId: 's1', candidateId: 'c1', shift: 1, imageKey: 'sheets/x.png', sha256: 'ab', answers: read.answers, marks: read.marks };
      const v1 = sheetReadEvent(1, base);
      const v2 = sheetReadEvent(2, base);
      expect(v2.payload).not.toHaveProperty('answers');
      const r1 = readSheetRead(env(1, v1.payload));
      expect(readSheetRead(env(2, v2.payload))).toEqual(r1);
      expect(r1.answers).toBe(a);
    }), { numRuns: 100 });
  });

  it('a version newer than the reader knows is refused, never guessed', () => {
    expect(() => readSheetRead(env(3, { anything: true }))).toThrow(NewerVersionError);
  });
});
