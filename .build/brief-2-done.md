# Brief 2 — worker outcome

Implemented the in-process worker on top of core. No UI files or dependencies changed. Work was committed on main in small steps.

## Verified here

- Node 26.13.0 via `/opt/homebrew/bin/node`.
- `PATH=/opt/homebrew/bin:$PATH npm test`: 29 tests pass. Real temporary git repositories and configured fake executables cover planning/approval/change-plan, ready with receipts/usage/learnings, setup failure before a code run, no-op detection (including dirty retries), retry/more-budget, independent check/fix/base comparison, blocking review/fix, budgets, cancellation, recovery, orphan waiting, usage reconstruction, concurrency and independent Claude/Codex pauses. No real CLI is invoked by tests.
- `PATH=/opt/homebrew/bin:$PATH node scripts/worker-trial.ts --fake`: reached ready through the HTTP API with correct answer.js diff, unchanged main checkout, result, two completed receipts and two usage lines. The worker's node --test passed. Artifacts: `/tmp/foreman-real-trial-qCMI7N`; report: `.build/brief-2-fake-trial.json`. Restricted socket binding uses the existing paired-stream HTTP fixture, including the actual Node HTTP parsers.
- `git diff --check` is clean. Git emits a sandbox-specific Darwin temporary-directory warning; it does not affect command success. Worker git reads keep stderr separate from commit/ref output.
- Read-only review findings were addressed: unfinished fixes resume, old diffs cannot validate no-op retries, shared CLI pauses apply at every agent step, startup failures close the server, crash receipts reconstruct usage, and recovery waits for or stops surviving process groups before starting another writer.

## Not verified here

The requested real subscription trial could not complete in this sandbox. Both CLIs were probed in a fresh temporary git repo BEFORE runner implementation:

- `claude -p "Reply with exactly the word hello. Do not use tools or change files." --output-format stream-json --verbose`: exit 1, observed actual JSON auth failure `Not logged in · Please run /login`. Its result was `is_error:true` even with `subtype:"success"`.
- `codex exec --json "Reply with exactly the word hello. Do not use tools or change files."`: exit 1, `failed to initialize in-process app-server client: Operation not permitted (os error 1)`.

Both probes used credential-stripped child environments; no credential files were opened or credential values printed. Public documentation fetches were also blocked. Parser evidence and fallback references are in `.build/runner-notes.md`. No subscription limit was deliberately triggered. Successful CLI tool events, model access, permission flags and local commits still need the outside-sandbox trial. The fixed permission configuration uses installed CLI help; real successful execution is not claimed.

The server-entrypoint off-mode smoke attempt could not bind the local socket here and exited cleanly with its local-port error. HTTP API/SSE tests and the fake trial passed through Node HTTP's paired-stream fixture.

Exact outside-sandbox command, from this repository after signing into both CLIs on this Mac:

```sh
PATH=/opt/homebrew/bin:$PATH node scripts/worker-trial.ts
```

That script creates a throwaway repo with answer.js exporting 0 and a failing node --test expecting 42, registers only that trial project for work in a temporary data folder, POSTs a small task through HTTP, watches state, and asserts ready, correct diff, result, committed code receipt and usage. It writes `.build/brief-2-real-trial.json` and retains temporary artifacts. It uses the real default models (Claude opus plan/review, Codex gpt-6.1-sol execute). It never opens or runs the seeded MWG repository. This real trial remains for the orchestrator, per the brief's sandbox fallback.

## Interpretations

- Existing array model_rules and limits.max_parallel remain valid. New object model_rules uses plan/execute/review, with matching per-project YAML overrides; concurrency overrides max_parallel when present.
- Budget windows reset on owner approve/change-plan/request-changes/retry/more-budget actions. Fresh sessions and the same worktree are used on retries. Active time includes setup and checks; subscription waits consume no execution time. Token enforcement uses reported usage, often only available at turn end; cached input is a subset rather than counted twice.
- "No run folder" on setup failure means no code-agent run folder. A prior planning run remains part of the permanent record.
- Planning/review disable command and write tools. Claude execution permits sandboxed Bash and file edits; Codex uses workspace-write. Setup/checks are trusted configured shell commands with closed stdin and sanitized environments. Exact allowances and behavioral boundaries are documented in README.
- The default branch base is immutable for a task. Remaining failing checks only pass when the same command also fails on that base; an unpreparable baseline does not count as an existing failure.
- An unfinished check/review fix is checkpointed separately from a completed attempt. After a crash, verified surviving process groups are stopped before recovery. If process identity is unavailable, the worker waits for the old group to exit rather than risking duplicate writers or signaling an unrelated process.
- If the CLI leaves valid changed work uncommitted, the worker makes one local finishing commit and includes it in the receipt. No-op detection happens before this fallback, so old dirty files cannot manufacture success. Accept uses non-forced removal to preserve unexpected dirty files and reports cleanup failures.
- Learnings are deduplicated, with at most five new items appended per completed result. Review JSON is `{blocking: string[], summary: string}`.
