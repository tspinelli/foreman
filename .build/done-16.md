Brief 16 is implemented on `preflight`. Feature commit: `a0edc22`.

The report remains on disk, uncommitted. A follow-up staging/commit attempt was refused because
Git could not create the worktree index.lock (`Operation not permitted`). As requested, no retry
or permission escalation was attempted after that refusal.

Files changed:

- `src/server/preflight.ts`: read-only ignored-input discovery in the owner's project subdirectory, generated/personal-path exclusions, shared-path coverage, tracked build/source-file references, four concurrent searches, a 300-candidate cap, a 20-second git deadline with partial results, and a 60-second per-project cache. Refresh bypasses the cache; repository/subdirectory/share changes invalidate it.
- `src/server/summary.ts`: summary derived from tasks, events, usage and release files; bounded plain Telegram summaries; a once-per-minute local-time scheduler; per-project daily checkpoints written atomically to `digest.json`; manual send support.
- `src/server/app.ts`: three endpoint hooks and scheduler start/stop tied to the HTTP server lifecycle.
- `src/core/settings.ts`: expose and validate `morning_summary`, defaulting to `08:00`, with an empty string meaning off.
- `src/core/types.ts`: optional public `morning_summary` setting.
- `src/core/validation.ts`: validate the saved morning time as well as API input.
- `src/integrations/telegram.ts`: public `sendProjectMessage` reuses connection selection, forum topics, shared-chat prefixes and the existing send path.
- `src/ui/app.js`: advisory pre-flight card and Share it action; board summary with stable ordering, patch-only live repaint and localStorage acknowledgment; Morning summary settings section with Save time and Send it now actions.
- `test/preflight.test.ts`: ignored mentioned model folder and extensionless folder detection; shared/unmentioned/hidden/generated exclusions; Markdown exclusion; cache reuse and refresh; unknown project.
- `test/summary.test.ts`: fixture summaries, old versus recent completion events, cached-token subtraction, a run spanning the summary boundary, release completion after its start window, settings validation/off switch, bounded busy-project messages, per-project pairing, empty-project suppression, local schedule timing, daily deduplication across instances/restarts, next-day delivery and manual sending through fake transports.
- `.build/api-shapes.md`: endpoint and settings examples, including partial pre-flight results and delivery/checkpoint semantics.
- `.build/done-16.md`: this report.

Decisions:

- Finished means a currently ready/done task with a ready/done event in the window, counted once. Eventless records fall back to task updated time. The board's waiting/stuck lists use state-entry times in the window so Got it clears old facts. Morning messages include all outstanding owner decisions and stuck tasks, even older ones. Per-project waiting totals include stuck tasks; the response lists them separately.
- New tokens are input minus cached input plus output. Completed runs belong to their end-time window, falling back to start time without an end. This prevents a run crossing the morning boundary from disappearing between messages.
- Successful releases use release.json modification time because the existing writer saves final state on completion; its since field is a start time. Only the latest release per project can be derived from the existing file. ReleaseManager.start and make are unchanged.
- The schedule uses the server Mac's local timezone and catches up after today's configured time on startup. The first scheduled window starts yesterday at that local time. Manual test sends use 16 hours plus outstanding decisions and do not advance daily checkpoints.
- A daily checkpoint is reserved before contacting Telegram, preventing duplicate sends if the server restarts after Telegram accepts. Failed/interrupted deliveries are not retried automatically; manual sending remains available. Exactly-once remote delivery cannot be guaranteed with a local JSON checkpoint.
- Telegram sends one message per project. Each task category shows up to three titles and an explicit remaining count so waiting/stuck facts and token totals are not silently truncated behind a long finished-task list.
- Root-level extensionless ignored folders have no parent in project-relative paths, so their search term is the basename. Nested extensionless/short names use parent/base.

Verification:

- `node --check src/ui/app.js`: passed.
- `node -e "import('./src/server/app.ts').then(()=>console.log('ok'))"`: passed, printed `ok`; does not start a server.
- `npm test`: 83 tests passed, 0 failed, 0 skipped. This includes 79 existing tests and 4 added tests. Final run took about 49 seconds.
- Focused new tests: 4 passed. Boundary and busy-digest regressions were observed failing before their fixes.
- `git diff --check`: passed. A separate reviewer checked the changes; the reported boundary/truncation issues were fixed and the fixes received no further findings.

Not verified: browser rendering, visual layout, focus behavior or UI interactions; no UI tests were added. No actual model release/build was run. Real Telegram delivery and a real overnight/restart schedule were not exercised; transport and time were controlled in fixture tests. The 20-second deadline and 300-candidate cap were inspected in code but not exercised at their full limits in tests. No production data was read, no real server was started, port 4317 was not used, and no dependencies were added. Nothing was pushed. The pre-existing untracked node_modules entry was excluded from commits.
