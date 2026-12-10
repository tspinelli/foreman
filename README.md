# Foreman

Foreman is a local board for coding work. You describe a task (or pick a Jira ticket); headless Claude and
Codex plan it and change the code in their own copy of the repository. Foreman runs the project's checks; you try
the result, accept it, and Foreman lands it as one commit. It also cuts releases, keeps per-project notes,
rules and skills for the agents, and tracks token use. Everything it knows is plain files under `data/`.

- **Code** lives in this repository. **Your data** (`data/`: projects, tasks, notes, settings) is a separate
  git repository that this one ignores; `data/secrets.json` (Jira and Telegram tokens) is never committed anywhere.
- **Working copies** are disposable, large git worktrees kept outside the code and data folders, in
  `~/Development/foreman-worktrees` by default. Foreman leaves Time Machine settings to you and has no warning
  for the working-copies folder.
  To exclude it, go to System Settings › General › Time Machine › Options, choose Add and select the folder.
- Agents run on your Claude and ChatGPT subscriptions through their CLIs; API keys are stripped from every
  command Foreman starts.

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
settings, and opens the Set up Foreman checklist. No project is created until you add your own.
You can return to the checklist from Settings. `npm start` runs the server and worker in the same process.
Set `FOREMAN_WORKER=off` to serve the board without executing tasks (demos and server tests).

See [PLAN.md](PLAN.md) for the data layout, task markdown, states, and HTTP endpoints. The UI integration
contract with response examples is in `.build/api-shapes.md`. Static UI files are served from `src/ui`
with development caching disabled and an index fallback for client routes.

After adding a project, replace `your-project` with its ID to create a task with JSON.
Attachments are optional (at most 20, 10 MB each, 16 MB total request).

```sh
curl http://127.0.0.1:4317/api/projects/your-project/tasks \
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
FOREMAN_WORKER=off FOREMAN_DATA=/tmp/foreman-demo npm start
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


## Running work

Sign in to `claude` and `codex` on this Mac first. Foreman uses those subscriptions: child environments
remove API keys, auth/access tokens, cloud provider selectors and alternate API endpoints. It does not
open credential files. Claude is forced to Claude subscription login and Codex to ChatGPT login.

New tasks are planned read-only. Small plans queue automatically; other plans wait for approval.
Code runs in `~/Development/foreman-worktrees/<project>/<task-id>` on `foreman/<task-id>`, based on the
default branch's current local commit (origin/HEAD selects its name; its local remote-tracking ref is
used if the local branch is absent, with main/master fallbacks).
The source checkout is never switched. Set a local main/master branch or origin/HEAD before queueing.
The project subdirectory must resolve inside the worktree. Foreman prepares dependencies, nested packages, CocoaPods and generated files before any task agent runs. A preparation
failure creates no code-run folder. An earlier planning run, if any, remains recorded.

The worker runs every project check itself, gives failing checks one fix attempt, and compares remaining
failures with the immutable base in a separate temporary worktree. A failing baseline setup is an error,
not evidence of an existing check failure. Review, when requested by the plan, gets one separate fix
attempt followed by checks and another review. Remaining uncommitted agent changes are saved by the
worker in a local commit before checks; configure git name/email in the repository. The worker never
pushes, merges or deploys. Dependency changes must be disclosed in the agent's result.

Retry, request changes and more budget use the same worktree with fresh sessions. Previous failures
never veto a retry. Accept removes the worktree and keeps its branch; unexpected dirty files prevent
removal and are reported in history. Cancel terminates the process group and keeps both worktree and
branch. Shutdown stops running children and leaves resumable task state. After a crash, recorded live
process groups are reconciled before recovery. Verified surviving groups are stopped; if process
identity cannot be checked, Foreman waits for the old group to exit rather than risk a second writer.

Budgets count execution time (including setup/checks) and input plus output tokens across runs since
the last owner action. Cached tokens are an input subset, not added twice. Time/token checkpoints,
uncompleted fixes and CLI pauses are saved in task front matter. CLI pauses release concurrency slots;
limits and sign-in failures retry after 15 minutes or a reported reset timestamp. Other CLI work can
continue. Token enforcement happens when the CLI reports usage, often at the end of a turn; a CLI
cannot be stopped at a token count it has not yet reported. Each agent step saves prompt, complete
JSONL transcript and receipt; usage has one line per completed/interrupted run. Restart reconstructs
incomplete receipts from their saved transcript.

## Worker settings

Edit `foreman.json` (existing array `model_rules` and `limits.max_parallel` remain supported):

```json
{
  "projects": ["my-project"],
  "model_rules": {
    "plan": {"agent": "claude", "model": "opus"},
    "execute": {"agent": "codex", "model": "gpt-6.1-sol"},
    "review": {"agent": "claude", "model": "opus"}
  },
  "concurrency": 3,
  "limits": {"max_parallel": 3},
  "budget": {"minutes": 45, "tokens": 2000000},
  "worker": {"stagger_ms": 2500, "poll_ms": 250}
}
```

An empty model uses the CLI default. A project's YAML front matter can override any step with the same
`model_rules` object. Global defaults apply to omitted steps. Settings are read between steps.
`worker.worktree_root` can select an absolute alternative worktree directory. For tests or a vetted
wrapper, `worker.executables` selects commands, e.g.
`{"codex":{"command":"/absolute/path/to/node","args":["/absolute/path/to/fake-agent.mjs"]}}`.
The wrapper receives the normal CLI flags and stdin and must emit that agent's event format.

Claude always uses print/stream-json/verbose, `dontAsk`, and `--permission-prompts none`.
Safe/restricted mode disables customizations and confines file tools to working directories; user,
project and local settings and external MCP servers are excluded. Planning/review allow only
`Read,Glob,Grep` (no shell or edit tools). Execution also pre-approves `Edit,Write,Bash`, with Claude's
shell sandbox enabled and unsandboxed fallback disabled. Its write allowance includes the worktree,
CLI temporary locations and the repository's shared git metadata for local commits. Codex uses
`-a never exec --json --ignore-user-config --disable plugins`, with `-s read-only` for planning/review and
`-s workspace-write` for execution; shared git metadata is added as a writable directory. Neither CLI
can ask the owner an interactive question. The agent prompt prohibits pushes, merges, deployments,
credential access and work outside the worktree (except local git metadata). Those behavioral rules
are instructions to the agent; a pre-approved Bash tool is not a command-by-command security filter.
Task prompts prohibit agents from building, installing or launching apps, simulators and dev servers. Device verification is a normal “Needs a device check” result for the owner’s Try it.

Project setup/check commands are trusted owner-configured shell commands, run with closed stdin,
CI mode and credential-stripped environments; Foreman does not add a separate OS sandbox to them.

Prepared files are cached under `data/cache/prepared/<project>/<input-hash>` and cloned into task copies. Project settings show the detected folders, editable commands and native inputs, storage size and a clear button. Try it chooses the fast command for non-native changes. Full builds queue, keep complete logs and duration, and receive `FOREMAN_BUILD_DIR` under `data/cache/builds/<project>`. Direct xcodebuild commands receive `-derivedDataPath` when absent; wrapper scripts must use `FOREMAN_BUILD_DIR` themselves. Build failures show the error evidence, full log, repairs, Terminal reproduction commands and an optional read-only agent diagnosis.

Run the isolated end-to-end trial outside a restricted sandbox after signing in:

```sh
node scripts/worker-trial.ts
```

It creates only temporary repositories/data/worktrees, creates its task over HTTP, checks the final
diff/result/receipts/usage, and records `.build/brief-2-real-trial.json`. It keeps artifacts for inspection.
`node scripts/worker-trial.ts --fake` checks the same harness with the configured fake executable and
writes a separately labeled report. Automated tests never invoke the real CLIs or the owner’s project repositories.

## Start at login (macOS)

With Node 26 selected, run `npm run install-login-item`. It writes
`~/Library/LaunchAgents/dev.foreman.plist` for this checkout and the current Node executable,
creates `data/logs/`, and prints one `launchctl bootstrap` command. Stop any manually started
Foreman before running that printed command yourself. The agent starts at login, restarts after
an exit, and writes stdout/stderr to `data/logs/foreman.out.log` and `foreman.err.log`.
Its PATH includes `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin` and your current PATH so
signed-in Claude/Codex executables remain discoverable. Re-run the installer if Node or the checkout moves.

To remove it, run `npm run uninstall-login-item`, then run its printed `launchctl bootout` command
to stop the loaded service. Both scripts only manage the plist and print commands; neither runs
launchctl. Installing an already loaded agent requires booting it out before bootstrapping again.

## Jira connection

In Settings, connect your Jira Cloud site (`https://your-site.atlassian.net`), email and Atlassian
API token. Foreman verifies the account before saving. Secrets live only in the selected data
folder's git-ignored `secrets.json` (mode 600); GET settings returns public metadata only.
Link a project's `jira.project` to `HELP` through the project API or `project.md`. Browse open tickets
with `GET /api/projects/:p/jira/tickets`, then import one with
`POST /api/projects/:p/jira/tickets/HELP-57/import`. `?refresh=1` refreshes the 60-second cache.
Repeated imports reuse the same task. Only explicitly public customer comments are imported;
image downloads are capped at ten files and 15 MB each.

Foreman writes internal comments only: first start, result/how to test, acceptance and cancellation.
It attempts an available In Progress transition on first start and never resolves or closes tickets.
Set `jira.sync: false` in a project to disable writes. Connection or permission failures appear in
that task's history and do not fail the work. The API token needs issue read/comment/transition and
attachment read permissions for HELP, with permission to create internal Service Management comments.
Disconnect with `DELETE /api/settings/jira`. Exact payloads are in `.build/api-shapes.md`.

## Telegram connection

1. Create one bot with **@BotFather** → `/newbot`. Paste its token into Foreman's Settings → Telegram
   and connect. The response supplies the bot username and a six-digit pairing code; tokens are never
   included in GET settings.
2. Choose one chat. For a group, enable **Topics**, add the bot as an administrator with **Manage Topics**
   and **Send Messages** permissions. Pair directly in that group. For a private chat, open the bot and
   pair there instead. Send `/pair <code>` from your own Telegram account and wait for **Paired.**
   The first matching sender becomes the only owner; other users are ignored silently. Reconnect the
   token in Settings to reset pairing or switch chat.
3. For a forum group, create a task in Foreman and let it reach a needs-you state. The bot creates that
   project's topic on demand. Create new work there with `/new Fix scrolling`, followed by the request
   on new lines. In private chat use `/new ibird-react: Fix scrolling`. Attach a photo to that command
   or reply with a photo to the original command or the bot's task message. If the bot cannot receive
   replies to other users' messages, disable its privacy mode with BotFather `/setprivacy` and re-add
   it to the group; only the paired owner is still obeyed.
4. Use the needs-you buttons to approve/change plans, accept/request changes, retry, add budget or cancel.
   A note button asks you to reply to its prompt; replying text to any task message also supplies a note
   for its current needs-you state. Used buttons are removed. `/status` lists needs-you and working-now
   tasks; `/tickets` in a project topic lists open linked Jira tickets with Import buttons. In a private
   chat use `/tickets ibird-react`.

The app must stay running for long polling; no webhook, public port or tunnel is needed. There are no
activity-line alerts. `done` sends a short message. Pairing, topic ids, polling offsets and connection
credentials survive restart in private secrets; plain `telegram-state.json` preserves task-message
routing and notification deduplication. Disconnect with `DELETE /api/settings/telegram`.

## Skills and agents from links

In a project's Context view, paste an HTTPS or SSH git link, or a GitHub, Bitbucket or GitLab
folder/file link. Foreman uses this Mac's existing git sign-in, including private repositories;
there is no token field. A direct HTTPS markdown file also works. Evaluation uses one agent run;
“Add without evaluating” fetches one skill without an agent run. Both create proposals for approval.

Skills include regular companion files and executable permissions, with file sizes, text previews
and file/line cautions before approval. Symlinks, dependency folders and caches are skipped. Limits
are 60 candidates, 40 files and 2 MB per skill, 512 KB per skill file, and a 60-second / 50 MB git
acquisition. Oversized skills remain visible but cannot be proposed. Saved evaluations are bounded
at 16 MB; larger payloads are reacquired at the recorded commit, and a moved ref requires re-evaluation.
