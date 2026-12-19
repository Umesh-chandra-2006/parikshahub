# Progress

## What works (proven by a passing test)

- **Clean clone to running platform with one command**, in GitHub Actions: Postgres (one database and role per service), Redis, RabbitMQ, MinIO, 3 services, 2 workers and the gateway simulator. `docker compose up -d --wait` took 18 s after the image build.
- **Scenario 1 (payments): PASS.** The gateway times out on order creation and on payment, then sends the success callback twice, one of them an hour later on the platform clock. Result: one gateway charge, one order, one ledger entry and one `fee.settled` event per applicant. This was tested with both true duplicates (same callback ID) and distinct callback IDs.
- **Scenario 2 (allocation): PASS at 9 lakh.** No overfill, every ground-floor and scribe need met, and the verify run gives an identical input hash and output hash.
- **Invariants 1, 2, 3 and 10** pass after each scenario. Invariants 4 to 9 report N/A because their modules are not built yet.
- **Unit and property tests (8):** allocation rules on a seeded world, determinism, first preferences before second, 200 random small worlds (fast-check), no `Date.now()` in business code, no service importing another, envelope check, webhook signatures.

## Test results

| Test | Result | Scale | Seed | Commit | Where | Time |
|---|---|---|---|---|---|---|
| Unit + property tests | PASS (8/8) | n/a | fast-check random | 5788f53 | CI, inside the image | 2 s |
| Scenario 1 | PASS | 20 applicants paying at once | 42 | 5788f53 | CI run 50453040030 | 9 s |
| Scenario 2 | PASS | 900,000 applicants, 450 centres, 30 districts | 42 | 5788f53 | CI run 50453040030 | 859 s total |

Scenario 2 measured figures (CI runner, `ubuntu-latest`):
- **Seeding** 9 lakh applicants through the public bulk APIs took 804 s. 89,992 had the fee waived and 810,008 paid by challan.
- **Publish run:** 20 s. Placed 900,000, unplaced 0, nearest-district fallbacks 0.
- **Verify run:** 19 s, with an identical output hash `a0823d26…b541be`.
- **Memory** after the run, from `docker stats`: postgres 173 MiB, rabbitmq 161 MiB, minio 62 MiB, each Node service 29 to 34 MiB, allocation-worker 22 MiB (idle after its runs), redis 4 MiB. Total about 580 MiB at rest. The peak during the run was not measured.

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

Build decisions made this session are recorded in `docs/solution.md` section 2 (items 11, 13, 14 and 15) and `docs/build/PLAN.md` "Changes to this plan".

## Known bugs and limitations

- **Test-first was not followed for M1 and M2.** The scenario tests were written alongside the code, not before it, because no Docker was available to show them failing first. They have since passed in CI, but "fails for the right reason first" was not demonstrated.
- **The nearest-district fallback path is not exercised at 9 lakh.** The seeded demand matches capacity, so there were 0 fallbacks. The second-preference path is covered by a unit test; the fallback path is covered only by the random property test.
- Applicants whose fee settles after the published run have no seat yet. They show as `eligibleSinceRun` in the invariant output. To be handled with centre moves in M7.
- The gateway simulator keeps its state in memory, so a restart loses its record of charges.
- Tokens use one shared HMAC key across services. Asymmetric signing was deferred.
- Bulk seeding at 9 lakh takes about 13 minutes, because the challan import settles one applicant at a time.

## Blocked

- **Local Docker on the owner's machine:** Docker Desktop's engine stopped three times during image pulls ("unexpected EOF", then the engine pipe disappears). Docker Hub was also slow (TLS time-outs). Work continues through GitHub Actions. Nothing has been run on the local machine.
- **The `minio/minio` image is no longer on Docker Hub** (every tag returns 404). This was resolved by using Chainguard's MinIO pinned by digest. Not blocked any more.
- **Public URL:** not set up yet (Phase 2). It needs the owner's machine with working Docker plus a tunnel.
