import { view, pdot, projectName, featuresModule, go, current, rememberDependencies, holdAnchor, jiraKeys, tnum, patch, remember, store, waitingRow, unreadFor, steady, row, hasPlan, recentRows, finishedRow, bind } from "./app.js";
import { compactStageRail } from "./stage-rail.js";
import { imagePreview } from "./ui-helpers.js";
import { backlogHtml, bindBacklog } from "./backlog-rows.js";
import { esc, md, when, api, section } from "./view-helpers.js";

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

function projectComposer(branchOptions) {
  return `<form class="composer" id="composer" autocomplete="off">
    <div class="project-compose-row">
      <label for="c-title">New task</label>
      <input class="title-input" id="c-title" type="text" placeholder="What needs doing?" maxlength="140">
      <button class="primary" id="c-go" aria-controls="c-extra" aria-expanded="false">Add task</button>
    </div>
    <div id="c-extra" class="stack" hidden>
      <fieldset class="task-kind"><legend>I'd like to</legend><div class="task-kind-options"><label><input type="radio" name="c-kind" value="change" checked> Change something</label><label><input type="radio" name="c-kind" value="research"> Research a question</label></div></fieldset>
      <p class="hint" id="c-kind-hint">Describe what should change and how you will check it.</p>
      <div id="c-lane-field"><label for="c-lane">How to run it</label><select id="c-lane" aria-describedby="c-lane-hint"><option value="">Automatic</option><option value="fast">Quick change</option><option value="full">Full process</option></select><p id="c-lane-hint" class="hint">Automatic follows the project setting. Quick change starts coding immediately and adds full checks if the finished change exceeds the limits. Full process starts with a plan.</p></div>
      <div><label for="c-req">Details</label><textarea id="c-req" rows="3" placeholder="What's wrong or wanted, and how you'll know it's right. Paste or drop screenshots here."></textarea></div>
        <div><label for="c-feature">Add to a feature</label>
          <select id="c-feature" aria-describedby="c-feature-hint"><option value="">Project base</option></select>
          <p class="hint" id="c-feature-hint">Choose a feature to start and land this task on its branch.</p></div>
      ${branchOptions}
      <div class="files" id="c-files"></div>
      <p class="hint" id="c-files-hint" hidden>These files will be attached to the task. Press × to remove one.</p>
      <div class="composer-foot">
        <button type="button" id="c-attach">Attach files</button><input id="c-file" type="file" multiple hidden>
        <span class="actions flush"><button id="c-backlog" aria-describedby="c-backlog-hint">Save to backlog</button><button type="button" class="quiet" id="c-close">Close</button></span>
      </div>
      <p class="hint" id="c-backlog-hint">Save to backlog keeps the task without starting it.</p>
    </div>
    <p class="inline-error" id="c-err" role="alert" hidden></p>
  </form>`;
}

function projectRelease(href, release, count, error) {
  const build = release?.next_build;
  const lastBuild = release?.state?.ok && release.state.build;
  const stages = (release?.progress?.stages || []).map(stage => ({
    ...stage, state: stage.state === "failed" ? "stuck" : stage.state,
  }));
  const running = release?.state?.running;
  return `<section class="card project-summary"><h2>Release</h2>
    <p>${build ? `Build ${esc(build)}, ` : ""}${count} ${count === 1 ? "task" : "tasks"} ready to go out</p>
    ${compactStageRail(stages, esc)}
    <p class="hint${release?.state?.ok === false && !running ? " board-failed" : ""}">${error ? "Could not load build status. Open Release to try again." : !release ? "Loading build status…" : running ? "A build is running." : release.state?.ok === false ? "The last build failed. Open Release for details." : lastBuild ? `Build ${esc(lastBuild)} went out.` : "Open Release to review checks and notes."}</p>
    <a class="btn quiet" href="${href}">${running ? "View release" : build ? `Cut build ${esc(build)}` : "Open Release"}</a></section>`;
}

function featureProgress(stories) {
  const groups = new Map();
  const stages = stories.map(task => {
    const state = task.state === "stuck" ? "stuck" : task.state === "done" ? "done" : task.state === "cancelled" ? "skipped"
      : task.needs_you ? "waiting on you" : ["planning", "running", "checking", "landing"].includes(task.state) ? "in progress" : "not started";
    const label = task.state === "ready" && task.needs_you ? "ready to accept" : task.state === "plan-ready" ? "plans waiting on you"
      : task.state === "cancelled" ? "cancelled" : task.state === "queued" ? "queued" : state;
    groups.set(label, (groups.get(label) || 0) + 1);
    return { name: task.title, state };
  });
  return `${compactStageRail(stages, esc)}<p>${stories.length} ${stories.length === 1 ? "story" : "stories"}${groups.size ? ": " + [...groups].map(([label, count]) => `${count} ${count === 1 && label === "plans waiting on you" ? "plan waiting on you" : label}`).join(", ") : ""}</p>`;
}

function projectNeedsRow(t) {
  const href = `/t/${esc(t.id)}`, stuck = t.state === "stuck";
  const action = ({ questions: "Answer questions", "plan-ready": "Review plan", stuck: "Review issue", decision: "Review decision", ready: t.kind === "research" ? "Read report" : "Review result" })[t.state] || "Open task";
  return `<li class="project-needs-row" data-key="${esc(t.id)}">
    <span>${pdot(t.project)}${tnum(t.id)}<strong>${esc(t.title)}</strong></span>
    ${compactStageRail(t.stages, esc, stuck)}
    <a href="${href}" class="btn quiet" aria-label="${esc(action + " for " + t.title)}">${action}</a>
    ${stuck ? `<details class="adv board-failed"><summary>Stuck. Read the reason</summary><p>${esc(t.needs_you_reason || "Open the task to see what happened.")}</p></details>` : ""}
  </li>`;
}

export const project = {
    files: [],
    async load({ p }) {
      this.p = p; this.data = null; this.releaseData = null; this.releaseError = false; this.files = [];
      view.innerHTML = `
        <div class="page-head project-head"><h1 class="pc-title">${pdot(p)}<span id="p-name">${esc(projectName(p))}</span></h1><nav id="p-tools" class="actions project-tabs" aria-label="Project pages"></nav></div>
        ${projectComposer(featuresModule.taskBranchOptions())}
        <div class="grid project-summaries"><div id="p-release" hidden></div><div id="feature-list"></div></div>
        <div id="p-body" class="stack"><p class="empty">Loading…</p></div>
        <div id="p-jira"></div>
        ${featuresModule.featureSection()}`;
      this.backlogLimit = 20;
      this.finishedLimit = 5;
      this.finishedBusy = false;
      this.finishedError = null;
      this.tickets = null; this.loadingTickets = false; this.ticketError = null; this.openTicket = null; this.picked = new Set(); this.batchPicks = new Set(); this.batchNext = ""; this.batchError = "";
      featuresModule.bindProjectFeatures(p, api, go, () => this.p === p && current === this && this.refresh());
      this.wireComposer();
      await this.refresh();
      const jira = document.getElementById("p-jira");
      if (current === this && jira && this.data?.project.jira?.project) {
        jira.innerHTML = '<details class="adv card"><summary>Jira tickets</summary><div id="p-jira-body"><p class="hint" role="status">Loading tickets…</p></div></details>';
        jira.firstElementChild.addEventListener("toggle", ({ target }) => {
          if (target.open && !this.tickets && !this.loadingTickets) void this.loadTickets();
        });
      }
    },
    wireComposer() {
      const form = document.getElementById("composer"), err = document.getElementById("c-err"), filesEl = document.getElementById("c-files");
      const title = document.getElementById("c-title"), extra = document.getElementById("c-extra");
      const addButton = document.getElementById("c-go");
      const expand = (open) => {
        extra.hidden = !open;
        addButton.setAttribute("aria-expanded", String(open));
      };
      title.addEventListener("focus", () => expand(true));
      document.getElementById("c-close").addEventListener("click", () => {
        addButton.focus();
        expand(false);
      });
      document.getElementById("c-attach").addEventListener("click", () => document.getElementById("c-file").click());
      const after = document.getElementById("c-after"), afterList = document.getElementById("c-after-list");
      const options = document.getElementById("c-options");
      const branch = document.getElementById("c-from"), branchStatus = document.getElementById("c-from-empty");
      let branchesLoaded = false, branchesLoading = false;
      options.addEventListener("toggle", async () => {
        if (!options.open || branchesLoaded || branchesLoading) return;
        branchesLoading = true;
        branchStatus.hidden = false;
        branchStatus.textContent = "Loading branches…";
        try {
          const { branches } = await api(`/api/projects/${encodeURIComponent(this.p)}?view=branches`);
          branch.innerHTML = '<option value="">None</option>' + branches.map(name => `<option value="${esc(name)}">${esc(name)}</option>`).join("");
          branch.disabled = false;
          branchStatus.hidden = branches.length > 0;
          branchStatus.textContent = "No other branches in this project.";
          branchesLoaded = true;
        } catch (error) { branchStatus.textContent = error.message + " Close and reopen this section to try again."; }
        finally { branchesLoading = false; }
      });
      const selectedAfter = () => [...afterList.querySelectorAll("input:checked")];
      const updateAfter = () => {
        const selected = selectedAfter();
        document.getElementById("c-after-sum").textContent = selected.map(input => input.value).join(", ") || "None";
        afterList.querySelectorAll("input").forEach(input => { input.disabled = selected.length >= 10 && !input.checked; });
      };
      afterList.addEventListener("change", updateAfter);
      after.addEventListener("keydown", (e) => {
        if (e.key !== "Escape" || !after.open) return;
        e.preventDefault();
        after.open = false;
        after.querySelector("summary").focus();
      });
      const researchSelected = () => form.querySelector('input[name="c-kind"]:checked').value === "research";
      const updateKind = () => {
        const research = researchSelected();
        document.getElementById("c-lane-field").hidden = research;
        form.querySelector('label[for="c-title"]').textContent = research ? "Question" : "New task";
        document.getElementById("c-title").placeholder = research ? "What would you like to find out?" : "What needs doing?";
        document.getElementById("c-req").placeholder = research ? "Add context or anything you'd like investigated. Paste or drop screenshots here." : "What's wrong or wanted, and how you'll know it's right. Paste or drop screenshots here.";
        document.getElementById("c-kind-hint").textContent = research ? "Get a report with sources and suggested next steps. Research never changes code." : "Describe what should change and how you will check it.";
        document.getElementById("c-go").textContent = research ? "Start research" : "Add task";
      };
      form.querySelectorAll('input[name="c-kind"]').forEach(input => input.addEventListener("change", updateKind));
      try {
        const key = "foreman-new-task-draft-" + this.p, draft = JSON.parse(sessionStorage.getItem(key) || 'null');
        if (draft) {
          sessionStorage.removeItem(key);
          document.getElementById("c-title").value = draft.title || '';
          document.getElementById("c-req").value = draft.request || '';
          form.querySelector(`input[name="c-kind"][value="${draft.kind === 'research' ? 'research' : 'change'}"]`)?.click();
          updateKind();
          expand(true);
        }
      } catch {}
      const showFiles = () => {
        filesEl.innerHTML = this.files.map((f, i) => `<span class="${f.preview ? "thumb" : "chip"}">${f.preview ? imagePreview(f.preview, f.name) : esc(f.name)} <button type="button" class="${f.preview ? "thumb-remove" : "quiet"}" data-remove-file="${i}" aria-label="Remove ${esc(f.name)}">×</button></span>`).join("");
        form.querySelector("#c-files-hint").hidden = !this.files.length;
      };
      filesEl.addEventListener("click", (e) => {
        const button = e.target.closest("[data-remove-file]");
        if (!button) return;
        const index = Number(button.dataset.removeFile);
        this.files.splice(index, 1);
        showFiles();
        const next = filesEl.querySelectorAll("[data-remove-file]")[Math.min(index, this.files.length - 1)];
        (next || form.querySelector("#c-go")).focus();
      });
      const add = async (list) => {
        if (list.length) expand(true);
        for (const f of list) {
          const dataUrl = await new Promise((ok) => { const r = new FileReader(); r.onload = () => ok(String(r.result)); r.readAsDataURL(f); });
          this.files.push({ name: f.name || `pasted-${this.files.length + 1}.png`, base64: dataUrl.split(",")[1] || "", preview: f.type.startsWith("image/") ? dataUrl : "" });
        }
        showFiles();
      };
      document.getElementById("c-file").addEventListener("change", (e) => { add([...e.target.files]); e.target.value = ""; });
      form.addEventListener("paste", (e) => { const fs = [...(e.clipboardData?.files || [])]; if (fs.length) { e.preventDefault(); add(fs); } });
      form.addEventListener("dragover", (e) => { e.preventDefault(); form.classList.add("drag"); });
      form.addEventListener("dragleave", () => form.classList.remove("drag"));
      form.addEventListener("drop", (e) => { e.preventDefault(); form.classList.remove("drag"); add([...e.dataTransfer.files]); });
      const feature = document.getElementById("c-feature");
      feature.addEventListener("change", () => this.paint());
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (extra.hidden && !title.value.trim() && !document.getElementById("c-req").value.trim()) {
          title.focus();
          return;
        }
        const req = document.getElementById("c-req"), btn = addButton;
        if (!title.value.trim() && !req.value.trim()) { err.textContent = "Enter a title or describe the task in Details."; err.hidden = false; req.focus(); return; }
        btn.disabled = true; document.getElementById("c-backlog").disabled = true; btn.textContent = "Adding…"; err.hidden = true;
        try {
          await api(`/api/projects/${encodeURIComponent(this.p)}/tasks`, { method: "POST", body: { ...featuresModule.taskBranchFields(feature), title: title.value.trim(), request: req.value, lane: researchSelected() ? undefined : form.querySelector("#c-lane").value || undefined, attachments: this.files.map(({ name, base64 }) => ({ name, base64 })), backlog: e.submitter?.id === "c-backlog", after: selectedAfter().map(input => input.value), links: document.getElementById("c-links").value.split("\n"), ...(researchSelected() ? { kind: "research" } : {}) } });
          selectedAfter().forEach(input => { input.checked = false; });
          updateAfter(); after.open = false;
          featuresModule.resetTaskBranches(feature); title.value = ""; req.value = ""; document.getElementById("c-links").value = ""; this.files = []; showFiles();
          options.open = false;
          expand(false);
          btn.disabled = false;
          btn.focus();
          await this.refresh();
        } catch (ex) { err.textContent = ex.message; err.hidden = false; }
        btn.disabled = false; document.getElementById("c-backlog").disabled = false; updateKind();
      });
    },
    async refresh(tasksOnly = false, loadingMore = false) {
      const partial = tasksOnly && this.data;
      const releaseRequest = partial ? null : (this.releaseRequest = {});
      const request = this.projectRequest = api(`/api/projects/${encodeURIComponent(this.p)}?view=${partial ? "project-tasks" : "project"}&finished=${this.finishedLimit}`);
      try {
        const data = await request;
        if (this.projectRequest !== request) return;
        this.data = partial ? { ...this.data, ...data } : data;
        await rememberDependencies(this.data.tasks, this.data.tasks);
        this.error = this.finishedError = null;
      } catch (e) {
        if (this.projectRequest !== request) return;
        if (loadingMore) this.finishedError = e.message;
        else this.error = e.message;
      }
      if (this.projectRequest !== request || current !== this) return;
      this.paint();
      if (!partial && this.data?.project.release && !this.error) void this.refreshRelease(releaseRequest);
    },
    async refreshRelease(releaseRequest) {
      const p = this.p;
      try {
        const release = await api(`/api/projects/${encodeURIComponent(p)}/release`);
        if (this.p !== p || current !== this || this.releaseRequest !== releaseRequest) return;
        this.releaseData = release;
        this.releaseError = false;
      } catch {
        if (this.p !== p || current !== this || this.releaseRequest !== releaseRequest) return;
        this.releaseError = true;
      }
      this.paint();
    },
    async loadTickets(refresh) {
      this.loadingTickets = true;
      try { this.tickets = (await api(`/api/projects/${encodeURIComponent(this.p)}/jira/tickets${refresh ? "?refresh=1" : ""}`)).tickets; this.ticketError = null; }
      catch (e) { this.ticketError = e.message; }
      finally { this.loadingTickets = false; }
      if (current === this) holdAnchor(() => this.paintTickets());
    },
    paintTickets() {
      const el = document.getElementById("p-jira-body"); if (!el || !this.data?.project?.jira?.project) return;
      const jira = this.data.project.jira, key = jiraKeys(jira).join(", ");
      const doneStatuses = new Set([jira, ...(jira.also || [])].map((flow) => flow.done_status?.toLowerCase()).filter(Boolean));
      this.openGroups ||= new Set();
      let body;
      if (this.ticketError) body = `<p class="empty">${esc(this.ticketError)} <a href="/settings">Open Settings</a></p>`;
      else if (!this.tickets) body = `<p class="empty">Loading tickets…</p>`;
      else if (!this.tickets.length) body = `<p class="empty">Open tickets from ${esc(key)} appear here; create one in Jira, then refresh.</p>`;
      else {
        const waiting = [], finished = new Map();
        for (const k of this.tickets) {
          if (k.task_state === "done" || doneStatuses.has(k.status?.toLowerCase())) {
            const status = k.status || "Finished in Foreman";
            if (!finished.has(status)) finished.set(status, []);
            finished.get(status).push(k);
          } else waiting.push(k);
        }
        const row = (k) => `<li><button type="button" class="tk" data-ticket="${esc(k.key)}" aria-expanded="${this.openTicket === k.key}"><span class="jira-key">${esc(k.key)}</span><span>${esc(k.title)}</span></button>
        ${k.task_id ? `<a href="/t/${esc(k.task_id)}">${tnum(k.task_id)}Open task</a>` : `<button data-import="${esc(k.key)}" ${this.importing === k.key ? "disabled" : ""}>${this.importing === k.key ? "Starting…" : "Work on this"}</button>`}
        <span class="sub meta-line">${k.task_id ? "" : `<label class="pick"><input type="checkbox" data-pick="${esc(k.key)}" ${this.picked?.has(k.key) ? "checked" : ""}> Add to queue</label>`}<span>${esc([k.task_state === "done" ? "Finished in Foreman; Jira is updated when its build is cut" : "", k.status, k.type, k.reporter, when(k.updated)].filter(Boolean).join(", "))}</span><a href="${esc(k.url)}" target="_blank" rel="noopener">Open in Jira</a></span>
        ${this.openTicket === k.key ? `<div class="sub tk-view">${ticketView(this.p, this.ticketData?.[k.key])}${k.task_id ? "" : markDoneHtml(this, k.key)}</div>` : ""}</li>`;
        body = (waiting.length ? `<ul class="rows jira-rows">${waiting.map(row).join("")}</ul>` : `<p class="empty">Nothing waiting for development.</p>`) +
          [...finished].map(([status, tickets]) => `<details class="adv" data-tgroup="${esc(status)}" ${this.openGroups.has(status) || tickets.some((k) => k.key === this.openTicket) ? "open" : ""}><summary>${esc(status)} (${tickets.length})</summary><ul class="rows jira-rows">${tickets.map(row).join("")}</ul></details>`).join("");
      }
      el.innerHTML = `<section class="stack"><div class="sec-head"><h2>Jira backlog</h2><span class="n">${esc(key)}</span><button class="quiet push-end" id="jira-refresh">Refresh</button></div>${this.picked?.size ? `<div class="card form tone-card tone-info" id="q-bar"><p><strong>${this.picked.size} ticket${this.picked.size === 1 ? "" : "s"} in the queue:</strong> ${esc([...this.picked].join(", "))}</p>
        <label class="pick"><input type="checkbox" id="q-auto" ${this.queueAuto ? "checked" : ""}> Don't stop for me to approve each plan</label>
        <div class="actions"><button class="primary" id="q-go" ${this.queueing ? "disabled" : ""}>${this.queueing ? "Starting…" : `Work on ${this.picked.size === 1 ? "this ticket" : "these " + this.picked.size + " tickets"}`}</button><button id="q-batch">Plan these as a batch</button><button class="quiet" id="q-clear">Clear</button></div>
        <p class="hint">Foreman works on a few at a time and the rest wait their turn. Each one stops when it is ready for you to try and accept; nothing is merged without you. If the planner has a question, that ticket waits for your answer.</p>
        ${this.queueError ? `<p class="inline-error" role="alert">${esc(this.queueError)}</p>` : ""}</div>` : ""}${body}</section>`;
      el.querySelectorAll("[data-tgroup]").forEach((group) => group.addEventListener("toggle", () => {
        if (!group.isConnected) return;
        if (group.open) this.openGroups.add(group.dataset.tgroup);
        else {
          this.openGroups.delete(group.dataset.tgroup);
          if ([...group.querySelectorAll("[data-ticket]")].some((b) => b.dataset.ticket === this.openTicket)) { this.openTicket = null; this.paintTickets(); }
        }
      }));
      el.querySelectorAll("[data-pick]").forEach((c) => c.addEventListener("change", () => { this.picked ||= new Set(); c.checked ? this.picked.add(c.dataset.pick) : this.picked.delete(c.dataset.pick); this.paintTickets(); }));
      document.getElementById("q-auto")?.addEventListener("change", (e) => { this.queueAuto = e.target.checked; });
      document.getElementById("q-clear")?.addEventListener("click", () => { this.picked.clear(); this.paintTickets(); });
      document.getElementById("q-batch")?.addEventListener("click", () => this.startBatch(true));
      document.getElementById("q-go")?.addEventListener("click", async () => {
        this.queueing = true; this.queueError = null; this.paintTickets();
        for (const key of [...this.picked]) {
          try { await api(`/api/projects/${encodeURIComponent(this.p)}/jira/tickets/${encodeURIComponent(key)}/import`, { method: "POST", body: { auto_plan: Boolean(this.queueAuto) } }); this.picked.delete(key); }
          catch (e) { this.queueError = `${key}: ${e.message}`; break; }
        }
        this.queueing = false;
        if (!this.queueError) { await this.refresh(); await this.loadTickets(true); return; }
        this.paintTickets();
      });
      el.querySelectorAll("[data-ticket]").forEach((b) => b.addEventListener("click", async () => {
        const key = b.dataset.ticket; this.openTicket = this.openTicket === key ? null : key; this.paintTickets();
        if (this.openTicket && !(this.ticketData ||= {})[key]) {
          try { this.ticketData[key] = await api(`/api/projects/${encodeURIComponent(this.p)}/jira/tickets/${encodeURIComponent(key)}`); }
          catch (e) { this.ticketData[key] = { error: e.message }; }
          this.paintTickets();
        }
      }));
      document.getElementById("jira-refresh").addEventListener("click", () => { this.tickets = null; this.paintTickets(); this.loadTickets(true); });
      el.querySelectorAll("[data-mark-next]").forEach((b) => b.addEventListener("click", () => { document.getElementById("mk-" + b.dataset.markNext).value = b.dataset.build; }));
      el.querySelectorAll("[data-mark]").forEach((b) => b.addEventListener("click", async () => {
        const key = b.dataset.mark; this.markBuild = document.getElementById("mk-" + key).value.trim();
        this.marking = key; this.markError = null; this.paintTickets();
        try { await api(`/api/projects/${encodeURIComponent(this.p)}/jira/tickets/${encodeURIComponent(key)}/done`, { method: "POST", body: { build: this.markBuild } }); this.marking = null; this.markBuild = ""; this.openTicket = null; this.tickets = null; this.paintTickets(); await this.loadTickets(true); }
        catch (e) { this.marking = null; this.markError = e.message; this.paintTickets(); }
      }));
      el.querySelectorAll("[data-import]").forEach((b) => b.addEventListener("click", async () => {
        this.importing = b.dataset.import; this.paintTickets();
        try { const { task } = await api(`/api/projects/${encodeURIComponent(this.p)}/jira/tickets/${encodeURIComponent(b.dataset.import)}/import`, { method: "POST" }); this.importing = null; go(`/t/${task.id}`); }
        catch (e) { this.importing = null; this.ticketError = e.message; this.paintTickets(); }
      }));
    },
    async startBatch(fromJira) {
      if (this.startingBatch) return;
      this.startingBatch = true;
      const button = document.getElementById(fromJira ? "q-batch" : "batch-start");
      if (button) { button.disabled = true; button.textContent = "Starting batch…"; }
      try {
        const body = !fromJira && this.batchNext ? { next: Number(this.batchNext) } : { tasks: [...this.batchPicks], jira: [...this.picked] };
        const { task } = await api(`/api/projects/${encodeURIComponent(this.p)}/batches`, { method: "POST", body });
        go(`/t/${task.id}`);
      } catch (error) {
        if (fromJira) { this.queueError = error.message; this.paintTickets(); }
        else { this.batchError = error.message; this.paint(); }
      } finally {
        this.startingBatch = false;
        if (button?.isConnected) {
          button.disabled = false;
          button.textContent = fromJira ? "Plan these as a batch" : "Plan these together";
        }
      }
    },
    paint() {
      const body = document.getElementById("p-body"); if (!body) return;
      if (this.error) return patch(body, `<p class="inline-error" role="alert">${esc(this.error)}</p>`);
      if (!this.data) return;
      const { project, tasks, features = [] } = this.data; remember(tasks);
      featuresModule.showFeatures(features, tasks, esc, patch, featureProgress, this.data.earlier_feature_stories);
      const feature = document.getElementById("c-feature");
      const laneSelect = document.getElementById("c-lane");
      laneSelect.querySelector('[value="fast"]').disabled = Boolean(project.fast_lane?.off);
      if (project.fast_lane?.off && laneSelect.value === "fast") laneSelect.value = "";
      patch(document.getElementById("p-name"), esc(project.name)); document.title = project.name + " — Foreman";
      const base = `/p/${encodeURIComponent(this.p)}`;
      const tab = (href, name, count) => `<a href="${esc(href)}">${name}${count ? ` (${count})` : ""}</a>`;
      const ownerItems = (store.overview.waiting || []).filter(item => item.project === this.p);
      patch(document.getElementById("p-tools"), `<a href="${base}" aria-current="page">Tasks</a>
        ${tab(base + "/chat", "Chat", unreadFor("project", this.p))}
        ${tab(base + "/notes", "Notes")}
        ${tab(base + "/context", "Context", (store.overview.proposals || []).filter(p => p.project === this.p).length)}
        ${tab(base + "/graph", "Graph")}${tab("/usage?project=" + encodeURIComponent(this.p), "Usage")}${tab(base + "/settings", "Settings")}`);
      const releaseHost = document.getElementById("p-release");
      releaseHost.hidden = !project.release;
      if (project.release) patch(releaseHost, projectRelease(base + "/release", this.releaseData, this.data.release_count ?? 0, this.releaseError));
      const by = (f) => tasks.filter((t) => !t.declined && f(t)).sort((a, b) => b.updated.localeCompare(a.updated));
      const afterList = document.getElementById("c-after-list");
      const candidates = by((t) => (t.feature || "") === feature.value && !["done", "cancelled", "declined"].includes(t.state));
      const candidateIds = candidates.map(t => t.id).sort().join(" ");
      if (afterList.dataset.ids !== candidateIds) {
        const selected = new Set([...afterList.querySelectorAll("input:checked")].map(input => input.value));
        patch(afterList, candidates.map(t => `<label data-key="${esc(t.id)}" class="pick"><input type="checkbox" value="${esc(t.id)}" ${selected.has(t.id) ? "checked" : ""}> ${tnum(t.id)}${esc(t.title)}</label>`).join("") || `<p class="empty">No open tasks to wait for.</p>`);
        afterList.dataset.ids = candidateIds;
        afterList.dispatchEvent(new Event("change"));
      }
      const needs = by((t) => t.needs_you), working = by((t) => !t.backlog && !t.needs_you && (["planning", "queued", "running", "checking", "landing"].includes(t.state) || (t.kind === "research" && t.state === "ready")));
      const priority = (a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || a.created.localeCompare(b.created);
      const backlog = tasks.filter(t => ["inbox", "queued"].includes(t.state) && t.backlog).sort(priority);
      const reserved = new Set(tasks.filter(t => t.kind === "batch" && !["done", "cancelled"].includes(t.state)).flatMap(t => t.batch.items));
      const waiting = by((t) => t.state === "inbox" && !t.backlog).sort(priority);
      const finished = by((t) => ["done", "cancelled"].includes(t.state));
      const weekStart = new Date();
      weekStart.setHours(0, 0, 0, 0);
      weekStart.setDate(weekStart.getDate() - (weekStart.getDay() + 6) % 7);
      const thisWeek = finished.filter(t => t.kind !== "research" && t.state === "done" && Date.parse(t.updated) >= +weekStart);
      const older = finished.filter(t => (t.kind !== "research" || t.state === "cancelled") && !thisWeek.includes(t));
      const reports = by(t => t.kind === "research" && ["ready", "done"].includes(t.state));
      const finishedRows = (items) => `<ul class="rows">${items.map(t => finishedRow(t, { where: false })).join("")}</ul>`;
      patch(body, `
        ${needs.length || ownerItems.length ? section("Needs you", needs.length + ownerItems.length, `<ul class="rows project-needs">${needs.map(projectNeedsRow).join("")}${ownerItems.map(item => waitingRow(item, true)).join("")}</ul>`, "section-group") : ""}
        ${section("In motion", working.length || null, working.length ? `<ul class="rows">${steady(working).map((t) => row(t, { where: false, move: true })).join("")}</ul>` : `<p class="empty">Add a task above to see its progress here.</p>`)}
        ${waiting.length ? section("Waiting to start", waiting.length, recentRows(waiting, (t) => row(t, { where: false, move: true }), "rows", "waiting-more")) : ""}
        <details class="adv" id="project-backlog" data-key="Backlog" ${!body.querySelector("#project-backlog") && location.hash === "#project-backlog" ? "open" : ""}><summary>Backlog (${backlog.length})</summary>
        ${backlogHtml(backlog, this, reserved, { esc, hasPlan })}
        <details class="adv"><summary>Plan a batch</summary><div class="form"><p class="hint">Tick 2 to 10 backlog items or Jira tickets, or choose how many to take from the top of the backlog. One agent plans them together. Work starts after you approve the batch.</p>
          <label for="batch-next">Next N by priority</label><select id="batch-next"><option value="">Use ticked items</option>${Array.from({ length: 9 }, (_, i) => i + 2).map(n => `<option value="${n}" ${this.batchNext === String(n) ? "selected" : ""}>Next ${n}</option>`).join("")}</select>
          <div><button id="batch-start" class="quiet">Plan these together</button></div>${this.batchError ? `<p class="inline-error" role="alert">${esc(this.batchError)}</p>` : ""}</div></details></details>
        <details class="adv" data-key="Done this week"><summary>Done this week</summary>
          ${thisWeek.length ? finishedRows(thisWeek) : '<p class="empty">No completed tasks this week.</p>'}
          ${older.length ? `<details class="adv"><summary>Earlier or cancelled tasks</summary>${finishedRows(older)}</details>` : ""}</details>
        <details class="adv" data-key="Research reports"><summary>Research reports</summary>
          ${reports.length ? finishedRows(reports) : '<p class="empty">Finished research reports will appear here.</p>'}</details>
        ${this.data.finished_count > finished.length ? `<button class="quiet" type="button" data-more-finished ${this.finishedBusy ? "disabled" : ""}>${this.finishedBusy ? "Loading finished tasks…" : "Show more finished tasks and reports"}</button>` : ""}
        ${this.finishedError ? `<p class="inline-error" role="alert">${esc(this.finishedError)} Try Show more finished tasks and reports again.</p>` : ""}
        ${store.overview.self_update?.self_project === this.p ? "<p>This is the Foreman you are using</p>" : ""}
        ${this.data.local_base ? `<p class="hint" role="status">${esc(this.data.local_base.text)}</p>` : ""}
        ${!project.checks?.length && !["types", "lint", "tests"].some(key => project.gates?.[key]) ? `<p class="hint">This project has no checks, so tasks land without being tested. <a href="${base}/settings#pf-setup-review">Set them up</a></p>` : ""}`);
      const moreFinished = body.querySelector("[data-more-finished]");
      if (moreFinished) moreFinished.onclick = async () => {
        this.finishedBusy = moreFinished.disabled = true;
        moreFinished.textContent = "Loading finished tasks…";
        this.finishedError = null;
        this.finishedLimit = finished.length + 5;
        try { await this.refresh(true, true); }
        finally { this.finishedBusy = false; this.paint(); }
      };
      body.querySelector("#batch-start").onclick = () => this.startBatch(false);
      body.querySelector("#batch-next").onchange = e => { this.batchNext = e.target.value; };
      body.querySelectorAll("[data-batch-pick]").forEach(c => c.onchange = () => { c.checked ? this.batchPicks.add(c.dataset.batchPick) : this.batchPicks.delete(c.dataset.batchPick); });
      bindBacklog(body, backlog, this, { api, bind });
    },
  };
