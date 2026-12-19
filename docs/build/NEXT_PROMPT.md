# Prompt for the next session

Paste everything below the line into a new Claude Code session opened in the repository folder (`D:\pariskahub`).

---

Continue building ParikshaHub, my take-home assessment, in this repository. The assessment brief PDF is in the repo folder but not committed. It is the source of truth, and wins over the plan wherever they conflict. My answers to the setup questions are already recorded in `docs/build/PROGRESS.md` under "Decisions". Do not ask them again.

**Deadline:** feature freeze Sunday 20 Dec 2026, 12:30 pm IST; submission by 4:00 pm IST. Check the time (IST) at the start of each module and apply the "If it slips" rules in `docs/build/PLAN.md`.

**1. Read first.** Read `CLAUDE.md`, everything in `docs/build/`, `docs/solution.md` and `git log --oneline`.

**2. Verify, don't trust.** Re-run every scenario that `docs/build/PROGRESS.md` records as passing, and confirm it still passes before building anything new. Local Docker on this machine is unreliable: its engine has died during image pulls. So push, and read the results from GitHub Actions, which is the grader of record. Each CI step publishes its PASS/FAIL summary as a public annotation, which you can read through `https://api.github.com/repos/Umesh-chandra-2006/parikshahub/check-runs/<job id>/annotations`. Try local Docker as well if it is up. If anything recorded as passing now fails, fix it first.

**3. Build Phase 2** (M3, M4, M5; scenarios 4, 7, 10; then tag `v1-minimum`) **without asking me any questions**, under the rules in `CLAUDE.md`:
- **M3 admit cards and QR, scenario 4.** Allocation must publish its seats as batch events after a run is published. The card-worker has urgent and bulk queues. PDFs go in MinIO (`@aws-sdk/client-s3`, `pdfkit`, `qrcode`). The QR holds a signed card ID and version, and validity is looked up live. Kill a real worker halfway and check for no gaps and no duplicates.
- **M4 scanning and hub simulator, scenario 7.** Resumable uploads, a duplicate batch, a unique sheet per (candidate, shift) plus a content hash, and images in MinIO.
- **M5 keys, scoring, normalisation, merit and re-score, scenario 10.** Keys and normalisation are versioned data. Marks are integer quarter-marks. Each candidate can see why their marks changed.
- Also in Phase 2: a plain React + Vite web front end (candidate, staff, control room), a single deployment setup script for my local machine with a public URL through a tunnel, and the solution document completed for Minimum. Deploy at the end of the phase if access is available. Tag `v1-minimum` only if scenarios 1, 2, 4, 7 and 10 all pass.
- For each module: write the scenario test first and confirm it fails for the right reason. Build until it passes. Re-run it with every earlier scenario, checking all 10 invariants. Commit in small steps, push and check GitHub Actions. Update the README, `docs/openapi.yaml` and `docs/events.md`. Then CHECKPOINT.

**Rules:**
- **Checkpoints:** after every module and every newly passing scenario, update, commit and push `CLAUDE.md`, `docs/build/PLAN.md`, `docs/build/TASKS.md`, `docs/build/PROGRESS.md` and this file (`docs/build/NEXT_PROMPT.md`). I may be cut off by a usage limit without warning.
- **Unclear decision:** take the safer option, record it in `docs/solution.md`, and continue.
- **Missing access:** build around it, list it under "Blocked" in PROGRESS.md, and continue.
- **Stuck for 30 minutes on one problem:** record it, leave its test failing, and move to work that does not depend on it.
- **Never:** spend money, delete data outside this project, or weaken security.
- **Tests:** never weaken, skip, hard-code or fake a test, and report a failure as a failure. Faults are real.
- **Architecture:** no service reads another service's database. State and its event are saved in one transaction through the outbox, and consumers are idempotent. Business logic uses the controllable clock, never `Date.now()`.
- **Documents:** measured numbers only, with the scale used.
- **The repo:** main must always run. The repo is public: no secrets, no personal data, never commit the PDF.

**4. End of session.** Stop when Phase 2 is complete, or earlier on a usage-limit warning or a nearly full context. Do not start Phase 3. Leave the code runnable, do a final CHECKPOINT, then send me:
1. Done this session.
2. Tests run: a table of scenario, PASS/FAIL, scale and seed.
3. What is actually complete (proven by a passing test) versus only written.
4. What is not done, failing or blocked, with reasons.
5. Next steps, in order.
6. Five questions a reviewer may ask about this session's code, with answers.
7. The full text of `docs/build/NEXT_PROMPT.md`, updated, in a code block.
