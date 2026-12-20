# Tasks

Status: `todo`, `doing`, `done`, `blocked`. "done" means proven by a passing test, unless marked "written".

## Step 1: setup
- done: read the brief and the plan
- done: environment check
- done: initial commit, owner's answers recorded (see PROGRESS "Decisions")

## Phase 1
- done: M0 foundation: compose with memory limits and profiles, one image, a database and role per service, outbox/inbox library, retry and dead-letter queues, clock, trace IDs, dev-key guard, CI (clean-clone start proven in CI at 5788f53)
- done: M1 applications, payments, payment-reconciler, gateway simulator: scenario 1 PASS (scale 20, seed 42, 5788f53)
- done: M2 allocation service and allocation-worker: scenario 2 PASS at 900,000 (seed 42, 5788f53)
- done: memory measured at rest after the 9-lakh run (about 580 MiB total); peak during a run still to measure

## Phase 2 (tag `v1-minimum`)
- done: verify scenarios 1 and 2 still pass (0c9c23c, run 50454773119)
- done: scenario tests 4, 7, 10 written first and failing (c43668d, run 50457635036)
- done: M3 admit cards and QR: scenario 4 PASS (20,000 cards, seed 42, 282b37a)
- done: M4 scanning and hub simulator: scenario 7 PASS (2,000 sheets, seed 42, 282b37a)
- done: M5 keys, scoring, normalisation, merit, re-score: scenario 10 PASS (3,000 candidates, seed 42, 282b37a)
- done: scenario 2 at 9 lakh with the new seat events (282b37a, run 50457850889, 925 s)
- done: web front end (React + Vite) served and forwarding a candidate's request, checked in CI (e093085, run 50458872495); screens not exercised by a test
- done: seed-demo with cards, sheets and a provisional result, run in CI at 3,000 (e093085)
- done: solution document for Minimum (requirements, decisions 16 to 27, DR-9 to DR-16, diagram)
- done: deployment script `scripts/deploy-local.sh`, proven by CI job `deploy-check` through its public tunnel URL (b0b91fa); not yet run on the owner's machine
- done: tag `v1-minimum` on b0b91fa (CI run 50465602511: 1, 2, 4, 7, 10 all PASS)
- done: local run on the owner's machine: unit, 1, 2 (10,000), 4 (2,000), 7 (400), 10 (300) all PASS
- todo: measure scenario 4 at a larger scale (workflow_dispatch input scale4)
- todo: measure peak memory during scenario 2

## Phase 3 (tag `v2-strong`)
- done: M6 results read model (results service, results-projector, rebuild from history, down switch): scenarios 12, 11, 16 PASS in CI (run 50488720916)
- done: real kills (init: true, boot counter); scenario 4 re-proven with a real restart
- done: M7 notifications (sms, whatsapp, webhook workers; vendor and department simulators): scenario 13 PASS in CI at 20,000
- done: objections and refunds (9), centre cancellation (3), photo-change reissue (5), random sequences (19): PASS in CI run 50502349210
- done: tag v2-strong on 6ebc00f
- done: k6 load test of result lookups in CI; docs/operations.md with measured numbers
- done: deploy-local.sh on the owner's machine, URL in README (demo holds 1,500 candidates there)
- written: why scenario 9 checked early: `waitSettled` fixed (85b6151, 3921c62); proof waits on the quick CI job
- todo: scenario 13 at 9 lakh (workflow_dispatch input scale13)

## Phase 4 (tag `v3-outstanding`)
- done: audit service (append-only copy of every event, trace lookup, history, replay): proven by scenario 18
- done: scenario 18 PASS (3,000, 28b707b and 7c715fd)
- done: scenario 15 PASS (3,000, 7c715fd; test first at 51f2623)
- done: scenario 17 PASS (2,000, 7c715fd)
- done: scenario 14 PASS (3,000, 13345dd, run 50529760679)
- done: scenario 8 PASS (10,000 sheets, 7cb2548, run 50526947177); two later test-side failures fixed (f372bbc, bc08975)
- done: scenario 6 PASS (20,000 cards, 2,000 candidates, 7cb2548 and 13345dd); one run saw 1 rise in queue place, cause open
- done: every scenario green in one CI run (50533467484) at bc08975; tag v3-outstanding pushed
- done: race between sheet intake and attendance found and fixed (cd4a1d1); proof pending
- done: README, openapi.yaml, events.md, solution.md for M8 (343bb82)
- done: demo site restarted on the new build, URL in README (606c1c8)

## Phase 5
- done: k6 load test (in CI since Phase 3), operations document (7f90d7e), solution document results table, fresh-clone check (CI deploy-check from a clean clone, run 50533467484), live URL (README)
- done (20 Dec, about 03:20 to 04:00 IST): Phase 5 checks: latest CI run on main (50533467484, bc08975) still green in all five jobs; documents reread for stale or unsourced numbers (operations.md file name `.env.deploy`, seed on every row, README memory section with runs and the current 30-container limit total, solution.md section 7 stale M7 item, open questions 32 and 33); demo site rebuilt on the tagged code
- written, not built: open questions 32 (scenarios 4 and 13 proven at 20,000, not 9 lakh) and 33 (one rise in queue place in scenario 6, run 50529644141) in `docs/solution.md` section 2
- done (20 Dec, about 09:00 IST): pre-submission check 1: CI 50533467484 still latest and green; live URL answers (login, card, result); stale status lines fixed in solution.md and events.md; conflict-resolution gap recorded in solution.md section 7
- done (20 Dec, owner asked): web front end redesign (179b0ca) and recorded scenario results page `/scenarios` (801b810); both green in CI (runs 50577783296, 50578636107); live site updated about 10:25 IST, same URL
- done: documents: load test command in README, rough monthly cost in operations.md, department webhook verification in events.md, audit history `types` required in openapi.yaml
- todo: owner records the video (scenario 4 run live wipes the demo data), then reload demo data: `DEMO_SCALE=1500 DEMO_RESET=1 bash scripts/deploy-local.sh`
- todo: final live-URL check shortly before 16:00 IST
- todo: video link in README (the owner records it)
