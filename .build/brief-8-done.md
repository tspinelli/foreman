# Brief 8 — command signal and readable activity

Surgical edits to existing worker/core code and tests. No dependencies, rewrites, or `src/ui` changes.
Tests use temporary repositories/data and fake agents only. Port 4317 and the live `./data` were not
used; the live app was not restarted.

## Changed

- Failing command gates and legacy checks compare unique normalized diagnostic lines against the base
  on their first run. ANSI, source positions, absolute roots, timings, stacks, and runner summaries are
  removed. Assertion continuation lines remain, so changed assertion failures are not hidden by an
  identical error heading. Comparison reads complete command logs, including output beyond 64 KB.
- Baselines symlink the task's `node_modules` and git-ignored top-level entries instead of rerunning
  setup. This also covers project ancestors up to the worktree root for subdirectory projects.
  Temporary baseline worktrees are removed after each check. An unusable baseline cannot waive failures.
- Details and the single result event report `1 new problem: ...` or
  `No new problems (2 were already there before this change).` Command results retain the existing
  `check-passed` / `check-failed` event types, with gate/status metadata; duplicate result events are gone.
- Configuration/validation/startup errors, missing runner presets, and missing commands fail the gate
  immediately with `The check itself couldn't run: ...`, stop the task stuck, and use no fix rounds.
  Accept anyway remains available. Retry reruns setup and all gates using the saved coding result,
  avoiding a no-change coding run after the owner repairs the command/environment.
- Tool activity maps reads, searches, edits, tests, type checks, lint, and other terminal work to plain
  sentences. Paths are relative to the project; scratch edits say `Preparing an edit`. Shared files
  within the worktree can use `../`. Raw tool events remain in transcripts. Consecutive identical
  activity is suppressed per task, including across agent sessions; the first entry is kept.
- Legacy checks have readable names (`Project check 1`, etc.). Each Result gate entry is one line with
  at most 140 characters of detail; full review/security detail remains on the gate checklist.

## Interpretations

- Findings are unique normalized output lines, including diagnostic continuations, after removing
  known runner boilerplate. Unknown nonzero failures remain failures when no evidence can match them.
  The existing-problem count is the number of remaining task findings also present on the base.
  Successful commands report zero remaining problems without running an unnecessary baseline.
- Sharing every ignored top-level entry follows the brief's simpler allowed dependency-reuse option;
  it includes ignored files as well as directories. Existing tracked baseline entries are not replaced.
- Read/search activity keeps the existing live-only behavior; commands and edits are recorded.
  Duplicate suppression replaces the old one-second throttle, which could discard distinct activity.
- Landing after merging newer work retains Brief 7's hard stop on command failures and no baseline
  waiver or model fixes. Its result events also use readable names and emit only one result per gate.

## Verification

`PATH=/opt/homebrew/bin:$PATH npm test`: **47 passed, 0 failed**, about 49 seconds.
`git diff --check`: clean. `git diff --name-only -- src/ui`: empty.

Three additional tests (47 total versus 44) cover the two-versus-three findings comparison with
installed dependencies, immediate runner-failure stops and retry/accept-anyway, and plain activity
mapping. Existing tests were extended for repeat suppression and long Result detail. The comparison
fixture also places diagnostics before more than 64 KB of trailing whitespace to catch output truncation.

## Commit

Implementation, tests, and the initial done note were committed as **7dea264**,
`Compare command findings and simplify task activity`.

This follow-up edit recording the commit outcome remains uncommitted: staging it for an amend failed
with `fatal: Unable to create '/Users/anthonyspinelli/Development/foreman/.git/index.lock': Operation not permitted`.
The committed version of this note still says the commit attempt is pending. Per the brief, the
follow-up edit is left uncommitted; no permission workaround was used.
