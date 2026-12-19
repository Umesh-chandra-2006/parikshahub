# Events and queues

Status: covers modules M0 to M2 (applications, payments, allocation). Later modules add to this file.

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
| `allocation.completed` | 1 | allocation-worker | none yet (admit cards in M3) | `runId, mode, published, matches, inputHash, outputHash, eligible, placed, unplaced, fallback` |

Personal details (name, phone, date of birth) are not put in events. They stay in the applications service (invariant 10).

### Why batch events exist

Loading 9 lakh applicants one event at a time costs one inbox row and one transaction per applicant in every consumer. The bulk import and the challan import therefore publish one event per 1,000 applicants. Each consumer applies a whole batch in one transaction, keyed by the batch's `eventId`.

## Ordering

Events may arrive in any order. A `fee.settled` can reach allocation before its `application.submitted`. Allocation's upsert sets only the fields each event carries, and a candidate becomes eligible once both have arrived.

## Gateway callbacks (simulator to payments)

`POST /gateway/callback` carries the header `x-gateway-signature`, which is the hex HMAC-SHA256 of the raw JSON body using `GATEWAY_WEBHOOK_KEY`. Payments stores each `callbackId` once and asks the reconciler to recheck. A callback never moves money by itself.

## Department notifications

Not built yet (M7/M8). Each department will have its own signing key.
