# Prompt for the next session

Paste everything below the line into a new Claude Code session opened in the repository folder (`D:\pariskahub`).

---

Continue building ParikshaHub, my take-home assessment, in this repository. The assessment brief PDF is in the repo folder but not committed. It is the source of truth, and wins over the plan wherever they conflict. My answers to the setup questions are already recorded in `docs/build/PROGRESS.md` under "Decisions". Do not ask them again.

**Deadline:** feature freeze Sunday 20 Dec 2026, 12:30 pm IST; submission by 4:00 pm IST. Features are frozen already: Phase 5 checks were done on 20 Dec at about 04:00 IST, and a pre-submission check (CI, live URL, documents) at about 09:00 IST. Check the time (IST) first. Documents and deployment are never given up for features.

**1. Read first.** Read `CLAUDE.md`, everything in `docs/build/`, `docs/solution.md`, `docs/operations.md` and `git log --oneline`.

**2. Verify, don't trust.** Phases 4 and 5 are done: tag `v3-outstanding` on bc08975, where CI run 50533467484 passed every scenario (1 to 19) and all five jobs (`unit`, `scenarios`, `scenarios-m8`, `scenario-2-full`, `deploy-check`). Check the latest run on `main` still passes. Read job IDs from `https://api.github.com/repos/Umesh-chandra-2006/parikshahub/actions/runs/<run id>/jobs` and each step's summary from `https://api.github.com/repos/Umesh-chandra-2006/parikshahub/check-runs/<job id>/annotations` (60 unauthenticated calls an hour; annotations appear when a job finishes and start with every FAIL line). Document-only pushes do not start CI. After the tag, two front-end commits passed every scenario again: CI runs 50577783296 (179b0ca) and 50578636107 (801b810), the latest run on `main`; the live site serves 801b810's front end.
The demo site runs on this machine through `scripts/deploy-local.sh` with 1,500 candidates (URL in the README; it changes whenever the tunnel restarts; Docker Desktop must be running). Restart it with `DEMO_SCALE=1500 bash scripts/deploy-local.sh`, then update the README with the new URL.

**3. Before submission only** (features are frozen; start no new scenario), **without asking me any questions**:
- Check the live URL answers (demo candidate login, card, result) shortly before 4:00 pm IST; restart it if not, and update the README with the new URL and time.
- If I have added the video link to the README, check that it is there; otherwise leave it to me.
- The live site's audit service holds no events until the demo data is reloaded, and recording the video's live scenario wipes the demo data: if the demo candidate's card or result is missing, run `DEMO_SCALE=1500 DEMO_RESET=1 bash scripts/deploy-local.sh` (keeps the tunnel and URL; slow on this machine) and check again.
- Open questions 32 and 33 in `docs/solution.md` (scenarios 4 and 13 at 20,000 only; one queue-place rise in scenario 6, run 50529644141) stay recorded, not built.
- Change no code. If something is found broken, record it in PROGRESS.md "Known bugs" and report it; fix it only if the fix is small, then let CI prove it before 12:30 pm IST.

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

**4. End of session.** Stop when these checks are done, by the 4:00 pm IST submission at the latest, or earlier on a usage-limit warning or a nearly full context. Leave the code runnable, do a final CHECKPOINT, then send me:
1. Done this session.
2. Tests run: a table of scenario, PASS/FAIL, scale and seed.
3. What is actually complete (proven by a passing test) versus only written.
4. What is not done, failing or blocked, with reasons.
5. Next steps, in order.
6. Five questions a reviewer may ask about this session's code, with answers.
7. The full text of `docs/build/NEXT_PROMPT.md`, updated, in a code block.
