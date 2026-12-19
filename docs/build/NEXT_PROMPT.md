# Prompt for the next session

Paste everything below the line into a new Claude Code session opened in the repository folder (`D:\pariskahub`).

---

Continue building ParikshaHub, my take-home assessment, in this repository. The assessment brief PDF is in the repo folder but not committed. It is the source of truth, and wins over the plan wherever they conflict. My answers to the setup questions are already recorded in `docs/build/PROGRESS.md` under "Decisions". Do not ask them again.

**Deadline:** feature freeze Sunday 20 Dec 2026, 12:30 pm IST; submission by 4:00 pm IST. Check the time (IST) at the start of each module and apply the "If it slips" rules in `docs/build/PLAN.md`. Documents and deployment are never given up for features. After 11:30 am IST on 20 Dec, start no new scenario: finish, document and submit.

**1. Read first.** Read `CLAUDE.md`, everything in `docs/build/`, `docs/solution.md`, `docs/operations.md` and `git log --oneline`.

**2. Verify, don't trust.** Phase 3 (M6, M7) is built. Check the latest GitHub Actions run on `main` (four jobs: unit; quick scenarios; scenario 2 at 9 lakh; deploy-check). The quick job runs demo data, the k6 load test of result lookups, and scenarios 1, 4, 7, 10, 12, 11, 16, 13 (20,000), 9 (12,000), 3 (30,000), 5 (10,000) and 19 (random sequences). Read job IDs from `https://api.github.com/repos/Umesh-chandra-2006/parikshahub/actions/runs/<run id>/jobs` and each step's PASS/FAIL summary from `https://api.github.com/repos/Umesh-chandra-2006/parikshahub/check-runs/<job id>/annotations` (60 unauthenticated calls an hour; annotations appear when a job finishes). PROGRESS.md "Test results" says which commit last proved each scenario. In particular:
- Scenario 9 at 12,000 and scenario 12 failed in CI run 50494910996 for runner reasons, fixed in 8b927e9 (one world per seed) and 2ee2b34 (settled = 2.8 s quiet; RabbitMQ statistics every second). Confirm they pass now; if either still fails, fix it before Phase 4.
- The k6 step (added in e80fd5d, image `grafana/k6:0.57.0`) has never run before; check it passed and record its numbers in `docs/operations.md`.
- If every Strong scenario (3, 5, 9, 11, 12, 13, 16) and scenario 19 pass in one CI run, tag that commit `v2-strong` and push the tag. Not before.
The demo site runs on this machine through `scripts/deploy-local.sh` (URL in the README; it changes whenever the tunnel restarts). Run `bash scripts/deploy-local.sh` again to restart it and update the README with the new URL. Local Docker is slow: run small scales locally as detached named containers and leave full scales to CI. Stop the demo with `bash scripts/deploy-local.sh --stop` before running local tests, because it uses the same containers.

**3. Build Phase 4** (M8; tag `v3-outstanding`) **without asking me any questions**, under the rules in `CLAUDE.md`, in this order, as far as time allows:
- **Audit service:** an append-only copy of every event (its own database), a trace lookup by `traceId` across services, and replay of history.
- Scenarios **18** (merit list deleted; rebuilt from history, hash equals the published one), **15** (attendance late and out of order; an absent candidate's sheet is flagged, not scored), **17** (old and new event versions together; both consumers correct), **14** (wrong normalisation and one department down; revision 2 published with a reason; the department catches up), then **8** (3,000 unreadable sheets; others scored; publication blocked until review is done) and **6** (thousands of status checks mid-run; no errors; progress shown).
- For each scenario: write the test first and confirm it fails for the right reason. Build until it passes. Re-run it with every earlier scenario, checking all 10 invariants. Commit in small steps, push and check GitHub Actions. Update the README, `docs/openapi.yaml` and `docs/events.md`. Then CHECKPOINT.
- Phase 5 work that must happen whatever else slips: final `docs/solution.md` (scenario results table with commit, scale, seed), `docs/operations.md`, a fresh-clone check, and the live URL.

**Rules:**
- **Checkpoints:** after every module and every newly passing scenario, update, commit and push `CLAUDE.md`, `docs/build/PLAN.md`, `docs/build/TASKS.md`, `docs/build/PROGRESS.md` and this file (`docs/build/NEXT_PROMPT.md`). I may be cut off by a usage limit without warning.
- **Unclear decision:** take the safer option, record it in `docs/solution.md`, and continue.
- **Missing access:** build around it, list it under "Blocked" in PROGRESS.md, and continue.
- **Stuck for 30 minutes on one problem:** record it, leave its test failing, and move to work that does not depend on it.
- **Never:** spend money, delete data outside this project, or weaken security.
- **Tests:** never weaken, skip, hard-code or fake a test, and report a failure as a failure. Faults are real, and a kill is proven by the boot counter. An invariant with nothing to check prints N/A, never PASS.
- **Architecture:** no service reads another service's database. State and its event are saved in one transaction through the outbox, and consumers are idempotent. Business logic uses the controllable clock, never `Date.now()`.
- **Documents:** measured numbers only, with the scale used.
- **The repo:** main must always run. The repo is public: no secrets, no personal data, never commit the PDF.

**4. End of session.** Stop when Phase 4 is complete, at the 12:30 pm IST freeze, or earlier on a usage-limit warning or a nearly full context. Leave the code runnable, do a final CHECKPOINT, then send me:
1. Done this session.
2. Tests run: a table of scenario, PASS/FAIL, scale and seed.
3. What is actually complete (proven by a passing test) versus only written.
4. What is not done, failing or blocked, with reasons.
5. Next steps, in order.
6. Five questions a reviewer may ask about this session's code, with answers.
7. The full text of `docs/build/NEXT_PROMPT.md`, updated, in a code block.
