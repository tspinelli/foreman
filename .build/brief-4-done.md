# Brief 4 — owner decisions (14 Nov)

Completed in four commits:

1. `5fd81fe` — replaced Jira progress sync with configured first-running status and done
   status/assignee/internal build note; added project Jira options. Each requested write fails
   independently with a best-effort event. No started, ready, accepted or cancelled comments remain.
2. `4319dcc` — Accept saves optional build/last_build and returns landing immediately. The worker
   fetches and merges the remote base in the task worktree, checks changed merges, pushes without
   force, then marks done. Existing cleanup removes the worktree and keeps the local task branch.
   Landing is working-now and has its own count. Landing failures retain the landing retry path.
3. `c42f0b5` — planners may return one to four questions; questions require owner attention and
   offer Answer/Cancel. HTTP answers preserve ordered Q&A in Owner notes, clear questions and resume
   planning. Telegram sends numbered questions and accepts a reply to that notification. The planner
   prompt requires using prior answers and forbids asking the same thing twice.
4. This commit — completed the minimum regression coverage and final verification/report.

Endpoint examples were appended to `.build/api-shapes.md` before each implementation. Changes edit
existing backend files; no modules, dependencies or UI changes were added. `src/ui`, port 4317 and
the real `./data` were not used for tests/trials or modified. The live app was not restarted.

## Interpretations

- Jira's old `sync` flag is obsolete and ignored. Unset start/done fields cause no corresponding
  Jira write. The first-start marker lives in Foreman's events, including when Jira is disconnected,
  so reconnecting does not turn a later coding retry into another first start.
- Build values are trimmed strings. Missing/blank build means no task build and no Jira note;
  it preserves the project's previous last_build for future prefilling.
- The landing remote is the base branch's configured remote when available, otherwise origin,
  otherwise the first configured remote. The base is the configured project base, or the same default
  branch convention used for worktrees (origin/HEAD, main, master). With no remote, there is no remote
  fetch/merge/push; the task finishes with the specified no-remote event and retains its local branch.
- Resolve conflicts in the task worktree and stage the resolution before Retry (committing it first
  also works). Retry finishes an outstanding merge commit, fetches again and checks the merge before
  pushing. Pending checks survive conflict/check failures and restart; no coding agent runs on a
  landing retry. Check failures during landing are hard stops, without coding fixes or baseline waivers.
- HTTP requires one nonempty answer per question, in order. Telegram free text answers the whole
  question set as one reply; all questions and that reply are preserved together in Owner notes.
  Avoiding repeated questions is a planner instruction using those notes, with no new planner engine.

## Verification

`PATH=/opt/homebrew/bin:$PATH npm test`: **42 passed, 0 failed**, about 48 seconds.
`git diff --check`: clean. No files under `src/ui` differ from the starting commit.

The existing fake-Jira test now proves configured start plus done transition/assignment/one internal
build note, no ready comment, no repeated start on coding retry, and best-effort failure handling.
The existing unset-settings test proves no Jira writes, including done without a build and cancel.
Only three new tests were added: landing merges/checks/pushes to a bare temporary remote while the
owner checkout stays untouched; conflict then staged resolution/retry (also checking failed checks
and rejected push retries); and questions → ordered answers → another plan seeing Q&A → ready.
Existing core/HTTP/Telegram tests were adjusted only for the changed state/action contracts.
All repositories, data folders, git hooks and HTTP services used by tests were temporary/fake.
