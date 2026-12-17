# Project context

- If a task changes behaviour, a setting, a command, a limit or a safety rule described in README.md, update README.md in the same change and say so in the result.

- Read access to local repositories is given freely; copy only what a task actually needs, never whole folders by default.

- Put rebuildable artifacts and large generated output under the cache root exposed by `store.path('cache', ...)`. On the main macOS board it is `~/Library/Caches/Foreman`. Use `FOREMAN_CACHE` with a dedicated temporary folder for demos and tests. Keep durable records under the data root. Outside `projects/`, `features/` and the settings files, keep every file and folder in the data root at or below 200 MB and 20,000 files.

- Changes to task states, transitions, gates, preparation or prompts must pass the `scenario:` tests in `test/worker.test.ts`. Register every new owner stop and its default in `src/core/owner-asks.ts`.
- Agents must not run `test/worker.test.ts`, `test/worker-scheduling.test.ts` or `test/runner.test.ts` themselves. The Codex sandbox refuses the folder renames and removals they need. Leave them to Foreman's tests gate and say so in the result. For any other test the sandbox refuses, hand over normally.
- For changes to `src/worker/index.ts`, `src/core/transitions.ts` or `src/worker/prompts.ts`, "how to check it" must include an owner step: replay a named, recently stuck real task in Try it with temporary demo data, the worker on, a scratch checkout and a spare port (never 4317 or the real data folder), and say what outcome to expect. This is the owner's own check. Agents cannot run it and reviewers cannot see it, so it never blocks a review or landing.

- Put new worker logic in modules behind the Worker class. Review code lives in `src/worker/reviews.ts` and batch landing in `src/worker/landing.ts`. When extracting worker methods, keep their bodies intact and pass worker services through the host. Keep new page and worker logic out of `src/ui/app.js` and `src/worker/index.ts`. Lower the corresponding ceiling in `test/file-size.test.ts` after each extraction.

## UI standards

- All UI lives in `src/ui/`, with one stylesheet, `styles.css`. Use its tokens (`--accent`, `--soft`, `--line`, `--s1`–`--s7`, `--r-*`) and existing classes. Do not add one-off colours or spacing.
- Pages live in flat `src/ui/page-<name>.js` modules imported by `app.js`. Put new pages and their code in their page file. Keep `app.js` for routing, navigation, live updates and shared helpers exported in one `export { … }` list. The Context page lives in `src/ui/page-context.js`. Pages still in `app.js` are board, project, task, notes, release, settings, project settings, map, search, tickets and project chat.
- Collapsible sections use `<details class="adv">` to show a disclosure triangle and an accent summary. `details.more` is only for inline "show more" links inside text, never section or group headers.
- Anything clickable must look clickable when idle through a pointer cursor, accent colour or disclosure marker, not only on hover or when open.
- Reuse existing patterns before adding new ones: `.rows`, `.card`, `.sec-head`, `button.quiet`/`.primary`, `.hint`, `.empty`.
- Use `.sec-head` to keep space below card headings. Use existing patterns for 44 px touch targets on phones, such as `label.pick` around a normal-size checkbox. Check changed breadcrumbs and heading rows for unintended wrapping or clipping at 390 and 768 px in both themes.
- Use the available width: pages fill up to `--measure` on wide screens, grids use `auto-fit`/`auto-fill` with `minmax(min(100%, Xrem), 1fr)` so they gain columns when wide and collapse to one on narrow screens, and running text keeps a readable max-width (~52rem).
- Support both light and dark themes. Use tokens only, and keep the two dark blocks in `styles.css` identical.
- Preserve keyboard and screen-reader access: use real buttons and links, `aria-expanded` on toggles, and visible focus.
<!-- foreman:start -->
- Put source code in the matching src/<area>/ folder (core, integrations, server, ui, worker), and put standalone TypeScript utilities directly in scripts/. Do not add new top-level source folders unless the task calls for it.
- Reuse existing rules and patterns first. Put new UI code in `src/ui/page-<name>.js`, new worker code in a module behind the Worker class, and new server code in a smaller module next to `src/server/app.ts`.
- When a task needs more room in a capped file, raise its ceiling in `test/file-size.test.ts` by the bytes needed in the same change. Name the file and increase in the plan or result. Never stop, retry or ask the owner over a ceiling.
- Reviewers must not block on a ceiling raise the task names.
- Put tests directly in test/ and name them <topic>.test.ts. Do not add subdirectories for tests.
- Name shared test helpers test/<kind>-fixture.ts, and reuse an existing fixture (context, http, integration, process, server) before adding a new one.
- Put non-TypeScript test assets in test/fixtures/.
- Install with `npm ci --ignore-scripts`; do not run install scripts.
- Run TypeScript directly with `node`; do not add a build or transpile step.
- A coding or fix agent may run one focused test file that covers its change in its own task copy (`node --test <file>`), and must not run the whole suite. Foreman runs the related tests and the full suite (`node --test --test-concurrency=2 test/*.test.ts`, the tests gate). Add or update a matching `test/<area>.test.ts` for behaviour changes, reusing the existing `*-fixture.ts` helpers.
- Do not change sensitive areas (`data/`, `package.json`, `package-lock.json`, worker command/config/git/release, server self-update/login-item, login-item scripts, jira/telegram integrations, `test/secrets.test.ts`, anything involving secrets or tokens) unless the task explicitly calls for it.
- To check UI changes by hand, start the board with `FOREMAN_WORKER=off` and a temp `FOREMAN_DATA` seeded by `scripts/demo-data.ts`; never point it at real data.
- No release process is defined; do not publish or release.
- When a retry lists the findings to fix, change only those. Reviewers block only on a listed item that is still not fixed, a new defect in lines changed that round, or a P1 that loses data, breaks a build or breaks Foreman's own runs. Report anything else as a follow-up note.
- When a retry says the work is already on the branch (fixed or merged with main by hand), change no code. Return the result for the branch as it is, and list test_updates for every existing test the task edited.
- Add or update a focused test for changed behaviour before handing off the task.
- For every UI change, list owner steps under how to check it: the page path to open on that demo board, what to look for, and a check in both light and dark themes.
- In the UI, use the system font stacks in `src/ui/styles.css` (`--font-ui`, `--font-mono`). Do not bundle, download or reference web fonts, even when a mock-up names them.
- In UI text, do not chain items with middle dots (`·`). Use separate quiet items or a short sentence.
- Keep UI rows compact at desktop width. Keep each value on one line where it fits, and let a long value (a path or command) span the row's free columns instead of wrapping in a narrow one. Join related details into one muted line. Render a control, disclosure or empty value only when it has something to show.
- Plan the whole request in one task. For large requests, order the work into pieces within that task that can each land and be checked on their own. The owner approves once and accepts once. Put a requested item under Left out only if it is genuinely unsafe or impossible to do now, and give the exact reason in one line.
- In every plan, state the lines the change removes next to the lines it adds, with rough counts per file.
- When the owner corrects a plan, change only what the correction lists and add no scope.
- Before handing off, check the diff and remove edits outside the approved task scope.
- When a test fails on the task copy and the owner or a check says it passes on main, treat it as a fault in the change: fix the source and leave the test as it is, unless the approved plan names that behaviour change. If the test only depended on code the plan removed (an old message or record), fix it in place under its own name, keep what it proves, and list it in the result with the reason. Do not call such a failure flaky.
- When a change replaces or removes behaviour, keep each existing test under its name and make it assert the new behaviour. Delete a test only when the code it covered is deleted in the same change and the plan names the removal. Delete it whole, never leave a cut-down version, and list it by file and exact name under 'Tests removed with the feature' at the top of the result.
- Do not run `test/worker.test.ts`, `test/worker-*.test.ts` or `test/task-kinds.test.ts` in the agent sandbox; their fixture's folder rename is refused. If a focused test run fails with a sandbox EPERM (folder rename or removal, temp folder, port, `.env`), do not stop the task: finish, say in the result which test could not run and why, and leave it to Foreman's checks.
- Agents cannot start Try it, open local ports, run the read-isolation canary or run the real Claude and Codex CLIs. Put those under how to check it as owner steps; for changes to provider run options or agent tools, name what to check with the real CLIs after landing (tool loads, a call succeeds, plan-mode runs too). Do not make them a condition for passing review or landing.
<!-- foreman:end -->
