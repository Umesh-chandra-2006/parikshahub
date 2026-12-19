# Tasks

Status: `todo`, `doing`, `done`, `blocked`. "done" means proven by a passing test, unless marked "written".

## Step 1: setup
- done: read the brief and the plan
- done: environment check
- done: initial commit, owner's answers recorded (see PROGRESS "Decisions")

## Phase 1
- done (written, typechecks, unit tests pass): M0 foundation: compose with memory limits and profiles, one image, a database and role per service, outbox/inbox library, retry and dead-letter queues, clock, trace IDs, dev-key guard, CI
- doing: M0 clean-clone start in CI (`docker compose up --wait`): first two CI runs failed at platform start, being fixed
- done (written): M1 applications, payments, payment-reconciler, gateway simulator
- todo: M1 scenario 1 passing
- done (written; algorithm unit and property tests pass): M2 allocation service and allocation-worker
- todo: M2 scenario 2 passing at 9 lakh in CI
- todo: measured minimum memory in README

## Phase 2 (tag `v1-minimum`)
- todo: M3 admit cards and QR: scenario 4 (needs seat events from allocation, MinIO bucket, pdfkit, qrcode)
- todo: M4 scanning and hub simulator: scenario 7
- todo: M5 keys, scoring, normalisation, merit, re-score: scenario 10
- todo: web front end (React + Vite): plain screens for candidate, staff and control room
- todo: solution document complete for Minimum
- todo: deployment setup script (owner's local machine; public URL through a tunnel)

## Phase 3 (tag `v2-strong`)
- todo: M6 results read model: scenarios 12, 11, 16
- todo: M7 notifications and objections: scenarios 13, 9, 3, 5
- todo: random-sequence tests for invariants 2 to 4 against the running system

## Phase 4 (tag `v3-outstanding`)
- todo: M8: scenarios 18, 15, 17, 14, then 8, 6; audit service and trace lookup

## Phase 5
- todo: load test (k6), operations document, final documents, fresh-clone check
