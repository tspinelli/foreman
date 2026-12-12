export function projectTabs({ base, p, current, tasks, esc, store, unreadFor }) {
  const tab = (key, href, name, count) => `<a href="${esc(href)}"${key === current ? ' aria-current="page"' : ""}>${name}${count ? ` (${count})` : ""}</a>`;
  return [
    tab("tasks", base, "Tasks"),
    tab("tickets", base + "/tickets", "Backlog and Jira", tasks.filter(t => t.backlog).length),
    tab("chat", base + "/chat", "Chat", unreadFor("project", p)),
    tab("notes", base + "/notes", "Notes"),
    tab("context", base + "/context", "Context", (store.overview.proposals || []).filter(item => item.project === p).length),
    tab("graph", base + "/graph", "Graph"),
    tab("usage", "/usage?project=" + encodeURIComponent(p), "Usage"),
    tab("settings", base + "/settings", "Settings"),
  ].join("");
}
