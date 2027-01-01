import { projectTabs } from "./project-tabs.js";
import { backlogHtml, bindBacklog } from "./backlog-rows.js";
import { compactStageRail } from "./stage-rail.js";
import { imagePreview } from "./ui-helpers.js";
import { api, esc, jiraDoneHint, md, when } from "./view-helpers.js";

const sizeRank = { small: 0, medium: 1, large: 2 };

const finishedDependency = task => task?.state === "done" && !task.unlanded && !task.undone;

export function orderedBacklog(tasks, byId = new Map(tasks.map(task => [task.id, task]))) {
  const waits = task => task.after?.some(id => !finishedDependency(byId.get(id))) || false;
  const backlog = tasks.filter(task => task.backlog && !task.declined && ["inbox", "queued"].includes(task.state));
  const manual = backlog.some(task => task.backlog_ordered || task.rank === 0);
  backlog.sort((a, b) => (manual ? 0 : Number(waits(a)) - Number(waits(b)) ||
    (sizeRank[a.size] ?? 3) - (sizeRank[b.size] ?? 3)) ||
    (a.rank ?? Infinity) - (b.rank ?? Infinity) || a.created.localeCompare(b.created));
  const remaining = new Set(backlog.map(task => task.id));
  const ordered = [];
  while (remaining.size) {
    const next = backlog.find(task => remaining.has(task.id) && !task.after?.some(id => remaining.has(id)));
    if (!next) return ordered.concat(backlog.filter(task => remaining.has(task.id)));
    ordered.push(next);
    remaining.delete(next.id);
  }
  return ordered;
}

export function queueTabs(tab, backlogCount, jiraCount) {
  return `<div class="tabs" role="group" aria-label="Work source">
    <button type="button" data-queue-tab="backlog" aria-controls="queue-rows" aria-pressed="${tab === "backlog"}">Backlog (${backlogCount})</button>
    <button type="button" data-queue-tab="jira" aria-controls="queue-rows" aria-pressed="${tab === "jira"}">From Jira (${jiraCount ?? "…"})</button>
  </div>`;
}

export function selectionBar({ count, mode, feature, features, name, autoPlan, jiraCount, busy, base }) {
  if (!count) return "";
  const option = (value, text, selected) => `<option value="${esc(value)}"${value === selected ? " selected" : ""}>${esc(text)}</option>`;
  return `<form id="queue-start" class="card form">
    <div class="sec-head"><strong role="status">${count} picked</strong><button type="button" class="quiet push-end" data-clear-picks ${busy ? "disabled" : ""}>Clear picks</button></div>
    <div class="grid queue-fields">
      <div><label for="queue-mode">Run them</label><select id="queue-mode" aria-describedby="queue-mode-hint">
        ${option("ordered", "One after another in this order", mode)}
        ${option("parallel", "All at once", mode)}
        ${option("batch", "Plan them together as a batch", mode)}
      </select><p class="hint" id="queue-mode-hint">${mode === "batch" ? "Choose 2 to 10 unplanned items. Work starts after you approve the batch." : mode === "ordered" ? "Backlog picks run in the displayed order, then Jira picks in the order you ticked them. Each waits for the one before it to finish." : "Each pick can start when its prerequisites and a worker slot are ready."}</p></div>
      <div><label for="queue-feature">Land on</label><select id="queue-feature" aria-describedby="queue-feature-hint">
        ${option("base", base ? `Project base (${base})` : "Project base", feature)}
        ${features.map(f => option(f.branch, f.name, feature)).join("")}
        ${option("new", "A new feature", feature)}
      </select><p class="hint" id="queue-feature-hint">Choose where the finished changes should go.</p></div>
    </div>
    ${feature === "new" ? `<div><label for="queue-name">New feature name</label><input id="queue-name" type="text" maxlength="100" required value="${esc(name)}"></div>` : ""}
    ${jiraCount && mode !== "batch" ? `<details class="adv"><summary>Jira plan approval</summary><label class="pick"><input id="queue-auto" type="checkbox" role="switch" ${autoPlan ? "checked" : ""}> Don't stop for me to approve each Jira plan</label></details>` : ""}
    <div><button type="submit" class="primary" ${busy || mode === "batch" && (count < 2 || count > 10) ? "disabled" : ""}>${busy ? "Starting…" : `Start ${count} selected`}</button></div>
  </form>`;
}

function backlogMeta(task, tasks, before) {
  const linked = task.after?.map(id => tasks.get(id) || { id }).filter(dep => !finishedDependency(dep)) || [];
  const status = linked.length === 1 && linked[0].id === before?.id ? "After the one above"
    : linked.length ? `Waits for ${linked.map(dep => dep.title || dep.id).join(", ")}`
    : task.feature_work ? "Feature work" : "Ready";
  const source = task.jira_key ? task.jira_key : task.from_research ? "From research" : task.follow_up ? "Follow-up" : `Saved ${when(task.created)}`;
  return `<div class="queue-meta hint"><span>${esc(source)}</span><span>${esc(status)}</span>
    ${task.size ? `<span>Size: ${esc(task.size)}</span>` : ""}
    ${task.feature ? `<span>${esc(task.feature.replace(/^feature\//, ""))}</span>` : ""}${task.started_at ? compactStageRail(task.stages, esc) : ""}</div>`;
}

function jiraAge(ticket) {
  const date = Date.parse(ticket.created || ticket.updated);
  if (!Number.isFinite(date)) return "";
  const days = Math.max(0, Math.floor((Date.now() - date) / 86400000));
  return days ? `${days} ${days === 1 ? "day" : "days"} old` : "Today";
}

// A Jira ticket shown in place: what the reporter wrote, their comments and screenshots.
// For a ticket whose work is already done elsewhere: apply the project's "finished" Jira choices without a task.
function markDoneHtml(pv, key) {
  const j = pv.data?.project?.jira || {}, n = pv.releaseData?.next_build, k = esc(key), busy = pv.marking === key;
  const does = [j.done_status && `moves it to ${esc(j.done_status)}`, j.done_assignee && `assigns it to ${esc(j.done_assignee_name || "the person you chose")}`].filter(Boolean);
  if (!does.length) return `<p class="hint">To mark a ticket as already implemented, first choose its finished status in <a href="/p/${esc(pv.p)}/settings?section=connections">Jira and Telegram in Project settings</a>.</p>`;
  return `<div class="form inset-top"><div><label for="mk-${k}">Already implemented?</label>
    <div class="field-row"><input id="mk-${k}" class="path" type="text" data-keep="mk-${k}" placeholder="Build number (optional)" value="${busy || pv.markError ? esc(pv.markBuild || "") : ""}" ${busy ? "disabled" : ""}><button data-mark="${k}" ${busy ? "disabled" : ""}>${busy ? "Updating Jira…" : "Mark ready for testing"}</button></div>
    ${n ? `<p><button class="quiet" data-mark-next="${k}" data-build="${esc(n)}">Use the next build, ${esc(n)}</button></p>` : ""}
    <p class="hint">Updates Jira without making a task: ${does.join(" and ")}. With a build number it also adds the internal note "Resolved in build N."</p>
    ${pv.markError && !busy ? `<p class="inline-error" role="alert">${esc(pv.markError)}</p>` : ""}</div></div>`;
}
function ticketView(project, d) {
  if (!d) return `<p class="soft">Loading the ticket…</p>`;
  if (d.error) return `<p class="inline-error">${esc(d.error)}</p>`;
  return `<div class="prose">${md(d.body) || `<p class="soft">The ticket has no description.</p>`}
    ${d.comments?.length ? `<h3>Comments</h3>${d.comments.map((c) => `<p><strong>${esc(c.author)}</strong> <span class="soft">${esc(when(c.t))}</span></p>${md(c.body)}`).join("")}` : ""}</div>
    ${d.images?.length ? `<div class="attachments">${d.images.map((i) => { const u = `/api/projects/${encodeURIComponent(project)}/jira/images/${encodeURIComponent(i.id)}`; return imagePreview(u, i.name); }).join("")}</div>` : ""}`;
}


const canImport = ticket => !ticket.task_id || ticket.can_work_again;

function importPanel(key, draft, busy, blocked, conflict = "") {
  const disabled = busy ? "disabled" : "";
  const id = `jira-${esc(key)}`;
  return `<form class="form" data-jira-edit="${esc(key)}">
    <p class="hint">Edits change what Foreman builds, not the ticket in Jira.</p>
    <div><label for="${id}-title">Title</label>
      <input id="${id}-title" name="title" required value="${esc(draft.title)}" ${disabled}></div>
    <div><label for="${id}-request">Ticket text</label>
      <textarea id="${id}-request" name="request" rows="12" ${disabled}>${esc(draft.request)}</textarea></div>
    <div><label for="${id}-note">Your note</label>
      <textarea id="${id}-note" name="note" rows="3" aria-describedby="${id}-hint" ${disabled}>${esc(draft.note)}</textarea>
      <p id="${id}-hint">Anything Foreman should know or do differently. This wins over the ticket.</p></div>
    ${conflict ? `<p class="hint" role="alert">${esc(conflict)} Copy your edits before choosing Cancel to discard this draft.</p>` : draft.error ? `<p class="hint" role="alert">${esc(draft.error)} Try Start work again.</p>` : ""}
    <div class="actions"><button class="primary" type="submit" ${blocked || conflict ? "disabled" : ""}>${busy ? "Starting…" : "Start work"}</button>
      <button class="quiet" type="button" data-cancel-import ${disabled}>Cancel</button></div>
  </form>`;
}

export const tickets = {
    hasDraft() { return Object.values(this.importDrafts || {}).some(draft => draft.edited); },
    saveImports() {
      if (this.ui.current !== this) return;
      try { sessionStorage.setItem(this.importKey, JSON.stringify(this.importDrafts)); } catch {}
    },
    async loadTickets(refresh) {
      this.loadingTickets = true;
      this.paint();
      try { this.tickets = (await api(`/api/projects/${encodeURIComponent(this.p)}/jira/tickets${refresh ? "?refresh=1" : ""}`)).tickets; this.ticketError = null; }
      catch (e) { this.ticketError = e.message; }
      finally { this.loadingTickets = false; }
      if (this.ui.current === this) this.paint(refresh);
    },
    paintTickets(immediate = false) {
      const el = this.ui.view.querySelector("#queue-rows"); if (!el || !this.data?.project?.jira?.project) return;
      const jira = this.data.project.jira, key = this.ui.jiraKeys(jira).join(", ");
      const doneStatuses = new Set([jira, ...(jira.also || [])].map((flow) => flow.done_status?.toLowerCase()).filter(Boolean));
      const matches = k => [k.key, k.title, k.reporter, k.priority, k.status].join(" ").toLowerCase().includes(this.query);
      let body;
      if (this.ticketError) body = `<p class="empty">${esc(this.ticketError)} <a href="/p/${encodeURIComponent(this.p)}/settings?section=connections">Open Project settings</a></p>`;
      else if (!this.tickets) body = `<p class="empty">Loading tickets…</p>`;
      else if (!this.tickets.length) body = `<p class="empty">Open tickets from ${esc(key)} appear here. Create one in Jira, then refresh.</p>`;
      else {
        const waiting = [], finished = new Map();
        for (const k of this.tickets.filter(matches)) {
          if (!k.can_work_again && (k.task_state === "done" || doneStatuses.has(k.status?.toLowerCase()))) {
            const status = k.status || "Finished in Foreman";
            if (!finished.has(status)) finished.set(status, []);
            finished.get(status).push(k);
          } else waiting.push(k);
        }
        const row = k => {
          const draft = this.importDrafts[k.key];
          const backlogItem = k.task_id && this.backlog.some(task => task.id === k.task_id) && !this.reserved.has(k.task_id);
          const pick = draft || this.importing === k.key ? "" : backlogItem ? k.task_id : k.task_id ? "" : k.key;
          const picks = backlogItem ? this.batchPicks : this.picked;
          const hint = k.task_state === "done" && k.task_waiting !== undefined && jiraDoneHint({
            key: k.key, status: k.status, done_status: k.done_status,
            build: k.task_build, moved: k.task_moved, pending: k.task_pending, waiting: k.task_waiting, keep_open: k.task_keep_open,
          });
          return `<li data-key="${esc(k.key)}">
        <div class="queue-item">
          ${pick ? `<label class="pick queue-pick"><input type="checkbox" data-pick="${esc(pick)}" ${backlogItem ? "data-backlog-jira" : ""} aria-label="Pick ${esc(k.key + " " + k.title)}" ${picks.has(pick) ? "checked" : ""} ${this.busy ? "disabled" : ""}></label>` : ""}
          <details class="adv queue-ticket" data-ticket="${esc(k.key)}" ${this.openTicket === k.key ? "open" : ""} ${this.openTicket === k.key && this.ticketData[k.key] ? "" : "data-loading"}>
            <summary>${esc(k.title)}</summary>
            ${this.openTicket === k.key ? `<div class="tk-view">${ticketView(this.p, this.ticketData[k.key])}${k.task_id ? "" : markDoneHtml(this, k.key)}</div>` : ""}
          </details>
        </div>
        <div class="actions queue-row-actions">${k.task_id ? `<a href="/t/${esc(k.task_id)}">Open task</a>` : ""}
        ${!draft && canImport(k) ? `<button class="quiet" data-import="${esc(k.key)}" ${this.importing || this.busy ? "disabled" : ""}>${this.importing === k.key ? "Loading…" : k.can_work_again ? "Work on this again" : "Work on this"}</button>` : ""}
        <a href="${esc(k.url)}" target="_blank" rel="noopener">Open in Jira</a>
        ${hint?.update ? `<button type="button" class="quiet" data-jira-update="${esc(k.task_id)}" aria-label="Update Jira for ${esc(k.key)}" ${this.updatingJira ? "disabled" : ""}>${this.updatingJira === k.task_id ? "Updating Jira…" : "Update Jira"}</button>` : ""}</div>
        <div class="sub queue-meta hint"><span class="jira-key">${esc(k.key)}</span><span>${esc(k.reporter || "Reporter unknown")}</span><span>${esc(jiraAge(k))}</span>
          <span>${esc(k.priority || "No priority")}</span><span>Size not estimated</span>
          <span>${esc(k.task_state === "done" && !k.can_work_again ? "Finished in Foreman" : k.status)}</span></div>
        ${hint ? `<p class="sub hint">${esc(hint.text)}</p>` : ""}
        ${draft ? importPanel(k.key, draft, this.importing === k.key, this.importing || this.busy, canImport(k) ? "" : "This ticket already has a task. Your draft was not applied.") : ""}
        </li>`;
        };
        body = (waiting.length ? `<ul class="rows jira-rows">${waiting.map(row).join("")}</ul>` : `<p class="empty">${this.query ? "No Jira tickets match. Try another search." : "Nothing waiting for development."}</p>`) +
          [...finished].map(([status, tickets]) => `<details class="adv" data-tgroup="${esc(status)}" data-loading ${this.openGroups.has(status) || tickets.some((k) => k.key === this.openTicket || this.importDrafts[k.key]) ? "open" : ""}><summary>${esc(status)} (${tickets.length})</summary><ul class="rows jira-rows">${tickets.map(row).join("")}</ul></details>`).join("");
      }
      for (const [id, draft] of Object.entries(this.importDrafts)) {
        if (this.ticketError || (this.tickets && !this.tickets.some(ticket => ticket.key === id))) {
          body += `<section class="card" data-key="${esc(id)}"><h3>Draft for ${esc(id)}</h3>
            ${importPanel(id, draft, this.importing === id, true, "This ticket is missing from the list. Refresh Jira to check again.")}</section>`;
        }
      }
      const { bind, patch } = this.ui;
      patch(el, `<section class="stack"><div class="sec-head"><span class="hint">${esc(key)}</span><button type="button" class="quiet push-end" id="jira-refresh" ${this.loadingTickets ? "disabled" : ""}>Refresh Jira</button></div>
        <p class="hint">When work starts, Foreman moves the ticket to the start status set in Project settings. Further automatic updates happen when the build goes out.</p>${body}</section>`, undefined, immediate);
      el.querySelectorAll("[data-tgroup]").forEach((group) => bind(group, "toggle", () => {
        if (!group.isConnected) return;
        if (group.open) this.openGroups.add(group.dataset.tgroup);
        else this.openGroups.delete(group.dataset.tgroup);
      }));
      el.querySelectorAll("[data-pick]").forEach(c => c.onchange = () => {
        const picks = c.hasAttribute("data-backlog-jira") ? this.batchPicks : this.picked;
        c.checked ? picks.add(c.dataset.pick) : picks.delete(c.dataset.pick);
        this.paintBar();
      });
      el.querySelectorAll("[data-ticket]").forEach(details => bind(details, "toggle", async () => {
        if (!details.isConnected || this.ui.current !== this || this.tab !== "jira") return;
        const key = details.dataset.ticket;
        if (!details.open) {
          if (this.openTicket === key) this.openTicket = null;
          return;
        }
        if (this.openTicket === key) return;
        this.openTicket = key;
        el.querySelectorAll("[data-ticket][open]").forEach(other => { if (other !== details) other.open = false; });
        this.paint();
        if (!this.ticketData[key]) {
          try { this.ticketData[key] = await api(`${this.apiPath}/jira/tickets/${encodeURIComponent(key)}`); }
          catch (e) { this.ticketData[key] = { error: e.message }; }
          this.paint();
        }
      }));
      const refresh = el.querySelector("#jira-refresh");
      if (refresh) refresh.onclick = () => this.loadTickets(true);
      el.querySelectorAll("[data-jira-update]").forEach(b => bind(b, "click", async () => {
        const row = b.closest("[data-key]");
        const id = b.dataset.jiraUpdate, jiraKey = row.dataset.key;
        this.updatingJira = id; this.actionError = this.notice = ""; this.paint();
        try { await api(`/api/tasks/${encodeURIComponent(id)}/jira/sync`, { method: "POST" }); }
        catch (error) { this.actionError = error.message + " Open the task to retry."; }
        finally { this.updatingJira = null; }
        delete this.ticketData[jiraKey];
        if (this.openTicket === jiraKey) {
          this.openTicket = null;
          row.querySelector("[data-ticket]").open = false;
        }
        if (this.ui.current !== this) return;
        await this.loadTickets(true);
        if (this.ui.current === this && this.tab === "jira") this.paintTickets(true);
      }));
      el.querySelectorAll("[data-mark-next]").forEach((b) => bind(b, "click", () => { document.getElementById("mk-" + b.dataset.markNext).value = b.dataset.build; }));
      el.querySelectorAll("[data-mark]").forEach((b) => bind(b, "click", async () => {
        const key = b.dataset.mark, details = b.closest("details"); this.markBuild = document.getElementById("mk-" + key).value.trim();
        this.marking = key; this.markError = null; this.actionError = this.notice = ""; if (this.ui.current === this && this.tab === "jira") this.paint();
        try { const { text } = await api(`/api/projects/${encodeURIComponent(this.p)}/jira/tickets/${encodeURIComponent(key)}/done`, { method: "POST", body: { build: this.markBuild } }); this.notice = text; this.marking = null; this.markBuild = ""; this.openTicket = null; details.open = false; await this.loadTickets(true); }
        catch (e) { this.marking = null; this.markError = e.message; if (this.ui.current === this && this.tab === "jira") this.paintTickets(); }
      }));
      el.querySelectorAll("[data-import]").forEach((b) => bind(b, "click", async () => {
        const key = b.dataset.import;
        if (this.busy || this.importing || this.importDrafts[key]) return;
        this.picked.delete(key);
        this.actionError = "";
        this.importing = key;
        this.paintTickets(true);
        try {
          const ticket = await api(`${this.apiPath}/jira/tickets/${encodeURIComponent(key)}`);
          if (this.ui.current !== this) return;
          this.ticketData[key] = ticket;
          const { title, request } = ticket;
          this.importDrafts[key] = { title, request, note: "" };
          this.saveImports();
        } catch (e) { this.actionError = e.message + " Try Work on this again."; }
        this.importing = null;
        if (this.ui.current === this) this.paint();
      }));
      el.querySelectorAll("[data-jira-edit]").forEach(form => {
        const key = form.dataset.jiraEdit, draft = this.importDrafts[key];
        if (!draft) return;
        form.oninput = event => {
          draft.edited = true;
          draft[event.target.name] = event.target.value;
          this.saveImports();
        };
        form.querySelector("[data-cancel-import]").onclick = () => {
          delete this.importDrafts[key];
          this.saveImports();
          this.paintTickets(true);
        };
        form.onsubmit = async event => {
          event.preventDefault();
          if (this.importing || this.busy || this.ticketError || !this.tickets?.some(t => t.key === key && canImport(t))) return;
          const { title, request, note } = draft;
          // Enter can leave Title focused, so the repaint may skip its disabled attribute.
          for (const field of form.elements) field.disabled = true;
          this.importing = key;
          this.paintTickets(true);
          try {
            const { task } = await api(`${this.apiPath}/jira/tickets/${encodeURIComponent(key)}/import`, { method: "POST", action: { managed: true }, body: { title, request, note } });
            if (this.ui.current !== this) return;
            delete this.importDrafts[key];
            this.saveImports();
            if (this.ui.current === this) this.ui.go(`/t/${task.id}`);
          } catch (e) {
            draft.error = e.message;
            if (e.status === 409 && this.ui.current === this) await this.loadTickets(true);
          } finally {
            this.importing = null;
            if (this.ui.current === this) this.paint();
          }
        };
      });
    },
    async load({ p }) {
      this.ui = await import("./app.js");
      if (this.ui.current !== this) return;
      this.p = p;
      this.base = `/p/${encodeURIComponent(p)}`;
      this.apiPath = `/api/projects/${encodeURIComponent(p)}`; // the API lives under /api/projects, the page under /p
      this.releaseData = this.nextBuildRequest = null;
      this.notice = "";
      this.taskLookup = new Map();
      this.data = this.tickets = this.error = this.ticketError = this.actionError = null;
      this.loadingTickets = this.busy = this.queueAuto = false;
      this.openTicket = this.markError = this.marking = this.importing = this.updatingJira = null;
      this.ticketData = Object.create(null);
      this.openGroups = new Set();
      this.picked = new Set();
      this.batchPicks = new Set();
      this.importKey = `jira-import:${p}`;
      this.importDrafts = {};
      try { this.importDrafts = JSON.parse(sessionStorage.getItem(this.importKey) || "{}"); } catch {}
      this.tab = "backlog";
      this.query = this.newFeature = "";
      this.mode = "ordered";
      this.destination = "base";
      this.backlogLimit = 20;
      const { view, pdot } = this.ui;
      view.innerHTML = `<header class="page-head"><p><a href="${this.base}">${pdot(p)}<span id="queue-project">${esc(this.ui.projectName(p))}</span></a></p><h1>Backlog and Jira</h1>
          <nav id="queue-project-tabs" class="project-tabs" aria-label="Project pages"></nav></header>
        <div class="queue-tools"><div id="queue-tabs"></div><div class="queue-find"><label for="queue-find">Find</label><input type="search" id="queue-find" aria-describedby="queue-find-hint"><p id="queue-find-hint" class="hint">Filter items in this tab.</p></div></div>
        <p class="hint" id="queue-intro"></p><div id="queue-bar"></div><div id="queue-message" aria-live="polite"></div>
        <div id="queue-rows" class="stack"><p class="hint" role="status">Loading work…</p></div>`;
      view.querySelector("#queue-find").oninput = event => {
        this.query = event.target.value.trim().toLowerCase();
        this.backlogLimit = 20;
        this.paintRows();
      };
      await this.refresh();
    },
    async refresh(ownerAction = false) {
      const request = this.request = api(`/api/projects/${encodeURIComponent(this.p)}?view=project`);
      try {
        const data = await request;
        if (this.request !== request || this.ui.current !== this) return;
        const saved = data.tasks.filter(task => task.backlog);
        await this.ui.rememberDependencies(saved, data.tasks);
        if (this.request !== request || this.ui.current !== this) return;
        if (!this.data && data.project.jira?.project) {
          let savedTab;
          try { savedTab = localStorage.getItem(`foreman-queue-tab:${this.p}`); } catch {}
          if (savedTab === "jira" || Object.keys(this.importDrafts).length) {
            const connections = await api(`${this.apiPath}/connections`).catch(() => null);
            if (this.request !== request || this.ui.current !== this) return;
            if (connections?.jira.configured) this.tab = "jira";
          }
        }
        this.taskLookup = new Map(data.tasks.map(task => [task.id, task]));
        for (const task of saved) for (const id of task.after || []) {
          if (!this.taskLookup.has(id) && this.ui.knownTasks.has(id)) this.taskLookup.set(id, this.ui.knownTasks.get(id));
        }
        this.data = data;
        const { view, patch, store, unreadFor } = this.ui;
        patch(view.querySelector("#queue-project-tabs"), projectTabs({ base: this.base, p: this.p, current: "tickets", tasks: data.tasks, esc, store, unreadFor }));
        this.error = null;
        if (data.project.release && !this.nextBuildRequest) {
          this.nextBuildRequest = api(`${this.apiPath}/release`);
          void this.nextBuildRequest.then(data => { this.releaseData = data; this.paint(); }).catch(() => {});
        }
      } catch (error) {
        if (this.request !== request || this.ui.current !== this) return;
        this.error = error.message;
      }
      this.paint(ownerAction);
      if (this.ui.current === this && this.data?.project.jira?.project && !this.loadingTickets && (this.tab === "jira" || !this.tickets)) void this.loadTickets();
    },

    paint() {
      const { view, patch } = this.ui;
      if (this.data) view.querySelector("#queue-project").textContent = this.data.project.name;
      this.backlog = orderedBacklog(this.data?.tasks || [], this.taskLookup);
      this.reserved = new Set((this.data?.tasks || []).filter(t => t.kind === "batch" && !["done", "cancelled"].includes(t.state)).flatMap(t => t.batch.items));
      const available = new Set(this.backlog.filter(t => !this.reserved.has(t.id)).map(t => t.id));
      for (const id of this.batchPicks) if (!available.has(id)) this.batchPicks.delete(id);
      for (const ticket of this.tickets || []) if (ticket.task_id || this.importDrafts[ticket.key]) this.picked.delete(ticket.key);
      patch(view.querySelector("#queue-tabs"), queueTabs(this.tab, this.backlog.length,
        this.data?.project.jira?.project && !this.ticketError ? this.tickets?.length : 0));
      view.querySelectorAll("[data-queue-tab]").forEach(button => button.onclick = () => {
        const enteringJira = this.tab !== "jira" && button.dataset.queueTab === "jira";
        this.tab = button.dataset.queueTab;
        try { localStorage.setItem(`foreman-queue-tab:${this.p}`, this.tab); } catch {}
        this.query = "";
        this.backlogLimit = 20;
        view.querySelector("#queue-find").value = "";
        if (enteringJira && this.data?.project.jira?.project && !this.loadingTickets) void this.loadTickets();
        else this.paint();
      });
      view.querySelector("#queue-intro").textContent = this.tab === "backlog"
        ? "Pick saved tasks to start. Drag or use the move buttons to reorder, with prerequisites first."
        : "Pick Jira tickets to bring into Foreman, or open a ticket to read its details.";
      this.paintBar();
      this.paintRows();
    },
    paintRows() {
      const { view, patch, bind } = this.ui, rows = view.querySelector("#queue-rows");
      if (this.error) return patch(rows, `<p class="empty" role="alert">${esc(this.error)} Reload this page to try again.</p>`);
      if (!this.data) return;
      if (this.tab === "jira") {
        if (this.data.project.jira?.project) return this.paintTickets();
        return patch(rows, `<p class="empty">Connect Jira in <a href="${this.base}/settings?section=connections">Project settings</a> to pick tickets here.</p>`);
      }
      const { backlog, reserved } = this;
      const visible = backlog.filter(task => [task.title, task.id, task.jira_key, task.size].join(" ").toLowerCase().includes(this.query));
      patch(rows, backlogHtml(backlog, this, reserved, {
        esc, visible, meta: (task, index) => backlogMeta(task, this.taskLookup, backlog[index - 1]),
      }) + (backlog.length ? `<details class="adv"><summary>Plan the next items as a batch</summary>
        <form id="queue-next" class="form"><label for="queue-next-count">How many from the top?</label>
        <select id="queue-next-count">${Array.from({ length: 9 }, (_, i) => `<option>${i + 2}</option>`).join("")}</select>
        <p class="hint">Foreman skips items with plans and items already in a batch. Work starts after you approve the batch.</p>
        <div><button class="quiet" ${this.busy ? "disabled" : ""}>Plan next items</button></div></form></details>` : ""));
      bindBacklog(rows, backlog, this, { api, bind });
      rows.querySelectorAll("[data-batch-pick]").forEach(box => box.onchange = () => {
        box.checked ? this.batchPicks.add(box.dataset.batchPick) : this.batchPicks.delete(box.dataset.batchPick);
        this.paintBar();
      });
      const next = rows.querySelector("#queue-next");
      if (next) next.onsubmit = event => {
        event.preventDefault();
        const count = Number(next.querySelector("select").value);
        const tasks = backlog.filter(task => !reserved.has(task.id) && !task.kind && (!task.has_plan || task.lane === "fast" && !task.started_at))
          .slice(0, count).map(task => task.id);
        if (tasks.length === count) return this.startSelection({ mode: "batch", tasks });
        this.actionError = "There are too few available backlog items. Choose a smaller batch.";
        this.paintBar();
      };
    },
    paintBar() {
      const { view, patch } = this.ui;
      const bar = view.querySelector("#queue-bar");
      const count = this.batchPicks.size + this.picked.size;
      const features = (this.data?.features || []).filter(feature => ["open", "updating"].includes(feature.state));
      patch(bar, selectionBar({ count, mode: this.mode, feature: this.destination, features, name: this.newFeature,
        autoPlan: this.queueAuto, jiraCount: this.picked.size + this.backlog.filter(t => t.jira_key && this.batchPicks.has(t.id)).length, busy: this.busy, base: this.data?.project.base }));
      const message = view.querySelector("#queue-message");
      message.textContent = this.actionError || this.notice || "";
      message.className = this.actionError ? "inline-error" : "hint";
      const form = bar.querySelector("form");
      if (!form) return;
      form.querySelector("#queue-mode").onchange = event => { this.mode = event.target.value; this.paintBar(); };
      form.querySelector("#queue-feature").onchange = event => { this.destination = event.target.value; this.paintBar(); };
      const name = form.querySelector("#queue-name");
      if (name) name.oninput = () => { this.newFeature = name.value; };
      const auto = form.querySelector("#queue-auto");
      if (auto) auto.onchange = () => { this.queueAuto = auto.checked; };
      form.querySelector("[data-clear-picks]").onclick = () => {
        this.batchPicks.clear();
        this.picked.clear();
        this.actionError = "";
        this.paint();
        view.querySelector("[data-queue-tab][aria-pressed=true]")?.focus();
      };
      form.onsubmit = event => {
        event.preventDefault();
        const tasks = this.backlog.filter(task => this.batchPicks.has(task.id)).map(task => task.id);
        return this.startSelection({ mode: this.mode, tasks, jira: [...this.picked], auto_plan: this.queueAuto,
          ...(this.destination === "new" ? { new_feature: this.newFeature } : { feature: this.destination === "base" ? "" : this.destination }) });
      };
    },
    async startSelection(body) {
      if (this.busy) return;
      if (body.jira?.some(key => this.importDrafts[key] || this.importing === key)) {
        this.actionError = "Start the edited ticket separately or cancel its draft before picking it.";
        this.paintBar();
        return;
      }
      this.busy = true;
      this.actionError = this.notice = "";
      this.paint();
      try {
        const result = await api(`${this.apiPath}/start-selection`, { method: "POST", body });
        if (this.ui.current !== this) return;
        if (result.task) return this.ui.go(`/t/${encodeURIComponent(result.task.id)}`);
        this.batchPicks.clear();
        this.picked.clear();
        this.notice = `Started ${result.tasks.length} ${result.tasks.length === 1 ? "task" : "tasks"}.`;
        await this.refresh();
      } catch (error) {
        this.actionError = `${error.message} Check your picks and try again.`;
        if (this.ui.current === this) await this.refresh();
      } finally {
        this.busy = false;
        if (this.ui.current === this) this.paint(true);
      }
    },
};
