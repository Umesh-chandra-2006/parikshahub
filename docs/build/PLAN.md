# ParikshaHub: build plan

The assessment brief is the source of truth. Where this plan and the brief disagree, the brief wins.

## 1. Strategy: three locked levels

Each level is tagged in git (and deployed, if access is available) before the next starts. A level is tagged only if all its scenarios pass. If a later level breaks, the last tag is the fallback.

| Level | Tag | Scenarios | Must also be true |
|---|---|---|---|
| Minimum | `v1-minimum` | 1, 2, 4, 7, 10 | One-command start, runner works, solution doc drafted |
| Strong | `v2-strong` | + 3, 5, 9, 11, 12, 13, 16 | Invariants 2 to 4 under random sequences, public URL, operations numbers |
| Outstanding | `v3-outstanding` | + 18, 15, 17, 14, then 8 and 6 | Trace by a single ID across services |

Outstanding order is cheapest and safest first. Scenario 14 touches the most code, so it comes after 18, 15 and 17. Anything not passing is listed as "does not pass" in the solution document.

### Phases and modules

| Phase | Modules | Scenarios | Tag |
|---|---|---|---|
| 1 | M0 foundation, M1 applications and payments, M2 allocation | 1, 2 | |
| 2 | M3 admit cards and QR, M4 scanning, M5 keys, scoring, normalisation, merit, re-score | 4, 7, 10 | `v1-minimum` |
| 3 | M6 results read model, M7 notifications and objections | 12, 11, 16, 13, 9, 3, 5, random sequences | `v2-strong` |
| 4 | M8 outstanding scenarios | 18, 15, 17, 14, then 8, 6 | `v3-outstanding` |
| 5 | Load test, final documents, fresh-clone check | | |

**If it slips:** if Minimum is late, Outstanding is dropped entirely. If Strong is late, the Outstanding time goes to finishing Strong. Documents and deployment are never given up for features.

## 2. Architecture

### Services (each owns its own database and login)

| Service | Owns | Worker | Level |
|---|---|---|---|
| applications | Candidates, photos, logins, roles | none | Min |
| payments | Fees, objection fees, refunds, ledger | payment-reconciler | Min |
| allocation | Centres, seats, allocation runs, moves | allocation-worker | Min |
| admit-cards | Card versions, PDFs, QR tokens | card-worker (urgent and bulk) | Min |
| scanning | Batches, sheets, attendance, review queue | scan-worker | Min |
| scoring | Answer keys, objections, scores, normalisation, merit, revisions | scoring-worker | Min |
| results-read | Rebuildable view: results, card status, QR checks | projector | Strong |
| notifications | SMS, WhatsApp, department webhooks | sms, whatsapp, webhook workers | Strong |
| audit | Append-only copy of every event; trace and replay | none | Strong |

Simulators, each its own container: payment gateway, SMS vendor, WhatsApp vendor, scanning hub, department endpoint. All have fault switches.

All of these run from **one Docker image with different start commands**, which keeps builds fast. One Postgres server holds a separate database and role per service, so a service cannot read another's database at all.

### Technology choices

| Choice | Why | Rejected |
|---|---|---|
| RabbitMQ | Per-message ack, retry and dead-letter queues, separate urgent and bulk queues, back-pressure through prefetch | Kafka: strong replay, but weak priorities and per-message retry. Replay comes from the audit service instead |
| Drizzle | Close to SQL: locks, partial unique indexes, bulk copy | Prisma: would need more raw SQL |
| MinIO (S3-compatible), exact image tag pinned | Runs locally | Files in Postgres: forbidden by the brief |
| Vitest, fast-check, k6 | Integration tests, random sequences, load test | none |

### Rules every service follows

1. **Outbox:** a state change and its event are written in one transaction. A relay publishes afterwards.
2. **Inbox:** each consumer stores the event ID in the same transaction as its effect, so a duplicate does nothing.
3. **Versioned envelope:** `eventId, type, version, aggregateId, aggregateVersion, traceId, causationId, occurredAt, payload`.
4. **Retries:** back-off queues, then a dead-letter queue that raises an alert.
5. **Controllable clock:** every deadline reads a shared clock the runner can move. Business logic never calls `Date.now()`.
6. **Crash switch:** in demo mode a worker can be told to hard-kill itself after N jobs. Docker restarts it.

## 3. Invariants: what enforces each one

| # | Enforcement |
|---|---|
| 1 | One gateway order per applicant, reused on every retry. Unique ledger row per (applicant, fee) and per (objection, refund) |
| 2 | Seat counter per centre and shift with a database check `used <= capacity` |
| 3 | Unique active seat per candidate. Allocation is a pure function of sorted input; output hash is stored and compared |
| 4 | Unique sheet per (candidate, shift) plus content hash. Same sheet with different content goes to review |
| 5 | Score row stores image key and hash, answer key version, normalisation version |
| 6 | Publish step counts expected, scored and pending sheets in one transaction. The read service refuses any result before the announced minute |
| 7 | Published rows are insert-only. A correction is a new revision number with a required reason |
| 8 | QR holds a signed card ID and version. Validity is looked up live, so old versions fail |
| 9 | Unique (candidate, notice, channel). A missing receipt triggers the other channel, never a repeat on the same one |
| 10 | Ownership check on every candidate route, short-lived file links, QR check returns only valid or invalid plus minimal details |

## 4. Conflicts in the brief, and proposed decisions

1. **SMS cannot meet the 30-minute target.** 100 a second for 30 minutes is 1.8 lakh messages. All 9 lakh would take 2.5 hours. Decision: SMS carries about 1.8 lakh and WhatsApp carries about 7.2 lakh (needs about 400 a second, stated as an assumption).
2. **Silent 2% drops against no duplicates.** No SMS receipt within a set window means switch to WhatsApp. Never resend on SMS.
3. **Late WhatsApp receipts.** Wait for a longer window before falling back, and record late receipts without acting on them twice.
4. **Seats are tight.** 9 lakh over 3 shifts is 3 lakh a shift, so 450 centres must average at least 667 seats. Demo data averages about 700, leaving roughly 5% spare for a cancelled centre.
5. **"By preference, then by time" is ambiguous.** Decision: serve all first preferences in application order, then second, then third. Accessibility needs are placed first. If all three are full, use the nearest district and flag it.
6. **Cancelled centre.** Keep the same shift, use only spare seats, move nobody else. If accessible seats run out, raise it to a person and never break the rule.
7. **Unreadable sheets.** Scoring continues without them. Normalisation and publication wait, because every sheet affects the shift mean.
8. **Nobody sees results early, but candidates compare provisional and final.** Provisional marks are their own publication, with their own announced minute.
9. **Absent candidates and dropped questions.** "Everyone" means everyone with a scored sheet. Absent candidates get no mark and are excluded from the mean.
10. **Tie left after date of birth.** Use application number, so the order is always repeatable.
11. **Callback and status query disagree.** Neither moves money alone. A mismatch is rechecked, and unresolved cases go to finance.
12. **Exact rebuild of the merit list.** Raw marks are stored as whole quarter-marks and summed as integers, so the result does not depend on processing order.

## 5. Testing: the grader

Each module follows the same loop: **the scenario test is written first and fails for the right reason, the module is built, then the grader decides.**

```
docker compose up                                  # whole platform and demo data
docker compose run --rm runner test                # unit, integration, random sequences
docker compose run --rm runner scenario 4 --seed 42
docker compose run --rm runner scenario all
docker compose run --rm runner load
```

Every scenario runs five steps: seed data, act through the public API, inject the fault, wait for queues to settle, then **check all 10 invariants**, not only the one it targets. It prints PASS or FAIL per check and exits non-zero on failure.

On every push, GitHub Actions starts the full stack from a clean clone and runs the grader for all finished modules, which also proves the fresh-clone requirement. **A module is done only when its scenario and every earlier one pass.**

| Scenario | Fault injected | Passes when |
|---|---|---|
| 1 | Gateway timeout, two callbacks, one an hour late | One charge, one ledger entry |
| 2 | None; full 9 lakh run, twice | No overfill, all access needs met, identical hash |
| 3 | Centre with 900 candidates cancelled | Only those 900 move; old cards invalid; one notice each |
| 4 | Card worker killed halfway | Cards equal candidates, no duplicates |
| 5 | Photo changed during bulk run | Only one card reissued, finished before the bulk run |
| 6 | Thousands of status checks mid-run | No errors, progress shown |
| 7 | Upload cut halfway; batch sent twice | Every sheet stored once |
| 8 | 3,000 unreadable sheets | Others scored; publish blocked until review is done |
| 9 | 12,000 objections, refund calls repeated | One refund per upheld objection |
| 10 | Key changes 3 answers, drops 1 | Only affected sheets rescored; reasons shown |
| 11 | Scoring worker killed mid-run | Scores match a clean run exactly |
| 12 | Scoring stopped, clock moved to publish minute | Nothing visible before, everything after |
| 13 | 2% silent loss, 100 a second limit | Everyone reached, no channel duplicates |
| 14 | Wrong normalisation, one department down | Revision 2 published; department catches up |
| 15 | Attendance late and out of order | Absent candidate's sheet flagged, not scored |
| 16 | Corrupt image in queue | Later sheets finish; alert raised |
| 17 | Old and new event versions together | Both consumers correct |
| 18 | Merit list deleted | Rebuilt list hash matches the published one |

Scenario 2 runs at the full 9 lakh. The others default to a smaller scale so a reviewer gets an answer quickly, with a `--scale` option. Documents state the scale actually tested.

**Random sequences (fast-check):** generate random orders of allocate, cancel centre, move, upload, re-upload, crash and re-score, then check invariants 2 to 4 after each step.

## 6. Deployment

One server runs the same compose file, behind Caddy for HTTPS. A setup script installs Docker, clones the repo and starts everything. The repo carries no secrets; any needed are held as GitHub repository secrets.

Demo logins: candidate, controller, finance, scan reviewer, subject expert, helpdesk, department, reviewer.

A plain **control room** page shows queue depths, worker health, invariant status and scenario buttons (reviewer login only).

## 7. Documents

| File | Written when |
|---|---|
| `README.md` | M0, updated after each module |
| `docs/solution.md` | Drafted at Minimum, from section 4 of this plan |
| `docs/openapi.yaml`, `docs/events.md` | Updated with each module |
| `docs/operations.md` | After feature freeze, using measured numbers only |

## Changes to this plan

1. **Payments decision 11 refined:** the gateway's status query is the record that moves money. Callbacks and time-outs only trigger a recheck. A callback that keeps disagreeing with the status query after 4 rechecks goes to finance (`needs_finance`, an event and an alert).
2. **Allocation eligibility:** only applicants with a settled fee (paid, challan or waiver) are allocated.
3. **Batch events** (`applications.imported`, `fees.settled`, up to 1,000 applicants each) for bulk loads, so 9 lakh applicants do not need 9 lakh consumer transactions.
4. **Every scenario starts from a reset world** (queues purged, service data emptied, sequences restarted, clock back to real time), so a seed reproduces the same data and hashes.
5. **MinIO image:** `minio/minio` is no longer on Docker Hub. The stack uses Chainguard's MinIO, pinned by digest.
6. **Memory:** every container has a limit, sized for the owner's 3.6 GB Docker host. Compose profiles `m1` and `m2` start one module alone, and the committed `.env` makes a plain `up` start everything.
7. **Deployment:** no cloud server. The platform runs on the owner's machine, with a public URL through a tunnel, set up by one script (Phase 2).
8. **GitHub Actions is the grader of record** for full-stack and full-scale runs, because local Docker is unreliable on the owner's machine.
9. **Seats reach admit cards as batch events written inside Postgres** in the publish transaction (`seats.allocated`, 1,000 seats each).
10. **Admit cards are generated on release**, not automatically when seats arrive: a controller action (`POST /admin/cards/release`). Later seat changes reissue automatically through the urgent queue.
11. **Scenario 4 defaults to 20,000 cards** in CI; the 9-lakh card run is a workflow_dispatch option, not yet measured.
12. **CI runs two jobs in parallel:** the quick scenarios (1, 4, 7, 10, demo data, web check) and the 9-lakh allocation (scenario 2).
13. **Results are gated in scoring until M6.** `GET /scores/me` shows only publications past their minute; M6 moves lookups to the read model.
14. **Deployment uses a Cloudflare quick tunnel** (free, no account) from the owner's machine; its URL changes on restart.
15. **Phase 2 closed with tag `v1-minimum` on b0b91fa** (Sat 19 Dec, about 14:30 IST), ahead of the freeze. Phase 3 starts from there.
16. **Compose builds the shared image once** (applications and runner carry `build:`), after parallel builds broke the owner's Docker host.
17. **Results lookups moved to the read model (M6).** The web front end reads `/results/me` and QR checks from the results service; scoring's `/scores/me` stays for staff checks.
18. **Containers run with `init: true`** so a process can really kill itself (PID 1 ignores its own SIGKILL); every fault scenario checks a boot counter.
19. **Scenario 13 defaults to 20,000 recipients in CI**; 9 lakh is a workflow_dispatch input (`scale13`), which at 100 SMS a second takes at least 2.5 hours.
20. **Random sequences are scenario 19** in the runner (4 fast-check runs of 4 to 8 steps at 600 candidates in CI).
21. **Scenario 3 at reduced scale** cancels the centre whose candidate count is closest to 3% of the world (900 at 30,000, the CI default).
22. **Phase 3 closed with tag `v2-strong` on 6ebc00f** (Sat 19 Dec, about 22:45 IST), CI run 50502349210. Phase 4 starts from there.
23. **The demo site on the owner's machine holds 1,500 candidates**, not 9,000: demo loading there runs at under one sheet a second. CI's demo step uses 3,000.
24. **Audit service (M8)** keeps an append-only copy of every event (a statement trigger refuses UPDATE and DELETE), answers trace lookups and serves history; the merit list and the results read model can be rebuilt from it (scenario 18).
25. **Attendance gates scoring (scenario 15):** a sheet counts only when its candidate's latest attendance record (by centre sequence) says present; an absent candidate's sheet is flagged and kept, never scored; normalisation and publication wait while any sheet has no attendance. The hub sends attendance with each batch.
26. **Event versions (scenario 17):** consumers read every version through one reader; a consumer that meets a newer version than it knows defers the message to a retry queue (no attempt used) instead of guessing. `POST /admin/faults/pin` stands in for an old build in tests.
27. **Selections and corrections (scenario 14):** posts per department are data; selections are written with each final publication; a normalisation correction is a new version naming the one it corrects, with a reason; a department is told only when its selection changes, at the announced minute, oldest first.
28. **Phase 4 closed with tag `v3-outstanding` on bc08975** (Sun 20 Dec, about 02:20 IST), CI run 50533467484, ahead of the 12:30 freeze. Five scenario tests in Phase 4 were written together with their code, not before it (only 15 was test first); this is recorded in `docs/solution.md` section 7.
29. **Phase 5 checks done on 20 Dec (about 04:00 IST)** with no feature work: CI re-verified, documents corrected, the demo site rebuilt on the tagged code. Open questions 32 and 33 in `docs/solution.md` are recorded, not built.
30. **Pre-submission check on 20 Dec (about 09:00 IST):** documents only; a conflicting sheet image has no way to be resolved by a person, recorded as a limitation (features frozen).
31. **Web front end after the freeze checks (owner's request, 20 Dec):** a redesign and a recorded scenario results page (`/scenarios`), front end only, proven by CI runs 50577783296 and 50578636107 before the 12:30 freeze; the page plays back CI's recorded output and says it is not a live run, because a scenario resets the platform's data.
