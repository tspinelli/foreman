# Brief 15 — project graph and token insights

Built two read-only features with separate server and UI modules. No dependencies or build step were added.

- `GET /api/projects/:p/graph`, cached in memory per project for 30 seconds. Includes notes, skills, repository rules, owner rules, every task and up to 60 connected source paths. Connections explain recorded changes, mentions, skill reads and learned facts. Existing worktrees use read-only git file lists; missing worktrees use recorded results, plans and events. Source file contents are not read. Repository rules are preferred, with selected-subfolder rules as a fallback, including empty files.
- `/p/:p/graph`, linked from the project tools. The SVG drawing uses bounded repulsion and spring work, stops when settled, and supports rearranging, fitting, pan, wheel/pinch/button zoom, drag-to-pin, search, filters, neighbour highlighting and a connection panel. A keyboard-accessible list provides the same selection and Open actions. Colours, letters and shapes distinguish kinds. Narrow screens put details below the drawing. Theme tokens and reduced-motion preferences are respected. Pins and positions stay in memory.
- `GET /api/insights?project=&days=`, defaulting to 14 days, with 0 meaning all time. Reports new tokens, cached share, step/model/project breakdowns, the ten most expensive tasks, fix/retry/review counts and first-pass/rework shares. Fix classification uses failed gates because receipts record fixes as code runs. Owner changes and retry attempts are matched to task history, including earlier receipts outside the window. A token counts once toward rework even when classifications overlap.
- The Usage page now shows “Where the tokens went” and “Suggestions” above its existing tables. Bars have text labels, shares and token counts. Suggestions can link to settings; nothing changes settings.
- Added both endpoints and examples to `.build/api-shapes.md`. Shared app/server/style changes are limited to hooks and appended styles.

## Suggestion rules and thresholds

At most five suggestions, in this order, with measured evidence and no padding:

1. At least 3 small-task planning/review runs on Opus or Astra account for at least 10% of new tokens: suggest a lighter model. The estimate reports tokens eligible to move, rather than an unsupported dollar or percentage saving.
2. A step has at least 3 runs, at least 10,000 input tokens and less than 20% cached input: suggest keeping repeated context stable and reviewing lengthy context.
3. One gate caused at least 2 recorded fixes and more than 50% of all fixes: name it and suggest checking its expectations earlier.
4. One task received at least 3 owner change requests during the period: suggest agreeing on a plan before similar work.
5. At least 3 chat/rule-helper runs consumed more than 30% of new tokens: suggest reviewing recurring helper use and recording answers in notes.

These rules and the classification boundaries are documented in `src/server/insights.ts`. Missing evidence produces no suggestion. Retry attempts alone are not treated as proof of rework; fixes and owner changes are. Historical paths from results/plans/events are best-effort evidence, not an exact reconstruction of deleted worktrees. A learned-fact connection requires the fact to remain in the current note. Skill use requires an actual tool-read trace in a recorded run.

## Verification

- Four new HTTP endpoint tests passed. They cover note/task/file connections, unchanged project files after a graph request, cache reuse, live diff reads and pending/untracked file discovery, rules, skill-read receipts, learned facts, the 60-file cap, exact token totals and cache evidence, owner-change/retry/review classification, model suggestions, empty usage and invalid requests.
- `npm test`: 76 tests passed, 0 failed, 0 skipped.
- `node --check` passed for every UI module: app.js, chat.js, diff.js, graph.js and insights.js.
- `node -e "import('./src/server/app.ts').then(()=>console.log('ok'))"` printed `ok`.
- `git diff --check` passed.
- Tests used temporary folders and ephemeral ports. The real server was not started, port 4317 was not used, and the owner's data folder was not read. No push or other worktree changes were made.

A browser was unavailable for visual verification. The actual drawing layout and settling, readability at 300 items, pointer dragging/pinning, background pan, wheel/pinch zoom, keyboard focus and neighbour highlighting, theme contrast, reduced-motion behavior and narrow-screen panel placement remain untested in a browser. No UI tests were added, as requested.

## Commit limitation

The requested `git add -A -- . ':!node_modules'` failed with “Operation not permitted” when Git tried to create its shared worktree `index.lock` outside the writable sandbox. No commit was created. All implementation, API documentation and this report remain on disk. `.build/done-15.md` is ignored by the repository's `.build/` rule and will need `git add -f .build/done-15.md` when staging is available. The existing untracked `node_modules` was left alone.
