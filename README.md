# Foreman

A local queue and plain-file record for coding work. Requires Node 26 and git. There is no build step.

```sh
npm install
npm start
# http://127.0.0.1:4317
npm test
```

`FOREMAN_DATA` selects the data folder (default `./data`, relative to the working directory).
`FOREMAN_PORT` selects the port (default `4317`). The server binds only to `127.0.0.1` and accepts
Host headers for `localhost` and `127.0.0.1`. If a version manager selects an older Node, select Node 26 first.

On an empty data folder, Foreman initializes a separate git repository, ignores `secrets.json`, writes
settings, and seeds the iBird React project without tasks. Initialization never opens the project repo
or runs setup. This brief supplies the server and file contracts; the worker comes next.

See [PLAN.md](PLAN.md) for the data layout, task markdown, states, and HTTP endpoints. The UI integration
contract with response examples is in `.build/api-shapes.md`. Static UI files are served from `src/ui`
with development caching disabled and an index fallback for client routes.

Create a task with JSON (attachments are optional; at most 20, 10 MB each, 16 MB total request):

```sh
curl http://127.0.0.1:4317/api/projects/ibird-react/tasks \
  -H 'Content-Type: application/json' \
  -d '{"title":"Keep headings visible","request":"Scroll the tapped section to the top.","attachments":[{"name":"steps.txt","base64":"T3BlbiB0aGUgZ3VpZGUuCg=="}]}'
```

POST responses contain `{ "task": ... }` immediately after saving. No action waits for an agent.
Attachments are stored in the task's `attachments/` folder and downloaded through
`/api/tasks/:id/attachments/:name`. Note PUT bodies are `{ "content": "markdown" }`; filenames end in `.md`.
Errors are `{ "error": "A plain sentence." }` with an HTTP error status.

Generate a separate demo folder containing two projects and all ten task states:

```sh
node scripts/demo-data.ts /tmp/foreman-demo
FOREMAN_DATA=/tmp/foreman-demo npm start
```

The generator refuses folders that already contain tasks. Demo project/worktree paths are illustrative;
it never creates worktrees or edits project repositories.

Worker code should import `ForemanStore`, `transition`, and types from `src/core/index.ts`.
Use `await ForemanStore.open(dir)` and close the store on shutdown. `updateTask(id, callback)` reads and
writes under a per-task process lock. `store.transition(id, action, note?)` saves both task and history;
the exported pure `transition(task, action, note?)` returns `{ ok, task, event }` or a typed action error.
Owner actions follow PLAN.md. Worker actions are `start-planning`, `plan-ready`, `queue` (small only),
`start`, `check`, `ready`, `stuck`. A small task's `plan-ready` action queues it directly.
`more-budget` adds 45 minutes and 2,000,000 tokens before queueing; retry never checks past failures or budget.

`writeRun` saves a receipt and optional prompt/transcript; `recordRun` also appends usage tagged with
`project` and `task`. Call `recordRun` once per run. Receipts allow null `ended`/`exit` for an active run.
Usage date filters apply inclusively to `started`; a date-only `to` includes that whole UTC day.
For a diff, persist `branch`, `base`, `worktree` in task front matter (or labeled Result lines).
Without branch/worktree metadata the diff is empty; an omitted base defaults to `main`.
Git reads never change the checkout and have bounded runtime/output.

All writes use temporary files and rename. JSON-lines histories preserve prior lines. Locks coordinate
writers in this process; a later worker should share this core/store process. External edits notify
through recursive `fs.watch`, with a short file-scan fallback if the OS refuses watching. The notifier is
`store.changes` (`change` events with path and optional task id). SSE uses one shared listener, task
summaries, activity lines, count changes, and a 20-second heartbeat; it disconnects clients that fall behind.

Tests normally use real loopback HTTP. Restricted sandboxes that deny socket binding use paired streams
through Node's actual HTTP server/client parsers; no endpoints or store methods are mocked.
