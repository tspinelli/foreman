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
Only public connection metadata is returned, never tokens/owner ids/pairing codes:
```json
{"concurrency":3,"model_rules":{"plan":{"agent":"claude","model":"opus"},"execute":{"agent":"codex","model":"gpt-6.1-sol"},"review":{"agent":"claude","model":"opus"}},"connections":{"jira":{"configured":false},"telegram":{"configured":false}}}
```

## PUT /api/settings
Partial body `{"concurrency":2,"model_rules":{"execute":{"agent":"codex","model":""}}}` returns:
```json
{"concurrency":2,"model_rules":{"plan":{"agent":"claude","model":"opus"},"execute":{"agent":"codex","model":""},"review":{"agent":"claude","model":"opus"}},"connections":{"jira":{"configured":false},"telegram":{"configured":false}}}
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

## PUT /api/settings/jira
Body `{"site":"https://example.atlassian.net","email":"owner@example.com","token":"<API token>"}`.
Verifies `/rest/api/3/myself` before replacing credentials; returns:
```json
{"configured":true,"site":"https://example.atlassian.net","email":"owner@example.com"}
```
Failure (400, nothing saved): `{"error":"Jira didn't accept that: check the site, email and API token."}`.
Tokens are never returned. Stored secrets have mode 600 and are ignored by the data repository.

## DELETE /api/settings/jira
Example response: `{"configured":false}`. Removes only Jira secrets.

## GET /api/projects/:p/jira/tickets?q=&refresh=1
Open issues for the linked project, updated descending, at most 50. Optional text search `q`.
Cached for 60 seconds; `refresh=1` bypasses. `task_id` is included when imported.
```json
{"tickets":[{"key":"HELP-57","title":"Fix scrolling","status":"Waiting for support","type":"Bug","priority":"Medium","reporter":"Customer","updated":"2026-11-14T19:00:00Z","url":"https://example.atlassian.net/browse/HELP-57","task_id":"example-0001"}]}
```
Without credentials: 409 `{"error":"Connect Jira in Settings first."}`.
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

## PUT /api/settings/telegram
Body `{"token":"<BotFather bot token>"}` verifies `getMe`, saves private connection details and resets
pairing. Returns (code illustrative):
```json
{"configured":false,"bot_username":"foreman_bot","pairing_code":"482901"}
```
The owner sends `/pair 482901` to this bot in the intended private chat or forum group. First match
wins; the bot replies `Paired.`. Only that Telegram user and paired chat are then obeyed.
`GET /api/settings` reports `{"connections":{"telegram":{"configured":true,"bot_username":"foreman_bot","chat_title":"Engineering"},"jira":{"configured":false}},"concurrency":3,"model_rules":{"plan":{"agent":"claude","model":"opus"},"execute":{"agent":"codex","model":"gpt-6.1-sol"},"review":{"agent":"claude","model":"opus"}}}`.
No GET returns tokens, pairing codes or owner/chat ids. Verification failures return 400
`{"error":"Telegram didn't accept that: check the bot token."}` without replacing the old connection.

## DELETE /api/settings/telegram
Example response: `{"configured":false}`. Stops using the bot and forgets its private connection and
message routing. No webhook endpoints exist; the app long-polls `getUpdates` with bounded backoff.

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
Without credentials: 409 `{"error":"Connect Jira in Settings first."}`; without a link: 409 `{"error":"Link this project to a Jira project first."}`.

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
A changed `rules` field now queues the same managed-rules proposal instead of changing the fallback.
Example body: `{"rules":"Run relevant checks."}`; response:
`{"project":{"id":"trial","name":"Trial","repo":"/tmp/trial","subdir":"","setup":"","checks":[],"agent":"codex","rules":""},"proposal":{"id":"example-id","project":"trial","kind":"rule-add","title":"Update project rules","why":"Owner edit.","path":"AGENTS.md","before":"","after":"Run relevant checks.","created":"2026-11-14T20:00:00.000Z","status":"open"}}`.
Initial project creation may still seed fallback rules. Shared-skill improvement proposals include
`scope:"shared"` and apply to shared storage directly after approval, with no repository task.
