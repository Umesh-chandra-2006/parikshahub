# Prompt for the next session

Paste everything below the line into a new Claude Code session opened in the repository folder (`D:\pariskahub`).

---

Continue building ParikshaHub, my take-home assessment, in this repository. The assessment brief PDF is in the repo folder but not committed. It is the source of truth, and wins over the plan wherever they conflict. My answers to the setup questions are already recorded in `docs/build/PROGRESS.md` under "Decisions". Do not ask them again.

**Deadline:** feature freeze Sunday 20 Dec 2026, 12:30 pm IST; submission by 4:00 pm IST. Check the time (IST) at the start of each module and apply the "If it slips" rules in `docs/build/PLAN.md`. Documents and deployment are never given up for features. After 11:30 am IST on 20 Dec, start no new scenario: finish, document and submit.

**1. Read first.** Read `CLAUDE.md`, everything in `docs/build/`, `docs/solution.md`, `docs/operations.md` and `git log --oneline`.

**2. Verify, don't trust.** Phase 3 is done (tag `v2-strong` on 6ebc00f). Phase 4 (M8) is built: the audit service and all of scenarios 18, 15, 17, 14, 8 and 6, each of which has passed in CI (see PROGRESS.md "What works" for runs, scales and seeds). They have not yet all passed **in one run on one commit**, which the tag needs. Fixed after their passing runs: a race that left a sheet unscored (cd4a1d1), review leases on a stale clock (f372bbc), scenario 8 reading progress out of order (bc08975). Open: in one run 1 of 2,000 candidates in scenario 6 saw their place in the card queue rise once (the check now prints the rise). Check the latest runs on `main` (the jobs `unit`, `scenarios`, `scenarios-m8`, `scenario-2-full`, `deploy-check`). Read job IDs from `https://api.github.com/repos/Umesh-chandra-2006/parikshahub/actions/runs/<run id>/jobs` and each step's summary from `https://api.github.com/repos/Umesh-chandra-2006/parikshahub/check-runs/<job id>/annotations` (60 unauthenticated calls an hour; annotations appear when a job finishes and start with every FAIL line). Document-only pushes do not start CI.
The demo site runs on this machine through `scripts/deploy-local.sh` with 1,500 candidates (URL in the README; it changes whenever the tunnel restarts; Docker Desktop must be running). Restart it with `DEMO_SCALE=1500 bash scripts/deploy-local.sh`, then update the README with the new URL. Local Docker is slow: stop the demo (`bash scripts/deploy-local.sh --stop`) before running local tests, run small scales as detached named containers, and leave full scales to CI.

**3. Finish** **without asking me any questions**, under the rules in `CLAUDE.md`:
- Get one commit where every job passes; then tag `v3-outstanding` on it and record the run in PROGRESS.md and `docs/solution.md` section 6. If a scenario fails, fix the cause (never the test's expectation), and say so.
- Find why a place in the card queue rose once (scenario 6), if the new detail shows it.
- Phase 5 work that must happen whatever else slips: final `docs/solution.md` (scenario results table with commit, scale, seed), `docs/operations.md` (add the review queue, attendance, corrections and department webhooks, with measured numbers), a fresh-clone check, and the live URL.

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
