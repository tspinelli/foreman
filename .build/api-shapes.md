# Brief 1 — exact API response examples

All API routes return JSON except attachment downloads and the SSE stream. Dates below are illustrative ISO timestamps. Arrays may be empty. Optional task fields `jira_key`, `branch`, `base`, `worktree` and optional project `jira: {site, project}` are omitted when unset. All other fields in the task examples are present. Static files use their own content types.

POST and PUT requests use `Content-Type: application/json`. Task creation returns 201; all other successful JSON routes return 200.

## GET /api/overview

A complete example for a data folder with one ready task. Working-now includes planning, queued, running and checking. Recent contains the last 20 done/cancelled tasks, newest first. Counts include every state.

```json
{
  "needs_you": [
    {
      "id": "ibird-0005",
      "project": "ibird-react",
      "title": "Describe photos for screen readers",
      "state": "ready",
      "needs_you": true,
      "needs_you_reason": "Accept the work or ask for changes.",
      "source": "direct",
      "size": "medium",
      "steps": [
        "plan",
        "code",
        "check"
      ],
      "agent": "codex",
      "model": "",
      "budget": {
        "minutes": 45,
        "tokens": 2000000
      },
      "created": "2026-11-14T19:18:53.510Z",
      "updated": "2026-11-14T19:18:53.540Z",
      "request": "Read the bird name and view angle when a species photo receives focus.",
      "plan": "1. Reproduce the behavior using the existing screen.\n2. Reuse the current component and keep the change small.\n3. Run the project checks.\n\n**Done when**: the requested behavior works on phone and tablet, and all project checks pass.",
      "result": "Updated the existing screen and checked the requested behavior.\n\nHow to test: open the guide on phone and tablet and repeat the steps in Request.\n\nProject checks passed.\n\nBranch: `foreman/ibird-0005`\nBase: `main`\nWorktree: `/private/tmp/foreman-demo-worktrees/ibird-0005`",
      "owner_notes": "",
      "attachments": [
        {
          "name": "reproduction.txt",
          "url": "/api/tasks/ibird-0005/attachments/reproduction.txt"
        }
      ]
    }
  ],
  "running": [],
  "recent": [],
  "projects": [
    {
      "id": "ibird-react",
      "name": "iBird React",
      "counts": {
        "inbox": 0,
        "planning": 0,
        "plan-ready": 0,
        "queued": 0,
        "running": 0,
        "checking": 0,
        "ready": 1,
        "stuck": 0,
        "done": 0,
        "cancelled": 0
      },
      "total": 1
    }
  ]
}
```

## GET /api/projects

```json
{
  "projects": [
    {
      "name": "iBird React",
      "repo": "/Users/anthonyspinelli/Development/MWG",
      "subdir": "ibird-react",
      "setup": "npm ci --ignore-scripts",
      "checks": [
        "npx tsc --noEmit"
      ],
      "agent": "codex",
      "id": "ibird-react",
      "rules": ""
    }
  ]
}
```

## GET /api/projects/:p

```json
{
  "project": {
    "name": "iBird React",
    "repo": "/Users/anthonyspinelli/Development/MWG",
    "subdir": "ibird-react",
    "setup": "npm ci --ignore-scripts",
    "checks": [
      "npx tsc --noEmit"
    ],
    "agent": "codex",
    "id": "ibird-react",
    "rules": ""
  },
  "tasks": [
    {
      "id": "ibird-0001",
      "project": "ibird-react",
      "title": "Keep tapped species headings visible",
      "state": "inbox",
      "needs_you": false,
      "needs_you_reason": "",
      "source": "direct",
      "size": "medium",
      "steps": [
        "plan",
        "code",
        "check"
      ],
      "agent": "codex",
      "model": "",
      "budget": {
        "minutes": 45,
        "tokens": 2000000
      },
      "created": "2026-11-14T19:18:53.337Z",
      "updated": "2026-11-14T19:18:53.346Z",
      "request": "When I tap Description, scroll that heading to the top without moving the tab bar.",
      "plan": "1. Reproduce the behavior using the existing screen.\n2. Reuse the current component and keep the change small.\n3. Run the project checks.\n\n**Done when**: the requested behavior works on phone and tablet, and all project checks pass.",
      "result": "",
      "owner_notes": "",
      "attachments": [
        {
          "name": "reproduction.txt",
          "url": "/api/tasks/ibird-0001/attachments/reproduction.txt"
        }
      ]
    }
  ]
}
```

## GET /api/tasks/:id

```json
{
  "task": {
    "id": "ibird-0001",
    "project": "ibird-react",
    "title": "Keep tapped species headings visible",
    "state": "inbox",
    "needs_you": false,
    "needs_you_reason": "",
    "source": "direct",
    "size": "medium",
    "steps": [
      "plan",
      "code",
      "check"
    ],
    "agent": "codex",
    "model": "",
    "budget": {
      "minutes": 45,
      "tokens": 2000000
    },
    "created": "2026-11-14T19:18:53.337Z",
    "updated": "2026-11-14T19:18:53.346Z",
    "request": "When I tap Description, scroll that heading to the top without moving the tab bar.",
    "plan": "1. Reproduce the behavior using the existing screen.\n2. Reuse the current component and keep the change small.\n3. Run the project checks.\n\n**Done when**: the requested behavior works on phone and tablet, and all project checks pass.",
    "result": "",
    "owner_notes": "",
    "attachments": [
      {
        "name": "reproduction.txt",
        "url": "/api/tasks/ibird-0001/attachments/reproduction.txt"
      }
    ]
  },
  "events": [
    {
      "t": "2026-11-14T19:18:53.337Z",
      "type": "created",
      "text": "Created the task.",
      "data": {}
    }
  ],
  "runs": []
}
```

## POST /api/projects/:p/tasks

Body: `{"title":"Keep tapped species headings visible","request":"Scroll the tapped heading into view.","attachments":[{"name":"reproduction.txt","base64":"T3BlbiB0aGUgZ3VpZGUuCg=="}]}`. Attachments optional; stored under the task folder. A new task always starts in inbox.

```json
{
  "task": {
    "id": "ibird-0001",
    "project": "ibird-react",
    "title": "Keep tapped species headings visible",
    "state": "inbox",
    "needs_you": false,
    "needs_you_reason": "",
    "source": "direct",
    "size": "medium",
    "steps": [
      "plan",
      "code",
      "check"
    ],
    "agent": "codex",
    "model": "",
    "budget": {
      "minutes": 45,
      "tokens": 2000000
    },
    "created": "2026-11-14T19:18:53.337Z",
    "updated": "2026-11-14T19:18:53.346Z",
    "request": "Scroll the tapped heading into view.",
    "plan": "",
    "result": "",
    "owner_notes": "",
    "attachments": [
      {
        "name": "reproduction.txt",
        "url": "/api/tasks/ibird-0001/attachments/reproduction.txt"
      }
    ]
  }
}
```

## POST /api/tasks/:id/actions/approve

Body: `{"note":"Please also cover landscape."}` (note optional). The example shows the updated task; supplied owner notes are retained.

```json
{
  "task": {
    "id": "ibird-0001",
    "project": "ibird-react",
    "title": "Keep tapped species headings visible",
    "state": "queued",
    "needs_you": false,
    "needs_you_reason": "",
    "source": "direct",
    "size": "medium",
    "steps": [
      "plan",
      "code",
      "check"
    ],
    "agent": "codex",
    "model": "",
    "budget": {
      "minutes": 45,
      "tokens": 2000000
    },
    "created": "2026-11-14T19:18:53.337Z",
    "updated": "2026-11-14T19:18:53.346Z",
    "request": "When I tap Description, scroll that heading to the top without moving the tab bar.",
    "plan": "1. Reproduce the behavior using the existing screen.\n2. Reuse the current component and keep the change small.\n3. Run the project checks.\n\n**Done when**: the requested behavior works on phone and tablet, and all project checks pass.",
    "result": "",
    "owner_notes": "Please also cover landscape.",
    "attachments": [
      {
        "name": "reproduction.txt",
        "url": "/api/tasks/ibird-0001/attachments/reproduction.txt"
      }
    ]
  }
}
```

## POST /api/tasks/:id/actions/change-plan

Body: `{"note":"Please also cover landscape."}` (note optional). The example shows the updated task; supplied owner notes are retained.

```json
{
  "task": {
    "id": "ibird-0001",
    "project": "ibird-react",
    "title": "Keep tapped species headings visible",
    "state": "planning",
    "needs_you": false,
    "needs_you_reason": "",
    "source": "direct",
    "size": "medium",
    "steps": [
      "plan",
      "code",
      "check"
    ],
    "agent": "codex",
    "model": "",
    "budget": {
      "minutes": 45,
      "tokens": 2000000
    },
    "created": "2026-11-14T19:18:53.337Z",
    "updated": "2026-11-14T19:18:53.346Z",
    "request": "When I tap Description, scroll that heading to the top without moving the tab bar.",
    "plan": "1. Reproduce the behavior using the existing screen.\n2. Reuse the current component and keep the change small.\n3. Run the project checks.\n\n**Done when**: the requested behavior works on phone and tablet, and all project checks pass.",
    "result": "",
    "owner_notes": "Please also cover landscape.",
    "attachments": [
      {
        "name": "reproduction.txt",
        "url": "/api/tasks/ibird-0001/attachments/reproduction.txt"
      }
    ]
  }
}
```

## POST /api/tasks/:id/actions/retry

Body: `{"note":"Please also cover landscape."}` (note optional). The example shows the updated task; supplied owner notes are retained.

```json
{
  "task": {
    "id": "ibird-0001",
    "project": "ibird-react",
    "title": "Keep tapped species headings visible",
    "state": "queued",
    "needs_you": false,
    "needs_you_reason": "",
    "source": "direct",
    "size": "medium",
    "steps": [
      "plan",
      "code",
      "check"
    ],
    "agent": "codex",
    "model": "",
    "budget": {
      "minutes": 45,
      "tokens": 2000000
    },
    "created": "2026-11-14T19:18:53.337Z",
    "updated": "2026-11-14T19:18:53.346Z",
    "request": "When I tap Description, scroll that heading to the top without moving the tab bar.",
    "plan": "1. Reproduce the behavior using the existing screen.\n2. Reuse the current component and keep the change small.\n3. Run the project checks.\n\n**Done when**: the requested behavior works on phone and tablet, and all project checks pass.",
    "result": "",
    "owner_notes": "Please also cover landscape.",
    "attachments": [
      {
        "name": "reproduction.txt",
        "url": "/api/tasks/ibird-0001/attachments/reproduction.txt"
      }
    ]
  }
}
```

## POST /api/tasks/:id/actions/accept

Body: `{"note":"Please also cover landscape."}` (note optional). The example shows the updated task; supplied owner notes are retained.

```json
{
  "task": {
    "id": "ibird-0001",
    "project": "ibird-react",
    "title": "Keep tapped species headings visible",
    "state": "done",
    "needs_you": false,
    "needs_you_reason": "",
    "source": "direct",
    "size": "medium",
    "steps": [
      "plan",
      "code",
      "check"
    ],
    "agent": "codex",
    "model": "",
    "budget": {
      "minutes": 45,
      "tokens": 2000000
    },
    "created": "2026-11-14T19:18:53.337Z",
    "updated": "2026-11-14T19:18:53.346Z",
    "request": "When I tap Description, scroll that heading to the top without moving the tab bar.",
    "plan": "1. Reproduce the behavior using the existing screen.\n2. Reuse the current component and keep the change small.\n3. Run the project checks.\n\n**Done when**: the requested behavior works on phone and tablet, and all project checks pass.",
    "result": "",
    "owner_notes": "Please also cover landscape.",
    "attachments": [
      {
        "name": "reproduction.txt",
        "url": "/api/tasks/ibird-0001/attachments/reproduction.txt"
      }
    ]
  }
}
```

## POST /api/tasks/:id/actions/request-changes

Body: `{"note":"Please also cover landscape."}` (note optional). The example shows the updated task; supplied owner notes are retained.

```json
{
  "task": {
    "id": "ibird-0001",
    "project": "ibird-react",
    "title": "Keep tapped species headings visible",
    "state": "queued",
    "needs_you": false,
    "needs_you_reason": "",
    "source": "direct",
    "size": "medium",
    "steps": [
      "plan",
      "code",
      "check"
    ],
    "agent": "codex",
    "model": "",
    "budget": {
      "minutes": 45,
      "tokens": 2000000
    },
    "created": "2026-11-14T19:18:53.337Z",
    "updated": "2026-11-14T19:18:53.346Z",
    "request": "When I tap Description, scroll that heading to the top without moving the tab bar.",
    "plan": "1. Reproduce the behavior using the existing screen.\n2. Reuse the current component and keep the change small.\n3. Run the project checks.\n\n**Done when**: the requested behavior works on phone and tablet, and all project checks pass.",
    "result": "",
    "owner_notes": "Please also cover landscape.",
    "attachments": [
      {
        "name": "reproduction.txt",
        "url": "/api/tasks/ibird-0001/attachments/reproduction.txt"
      }
    ]
  }
}
```

## POST /api/tasks/:id/actions/cancel

Body: `{"note":"Please also cover landscape."}` (note optional). The example shows the updated task; supplied owner notes are retained.

```json
{
  "task": {
    "id": "ibird-0001",
    "project": "ibird-react",
    "title": "Keep tapped species headings visible",
    "state": "cancelled",
    "needs_you": false,
    "needs_you_reason": "",
    "source": "direct",
    "size": "medium",
    "steps": [
      "plan",
      "code",
      "check"
    ],
    "agent": "codex",
    "model": "",
    "budget": {
      "minutes": 45,
      "tokens": 2000000
    },
    "created": "2026-11-14T19:18:53.337Z",
    "updated": "2026-11-14T19:18:53.346Z",
    "request": "When I tap Description, scroll that heading to the top without moving the tab bar.",
    "plan": "1. Reproduce the behavior using the existing screen.\n2. Reuse the current component and keep the change small.\n3. Run the project checks.\n\n**Done when**: the requested behavior works on phone and tablet, and all project checks pass.",
    "result": "",
    "owner_notes": "Please also cover landscape.",
    "attachments": [
      {
        "name": "reproduction.txt",
        "url": "/api/tasks/ibird-0001/attachments/reproduction.txt"
      }
    ]
  }
}
```

## POST /api/tasks/:id/actions/more-budget

Body: `{"note":"Please also cover landscape."}` (note optional). The example shows the updated task; supplied owner notes are retained.

```json
{
  "task": {
    "id": "ibird-0001",
    "project": "ibird-react",
    "title": "Keep tapped species headings visible",
    "state": "queued",
    "needs_you": false,
    "needs_you_reason": "",
    "source": "direct",
    "size": "medium",
    "steps": [
      "plan",
      "code",
      "check"
    ],
    "agent": "codex",
    "model": "",
    "budget": {
      "minutes": 90,
      "tokens": 4000000
    },
    "created": "2026-11-14T19:18:53.337Z",
    "updated": "2026-11-14T19:18:53.346Z",
    "request": "When I tap Description, scroll that heading to the top without moving the tab bar.",
    "plan": "1. Reproduce the behavior using the existing screen.\n2. Reuse the current component and keep the change small.\n3. Run the project checks.\n\n**Done when**: the requested behavior works on phone and tablet, and all project checks pass.",
    "result": "",
    "owner_notes": "Please also cover landscape.",
    "attachments": [
      {
        "name": "reproduction.txt",
        "url": "/api/tasks/ibird-0001/attachments/reproduction.txt"
      }
    ]
  }
}
```

## GET /api/tasks/:id/diff

Empty when there is no recorded branch/worktree or the branch does not exist. Otherwise `diff` is the unified diff text, such as `diff --git a/file.ts b/file.ts\n...\n`. Worker may record optional front-matter fields `branch`, `base`, `worktree` or matching Result lines; missing base defaults to main.

```json
{
  "diff": ""
}
```

## GET /api/tasks/:id/attachments/:name

Raw bytes, not JSON. Example `GET /api/tasks/ibird-0001/attachments/reproduction.txt` returns `Content-Type: text/plain; charset=utf-8` and:

```text
Open a species page, rotate the phone, then tap the section heading.
```

## GET /api/notes/:p

```json
{
  "notes": [
    {
      "file": "scrolling.md",
      "content": "# Species navigation\n\nThe section list shares its scroll container with the details pane. Measure headings after images finish loading.\n",
      "updated": "2026-11-14T19:18:53.331Z"
    }
  ]
}
```

## GET /api/notes/:p/:file

```json
{
  "file": "scrolling.md",
  "content": "# Species navigation\n\nThe section list shares its scroll container with the details pane. Measure headings after images finish loading.\n",
  "updated": "2026-11-14T19:18:53.331Z"
}
```

## PUT /api/notes/:p/:file

Creates/replaces a markdown note. Body: `{"content":"# Species navigation\n"}`.

```json
{
  "file": "scrolling.md",
  "content": "# Species navigation\n",
  "updated": "2026-11-14T19:22:54.883Z"
}
```

## GET /api/usage?project=&from=&to=

Usage is the run receipt plus `project` and `task` tags. Filters are optional and inclusive, based on `started`. A date-only `to` includes that whole UTC day. Active receipts may have null ended/exit.

```json
{
  "usage": [
    {
      "run": 1,
      "agent": "claude",
      "model": "subscription-default",
      "step": "code",
      "started": "2026-11-14T19:03:53.452Z",
      "ended": null,
      "exit": null,
      "tokens": {
        "input": 22800,
        "cached": 8000,
        "output": 3200
      },
      "commits": [],
      "session_id": "demo-field-0002",
      "project": "field-guide",
      "task": "field-0002"
    },
    {
      "run": 1,
      "agent": "codex",
      "model": "subscription-default",
      "step": "code",
      "started": "2026-11-14T19:00:53.497Z",
      "ended": "2026-11-14T19:02:53.497Z",
      "exit": 0,
      "tokens": {
        "input": 24000,
        "cached": 8000,
        "output": 3400
      },
      "commits": [],
      "session_id": "demo-ibird-0004",
      "project": "ibird-react",
      "task": "ibird-0004"
    },
    {
      "run": 1,
      "agent": "codex",
      "model": "subscription-default",
      "step": "code",
      "started": "2026-11-14T18:57:53.544Z",
      "ended": "2026-11-14T18:59:53.544Z",
      "exit": 0,
      "tokens": {
        "input": 25200,
        "cached": 8000,
        "output": 3600
      },
      "commits": [],
      "session_id": "demo-ibird-0005",
      "project": "ibird-react",
      "task": "ibird-0005"
    },
    {
      "run": 1,
      "agent": "claude",
      "model": "subscription-default",
      "step": "code",
      "started": "2026-11-14T18:54:53.587Z",
      "ended": "2026-11-14T18:56:53.587Z",
      "exit": 1,
      "tokens": {
        "input": 26400,
        "cached": 8000,
        "output": 3800
      },
      "commits": [],
      "session_id": "demo-field-0003",
      "project": "field-guide",
      "task": "field-0003"
    },
    {
      "run": 1,
      "agent": "codex",
      "model": "subscription-default",
      "step": "code",
      "started": "2026-11-14T18:51:53.635Z",
      "ended": "2026-11-14T18:53:53.635Z",
      "exit": 0,
      "tokens": {
        "input": 27600,
        "cached": 8000,
        "output": 4000
      },
      "commits": [],
      "session_id": "demo-ibird-0006",
      "project": "ibird-react",
      "task": "ibird-0006"
    }
  ],
  "totals": {
    "runs": 5,
    "input": 126000,
    "cached": 40000,
    "output": 18000
  }
}
```

## GET /api/stream

Content-Type: `text/event-stream`. No initial snapshot; fetch overview/task first. A task event contains the full task summary, activity contains `id` and `text`, and overview contains the complete overview object whenever per-project counts change. Native fs.watch detects external edits; a short file-scan fallback is used if the OS refuses watching. Slow clients are disconnected and can reconnect. Heartbeat every 20 seconds. Concrete frames:

```text
event: task
data: {"id":"ibird-0001","project":"ibird-react","title":"Keep tapped species headings visible","state":"inbox","needs_you":false,"needs_you_reason":"","source":"direct","size":"medium","steps":["plan","code","check"],"agent":"codex","model":"","budget":{"minutes":45,"tokens":2000000},"created":"2026-11-14T19:18:53.337Z","updated":"2026-11-14T19:18:53.346Z","request":"When I tap Description, scroll that heading to the top without moving the tab bar.","plan":"1. Reproduce the behavior using the existing screen.\n2. Reuse the current component and keep the change small.\n3. Run the project checks.\n\n**Done when**: the requested behavior works on phone and tablet, and all project checks pass.","result":"","owner_notes":"","attachments":[{"name":"reproduction.txt","url":"/api/tasks/ibird-0001/attachments/reproduction.txt"}]}

event: activity
data: {"id":"ibird-0001","text":"Reading the species screen."}

event: overview
data: {"needs_you":[],"running":[],"recent":[],"projects":[]}

: heartbeat

```

## Actions and errors

approve: plan-ready → queued; change-plan: plan-ready → planning; retry: stuck → queued (always); accept: ready → done; request-changes: ready → queued; cancel: any → cancelled; more-budget: stuck → queued, adds 45 minutes and 2,000,000 tokens. A small task skips approval. Worker actions are available only through core: start-planning, plan-ready, queue (small planning only), start, check, ready, stuck.

Errors use the same shape for every route. 400 invalid input/unknown action, 403 Host/Origin rejected, 404 missing, 405 wrong method, 409 invalid transition, 413 request too large, 415 wrong media type, 500 file/internal failure.

```json
{"error":"That action is not available while the task is inbox."}
```

Attachment names must be unique, plain filenames (no hidden names, slashes or symlinks). At most 20 attachments, each ≤10 MB; total JSON request ≤16 MB. Note filenames must end in .md. Task ids are project-short plus a four-digit counter; source and size default to direct and medium until the worker plans it. Model rules initially empty; worker resolves the model later.

# Brief 3 — Part A (projects and settings)

## POST /api/repo-check
Body `{"path":"~/Development/example/app"}`. Invalid folders/repos return HTTP 200 with
`{"ok":false,"error":"That folder is not a git repository."}`.
Example success:
```json
{"ok":true,"repo":"/Users/owner/Development/example","subdir":"app","name":"app","branches":["develop","main"],"current":"develop","suggestion":{"setup":"npm ci --ignore-scripts","checks":["npx tsc --noEmit"]}}
```
Suggestions inspect the selected folder. Lockfile precedence: npm, pnpm, yarn. Watch/interactive test
scripts are excluded; safe test scripts suggest `npm test`.

## POST /api/projects
Body `{"name":"Example","repo":"/tmp/example","base":"main","subdir":"","setup":"","checks":[],"agent":"codex","rules":"","jira":{"project":"HELP"}}`.
Returns 201 (ids are unique slugs; repeated names get numeric suffixes):
```json
{"project":{"id":"example","name":"Example","repo":"/tmp/example","base":"main","subdir":"","setup":"","checks":[],"agent":"codex","rules":"","jira":{"project":"HELP"}}}
```
Repo and base are validated; omitted base uses the current branch. No DELETE endpoint.

## PUT /api/projects/:p
Partial body `{"checks":["npm test"],"jira":{"project":"HELP","sync":false}}` returns:
```json
{"project":{"id":"example","name":"Example","repo":"/tmp/example","base":"main","subdir":"","setup":"","checks":["npm test"],"agent":"codex","rules":"","jira":{"project":"HELP","sync":false}}}
```

## GET /api/settings
Global execution settings only. Connections are read from each project (Brief 14); no Jira or Telegram fields:
```json
{"concurrency":3,"model_rules":{"plan":{"agent":"claude","model":"opus"},"execute":{"agent":"codex","model":"gpt-6.1-sol"},"review":{"agent":"claude","model":"opus"}}}
```

## PUT /api/settings
Partial body `{"concurrency":2,"model_rules":{"execute":{"agent":"codex","model":""}}}` returns:
```json
{"concurrency":2,"model_rules":{"plan":{"agent":"claude","model":"opus"},"execute":{"agent":"codex","model":""},"review":{"agent":"claude","model":"opus"}}}
```

## POST /api/projects/:p/tasks (extended)
Optional `jira_key`: body `{"title":"Check scrolling","request":"Reproduce it.","jira_key":"HELP-57"}`.
Returns 201:
```json
{
  "task": {
    "id": "example-0001",
    "project": "example",
    "title": "Check scrolling",
    "state": "inbox",
    "needs_you": false,
    "needs_you_reason": "",
    "source": "direct",
    "jira_key": "HELP-57",
    "size": "medium",
    "steps": [
      "plan",
      "code",
      "check"
    ],
    "agent": "codex",
    "model": "",
    "budget": {
      "minutes": 45,
      "tokens": 2000000
    },
    "created": "2026-11-14T19:18:53.337Z",
    "updated": "2026-11-14T19:18:53.337Z",
    "request": "Reproduce it.",
    "plan": "",
    "result": "",
    "owner_notes": "",
    "attachments": []
  }
}
```

# Brief 3 — Part B (start at login)

No HTTP endpoints change. `npm run install-login-item` generates the owner's LaunchAgent and prints
`launchctl bootstrap gui/$(id -u) "$HOME/Library/LaunchAgents/dev.foreman.plist"` for manual execution.
The uninstall script removes that plist and prints the bootout command; neither script runs launchctl.

# Brief 3 — Part C (Jira)

## PUT /api/projects/:p/jira/connection
Body `{"site":"https://example.atlassian.net","email":"owner@example.com","token":"<API token>"}`.
Verifies `/rest/api/3/myself` before replacing credentials; returns:
```json
{"configured":true,"site":"https://example.atlassian.net","email":"owner@example.com"}
```
Failure (400, nothing saved): `{"error":"Jira didn't accept that: check the site, email and API token."}`.
Tokens are never returned. Stored secrets have mode 600 and are ignored by the data repository.

## DELETE /api/projects/:p/jira/connection
Example response: `{"configured":false}`. Removes only Jira secrets.

## GET /api/projects/:p/jira/tickets?q=&refresh=1
Open issues for the linked project, updated descending, at most 50. Optional text search `q`.
Cached for 60 seconds; `refresh=1` bypasses. `task_id` is included when imported.
```json
{"tickets":[{"key":"HELP-57","title":"Fix scrolling","status":"Waiting for support","type":"Bug","priority":"Medium","reporter":"Customer","updated":"2026-11-14T19:00:00Z","url":"https://example.atlassian.net/browse/HELP-57","task_id":"example-0001"}]}
```
Without credentials: 409 `{"error":"Connect Jira in Project settings first."}`.
Without a project link: 409 `{"error":"Link this project to a Jira project first."}`.

## POST /api/projects/:p/jira/tickets/:key/import
Example `POST /api/projects/example/jira/tickets/HELP-57/import`, body `{}`.
201:
```json
{
  "task": {
    "id": "example-0001",
    "project": "example",
    "title": "Fix scrolling",
    "state": "inbox",
    "needs_you": false,
    "needs_you_reason": "",
    "source": "jira",
    "jira_key": "HELP-57",
    "size": "medium",
    "steps": [
      "plan",
      "code",
      "check"
    ],
    "agent": "codex",
    "model": "",
    "budget": {
      "minutes": 45,
      "tokens": 2000000
    },
    "created": "2026-11-14T19:18:53.337Z",
    "updated": "2026-11-14T19:18:53.337Z",
    "request": "Description\n\n## Comments\n\nCustomer: Please fix it.",
    "plan": "",
    "result": "",
    "owner_notes": "",
    "attachments": []
  }
}
```
Repeated imports return 201 with the existing task. Imports convert ADF to markdown, include explicitly
public customer comments (not internal comments), and download at most ten image attachments, ≤15 MB
per file. Failed/oversized image downloads are noted in task history. Direct HTTP uploads retain their
existing 10 MB limit. Credentials are sent only to the configured Jira site.

Project `jira` accepts `{"project":"HELP","sync":false}` to disable all Jira writes (default on).
Running first time adds an internal start comment and attempts an available In Progress transition;
ready posts Result, done posts “Accepted.”, cancelled posts a cancellation comment. None closes issues.
Sync failures append “Couldn't update Jira: …” and do not affect the saved task state.

# Brief 3 — Part D (Telegram)

## PUT /api/projects/:p/telegram
Body `{"token":"<BotFather bot token>"}` verifies `getMe`, saves private connection details and resets
pairing. Returns (code illustrative):
```json
{"configured":true,"paired":false,"bot_username":"foreman_bot","pairing_code":"482901"}
```
The owner sends `/pair 482901` to this bot in the intended private chat or forum group. First match
wins; the bot replies `Paired.`. Only that Telegram user and paired chat are then obeyed.
`GET /api/projects/:p/connections` reports public connection state; pairing codes appear only while
unpaired. No API returns tokens or owner/chat ids. Verification failures return 400
`{"error":"Telegram didn't accept that: check the bot token."}` without replacing the old connection.

## DELETE /api/projects/:p/telegram
Example response: `{"configured":false,"paired":false}`. Disconnects this project and forgets its message routing.
The bot is removed and its poller stops only when no projects use it. No webhook endpoints exist; the app long-polls `getUpdates` with bounded backoff.

Telegram uses the existing task create and core action contracts. Needs-you messages offer:
plan-ready → Approve plan / Change the plan; ready → Accept / Request changes;
stuck → Try again / Try again with a note / Cancel task (plus Give it more time for budget/time stops).
Actions needing notes prompt `Send your note as a reply to this message.`; the owner's reply is saved
through the same core transition as HTTP. Used buttons are removed and the chosen action is shown.
Stale buttons cannot act on a later task state. Activity lines do not send messages; done sends one.

Commands: `/new <title>` in a project topic, or `/new <project>: <title>` in a private chat, with request
on following lines; a photo on the message or replied to its task message becomes an attachment.
`/status` lists needs-you/working tasks. `/tickets` lists up to 50 open Jira tickets for that topic's
project with Import buttons. In private chat use `/tickets <project>`. One forum topic per project is
created on demand; private-chat task messages include the project name.

# Brief 4 — Part 1 (replaces Brief 3 Jira write rules)

## POST /api/projects and PUT /api/projects/:p
Project Jira settings now accept optional status names and assignee account ID/display name.
Example partial PUT body: `{"jira":{"project":"HELP","start_status":"In Progress","done_status":"Resolved","done_assignee":"owner-id","done_assignee_name":"Owner"}}`.
Example response: `{"project":{"id":"example","name":"Example","repo":"/tmp/example","subdir":"","setup":"","checks":[],"agent":"codex","rules":"","jira":{"project":"HELP","start_status":"In Progress","done_status":"Resolved","done_assignee":"owner-id","done_assignee_name":"Owner"}}}`.
GET `/api/projects` and `/api/projects/:p` return these same optional Jira settings.

## GET /api/projects/:p/jira/options
Example response: `{"statuses":[{"name":"In Progress"},{"name":"Resolved"}],"assignees":[{"accountId":"owner-id","name":"Owner"}]}`.
Without credentials: 409 `{"error":"Connect Jira in Project settings first."}`; without a link: 409 `{"error":"Link this project to a Jira project first."}`.

Jira writes occur only on first running (configured start status) and after landing reaches done
(configured done status/assignee, plus one internal `Resolved in build <n>.` note if Accept supplied a
build). Unset settings do nothing. No started/ready/accepted/cancelled progress comments are sent.
Failures append best-effort events. The old `sync` setting no longer controls these rules.

# Brief 4 — Part 2 (Accept lands the work)

## POST /api/tasks/:id/actions/accept
Optional body `{"build":"104"}` saves task `build` and project `last_build`. Empty/omitted build sends
no Jira note. Example response (other task fields unchanged): `{"task":{"id":"trial-0001","project":"trial","title":"Fix the answer","state":"landing","needs_you":false,"needs_you_reason":"","build":"104","landing":{"checks_pending":false}}}`.
Returns immediately. The worker fetches/merges the remote base in the task worktree, rechecks changed
merges, and pushes without force before done. No remote skips push with an event. Failures are stuck.

## GET /api/projects and GET /api/projects/:p
Example project detail: `{"project":{"id":"trial","name":"Trial","repo":"/tmp/trial","subdir":"","setup":"","checks":[],"agent":"codex","rules":"","last_build":"104"},"tasks":[]}`.
The project list includes the same optional `last_build`.

## GET /api/tasks/:id
Example changed task fields after acceptance: `{"task":{"id":"trial-0001","state":"landing","needs_you":false,"needs_you_reason":"","build":"104","landing":{"checks_pending":false}},"events":[],"runs":[]}` (other existing fields retained).

## GET /api/overview
Landing is included in working-now and counts. Example changed fields: `{"needs_you":[],"running":[{"id":"trial-0001","state":"landing"}],"recent":[],"projects":[{"id":"trial","name":"Trial","counts":{"inbox":0,"planning":0,"plan-ready":0,"queued":0,"running":0,"checking":0,"ready":0,"landing":1,"stuck":0,"done":0,"cancelled":0},"total":1}]}` (running tasks retain all existing fields).

## POST /api/tasks/:id/actions/retry (and more-budget)
After a landing failure, retry resumes landing. Example body `{}`; changed response fields:
`{"task":{"id":"trial-0001","state":"landing","needs_you":false,"needs_you_reason":"","build":"104","landing":{"checks_pending":true}}}`.

# Brief 4 — Part 3 (questions before planning)

## GET /api/tasks/:id and GET /api/projects/:p
Tasks may have state `questions` and optional `questions: string[]` (one to four). Example detail:
`{"task":{"id":"trial-0001","state":"questions","needs_you":true,"needs_you_reason":"Foreman has questions before it can plan this.","questions":["Which answer should it return?"]},"events":[],"runs":[]}` (existing fields retained).
The same task fields appear in project tasks and all other task responses.

## GET /api/overview
Questions appear in needs-you and state counts. Example changed fields:
`{"needs_you":[{"id":"trial-0001","state":"questions","needs_you":true,"needs_you_reason":"Foreman has questions before it can plan this.","questions":["Which answer should it return?"]}],"running":[],"recent":[],"projects":[{"id":"trial","name":"Trial","counts":{"inbox":0,"planning":0,"questions":1,"plan-ready":0,"queued":0,"running":0,"checking":0,"ready":0,"landing":0,"stuck":0,"done":0,"cancelled":0},"total":1}]}`.

## POST /api/tasks/:id/actions/answer
Body `{"answers":["42"]}` has one nonempty answer per question in the same order. Example changed
response fields: `{"task":{"id":"trial-0001","state":"planning","needs_you":false,"needs_you_reason":"","owner_notes":"Question: Which answer should it return?\nAnswer: 42"}}`.
Questions are cleared; Q&A stays in Owner notes for the next planner run. Invalid answers return 400
`{"error":"Answer each question in the same order."}`. Unavailable actions return 409 as before.

## POST /api/tasks/:id/actions/cancel
Cancel is available from questions too. Example body `{}`; changed response fields:
`{"task":{"id":"trial-0001","state":"cancelled","needs_you":false,"needs_you_reason":""}}`.

Telegram sends the numbered questions and a Cancel task button. Replying to that message submits free
text as a combined answer to the question set, retained with every question in Owner notes.

# Brief 5 — context, skills and improvement

## GET /api/projects/:p/context
Example: `{"rules":{"path":"/tmp/repo/AGENTS.md","managed":"Keep changes small.","whole_lines":8,"over_budget":false},"skills":[{"name":"check-build","description":"Checks builds when changing native code. Keywords: build, verify.","scope":"project","path":"/tmp/repo/.claude/skills/check-build/SKILL.md","enabled":true,"used":0,"last_used":null,"problems":[]}],"lessons_since_pass":2,"last_pass":null,"next_pass_reason":"weekly","scorecard":[{"week":"2026-11-09","tasks":2,"tokens_per_task":110,"retries_per_task":0.5,"sent_back":0.5,"stuck":0}]}`.
Weeks start Monday UTC. Scorecard uses tasks created that week; tasks counts finished tasks, token medians and retry means use finished tasks, shares use all tasks in that cohort. Weekly starts at the first task (or project file creation); ten finished tasks since the last pass triggers sooner. Rules fallback to project.md when no managed block exists. `rules.claude_warning` optionally reports an existing CLAUDE.md without an AGENTS.md reference; rule application leaves both files alone until the owner adds the reference. Skill `used` counts receipts whose transcript reads its SKILL.md (not mere indexing).

## GET /api/projects/:p/skills/:name
Example: `{"name":"check-build","scope":"project","content":"---\nname: check-build\ndescription: Checks builds when changing native code.\n---\n## Goal\nCheck the build.\n## Steps\nUse the project default check.\n## Gotchas\nCheck the selected target.\n## Verify\nThe build passes.\n"}`.

## PUT /api/projects/:p/skills/:name
Body: `{"content":"---\nname: check-build\ndescription: Checks builds when changing native code.\n---\n## Goal\nCheck the build.\n## Steps\nUse the default check.\n## Gotchas\nCheck the target.\n## Verify\nThe build passes.\n"}`.
Example: `{"proposal":{"id":"example-id","project":"trial","kind":"skill-new","title":"Add check-build","why":"Owner edit.","path":".claude/skills/check-build/SKILL.md","before":null,"after":"---\nname: check-build\ndescription: Checks builds when changing native code.\n---\n## Goal\nCheck the build.\n## Steps\nUse the default check.\n## Gotchas\nCheck the target.\n## Verify\nThe build passes.\n","created":"2026-11-14T20:00:00.000Z","status":"open"}}`.
Shared edits save directly: `{"skill":{"name":"check-build","scope":"shared","content":"..."}}`.

## POST /api/projects/:p/skills/:name/enabled
Body: `{"enabled":false}`. Example: `{"enabled":false}`. Stored as project.md `disabled_skills`.

## GET /api/projects/:p/proposals
Example: `{"proposals":[{"id":"example-id","project":"trial","kind":"rule-add","title":"Keep checks local","why":"Two tasks ran unrelated checks.","path":"AGENTS.md","before":"","after":"Run relevant checks.","created":"2026-11-14T20:00:00.000Z","status":"open"}]}`. Open proposals sort first.

## POST /api/proposals/:id/approve
Body: `{}`. Example: `{"proposal":{"id":"example-id","project":"trial","kind":"rule-add","title":"Keep checks local","why":"Two tasks ran unrelated checks.","path":"AGENTS.md","before":"","after":"Run relevant checks.","created":"2026-11-14T20:00:00.000Z","status":"applying","task":"trial-0002"}}`.
Approval queues a file-only task on a branch; the worker reuses Brief 4 landing. Failed landing remains retryable through task actions. Success marks the proposal approved. Promotion copies to shared storage without a repo change; the committed original stays available in its project. Rejection is remembered.

## POST /api/proposals/:id/reject
Body: `{}`. Example: `{"proposal":{"id":"example-id","project":"trial","kind":"rule-add","title":"Keep checks local","why":"Two tasks ran unrelated checks.","path":"AGENTS.md","before":"","after":"Run relevant checks.","created":"2026-11-14T20:00:00.000Z","status":"rejected"}}`.

## POST /api/projects/:p/improve
Body: `{}`. Example: `{"started":true}`. Queues a plan-model read-only pass; concurrent duplicate requests return 409. Notes update automatically; at most five rule/skill proposals await approval.

## PUT /api/projects/:p/rules
Body: `{"managed":"Run relevant checks."}`. Example: `{"proposal":{"id":"example-id","project":"trial","kind":"rule-add","title":"Update project rules","why":"Owner edit.","path":"AGENTS.md","before":"","after":"Run relevant checks.","created":"2026-11-14T20:00:00.000Z","status":"open"}}`. Managed block including markers is limited to 60 lines. Existing owner content stays byte-identical.

## GET /api/overview
Existing fields retained; example additional field: `{"proposals":[{"id":"example-id","project":"trial","title":"Keep checks local","kind":"rule-add"}]}`.
Telegram posts proposals in the project topic with Approve / Reject buttons, using these same decisions.

## PUT /api/projects/:p (rules compatibility)
Superseded by Brief 13 below: the owner's `rules` field saves directly in Project settings.
Shared-skill improvement proposals include `scope:"shared"` and apply to shared storage
directly after approval, with no repository task.
# Brief 7 — enforced project gates

## Project policy: POST /api/projects, PUT /api/projects/:p, and project GETs
Optional `gates` front matter is accepted, persisted and returned. Example partial PUT body:
`{"gates":{"types":"npx tsc --noEmit","lint":"npx eslint {files}","tests":"npx jest --findRelatedTests {files} --passWithNoTests","sensitive":["auth","payment","package.json"]}}`.
Example response (other project fields retained):
`{"project":{"id":"trial","gates":{"types":"npx tsc --noEmit","lint":"npx eslint {files}","tests":"npx jest --findRelatedTests {files} --passWithNoTests","sensitive":["auth","payment","package.json"]}}}`.
Absent `sensitive` uses the owner's default sensitive words; an explicit list replaces it.

## POST /api/repo-check
Suggestions now include `gates`; only detected tools get commands. Legacy `checks` suggestions remain.
Example response:
`{"ok":true,"repo":"/tmp/trial","subdir":"","name":"trial","branches":["main"],"current":"main","suggestion":{"setup":"npm ci --ignore-scripts","checks":["npx tsc --noEmit","npm test"],"gates":{"types":"npx tsc --noEmit","lint":"npx eslint {files}","tests":"npx jest --findRelatedTests {files} --passWithNoTests"}}}`.
Vitest projects instead suggest `npx vitest related --run {files} --passWithNoTests`.

## Task responses: GET /api/tasks/:id and all other task/list/action responses
After coding, optional `gates` records each required gate in execution order. `rounds` counts fix attempts
(0–2). `log`, when present, names the command output file within the task's runs folder (e.g. `1/gate-types-0.log`).
Example changed fields (other task fields retained):
`{"task":{"id":"trial-0001","state":"ready","gates":[{"key":"types","name":"Type check","why":"This project requires type checks for every code task.","status":"passed","detail":"Type check passed.","rounds":0,"log":"1/gate-types-0.log"},{"key":"review","name":"Adversarial review","why":"This is a medium task.","status":"passed","detail":"No blocking findings.","rounds":0}]},"events":[],"runs":[]}`.
Statuses are `pending`, `running`, `passed`, `failed`, `skipped`, `overridden`. Empty eligible file lists
skip file-scoped commands with a reason. Existing `checks[]` appear as gates named by their command.
The Result lists all gate outcomes. Gate start/finish events carry plain owner sentences, for example
`{"t":"2026-11-14T22:00:00Z","type":"gate-started","text":"Running adversarial review.","data":{"gate":"review"}}`.

## POST /api/tasks/:id/actions/accept-anyway
Only available for a task stuck on a failed gate after two fix attempts. Body has the same optional
`build` as Accept, e.g. `{"build":"105"}`. It returns immediately and follows normal landing.
Example changed response fields:
`{"task":{"id":"trial-0001","state":"landing","needs_you":false,"needs_you_reason":"","build":"105","landing":{"checks_pending":false},"gates":[{"key":"review","name":"Adversarial review","why":"This is a medium task.","status":"overridden","detail":"1 blocking finding: The requested case is missing.","rounds":2}]}}`.
Records `Accepted with Adversarial review failing.`. Other stuck reasons return 409
`{"error":"That action is not available while the task is stuck.","code":"INVALID_ACTION"}`.
Retry and retry with a note still always run a fresh coding attempt. Failed gates otherwise stop with
`<Gate name> still fails after two fix attempts: <one line>.` and `needs_you: true`.

The planner may return optional `gates: ["types", "lint", "tests", "review", "security"]` in its plan
JSON. These additions persist as task `requested_gates`, and never subtract project-required gates.
Example task fields: `{"requested_gates":["security"],"size":"small","steps":["code","check"]}`.

Telegram offers `Accept anyway` alongside Retry/Retry with a note/Cancel only for a gate-failure stop.
Example `telegramActions(task)` result: `["accept-anyway","retry","retry-note","cancel"]`.
The button uses the same core transition and preserves the usual stale-action guards.

On landing after merging newer work, configured command gates and legacy checks rerun without model
fixes or baseline waivers, retaining Brief 4's hard-stop behavior. Their full logs use names such as
`2/landing-types.log`. Example changed task gate: `{"key":"types","name":"Type check","why":"This project requires type checks for every code task.","status":"passed","detail":"Type check passed.","rounds":0,"log":"2/landing-types.log"}`.
When a `lint` script uses another tool (no ESLint config/script), repo-check suggests that script:
example `{"suggestion":{"setup":"","checks":[],"gates":{"lint":"npm run lint -- {files}"}}}`.

# Brief 6 — conversations

Messages persist in task/project `chat.jsonl`: `{id,t,role,text,state,run?}`; roles are
`you`/`agent`, states `sent`/`waiting`/`answered`/`failed`. Optional `suggest_action` is
`change-plan`, `request-changes`, or `retry`. POSTs acknowledge without waiting on agents.
SSE `chat` carries `{scope,id,message}` for every new/updated message; `activity` carries `{id,text}`.
Optional message metadata: `reply_to` correlates an agent answer with its owner message;
`waiting_reason` explains a waiting state. Chat receipts use `step:"chat"`; task chat receipts
also store `chat_step` to distinguish the plan/code/review/security session being continued.

## GET /api/tasks/:id/chat
Example: `{"messages":[{"id":"m1","t":"2026-11-15T12:00:00Z","role":"you","text":"Why this approach?","state":"answered","run":3}]}`.

## POST /api/tasks/:id/chat
Body example: `{"text":"Why this approach?"}`. Response example:
`{"message":{"id":"m1","t":"2026-11-15T12:00:00Z","role":"you","text":"Why this approach?","state":"sent"}}`.
Running tasks are steered; decision states discuss read-only. inbox/queued save owner notes.
An explicit change request at a decision also returns e.g. `"suggest_action":"request-changes"`.
Done/cancelled return 409: `{"error":"This task has ended. Create a new task to continue."}`.

## GET /api/projects/:p/chat
Example: `{"messages":[],"changes":false}`. Does not create a worktree.

## POST /api/projects/:p/chat
Body example: `{"text":"Fix the typo in the heading."}`. Example:
`{"message":{"id":"m2","t":"2026-11-15T12:00:00Z","role":"you","text":"Fix the typo in the heading.","state":"sent"}}`.
Turns serialize; waiting messages carry `waiting_reason` explaining task capacity/subscription pauses.

## DELETE /api/projects/:p/chat
Example: `{"messages":[],"changes":false}`. Ends the conversation and removes its worktree and records.

## GET /api/projects/:p/chat/diff?full=1
Example: `{"diff":"diff --git a/title.txt b/title.txt\n…","head":"0123456789abcdef0123456789abcdef01234567"}`.
Includes uncommitted and new files in the chat worktree.

## POST /api/projects/:p/chat/task
Body example: `{"title":"Fix the heading"}` (title optional). Example:
`{"task":{"id":"trial-0001","project":"trial","title":"Fix the heading","state":"checking","needs_you":false,"needs_you_reason":"","source":"direct","size":"medium","steps":["code","check"],"agent":"codex","model":"","budget":{"minutes":45,"tokens":2000000},"created":"2026-11-15T12:00:00Z","updated":"2026-11-15T12:00:00Z","request":"Fix the typo in the heading.","plan":"## Done when\nThe requested change passes the project gates.","result":"","owner_notes":"","attachments":[]}}`.
Changed conversations adopt the chat worktree/branch and run all required gates; unchanged ones
create an inbox task. Busy conversations return 409 until their turn finishes.

# Brief 9 — shared inputs, Try it, and owner check steps

## POST /api/projects and PUT /api/projects/:p
Optional `share: string[]` and `try: [{name, full, fast?, native?: string[]}]` are saved and returned.
Paths are relative to the project folder. Only git-ignored inputs may be shared; mixed tracked folders
copy only their ignored entries. Existing destination files are preserved. Invalid paths/targets return
400 with a plain error. Example POST body (or partial PUT):
`{"name":"Bird app","repo":"/tmp/bird","share":[".env","assets/db","ios"],"try":[{"name":"sim-iphone","full":"just sim-iphone","fast":"npx expo start --dev-client --port 8090"}]}`.
Example response (existing project fields retained; POST 201, PUT 200):
`{"project":{"id":"bird","share":[".env","assets/db","ios"],"try":[{"name":"sim-iphone","full":"just sim-iphone","fast":"npx expo start --dev-client --port 8090"}]}}`.

## GET /api/projects and GET /api/projects/:p
Both include configured `share` and `try`. Example detail (other fields retained):
`{"project":{"id":"bird","share":[".env"],"try":[{"name":"sim-iphone","full":"just sim-iphone"}]},"tasks":[]}`.
Example list: `{"projects":[{"id":"bird","share":[".env"],"try":[{"name":"sim-iphone","full":"just sim-iphone"}]}]}`.

## POST /api/repo-check
Suggestions include ignored app inputs and named Try-it targets from justfile recipes/package scripts.
Expo dev-client detection enables a fast suggestion. Ignored ios/android are suggested only for app configs.
Example response (other fields retained):
`{"ok":true,"suggestion":{"setup":"npm ci --ignore-scripts","checks":[],"gates":{},"share":[".env","assets/db","ios"],"try":[{"name":"sim-iphone","full":"just sim-iphone","fast":"npx expo start --dev-client"}]}}`.

## POST /api/tasks/:id/try
Body `{"target":"sim-iphone","mode":"full"}`; mode is optional. Automatic mode prefers fast when set
and no changed file matches the target's native words/globs; otherwise full. Default native patterns:
`ios/`, `android/`, `Podfile`, `app.json`, `app.config.*`, `eas.json`, `package.json`,
`package-lock.json`, `patches/`, `plugins/`, `*.entitlements`, `Info.plist`.
Returns 200 with the task, preserving its state. Example (other task fields retained):
`{"task":{"id":"bird-0001","state":"ready","trying":{"since":"2026-11-15T15:00:00.000Z","running":true,"output":"","target":"sim-iphone","mode":"full","reason":"Building the app because you asked for a full build."}}}`.
Only ready/stuck tasks with a worktree may start (landing failures are stuck tasks with landing metadata).
Unavailable state/worktree/target returns 409 with a plain sentence. No configured command returns 409:
`{"error":"Set a Try-it command in Project settings first."}`.
Starting another stops the previous process group and records:
`Stopped trying this because you started trying another task.`

## POST /api/tasks/:id/try/stop
Body `{}`. Returns 200 with the task (other fields retained):
`{"task":{"id":"bird-0001","state":"ready","trying":{"since":"2026-11-15T15:00:00.000Z","running":false,"output":"Metro ready","target":"sim-iphone","mode":"fast","reason":"Loading this task's code into the app already on the simulator."}}}`.
TERM stops the process group, with KILL after five seconds. Owner actions and shutdown also stop it.

## GET /api/tasks/:id and all task responses, including task SSE
Optional `trying` keeps the last 40 ANSI-free output lines, updated at most once a second while running.
Example changed fields: `{"task":{"id":"bird-0001","check_steps":["Open a species and tap Description. Expect its heading at the top."],"watch_for":["The tab bar stays in place."],"trying":{"since":"2026-11-15T15:00:00.000Z","running":false,"output":"Metro stopped","target":"sim-iphone","mode":"fast","reason":"Loading this task's code into the app already on the simulator."}},"events":[],"runs":[]}`.
Self-exit records `Try it stopped: <last line>`. Code results require `check_steps` (at least one) and
`watch_for` arrays; the coder gets one request to supply missing fields, without a gate fix round.
Result includes “How to check it” and “Also watch for”; Telegram ready messages include check steps.

# Brief 10 — login item settings

`GET /api/settings` additionally returns `login_item: { "installed": false, "active": false }`.
`installed` means `~/Library/LaunchAgents/dev.foreman.plist` exists; `active` means
`launchctl print gui/<uid>/dev.foreman` succeeds.

## POST /api/settings/login-item

Body: `{"enabled":true}` or `{"enabled":false}` (boolean required).
Success (200): `{"login_item":{"installed":true,"active":true}}` when enabled;
`{"login_item":{"installed":false,"active":false}}` when disabled.
If disabling the launchd-owned Foreman, the response also includes
`"message":"Foreman will stop now. Start it again with npm start."` before it stops.
Enabling writes this checkout's plist and bootstraps the user job; after responding,
the current process exits approximately one second later to hand over the port.
Enabling while a task is planning/running/checking/landing or a Try-it process is alive
returns 409: `{"error":"Wait until nothing is running, then turn this on."}`.
Invalid bodies return 400; launchctl/write failures return 500 with `{"error":"..."}`.
During handover, further writes return 409: `{"error":"Foreman is restarting. Try again in a moment."}`.

# Brief 11 — provider model catalogs

## GET /api/models and GET /api/models?refresh=1

Returns 200, with `checked` an ISO timestamp (null before any check):
```json
{"checked":"2026-11-15T20:00:00.000Z","agents":{"codex":[{"id":"","name":"Codex's own default","about":"","isNew":false},{"id":"example-model","name":"Example model","about":"Provider description.","isNew":false}],"claude":[{"id":"","name":"Claude's own default","about":"","isNew":false},{"id":"sonnet","name":"sonnet","about":"Faster and lighter on the limit.","isNew":false}]}}
```
Checks run at most once per 24 hours, unless refresh=1. `models.json` in the configured data
folder stores current and previous provider lists, the check timestamp and unseen announcements.
Codex lists only `visibility: "list"` entries in catalog order from `codex debug models`
(object with `models` or bare array). Claude aliases come from the `--model` examples in
`claude --help`; known aliases have built-in descriptions, unknown aliases use
`"New Claude model tier."`. Defaults are always present. `isNew` compares each successful
check with the previous successful list; the first successful check has no new entries.
CLI failures retain that provider's cached list and add top-level `"stale":true`, including
subsequent cached responses, until both providers check successfully.

## POST /api/models/seen

Body `{}` (optional). Returns 200: `{"ok":true}`. Clears pending model announcements in the cache.

## GET /api/overview (extended)

Adds `notices: []`, or, until seen, for example:
`{"notices":[{"kind":"models","text":"New models are available: Example model, fable","href":"/settings"}]}`.
Announcements survive further checks and server restarts until POST /api/models/seen.

## GET /api/settings (extended)

Adds `model_warnings: []`, or, for a configured rule whose non-default model is absent:
`{"model_warnings":["execute: old-model is no longer offered by codex."]}`.
Warnings use the last cached catalog; a provider with no successful check produces no warnings.


# Brief 13 — Context page and manual review state

The project home links to `/p/:p/context`. It uses the existing context, skills and
proposal endpoints from Brief 5, plus the review status below.

## PUT /api/projects/:p — owner rules save directly

Body example: `{"rules":"Run the project checks."}`.
Response example (other existing project fields retained):
`{"project":{"id":"trial","name":"Trial","repo":"/tmp/trial","subdir":"","base":"main","setup":"","checks":[],"agent":"codex","rules":"Run the project checks."}}`.
Saves at once to the project's settings, as on main. No proposal is created or returned.
Agent review proposals still require approval and use the existing file landing path.

## POST /api/projects/:p/improve — review on request

Body example: `{}`. Response example: `{"started":true}`.
Queues a pass immediately, even with no finished tasks and a recent successful review.
It starts when worker capacity is available; it does not wait for the automatic threshold.
A queued/running pass returns 409:
`{"error":"An improvement pass is already queued or running."}`.
A failed pass waiting to retry may be requested again immediately.

## GET /api/projects/:p/improve

Response example:
`{"running":false,"last_started":"2026-11-15T19:00:00.000Z","last_finished":"2026-11-15T19:01:00.000Z","last_result":"1 note updated. 2 changes waiting for your approval.","tasks_since":3,"next_automatic":{"at":"2026-11-22T19:01:00.000Z","tasks_remaining":7,"due":false}}`.

`running` includes an accepted request waiting for worker capacity. `last_started` and
`last_finished` record actual pass times; they and `last_result` are null before the first pass.
Older saved passes use their existing `last_pass` as `last_finished`.
`last_result` is a plain summary or a sentence beginning `Review stopped:` after failure.
Failures retain the existing one-hour retry policy. `tasks_since` counts finished ordinary
tasks since the last successful pass; proposal landing tasks do not count.
The next automatic review is due at `at` (seven days after the last successful pass, or
first task/project creation before any pass), or once `tasks_remaining` more tasks finish,
whichever happens first. `due` indicates either threshold has already been reached.
Unknown projects return 404 with the existing plain error envelope.

# Brief 15 — project graph and token insights

## GET /api/projects/:p/graph

Read-only. Derived from existing project notes, all skills returned by `listSkills`, repository
AGENTS.md/CLAUDE.md, the owner's rules, all tasks, task history, run tool reads and learned facts.
Cached in memory per store/project for 30 seconds. Unknown projects return 404; other methods return 405.
File items require two distinct referring items or one task change, with the 60 most connected retained.
Existing worktrees use read-only git file lists (committed, pending and untracked changes); removed or
unreadable worktrees fall back to paths recorded in the result, plan and events. Learned-fact links require
the recorded lesson to remain in the note. Skill-use links require a receipt's transcript to read its skill.
No new files are stored. Weight counts incident connections, including different reasons for the same pair.

```json
{
  "nodes": [
    { "id": "note:birds.md", "kind": "note", "label": "Birds", "href": "/p/ibird-react/notes/birds.md", "detail": "birds.md", "weight": 2 },
    { "id": "task:ibird-0001", "kind": "task", "label": "Fix bird names", "href": "/t/ibird-0001", "detail": "Task · done", "weight": 2 },
    { "id": "file:src/bird.ts", "kind": "file", "label": "src/bird.ts", "detail": "Source file or folder", "weight": 2 }
  ],
  "edges": [
    { "from": "task:ibird-0001", "to": "file:src/bird.ts", "why": "Changed this file" },
    { "from": "note:birds.md", "to": "file:src/bird.ts", "why": "Mentions this path" },
    { "from": "note:birds.md", "to": "task:ibird-0001", "why": "Mentions this item" }
  ]
}
```

Other kinds are `skill` and `rules`; their Open links lead to `/p/:p/context`. File items have no Open
link. The empty response is `{"nodes":[],"edges":[]}`. IDs are stable within each project.

## GET /api/insights?project=&days=

Read-only usage interpretation. `project` is optional; unknown projects return 404. `days` defaults to
14, accepts whole numbers 0–36500, and uses 0 for all time. Invalid periods return 400; other methods
return 405. The window uses run start times through now. Shares are fractions from 0 to 1.
New tokens = input − cached + output. Cached share = cached input / all input.
Breakdowns are sorted by new tokens. Project labels use project names and models include the agent.

```json
{
  "totals": { "runs": 3, "new_tokens": 33000, "cached_share": 0.1 },
  "by_step": [{ "label": "code", "new_tokens": 33000, "share": 1 }],
  "by_model": [{ "label": "codex gpt-6.1-sol", "new_tokens": 33000, "share": 1 }],
  "by_project": [{ "label": "iBird React", "new_tokens": 33000, "share": 1 }],
  "tasks": [{ "id": "ibird-0001", "title": "Fix bird names", "new_tokens": 33000, "runs": 3, "fix_rounds": 1, "retries": 0, "reviews": 0 }],
  "rework": { "new_tokens": 11000, "share": 0.3333333333333333, "first_pass_tokens": 22000, "first_pass_share": 0.6666666666666666 },
  "suggestions": [{ "title": "Reuse more context in code", "why": "Only 10% of 30,000 input tokens were cached across 3 code runs. Keep repeated instructions stable and review lengthy project context." }]
}
```

`tasks` contains up to ten actual tasks by new tokens; helpers without a task record still count toward
totals and breakdowns. Fixes are code runs following a recorded failed gate. Owner-change attempts and
retry attempts run until the next ready/done/cancelled event. Rework counts fixes and owner-change runs
once; a retry alone does not prove rework. Reviews include security reviews. Fix/retry/review counts may
overlap. Earlier receipts are considered so a failure consumed before the window is not counted again.

Suggestions are limited to five and have `{title, why, saving_estimate?, action?: {href}}`. Each includes
measured evidence; no suggestion changes settings. Rules (also documented in `src/server/insights.ts`):

- At least 3 small-task planning/review runs on Opus or Astra using at least 10% of total new tokens:
  suggest a lighter model. Estimate states the tokens eligible to move, without inventing a price saving.
- At least 3 runs for a step, at least 10,000 input tokens and less than 20% cached: suggest stable context.
- One gate caused at least 2 fixes and more than half of all fixes: suggest checking it earlier.
- A task received at least 3 owner change requests in the period: suggest agreeing on a plan for similar work.
- At least 3 chat/rule-helper runs used more than 30% of all new tokens: suggest reviewing helper use.

No usage returns zero totals, empty breakdowns/tasks/suggestions, and zero rework/first-pass shares.

# Brief 14 — project connections

These contracts replace the global connection setup from Brief 3. Secrets remain in `secrets.json`,
written atomically with mode 600, and are never logged or served. Startup migrates old global Jira
credentials to all existing projects and splits the old Telegram connection into one shared bot and
per-project owner/chat/topic settings. Old top-level `jira` and `telegram` keys are removed. Projects
added after migration have no connections. An unpaired legacy bot gets a distinct code per project.

## GET /api/projects/:p/connections

Example `GET /api/projects/example/connections`, response 200:
```json
{"jira":{"configured":true,"site":"https://example.atlassian.net","email":"owner@example.com"},"telegram":{"configured":true,"paired":false,"bot_username":"foreman_bot","pairing_code":"482901","shares_bot_with":["other-project"]}}
```
After pairing, the Telegram example becomes
`{"configured":true,"paired":true,"bot_username":"foreman_bot","chat_title":"Engineering","shares_bot_with":["other-project"]}`.
`pairing_code` is omitted when paired; `shares_bot_with` is omitted without peers. A disconnected project
returns `{"jira":{"configured":false},"telegram":{"configured":false,"paired":false}}`.
Unknown projects return 404. No tokens, owner ids, chat ids or private bot ids are returned.

## PUT /api/projects/:p/jira/connection

Example body `{"site":"https://example.atlassian.net","email":"owner@example.com","token":"<API token>"}`.
Verifies `/rest/api/3/myself` before saving this project's credentials. Response 200:
`{"configured":true,"site":"https://example.atlassian.net","email":"owner@example.com"}`.
Alternatively, body `{"same_as":"other-project"}` copies that project's credentials and returns the
same public response. The source must have a Jira connection (otherwise 409); copying is a snapshot.
Failed verification returns 400 and preserves the previous connection.
All ticket reads, imports, options, image proxying and synchronization use this project's credentials.
The ticket cache includes site and email along with Jira keys and query.

## DELETE /api/projects/:p/jira/connection

Example `DELETE /api/projects/example/jira/connection` (no body), response 200:
`{"configured":false}`. Removes only that project's Jira connection.

## GET /api/projects/:p/jira/projects

Example `GET /api/projects/example/jira/projects`, response 200:
`{"projects":[{"key":"HELP","name":"Help desk"}]}`.
Uses this project's account, without requiring saved Jira keys. Missing connection returns 409:
`{"error":"Connect Jira in Project settings first."}`.

## PUT /api/projects/:p/telegram

Example body `{"token":"<BotFather token>"}` verifies `getMe`, creates or reuses the bot for that token,
and issues a unique pairing code for this project. Response 200:
`{"configured":true,"paired":false,"bot_username":"foreman_bot","pairing_code":"482901"}`.
Alternatively body `{"same_as":"other-project"}` reuses that project's bot and returns, for example:
`{"configured":true,"paired":false,"bot_username":"foreman_bot","pairing_code":"617203","shares_bot_with":["other-project"]}`.
A source without a bot returns 409. Reconnecting resets only this project's pairing/routes.
Failed `getMe` verification returns 400 without replacing the saved connection.

The owner sends `/pair <code>` in the intended chat. The code selects the project; other projects on
the bot retain their pairings. Only that project's paired owner can act. Forum topics are created per
project when needed. Incoming bot, chat and topic (or a saved reply/button route) select the project.
Commands `/new`, `/status`, `/tickets` and `/task` need no project name when the route is unique. In a
shared plain chat, ambiguous commands ask which project; `/new project: title`, `/status project`,
`/tickets project` and `/task project` select it. Outgoing messages in shared plain chats carry the
project name. Needs-you, ready check steps, proposal buttons, action notes, photos and chat replies
keep their existing core behavior. Saved button routes survive restart and the legacy migration.

Each distinct bot token has exactly one long-poll loop and a saved offset. Reusing a token does not
drain updates or reset its offset; the loop stops when its last project disconnects.

## DELETE /api/projects/:p/telegram

Example `DELETE /api/projects/example/telegram` (no body), response 200:
`{"configured":false,"paired":false}`. Clears only this project's connection and saved routes.
A bot with no remaining projects is removed; other projects retain their pairings and routing.

## Removed global routes and GET /api/settings

`PUT/DELETE /api/settings/jira`, `PUT/DELETE /api/settings/telegram` and `GET /api/jira/projects` now return
404 with `{"error":"That API endpoint could not be found."}`. Removed-route examples:

| Request | Body | Status |
| --- | --- | --- |
| `PUT /api/settings/jira` | `{}` | 404 |
| `DELETE /api/settings/jira` | none | 404 |
| `PUT /api/settings/telegram` | `{}` | 404 |
| `DELETE /api/settings/telegram` | none | 404 |
| `GET /api/jira/projects` | none | 404 |

`GET /api/settings` (and its PUT response) has no `connections`, `jira` or `telegram` field. Example:
`{"concurrency":3,"model_rules":{"plan":{"agent":"claude","model":"opus"},"execute":{"agent":"codex","model":"gpt-6.1-sol"},"review":{"agent":"claude","model":"opus"}},"model_warnings":[],"login_item":{"installed":false,"active":false}}`.
The existing login-item and model-warning fields keep their prior contracts.

# Brief 16 — release pre-flight and morning summary

## GET /api/projects/:p/release/preflight

Read-only advice. Example response (200):
```json
{"checked_at":"2026-11-16T13:00:00.000Z","problems":[{"path":"modules/bird-classifier/ios/BirdModel.mlpackage","kind":"missing-shared","mentioned_in":["ios/Birds.xcodeproj/project.pbxproj"],"directory":true}]}
```
Paths are relative to the project's subdirectory. Only existing ignored, unshared paths mentioned
in tracked build/source files qualify. Hidden/personal/generated paths are excluded. At most 300
candidates are searched, four at a time, with a 20-second overall git deadline. A timeout adds
`"partial":true` and preserves findings so far. No findings gives `"problems":[]`.
Cached per project for 60 seconds; `?refresh=1` bypasses the cache. Project path/share changes also
invalidate it. Unknown projects return 404. This endpoint never changes whether a release can start.

## PUT /api/projects/:p — share a pre-flight input

Send the entire current share list plus the new path. Example body:
`{"share":["assets","modules/bird-classifier/ios/BirdModel.mlpackage"]}`.
Example response (other project fields retained):
`{"project":{"id":"birds","share":["assets","modules/bird-classifier/ios/BirdModel.mlpackage"]}}`.
Existing shared-path validation applies. Re-check with `?refresh=1` after saving.

## GET /api/summary?since=<ISO>

Read-only; stores nothing. Omit `since` for the previous 16 hours. Invalid/future times return 400.
Example request: `GET /api/summary?since=2026-11-15T21:00:00.000Z`.
Example response (200):
```json
{"since":"2026-11-15T21:00:00.000Z","finished":[{"id":"bird-0016","title":"Fix model loading","project":"birds","jira_key":"HELP-16"}],"waiting":[{"id":"bird-0017","title":"Review the plan","project":"birds","state":"plan-ready","reason":"Approve the plan."}],"stuck":[],"running":1,"releases":[{"project":"birds","build":"116","at":"2026-11-16T12:00:00.000Z"}],"tokens":{"new":500,"runs":1},"by_project":[{"project":"birds","finished":1,"waiting":1,"tokens":500}]}
```
Finished tasks are currently ready/done tasks with a ready/done event in the window, counted once.
Current waiting/stuck tasks appear when they entered that state in the window; without a matching
event, task `updated` is used. Stuck tasks are separate from `waiting`; `by_project.waiting` includes
both. Running counts current planning/queued/running/checking/landing tasks. Token accounting uses
run completion times (falling back to start time without an end) and input minus cached input plus
output, including project-chat/helper runs. Releases include each project's latest successful,
stopped `release.json`, using its modification time as `at`: the writer saves the final state on
completion, while `since` is the start time. The existing file holds no release history. Arrays use
stable task/project order.

## GET /api/settings and PUT /api/settings — morning_summary

Public settings now include `"morning_summary":"08:00"` by default. Example PUT body:
`{"morning_summary":"07:30"}`. Response example (other settings retained):
`{"concurrency":3,"morning_summary":"07:30","model_rules":{"plan":{"agent":"claude","model":"opus"},"execute":{"agent":"codex","model":"gpt-6.1-sol"},"review":{"agent":"claude","model":"opus"}}}`.
The time uses the server Mac's local timezone; `""` turns scheduling off. Invalid values, including
`"25:00"`, return 400. The server checks each minute and at startup, catching up after today's time.
Each paired project gets its own summary through the normal Telegram topic/shared-chat send path.
Scheduled summaries include finished work/builds/tokens since that project's previous scheduled
check, plus all outstanding owner decisions/stuck tasks. The first window starts yesterday at the
chosen local time. Empty projects send nothing. `digest.json` atomically reserves each project's
local day before delivery to prevent duplicate sends after restarts; failed/interrupted deliveries
are not automatically retried. A project paired later can still receive its own summary that day.
Each category shows up to three task titles plus an explicit remaining count, keeping decisions,
stuck work, builds and token totals within Telegram's single-message limit.

## POST /api/summary/send

Example body: `{}`. Example response (200): `{"sent":2}`.
Immediately sends each paired project a summary of the last 16 hours plus outstanding owner
decisions, even with scheduling off. Nothing is sent for empty/unpaired projects. A failed delivery
adds, for example, `"failed":1`; successful projects still count. Manual sends do not change the daily
schedule or its saved checkpoint, so the button can be used again for testing.
