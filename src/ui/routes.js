/** @type {[RegExp, string, string[]][]} */
export const routes = [
  [/^\/setup$/, "setup", []],
  [/^\/search$/, "search", []],
  [/^\/$/, "home", []], [/^\/p\/([^/]+)$/, "project", ["p"]], [/^\/p\/([^/]+)\/notes(?:\/([^/]+))?$/, "notes", ["p", "file"]],
  [/^\/p\/([^/]+)\/finish$/, "featureFinish", ["p"]], [/^\/p\/([^/]+)\/graph$/, "graph", ["p"]], [/^\/p\/([^/]+)\/context$/, "context", ["p"]], [/^\/t\/([^/]+)$/, "task", ["id"]], [/^\/usage$/, "usage", []], [/^\/machine$/, "machine", []],
  [/^\/projects\/new$/, "projectNew", []], [/^\/p\/([^/]+)\/settings$/, "projectEdit", ["p"]], [/^\/settings$/, "settings", []], [/^\/p\/([^/]+)\/tickets$/, "tickets", ["p"]], [/^\/p\/([^/]+)\/release$/, "release", ["p"]], [/^\/p\/([^/]+)\/chat$/, "projectChat", ["p"]],
];

// The worker reads these JSON literals as text from the checkout being checked.
export const pageFiles = {
  "src/ui/page-setup.js": "setup",
  "src/ui/jump.js": "home",
  "src/ui/needs-row.js": "home",
  "src/ui/page-board.js": "home",
  "src/ui/page-check-compare.js": "task",
  "src/ui/page-check-speed.js": "task",
  "src/ui/page-check-verdicts.js": "task",
  "src/ui/page-context.js": "context",
  "src/ui/page-feature-finish.js": "featureFinish",
  "src/ui/page-graph.js": "graph",
  "src/ui/page-machine.js": "machine",
  "src/ui/page-merge-review.js": "task",
  "src/ui/model-table.js": "settings",
  "src/ui/page-models.js": "settings",
  "src/ui/page-notes.js": "notes",
  "src/ui/page-plan-approval.js": "task",
  "src/ui/page-project-chat.js": "projectChat",
  "src/ui/page-project-new.js": "projectNew",
  "src/ui/page-project-settings.js": "projectEdit",
  "src/ui/page-project.js": "project",
  "src/ui/page-release-android.js": "release",
  "src/ui/page-release.js": "release",
  "src/ui/page-research.js": "task",
  "src/ui/page-search.js": "search",
  "src/ui/page-settings.js": "settings",
  "src/ui/page-task-changes.js": "task",
  "src/ui/page-task-jira.js": "task",
  "src/ui/page-task-stop.js": "task",
  "src/ui/page-task-waiting.js": "task",
  "src/ui/page-task.js": "task",
  "src/ui/page-tickets.js": "tickets",
  "src/ui/page-try.js": "task",
  "src/ui/page-usage.js": "usage",
  "src/ui/graph.js": "graph",
  "src/ui/graph-folders.js": "graph",
  "src/ui/stage-rail.js": "task",
  "src/ui/context-notes.js": "context",
  "src/ui/backlog-rows.js": "tickets",
  "src/ui/machine-meter.js": "machine",
  "src/ui/build-errors.js": "task",
  "src/ui/conflicts.js": "task",
  "src/ui/diff.js": "task"
};

export const pagePaths = {
  "setup": "/setup",
  "home": "/",
  "project": "/p/{project}",
  "task": "/t/{task}",
  "projectEdit": "/p/{project}/settings",
  "settings": "/settings",
  "usage": "/usage",
  "machine": "/machine",
  "context": "/p/{project}/context",
  "notes": "/p/{project}/notes",
  "search": "/search?q=offline",
  "graph": "/p/{project}/graph",
  "release": "/p/{project}/release",
  "projectChat": "/p/{project}/chat",
  "projectNew": "/projects/new",
  "tickets": "/p/{project}/tickets",
  "featureFinish": "/p/ibird-react/finish?branch=feature%2Fspecies-navigation"
};

// List only actions that change the demo's own data.
export const pageActions = {
  "tickets": { "label": "Start 2 selected", "pick": "[data-batch-pick]", "count": 2, "press": "#queue-start button[type=\"submit\"]" }
};

export const ownScreenFiles = {
  "src/ui/graph.js": true,
  "src/ui/graph-folders.js": true,
  "src/ui/page-graph.js": true,
  "src/ui/machine-meter.js": true,
  "src/ui/page-machine.js": true,
  "src/ui/page-usage.js": true
};

export function demoPaths({ project, task }) {
  return Object.fromEntries(Object.entries(pagePaths).map(([name, path]) => [name, path.replaceAll("{project}", encodeURIComponent(project)).replaceAll("{task}", encodeURIComponent(task))]));
}
