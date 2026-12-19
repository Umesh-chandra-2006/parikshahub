# Operations

Every number here was measured by a scenario run and is given with its scale and where it ran. CI means a GitHub Actions `ubuntu-latest` runner (4 vCPU, 16 GB), the grader of record. "Owner's machine" means Docker Desktop with 3.5 GB for Docker.

## Starting and stopping

| What | Command |
|---|---|
| Everything, on any machine | `docker compose up -d --wait` |
| The demo site with a public URL (owner's machine) | `bash scripts/deploy-local.sh` (generates random secrets once in `.env.demo`, starts in `APP_ENV=demo`, loads demo data, opens a Cloudflare quick tunnel and prints its URL) |
| Start again with empty data | `bash scripts/deploy-local.sh --fresh` |
| Stop | `bash scripts/deploy-local.sh --stop` |

Services refuse to start in `APP_ENV=demo` while any secret still has a `dev-only` value. A secret added in a later version is generated and appended to `.env.demo` on the next run of the script.

## Health and alerts

- Each service: `GET /admin/health` (outbox backlog, reviewer), and `GET /admin/alerts` for alerts: dead-lettered messages, corrupt sheet images, candidates not reached on any channel.
- `GET /admin/faults/up` lists the components whose heartbeat is current (every 500 ms, expires after 3 s).
- Dead-letter queues are named `<queue>.dlq`. A message lands there after retries at 1 s, 5 s and 30 s, and each one raises an alert.

## Admit-card release

`POST /admin/cards/release` on admit-cards creates a pending card for every seat holder in jobs of 100 on the bulk queue. Reissues (a centre move, a photo change) go to the urgent queue, consumed on its own channel, so they do not wait behind the bulk run.

| Measured | Scale | Where |
|---|---|---|
| 20,000 cards in 118 s, 169 a second, with one card-worker really killed halfway and restarted | 20,000, 2 card-workers | CI run 50488720916, commit eb647ad |
| 20,000 cards in 155 s, 129 a second, same fault | 20,000 | CI run 50502349210, commit 6ebc00f |
| 14 cards a second | 2,000 | owner's machine |

## Result day

1. Publish the final keys (`POST /admin/keys` on scoring, subject expert). Re-score jobs run on their own; `GET /admin/scoring/status` shows the stage.
2. When normalisation is complete, schedule the publication for a whole minute (`POST /admin/publications`). Scoring refuses a publication for incomplete or outdated marks.
3. Results are read from the results service. They appear at the announced minute on the platform clock, and only when every mark batch has reached the read model. The results service keeps answering while scoring and admit-cards are stopped.
4. Departments are told by signed webhooks, retried until they acknowledge.

| Measured | Scale | Where |
|---|---|---|
| 20 candidates looking up their results at once at the minute, with scoring stopped: all 20 correct in 59 ms | 3,000 candidates | CI run 50488720916 |
| Rebuilding the read model from event history: 835 ms, identical digest | 3,000 candidates (6,180 marks over 4 normalisation versions, 3,001 cards) | CI run 50488720916 |
| A scoring-worker killed in the middle of a re-score: identical merit hash, raw scores, marks and ranks to a clean run | 3,000 | CI run 50488720916 |

## Notifications

Rates and windows are configuration (`x-notify-config` in `docker-compose.yml`): `SMS_RATE_PER_SEC` (100), `WHATSAPP_RATE_PER_SEC` (400, our assumption), `NOTICE_DEADLINE_MS` (30 minutes), `SMS_RECEIPT_WINDOW_MS` (2 minutes), `WHATSAPP_RECEIPT_WINDOW_MS` (10 minutes). `GET /admin/notices/<id>` on notifications shows a notice's progress and the configuration in use.

| Measured | Scale | Where |
|---|---|---|
| SMS at 99 a second on average, never more than 100 in one second (81 requests refused by the vendor with 429 and resent) | 20,000 recipients | CI run 50488720916 |
| The vendor silently dropped 388 (1.94%); exactly those 388 had no receipt after the window and were reached on WhatsApp; no phone got the notice twice on one channel | 20,000 | CI run 50488720916 |
| The sms-worker killed mid-run and restarted: no message sent twice | 20,000 | CI run 50488720916 |

At 100 SMS a second, 9 lakh SMS take 9,000 s (2.5 hours); within a 30-minute deadline, SMS can reach 1.8 lakh and WhatsApp takes the rest. Not yet measured at 9 lakh.

## Result lookups under load

| Measured | Scale | Where |
|---|---|---|
| k6, 300 requests a second for 60 s straight to the results service (80% `/results/me` with a candidate login, 20% QR checks): 18,002 requests, 0 failed, median 1.44 ms, p95 2.72 ms, max 46.5 ms | 3,000 demo candidates, one results container (192 MiB limit) | CI run 50502349210, commit 6ebc00f |

This is a scaled-down test on one CI runner: one candidate's lookup repeated, not 9 lakh different candidates, and no web proxy or tunnel in the path.

## Memory

| Measured | Where |
|---|---|
| After the quick scenarios, 22 containers: Postgres 187 MiB, MinIO 210 MiB, RabbitMQ 178 MiB, each Node process 25 to 57 MiB | CI run 50486456560, commit e9f0edc |
| After all quick scenarios, 28 containers: Postgres 202 MiB, RabbitMQ 182 MiB, MinIO 107 MiB, Redis 5 MiB, each Node process 25 to 57 MiB; about 1.5 GiB in all | CI run 50502349210, commit 6ebc00f |

## Not measured yet

Scenario 4 and scenario 13 at 9 lakh, peak memory during a run, and the cost of a cloud deployment.
