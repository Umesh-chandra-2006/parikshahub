# Events and queues

Status: covers modules M0 to M8 (applications, payments, allocation, admit cards, scanning, scoring, results read model, notifications and objections, audit; M8 additions are listed at the end).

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

Consumers check the envelope with a schema. Version handling (old and new shapes side by side) was added in module M8, scenario 17 (see "Added in M8").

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
| `seats.allocated` | 1 | allocation-worker, in the publish transaction; allocation, when a centre is cancelled (only the moved seats, a newer `publishedSeq`) | admit-cards (`admit-cards.seats`, prefetch 2) | `runId, publishedSeq, batch, batches, seats: [candidateId, applicationNo, centreId, centreCode, district, shift, seatNo]`, up to 1,000 seats per event |
| `candidate.photo.changed` | 1 | applications | admit-cards (`admit-cards.photos`) | `candidateId, photoVersion` |
| `cards.release.requested` | 1 | admit-cards | admit-cards (`admit-cards.release`, prefetch 1) | `releaseId` |
| `cards.generate.bulk` | 1 | admit-cards (release, newly seated candidates) | card-worker (`card-worker.bulk`, prefetch 1) | `cardIds`, up to 100 |
| `cards.generate.urgent` | 1 | admit-cards (reissue, seat changed) | card-worker (`card-worker.urgent`, prefetch 2) | `cardIds` |
| `cards.issued` | 1 | card-worker | results-projector (`results.projector`) | `cards: [cardId, candidateId, version, centreId, shift, centreCode, district, seatNo, applicationNo, qrTokenSha256]` (the last five added in M6; a hash of the QR token, never the token) |
| `cards.superseded` | 1 | admit-cards | results-projector | `reason, cards: [cardId, candidateId, version]` |
| `sheet.received` | 1 | scanning (first upload of a sheet) | scan-worker (`scan-worker.sheets`, prefetch 8), scoring-worker (`scoring-worker.sheets`) | `sheetId, candidateId, shift, imageKey, sha256` |
| `sheet.conflict` | 1 | scanning (different image for a held sheet) | audit (copy only); no other consumer: scanning raises a `sheet-conflict` alert in the same request and keeps the different image as an open conflict; the first image is never replaced | `sheetId, candidateId, shift, hubId, batchId, seq` |
| `scan.batch.completed` | 1 | scanning | none yet | `hubId, batchId, shift, centreId, sheets` |
| `sheet.read` | 1 | scan-worker; scanning (a person's review, scenario 8) | scoring-worker (`scoring-worker.sheets`, prefetch 16) | `sheetId, candidateId, shift, imageKey, sha256, answers` (150 characters: A-D, `-` blank, `*` several marks) |
| `sheet.read` | 2 | scan-worker-v2 (`SHEET_READ_VERSION=2`); scanning if set to 2 | same | `sheetId, candidateId, shift, image: { key, sha256 }, marks[150]` (the letters marked at each question: `''` blank, `AC` two marked). Read through `src/lib/event-versions.ts` |
| `sheet.needs_review` | 1 | scan-worker | none: the sheet waits in scanning's review queue (`/review/claim`) | `sheetId, candidateId, shift, imageKey, sha256, reason (unclear or corrupt), problem` |
| `attendance.recorded` | 1 | scanning (`POST /hub/attendance`) | scoring-worker (`scoring-worker.sheets`) | `centreId, shift, hubId, records: [candidateId, seq, status (present or absent)]`, only records new to scanning. Scoring keeps, per candidate and shift, the record with the highest `seq`, whatever order they arrive in |
| `answer_key.published` | 1 | scoring | results-projector | `shift, version, kind (provisional or final), reason, items[150]` |
| `scores.compute.requested` | 1 | scoring, in the key's transaction | scoring-worker (`scoring-worker.compute`, prefetch 2) | `shift, keyVersion, sheetIds`, up to 500 |
| `normalisation.computed` | 1 | scoring-worker | results-projector | `normVersion, keyVersions, sheets, meritHash, overall, shiftStats, markBatches` (`markBatches` added in M6); a correction also carries `corrects, correctionReason` (added in M8; optional, so v1 consumers are unaffected) |
| `normalisation.recompute.requested` | 1 | scoring (`POST /admin/normalisations/<version>/recompute`) | scoring-worker (`scoring-worker.compute`) | `corrects, reason` |
| `selections.published` | 1 | scoring, in a final publication's transaction, one per department with posts | results-projector; notifications (`notifications.events`: a webhook to that department only when its selection changed, due at `announceAt`) | `revision, departmentId, normVersion, announceAt, reason, previousRevision, selected: [candidateId, applicationNo, rank], added: [applicationNo], withdrawn: [applicationNo]` |
| `marks.computed` | 1 | scoring-worker, in the normalisation's transaction (built in Postgres) | results-projector | `normVersion, batch, batches, marks: [candidateId, applicationNo, sheetId, shift, keyVersion, imageSha256, rawQ, correct, wrong, blank, dropped, normalisedC, rank, answers, outcomes]`, up to 1,000 per event |
| `result.publication.scheduled` | 1 | scoring | results-projector; notifications (`notifications.events`: a department webhook per department) | `revision, kind, normVersion, meritHash, announceAt, reason` |
| `objections.filed` | 1 | scoring | payments (`payments.objections`) | `groupId, candidateId, shift, objectionIds, questions, amountPaise` (100 rupees a question) |
| `objection.fee.settled` | 1 | payment-reconciler | scoring (`scoring.objections`) | `groupId, applicantId, amountPaise` |
| `objections.upheld` | 1 | scoring (a decision, or a reviewer's resend) | payments (`payments.objections`) | `decisionId, shift, question, objections: [objectionId, candidateId, groupId]`, up to 1,000 |
| `refund.requested` | 1 | payments | payment-reconciler (`payments.refunds`) | `objectionIds`, up to 100 |
| `objection.refunded` | 1 | payment-reconciler | none | `objectionId, applicantId, amountPaise` |
| `candidates.moved` | 1 | allocation (centre cancelled) | notifications (`notifications.events`) | `moveId, centreId, reason, moves: [candidateId, toCentreId, shift, seatNo]` |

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

## Queues and workers added in M6 and M7

| Queue | Worker | Why |
|---|---|---|
| `results.projector` | results-projector | Builds the results read model. Every effect is idempotent and order-independent (inserts ignore what exists; "superseded" on a card is sticky), so live events and a rebuild from history can run together. |
| `scoring.objections` | scoring | A paid fee makes a filing's objections count. |
| `payments.objections` | payments | Fee rows for filings; one refund row per upheld objection (primary key), however often the instruction arrives. |
| `payments.refunds` | payment-reconciler | Calls the gateway's refund with the reference `RF-<objectionId>` until it answers; the gateway treats the reference as an idempotency key. |
| `admit-cards.photos` | admit-cards | A photo change supersedes the current card and reissues it urgently. |
| `notifications.recipients`, `notifications.events` | notifications | Who can be told (from application events) and what to tell them. |

**Deliveries are not RabbitMQ messages.** A notice becomes one row per candidate and channel in the notifications database. The sms-worker and whatsapp-worker pull rows at their vendor's configured rate (urgent notices first), so 9 lakh messages never sit in the broker, and the unique (notice, candidate, channel) row is what makes a second message on one channel impossible.

## Rebuilding a read model from history

Every service keeps its outbox rows after publishing. `GET /admin/events?types=a,b&after=<id>` (reviewer or service token) pages through a service's own events. The results service rebuilds itself from scoring's and admit-cards' histories through this API, never from their databases.

## Vendor receipts and department webhooks

- SMS and WhatsApp vendors send `POST /receipts/sms` or `/receipts/whatsapp` to notifications, signed with `x-vendor-signature` (HMAC-SHA256 of the body under that vendor's key). A message is sent with the reference `D<deliveryId>`; the vendor delivers a reference once.
- No SMS receipt within `SMS_RECEIPT_WINDOW_MS` on the platform clock: the delivery becomes `no_receipt` and a WhatsApp delivery is created for the same person (never a second SMS). A late receipt is recorded (`lateReceipts`) and does nothing else.
- Department webhooks go to `POST /webhooks/<department>` with `x-signature` (HMAC under that department's own key) and `x-idempotency-key`; they are retried with back-off (1 s doubling to 60 s) until acknowledged.
- **How a department verifies a notification:** (1) take the raw request body exactly as received, before parsing it; (2) compute HMAC-SHA256 of it under the department's own key (`DEPT_KEY_<department>`) and write it as lowercase hex; (3) compare it with `x-signature` in constant time, and refuse the request (401) if they differ; (4) look up `x-idempotency-key`: a retry of a notification already accepted carries the same key, so acknowledge it again (2xx) without acting on it twice; (5) answer 2xx only after the notification is stored, because anything else is retried. The department simulator does steps 2 to 4 (`src/simulators/vendors.ts`); it re-serialises the parsed JSON instead of keeping the raw body, which works only because the sender signs `JSON.stringify` of the same object. There is no timestamp in the signature, so replay protection rests on the idempotency key.
- Webhooks for one department go out oldest first: a department that was down receives what it missed in the order it was made (scenario 14). A selection webhook is not sent before its announced minute.

## Added in M8

- **`audit.events`** (audit service, bound to `#`, prefetch 50): a copy of every event, kept append-only (a database trigger refuses UPDATE and DELETE). It serves trace lookups (`/admin/trace/<traceId>`), history (`/admin/history`) and replay into one consumer's queue (`/admin/replay`). Scenario 18 rebuilds a deleted merit list and the results read model from it.
- **Versions side by side.** A producer may publish a newer version at any time, next to producers of the older one (scan-worker and scan-worker-v2 for `sheet.read`). Every consumer reads each version through one reader in `src/lib/event-versions.ts`. A consumer that meets a version newer than it knows (an older build; in tests, `POST /admin/faults/pin`) throws `NewerVersionError`; the bus then defers the message to the queue's `.retry.5000` queue with an `x-deferred` header, without counting an attempt, up to 720 times (an hour), then dead-letters it with an alert. Nothing is guessed or dropped (scenario 17).
- **Busy marks.** Each consumer process marks itself busy in Redis (`busy:<component>:<pid>`, 5-second expiry, refreshed) while it handles a message or runs a timed job such as normalisation; `GET /admin/faults/busy` sums them. The runner's settle check reads them with the queues' ready counts over AMQP.
