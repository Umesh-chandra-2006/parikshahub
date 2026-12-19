# ParikshaHub

A platform that takes a state recruitment exam from application to final selection: fees, centre allocation, admit cards, answer-sheet scanning, scoring, answer-key objections, result publication and notifications. It is built to keep ten invariants true through retries, crashes, duplicates and reordering.

> **Status: Phase 1 (modules M0 to M2) built and passing:** applications, payments with a gateway simulator, and allocation. Scenario 1 and scenario 2 (at 9 lakh) pass in CI from a clean clone. Later modules are not built yet. [docs/build/PROGRESS.md](docs/build/PROGRESS.md) records what is proven by a passing test, with the commit, scale and seed.

## Quick start

You need only a container runtime (Docker with Compose v2).

```bash
git clone https://github.com/Umesh-chandra-2006/parikshahub
cd parikshahub
docker compose up -d --wait                          # the whole platform: services, workers, broker, stores, simulators
docker compose run --rm runner seed-demo             # demo data: 9,000 applicants, centres, an allocation
docker compose run --rm runner test                  # unit and property tests
docker compose run --rm runner scenario 1 --seed 42  # one scenario, repeatable from its seed
docker compose run --rm runner scenario 2 --seed 42 --scale 9000   # smaller than the default 9 lakh
docker compose run --rm runner scenario all
```

Each scenario **resets the platform to a clean world**, seeds it from the seed, acts through the public APIs, injects its faults, waits until every queue and outbox is empty, then checks all 10 invariants. An invariant whose module is not built yet prints `N/A`, never `PASS`. The runner exits non-zero on any failure.

Scenario 2 defaults to the brief's full 9 lakh applicants. GitHub Actions runs it at that scale on every push (see `.github/workflows/ci.yml`).

### Running one module alone

The committed `.env` sets `COMPOSE_PROFILES=all`, so a plain `docker compose up` starts everything. To run a single module with its data stores, override the profile:

```bash
COMPOSE_PROFILES=m1 docker compose up -d      # applications, payments, reconciler, gateway simulator
COMPOSE_PROFILES=m2 docker compose up -d      # m1 plus allocation and its worker
```

In PowerShell: `$env:COMPOSE_PROFILES='m1'; docker compose up -d`.

### Scaling, stopping and killing a component

```bash
docker compose up -d --scale payment-reconciler=3 --scale allocation-worker=2
docker compose kill allocation-worker      # a real SIGKILL; the run is redelivered and finishes elsewhere
docker compose restart payments
```

### Memory

Every container has a memory limit, and the full stack is sized to fit a 3.6 GB Docker host. The limits add up to about 2.8 GB.

Measured with `docker stats` right after the 9-lakh allocation scenario in CI: about **580 MiB in use at rest**. That breaks down as Postgres 173 MiB, RabbitMQ 161 MiB, MinIO 62 MiB, Redis 4 MiB, and each Node process 22 to 34 MiB. Peak use during a run has not been measured yet.

## Demo logins

| Role | Username | Password |
|---|---|---|
| Controller of examinations | `controller` | value of `DEMO_PASSWORD` (local default `dev-only-demo`) |
| Finance | `finance` | same |
| Scan reviewer | `scan-reviewer` | same |
| Subject expert | `subject-expert` | same |
| Helpdesk | `helpdesk` | same |
| Department | `department` | same |
| Reviewer (clock, resets, faults) | `reviewer` | same |
| Candidate | their application number | the password they registered with |

The demo password is public, so the reviewer role is the only one allowed to move the clock, reset data, or switch faults on.

## Ports (local)

applications 8081, payments 8082, allocation 8083, gateway simulator 8090, RabbitMQ management 15672, MinIO console 9001.

## Live URL and video

The platform runs on the owner's own machine. There is no cloud server. The public URL and video link will be added here.

## Documents

| Document | Purpose |
|---|---|
| [docs/solution.md](docs/solution.md) | Requirements, conflicts and decisions, architecture, decision records, scenario results, limitations, AI use |
| [docs/openapi.yaml](docs/openapi.yaml) | Every public, staff and admin endpoint |
| [docs/events.md](docs/events.md) | Every event and queue: shapes, versions, producers, consumers, retry rules |
| `docs/operations.md` | Deployment, admit-card release, result day, cost (Phase 5) |
| [docs/build/](docs/build/) | Build plan, tasks, progress log, next-session prompt |
| [CLAUDE.md](CLAUDE.md) | Architecture rules, invariants, commands, working rules |
