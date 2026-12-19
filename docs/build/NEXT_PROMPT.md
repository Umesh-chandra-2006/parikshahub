# Prompt for the next session

Paste everything below the line into a new Claude Code session opened in the repository folder (`D:\pariskahub`).

---

Continue building ParikshaHub, my take-home assessment, in this repository. The assessment brief PDF is in the repo folder but not committed. It is the source of truth, and wins over the plan wherever they conflict. My answers to the setup questions are already recorded in `docs/build/PROGRESS.md` under "Decisions". Do not ask them again.

**Deadline:** feature freeze Sunday 20 Dec 2026, 12:30 pm IST; submission by 4:00 pm IST. Check the time (IST) at the start of each module and apply the "If it slips" rules in `docs/build/PLAN.md`. Documents and deployment are never given up for features. After 11:30 am IST on 20 Dec, start no new scenario: finish, document and submit.

**1. Read first.** Read `CLAUDE.md`, everything in `docs/build/`, `docs/solution.md`, `docs/operations.md` and `git log --oneline`.

**2. Verify, don't trust.** Phase 3 is done (tag `v2-strong` on 6ebc00f). Phase 4 so far: the audit service and scenarios 18 (3,000), 15 (3,000) and 17 (2,000) PASS in CI run 50519521131 (7c715fd), job `scenarios-m8`; scenario 14 was pushed in b18a401 and its CI result was pending at the last checkpoint. `waitSettled` was rewritten for the scenario 9 problem (85b6151, 3921c62: AMQP ready counts, consumer busy marks in Redis, a silent service counts as busy); scenario 9 now prints whether the platform looked settled before every refund was done, but that quick-job result was not yet read. Check the latest runs on `main`: all four jobs plus `scenarios-m8`. Read job IDs from `https://api.github.com/repos/Umesh-chandra-2006/parikshahub/actions/runs/<run id>/jobs` and each step's PASS/FAIL summary from `https://api.github.com/repos/Umesh-chandra-2006/parikshahub/check-runs/<job id>/annotations` (60 unauthenticated calls an hour; annotations appear when a job finishes). Record scenario 9's settle line and every earlier scenario's result in PROGRESS.md; anything failing is fixed before new work.
The demo site runs on this machine through `scripts/deploy-local.sh` with 1,500 candidates (URL in the README; it changes whenever the tunnel restarts). Restart it with `DEMO_SCALE=1500 bash scripts/deploy-local.sh` (the script now also makes every database login match `.env.deploy`, so the new audit database works on the old volume), then update the README with the new URL. Local Docker is slow: stop the demo (`bash scripts/deploy-local.sh --stop`) before running local tests, run small scales as detached named containers, and leave full scales to CI.

**3. Finish Phase 4** (M8; tag `v3-outstanding` only when every scenario passes) **without asking me any questions**, under the rules in `CLAUDE.md`, in this order, as far as time allows:
- Scenario **14** green in CI (fix what it finds), then **8** (3,000 unreadable sheets; others scored; publication blocked until review is done) and **6** (thousands of status checks mid-run; no errors; progress shown).
- For each scenario: write the test first and confirm it fails for the right reason. Build until it passes. Re-run it with every earlier scenario, checking all 10 invariants. Commit in small steps, push and check GitHub Actions. Then CHECKPOINT.
- Owed for M8: README (audit service on port 8089, scan-worker-v2, departments D01 to D04, new scenarios), `docs/openapi.yaml` (audit endpoints, merit rebuild, results `?source=audit`, `/hub/attendance`, flagged sheets, posts, selections, normalisation verify and recompute, fault switches), `docs/events.md` (`attendance.recorded` v1, `sheet.read` v2, `selections.published`, `normalisation.recompute.requested`, the audit queue, the deferral rule), `docs/solution.md` decisions for audit, attendance, event versions, selections and the settle fix.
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
