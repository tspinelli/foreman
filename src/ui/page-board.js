import { store, current, dragsFiles, view, loadingLine, overviewDirty, overviewRequest, loadOverview, rememberDependencies, tnum, pc, pdot, projectName, recentRows, updateSentence, updateList, overviewError, patch, remember, pmark, selfUpdateCard, ticket, waitingRow, steady, row, finishedRow, bind } from "./app.js";
import { api, esc, section } from "./view-helpers.js";

// Reorder projects on the board by dragging a card, or with Option + left/right arrow on a focused card.
function moveProject(id, beforeId) {
  const list = store.overview.projects, from = list.findIndex((p) => p.id === id); if (from < 0 || id === beforeId) return;
  const [item] = list.splice(from, 1); const to = beforeId ? list.findIndex((p) => p.id === beforeId) : list.length;
  list.splice(to < 0 ? list.length : to, 0, item); current.paint();
  api("/api/settings", { method: "PUT", body: { project_order: list.map((p) => p.id) } }).catch(() => {});
}
function saveFolders(folders) {
  store.overview.folders = folders; current.paint();
  api("/api/settings", { method: "PUT", body: { folders } }).catch(async (ex) => {
    alert(ex.message);
    try { store.overview = await api("/api/overview"); current.paint(); } catch {}
  });
}
function folderProject(id, name) {
  saveFolders((store.overview.folders || []).map((f) => ({ ...f, projects: [...f.projects.filter((p) => p !== id), ...(f.name === name ? [id] : [])] })));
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
  folderProject(id, name);
  // Dropping on a later card puts it after that card; on an earlier card, before it.
  if (c && c.dataset.proj !== id) moveProject(id, from < to ? list[to + 1]?.id : c.dataset.proj);
});
document.addEventListener("keydown", (e) => {
  const c = e.target.closest?.("[data-proj]"); if (!c || !e.altKey || !["ArrowLeft", "ArrowRight"].includes(e.key)) return; e.preventDefault();
  const list = store.overview.projects, at = list.findIndex((p) => p.id === c.dataset.proj), id = c.dataset.proj;
  if (e.key === "ArrowLeft" && at > 0) moveProject(id, list[at - 1].id); else if (e.key === "ArrowRight" && at < list.length - 1) moveProject(id, list[at + 2]?.id);
  document.querySelector(`[data-proj="${CSS.escape(id)}"]`)?.focus();
});

export const home = {
    async load() {
      view.innerHTML = `<div id="home" class="stack">${loadingLine}</div>`; document.title = "Foreman";
      let saved; try { saved = localStorage.getItem("foreman-last-here"); } catch {}
      const since = saved && Number.isFinite(Date.parse(saved)) && Date.parse(saved) <= Date.now() ? saved : new Date(Date.now() - 16 * 3600000).toISOString();
      if (this.since !== since) this.summary = null;
      this.since = since; try { localStorage.setItem("foreman-last-here", since); } catch {}
      if (overviewDirty || overviewRequest) await loadOverview();
      if (current === this) await this.refresh();
    },
    async refresh() {
      if (store.overview) { const visible = [...store.overview.needs_you, ...store.overview.running]; await rememberDependencies(visible, visible); }
      this.paint(); const request = this.request = (this.request || 0) + 1, since = this.since;
      try { const data = await api(`/api/summary?since=${encodeURIComponent(since)}`); if (request === this.request && since === this.since) { this.summary = data; if (current === this) this.paint(); } } catch {}
    },
    summaryCard() {
      const s = this.summary; if (!s) return "";
      const waitingIds = new Set([...s.waiting, ...s.stuck].map((t) => t.id));
      const landed = s.finished.filter((t) => !waitingIds.has(t.id)); // "finished" also holds work that is waiting on the owner
      const tokens = s.tokens.new >= 1e6 ? (s.tokens.new / 1e6).toFixed(2) + "M" : s.tokens.new >= 1e3 ? Math.round(s.tokens.new / 1e3) + "k" : String(s.tokens.new);
      const stats = [
        [landed.length, landed.length === 1 ? "task landed" : "tasks landed", "good"],
        [s.waiting.length, "waiting for you", "wait"],
        [s.stuck.length, "stuck", "bad"],
        [s.releases.length, s.releases.length === 1 ? "build cut" : "builds cut", "info"],
        [tokens, `tokens in ${s.tokens.runs} run${s.tokens.runs === 1 ? "" : "s"}`, "quiet", s.tokens.new || s.tokens.runs],
      ].filter(([n, , , show]) => (show === undefined ? n : show));
      if (!stats.length && !s.tuning_changes?.length && !s.cli_updates?.length && !s.updates?.length && !s.cleanup && !s.health && !s.providers?.length) return "";
      const what = { decision: "Needs your decision", ready: "Ready to try and accept", "plan-ready": "Plan to approve", questions: "Has a question for you", stuck: "Stuck" };
      const item = (t, tone) => `<li class="sum-item tone-${tone}"><a class="sum-task" href="/t/${esc(t.id)}"><span class="t">${tnum(t.id)}${esc(t.title)}</span><span class="sum-meta"><span class="pchip" style="${pc(t.project)}">${pdot(t.project)}${esc(projectName(t.project))}</span>${t.jira_key ? `<span>${esc(t.jira_key)}</span>` : ""}<span class="state ${tone}"${tone === "good" ? ' aria-label="Landed"' : ""}>${tone === "good" ? (t.kind === "research" ? "✓ Done" : "✓ Landed") : esc(t.kind === "research" && t.state === "ready" ? "Report ready" : what[t.state] || t.reason || "")}</span></span></a></li>`;
      const time = new Date(s.since).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });
      return `<section id="home-summary" class="card summary">
        <div class="sum-head"><div><h2>Since you were last here</h2><p class="soft">${esc(time)}</p></div><button id="summary-got-it">Got it</button></div>
        <div class="stats">${stats.map(([n, label, tone]) => `<div class="stat tone-${tone}"><b>${esc(String(n))}</b><span>${esc(label)}</span></div>`).join("")}</div>
        ${s.waiting.length || s.stuck.length ? `<div class="sum-group"><h3>Waiting for you <span class="count">${s.waiting.length + s.stuck.length}</span></h3><ul class="rows flat sum-list">${s.stuck.map((t) => item(t, "bad")).join("")}${s.waiting.map((t) => item(t, "wait")).join("")}</ul></div>` : ""}
        ${landed.length ? `<div class="sum-group"><h3>Landed <span class="count">${landed.length}</span></h3>${recentRows(landed, (t) => item(t, "good"), "rows flat sum-list two-col sum-landed", "landed-more", 4)}</div>` : ""}
        ${s.releases.length ? `<div class="sum-group"><h3>Builds cut <span class="count">${s.releases.length}</span></h3>${recentRows(s.releases, (r) => `<li><a class="t" href="/p/${esc(r.project)}/release">Build ${esc(r.build || "(number unknown)")}</a><span class="sub">${pdot(r.project)}${esc(projectName(r.project))}</span></li>`, "rows flat sum-list", "builds-more")}</div>` : ""}
        ${s.cleanup ? `<p>Cleaned up ${(s.cleanup.freed / 1073741824).toFixed(1)} GB of old build folders.</p>` : ""}
        ${s.tuning_changes?.length ? `<div class="sum-group"><h3>Settings Foreman changed <span class="count">${s.tuning_changes.length}</span></h3>${recentRows(s.tuning_changes, (change) => `<li class="sum-setting"><span class="pchip" style="${pc(change.project)}">${pdot(change.project)}${esc(projectName(change.project))}</span><span>${esc(change.text)}</span><a href="/p/${esc(change.project)}/settings">Undo in Project settings</a></li>`, "rows flat sum-list", "tuning-more")}</div>` : ""}
        ${(s.providers || []).map(row => `<p>${esc(row.text)}</p>`).join("")}
        ${s.health ? `<p>${esc(s.health.line)}</p>` : ""}
        ${(s.cli_updates || []).map(line => `<p>${esc(line)}</p>`).join("")}
        ${(s.updates || []).map(u => `<p>Foreman updated. ${esc(updateSentence(u.tasks))}</p>${updateList(u.tasks, "summary-update-" + esc(u.commit))}`).join("")}
      </section>`;
    },
    paint() {
      const host = document.getElementById("home");
      if (!host) return;
      if (overviewError) return patch(host, `<p class="empty" role="alert">${esc(overviewError)} Reload the page to try again.</p>`);
      const o = store.overview; remember([...o.needs_you, ...o.running, ...o.recent]);
      const updateNeedsRecovery = ["blocked", "rolled-back"].includes(o.self_update?.state) || (o.self_update?.state === "restart-pending" && (o.self_update.recovery || o.self_update.failed));
      const waiting = o.waiting || [], n = o.needs_you.length + waiting.length;
      const head = n === 0 ? "Nothing needs you" : n === 1 ? "1 thing needs you" : `${n} things need you`;
      const lede = n === 0
        ? (o.running.length ? "Work is moving. You'll see it here the moment something is ready or stuck." : "Nothing is running. Open a project to start a task.")
        : "Each of these is waiting on a decision only you can make.";
      const folders = o.folders || [], foldered = new Set(folders.flatMap((f) => f.projects));
      const card = (p, inFolder = false) => {
        const active = ["planning", "queued", "running", "checking", "landing"].reduce((a, k) => a + (p.counts[k] || 0), 0); const needs = [...o.needs_you, ...waiting].filter((t) => t.project === p.id).length;
        const link = `<a class="proj" href="/p/${esc(p.id)}" draggable="true" data-proj="${esc(p.id)}" style="${pc(p.id)}" title="Drag to reorder (or hold Option and press the left or right arrow)">${pmark(p.id)}<span class="pbody"><strong>${esc(p.name)}${needs ? `<span class="count">${needs}</span>` : ""}</strong><span class="soft">${active ? `${active} in progress` : "Nothing running"}, ${p.counts.done || 0} done</span></span></a>`;
        return inFolder ? `<div class="folder-project">${link}<button class="quiet" data-unfolder="${esc(p.id)}" aria-label="Remove ${esc(p.name)} from folder">Remove from folder</button></div>` : link;
      };
      const stuck = o.needs_you.filter(task => task.state === "stuck").length;
      patch(host, `
        <div class="page-head"><h1>${esc(head)}</h1><p class="lede">${esc(lede)}</p></div>
        ${o.health?.failing ? `<div class="card notice"><a href="/settings#health">Health check found ${o.health.failing} ${o.health.failing === 1 ? "problem" : "problems"}. Open Settings to see the fix.</a></div>` : ""}
        ${(o.notices || []).map((x) => `<div class="card notice tone-card tone-info"><a href="${esc(x.href || "/settings")}">${esc(x.text)}</a>${x.kind === "models" ? `<p class="hint">Open Models by kind of task in Settings to review the available models and evidence.</p>` : ""}${x.kind === "models" ? '<button type="button" class="quiet" data-dismiss-notice>Dismiss</button>' : ""}</div>`).join("")}
        ${Object.values(o.cli_updates?.agents || {}).filter(row => row.state === "failed").map(row => `<div class="card notice"><a href="/settings">${esc(row.message)}</a></div>`).join("")}
        ${updateNeedsRecovery ? selfUpdateCard(o.self_update) : ""}
        ${n ? `<section aria-label="Needs you">${o.needs_you.map((t) => ticket(t, { review: this.ticketReviews?.get(t.id) })).join("")}${waiting.length ? `<ul class="rows">${waiting.map(item => waitingRow(item, false)).join("")}</ul>` : ""}</section>` : ""}
        ${o.self_update?.restart_notice && !o.self_update.dismissed ? `<p class="hint" role="status">${esc(o.self_update.restart_notice)}</p>` : ""}
        ${!updateNeedsRecovery && ["available", "restart-pending", "applied"].includes(o.self_update?.state) ? selfUpdateCard(o.self_update) : ""}
        ${this.summaryCard()}
        ${section(`Work in progress (${o.running.length} in motion, ${stuck} stuck)`, null, o.running.length ? `<ul class="rows">${steady(o.running).map((t) => row(t, { move: true })).join("")}</ul>` : `<p class="empty">Start a task in a project to see its progress here.</p>`, "sheet", "Working now")}
        ${section("Projects", null, `<div class="actions folder-actions"><button id="new-folder">New folder</button></div>${folders.map((f) => `<div class="folder" data-folder="${esc(f.name)}"><div class="folder-head"><span aria-hidden="true">📁</span><h3>${esc(f.name)}</h3><span class="count">${f.projects.length}</span><button class="quiet" data-rename-folder="${esc(f.name)}">Rename</button>${!f.projects.length ? `<button class="quiet" data-delete-folder="${esc(f.name)}">Delete folder</button>` : ""}</div><div class="grid">${o.projects.filter((p) => f.projects.includes(p.id)).map((p) => card(p, true)).join("")}</div>${!f.projects.length ? `<p class="empty">Drag projects here</p>` : ""}</div>`).join("")}<div class="grid" data-unfoldered>${o.projects.filter((p) => !foldered.has(p.id)).map((p) => card(p)).join("")}<a class="proj add" href="/projects/new"><span>Add a project<br><small class="soft"><span data-folder-drop-msg role="status">or drop a folder here</span></small></span></a></div>`, "section-group")}
        ${section("Recently finished", null, o.recent.length ? `<ul class="rows">${[...o.recent, ...(this.recentExtra?.tasks || []).filter(task => !o.recent.some(row => row.id === task.id))].map(t => finishedRow(t)).join("")}</ul>${(this.recentExtra?.more ?? o.recent_more) ? `<button class="quiet" type="button" id="recent-more" ${this.recentBusy ? "disabled" : ""}>${this.recentBusy ? "Loading finished tasks…" : "Show more finished tasks"}</button>` : ""}${this.recentError ? `<p class="inline-error" role="alert">${esc(this.recentError)} Try Show more finished tasks again.</p>` : ""}` : `<p class="empty">Accept a finished task to see it here.</p>`)}`);
      const more = document.getElementById("recent-more");
      if (more) more.onclick = async () => {
        if (this.recentBusy) return;
        const tasks = this.recentExtra?.tasks || [];
        this.recentBusy = more.disabled = true;
        more.textContent = "Loading finished tasks…";
        this.recentError = null;
        try {
          const after = (tasks.at(-1) || o.recent.at(-1)).id;
          const page = await api(`/api/recent-tasks?after=${encodeURIComponent(after)}`);
          this.recentExtra = { tasks: [...tasks, ...page.tasks], more: page.more };
        } catch (error) { this.recentError = error.message; }
        finally { this.recentBusy = false; this.paint(); }
      };
      document.querySelectorAll("[data-dismiss-notice]").forEach((b) => bind(b, "click", async () => {
        try { await api("/api/models/seen", { method: "POST" }); store.overview.notices = store.overview.notices.filter(x => x.kind !== "models"); this.paint(); }
        catch (e) { alert(e.message); }
      }));
      const nameFolder = (oldName) => {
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
          saveFolders(oldName === undefined ? [...latest, { name, projects: [] }] : latest.map((f) => f.name === oldName ? { ...f, name } : f));
        });
        document.body.append(dialog); dialog.showModal();
        dialog.querySelector("input").focus(); dialog.querySelector("input").select();
      };
      bind(document.getElementById("new-folder"), "click", () => nameFolder());
      document.querySelectorAll("[data-rename-folder]").forEach((b) => bind(b, "click", () => nameFolder(b.dataset.renameFolder)));
      document.querySelectorAll("[data-delete-folder]").forEach((b) => bind(b, "click", () => saveFolders(folders.filter((f) => f.name !== b.dataset.deleteFolder))));
      document.querySelectorAll("[data-unfolder]").forEach((b) => bind(b, "click", (e) => { e.preventDefault(); e.stopPropagation(); folderProject(b.dataset.unfolder); }));
      bind(document.getElementById("summary-got-it"), "click", () => {
        this.since = new Date().toISOString(); try { localStorage.setItem("foreman-last-here", this.since); } catch {}
        this.request = (this.request || 0) + 1; this.summary = null; this.paint();
      });
    },
  };
