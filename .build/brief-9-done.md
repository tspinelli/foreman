# Brief 9 — shared inputs, Try it, and owner check steps

Implemented the backend/API work with surgical edits and two focused helpers. No dependencies or
`src/ui` changes. The live service on port 4317 and the owner's `./data` were not used, modified, or
restarted. Tests used temporary repositories/data, fake agents and ephemeral local HTTP ports only.
The pre-existing uncommitted change to `.build/brief-8-done.md` was preserved.

## Changed

- Appended project, repo-check, Try-it, and task response examples to `api-shapes.md` before implementation.
- Projects save/return `share` and target-based `try` settings. Shared paths must be ignored by git.
  Mixed tracked folders are allowed as containers: only ignored leaves are copied. Copies fill missing
  destination files, preserve existing files, try `cp -Rc -n` for APFS clones, and fall back to ordinary
  exclusive copies. Source and destination symlinks/path escapes are refused. Missing ignored source
  paths emit the requested plain event. No source file is written.
- Shared files are supplied after setup, before resumed checks and Try it, and to gate baselines before
  existing dependency reuse. Baseline shared files are independent copies, not symlinks.
- Repo-check suggests ignored `.env*` files and app inputs under assets/data/config, filtering dependency,
  build, documentation and hidden folders. Ignored ios/android inputs are suggested for app-config
  projects. Justfile simulator/iOS/start recipes and package scripts suggest named full commands;
  expo-dev-client dependencies enable the generic fast command suggestion.
- `POST /api/tasks/:id/try` accepts target and optional fast/full mode. Automatic selection checks native
  words/globs against committed, working-tree and untracked changes. The response and saved trying
  object include target, mode, and a plain reason. Fast needs a configured fast command; full can always
  be selected explicitly. No configured command produces the exact requested 409 sentence.
- A server-owned manager runs one detached command group with closed stdin and setup's sanitized
  environment. Another start stops the previous group with the requested event. Stop uses TERM then
  KILL after five seconds; accept, accept-anyway, send-back, retry, more-budget, cancel, and graceful
  shutdown stop it too. Try it leaves task state, worker slots, usage and budgets unchanged.
- Trying output keeps at most 40 ANSI-free lines, publishes running updates no more than once per second
  through the existing task SSE, and retains the final lines after stop/self-exit. A self-exit emits
  `Try it stopped: <last line>`.
- Coder/fixer prompts require `check_steps` and `watch_for` and ask for updates after fixes/steers.
  Missing fields cause one read-only instruction request, without edits or a gate fix round. Both
  arrays are saved on the task and in its coding checkpoint. Ready and gate-failure Results contain
  “How to check it” and “Also watch for”. Telegram's ready message includes numbered check steps.

## Interpretations and scope

- Addendum 2 replaces the old string setting; targets require a unique name and nonempty full command.
  No legacy string migration was added. Empty `share`/`try` arrays clear these optional settings.
- Landing failures use the existing `stuck` state with landing metadata, so they can use Try it.
- Foreman stays generic: the project's fast command must open the intended installed dev client and
  simulator if desired. The generic suggested Expo command only serves Metro; it does not infer a
  simulator or dev-client URL. The owner must tailor that command to the project.
- Start/stop responses wrap the task as `{task}`; `trying.reason` holds the explanation. Unknown target,
  unavailable state/worktree, or unavailable fast command produce plain errors. Final stop/exit writes
  publish immediately rather than waiting for the next one-second running-output update.
- Existing baseline dependency reuse from Brief 8 remains; explicitly shared inputs are copied first.
- No UI buttons/settings controls were added because this brief explicitly forbids `src/ui` edits.
  The API and target names are ready for “Try on <name>” buttons and a full-build override.
- The minimum tests were extended to cover these contracts. A concurrent Telegram poll exposed an
  existing task-creation window (folder present before task.md); its test polling helper now retries
  only the transient NOT_FOUND case instead of failing before creation completes.

## How to test this yourself

From this checkout, run:

```sh
PATH=/opt/homebrew/bin:$PATH npm test
```

This creates and removes temporary fixtures; it does not use the live app or live data. For the short
Try-it/share/project contract check:

```sh
PATH=/opt/homebrew/bin:$PATH node --test test/try.test.ts test/projects.test.ts
```

Those tests start a command, wait until output appears on the task, start another task and check that
the first stopped, stop the second, and check automatic stopping and self-exit. Shared-file checks
verify mixed folders, source isolation, refusal of tracked paths/links, and preserving task edits.
Worker tests check the fake agent's owner instructions, one-time instruction recovery, and baseline
input copies. Telegram tests check the ready message contains the owner's check steps.

For an isolated manual API session, use a fresh temporary data directory and another port, with the
worker disabled (do not point this at ./data):

```sh
FOREMAN_DATA="$(mktemp -d /tmp/foreman-brief9.XXXXXX)" FOREMAN_PORT=4328 FOREMAN_WORKER=off npm start
```

Configure only a disposable project/repository there. The complete request/response examples are in
`api-shapes.md`. On a ready/stuck fixture task with a worktree, POST `/api/tasks/<id>/try` with
`{"target":"<configured name>"}`, read `/api/tasks/<id>` or its task SSE events to watch `trying.output`,
and POST `/api/tasks/<id>/try/stop` with `{}` to stop. Explicit `{"target":"<name>","mode":"full"}`
selects the full command. Once UI wiring is added, the owner's app-check flow is: choose the simulator's
Try button, wait for Metro/full build output, follow “How to check it” in the app, and repeat the nearby
behaviour under “Also watch for”.

## Verification

`PATH=/opt/homebrew/bin:$PATH npm test`: **51 passed, 0 failed**, about 56 seconds.
`git diff --check`: clean. `git diff --name-only -- src/ui`: empty.

## Commit

Implementation, tests, API contract, plan and initial done note were committed as **af448a6**,
`Add shared app inputs, Try-it targets and owner check steps`.

This follow-up edit recording the outcome remains uncommitted. Staging it and amending failed with
`fatal: Unable to create '/Users/anthonyspinelli/Development/foreman/.git/index.lock': Operation not permitted`.
Per the brief, it was left uncommitted and no permission workaround was attempted. The committed note
still says the commit attempt is pending. The pre-existing `.build/brief-8-done.md` edit was excluded.
