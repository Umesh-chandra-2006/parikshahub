# ParikshaHub: solution document

Status: **draft, Phase 1 (modules M0 to M2) complete**. Each section grows with the build. Scenario results are in the table near the end, and every number there is a measured one with its scale.

## 1. Requirements derived from the brief

| # | Requirement | Comes from |
|---|---|---|
| R1 | An applicant is charged the exam fee at most once, whatever the gateway does (time-outs, repeated or late callbacks) | Finance; invariant 1; scenario 1 |
| R2 | Money moves only on the gateway's own record of the payment (status query), not on a callback alone | Facts: callback and status query can disagree |
| R3 | A seat counter per centre and shift that the database itself refuses to overfill | Controller; invariant 2 |
| R4 | Allocation is a pure function of sorted input: same data, same hash | Controller; invariant 3; scenario 2 |
| R5 | Accessibility needs are met before anything else: ground-floor seat, and a scribe room where needed | Controller |
| R6 | State and its event are written together (outbox); consumers ignore duplicates (inbox) | Architecture section |
| R7 | Time is read from a clock the runner can move, never from the system time | Architecture section |
| R8 | A candidate sees only their own data; other services receive no name, phone or date of birth | Invariant 10 |
| R9 | Everything runs from a fresh clone with only a container runtime, on a 3.6 GB machine | Environment section; owner's machine |

## 2. Conflicts and open questions, and what was decided

1. **SMS cannot meet the 30-minute target.** 100 messages a second for 30 minutes is 1.8 lakh messages. All 9 lakh would take 2.5 hours. *Decision (M7):* SMS carries about 1.8 lakh and WhatsApp the rest. The WhatsApp rate (about 400 a second) is **our assumption**, not a fact from the brief. Rates, receipt windows and the channel split are configuration, not code.
2. **Silent 2% SMS loss against "no duplicates".** *Decision:* if no SMS receipt arrives within a configured window, switch that candidate to WhatsApp. Never resend on SMS.
3. **Late WhatsApp receipts.** *Decision:* wait a longer, configured window before any fallback. Late receipts are recorded and never acted on twice.
4. **Seats are tight.** 9 lakh over 3 shifts is 3 lakh a shift, so 450 centres must average at least 667 seats. *Decision:* demo data has about 5% more seats than needed. At reduced scale it uses fewer centres of realistic size (200 to 1,200 seats), not 450 nearly empty ones.
5. **"By district preference, then by application time" is ambiguous.** *Decision:* all first preferences in application order, then all second preferences, then third. Accessibility needs are placed first. If all three districts are full, use the nearest district to the first preference and flag the seat. Within a district, the centre and shift with the most free seats wins, with ties to the lower centre ID and then the earlier shift.
6. **Cancelled centre (M7).** Keep the same shift, use only spare seats, move nobody else. If accessible seats run out, a person decides. The rule is never broken.
7. **Unreadable sheets (M8).** Scoring continues without them. Normalisation and publication wait, because every sheet changes the shift mean.
8. **Provisional and final results.** Provisional marks are their own publication with their own announced minute.
9. **Absent candidates and dropped questions.** "Everyone" means everyone with a scored sheet. Absent candidates get no mark and are left out of the mean.
10. **Tie left after date of birth.** Application number breaks it, so the order is always repeatable.
11. **Callback and status query disagree.** *Decision (built in M1, refined from the plan):* the status query is the record that moves money. A callback, or a time-out, only asks the payment-reconciler to recheck. If a callback claims success but the status query still disagrees after 4 rechecks with back-off, the order is marked `needs_finance`, a `payment.mismatch.flagged` event is written and an alert is raised. A callback alone never settles a fee.
12. **Exact rebuild of the merit list (M8).** Raw marks are stored as whole quarter-marks and summed as integers, so the result does not depend on processing order.
13. **Which applicants are allocated?** The brief does not say. *Decision:* only applicants whose fee is settled (paid or waived). Allocation learns this from `fee.settled` events, never from the payments database.
14. **Offline payment for bulk data.** Demo and scale data pay by bank challan through a finance import endpoint. *Decision:* a challan is never accepted for an applicant who already has a gateway order, so the two money paths cannot both charge one applicant.
15. **An allocation that cannot seat everyone.** *Decision:* such a run is stored and alerted, but never published. A person must add seats or decide.

## 3. Architecture

```
            +-------------- RabbitMQ topic exchange "events" ---------------+
            |   (per-consumer queues, 1s/5s/30s retry queues, .dlq)          |
            +-----^-------------------^-------------------^------------------+
                  | outbox relay      | outbox relay      | outbox relay
 +----------------+--+   +------------+--------+   +------+------------------+
 | applications      |   | payments            |   | allocation              |
 | candidates, logins|   | fees, orders,       |   | centres, candidate copy,|
 | (db: applications)|   | callbacks, ledger   |   | runs, slots, seats      |
 +-------------------+   | (db: payments)      |   | (db: allocation)        |
                         +--^---------------^--+   +-----------^-------------+
                            |               |                  |
                 payment-reconciler     gateway-sim     allocation-worker
                 (status query,         (simulator,     (streams 9 lakh,
                  sweep, finance)        fault switches)  pure algorithm)

 Shared infrastructure: Postgres (one database and role per service),
 Redis (controllable clock, alerts, crash switches), MinIO (files, from M3).
```

- **Boundaries:** a service owns its data and is the only writer and reader of its database. Postgres enforces this, because each service's role may connect only to its own database. A worker belongs to one service and shares that service's database. Other services learn facts only from events.
- **One image:** every service, worker, simulator and the runner are the same Docker image with a different start command, which keeps builds fast.

## 4. Decision records

**DR-1 Broker: RabbitMQ.** Per-message ack, TTL retry queues, dead-letter queues, prefetch for back-pressure, and separate queues for urgent and bulk work. Rejected: Kafka, which has strong replay but weak per-message retry and priorities. Replay comes from the audit service (M8) instead.

**DR-2 ORM: Drizzle.** Close to SQL: CHECK constraints, partial unique indexes and raw `unnest` bulk writes are first-class. Migrations are generated SQL files, applied at start-up under an advisory lock.

**DR-3 Outbox and inbox in every service.** The outbox gives at-least-once publishing even if a process dies after commit. The inbox makes every consumer idempotent. Together they give effectively-once effects.

**DR-4 Payments: one order per applicant; the status query is the record.** See decision 11. The unique `(applicant, purpose)` order, the conditional `pending -> paid` update and the unique `(kind, applicant, ref)` ledger row each stop a double charge or double settlement on their own.

**DR-5 Allocation: pure function on compact arrays, streamed.** The worker reads candidates through a cursor inside one REPEATABLE READ snapshot. It holds only typed arrays (about 20 bytes per candidate), computes, then streams the same snapshot again to write seats in batches. The seat counter has `CHECK (used <= capacity)`, so the database rejects any overfill. A crashed run is redelivered and restarts from scratch, and a session advisory lock stops two workers running one run.

**DR-6 Controllable clock.** Platform time is real time plus an offset kept in Redis and pushed by pub/sub. It only moves forward, except on a demo reset. A unit test fails if `Date.now()` or `new Date()` appears in business code.

**DR-7 Batch events for bulk imports.** `applications.imported` and `fees.settled` carry up to 1,000 applicants each. Without them a 9-lakh load would need 9 lakh transactions in every consumer.

**DR-8 Secrets.** Every dev default contains `dev-only`. Outside `APP_ENV=local` or `ci`, a service refuses to start while any environment value contains it. Clock, reset and fault controls are reviewer-only.

## 5. Extra dependencies and why

| Dependency | Why |
|---|---|
| `amqplib` | RabbitMQ client |
| `ioredis` | Redis client (clock, alerts, crash switches) |
| `pg` | Postgres driver under Drizzle |
| `zod` | Checking request bodies and event envelopes at the boundary |
| `vitest`, `fast-check` | Unit tests and property-based (random) tests |
| `drizzle-kit` (dev) | Generates the SQL migrations |

Approved and still to come: `@aws-sdk/client-s3`, `pdfkit`, `qrcode`, one image library for answer sheets, the `grafana/k6` image, and Caddy.

## 6. Scenario results

Every number here comes from a run of the scenario runner. Nothing is copied from the plan.

| Scenario | Status | Scale | Seed | Where measured |
|---|---|---|---|---|
| 1 | **PASS** | 20 applicants paying at once | 42 | CI run 50453040030, commit 5788f53 |
| 2 | **PASS** | 900,000 applicants, 450 centres, 30 districts (publish run 20 s, verify run 19 s, identical hashes) | 42 | CI run 50453040030, commit 5788f53 |
| 3 to 18 | not built yet | | | |

## 7. Known bugs and limitations

- The gateway simulator keeps its state in memory. Restarting it mid-scenario loses its record of charges.
- Seats for applicants whose fee settles after the published run are not yet handled. They show as `eligibleSinceRun` in the invariant output. An incremental allocation is planned with the centre-cancellation work (M7).
- Tokens are HMAC-signed with one shared key that every service verifies. A service that leaked the key could mint tokens. Asymmetric signing would fix this; it was deferred to keep the code small.

## 8. Use of AI

This build is written with an AI coding assistant (Claude Code) working from my plan and the brief. How its output is checked: every scenario and invariant is an automated test run against the real containers in CI from a clean clone, and the unit tests include property tests over random inputs. Faults are injected for real: actual time-outs, actual duplicate HTTP callbacks, and actual process kills. I review each module against the three questions in the plan: what breaks if a line is removed, which invariant it protects, and what the alternative was.
