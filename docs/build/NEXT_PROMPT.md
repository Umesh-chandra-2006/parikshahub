# Prompt for the next session

Paste this into a new session opened in the repository folder.

---

Continue building ParikshaHub in this repository.

1. Read `CLAUDE.md`, everything in `docs/build/` and `git log`. The assessment brief PDF is in the repo folder but not committed; it is the source of truth over the plan.
2. Re-run every scenario that `docs/build/PROGRESS.md` records as passing, and confirm it still passes. Do not trust the recorded state. Fix anything broken first.
3. Then build the next unfinished phase in `docs/build/TASKS.md` **without asking questions**, under the rules in `CLAUDE.md`: test first, check all 10 invariants, small commits, push, check GitHub Actions, and a CHECKPOINT after every module and every newly passing scenario.
4. Check the time at the start of each module and apply the "If it slips" rules in `docs/build/PLAN.md`.
5. At the end of the session, do a final CHECKPOINT and report: done this session; a table of scenario, PASS/FAIL, scale and seed; what is proven by a passing test versus only written; what is not done, failing or blocked and why; next steps in order; five questions a reviewer may ask with answers; and the full text of this file, updated.

Current point: Step 1 (environment check and owner's answers) is in progress. No code exists yet. Phase 1 (M0, M1, M2) is next.
