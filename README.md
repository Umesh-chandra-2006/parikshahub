# ParikshaHub

A platform that takes a state recruitment exam from application to final selection: fees, centre allocation, admit cards, answer-sheet scanning, scoring, answer-key objections, result publication and notifications. It is built to keep ten invariants true through retries, crashes, duplicates and reordering.

> **Status: modules M0 to M8 built. Minimum `v1-minimum`, Strong `v2-strong`, and Outstanding `v3-outstanding`: every scenario of the brief (1 to 18) and random sequences (19) passed in one CI run, 50533467484, at commit bc08975.** Applications, payments, allocation, admit cards, scanning (with attendance and a review queue for people), scoring (with department selections and normalisation corrections), a results read model, notifications (SMS, WhatsApp, department webhooks), answer-key objections with refunds, and an audit service holding a copy of every event, with their workers and simulators, and a plain web front end. [docs/build/PROGRESS.md](docs/build/PROGRESS.md) records which scenarios pass, with the commit, scale and seed of the run that proved it.

## Quick start

You need only a container runtime (Docker with Compose v2).

```bash
git clone https://github.com/Umesh-chandra-2006/parikshahub
cd parikshahub
docker compose up -d --wait                          # the whole platform: services, workers, broker, stores, simulators
docker compose run --rm runner seed-demo             # demo data (seed 1): 9,000 candidates, allocation, admit cards, scored sheets, a provisional result
docker compose run --rm runner test                  # unit and property tests
docker compose run --rm runner scenario 1 --seed 42  # one scenario, repeatable from its seed
docker compose run --rm runner scenario 2 --seed 42 --scale 9000   # smaller than the default 9 lakh
docker compose run --rm runner scenario 4 --seed 42  # admit cards with a card-worker killed halfway (20,000 cards)
docker compose run --rm runner scenario all
```

Open http://localhost:8080 for the web front end (candidate, staff and control room screens). `/scenarios` shows every scenario's recorded result from CI run 50533467484 (bc08975, tag `v3-outstanding`): each check, the 10 invariants, scale, seed and timing, with the recorded output played back. It is a recording, not a live run (a scenario resets the platform's data); `node scripts/record-scenarios.mjs <run id> [tag]` rewrites it from GitHub's public API.

Load test (k6, result lookups at 300 a second for 60 s, after `seed-demo`; the same command CI runs):

```bash
docker run --rm --network host -v "$PWD/load:/load" -e PASSWORD=dev-only-demo grafana/k6:0.57.0 run /load/results.js
```

On Docker Desktop (Windows, macOS), where `--network host` does not reach the host, drop it and add `-e RESULTS_URL=http://host.docker.internal:8087 -e LOGIN_URL=http://host.docker.internal:8081/auth/login`. Measured results are in `docs/operations.md`.

Built scenarios: all 18 from the brief, and 19 (random sequences). Default scales: scenario 1, 20 applicants paying at once; 2, 900,000 applicants; 3, 30,000 candidates (the cancelled centre holds about 900); 4, 20,000 admit cards; 5, 10,000 cards; 6, 20,000 cards generated while 2,000 candidates check and download theirs; 7, 2,000 sheets; 8, 10,000 sheets of which 3,000 go to people; 9, 12,000 objections; 10, 11, 12, 14, 15 and 18, 3,000 candidates; 13, 20,000 SMS recipients; 16, 2,000 sheets; 17, 2,000 sheets; 19, four random sequences at 600 candidates. Use `--scale` to change them.

Each scenario **resets the platform to a clean world**, seeds it from the seed, acts through the public APIs, injects its faults, waits until every queue and outbox is empty, then checks all 10 invariants. An invariant whose module is not built yet prints `N/A`, never `PASS`. The runner exits non-zero on any failure.

Scenario 2 defaults to the brief's full 9 lakh applicants. GitHub Actions runs it at that scale on every push (see `.github/workflows/ci.yml`).

### Running one module alone

The committed `.env` sets `COMPOSE_PROFILES=all`, so a plain `docker compose up` starts everything. To run a single module with its data stores, override the profile:

```bash
COMPOSE_PROFILES=m1 docker compose up -d      # applications, payments, reconciler, gateway simulator
COMPOSE_PROFILES=m2 docker compose up -d      # m1 plus allocation and its worker
COMPOSE_PROFILES=m3 docker compose up -d      # m2 plus admit-cards and card-worker
COMPOSE_PROFILES=m4 docker compose up -d      # scanning, scan-worker, the hub simulator, and applications (which builds the image)
COMPOSE_PROFILES=m5 docker compose up -d      # M0 to M5 without the web front end
COMPOSE_PROFILES=m6 docker compose up -d      # the results service and its projector (with m5 for the producers)
COMPOSE_PROFILES=m7 docker compose up -d      # notifications, its channel workers and the vendor simulators
```

The audit service (M8) runs with every profile, so every module's events are kept. A second scan-worker publishing `sheet.read` v2 (scenario 17) runs with m4 and m5.

In PowerShell: `$env:COMPOSE_PROFILES='m1'; docker compose up -d`.

### Scaling, stopping and killing a component

```bash
docker compose up -d --scale card-worker=4 --scale scan-worker=2 --scale payment-reconciler=3
docker compose kill allocation-worker      # a real SIGKILL; the run is redelivered and finishes elsewhere
docker compose restart payments
```

`card-worker` runs two copies by default. Every worker can be scaled the same way; consumers share their queue, and each job is safe to redeliver. The control room (log in as `reviewer`) can also arm a crash switch that makes a worker SIGKILL itself after N more jobs, which is how scenarios 4, 11 and 13 kill a worker halfway, or hold components down (`POST /admin/faults/down`), which is how scenario 12 stops scoring and admit-cards. Containers run with `init: true`, because a Node process that is PID 1 cannot kill itself; the scenarios read a boot counter to prove the process really died and restarted.

### Memory

Every container has a memory limit. The limits are caps, not use: with `COMPOSE_PROFILES=all` they add up to about 6.5 GiB across 30 containers (read from `docker compose config` at commit 7406640, card-worker counted twice), more than the owner's 3.6 GB Docker host, because not every container peaks at once. To run less, start one module with a profile (above).

Measured with `docker stats` in CI, after scenarios run with seed 42 at their default scales:
- After scenarios 1, 4, 7 and 10, commit 282b37a (CI run 50457850889): about **990 MiB in use** across 19 containers. RabbitMQ 169 MiB, Postgres 148 MiB, MinIO 86 MiB, Redis 4 MiB, and each Node process 20 to 53 MiB.
- After the 9-lakh allocation (scenario 2 at 900,000), same commit and run: about **1,010 MiB in use**. Postgres 241 MiB, RabbitMQ 179 MiB, MinIO 52 MiB, and each Node process 21 to 42 MiB.
- After all quick scenarios, commit 6ebc00f (CI run 50502349210), 28 containers: about **1.5 GiB in use**. Postgres 202 MiB, RabbitMQ 182 MiB, MinIO 107 MiB, Redis 5 MiB, each Node process 25 to 57 MiB.

Peak use during a run has not been measured yet.

## Demo logins

| Role | Username | Password |
|---|---|---|
| Controller of examinations | `controller` | value of `DEMO_PASSWORD`: `dev-only-demo` locally, `pariksha-demo-2026` on the live site |
| Finance | `finance` | same |
| Scan reviewer | `scan-reviewer` (also `scan-reviewer-2`, `scan-reviewer-3`) | same |
| Subject expert | `subject-expert` | same |
| Helpdesk | `helpdesk` | same |
| Department | `department` (department D01; the demo has D01 to D04) | same |
| Reviewer (clock, resets, faults) | `reviewer` | same |
| Candidate | their application number | the password they registered with. Demo data: `SSRB260000001` with the demo password |

The demo password is public, so the reviewer role is the only one allowed to move the clock, reset data, or switch faults on.

## Ports (local)

web 8080, applications 8081, payments 8082, allocation 8083, admit-cards 8084, scanning 8085, scoring 8086, results 8087, notifications 8088, audit 8089, gateway simulator 8090, hub simulator 8091, SMS simulator 8092, WhatsApp simulator 8093, department simulator 8094, RabbitMQ management 15672, MinIO console 9001.

## Deployment and live URL

The platform runs on the owner's own machine; there is no cloud server. One script builds and starts everything with fresh random secrets (`APP_ENV=demo`, so no service starts with a dev-only key), opens a free Cloudflare quick tunnel to the web front end, and loads the demo data:

```bash
bash scripts/deploy-local.sh            # start, or restart, and print the public URL
bash scripts/deploy-local.sh --stop
```

On the live site every role's password is `pariksha-demo-2026`, and the demo candidate is `SSRB260000001`.

**Live URL:** https://marked-funny-bomb-treatments.trycloudflare.com (rebuilt Sun 20 Dec 2026, about 03:30 IST, on the tagged code (commit 7406640, same code as bc08975) on the owner's machine, keeping its data and its tunnel; 1,500 demo candidates; the demo candidate's login, ready admit card and provisional result checked through this URL then, and again on 20 Dec at about 09:00 IST; the web front end was updated to commit 801b810 at about 10:25 IST, same URL, and checked through it). A quick-tunnel URL changes whenever the tunnel restarts, and the site is up only while that machine runs it; if this link does not answer, the platform is down or has a new URL. The video link will be added here.

## Documents

| Document | Purpose |
|---|---|
| [docs/solution.md](docs/solution.md) | Requirements, conflicts and decisions, architecture, decision records, scenario results, limitations, AI use |
| [docs/openapi.yaml](docs/openapi.yaml) | Every public, staff and admin endpoint |
| [docs/events.md](docs/events.md) | Every event and queue: shapes, versions, producers, consumers, retry rules |
| `docs/operations.md` | Starting the demo site, admit-card release, result day, notifications, with measured numbers |
| [docs/build/](docs/build/) | Build plan, tasks, progress log, next-session prompt |
| [CLAUDE.md](CLAUDE.md) | Architecture rules, invariants, commands, working rules |
