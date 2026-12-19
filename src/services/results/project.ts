// Applies one event to the results read model. Used by the live projector and
// by a rebuild from history. Every effect is idempotent and order-independent:
// inserts ignore what is already there, and "superseded" on a card is sticky.
import { sql } from 'drizzle-orm';
import type { Tx } from '../../lib/db.js';
import type { Envelope } from '../../lib/envelope.js';
import { cards, keys, markBatches, marks, normalisations, publications, selectionRounds, selections } from './schema.js';

export const PROJECTED_TYPES = {
  'admit-cards': ['cards.issued', 'cards.superseded'],
  scoring: ['answer_key.published', 'normalisation.computed', 'marks.computed', 'result.publication.scheduled', 'selections.published'],
} as const;
export const ALL_TYPES = [...PROJECTED_TYPES['admit-cards'], ...PROJECTED_TYPES.scoring];

type IssuedCard = {
  cardId: string; candidateId: string; version: number; applicationNo?: string; centreId: number;
  centreCode?: string; district?: string; shift: number; seatNo?: number; qrTokenSha256?: string;
};

export async function project(tx: Tx, e: Envelope): Promise<void> {
  const p = e.payload as any;
  switch (e.type) {
    case 'cards.issued': {
      const list = p.cards as IssuedCard[];
      if (list.length === 0) return;
      await tx
        .insert(cards)
        .values(list.map((c) => ({ cardId: c.cardId, candidateId: c.candidateId, version: c.version, issued: true, applicationNo: c.applicationNo ?? null,
          centreId: c.centreId, centreCode: c.centreCode ?? null, district: c.district ?? null, shift: c.shift, seatNo: c.seatNo ?? null, qrTokenSha256: c.qrTokenSha256 ?? null })))
        .onConflictDoUpdate({
          target: cards.cardId,
          set: { issued: true, applicationNo: sql`excluded.application_no`, centreId: sql`excluded.centre_id`, centreCode: sql`excluded.centre_code`,
            district: sql`excluded.district`, shift: sql`excluded.shift`, seatNo: sql`excluded.seat_no`, qrTokenSha256: sql`excluded.qr_token_sha256` },
        });
      return;
    }
    case 'cards.superseded': {
      const list = p.cards as { cardId: string; candidateId: string; version: number }[];
      if (list.length === 0) return;
      await tx
        .insert(cards)
        .values(list.map((c) => ({ cardId: c.cardId, candidateId: c.candidateId, version: c.version, superseded: true, supersededReason: p.reason ?? null })))
        .onConflictDoUpdate({ target: cards.cardId, set: { superseded: true, supersededReason: sql`excluded.superseded_reason` } });
      return;
    }
    case 'answer_key.published':
      await tx.insert(keys).values({ shift: p.shift, version: p.version, kind: p.kind, items: p.items }).onConflictDoNothing();
      return;
    case 'normalisation.computed':
      await tx
        .insert(normalisations)
        .values({ version: p.normVersion, sheets: p.sheets, markBatches: p.markBatches ?? Math.ceil(p.sheets / 1000), meritHash: p.meritHash,
          overallMean: p.overall.mean, overallSd: p.overall.sd, shiftStats: p.shiftStats })
        .onConflictDoNothing();
      return;
    case 'marks.computed': {
      const list = p.marks as any[];
      if (list.length > 0) {
        await tx.execute(sql`insert into marks (norm_version, candidate_id, application_no, sheet_id, shift, key_version, image_sha256, raw_q,
            correct, wrong, blank, dropped, normalised_c, rank, answers, outcomes)
          select ${p.normVersion}::int, x."candidateId", x."applicationNo", x."sheetId", x.shift, x."keyVersion", x."imageSha256", x."rawQ",
            x.correct, x.wrong, x.blank, x.dropped, x."normalisedC", x.rank, x.answers, x.outcomes
          from jsonb_to_recordset(${JSON.stringify(list)}::jsonb) as x("candidateId" uuid, "applicationNo" text, "sheetId" uuid, shift smallint,
            "keyVersion" int, "imageSha256" text, "rawQ" int, correct smallint, wrong smallint, blank smallint, dropped smallint,
            "normalisedC" int, rank int, answers text, outcomes text)
          on conflict do nothing`);
      }
      await tx.insert(markBatches).values({ normVersion: p.normVersion, batch: p.batch, batches: p.batches }).onConflictDoNothing();
      return;
    }
    case 'result.publication.scheduled':
      await tx
        .insert(publications)
        .values({ revision: p.revision, kind: p.kind, normVersion: p.normVersion, meritHash: p.meritHash, announceAt: new Date(p.announceAt), reason: p.reason })
        .onConflictDoNothing();
      return;
    case 'selections.published': {
      const list = p.selected as { candidateId: string; applicationNo: string; rank: number }[];
      if (list.length) await tx.insert(selections).values(list.map((c) => ({ revision: p.revision, departmentId: p.departmentId, ...c }))).onConflictDoNothing();
      await tx.insert(selectionRounds)
        .values({ revision: p.revision, departmentId: p.departmentId, normVersion: p.normVersion, announceAt: new Date(p.announceAt), reason: p.reason, selected: list.length })
        .onConflictDoNothing();
      return;
    }
    default:
      return; // an event this model does not use
  }
}
