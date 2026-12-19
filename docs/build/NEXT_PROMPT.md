# Prompt for the next session

Paste everything below the line into a new Claude Code session opened in the repository folder (`D:\pariskahub`).

---

Continue building ParikshaHub, my take-home assessment, in this repository. The assessment brief PDF is in the repo folder but not committed. It is the source of truth, and wins over the plan wherever they conflict. My answers to the setup questions are already recorded in `docs/build/PROGRESS.md` under "Decisions". Do not ask them again.

**Deadline:** feature freeze Sunday 20 Dec 2026, 12:30 pm IST; submission by 4:00 pm IST. Check the time (IST) at the start of each module and apply the "If it slips" rules in `docs/build/PLAN.md`. Documents and deployment are never given up for features.

**1. Read first.** Read `CLAUDE.md`, everything in `docs/build/`, `docs/solution.md` and `git log --oneline`.

**2. Verify, don't trust.** Tag `v1-minimum` (b0b91fa) passed scenarios 1, 2 (9 lakh), 4, 7 and 10, demo data, the web check and the deploy check in CI run 50465602511. Check that the latest GitHub Actions run on `main` still passes all four jobs (unit; quick scenarios with demo data and web; scenario 2 at 9 lakh; deploy-check). Read job IDs from `https://api.github.com/repos/Umesh-chandra-2006/parikshahub/actions/runs/<run id>/jobs` and each step's PASS/FAIL summary from `https://api.github.com/repos/Umesh-chandra-2006/parikshahub/check-runs/<job id>/annotations` (unauthenticated limit: 60 calls an hour, so poll sparingly). In particular, confirm that commit 5e77ffa (servers keep idle connections 65 s) stopped the intermittent `ECONNRESET` / `fetch failed` that failed the demo-data step in CI runs 50460235042 and 50470006059; if it recurs, investigate it before Phase 3. If anything recorded as passing now fails, fix it first. Local Docker works on this machine but is slow (see PROGRESS.md "Local machine"): start Docker Desktop if needed, run small scales locally as detached named containers, and leave full scales to CI.

**3. Build Phase 3** (M6, M7; tag `v2-strong`) **without asking me any questions**, under the rules in `CLAUDE.md`, in this order:
- **M6 results read model:** a `results` service and projector that build result lookups, admit card status and QR checks from events (`cards.issued`, `cards.superseded`, `normalisation.computed`, `result.publication.scheduled` and what they need), rebuildable from history, and still answering when scoring and admit-cards are stopped. Scenarios **12** (results go live at the announced minute for everyone; lookups keep working with scoring stopped), **11** (scoring worker crashes halfway through re-scoring; scores match a clean run exactly; use the existing crash switch on `scoring-worker`) and **16** (a corrupt sheet image does not block the queue; an alert is raised; the hub simulator already sends corrupt images with `corrupt: true`).
- **M7 notifications and objections:** a `notifications` service with SMS, WhatsApp and department-webhook workers, and SMS, WhatsApp and department simulators with fault switches; objections with the 100-per-question fee and exactly-once refund in payments. Scenarios **13** (9 lakh SMS through a 100-a-second vendor that silently drops 2%; the unreached are found and reached on WhatsApp; no duplicates on a channel; rates and windows are configuration), **9** (12,000 objections; upheld ones refunded exactly once, with refund calls repeated), **3** (a centre with 900 candidates cancels; only they move; their cards are reissued through the urgent queue; old cards invalid; each notified once) and **5** (a photo change reissues only that card, ahead of the bulk run; `candidate.photo.changed` already exists without a consumer).
- **Random sequences:** fast-check sequences of allocate, cancel centre, move, upload, re-upload, crash and re-score against the running system, checking invariants 2 to 4 after each step.
- Also in Phase 3: run `scripts/deploy-local.sh` on this machine (proven in CI) and record the public URL in the README; write `docs/operations.md` with measured numbers only (admit card release and result day), and the scaled-down load test of result lookups (k6) if time allows.
- For each module: write the scenario test first and confirm it fails for the right reason. Build until it passes. Re-run it with every earlier scenario, checking all 10 invariants. Commit in small steps, push and check GitHub Actions. Update the README, `docs/openapi.yaml` and `docs/events.md`. Then CHECKPOINT.

**Rules:**
- **Checkpoints:** after every module and every newly passing scenario, update, commit and push `CLAUDE.md`, `docs/build/PLAN.md`, `docs/build/TASKS.md`, `docs/build/PROGRESS.md` and this file (`docs/build/NEXT_PROMPT.md`). I may be cut off by a usage limit without warning.
- **Unclear decision:** take the safer option, record it in `docs/solution.md`, and continue.
- **Missing access:** build around it, list it under "Blocked" in PROGRESS.md, and continue.
- **Stuck for 30 minutes on one problem:** record it, leave its test failing, and move to work that does not depend on it.
- **Never:** spend money, delete data outside this project, or weaken security.
- **Tests:** never weaken, skip, hard-code or fake a test, and report a failure as a failure. Faults are real. An invariant with nothing to check prints N/A, never PASS.
- **Architecture:** no service reads another service's database. State and its event are saved in one transaction through the outbox, and consumers are idempotent. Business logic uses the controllable clock, never `Date.now()`.
- **Documents:** measured numbers only, with the scale used.
- **The repo:** main must always run. The repo is public: no secrets, no personal data, never commit the PDF.

**4. End of session.** Stop when Phase 3 is complete, or earlier on a usage-limit warning or a nearly full context. Do not start Phase 4. Leave the code runnable, do a final CHECKPOINT, then send me:
1. Done this session.
2. Tests run: a table of scenario, PASS/FAIL, scale and seed.
3. What is actually complete (proven by a passing test) versus only written.
4. What is not done, failing or blocked, with reasons.
5. Next steps, in order.
6. Five questions a reviewer may ask about this session's code, with answers.
7. The full text of `docs/build/NEXT_PROMPT.md`, updated, in a code block.
