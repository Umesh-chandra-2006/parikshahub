# Events and queues

Status: covers modules M0 to M5 (applications, payments, allocation, admit cards, scanning, scoring). Later modules add to this file.

## Broker layout

- One durable **topic exchange** `events`. The routing key is the event `type`.
- Each consumer owns one durable queue, bound to the types it needs.
- Each consumer queue `Q` has three retry queues, `Q.retry.1000`, `Q.retry.5000` and `Q.retry.30000`. These are TTL queues that dead-letter back into `Q`, plus `Q.dlq`.
- **Retry rule:** a handler that throws is retried after 1 s, 5 s and then 30 s. After the last attempt (4 in total by default, 3 for allocation runs) the message goes to `Q.dlq` and an alert is raised. A message that cannot be parsed goes straight to `Q.dlq`, with an alert.
- **Back-pressure:** each consumer sets a prefetch limit, so at most that many messages are unacknowledged at once. The broker blocks publishers when it reaches its memory watermark (256 MiB). Outbox rows wait safely in Postgres until then.
- **Publishing:** never directly from a request. A state change and its event are written in one transaction to the service's `outbox` table. A relay publishes them with publisher confirms and only then marks them published. If the process dies in between, the event is published again later (at-least-once delivery).
- **Consuming:** every consumer inserts `(consumer, eventId)` into its `inbox` table in the same transaction as its effect. A duplicate delivery inserts nothing and changes nothing.

## Envelope (all events)

```json
{
  "eventId": "uuid, unique per event",
  "type": "fee.settled",
  "version": 1,
  "aggregateId": "id of the thing that changed",
  "aggregateVersion": 2,
  "traceId": "same ID as the request or job that caused it",
  "causationId": "eventId of the event that caused this one, or null",
  "occurredAt": "ISO time on the platform clock",
  "producer": "component name",
  "payload": {}
}
```

Consumers check the envelope with a schema. Version handling (old and new shapes side by side) is added in module M8, scenario 17.

## Catalogue

| Type | v | Producer | Consumers (queue) | Payload |
|---|---|---|---|---|
| `application.submitted` | 1 | applications | payments (`payments.applications`), allocation (`allocation.candidates`) | `candidateId, applicationNo, appliedAt, prefs[3], needsGroundFloor, needsScribe, feeWaiver` |
| `applications.imported` | 1 | applications (bulk import) | same as above | `candidates: [same shape as above]`, up to 1,000 per event |
| `fee.settled` | 1 | payments, payment-reconciler | allocation (`allocation.candidates`) | `applicantId, applicationNo, method (gateway, challan or waiver), amountPaise` |
| `fees.settled` | 1 | payments (waivers in a bulk import, challan import) | allocation (`allocation.candidates`) | `applicants: [same shape as fee.settled]` |
| `payment.recheck.requested` | 1 | payments (callback, create time-out), payment-reconciler (sweep) | payment-reconciler (`payments.recheck`) | `merchantOrderId, reason` |
| `payment.mismatch.flagged` | 1 | payment-reconciler | none yet (finance alert is raised directly) | `merchantOrderId, reason` |
| `allocation.run.requested` | 1 | allocation | allocation-worker (`allocation.runs`, prefetch 1) | `runId, mode (publish or verify)` |
| `allocation.completed` | 1 | allocation-worker | none yet | `runId, mode, published, matches, inputHash, outputHash, eligible, placed, unplaced, fallback` |
| `seats.allocated` | 1 | allocation-worker, in the publish transaction | admit-cards (`admit-cards.seats`, prefetch 2) | `runId, publishedSeq, batch, batches, seats: [candidateId, applicationNo, centreId, centreCode, district, shift, seatNo]`, up to 1,000 seats per event |
| `candidate.photo.changed` | 1 | applications | none yet (urgent reissue in M7, scenario 5) | `candidateId, photoVersion` |
| `cards.release.requested` | 1 | admit-cards | admit-cards (`admit-cards.release`, prefetch 1) | `releaseId` |
| `cards.generate.bulk` | 1 | admit-cards (release, newly seated candidates) | card-worker (`card-worker.bulk`, prefetch 1) | `cardIds`, up to 100 |
| `cards.generate.urgent` | 1 | admit-cards (reissue, seat changed) | card-worker (`card-worker.urgent`, prefetch 2) | `cardIds` |
| `cards.issued` | 1 | card-worker | none yet (results read model in M6) | `cards: [cardId, candidateId, version, centreId, shift]` |
| `cards.superseded` | 1 | admit-cards | none yet (read model in M6) | `reason, cards: [cardId, candidateId, version]` |
| `sheet.received` | 1 | scanning (first upload of a sheet) | scan-worker (`scan-worker.sheets`, prefetch 8), scoring-worker (`scoring-worker.sheets`) | `sheetId, candidateId, shift, imageKey, sha256` |
| `sheet.conflict` | 1 | scanning (different image for a held sheet) | none yet (review queue in M8) | `sheetId, candidateId, shift, hubId, batchId, seq` |
| `scan.batch.completed` | 1 | scanning | none yet | `hubId, batchId, shift, centreId, sheets` |
| `sheet.read` | 1 | scan-worker | scoring-worker (`scoring-worker.sheets`, prefetch 16) | `sheetId, candidateId, shift, imageKey, sha256, answers` (150 characters: A-D, `-` blank, `*` several marks) |
| `sheet.needs_review` | 1 | scan-worker | none yet (review in M8, scenario 8) | `sheetId, candidateId, shift, imageKey, sha256, reason (unclear or corrupt), problem` |
| `answer_key.published` | 1 | scoring | none yet (audit in M8) | `shift, version, kind (provisional or final), reason, items[150]` |
| `scores.compute.requested` | 1 | scoring, in the key's transaction | scoring-worker (`scoring-worker.compute`, prefetch 2) | `shift, keyVersion, sheetIds`, up to 500 |
| `normalisation.computed` | 1 | scoring-worker | none yet (read model in M6) | `normVersion, keyVersions, sheets, meritHash, overall, shiftStats` |
| `result.publication.scheduled` | 1 | scoring | none yet (read model and notifications in M6/M7) | `revision, kind, normVersion, meritHash, announceAt, reason` |

Personal details (name, phone, date of birth) are not put in events. They stay in the applications service (invariant 10).

### Why batch events exist

Loading 9 lakh applicants one event at a time costs one inbox row and one transaction per applicant in every consumer. The bulk import and the challan import therefore publish one event per 1,000 applicants. Each consumer applies a whole batch in one transaction, keyed by the batch's `eventId`.

### Events built inside Postgres

`seats.allocated` (900 events for 9 lakh seats) and `scores.compute.requested` are written by a single `insert ... select` into the outbox, in the same transaction as the run's publication or the key version. The state and its events can never disagree, and the rows never pass through a Node process's memory.

## Queues and workers added in M3 to M5

| Queue | Worker | Why it is separate |
|---|---|---|
| `card-worker.urgent` | card-worker (2 replicas) | Reissues must not wait behind the 9-lakh release. Its own channel and prefetch, consumed in parallel with bulk. |
| `card-worker.bulk` | card-worker | The release run, 100 cards a job, prefetch 1 per worker. A job is acknowledged only after its cards are marked generated; if a worker dies, the job is redelivered and only still-pending cards are rendered again, to the same object key. |
| `admit-cards.release` | admit-cards | Creates pending cards 1,000 per transaction; redelivery continues where it stopped. |
| `scan-worker.sheets` | scan-worker | One message per new sheet. A corrupt image is set aside with an alert; it never blocks the queue. |
| `scoring-worker.sheets` | scoring-worker | Keeps scoring's copy of every sheet; scores a newly read sheet against the latest key. |
| `scoring-worker.compute` | scoring-worker | Re-score jobs for a key version, 500 sheets each. Inserts are idempotent on (sheet, key version). |

Every queue has the same 1 s / 5 s / 30 s retry tiers and a `.dlq` with an alert.

## Hub uploads (scanning hub to scanning)

A hub authenticates with `x-hub-id` and `x-hub-key`, the hex HMAC-SHA256 of the hub ID under the board's `HUB_KEY`. Each sheet upload carries `x-content-sha256`; a body that does not match (a cut-off upload) is refused and never stored.

## Ordering

Events may arrive in any order. A `fee.settled` can reach allocation before its `application.submitted`. Allocation's upsert sets only the fields each event carries, and a candidate becomes eligible once both have arrived.

The same rule holds later: admit cards applies a seat only from a newer published run (`publishedSeq`), so a late batch from an older run changes nothing. Scoring accepts `sheet.read` before `sheet.received`; answers are set once and never replaced.

## Gateway callbacks (simulator to payments)

`POST /gateway/callback` carries the header `x-gateway-signature`, which is the hex HMAC-SHA256 of the raw JSON body using `GATEWAY_WEBHOOK_KEY`. Payments stores each `callbackId` once and asks the reconciler to recheck. A callback never moves money by itself.

## Department notifications

Not built yet (M7/M8). Each department will have its own signing key.
