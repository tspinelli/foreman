# Developing Foreman

See the [owner guide](../README.md) to install and use Foreman. The [original design](../PLAN.md) is historical.

## Source and HTTP

The server and worker start in the same process. The browser loads static files from [src/ui](../src/ui).
Client routes fall back to the UI index. See [server routes](../src/server/app.ts) for the current API.

A task is saved before its create response is sent. The worker runs it asynchronously.
A create response contains `{ "task": ... }`. Attachments live in the task's `attachments/` folder
and can be downloaded at `/api/tasks/:id/attachments/:name`. The store accepts up to 20 attachments,
at most 10 MB each, and HTTP JSON bodies are limited to 16 MB including encoding overhead.
Note PUT bodies use `{ "content": "markdown" }`. Errors use `{ "error": "A plain sentence." }`
with an HTTP error status.

## Store and runs

Import `ForemanStore`, `transition` and types from [the core entry point](../src/core/index.ts).
Open with `ForemanStore.open(dir)` and close the store on shutdown. `updateTask(id, callback)`
reads and writes under a per-task process lock. `store.transition(id, action, note?)` saves
the task and appends its history. The pure `transition(task, action, note?)` computes the same
change without I/O.

`writeRun` saves a receipt and optional prompt or transcript. Use `recordRun` once for a completed
or interrupted run to save its receipt and append usage tagged with the task and project. Active
receipts can have null `ended` and `exit`. Usage filters compare `started` inclusively. A date-only
end includes the whole UTC day. Record `branch`, `base` and `worktree` in task metadata for diffs.

The store uses atomic file replacement and in-process writer locks. It reports changes through
`store.changes`, using recursive file watchers and a scan fallback. The
[event stream](../src/server/stream.ts) uses one shared store listener for SSE clients. It carries
task and activity updates, sends a heartbeat every 20 seconds and disconnects lagging clients.

## Checks and demo data

Use Node 26 or later. There is no build step. The repository's scripts and dependencies are
listed in [package.json](../package.json).

```sh
npm ci --ignore-scripts
npm run types
npm test
node --test test/readme.test.ts
```

Follow [AGENTS.md](../AGENTS.md) when running checks as an agent. HTTP tests can use real loopback
or [paired streams](../test/http-fixture.ts) that exercise Node's HTTP parsers without binding a port.

For a manual demo, pick a spare port and use a fresh temporary folder:

```sh
demo=$(mktemp -d)
node scripts/demo-data.ts "$demo/data"
FOREMAN_WORKER=off FOREMAN_DATA="$demo/data" FOREMAN_CACHE="$demo/cache" FOREMAN_PORT=4320 npm start
```

The [demo generator](../scripts/demo-data.ts) writes sample records. The project and worktree paths
in the records are illustrative.
