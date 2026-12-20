# ParikshaHub: solution document

Status: **Outstanding level (modules M0 to M8), tag `v3-outstanding` on bc08975**, every scenario passing in CI run 50533467484. Features are frozen. Scenario results are in the table near the end, and every number there is a measured one with its scale.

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
| R10 | One current admit card per candidate, generated in the background; a crashed worker leaves no gap and no duplicate | Scenario 4; invariant 8 |
| R11 | An urgent card (a reissue) never waits behind the bulk release | Architecture: priorities |
| R12 | The QR code proves a card is current to anyone, without exposing personal details | Facts: "a QR code that anyone can check"; invariants 8 and 10 |
| R13 | An upload is safe to repeat at every level: batch, position, and sheet; a cut-off upload is never stored | Scanning agency; scenario 7; invariant 4 |
| R14 | A second, different image for a held sheet never silently replaces the first | Invariant 4 ("not lost"), invariant 5 (trace to the image) |
| R15 | Answer keys and normalisation are versioned data; each mark names its image hash, key version and normalisation version | Architecture; invariant 5 |
| R16 | A revised key re-scores every sheet of its shift, and the candidate sees why their marks changed | Subject experts; helpdesk; scenario 10 |
| R17 | Results are published only for a complete, current normalisation, and not seen before the announced minute | Board chairman; invariant 6 |

## 2. Conflicts and open questions, and what was decided

1. **SMS cannot meet the 30-minute target.** 100 messages a second for 30 minutes is 1.8 lakh messages. All 9 lakh would take 2.5 hours. *Decision (M7):* SMS carries about 1.8 lakh and WhatsApp the rest. The WhatsApp rate (about 400 a second) is **our assumption**, not a fact from the brief. Rates, receipt windows and the channel split are configuration, not code.
2. **Silent 2% SMS loss against "no duplicates".** *Decision:* if no SMS receipt arrives within a configured window, switch that candidate to WhatsApp. Never resend on SMS.
3. **Late WhatsApp receipts.** *Decision:* wait a longer, configured window before any fallback. Late receipts are recorded and never acted on twice.
4. **Seats are tight.** 9 lakh over 3 shifts is 3 lakh a shift, so 450 centres must average at least 667 seats. *Decision:* demo data has about 5% more seats than needed. At reduced scale it uses fewer centres of realistic size (200 to 1,200 seats), not 450 nearly empty ones.
5. **"By district preference, then by application time" is ambiguous.** *Decision:* all first preferences in application order, then all second preferences, then third. Accessibility needs are placed first. If all three districts are full, use the nearest district to the first preference and flag the seat. Within a district, the centre and shift with the most free seats wins, with ties to the lower centre ID and then the earlier shift.
6. **Cancelled centre (M7).** Keep the same shift, use only spare seats, move nobody else. If accessible seats run out, a person decides. The rule is never broken.
7. **Unreadable sheets: when must scoring wait? (M8, scenario 8)** *Decision:* raw scoring of every machine-read sheet goes on at once. Normalisation and publication wait until every sheet is read, by machine or by a person, because each sheet moves its shift's mean and standard deviation, and so every candidate's normalised mark and rank. Publishing without them and correcting later would change published ranks (invariant 7) for a known, avoidable reason. The review queue is worked by people who claim sheets for 10 minutes of platform time; an abandoned claim returns to the queue.
8. **Provisional and final results.** Provisional marks are their own publication with their own announced minute.
9. **Absent candidates and dropped questions.** "Everyone" means everyone with a scored sheet. Absent candidates get no mark and are left out of the mean.
10. **Tie left after date of birth.** Application number breaks it, so the order is always repeatable.
11. **Callback and status query disagree.** *Decision (built in M1, refined from the plan):* the status query is the record that moves money. A callback, or a time-out, only asks the payment-reconciler to recheck. If a callback claims success but the status query still disagrees after 4 rechecks with back-off, the order is marked `needs_finance`, a `payment.mismatch.flagged` event is written and an alert is raised. A callback alone never settles a fee.
12. **Exact rebuild of the merit list (M8).** Raw marks are stored as whole quarter-marks and summed as integers, so the result does not depend on processing order.
13. **Which applicants are allocated?** The brief does not say. *Decision:* only applicants whose fee is settled (paid or waived). Allocation learns this from `fee.settled` events, never from the payments database.
14. **Offline payment for bulk data.** Demo and scale data pay by bank challan through a finance import endpoint. *Decision:* a challan is never accepted for an applicant who already has a gateway order, so the two money paths cannot both charge one applicant.
15. **An allocation that cannot seat everyone.** *Decision:* such a run is stored and alerted, but never published. A person must add seats or decide.
16. **When are admit cards generated?** The brief says generation "runs in the background" but not what starts it. *Decision:* a controller releases them (`POST /admin/cards/release`). Seats arrive automatically after each published allocation, but cards are made only on release. After a release, a candidate seated later gets a card automatically (bulk queue), and a candidate whose seat changes gets a reissue (urgent queue).
17. **What does the QR check show?** "Anyone can check" against invariant 10. *Decision:* the QR holds only a signed card ID and version. The check returns valid or invalid with a reason, and for a valid card the application number, centre, shift and seat, which an invigilator compares with the printed card. It never returns a name, photo or date of birth.
18. **When does an old card stop being valid?** *Decision (safer option):* at the moment it is replaced (seat change or reissue), not when the new PDF is ready. For a short time a candidate then has no valid card, which the status page explains; an old card with a wrong centre is worse.
19. **Where do the name and photo on a card come from?** Admit cards must print them, but invariant 10 keeps them in applications. *Decision:* events never carry them. The card-worker asks the applications service's internal API by candidate ID with a short-lived service token, at render time. Admit cards stores only the photo *version* it printed.
20. **The same sheet uploaded twice, or a different image for the same sheet.** *Decision:* one sheet per (candidate, shift). The same image (same SHA-256) is a duplicate and changes nothing. A different image is a *conflict*: it is stored and kept for a person, raises an alert, and never replaces the first. Images are stored under their content hash, so each image is stored once however often it is sent.
21. **Several bubbles marked for one question.** The brief does not say. *Decision:* it counts as a wrong answer (-0.25), as on common OMR rules. A faint or partial mark is not guessed: the whole sheet goes to a person (scenario 8).
22. **Who is "everyone" for a dropped question?** *Decision:* every scored sheet of that shift gets +1, including blanks. Absent candidates have no sheet and get nothing (decision 9).
23. **Rounding to 2 decimal places.** *Decision:* the exact binary value of the normalised mark is rounded half away from zero (`toFixed(2)`), and stored as whole hundredths. Raw marks are exact integers of quarter-marks; the means and standard deviations are computed from exact integer sums, so the result does not depend on processing order.
24. **A shift where everyone has the same raw mark (standard deviation 0).** The formula divides by zero. *Decision:* everyone in that shift gets the overall mean.
25. **When is normalisation computed?** *Decision:* automatically, as soon as every sheet scoring knows of has been read and scored against the latest key of its shift. Sheets waiting for a person block it (decision 7). Each computation is a new version with a hash of its exact inputs; the same inputs never create a second version.
26. **What is "the final key" for a shift that was not revised?** *Decision:* the subject expert publishes a final version for every shift, even one identical to the provisional key ("confirmed unchanged"). A final result is refused until every shift has a final key, which is the check that would have caught last year's "applied to two shifts but not the third".
27. **Where does scoring get dates of birth for tie-breaks?** *Decision:* from the applications service's internal API, once per candidate, stored in scoring's own `profiles` table. Events never carry dates of birth.
28. **A sheet for a candidate marked absent (scenario 15).** *Decision (safer option):* the latest attendance record by the centre's sequence number decides, whatever order records arrive in. A sheet whose candidate is absent is flagged, kept with its image, never scored, and someone is alerted; a person can correct the attendance. Scoring does not count a sheet until its candidate's attendance has arrived, so normalisation and publication wait for an offline centre. Rejected: scoring the sheet anyway (an absent candidate would get a rank) and discarding it (a wrong attendance record would lose a real sheet).
29. **Which departments are told when a selection changes (scenario 14)?** *Decision:* a department is told at the announced minute of every revision that changes its selection, with whom it gained and lost and the reason; a department whose selection did not change is not sent a change (it can read its current list at any time). Departments are filled in a configured order from the merit list. The brief's "around 40 departments" are 4 in the demo; the code takes any number.
30. **How is a wrong normalisation corrected (scenario 14)?** *Decision:* never by editing marks. A person orders a correction with a reason; it is computed as a new normalisation version naming the one it corrects, then published as a new numbered revision with that reason. The old version and revision stay on record. `GET /admin/normalisations/<v>/verify` recomputes a version from its stored raw marks to find which shift is wrong.
31. **Logins and the platform clock.** Tokens expire after 8 hours of platform time. A scenario that moves the clock a day (14) logs in again, as a person would.

### Open questions (recorded at the feature freeze, not built)

32. **Scale of scenarios 4 and 13.** Both are proven at 20,000 (admit cards; SMS recipients), not 9 lakh, in CI with seed 42 (last in run 50533467484). By arithmetic from the measured 129 to 179 cards a second (not a measurement), 9 lakh cards would take roughly 1.4 to 2 hours on one CI runner, and 9 lakh SMS at 100 a second take at least 2.5 hours; neither has been run, so neither is claimed.
33. **One rise in a candidate's place in the card queue (scenario 6).** In CI run 50529644141 (commit 4816225, 20,000 cards, 2,000 candidates, seed 42) one candidate's reported place rose once between two readings, and the scenario failed. It was not seen in the tagged run 50533467484. The cause is not found. The scenario keeps reporting every rise rather than tolerating it.

## 3. Architecture

```
                 +--------------------- RabbitMQ topic exchange "events" ----------------------+
                 |  per-consumer queues, 1 s / 5 s / 30 s retry queues, .dlq with an alert      |
                 +--^-----------^-------------^----------------^----------------^-----------^---+
                    | outbox    | outbox      | outbox         | outbox         | outbox    | outbox
 +------------------+-+ +-------+--------+ +--+-------------+ +-+-------------+ +-+---------+ +--+-----------+
 | applications       | | payments       | | allocation     | | admit-cards   | | scanning  | | scoring      |
 | candidates, logins,| | fees, orders,  | | centres, runs, | | seats copy,   | | batches,  | | keys, scores,|
 | photos (bucket)    | | ledger         | | seats          | | card versions,| | sheets,   | | normalisation|
 |                    | |                | |                | | PDFs (bucket) | | images    | | merit, pubs  |
 +----^---------------+ +--^----------^--+ +-----^----------+ +---^-----------+ +--^--------+ +--^-----------+
      | internal API      |          |          |                |                |             |
      | (name, photo,  payment-   gateway-  allocation-     card-worker x2     scan-worker   scoring-worker
      |  date of birth)  reconciler  sim       worker         urgent + bulk     reads bubbles  re-score,
      +-------------------------------------------------------- queues -------- from PNG ---- normalise
                                                                                 ^
                                                                            hub-sim (draws sheets,
                                                                            cuts uploads, repeats batches)

 web (React + Vite, served by a small proxy) -> /api/<service>/... ; control room reads queues and alerts
 Shared infrastructure: Postgres (one database and role per service), Redis (clock, alerts, crash
 switches), MinIO (one bucket per service: photos, admit-cards, sheets).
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

**DR-9 Seat events built in Postgres.** When a run is published, one `insert ... select` writes 900 `seats.allocated` events of 1,000 seats into the outbox, in the publish transaction. Rejected: one event per seat (9 lakh consumer transactions), and building the events in Node (135 MB through a 192 MB container).

**DR-10 Admit cards: one row per card version; one current card enforced by the database.** A partial unique index allows one `pending` or `generated` card per candidate, so no bug or race can create a duplicate. A job is 100 card IDs and is acknowledged only after the cards are marked generated; the object key is per card version (`cards/<candidate>/v<n>.pdf`), so a re-render after a crash overwrites the same object. Rejected: one queue message per card (9 lakh messages and acks), and acknowledging before the database update (a crash would leave a gap).

**DR-11 Two queues, two channels, for cards.** `card-worker.urgent` and `card-worker.bulk` are consumed on separate channels with their own prefetch, so a reissue is picked up while a bulk job is running. Rejected: RabbitMQ message priorities on one queue, which still wait behind messages already prefetched.

**DR-12 QR: a signed ID, not signed facts.** The QR holds an HMAC-signed card ID and version. Validity is a live lookup, so a replaced card fails at once and nothing needs revoking. Rejected: signing the centre and seat into the QR (an old card would still verify offline).

**DR-13 Scanning is idempotent at three levels.** A batch per (hub, batch ID) reports the positions it holds (resume); a position per (hub, batch, seq) is accepted once (repeat); a sheet per (candidate, shift) plus its SHA-256 (duplicate or conflict). Each upload is checked against the hash the hub sent, so a cut-off body is refused. Rejected: trusting the hub's batch ID alone, which a re-scan under a new ID would defeat.

**DR-14 The answer sheet is a real image.** The hub simulator draws a PNG with an alignment pattern and bubbles; the scan-worker reads the pixels back (`pngjs`). Unclear marks and corrupt files are therefore real conditions, not flags, which scenarios 8 and 16 will use.

**DR-15 Re-scoring is coordinated through events, and each step checks completeness itself.** A key version's re-score jobs are written in its own transaction, under an exclusive per-shift lock that sheet intake takes in shared mode, so no sheet is missed between the two. Normalisation runs only when every known sheet is read and scored against the latest keys. Publication is accepted only for a complete, current normalisation. If any step fails, its message retries and then dead-letters with an alert; nothing downstream runs on partial data, and `/admin/scoring/status` shows the stage. Rejected: a central orchestrator, which would be one more component to keep alive.

**DR-16 Results gated by the announced minute in scoring (for now).** Until the results read model (M6) exists, `GET /scores/me` shows only publications whose minute has passed on the platform clock, read fresh from Redis on every request. M6 moves lookups to a read model that stays up without scoring.

**DR-17 Results come from a read model built from events.** The results service keeps its own copy of cards, keys, normalisations and marks, filled by `results-projector` from `cards.issued`, `cards.superseded`, `answer_key.published`, `normalisation.computed`, `marks.computed` and `result.publication.scheduled`. Every projection is an idempotent upsert that does not depend on order (a superseded card stays superseded), so a rebuild from history can run while live events arrive. A result is shown only when its publication's minute has passed on the platform clock and every mark batch of that normalisation has arrived, so a half-projected result is never shown. Scenario 12 holds scoring, scoring-worker, admit-cards and card-worker down while 20 candidates read results, card status and QR checks. Rejected: reading scoring's tables (forbidden) and a cache in front of scoring (it would stop when scoring stops).

**DR-18 Marks travel as batch events built in Postgres.** In the normalisation transaction, scoring-worker writes `marks.computed` events of 1,000 marks each with one `insert ... select` (as DR-9 does for seats). The read model needs no call back to scoring.

**DR-19 The read model stores a hash of the QR token.** `cards.issued` carries SHA-256 of the token, never the token. The read model can check a scanned QR without being able to make one.

**DR-20 Faults kill real processes, and the tests prove it.** In a container Node runs as PID 1, and Linux does not deliver SIGKILL that a PID 1 process sends itself, so until eb647ad the crash switch logged "killing" and the process carried on. Scenario 4's claim of a SIGKILLed worker in Phase 2 was therefore wrong: the worker did not die. Fixed with `init: true` (tini is PID 1, Node is a child) plus an `exit(137)` fallback, and a boot counter in Redis that scenarios 4, 11 and 13 check before and after ("fired 1; restarted 1"). A "down" switch holds a component down (it kills itself on every start while set) for scenario 12.

**DR-21 Notifications are rows, not broker messages.** A notice becomes one delivery row per candidate and channel, with a unique (notice, candidate, channel) index, so no bug or redelivery can send twice on one channel. Workers pull rows at the vendor's configured rate (urgent first, `for update skip locked`), so 9 lakh messages never wait in RabbitMQ, and a crash leaves at most the rows in "sending", which are resent under the same vendor reference (the vendor delivers a reference once). Phone numbers are fetched from applications by the channel workers only, never put in events. The SMS and WhatsApp channels are split by configuration: SMS for as many as `SMS_RATE_PER_SEC x NOTICE_DEADLINE_MS` allows, the rest WhatsApp. An SMS with no receipt within `SMS_RECEIPT_WINDOW_MS` becomes a WhatsApp delivery, never a second SMS. The WhatsApp rate of 400 a second is our assumption, not the brief's.

**DR-22 Objections: the fee in payments, the decision in scoring, the refund once.** Scoring records objections (only while the key is provisional, 100 rupees a question) and emits `objections.filed`; payments creates the fee order and settles it through the gateway like the application fee. An upheld question emits `objections.upheld`; payments writes one refund row per objection (primary key), and the reconciler calls the gateway's refund with `RF-<objectionId>` as the idempotency key until it answers. Repeated decisions, resent instructions and a gateway that times out on the first refund call all end in one refund per upheld objection (scenario 9).

**DR-23 A cancelled centre moves only its own candidates.** Allocation moves them, in one transaction, into spare seats of the same shift: accessible candidates first, then by preference order and nearest district, at the centre with most spare seats. If anyone cannot be placed, nothing moves and the call says so (a person decides). The moved seats go out as `seats.allocated` with a newer sequence, so admit cards supersedes those cards and reissues them through the urgent queue; `candidates.moved` makes notifications tell each of them once (notice key `moved:<moveId>`). Rejected: re-running the whole allocation (it would move people whose centre is fine).

**DR-24 A photo change reissues only that card.** Admit cards consumes `candidate.photo.changed`: a generated card with an older photo is superseded and reissued urgently, ahead of any bulk run; no card yet, or an urgent card still pending, needs nothing (it will print the latest photo).

**DR-25 Audit service: an append-only copy of every event.** One consumer bound to every routing key stores each envelope once (unique event ID); a statement-level trigger refuses UPDATE and DELETE, so even the service cannot rewrite history. It answers trace lookups and serves history to rebuilds and replays. Scenario 18 deletes a merit list and rebuilds it from this history alone (scoring every sheet again from recorded answers and keys), and rebuilds the results read model from it. Rejected: rebuilding from each producer's outbox only (an outbox can be pruned and belongs to the service being rebuilt), and Kafka as the store (DR-1).

**DR-26 Event versions side by side.** One reader per event type turns every known version into the shape consumers use. A consumer that meets a newer version than it knows defers the message without using an attempt, instead of guessing, so old and new builds can run together during a rolling upgrade (scenario 17). New optional fields are added without a new version.

**DR-27 Attendance gates scoring.** Attendance arrives through the hub as numbered records; scanning stores each and announces it. Scoring keeps the highest-numbered record per candidate and shift and counts a sheet only when it says present (decision 28).

**DR-28 Selections are written with the publication.** A final publication fills each department's posts in merit order in its own transaction and emits one `selections.published` per department, with who was added and withdrawn since the previous revision. Notifications turns a change into a signed webhook due at the announced minute, retried with back-off until acknowledged and sent oldest first per department, so a department down for a day receives what it missed, in order, once. The results read model shows each candidate and department the selection as of now; a withdrawn selection shows as withdrawn with its reason (invariant 8).

**DR-29 Reading "settled" exactly.** The runner checks invariants only when the platform is idle. It used RabbitMQ's management statistics, which are sampled and can show zero while messages wait, and it skipped a service that was slow to answer. It now reads ready counts over AMQP, counts messages and timed jobs each consumer holds (busy marks in Redis), and treats a silent service as busy. Measured in scenario 9 at 12,000 (CI run 50517419408): 4 of 841 readings showed zero in the broker statistics and outboxes while up to 42 messages were ready or held, exactly the readings on which the old check could stop early; with the new check scenario 9 checked only after all 3,537 refunds were done.

## 5. Extra dependencies and why

| Dependency | Why |
|---|---|
| `amqplib` | RabbitMQ client |
| `ioredis` | Redis client (clock, alerts, crash switches) |
| `pg` | Postgres driver under Drizzle |
| `zod` | Checking request bodies and event envelopes at the boundary |
| `vitest`, `fast-check` | Unit tests and property-based (random) tests |
| `drizzle-kit` (dev) | Generates the SQL migrations |
| `@aws-sdk/client-s3` | S3-compatible object storage (MinIO) for photos, admit cards and sheet images |
| `pdfkit` | Renders admit card PDFs |
| `qrcode` | The QR code on each card |
| `pngjs` | Draws (hub simulator) and reads (scan-worker) answer sheet images; pure JavaScript, no native build |
| `react`, `react-dom`, `vite`, `@vitejs/plugin-react` | The web front end, as the brief requires |
| `cloudflare/cloudflared` image (deployment only) | A free quick tunnel that gives the owner's machine a public HTTPS URL without an account |

| `grafana/k6` image (CI only, pinned 0.57.0) | The scaled-down load test of result lookups (`load/results.js`); approved by the owner in setup decision 6 |

## 6. Scenario results

Every number here comes from a run of the scenario runner. Nothing is copied from the plan.

**After the tag:** the web front end changed (179b0ca, 801b810; no service or worker code) and both commits passed every scenario again, CI runs 50577783296 and 50578636107, seed 42.

**All scenarios, one commit:** CI run 50533467484 at commit bc08975 (tag `v3-outstanding`) passed every scenario below, all 10 invariants after each (or N/A where nothing applies), at the scales listed, seed 42, with all five jobs green. The rows give the first or most detailed passing run of each.

| Scenario | Status | Scale | Seed | Where measured |
|---|---|---|---|---|
| 1 | **PASS** | 20 applicants paying at once (9 s) | 42 | CI run 50457850889, commit 282b37a |
| 2 | **PASS** | 900,000 applicants, 450 centres, 30 districts. Publish run 37 s including 900 seat batch events, verify run 32 s, identical hashes | 42 | CI run 50457850889, commit 282b37a |
| 4 | **PASS** | 20,000 admit cards, 2 card-workers, one killed halfway (really killed only from eb647ad, see DR-20; 155 s at 6ebc00f). 20,000 cards in 163 s (123 a second, including the kill and restart); 0 gaps, 0 duplicates; replaced QR invalid at once | 42 | CI runs 50457850889 (282b37a) and 50458872495 (e093085) |
| 7 | **PASS** | 2,000 sheets, 3 hubs. Upload cut after 136 of 273 sheets, resumed with only the 137 missing; a batch repeated, and the same sheets under a new batch ID (272 duplicates); 1 conflict; bubbles read from 2,000 images all match what the hub drew | 42 | CI runs 50457850889 and 50458872495 |
| 10 | **PASS** | 3,000 candidates, 3 shifts. Raw marks, normalised marks and ranks equal an independent oracle on provisional and final keys (0 of 3,000 differ); the revised key changed exactly the 794 sheets the oracle predicts | 42 | CI runs 50457850889 and 50458872495 |
| 3 | **PASS** | 30,000 candidates; the cancelled centre held 921; 0 others moved; their cards reissued urgently in 11 s; old QR codes invalid in admit cards and the read model; 921 told once | 42 | CI run 50502349210, commit 6ebc00f |
| 5 | **PASS** | 10,000 cards; the new card was ready while 9,800 bulk cards still waited; only 1 card replaced | 42 | CI run 50502349210 |
| 9 | **PASS** | 12,000 objections (3,000 filings); 3,537 upheld, each refunded once from 7,074 refund calls (every first call timed out) | 42 | CI run 50502349210 |
| 11 | **PASS** | 3,000 candidates; scoring-worker killed in re-score job 4 of 8 and restarted; merit hash, raw scores, marks and ranks identical to a clean run | 42 | CI run 50502349210 |
| 12 | **PASS** | 3,000 candidates; nobody saw a result a second early; at the minute, with scoring and admit-cards held down, 20 candidates read correct results; rebuild from history identical | 42 | CI run 50502349210 |
| 13 | **PASS** | 20,000 SMS recipients (not 9 lakh); at most 100 SMS a second; 1.94% dropped silently, all found and reached on WhatsApp; no duplicates; sms-worker killed and restarted | 42 | CI runs 50488720916, 50502349210 |
| 16 | **PASS** | 2,000 sheets with 1 corrupt image per batch; alert once each; the rest scored | 42 | CI run 50502349210 |
| 19 (random sequences) | **PASS** | 4 fast-check runs of 4 to 8 steps at 600 candidates; invariants 2 to 4 after every step | 42 | CI run 50502349210 |
| 18 | **PASS** | 3,000 candidates; deleted merit list rebuilt from the audit history equals the published hash and the oracle (0 of 3,000 differ); results read model rebuilt from the audit history identical; replay of 43 events changed nothing; the audit store refused UPDATE and DELETE | 42 | CI runs 50518348815 (28b707b), 50519521131 (7c715fd) |
| 15 | **PASS** | 3,000 candidates (2,990 sheets); 412 sheets of an offline centre held until its attendance came, hours late and out of order; exactly 20 absent candidates' sheets flagged, none scored, 20 alerts; merit equals the oracle over the 2,970 present. Test first: failed at 51f2623 (412 of 412 scored early) | 42 | CI run 50519521131 (7c715fd) |
| 17 | **PASS** | 2,000 sheets; `sheet.read` v1 (563) and v2 (555) side by side; a consumer pinned to v1 left all 555 v2 sheets waiting, none misread or dead-lettered; after the upgrade scores and merit equal the oracle | 42 | CI run 50519521131 (7c715fd) |
| 14 | **PASS** | 3,000 candidates; the published normalisation of shift 2 found wrong (standard deviation in quarter-marks); corrected as a new version with a reason and published as revision 2; only shift 2's marks and the ranks changed; the corrected list equals the oracle; all 4 departments told what they gained and lost; D01, down for a simulated day, received everything once and in order; 23 candidates saw a withdrawn selection, 12 a new one | 42 | CI run 50529760679, commit 13345dd |
| 8 | **PASS** | 10,000 sheets, 3,000 unreadable; the other 7,000 scored at once; normalisation and publication waited; two reviewers, never the same sheet; abandoned claims returned after 10 minutes; merit equals the oracle over all 10,000 | 42 | CI run 50526947177, commit 7cb2548 |
| 6 | **PASS** | 20,000 cards generated while 2,000 candidates checked every 1 to 3 s and downloaded theirs: 142,738 requests at 434 a second, 0 failed, p95 3.5 s; every answer said where the card was. In the tagged run: 133,479 requests at 445 a second, 0 failed, p95 3.7 s, no place in the queue rose. CI run 50529644141 (4816225) failed: 1 candidate's place rose once (open question 33) | 42 | CI runs 50526947177 (7cb2548), 50529760679 (13345dd), 50533467484 (bc08975) |

Not yet measured: scenarios 4 and 13 at the full 9 lakh (both proven at 20,000 only; `workflow_dispatch` inputs `scale4` and `scale13`, never run), and peak memory during a run. Scenarios 3, 5, 9, 10, 11, 12, 14 to 18 and 19 also ran below 9 lakh, at the scales in the table (setup decision 4).

## 7. Known bugs and limitations

- The gateway simulator keeps its state in memory. Restarting it mid-scenario loses its record of charges.
- Seats for applicants whose fee settles after the published run are not yet handled. They show as `eligibleSinceRun` in the invariant output. An incremental allocation was not built before the feature freeze; the centre-cancellation work (M7) moves only candidates who already hold a seat.
- Tokens are HMAC-signed with one shared key that every service verifies, including the short-lived service tokens. A service that leaked the key could mint tokens. Asymmetric signing would fix this; it was deferred to keep the code small.
- Every service uses the same MinIO login. Buckets are separate per service, and each service opens only its own, but the store does not enforce it. Per-service MinIO users are the fix.
- Scoring knows only the sheets scanning has announced. Since scenario 15 every sheet waits for its candidate's attendance, but a present candidate whose sheet never arrives is not yet reported.
- The hub simulator keeps its state in memory, like the gateway simulator.
- A conflicting image (a different image for a sheet already held, decision 20) is stored in scanning's `conflicts` table with status `open` and raises an alert, but no route or screen lets a person resolve it; the first image stays the one scored. Found in a document check on 20 Dec, after the feature freeze; not built.
- The test-first rule: the Phase 2 scenario tests were committed and failed in CI before the services were pushed, but they failed because the services did not exist, not on a functional assertion. In Phase 4 only scenario 15 was run test first (it failed on its assertions); 18, 17, 14, 8 and 6 were written together with their code.

## 8. Use of AI

This build is written with an AI coding assistant (Claude Code) working from my plan and the brief. How its output is checked: every scenario and invariant is an automated test run against the real containers in CI from a clean clone, and the unit tests include property tests over random inputs. Faults are injected for real: actual time-outs, actual duplicate HTTP callbacks, and actual process kills. I review each module against the three questions in the plan: what breaks if a line is removed, which invariant it protects, and what the alternative was.
