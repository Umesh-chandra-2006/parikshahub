# CLAUDE.md: rules for working in this repository

Read this, `docs/build/` and `git log` before changing anything. The assessment brief (kept outside the repo) is the source of truth; `docs/build/PLAN.md` is the plan.

## Architecture rules

- Services own their data. Each has its own Postgres database and role. **No service reads another service's database.** They talk only through RabbitMQ events and public HTTP APIs.
- **Outbox:** a state change and its event are saved in one transaction. A relay publishes afterwards.
- **Inbox:** consumers record the event ID in the same transaction as the effect. Consumers are idempotent.
- Events use the versioned envelope `eventId, type, version, aggregateId, aggregateVersion, traceId, causationId, occurredAt, payload`. Consumers accept old and new versions.
- Retries use back-off queues, then a dead-letter queue that raises an alert. Urgent and bulk work use separate queues.
- Business logic reads the **controllable clock**, never `Date.now()`.
- Files (sheet images, admit cards, photos) live in S3-compatible storage, never in Postgres.
- Answer keys and normalisation are versioned data, not code.
- Every request, job and event carries a `traceId`.

## The 10 invariants (checked after every scenario)

1. No applicant is charged the fee more than once; an upheld objection is refunded exactly once.
2. No centre and shift is allocated more candidates than it has seats.
3. Each candidate holds exactly one seat; re-running allocation on the same data gives the same result.
4. No answer sheet is lost or scored twice, however often it is uploaded.
5. Every mark traces to its sheet image, answer key version and normalisation version.
6. Results publish only when every sheet is scored against the final key; nobody sees a result before the announced minute.
7. A published result never changes silently; each correction is a numbered revision with a reason.
8. A replaced or withdrawn admit card or selection shows as invalid everywhere, including its QR code.
9. Every candidate is notified through at least one channel; nobody gets the same notification twice on one channel.
10. No one sees another candidate's personal details, photo or answer sheet.

## Commands

```
docker compose up -d --wait                       # everything (.env sets COMPOSE_PROFILES=all)
COMPOSE_PROFILES=m1 docker compose up -d          # one module plus data stores (m1, m2)
docker compose run --rm runner test               # vitest unit + property tests inside the image
docker compose run --rm runner scenario <n|all> --seed <seed> [--scale <n>]
docker compose run --rm runner seed-demo [--scale 9000]   # demo login SSRB260000001 / DEMO_PASSWORD
bash scripts/deploy-local.sh [--fresh|--stop]     # owner's machine: demo secrets, tunnel URL, demo data
npm run db:generate                               # after changing any src/services/*/schema.ts
npx tsc --noEmit && npx vitest run                # local checks without Docker
```

Code map: `src/lib` shared plumbing (outbox, bus, clock, auth, http, storage, omr sheet format, marking rules,
crash and down switches in `crash.ts`/`ops.ts`), `src/services/<svc>` one folder per service (schema.ts,
main.ts; services: applications, payments, allocation, admit-cards, scanning, scoring, results,
notifications, audit), `src/workers` workers (each belongs to one service and uses only its DB and bucket),
`src/simulators` fakes of external systems (gateway, hub, SMS/WhatsApp/department in `vendors.ts`),
`src/runner` scenario runner (`scenarios.ts` 1-2, `phase2.ts` 4/7/10 and seed-demo, `phase3.ts`
11/12/13/16, `m7.ts` 9/3/5, `m8.ts` 18/15/17/14, `sequences.ts` random sequences as scenario 19, `oracle.ts`
independent marking rules) and invariant checks, `src/lib/event-versions.ts` the one reader of each event
version, `src/web/server.ts` + `web/` the React front end,
`drizzle/<svc>` generated migrations, `tests/unit` vitest.

Local Docker on the owner's machine works but is 10 to 100 times slower than CI (3.5 GB VM, slow disk):
run small scales there, as detached named containers, and full scales in CI. GitHub Actions
is the grader of record: `.github/workflows/ci.yml` runs two parallel jobs from a clean clone (quick
scenarios 1, 4, 7, 10 plus demo data and a web check; and scenario 2 at 9 lakh) and publishes each
step's PASS/FAIL summary as a public annotation (the quick job also runs 11, 12, 16, 13, 9, 3, 5 and 19; a third
job `scenarios-m8` runs 18, 15, 17 and 14), readable without logging in through
`https://api.github.com/repos/Umesh-chandra-2006/parikshahub/check-runs/<job id>/annotations`
(job IDs from `.../actions/runs/<run id>/jobs`). Annotations appear when the job finishes.

## Working rules

- For each module: write the scenario test first and confirm it fails for the right reason; build until it passes; re-run it plus all earlier scenarios, checking all 10 invariants; commit in small steps, push, check GitHub Actions; update README, `docs/openapi.yaml`, `docs/events.md`; then CHECKPOINT.
- **CHECKPOINT** after every module and every newly passing scenario: update and push CLAUDE.md, `docs/build/PLAN.md`, `docs/build/TASKS.md`, `docs/build/PROGRESS.md`, `docs/build/NEXT_PROMPT.md`.
- Never weaken, skip, hard-code or fake a test. A failure is reported as a failure.
- Faults are real: kill real workers, send real duplicate callbacks. Containers need `init: true` for a self-kill to work; check the boot counter (`/admin/faults/boots/<component>`) to prove a restart.
- Documents contain only measured numbers, with the scale used.
- Unclear decision: take the safer option, record it in `docs/solution.md`, continue.
- Missing credential or access: build around it, list it under "Blocked" in PROGRESS.md, continue.
- Stuck 30 minutes on one problem: record it, leave its test failing, move to independent work.
- Never spend money, delete data outside this project, or weaken security to get past a blocker.
- Main must always run. Keep code simple enough to explain and change live.
- Stack: React with Vite, Node.js, Express, TypeScript, PostgreSQL with Drizzle, Redis, RabbitMQ, S3-compatible storage. Justify any other dependency in `docs/solution.md`.
- The repo is public: no secrets, no personal data, never commit the brief PDF.
- Tag a level only when all its scenarios pass. Tags so far: `v1-minimum`, `v2-strong`, `v3-outstanding` (bc08975, CI run 50533467484).
- Features are frozen (Phase 5 checks done 20 Dec, about 04:00 IST; pre-submission check about 09:00 IST; web front end redesign and `/scenarios` page at the owner's request, CI runs 50577783296 and 50578636107 green). Before submission change documents only; open questions are listed in `docs/solution.md` section 2 (32, 33).
