# Progress

## What works (proven by a passing test)

- **Phase 4 (M8), 19 Dec evening.** In CI run 50519521131 (7c715fd), job `scenarios-m8`:
  - **Scenario 18 (merit list deleted): PASS at 3,000, seed 42, 91 s.** The deleted list was rebuilt from the audit service's copy of the events (every sheet scored again from its recorded answers and keys; 0 disagreements), its hash equals the published one, it equals the runner's oracle (0 of 3,000 differ), and no new revision was published. The results read model rebuilt from the audit history was identical (776 ms). A replay of 43 events into the projector's queue changed nothing. One trace ID followed a photo change across admit-cards, applications and card-worker. The audit store refused an UPDATE and a DELETE (6,138 events). First passed in run 50518348815 (28b707b).
  - **Scenario 15 (attendance late and out of order): PASS at 3,000, seed 42, 61 s.** The offline centre's 412 sheets were held, not scored, until its attendance arrived; publication answered 409 meanwhile. Records applied by sequence, not arrival: exactly the 20 absent candidates' sheets flagged (10 absent, 10 corrected to absent; 10 corrected to present were scored), none scored, 20 alerts, sheets kept in scanning; merit equals the oracle over the 2,970 present. Test first: run 50518720615 (51f2623) failed for the right reason (412 of 412 scored before attendance; publication accepted).
  - **Scenario 17 (event shape change): PASS at 2,000, seed 42, 60 s.** Two scan-workers published `sheet.read` v1 (563) and v2 (555) side by side. A scoring-worker pinned to v1 read every v1 sheet and left all 555 v2 sheets waiting, none misread, none dead-lettered; after the upgrade all were scored, and scores and merit equal the oracle whichever shape each sheet came in. Test and code written together (not test first).
- **Scenario 14 (wrong normalisation, department down a day):** written and pushed in b18a401; not yet passed (see Known bugs: first a runner token expiry, then the scoring race below).
- **Scenarios 8 and 6:** written (6ed6525, e88cf98). Scenario 6 at 20,000 cards with 2,000 candidates polling (CI run 50521320855, 22131ee): 75,427 requests at 288 a second, **0 failed**, but p50 3.1 s and p95 10.3 s; 2,000 PDFs downloaded; place in queue never rose; it FAILED one check (8 candidates' first answer came after their card was made). Card status is now one query with a pool of 10, and the check asks what the brief asks (7cb2548).

- **Tag `v2-strong` on 6ebc00f: every scenario built so far passed in one CI run (50502349210), all four jobs green.** Scenarios 1, 2 (9 lakh), 3 (30,000; 921 moved), 4 (20,000 cards, real kill), 5 (10,000), 7, 9 (12,000 objections; 3,537 refunds once each from 7,074 refund calls), 10, 11, 12, 13 (20,000), 16 and 19 (random sequences: 4 runs, invariants 2 to 4 after every step), demo data, the k6 load test (300 lookups a second for 60 s: p95 2.72 ms, 0 errors of 18,002) and the deploy check.

- **Clean clone to running platform with one command**, in GitHub Actions: Postgres (one database and role per service), Redis, RabbitMQ, MinIO, 6 services, 6 kinds of worker (card-worker with 2 replicas), 2 simulators and the web front end, 19 containers. `docker compose up -d --wait` took 28 s after the image build (282b37a).
- **Scenario 1 (payments): PASS.** One gateway charge, one order, one ledger entry and one `fee.settled` per applicant, with true duplicate and distinct callback IDs and a callback an hour late on the platform clock.
- **Scenario 2 (allocation): PASS at 9 lakh** (re-verified this session at 0c9c23c). No overfill, every ground-floor and scribe need met, identical input and output hashes on the verify run.
- **Scenario 4 (admit cards): PASS at 20,000 cards.** A card-worker really SIGKILLed itself halfway (crash switch fired once, counted in Redis before the kill). Result: 20,000 current cards, no candidate without one, none with two, 20,001 PDF objects for 20,001 recorded card versions. An urgent reissue made the old QR fail at once and the new one pass; a forged token is refused; the QR check shows no name or date of birth; the candidate downloads their own PDF and an anonymous download gets 401.
- **Scenario 7 (scanning): PASS at 2,000 sheets.** The connection was cut mid-sheet after 136 of 273 sheets; scanning held exactly 136 and the batch stayed open; resume sent only the 137 missing. The same batch sent again sent nothing; the same sheets under a new batch ID were all recognised as duplicates (272); a different image for a held sheet became one open conflict and did not replace the first. 2,000 sheets, 2,001 image objects (content-addressed), and the bubbles the scan-worker read from every PNG matched what the hub drew (0 of 2,000 differ).
- **Scenario 10 (revised key): PASS at 3,000 candidates.** Every raw mark, normalised mark and merit rank equals an independent oracle in the runner, on the provisional keys and again on the final keys (0 differ of 3,000). The revised shift's raw marks changed for exactly the 794 sheets the oracle predicts and for none in the other shifts. Normalisation became a new version. Nothing was visible before each announced minute. The candidate sees exactly the changed questions (12, 48, 89, 121) with reasons, the raw change (+2.5) and the normalisation change, and the trace to image hash, key version and normalisation version.
- **Correction about scenario 4 in Phase 2:** the crash switch did not kill anything until eb647ad. Node runs as PID 1 in a container and Linux ignores a SIGKILL that PID 1 sends itself, so the worker logged "killing" and carried on (RestartCount 0). The earlier "really SIGKILLed" results above are wrong on that point; cards were still complete because nothing failed. Fixed with `init: true` and an `exit(137)` fallback. Scenarios 4, 11 and 13 now read a boot counter and pass only if the process restarted: scenario 4 at eb647ad, "card-worker starts 2 -> 3" (CI run 50488720916).
- **Scenario 12 (results with scoring and admit-cards stopped): PASS** at 3,000 candidates (CI run 50488720916): nobody saw a result one second before the minute; at the minute, with scoring, scoring-worker, admit-cards and card-worker held down, 20 candidates read their results at once (59 ms, all equal to scoring's marks), card status and QR checks answered, the replaced card failed; a rebuild from event history gave an identical read model in 835 ms.
- **Scenario 11 (scoring-worker killed mid re-score): PASS** at 3,000 (CI run 50488720916): killed in job 4 of 8 and restarted once; same merit hash, raw scores, per-question outcomes, image hashes, normalised marks and ranks as a clean run with no crash; every mark equals the oracle.
- **Scenario 16 (corrupt images): PASS** at 2,000 sheets (CI runs 50486456560 and 50488720916). It passed on its first run, because corrupt files were already handled in M4 (DR-14); only the alert check was new. That is not test-first in the strict sense.
- **Scenario 13 (notifications): PASS at 20,000**, not 9 lakh (CI run 50488720916): SMS at 99 a second on average, at most 100 in one second; the vendor dropped 388 (1.94%) silently; exactly those 388 were found by missing receipts and reached on WhatsApp; no duplicates on either channel; sms-worker killed and restarted mid-run.
- **Invariants 1 to 8 and 10** pass after scenarios 4, 7 and 10 where they apply. Invariant 9 is N/A (notifications are M7). Invariants 6 and 7 are checked over scoring's publications; the results read model comes in M6.
- **Unit and property tests (15):** the 8 from Phase 1, plus: OMR round trip on random sheets, unclear and corrupt images, QR signature and tampering, scoring rules against the oracle on 300 random sheets and keys, change explanations against the oracle, normalisation against the oracle on random cohorts.

## Test results

| Test | Result | Scale | Seed | Commit | Where | Time |
|---|---|---|---|---|---|---|
| Unit + property tests | PASS (15/15) | n/a | fast-check random | 282b37a | CI run 50457850889 | 3 s |
| Scenario 1 | PASS | 20 applicants paying at once | 42 | 282b37a | CI run 50457850889 | 9 s |
| Scenario 2 | PASS | 900,000 applicants, 450 centres, 30 districts | 42 | 282b37a | CI run 50457850889 | 925 s total |
| Scenario 2 (start of session) | PASS | 900,000 | 42 | 0c9c23c | CI run 50454773119 | 1,654 s total |
| Demo data + web check | PASS | 3,000 candidates | 42 | e093085 | CI run 50458872495 | step passed; annotation was empty (fixed in 71587fc) |
| Scenario 4 | PASS | 20,000 admit cards, 2 card-workers, one SIGKILLed halfway | 42 | 282b37a | CI run 50457850889 | 169 s total |
| Scenario 4 (repeat) | PASS | 20,000; 20,000 cards generated in 163 s, 123 a second with the kill | 42 | e093085 | CI run 50458872495 | 236 s total |
| Scenario 7 | PASS | 2,000 sheets, 9 batches, 3 hubs | 42 | 282b37a | CI run 50457850889 | 40 s |
| Scenario 10 | PASS | 3,000 candidates, 3 shifts | 42 | 282b37a | CI run 50457850889 | 56 s |
| Scenario 10 | **FAIL** | 3,000 | 42 | 6081218 | CI run 50460235042 | a real bug: status called a normalisation of 1,045 sheets current after the rest were scored; fixed in ba4badc (current = same input hash) |
| Demo data | **FAIL** | 3,000 | 42 | 6081218 | CI run 50460235042 | the hub simulator gave up on one network error ("fetch failed"); it now resends (ba4badc) |
| Deploy check | **FAIL** | | | 6081218 | CI run 50460235042 | cause not visible: its annotation was empty (fallback added in ba4badc) |
| **All five, one commit** | **PASS**: 1, 2 (900,000, 1,750 s, admit cards received all 900,000 seats), 4 (20,000 cards, 179 a second), 7, 10; demo data, web, deploy check | as above | 42 | b0b91fa (tag `v1-minimum`) | CI run 50465602511 | |
| Deploy check | PASS: `deploy-local.sh` from a clean clone, APP_ENV=demo, public trycloudflare URL served the app and the demo candidate's card | 9,000 demo candidates | 42 | b0b91fa | CI run 50465602511 | |
| Tag push re-run | **FAIL** in demo data only (`ECONNRESET` between the runner and a service); unit, scenarios 1, 2, 4, 7, 10 and deploy-check PASS | as above | 42 | b0b91fa | CI run 50470006059 | keep-alive race; servers now keep idle sockets 65 s (next commit) |
| Local: unit tests | PASS (15/15) | | | f142358 + local fixes | owner's machine, Docker 29.4.3, 3.5 GB VM | 39 s |
| Local: scenario 1 | PASS | 20 | 42 | same | owner's machine | 57 s |
| Local: scenario 4 | PASS | 2,000 cards, worker killed; 14 cards a second | 42 | same | owner's machine | 172 s |
| Local: scenario 7 | FAIL at 2,000 (runner's call to the hub simulator exceeded 5 min; uploads under 1 a second); PASS at 400 | 400 | 42 | same | owner's machine | 733 s |
| Local: scenario 10 | PASS: 79 sheets changed, oracle 79; questions 12, 48, 89, 121 shown | 300 | 42 | 8dafcbc | owner's machine | 508 s |
| Local: scenario 2 | PASS: identical hashes; admit cards received all 10,000 seats | 10,000 | 42 | 8dafcbc | owner's machine | 64 s |
| Scenarios 11, 12 | **FAIL** | 3,000 | 42 | e9f0edc | CI run 50486456560 | the crash and down switches did not kill (PID 1); fixed in eb647ad |
| Scenario 10 | **FAIL** (invariant 6: results read model had 1 publication, scoring 2) | 3,000 | 42 | e9f0edc, eb647ad | CI runs 50486456560, 50488720916 | invariants were read before the read model caught up; the runner now waits for the platform to settle first (8086037) |
| Deploy check | **FAIL** | | | e9f0edc, eb647ad | CI runs 50486456560, 50488720916 | results refused to start in demo: the deploy script did not generate the new database passwords; fixed in 8086037 |
| Scenarios 1, 4, 7, 11, 12, 13, 16; demo data; unit | PASS | as in the rows above; 13 at 20,000 | 42 | eb647ad | CI run 50488720916 | 4: 118 s for 20,000 cards with a real kill |
| Local: scenario 16 | PASS | 300 sheets | 42 | e9f0edc | owner's machine | 404 s |
| **All scenarios, one commit** | **PASS**: 1, 2 (900,000), 3 (30,000), 4 (20,000 cards, 155 s, real kill: starts 2 -> 3), 5 (10,000), 7, 9 (12,000), 10, 11, 12, 13 (20,000), 16, 19; k6; demo data; deploy check | as listed | 42 | 6ebc00f (tag `v2-strong`) | CI run 50502349210 | scenario 9 708 s, 3 441 s, 19 176 s |
| Scenario 9 | **FAIL** three times: checked after only 20 of 3,537 refund calls | 12,000 | 42 | 8b927e9, 2ee2b34, 8fdaadd | CI runs 50497335578, 50498802400, 50500793308 | passed in run 50497153594 (e80fd5d) before and in 50502349210 after; cause not found, see Known bugs |
| Scenario 9 | **FAIL** | 12,000 | 42 | 49fd79c | CI run 50494910996 | a real bug: one slow refund held up the others in its message until dead-lettered (fixed in 49fd79c for later runs); found first at 400 on the owner's machine |
| Scenario 12 | **FAIL** (2 of 20 "wrong") | 3,000 | 42 | 49fd79c to 2ee2b34 | CI runs 50494910996, 50497153594 | a test bug: exact comparison of c / 100 * 100 with c; fixed in 8fdaadd |
| Scenario 11 | **FAIL** on "same normalisation versions" (v1->v2 vs v2->v3) | 3,000 | 42 | 57fed24 | CI run 50491036710 | scores, marks and merit hash identical; the check now compares normalisation content (49fd79c) |
| Local: scenario 9 | FAIL (4 of 130 refunds done, 10 dead letters), then PASS after the fix | 400 | 42 | 8086037, then 49fd79c | owner's machine | 617 s, 570 s |
| Local test-first: scenario 5 | FAIL as expected: no reissued card | 300 | 42 | image before 8086037 | owner's machine | 642 s |
| Local test-first: scenario 3 | FAIL as expected: `POST /admin/centres/1/cancel` 404 (not built) | 300 | 42 | image before 8086037 | owner's machine | 53 s |
| Test-first run | scenarios 4, 7, 10 FAIL as expected | | 42 | c43668d | CI run 50457635036 | the services did not exist yet; the runner timed out waiting for them |
| Scenario 18 | PASS | 3,000 | 42 | 28b707b | CI run 50518348815 | 123 s |
| Scenario 15 (test first) | **FAIL** as expected: 412 of 412 offline sheets scored before attendance; publication 201 | 3,000 | 42 | 51f2623 | CI run 50518720615 | 83 s |
| Scenarios 18, 15, 17 | PASS | 3,000; 3,000; 2,000 | 42 | 7c715fd | CI run 50519521131 | 91 s, 61 s, 60 s |
| Quick job (1, 4, 7, 10, 12, 11, 16, 13, 9, 3, 5, demo data, k6) with the new settle check | PASS; scenario 9: 4 of 841 readings would have looked idle under the old check (up to 42 messages in flight) | as in earlier rows | 42 | 85b6151 | CI run 50517419408 | scenario 9 727 s |
| Unit + property tests | PASS (17/17; new: sheet.read v1 and v2 give the same sheet, a newer version is refused) | | fast-check | 7c715fd | owner's machine and CI | 6 s |

Scenario 2 measured figures (CI runner, `ubuntu-latest`). At 282b37a, with the new seat events: seeding 844 s, publish run 37 s (including writing 900 `seats.allocated` events), verify run 32 s, identical hashes. At 0c9c23c: seeding 1,582 s, publish 29 s, verify 29 s. Seeding time varies between runners.

Memory (`docker stats`, 282b37a, 19 containers): about 990 MiB after the quick scenarios (RabbitMQ 169, Postgres 148, MinIO 86, Redis 4, each Node process 20 to 53 MiB); about 1,010 MiB after the 9-lakh scenario (Postgres 241, RabbitMQ 179, MinIO 52, each Node process 21 to 42 MiB).

## Decisions (owner's answers, 19 Dec)

1. **Deadline:** proceed on 20 Dec. The owner confirms it with the company.
2. **Docker:** build lean for the 3.6 GB host. Every container has a memory limit, Postgres pools are small, compose profiles run one module, the committed `.env` makes plain `up` start everything, and the 9-lakh allocation is streamed. GitHub Actions is the grader of record. Record the measured minimum memory in the README.
3. **Deployment:** no cloud server. The owner's local machine serves the platform, set up by a single script, so a server can be added later without code changes.
4. **Scale:** scenario 2 runs at 9 lakh in CI. Elsewhere, use the brief's sizes where CI can handle them: 900 candidates in scenario 3, 3,000 unreadable sheets in scenario 8, 12,000 objections in scenario 9. At reduced scale, use fewer centres of realistic size. Record the scale every time.
5. **Plan section 4 accepted.** SMS and WhatsApp rates, receipt windows and the channel split are configuration, not code. The WhatsApp rate is labelled as our assumption.
6. **Dependencies approved**, plus one small image library for answer sheets.
7. **Secrets:**
   - Demo password per role, published.
   - Signing keys come from the environment, and services refuse dev-only keys outside local and CI (done).
   - Each department gets its own webhook key.
   - Clock, kills and faults are reviewer-only on the live site, with a one-click demo reset.
8. The root `PLAN.md` stays local and ignored.

Build decisions are recorded in `docs/solution.md` section 2 (items 11 and 13 to 27) and `docs/build/PLAN.md` "Changes to this plan".

## Known bugs and limitations

- **Found and fixed (cd4a1d1): a read sheet could be left unscored for ever.** Since scenario 15 a sheet is scored only when its candidate is present. The sheet handler and the attendance handler both took the per-shift lock shared, so a sheet and its attendance processed at the same moment each missed the other; the sheet stayed read but unscored and normalisation waited for ever. Seen as 1 unscored sheet in scenario 16 and timeouts in scenarios 10, 14, 15 and 8 (CI runs 50520407240, 50520947328, 50521320855), passing in other runs. Attendance now takes the lock exclusively. Not yet proven by CI at the time of writing.
- **Scenario 14, first CI run (b18a401, run 50520407240):** the test moved the clock a day, the reviewer's 8-hour token expired and the invariant checks got 401. Fixed in the runner (22131ee): log in again after the day.

- **Test-first, Phase 2:** the scenario tests were committed and run before the services (c43668d, run 50457635036), and failed. The failure was "the service is not running", because the services were written in the same session before that run: a weaker "right reason" than a failing assertion. For M1 and M2 it was not followed at all.
- **Scenario 4 ran at 20,000 cards, not 9 lakh.** The 9-lakh card run has not been measured.
- **Seat events at 9 lakh:** scenario 2 at 282b37a published with the 900 seat events (publish 37 s, no dead letters). From 0935995 it also checks that admit cards holds all 9 lakh seats.
- The nearest-district fallback path is not exercised at 9 lakh (0 fallbacks).
- Applicants whose fee settles after the published run have no seat yet (`eligibleSinceRun`). To be handled with centre moves in M7.
- The gateway and hub simulators keep their state in memory; a restart loses it.
- Tokens use one shared HMAC key across services (including service-to-service tokens). Asymmetric signing was deferred.
- All services use the same MinIO login; buckets are separate per service, but MinIO does not enforce that one service cannot read another's bucket.
- Scoring knows only sheets scanning has announced. Since scenario 15 a sheet waits for its candidate's attendance, but a present candidate whose sheet a hub never uploaded is still not noticed (attendance says present, no sheet arrives): not checked.
- **Flaky until proven otherwise:** `ECONNRESET` / `fetch failed` between Node clients and servers (keep-alive race) failed the demo-data step twice in CI (runs 50460235042, 50470006059). Fixed by raising the servers' keep-alive timeout to 65 s; not yet proven by repeated runs.
- A `deadlock detected` was seen once in scan-worker (CI run 50470006059); the message was retried and processed. Not yet investigated.
- Bulk seeding at 9 lakh takes 13 to 26 minutes in CI, because the challan import settles one applicant at a time.

- **Scenario 9 settle problem, 19 Dec evening:** the likely causes were found and fixed in 85b6151 and 3921c62: `waitSettled` read RabbitMQ management statistics, which are sampled and lag (zeros while messages were ready), and it silently skipped a service whose `/health` took more than 3 s, hiding its outbox; normalisation runs on timers outside any message. `waitSettled` now reads ready counts over AMQP (`checkQueue`), counts messages held by consumers (each consumer marks itself busy in Redis), counts a silent service as busy, and needs 7 calm readings in a row. Scenario 9 now prints a PASS/FAIL line "looked settled only once every upheld objection was refunded" with how often the old reading would have said idle. **Evidence (CI run 50517419408, 85b6151, scale 12,000, seed 42): PASS, 3,537 of 3,537 refunds done at "settled"; of 841 settle readings, 4 had broker statistics and outboxes at 0 while up to 42 messages were ready or held by consumers.** Those are the readings on which the old check could have returned early, so stale broker statistics are the measured cause. Every quick scenario (1, 4, 7, 10, 12, 11, 16, 13, 9, 3, 5; demo data; k6) passed in that run.
- **Scenario 9 at 12,000 checked too early in 3 CI runs** (only 20 refund calls made when the platform looked settled). It passed before and after. The cause is not found: `waitSettled` should have seen the unacknowledged refund messages. 2ee2b34 made "settled" stricter (2.8 s quiet, broker statistics every second) and 6ebc00f makes scenario 9 wait for its own end state and log the gap; the log line is not in the CI annotations, so whether the gap still happens is unknown. If `waitSettled` can return early, other scenarios' invariant checks could also run early. Since then, six CI runs in a row passed all four jobs (a68c41a, 7c52663, 6ebc00f twice, eba956f, c3ba12f: runs 50501032991 to 50508066734); a68c41a passed scenario 9 without the extra wait, so the stricter settle check (2ee2b34) may have been the fix, but that is not proven.
- The scanning reset can hit a Postgres deadlock while the scan-worker is still busy (seen once, on the owner's machine); repeating the reset works.
- Scenario 13 is proven at 20,000 recipients, not 9 lakh.
- `seed-demo` gives up after its settle limit on a slow machine instead of waiting on; on the owner's machine its last step was done by hand (see Blocked).

## Local machine (measured 19 Dec)

Docker Desktop 29.4.3 on the owner's machine (7.4 GB RAM, 3.5 GB for Docker, about 1 GB free while running) runs the whole platform, but 10 to 100 times slower than CI: admit cards at 14 a second (CI 179), sheet uploads under 1 a second (CI about 60). The first Postgres start took about 8 minutes. The earlier "engine dies during image pulls" was compose building the same image 16 times in parallel (fixed in b0b91fa: one build, 60 to 190 s). Full-scale scenarios therefore run in CI; the machine runs them at small scale (all five pass locally at those scales). Background shells waiting on long runs were stopped twice by Claude Code for low host memory; run long local scenarios as detached named containers (`docker compose run -d --name x runner ...`, then `docker wait x; docker logs x`).

## Blocked

- **Public URL (done, not blocked):** now https://marked-funny-bomb-treatments.trycloudflare.com (restarted 19 Dec about 23:58 IST at 6c2c754 after Docker Desktop had stopped; checked through the URL: candidate login, card, provisional result, selection status). Earlier https://sku-highlighted-graham-entertaining.trycloudflare.com, started by `scripts/deploy-local.sh` on the owner's machine (19 Dec, 20:15 IST, commit 8b927e9). Checked through the public URL at 22:23 IST: the demo candidate logs in, sees a ready admit card and the provisional result with its trace. Demo data there is 1,500 candidates. Getting there took four tries, each a real problem on a slow machine: RabbitMQ could not read its new cookie on a fresh volume (a rerun worked); fetch's fixed 5-minute header timeout cut a hub upload and a reset short (fixed in a68c41a and 7c52663); the scanning reset deadlocked with stray uploads (fixed in c3ba12f; worked around by restarting hub-sim); and the last step of `seed-demo` (wait for settle, then schedule the result) timed out while sheets were read at about one a second, so the provisional result was scheduled by hand with the same API call. The URL changes on every tunnel restart and is up only while the machine runs.
