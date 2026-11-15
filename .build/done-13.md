# Brief 13 — context, skills and project review

## Merge resolution

All ten conflicted files were resolved by combining the feature hooks with main's newer implementation. No files were renamed or reformatted.

| Conflicted file | Resolution |
| --- | --- |
| `.build/api-shapes.md` | Kept Brief 5 and all of main's later API sections. Replaced the obsolete Project settings rule-proposal description and appended Brief 13 examples. |
| `src/core/store.ts` | Kept proposal/lesson imports and hooks, conditional note writes/deletes, and proposal overview entries. Kept main's shared inputs, chat, attachment handling, prepare callback on task creation, and release flag in project overviews. Proposal tasks start in landing before they can be scheduled. |
| `src/core/types.ts` | Kept disabled skills, proposal task metadata and overview proposals alongside main's release, gates, check steps, Try-it and chat types. |
| `src/core/validation.ts` | Kept disabled-skill validation alongside main's combined last-build/release validation and other project policies. |
| `src/integrations/telegram.ts` | Combined proposal imports, routing, notifications and callbacks with main's chat routing and handlers. Registered/unregistered both listeners; preserved gate actions and owner check steps. |
| `src/server/app.ts` | Kept context, skills, proposals and improvement routes alongside all main routes and services, including chats, TryManager, ReleaseManager, next-build and rule drafting. Restored main's direct Project settings save and added review status GET. |
| `src/worker/index.ts` | Initialized ImprovementRunner alongside main's worker fields and lifecycle. Kept proposal preparation and landing, skill preparation and learned lessons. Preserved main's chat/steering flow, gates, baseline re-check, problemLines, squash landing and token accounting. Kept both shutdown handlers and accounted for reviews when deciding whether login handover is idle; paused workers cannot start a review. |
| `src/worker/prompts.ts` | Kept main's security/review prompts verbatim, including the owner's later instructions. Kept gate and owner-check-step instructions, full repository instruction loading and owner settings rules. Added the context/skills index; retained Brief 5's compact notes index rather than copying every note body into the prompt. |
| `test/fixtures/agent.mjs` | Retained the improvement fixture branch and main's chat/plan/code/review/security branches. |
| `test/worker.test.ts` | Kept both complete sets of tests with separate closing braces: proposal/improvement remote landing and main's gate/chat/steering/check-step coverage. |

Reviewing the merged tree against main also found cleanly merged regressions outside conflict markers. Restored main's Jira task-state field and ticket sorting/status text, and rule-helper usage accounting. `src/server/rules.ts` and `src/integrations/jira.ts` now match main exactly. Existing `wireRuleHelp`, task tabs, releases, attachments on notes, check-output folds and `TryManager.recover()` remain present.

## Behavior and UI

- Project settings `PUT /api/projects/:p` saves the owner's `rules` immediately, with no proposal. Agent-proposed changes still require approval.
- Manual review remains independent of the ten-task/weekly thresholds. Duplicate queued/running requests return a plain 409 error. A failed pass waiting to retry can be requested immediately.
- Added `GET /api/projects/:p/improve` with running/queued state, start and finish times, plain result, finished task count since the last successful pass and the next automatic due date/task threshold. Existing `last_pass`, lesson count, pending flag and retry policy remain compatible. Success and failure both record a result and finish time.
- Added `/p/:p/context`, linked next to Notes. It has Review now, Waiting for you, Rules agents read, Skills and Scorecard in that order. Approval/rejection, before/after text, landing task links, rule budgets/settings link, skill switches, lazy skill text and quality findings use the existing endpoints and UI helpers/classes. No CSS or build step was added.
- The page refreshes every three seconds while a review is queued/running or an approved repository file change is still landing. Action and refresh errors are shown in plain words.
- Added exactly three tests: immediate owner rule save without proposals; manual review before automatic thresholds, result state and immediate re-request; initial/queued status GET and missing project handling. No UI tests were added.

## Verification and limits

- Merge-only suite: **69 tests passed, 0 failed**.
- Final suite: **72 tests passed, 0 failed**. The strengthened immediate re-request assertion also passed in its targeted run.
- `node --check src/ui/app.js`: passed.
- `node -e "import('./src/server/app.ts').then(()=>console.log('ok'))"`: printed `ok`.
- `git diff --check`: passed. No conflict markers remain in source, tests or the API document.
- An isolated temporary preview server listened on an ephemeral port. The Context URL returned HTTP 200 and the new GET returned the documented state. The browser tool reported that its access host was unavailable, so visual layout and browser interaction could not be verified. The preview process was stopped.
- All test data/repositories and the preview used temporary folders. No real server was started, port 4317 was not used, and the real Foreman data directory was not accessed. Subscription CLI/environment handling was preserved. Nothing was pushed.
- `.build/brief-5-done.md` was absent in this checkout; Brief 5's API section and existing code/tests were used instead. No unresolved merge hunk remains. Notes stay indexed while repository instructions remain explicitly loaded, preserving the intent of both branches.

## Git result

Attempted `git add -A -- . ':!node_modules'`, `git add -f .build/done-13.md`, and `git commit --no-edit`. Each failed because the sandbox denies creating `/Users/anthonyspinelli/Development/foreman/.git/worktrees/foreman-context/index.lock` (`Operation not permitted`). The source conflicts are resolved on disk, but the index still has its pre-existing unmerged entries. It was not possible to stage the remaining edits or create the merge commit. `node_modules` was excluded from the staging attempt. The ignored new `.build/done-13.md` exists on disk and needs the explicit force-add below.

From a terminal with permission to write this worktree's Git metadata, finish with:

```sh
git add -A -- . ':!node_modules'
git add -f .build/done-13.md
git commit --no-edit
```

No alternate index or changes to other worktrees/repositories were used.
