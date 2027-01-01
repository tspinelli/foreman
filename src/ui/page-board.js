import { bindModelCards } from "./model-recommendation.js";
import { boardNotices } from "./notice-row.js";
import { upgradeNotices, testUpgrade } from "./upgrade-notice.js";
import { store, current, dragsFiles, view, loadingLine, overviewDirty, overviewRequest, loadOverview, pc, pdot, projectName, overviewError, patch, remember, selfUpdateCard, paintNav, finishedRow, bind, go } from "./app.js";
import { boardWaiting, boardRow, waitingSince, snoozed } from "./needs-row.js";
import { still } from "./motion.js";
import { api, esc, section } from "./view-helpers.js";

function projectOrder(id, beforeId) {
  const list = [...store.overview.projects], from = list.findIndex(p => p.id === id);
  if (from < 0 || id === beforeId) return;
  const [item] = list.splice(from, 1), to = list.findIndex(p => p.id === beforeId);
  list.splice(to < 0 ? list.length : to, 0, item);
  return list;
}
async function saveProjects({ folders, projects }, control) {
  const page = current;
  if (page.projectSave) {
    page.projectSave = "Wait for the current project changes to finish saving.";
    page.paint(true);
    return;
  }
  const before = store.overview;
  const optimistic = store.overview = { ...before, ...(folders && { folders }), ...(projects && { projects }) };
  page.orderError = "";
  page.projectSave = folders ? "Saving folders…" : "Saving order…";
  page.paint(true);
  try {
    await api("/api/settings", { method: "PUT", body: {
      ...(folders && { folders }), ...(projects && { project_order: projects.map(p => p.id) }),
    }, action: { control, managed: true } });
    await loadOverview(true);
  } catch (error) {
    if (store.overview === optimistic) store.overview = before;
    await loadOverview(true);
    page.orderError = error.message;
  } finally {
    page.projectSave = "";
    if (current === page) page.paint(true);
  }
}
function projectFolders(id, name) {
  return (store.overview.folders || []).map(f => ({ ...f, projects: [...f.projects.filter(p => p !== id), ...(f.name === name ? [id] : [])] }));
}
let draggedProject = null;
document.addEventListener("dragstart", (e) => { const c = e.target.closest?.("[data-proj]"); if (!c) return; draggedProject = c.dataset.proj; e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", draggedProject); c.classList.add("dragging"); });
document.addEventListener("dragend", () => { draggedProject = null; document.querySelectorAll(".proj.dragging, .proj.drop-here, .folder.drop-here").forEach((c) => c.classList.remove("dragging", "drop-here")); });
document.addEventListener("dragover", (e) => {
  if (dragsFiles(e) || !draggedProject) return;
  const target = e.target.closest?.(".folder, [data-unfoldered]");
  document.querySelectorAll(".proj.drop-here, .folder.drop-here").forEach((x) => x.classList.remove("drop-here"));
  if (!target) return; e.preventDefault();
  (target.matches(".folder") ? target : e.target.closest?.("[data-proj]"))?.classList.add("drop-here");
});
document.addEventListener("drop", (e) => {
  if (dragsFiles(e) || !draggedProject) return;
  const target = e.target.closest?.(".folder, [data-unfoldered]"); if (!target) return; e.preventDefault();
  const id = draggedProject, c = e.target.closest?.("[data-proj]"), name = target.dataset.folder;
  document.querySelectorAll(".proj.dragging, .proj.drop-here, .folder.drop-here").forEach((x) => x.classList.remove("dragging", "drop-here"));
  draggedProject = null;
  const list = store.overview.projects, from = list.findIndex((p) => p.id === id), to = c ? list.findIndex((p) => p.id === c.dataset.proj) : -1;
  // Dropping on a later card puts it after that card; on an earlier card, before it.
  const projects = c && c.dataset.proj !== id ? projectOrder(id, from < to ? list[to + 1]?.id : c.dataset.proj) : undefined;
  void saveProjects({ folders: projectFolders(id, name), projects }, c);
});
document.addEventListener("keydown", (e) => {
  const c = e.target.closest?.("[data-proj]"); if (!c || !e.altKey || !["ArrowLeft", "ArrowRight"].includes(e.key)) return; e.preventDefault();
  const list = store.overview.projects, at = list.findIndex((p) => p.id === c.dataset.proj), id = c.dataset.proj;
  if (e.key === "ArrowLeft" && at > 0) void saveProjects({ projects: projectOrder(id, list[at - 1].id) }, c);
  else if (e.key === "ArrowRight" && at < list.length - 1) void saveProjects({ projects: projectOrder(id, list[at + 2]?.id) }, c);
  document.querySelector(`[data-proj="${CSS.escape(id)}"]`)?.focus();
});

function boardBacklogs(projects, jiraCounts) {
  return `<details class="adv" id="board-backlogs" data-live><summary>Backlog by project (${projects.length})</summary>
    <p class="hint">Open a project’s backlog to work on saved tasks or Jira tickets.</p>
    ${projects.length ? `<ul class="rows">${projects.map(p => {
      const jiraCount = jiraCounts?.get(p.id);
      const jiraLabel = !p.jira_linked ? "" : typeof jiraCount === "number" ? `Jira backlog (${jiraCount}${jiraCount === 50 ? " shown" : ""})`
        : jiraCount === null ? "Jira count unavailable. Reopen this section to try again." : "Loading Jira count…";
      return `<li><a href="/p/${encodeURIComponent(p.id)}/tickets">${pdot(p.id)}${esc(p.name)} backlog</a>
        <div class="hint">Local backlog (${p.backlog_count})${jiraLabel ? `, ${jiraLabel}` : ""}</div></li>`;
    }).join("")}</ul>` : '<p class="empty">Add a project above to start saving tasks.</p>'}</details>`;
}

export const home = {
    async load() {
      this.editing = false;
      this.motionRows = new Map();
      this.jiraCounts = new Map();
      view.innerHTML = `<div id="home" class="stack">${loadingLine}</div>`; document.title = "Foreman";
      if (overviewDirty || overviewRequest) await loadOverview();
      if (current === this) this.paint();
    },
    async refresh() { this.paint(); },
    paint(immediate = false) {
      const host = document.getElementById("home");
      if (!host) return;
      if (overviewError) return patch(host, `<p class="empty" role="alert">${esc(overviewError)} Reload the page to try again.</p>`);
      const o = store.overview; remember([...o.needs_you, ...o.running, ...o.recent]);
      const now = Date.now(), waiting = boardWaiting(o);
      clearTimeout(this.snoozeTimer);
      const ends = [...waiting, ...(o.task_notices || [])].map(t => Date.parse(t.snooze?.until)).filter(end => end > now);
      if (ends.length) this.snoozeTimer = setTimeout(() => { this.paint(true); paintNav(); }, Math.max(0, Math.min(...ends) - Date.now()));
      const folders = o.folders || [], foldered = new Set(folders.flatMap((f) => f.projects));
      const needsCount = id => waiting.filter(t => t.project === id && !snoozed(t, now)).length;
      const activeProjects = new Set();
      const projectButton = p => {
        const needs = needsCount(p.id);
        const running = ["planning", "running", "checking", "landing"].reduce((sum, state) => sum + (p.counts[state] || 0), 0);
        return `<a class="btn${activeProjects.has(p.id) ? " board-active" : ""}" href="/p/${encodeURIComponent(p.id)}" data-key="project-${esc(p.id)}" title="${esc(p.name)}">
          ${pdot(p.id)}<span class="project-name">${esc(p.name)}</span>${needs ? `<span class="count">${needs}<span class="sr"> waiting for you</span></span>` : ""}
          ${running ? `<span class="soft">${running} running</span>` : ""}</a>`;
      };
      const card = (p) => {
        const active = ["planning", "queued", "running", "checking", "landing"].reduce((a, k) => a + (p.counts[k] || 0), 0); const needs = needsCount(p.id);
        return `<a class="proj" href="/p/${esc(p.id)}" draggable="true" data-proj="${esc(p.id)}" style="${pc(p.id)}" title="Drag to reorder (or hold Option and press the left or right arrow)"><span class="pbody"><strong><span>${pdot(p.id)}${esc(p.name)}</span>${needs ? `<span class="count">${needs}</span>` : ""}</strong><span class="soft">${active ? `${active} in motion` : "Nothing in motion"}, ${p.counts.done || 0} done</span></span></a>`;
      };
      const recent = [...o.recent, ...(this.recentExtra?.tasks || []).filter(task => !o.recent.some(row => row.id === task.id))];
      const folderDisabled = this.projectSave ? "disabled" : "";
      const orderError = this.orderError ? `<p class="inline-error" role="alert">${esc(this.orderError)} Try changing the projects or folders again.</p>` : "";
      const toggle = `<button type="button" class="quiet" id="edit-projects" aria-expanded="${!!this.editing}" title="Arrange projects and folders">${this.editing ? "Done" : "Edit"}</button>`;
      const projects = () => this.editing ? section("Projects", null, `${orderError}${this.projectSave ? `<p class="hint" role="status">${esc(this.projectSave)}</p>` : ""}<div class="actions folder-actions">${toggle}<button id="new-folder" ${folderDisabled}>New folder</button></div>${folders.map((f) =>
          `<div class="folder" data-folder="${esc(f.name)}"><div class="folder-head"><h3>${esc(f.name)}</h3><span class="count">${f.projects.length}</span></div><details class="adv" data-key="edit-${esc(f.name)}"><summary>Edit folder</summary><div class="actions"><button data-rename-folder="${esc(f.name)}" ${folderDisabled}>Rename</button>${!f.projects.length ?
            `<button class="quiet" data-delete-folder="${esc(f.name)}" ${folderDisabled}>Delete folder</button>` : ""}</div>${f.projects.length ? `<ul class="rows">${o.projects.filter((p) => f.projects.includes(p.id)).map(p =>
            `<li class="action-row"><span>${esc(p.name)}</span><button data-unfolder="${esc(p.id)}" ${folderDisabled} aria-label="Remove ${esc(p.name)} from folder">Remove from folder</button></li>`).join("")}</ul>` : ""}</details><div class="grid">${
            o.projects.filter((p) => f.projects.includes(p.id)).map(card).join("")}</div>${!f.projects.length ? `<p class="empty">Drag projects here</p>` : ""}</div>`).join("")}
          <div class="grid" data-unfoldered>${o.projects.filter((p) => !foldered.has(p.id)).map((p) => card(p)).join("")}<a class="proj add" href="/projects/new"><span>Add a project<br><small class="soft"><span data-folder-drop-msg role="status">or drop a folder or git link here</span></small></span></a></div>`, "section-group") : `<nav class="board-projects" aria-label="Projects">
        ${folders.map(f => {
          const members = o.projects.filter(p => f.projects.includes(p.id));
          return members.length ? `<h2>${esc(f.name)}</h2>${members.map(projectButton).join("")}` : "";
        }).join("")}
        ${folders.length ? "<h2>Other projects</h2>" : ""}
        ${o.projects.filter(p => !foldered.has(p.id)).map(projectButton).join("")}<a class="btn" href="/projects/new">Add a project</a>${toggle}</nav>`;
      const notices = o.notices || [];
      const info = notices.filter(x => x.kind !== "node-upgrade");
      const update = o.self_update;
      const restart = update?.restart_notice && !update.dismissed ? `<p class="hint" role="status">${esc(update.restart_notice)}</p>` : "";
      const updateAction = ["blocked", "rolled-back", "available", "restart-pending"].includes(update?.state);
      const applied = updateAction ? "" : restart + (update?.state === "applied" ? selfUpdateCard(update) : "");
      const alerts = `
        ${o.task_warning ? `<div class="card notice tone-wait" role="status">${esc(o.task_warning)}</div>` : ""}
        ${o.environment?.length ? `<div class="card notice" role="status"><a href="/machine">Waiting on the Mac: ${esc([...new Set(o.environment.map(row => row.message))].join(" "))} Open Machine for fixes.</a></div>` : ""}
        ${upgradeNotices(o.cli_updates)}
        ${o.health?.failing ? `<div class="card notice"><a href="/settings#health">Health check found ${o.health.failing} ${o.health.failing === 1 ? "problem" : "problems"}. Open Settings to see the fix.</a></div>` : ""}
        ${notices.filter(x => x.kind === "node-upgrade").map(x => `<section class="card notice tone-wait" role="status"><a href="/machine">${esc(x.text)}</a><button type="button" data-self-update="restart">Restart</button></section>`).join("")}
        ${Object.entries(o.cli_updates?.agents || {}).filter(([, row]) => row.state === "available").map(([agent, row]) => `<section class="card notice"><a href="/settings">${esc(row.message)}</a> <button data-cli-action="update" data-agent="${esc(agent)}">Update</button><span class="hint" role="status"></span></section>`).join("")}
        ${updateAction ? selfUpdateCard(update) + restart : ""}`.trim();
      const sections = boardSections(o, { esc, pdot, projectName, activity: id => store.activity.get(id), alerts, activeProjects, motionRows: this.motionRows }, now);
      patch(host, `<h1 class="sr">Board</h1>
        ${projects()}
        ${sections}
        ${info.length ? `<details class="adv" data-key="board-notices"><summary>Notices (${info.length})</summary>
          ${info.map(x => `<div class="card notice"><a href="${esc(x.href || "/settings")}">${esc(x.text)}</a>${x.kind === "models" ?
            '<p class="hint">Open Models by kind of task in Settings to review the available models and evidence.</p><button type="button" class="quiet" data-dismiss-notice>Dismiss</button>' : ""}</div>`).join("")}</details>` : ""}
        ${applied ? `<details class="adv" data-key="board-updates"><summary>Foreman updates</summary>${applied}</details>` : ""}
        ${boardBacklogs(o.projects, this.jiraCounts)}
        <details class="adv" data-key="recently-finished"><summary>Recently finished (${recent.length} shown)</summary>${recent.length ? `<ul class="rows">${recent.map(t => finishedRow(t)).join("")}</ul>${(this.recentExtra?.more ?? o.recent_more) ? `<button type="button" id="recent-more" ${this.recentBusy ? "disabled" : ""}>${this.recentBusy ? "Loading finished tasks…" : "Show more finished tasks"}</button>` : ""}${this.recentError ? `<p class="inline-error" role="alert">${esc(this.recentError)} Try Show more finished tasks again.</p>` : ""}` : `<p class="empty">Accept a finished task to see it here.</p>`}</details>
        ${landedToday(o, projectName, landedTodayOpen(), this.showAllLanded)}`, undefined, immediate);
      // Open sections can defer all or part of a patch. Only time rows actually shown.
      const shown = new Map(), running = new Map(o.running.map(t => [t.id, t]));
      const painted = Date.now();
      let deadline = Infinity;
      for (const el of host.querySelectorAll('[data-key="now"] > .board-rows > li[data-key]')) {
        const id = el.dataset.key, previous = this.motionRows.get(id);
        const task = running.get(id) || previous?.task;
        if (!task) continue;
        // Two seconds for the label, then --dur-3 for the close.
        const until = el.classList.contains("board-landed") ? previous?.until ?? painted + 2320 : undefined;
        shown.set(id, { task, until });
        if (until > painted) deadline = Math.min(deadline, until);
      }
      this.motionRows = shown;
      clearTimeout(this.landedTimer);
      if (deadline < Infinity) this.landedTimer = setTimeout(() => this.paint(), deadline - painted);
      bind(document.getElementById("edit-projects"), "click", () => {
        this.editing = !this.editing;
        this.paint(true);
        document.getElementById("edit-projects")?.focus();
      });
      for (const id of ["older-tasks", "waiting-to-start"]) {
        const fold = document.getElementById(id);
        if (fold) fold.ontoggle = () => {
          try { localStorage.setItem(`foreman-${id}-open`, String(fold.open)); } catch {}
        };
      }
      const backlogs = document.getElementById("board-backlogs");
      if (backlogs) backlogs.ontoggle = () => {
        if (!backlogs.open) return;
        const counts = this.jiraCounts;
        for (const project of store.overview.projects.filter(p => p.jira_linked)) {
          void api(`/api/projects/${encodeURIComponent(project.id)}/jira/tickets`, { method: "GET", action: { managed: true } })
            .then(({ tickets }) => counts.set(project.id, tickets.length), () => counts.set(project.id, null))
            .then(() => { if (current === this && this.jiraCounts === counts) this.paint(true); });
        }
      };
      bindModelCards(host, api, async () => {
        await loadOverview(true);
        this.paint(true);
      });
      const landed = document.getElementById("landed-today");
      if (landed) landed.ontoggle = () => {
        try { localStorage.setItem("foreman-landed-today-open", String(landed.open)); } catch {}
      };
      bind(document.getElementById("landed-all"), "click", event => {
        const button = event.currentTarget;
        this.showAllLanded = button.getAttribute("aria-expanded") !== "true";
        button.setAttribute("aria-expanded", String(this.showAllLanded));
      });
      host.querySelectorAll("[data-snooze]").forEach(button => bind(button, "click", async () => {
        const row = button.closest("li"), id = row.dataset.snoozeNotice;
        const errorLine = row.querySelector('[role="alert"]');
        errorLine.textContent = "";
        button.disabled = true;
        try {
          const result = await api(`/api/task-notices/${encodeURIComponent(id)}/snooze`, { method: "POST", body: { for: button.dataset.snooze }, action: { control: button, busy: "Saving snooze…", error: errorLine } });
          const notice = store.overview.task_notices?.find(n => n.id === id);
          if (notice) notice.snooze = result.snooze;
          this.paint(true); paintNav();
        } catch {}
        finally { button.disabled = false; }
      }));
      const more = document.getElementById("recent-more");
      if (more) more.onclick = async () => {
        if (this.recentBusy) return;
        const tasks = this.recentExtra?.tasks || [];
        this.recentBusy = more.disabled = true;
        more.textContent = "Loading finished tasks…";
        this.recentError = null;
        try {
          const after = (tasks.at(-1) || o.recent.at(-1)).id;
          const page = await api(`/api/recent-tasks?after=${encodeURIComponent(after)}`, { method: "GET", action: { control: more, managed: true } });
          this.recentExtra = { tasks: [...tasks, ...page.tasks], more: page.more };
        } catch (error) { this.recentError = error.message; }
        finally { this.recentBusy = false; this.paint(true); }
      };
      document.querySelectorAll("[data-dismiss-task-notice]").forEach(b => bind(b, "click", async () => {
        try {
          await api(`/api/task-notices/${b.dataset.dismissTaskNotice}/dismiss`, { method: "POST", action: { control: b, busy: "Dismissing…", repaint: async () => {
            await loadOverview(true);
            this.paint(true);
          } } });
        } catch {}
      }));
      document.querySelectorAll("[data-create-notice]").forEach(b => bind(b, "click", async () => {
        const status = b.closest("li").querySelector(":scope > div > [role=alert]");
        try { const result = await api(`/api/task-notices/${b.dataset.createNotice}`, { method: "POST", action: { control: b, busy: "Creating task…", error: status } }); go("/t/" + result.task); }
        catch {}
      }));
      host.querySelectorAll("[data-upgrade-test]").forEach(button => bind(button, "click", () => testUpgrade(button)));
      document.querySelectorAll("[data-dismiss-notice]").forEach((b) => bind(b, "click", async () => {
        try { await api("/api/models/seen", { method: "POST", action: { control: b, busy: "Dismissing…" } }); store.overview.notices = store.overview.notices.filter(x => x.kind !== "models"); this.paint(true); }
        catch {}
      }));
      const nameFolder = (trigger, oldName) => {
        const dialog = document.createElement("dialog");
        dialog.className = "folder-dialog";
        dialog.setAttribute("aria-labelledby", "folder-dialog-title");
        dialog.innerHTML = `<form class="form"><h2 id="folder-dialog-title">${oldName === undefined ? "New folder" : "Rename folder"}</h2><div><label for="folder-name">Folder name</label><input type="text" id="folder-name" name="name" value="${esc(oldName || "")}" maxlength="60" required autocomplete="off"><p class="inline-error" role="alert"></p></div><div class="actions"><button type="button" data-cancel>Cancel</button><button class="primary" type="submit">${oldName === undefined ? "Create folder" : "Save name"}</button></div></form>`;
        dialog.querySelector("[data-cancel]").addEventListener("click", () => dialog.close());
        dialog.addEventListener("close", () => dialog.remove());
        dialog.querySelector("form").addEventListener("submit", (e) => {
          e.preventDefault();
          const input = dialog.querySelector("input"), name = input.value.trim();
          const latest = store.overview.folders || [];
          if (!name || latest.some((f) => f.name !== oldName && f.name.toLowerCase() === name.toLowerCase())) {
            dialog.querySelector(".inline-error").textContent = "Each folder needs its own name (up to 60 characters).";
            input.focus(); return;
          }
          dialog.close();
          void saveProjects({ folders: oldName === undefined ? [...latest, { name, projects: [] }] : latest.map(f => f.name === oldName ? { ...f, name } : f) }, trigger);
        });
        document.body.append(dialog); dialog.showModal();
        dialog.querySelector("input").focus(); dialog.querySelector("input").select();
      };
      bind(document.getElementById("new-folder"), "click", e => nameFolder(e.currentTarget));
      document.querySelectorAll("[data-rename-folder]").forEach((b) => bind(b, "click", () => nameFolder(b, b.dataset.renameFolder)));
      document.querySelectorAll("[data-delete-folder]").forEach((b) => bind(b, "click", () => saveProjects({ folders: folders.filter(f => f.name !== b.dataset.deleteFolder) }, b)));
      document.querySelectorAll("[data-unfolder]").forEach((b) => bind(b, "click", (e) => { e.preventDefault(); e.stopPropagation(); void saveProjects({ folders: projectFolders(b.dataset.unfolder) }, b); }));
    },
  };

const duration = ms => {
  const minutes = Math.max(0, Math.round(ms / 60000));
  if (minutes >= 1440) return plural(Math.floor(minutes / 1440), "day");
  if (minutes >= 60) return Math.floor(minutes / 60) + " hr " + minutes % 60 + " min";
  return minutes ? minutes + " min" : "less than a min";
};
const clock = at => new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const plural = (count, unit) => count + " " + unit + (count === 1 ? "" : "s");
const time = value => {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Infinity;
};

export function boardSections(o, { esc, pdot, projectName, activity, activeProjects, motionRows, alerts = "" }, now = Date.now()) {
  const waiting = boardWaiting(o).sort((a, b) => (waitingSince(b) || 0) - (waitingSince(a) || 0));
  const waitingIds = new Set(waiting.map(t => t.id));
  const running = o.running.filter(t => !waitingIds.has(t.id));
  const fresh = [], older = [], sleeping = [];
  for (const item of waiting) {
    if (snoozed(item, now)) sleeping.push(item);
    else if (waitingSince(item) < now - 7 * 86400000) older.push(item);
    else fresh.push(item);
  }
  const row = (task, motion, active, step) => boardRow(task, { pdot, projectName, active, step }, now, motion);
  const list = rendered => `<ul class="rows board-rows">${rendered.join("")}</ul>`;
  const rows = items => list(items.map(t => row(t)));
  const fold = (id, summary, rendered) => `<details class="adv" id="${id}" data-live${foldOpen(id) ? " open" : ""}>
    <summary>${summary}</summary>${rendered}</details>`;
  const pending = running.map(t => (t.stages || []).filter(stage => (stage.state === "in progress" || stage.state === "not started") && !["You", "Done"].includes(stage.name)));
  const estimated = pending.length && pending.every(stages => stages.length && stages.every(stage => Number.isFinite(stage.remaining_ms ?? stage.expected_ms)));
  const total = estimated && pending.flat().reduce((ms, stage) => ms + (stage.remaining_ms ?? stage.expected_ms), 0);
  const clear = estimated ? `Estimated queue time: ${duration(total)} of work, plus any waits.` : "A queue estimate will appear when there is enough timing history.";
  const moving = [], waitingToStart = [];
  const landed = new Set();
  if (motionRows?.size) {
    for (const { id } of o.landed || []) {
      const row = motionRows.get(id);
      if (!row || waitingIds.has(id) || row.until <= now || still()) continue;
      landed.add(id);
      running.push(row.task);
    }
  }
  let count = 0;
  for (const t of running.sort((a, b) => String(a.created).localeCompare(String(b.created)))) {
    if (landed.has(t.id)) {
      moving.push(boardRow(t, { pdot, projectName, landed: true }, now));
      continue;
    }
    const stage = t.stages?.find(stage => stage.current);
    const step = stage?.name || "Starting";
    const wait = stage?.waiting_reason?.replace(/ \([a-z0-9-]+-\d{4,}\)/gi, "").replace(/test copy for [a-z0-9-]+-\d+ to stop/i, "test copy to stop");
    const left = stage?.remaining_ms;
    const ahead = stage?.queue_ahead;
    const live = stage?.state === "in progress" && stage.timing_live !== false;
    let detail, prefix = esc(step) + ": ";
    if (wait || ahead > 0) {
      const reason = wait || "Waiting its turn";
      detail = esc(ahead > 0 && !/\bahead\b/i.test(reason) ? `${reason.replace(/\.$/, "")}, ${ahead} ahead` : reason);
    } else if (left > 0) {
      const label = stage.label?.replace(/, (?:less than a minute|\d+ min) left$/, "") || step;
      if (label === step || label === step + " in progress") prefix = "";
      const tick = live ? ` data-tick="${esc(left)}" data-tick-board="${esc(label)}"` : "";
      detail = `<span${tick}>${esc(label)}, ${left < 60000 ? "less than a minute" : "about " + duration(left)} left</span>`;
    } else {
      const label = (stage?.is_testing ? stage.label : activity(t.id)) || stage?.label || "Getting ready";
      if (label === step || label === step + " in progress") prefix = "";
      detail = esc(label) + (live && Number.isFinite(stage.working_ms) ? ` <span data-tick="${stage.working_ms}">${duration(stage.working_ms)} elapsed</span>` : "");
    }
    const group = wait?.startsWith("Starts after ") ? waitingToStart : moving;
    const active = stage?.state === "in progress" && !stage.waiting_reason && !(ahead > 0);
    if (active) activeProjects?.add(t.project);
    if (group === moving) count++;
    group.push(row(t, prefix + detail, active, step));
  }
  const notices = boardNotices(o.task_notices || [], now, o.model_recommendations);
  const empty = older.length ? "Nothing new is waiting. Open older tasks below."
    : notices.waiting || alerts ? "No tasks are waiting for you. See the notices below In motion."
    : "Nothing is waiting for you. New plans, questions and results will appear here.";
  return `<section data-key="needs-you"><div class="sec-head"><h2>Needs you</h2></div>
      ${fresh.length ? rows(fresh) : `<p class="empty">${empty}</p>`}
      ${older.length ? fold("older-tasks", plural(older.length, "older task") + ". Waiting more than a week", rows(older)) : ""}</section>
    <section data-key="now"><div class="sec-head"><h2>In motion</h2><span class="n">${count}</span>${count ? `<p class="hint">${clear}</p>` : ""}</div>
      ${moving.length ? list(moving) : `<p class="empty">${waitingToStart.length ? "Nothing has started yet. Open the list below to see why." : "Nothing is in motion. Open a project above to start work."}</p>`}
      ${waitingToStart.length ? fold("waiting-to-start", waitingToStart.length + " waiting to start", list(waitingToStart)) : ""}</section>
    ${notices.waiting}${alerts}
    ${sleeping.length ? `<details class="adv" data-key="snoozed"><summary>Snoozed: ${sleeping.length}</summary>${rows(sleeping)}</details>` : ""}
    ${notices.suggestions}`;
}

function foldOpen(id) {
  try { return localStorage.getItem(`foreman-${id}-open`) === "true"; } catch { return false; }
}

function landedTodayOpen() {
  try { return localStorage.getItem("foreman-landed-today-open") === "true"; } catch { return false; }
}

export function landedToday(o, projectName, open = false, showAll = false) {
  const tasks = [...(o.landed || [])].sort((a, b) => time(b.landed_at) - time(a.landed_at));
  const groups = new Map();
  for (const [index, task] of tasks.entries()) {
    if (!groups.has(task.project)) groups.set(task.project, []);
    groups.get(task.project).push({ task, extra: index >= 10 });
  }
  const counts = [...groups].sort(([, a], [, b]) => b.length - a.length)
    .map(([project, rows]) => `${esc(projectName(project))} ${rows.length}`).join(", ");
  const rows = [...groups].map(([project, entries]) => `<div class="board-landed-group${entries[0].extra ? " board-landed-extra" : ""}">
    <h3>${esc(projectName(project))}</h3><ul class="rows">${entries.map(({ task, extra }) =>
      `<li${extra ? ' class="board-landed-extra"' : ""}><a href="${esc(task.href || "/t/" + encodeURIComponent(task.id))}">${esc(task.title)} <span class="tnum">${esc(task.id)}</span></a>
        <time class="meta" datetime="${esc(task.landed_at)}">${esc(clock(task.landed_at))}</time></li>`).join("")}</ul></div>`).join("");
  const releases = [...(o.landed_releases || [])].sort((a, b) => time(b.at) - time(a.at));
  return `<details class="adv" id="landed-today"${open ? " open" : ""}><summary>Landed today: ${tasks.length}${counts ? ` <span class="hint">${counts}</span>` : ""}</summary>
    <div id="landed-tasks">${rows || '<p class="empty">No tasks have landed today. Finished work will appear here.</p>'}</div>
    ${tasks.length > 10 ? `<button class="quiet" id="landed-all" type="button" aria-controls="landed-tasks" aria-expanded="${showAll}"><span class="board-landed-show">Show all ${tasks.length}</span><span class="board-landed-hide">Show first 10</span></button>` : ""}
    ${releases.length ? `<div class="board-landed-group"><h3>Releases</h3><ul class="rows">${releases.map(release =>
      `<li><a href="/p/${encodeURIComponent(release.project)}/release${release.anchor ? "#" + esc(release.anchor) : ""}">${esc(projectName(release.project))}: Build ${esc(release.build || "with no number")} ${release.anchor ? "is running" : "went out"}</a>
        <time class="meta" datetime="${esc(release.at)}">${esc(clock(release.at))}</time></li>`).join("")}</ul></div>` : ""}</details>`;
}
