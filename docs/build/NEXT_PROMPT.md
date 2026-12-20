# Prompt for the next session

Paste everything below the line into a new Claude Code session opened in the repository folder (`D:\pariskahub`).

---

Continue ParikshaHub, my take-home assessment, in this repository. It is in its last hours before submission: finish the remaining steps below, nothing more. The assessment brief PDF is in the repo folder but not committed; it is the source of truth. My answers to the setup questions are in `docs/build/PROGRESS.md` under "Decisions". Do not ask them again.

**Deadline:** feature freeze Sunday 20 Dec 2026, 12:30 pm IST; submission by 4:00 pm IST. Check the time (IST) first. After 12:30 pm change no code at all; after 4:00 pm push nothing (the last commit before the deadline is what is reviewed).

**1. Read first.** `CLAUDE.md`, everything in `docs/build/` (PROGRESS.md "What works", "Known bugs" and "Blocked" first), and `git log --oneline -15`.

**2. Where things stand (20 Dec, about 10:30 IST).**
- Tag `v3-outstanding` on bc08975: every scenario (1 to 19) passed in CI run 50533467484, all five jobs green.
- After the tag, only the web front end changed, at my request: a redesign (179b0ca) and a recorded scenario results page at `/scenarios` (801b810), which plays back what run 50533467484 recorded and says it is not a live run. Both passed every job and every scenario again: CI runs 50577783296 and 50578636107 (the latest run on `main`; later commits are documents only, which do not start CI).
- The live site runs on this machine (Docker Desktop plus a free Cloudflare quick tunnel), 1,500 demo candidates, URL in the README: https://marked-funny-bomb-treatments.trycloudflare.com at the time of writing. Its web container serves 801b810's front end.
- Known: the live site's audit service holds 0 events (the demo data predates audit on this machine), so trace and history lookups show nothing until the demo data is reloaded. Recorded in PROGRESS.md.
- Read CI with `https://api.github.com/repos/Umesh-chandra-2006/parikshahub/actions/runs/<run id>/jobs` and `.../check-runs/<job id>/annotations` (60 unauthenticated calls an hour).

**3. What is left, in order, without asking me questions unless a step needs my action:**
1. **Video (mine).** I record it: architecture, the demo candidate from application to result through events and queues, then scenario 4 run live with `docker compose --env-file .env --env-file .env.deploy run --rm runner scenario 4 --seed 42 --scale 1000`. That run resets the platform and wipes the live demo data. Ask me whether the video is recorded before doing step 2.
2. **Reload the live demo data** once the video is recorded (or at once if I say I will not run a scenario here): `DEMO_SCALE=1500 DEMO_RESET=1 bash scripts/deploy-local.sh`. It keeps the tunnel and URL; it is slow on this machine (start it by about 13:00 IST). If `seed-demo` gives up waiting to settle, see PROGRESS.md "Blocked" for how the last step was done by hand before. Then check through the public URL: demo candidate `SSRB260000001` logs in, sees a ready admit card and the provisional result with its trace, `/scenarios` answers, and the audit service now holds events (`GET /api/audit/admin/audit/stats` as `reviewer`).
3. **Video link.** If I give you the link, put it in the README's "Live URL" paragraph (replacing "The video link will be added here.") and push. Otherwise check whether I have added it; if not, leave it to me and say so.
4. **Final live check, about 15:30 IST:** the same checks as step 2 through the public URL. If it does not answer, restart with `DEMO_SCALE=1500 bash scripts/deploy-local.sh`, update the README with the new URL and time, and push before 4:00 pm.
5. **Remind me** before 4:00 pm: open the repository, live URL and video link in a private browser window, then submit the form (repo link, live URL, video link, resume); keep this laptop on, awake, plugged in and running Docker Desktop through the review; push nothing after submitting.

Stays recorded, not built: open questions 32 and 33 in `docs/solution.md` (scenarios 4 and 13 proven at 20,000 only; one queue-place rise in scenario 6, run 50529644141) and the missing screen for resolving a conflicting sheet image (`docs/solution.md` section 7).

**Rules:**
- **Checkpoints:** after each step that changes anything, update, commit and push `CLAUDE.md`, `docs/build/PLAN.md`, `docs/build/TASKS.md`, `docs/build/PROGRESS.md` and this file (`docs/build/NEXT_PROMPT.md`). I may be cut off by a usage limit without warning.
- **Unclear decision:** take the safer option, record it in `docs/solution.md`, and continue.
- **Missing access:** build around it, list it under "Blocked" in PROGRESS.md, and continue.
- **Stuck for 30 minutes on one problem:** record it and move to work that does not depend on it.
- **Never:** spend money, delete data outside this project, or weaken security.
- **Tests:** never weaken, skip, hard-code or fake a test, and report a failure as a failure. An invariant with nothing to check prints N/A, never PASS.
- **Code:** features are frozen. If something is found broken, record it in PROGRESS.md "Known bugs" and report it; fix it only if the fix is small and CI can prove it before 12:30 pm IST.
- **Documents:** measured numbers only, with the scale and seed used.
- **The repo:** main must always run. The repo is public: no secrets, no personal data, never commit the PDF or `.env.deploy`.

**4. End of session.** Stop when these steps are done, by 4:00 pm IST at the latest, or earlier on a usage-limit warning or a nearly full context. Do a final CHECKPOINT, then send me:
1. Done this session.
2. Checks run: a table of check, PASS/FAIL, scale and seed (or where checked).
3. What is actually complete (proven) versus only written.
4. What is not done, failing or blocked, with reasons.
5. Next steps, in order.
6. Five questions a reviewer may ask about this session's work, with answers.
7. The full text of `docs/build/NEXT_PROMPT.md`, updated, in a code block.
