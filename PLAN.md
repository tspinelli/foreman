# Foreman — plan

This is the original design. Its task states and HTTP endpoints are historical.
See the [README](README.md) for the current workflow and [server routes](src/server/app.ts) for the current API.

Foreman hands coding work to Claude and Codex, keeps track of it across projects, and reports back in
plain words. It replaces the KnowledgeOS Portal with something much lighter.

## What it is for

The owner works 2–3 tasks at a time across several projects, 5–20 tickets a week, mostly while watching,
sometimes from a phone. Foreman removes four pains of using the CLIs directly: juggling parallel
sessions, Jira bookkeeping, repeating project context, and having no record of what was done.

## Principles

1. Claude and Codex do the thinking. Foreman is a queue, a board and a record. No planner state machine.
2. Plain files. Markdown and JSON-lines in git. No database, no Docker, no migrations, no signed app.
3. A retry always runs. History is for diagnosis; it never blocks or re-asks.
4. Ask the owner only for real choices, with buttons that say what they do. Never a blank
   "what should I do instead?" box as the only way forward.
5. Every stop is one plain sentence: what happened, and what the button will do.
6. The worker verifies; the agent's own "done" does not count.
7. Planning scales with the task. A small bug goes straight to code.
8. Subscriptions only (claude and codex CLIs as signed in). Never API keys.
9. Nothing merges, deploys or changes dependencies without the owner.
10. Light testing: tests for the worker's state changes and file contracts only. The real test is tickets.
11. Smallest change that works, for Foreman's own code and for every task it runs: surgical edits, no file
    rewrites or refactors unless the request needs one, the minimum work and the minimum tests for the feature.
    Every agent prompt carries this rule, and the review step treats unrequested rewrites as blocking.

## Layout

```
~/Development/foreman/          code (this repo)
  PLAN.md  README.md  package.json
  src/server/    http server, API, live event stream
  src/worker/    queue, agent runners (claude, codex), verification, usage
  src/core/      file contracts: read/write tasks, projects, events (single source of truth)
  src/ui/        the board (static assets served by the server)
  test/
~/Development/foreman/data/     the owner's data (its own git repo, ignored by the code repo)
  foreman.json                  settings: projects list, model rules, limits
  secrets.json                  Jira and Telegram tokens (mode 600, never committed)
  projects/<project>/
    project.md                  name, repo path, setup script, check commands, rules for agents, Jira board
    notes/*.md                  the project's second brain (agents read before work, add after)
    tasks/<id>-<slug>/
      task.md                   the task: header + request + plan + result
      events.jsonl              append-only log of everything that happened
      runs/<n>/                 one folder per agent run: prompt.md, transcript.jsonl, receipt.json
      attachments/
  usage.jsonl                   one line per agent run
```

Worktrees live outside the data folder: `~/Development/foreman-worktrees/<project>/<task-id>/`.

## Contracts

### Task file (`task.md`)

Front matter (YAML), then markdown sections. Only the worker and the server's API write it; one writer
at a time through `src/core`.

```yaml
id: ibird-0007
project: ibird-react
title: Scroll tapped species sections to the top
state: inbox | planning | plan-ready | queued | running | checking | ready | stuck | done | cancelled
needs_you: false            # true exactly when the owner has an action; drives the "Needs you" list
needs_you_reason: ""        # one plain sentence
source: direct | jira
jira_key: HELP-57           # optional
size: small | medium | large   # set by the plan step; small skips plan approval, except Jira tickets, which always wait for it
steps: [code, check]        # chosen from: research, plan, code, check, review
agent: codex | claude       # executor
model: ""                   # resolved from model rules
budget: { minutes: 45, tokens: 2000000 }
created: 2026-11-14T14:10:00-05:00
updated: 2026-11-14T14:10:00-05:00
```

Sections: `## Request`, `## Plan` (includes **Done when** — how it will be checked),
`## Result` (summary, how to test, branch, worktree path), `## Owner notes`.

### States

```
inbox → planning → plan-ready → queued → running → checking → ready → done
                      (small tasks skip plan-ready)
any → stuck (with reason + offered actions)      any → cancelled
ready → queued (owner comments "change this")    stuck → queued (owner retries; always allowed)
```

`needs_you` is true only in: plan-ready (approve / change), ready (accept / request changes),
stuck (retry / retry with a note / cancel). Budget reached → stuck with "Ran out of its time budget" and
a "Give it more time" button.

### Events (`events.jsonl`)

One JSON object per line: `{ "t": ISO time, "type": string, "text": plain sentence, "data": {...} }`.
`text` is always owner-readable and is what the UI shows. Types include: created, plan-started,
plan-ready, approved, queued, run-started, activity (what the agent is doing now), setup-started,
setup-failed, check-started, check-passed, check-failed, ready, owner-note, retried, stuck, done,
cancelled, limit-paused, limit-resumed.

### Run receipt (`runs/<n>/receipt.json`)

`{ run, agent, model, step, started, ended, exit, tokens: { input, cached, output }, commits: [...],
session_id }`. The same line is appended to `data/usage.jsonl`.

### HTTP API (JSON; the UI and Telegram both use it)

```
GET  /api/overview                     needs-you list, running, recent, per-project counts
GET  /api/projects   GET /api/projects/:p
GET  /api/tasks/:id                    task + events + runs
POST /api/projects/:p/tasks            create (title, request, attachments)
POST /api/tasks/:id/actions/:action    approve | change-plan | retry | accept | request-changes |
                                       cancel | more-budget   body: { note? }
GET  /api/notes/:p   GET/PUT /api/notes/:p/:file
GET  /api/usage?project=&from=&to=
GET  /api/stream                       server-sent events: every task change and activity line
```

Every POST returns at once with the new task state; work happens in the worker. No request waits on
an agent.

## Worker

- Polls task files; runs up to 3 tasks at once (setting), at most one per worktree.
- Per task: create worktree + branch `foreman/<task-id>` → run the project's setup script (failure →
  stuck "Couldn't get the project ready: …", no agent run is started) → run the agent headless
  (`claude -p --output-format stream-json`, `codex exec --json`), fresh session per step → run the
  project's check commands itself → write Result → `ready`.
- Streams a plain "activity" line as the agent works (reading files, editing X, running tests).
- Budget per task (time and tokens). Subscription limit hit → pause the task, resume when it resets.
- Agents get: the task, the project's rules, and the relevant notes. After a task they append what they
  learned to the project's notes (short, deduplicated).
- Model rules (editable table in `foreman.json`): plan/review on a strong model, execute on a cheaper one.

## UI — design contract

Basecamp-like: calm, text-first, obvious. The work of someone who cares.

- **Home**: three stacked sections across all projects — **Needs you**, **Working now**, **Recently
  finished**. If nothing needs the owner, it says so.
- **Project**: its tasks grouped by state, a "New task" box always at the top (title, details, drop
  attachments), notes, usage.
- **Task**: title, one-sentence status, the primary action button(s) directly under it; then Plan,
  live activity, Result (summary, how to test, diff), history. Comment box sends it back to the agent.
- **Notes**: browse and edit a project's notes. **Usage**: tokens by project, task, model, day.
- Status is always words, never a bare icon or id. No hashes or internal ids in the UI.
- A badge only ever names an action that is offered on that card.
- Live: the page updates itself from `/api/stream`; no refresh, no polling spinners.
- Non-blocking: every click responds within 100 ms (optimistic update, then confirmation); long work
  shows as activity lines, never a frozen page. Errors appear inline, next to what caused them.
- Responsive from phone to wide desktop; keyboard reachable; visible focus; respects reduced motion;
  light and dark; contrast AA.
- No framework build step: server-rendered HTML shell + ES modules + one CSS file with design tokens.

## Stages (each has a pass/fail test)

1. **Core loop** — projects, direct tasks with attachments, plan → approve → run → check → ready,
   retry, live board, usage per run. *Test: HELP-57 and four more real iBird tickets finish without rescue.*
2. **Jira** — link boards, pick a ticket, sync status and comments.
3. **Telegram** — one bot, a topic per project: needs-you alerts, approve/retry buttons, new task by message.
4. **Notes** — capture learnings after tasks, web/PDF clipping, usage reduction; Obsidian-compatible links.
5. **Polish** — model rules tuning, simulator screenshots in results, weekly lessons review.

After stage 1: one week of real tickets. If it isn't clearly better than the CLI plus a notes folder,
stop and keep only the notes and the Jira connection.

## Not building

Agent swarms, workflow-graph engines, spec frameworks, auto-merge, sandboxes/Docker, video replay,
a database, a Mac app.

## Backlog

- [ ] **Redo an undone task.** Offer Redo while its undo is unreleased. Revert the undo through normal landing checks. When it lands, clear the original task’s Undone marker, include it in the next build, and apply the normal Jira done flow when that build is cut.
