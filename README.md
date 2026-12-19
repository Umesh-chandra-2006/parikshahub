# ParikshaHub

A platform that takes a state recruitment exam from application to final selection: fees, centre allocation, admit cards, answer-sheet scanning, scoring, answer-key objections, result publication and notifications. It is built to hold ten invariants under retries, crashes, duplicates and reordering.

> **Status:** M0 (foundation) has not started. This repository holds the build plan only. See [docs/build/PROGRESS.md](docs/build/PROGRESS.md) for what actually works, backed by test results.

## Quick start (planned, not yet working)

You need only a container runtime.

```bash
git clone https://github.com/Umesh-chandra-2006/parikshahub
cd parikshahub
docker compose up                                   # whole platform plus demo data
docker compose run --rm runner test                 # unit, integration and random-sequence tests
docker compose run --rm runner scenario 4 --seed 42 # one scenario, repeatable from a seed
docker compose run --rm runner scenario all
docker compose run --rm runner load                 # small load test of result lookups
docker compose up -d --scale card-worker=3          # run more than one copy of a worker
```

## Stack

React with Vite · Node.js, Express and TypeScript · PostgreSQL with Drizzle · Redis · RabbitMQ · S3-compatible object storage (MinIO). Any other dependency is justified in `docs/solution.md`.

## Demo logins

To be added at deployment: candidate, controller, finance, scan reviewer, subject expert, helpdesk, department, reviewer.

## Live URL and video

Not yet available.

## Documents

| Document | Purpose |
|---|---|
| [docs/build/PLAN.md](docs/build/PLAN.md) | Build plan: architecture, invariants, scenario order |
| [docs/build/TASKS.md](docs/build/TASKS.md) | Task status |
| [docs/build/PROGRESS.md](docs/build/PROGRESS.md) | What works, test results, decisions, known bugs |
| `docs/solution.md` | Requirements, conflicts, decisions, scenario pass table (to come) |
| `docs/openapi.yaml`, `docs/events.md` | Interfaces and event catalogue (to come) |
| `docs/operations.md` | Deployment, admit-card release, result day, cost (to come) |
