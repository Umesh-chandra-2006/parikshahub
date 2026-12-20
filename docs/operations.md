# Operations

Every number here was measured by a scenario run and is given with its scale and where it ran. CI means a GitHub Actions `ubuntu-latest` runner (4 vCPU, 16 GB), the grader of record. "Owner's machine" means Docker Desktop with 3.5 GB for Docker. Every scenario run here used seed 42 (the runner's default, set explicitly in `.github/workflows/ci.yml`); demo data (`seed-demo`) always uses seed 1. Each row names its seed.

## Starting and stopping

| What | Command |
|---|---|
| Everything, on any machine | `docker compose up -d --wait` |
| The demo site with a public URL (owner's machine) | `bash scripts/deploy-local.sh` (generates random secrets once in `.env.deploy`, starts in `APP_ENV=demo`, loads demo data, opens a Cloudflare quick tunnel and prints its URL) |
| Start again with empty data | `bash scripts/deploy-local.sh --fresh` |
| Stop | `bash scripts/deploy-local.sh --stop` |

Services refuse to start in `APP_ENV=demo` while any secret still has a `dev-only` value. A secret added in a later version is generated and appended to `.env.deploy` on the next run of the script.

## Health and alerts

- Each service: `GET /admin/health` (outbox backlog, reviewer), and `GET /admin/alerts` for alerts: dead-lettered messages, corrupt sheet images, candidates not reached on any channel.
- `GET /admin/faults/up` lists the components whose heartbeat is current (every 500 ms, expires after 3 s).
- Dead-letter queues are named `<queue>.dlq`. A message lands there after retries at 1 s, 5 s and 30 s, and each one raises an alert.

## Admit-card release

`POST /admin/cards/release` on admit-cards creates a pending card for every seat holder in jobs of 100 on the bulk queue. Reissues (a centre move, a photo change) go to the urgent queue, consumed on its own channel, so they do not wait behind the bulk run.

| Measured | Scale | Where |
|---|---|---|
| 20,000 cards in 118 s, 169 a second, with one card-worker really killed halfway and restarted | 20,000, 2 card-workers | CI run 50488720916, commit eb647ad, seed 42 |
| 20,000 cards in 155 s, 129 a second, same fault | 20,000 | CI run 50502349210, commit 6ebc00f, seed 42 |
| 14 cards a second | 2,000 | owner's machine (scenario 4, 19 Dec), seed 42 |
| 2,000 candidates checking `/cards/me` every 1 to 3 s and downloading their PDF while 20,000 cards were generated: 142,738 requests at 434 a second, 0 failed, p50 1.5 s, p95 3.5 s, max 7.0 s | 20,000 cards, admit-cards pool of 10 connections | CI run 50526947177, commit 7cb2548, seed 42 |
| The same in the tagged run: 133,479 requests at 445 a second, 0 failed, p95 3.7 s; no candidate's place in the queue rose | 20,000 cards | CI run 50533467484, commit bc08975, seed 42 |
| The same with card status as three queries and a pool of 5: 75,427 requests at 288 a second, 0 failed, p50 3.1 s, p95 10.3 s | 20,000 | CI run 50521320855, commit 22131ee, seed 42 |

Open question: in CI run 50529644141 (commit 4816225, 20,000 cards, seed 42) one of 2,000 candidates saw its place in the card queue rise once. It was not seen in the tagged run (50533467484); the cause is not found, and scenario 6 reports every rise.

A candidate asking "where is my card?" is told: no seat yet, not released yet, how many cards are ahead of theirs in its queue (counted by the order cards were requested), or ready with centre and seat.

## Answer sheets: attendance and review

- **Attendance** comes from each hub with the sheets (`POST /hub/attendance`, signed by the hub), as numbered records per centre. A centre that was offline sends later; records may arrive out of order, and the highest sequence number decides. A sheet counts only once its candidate's attendance says present. A sheet from a candidate marked absent is flagged, kept and never scored, and an alert is raised; `GET /admin/sheets/flagged` on scoring lists them. `GET /admin/scoring/status` shows `awaitingAttendance` and `flaggedAbsent`; normalisation and publication wait while any sheet has no attendance.
- **Review by people.** A sheet the machine cannot read waits for a person. Scan reviewers claim sheets (`POST /review/claim`, up to 100, a lease of 10 minutes of platform time), look at the image, and key in what is marked (`POST /review/sheets/<id>`). `GET /admin/review/stats` shows waiting, claimed and reviewed. Raw marks of the other sheets are made at once; normalisation and publication wait for the queue to empty.

| Measured | Scale | Where |
|---|---|---|
| 412 sheets of an offline centre held until its attendance arrived hours late and out of order; 20 absent candidates' sheets flagged, none scored | 3,000 candidates | CI run 50519521131, commit 7c715fd, seed 42 |
| 3,000 unreadable sheets reviewed by 2 reviewers (60 claims, no sheet given twice); the 7,000 others scored before review began | 10,000 sheets | CI run 50526947177, commit 7cb2548, seed 42 |

## Result day

1. Publish the final keys (`POST /admin/keys` on scoring, subject expert). Re-score jobs run on their own; `GET /admin/scoring/status` shows the stage.
2. When normalisation is complete, schedule the publication for a whole minute (`POST /admin/publications`). Scoring refuses a publication for incomplete or outdated marks.
3. Results are read from the results service. They appear at the announced minute on the platform clock, and only when every mark batch has reached the read model. The results service keeps answering while scoring and admit-cards are stopped.
4. Departments are told by signed webhooks, retried until they acknowledge, oldest first per department. Set the posts first (`PUT /admin/posts` on scoring): a final publication fills them in merit order and each department is told at the announced minute whom it gained and lost. A department reads its current list at `GET /departments/<d>/selections` on results.
5. **A published result found wrong.** Find the shift: `GET /admin/normalisations/<v>/verify` recomputes a version from its raw marks. Fix the cause, then order the correction with a reason (`POST /admin/normalisations/<v>/recompute`); it becomes a new normalisation version naming the one it corrects. Publish it as a new revision with the same reason. Nothing is edited in place; the earlier revision stays on record.
6. **History.** The audit service keeps every event. `GET /admin/trace/<traceId>` on audit shows one request's path across services; a deleted merit list is rebuilt with `POST /admin/merit/rebuild` on scoring, and the results read model with `POST /admin/results/rebuild?source=audit`.

| Measured | Scale | Where |
|---|---|---|
| 20 candidates looking up their results at once at the minute, with scoring stopped: all 20 correct in 59 ms | 3,000 candidates | CI run 50488720916, seed 42 |
| Rebuilding the read model from event history: 835 ms, identical digest | 3,000 candidates (6,180 marks over 4 normalisation versions, 3,001 cards) | CI run 50488720916, seed 42 |
| A scoring-worker killed in the middle of a re-score: identical merit hash, raw scores, marks and ranks to a clean run | 3,000 | CI run 50488720916, seed 42 |
| A wrong normalisation corrected as revision 2; D01, down for a simulated day, received its 4 webhooks once each, in order, on return (its oldest waiting webhook tried 7 times while down) | 3,000 candidates, 4 departments, 600 posts | CI run 50529760679, commit 13345dd, seed 42 |
| A deleted merit list rebuilt from the audit history, equal to the published hash; the results read model rebuilt from it in 776 ms | 3,000 | CI run 50519521131, commit 7c715fd, seed 42 |

## Notifications

Rates and windows are configuration (`x-notify-config` in `docker-compose.yml`): `SMS_RATE_PER_SEC` (100), `WHATSAPP_RATE_PER_SEC` (400, our assumption), `NOTICE_DEADLINE_MS` (30 minutes), `SMS_RECEIPT_WINDOW_MS` (2 minutes), `WHATSAPP_RECEIPT_WINDOW_MS` (10 minutes). `GET /admin/notices/<id>` on notifications shows a notice's progress and the configuration in use.

| Measured | Scale | Where |
|---|---|---|
| SMS at 99 a second on average, never more than 100 in one second (81 requests refused by the vendor with 429 and resent) | 20,000 recipients | CI run 50488720916, seed 42 |
| The vendor silently dropped 388 (1.94%); exactly those 388 had no receipt after the window and were reached on WhatsApp; no phone got the notice twice on one channel | 20,000 | CI run 50488720916, seed 42 |
| The sms-worker killed mid-run and restarted: no message sent twice | 20,000 | CI run 50488720916, seed 42 |

At 100 SMS a second, 9 lakh SMS take 9,000 s (2.5 hours); within a 30-minute deadline, SMS can reach 1.8 lakh and WhatsApp takes the rest. Not yet measured at 9 lakh.

## Result lookups under load

| Measured | Scale | Where |
|---|---|---|
| k6, 300 requests a second for 60 s straight to the results service (80% `/results/me` with a candidate login, 20% QR checks): 18,002 requests, 0 failed, median 1.44 ms, p95 2.72 ms, max 46.5 ms | 3,000 demo candidates, one results container (192 MiB limit) | CI run 50502349210, commit 6ebc00f, demo data seed 1 |

This is a scaled-down test on one CI runner: one candidate's lookup repeated, not 9 lakh different candidates, and no web proxy or tunnel in the path.

## Memory

| Measured | Where |
|---|---|
| After the quick scenarios, 22 containers: Postgres 187 MiB, MinIO 210 MiB, RabbitMQ 178 MiB, each Node process 25 to 57 MiB | CI run 50486456560, commit e9f0edc, after scenarios run with seed 42 |
| After all quick scenarios, 28 containers: Postgres 202 MiB, RabbitMQ 182 MiB, MinIO 107 MiB, Redis 5 MiB, each Node process 25 to 57 MiB; about 1.5 GiB in all | CI run 50502349210, commit 6ebc00f, after scenarios run with seed 42 |
| After scenarios 18, 15 and 17, 30 containers (with audit and scan-worker-v2): Postgres 193 MiB, RabbitMQ 183 MiB, MinIO 87 MiB, audit 37 MiB, each Node process 20 to 48 MiB | CI run 50519521131, commit 7c715fd, after scenarios run with seed 42 |

## Rough monthly cost

**Today: 0 rupees.** The live site runs on the owner's own machine behind a free Cloudflare quick tunnel (no account), and CI runs on GitHub Actions' free minutes for public repositories. Nothing is paid.

**One cloud server, an estimate (not measured):** everything measured so far ran on one GitHub-hosted `ubuntu-latest` runner (4 vCPUs, 16 GB for public repositories), including the 9-lakh allocation (scenario 2) and 20,000 admit cards in 147 s (scenario 4), both in CI run 50533467484 with seed 42; after the quick scenarios the platform used about 1.5 GiB across 28 containers (CI run 50502349210, commit 6ebc00f). For admit-card release and result day, twice that machine leaves room for more workers: a Hetzner CCX33 (8 dedicated vCPUs, 32 GB) is listed at about EUR 138.49 a month in Germany, before VAT, plus EUR 0.50 for an IPv4 address. That price was read on 20 Dec 2026 from comparison sites, not Hetzner's own page, after Hetzner's June 2026 price rise, so check it before relying on it. Answer-sheet image storage, backups, and the SMS and WhatsApp vendors' message charges are not included: their sizes and prices were not measured. At the brief's volumes, message charges (about 1.8 lakh SMS and 7.2 lakh WhatsApp messages per result-day notice) are likely to cost more than the server.

## Not measured yet

Scenario 4 (admit cards) and scenario 13 (notifications) at 9 lakh: both are proven at 20,000 only (CI, seed 42); the 9-lakh runs are `workflow_dispatch` inputs (`scale4`, `scale13`) that have not been run. Also peak memory during a run, and the cost of a cloud deployment (only estimated above).
