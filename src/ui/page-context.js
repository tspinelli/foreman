import { actionMessage } from "./api-action.js";
import { confirmAction } from "./confirm-dialog.js";
import { view, patch, tnum, projectName, trail, projectNav, current, mountDiff, pollWhenVisible } from "./app.js";
import { ago } from "./number-format.js";
import { api, esc, tokens, when } from "./view-helpers.js";
import { contextNotes } from "./context-notes.js";
import { adoptedSuggestions, suggestionEvidence, suggestionForFile } from "./context-suggestions.js";

const tabs = [
  ["waiting", "Waiting for you", "Review suggested changes and choose which ones to apply."],
  ["rules", "Rules", "See what Foreman puts in prompts and roughly how many tokens each part uses."],
  ["notes", "Notes", "Planning and coding get a short list based on the task and which notes agents have opened."],
  ["skills", "Skills", "Choose which skills this project's agents can use."],
];

function contextTabs(data) {
  return data.standing_spec ? [...tabs, ["spec", "Spec", "Open an area to read its requirements. Select a task title to see where a requirement came from."]] : tabs;
}

function hasSpec(spec) {
  return Boolean(spec?.rebuild) || spec?.areas.some(area => area.lines > 0);
}

function contextTrend(trend) {
  if (!trend) return "";
  const { now, before, results } = trend;
  const kb = bytes => {
    const size = Math.round(bytes / 102.4) / 10;
    return bytes && !size ? "under 0.1 KB" : size.toLocaleString() + " KB";
  };
  const average = value => value.toLocaleString(undefined, { maximumFractionDigits: 1 });
  // The history layout has three columns. The empty middle one keeps the value on the right.
  const row = (label, value, was, format) => `<li><strong>${label}</strong><div></div><span class="meta">${format(value)}${was == null ? "" : `, was ${format(was)}`}</span></li>`;
  const sizes = [["rules", "Rules"], ["notes", "Notes in use"], ["spec", "Spec"]].map(([key, label]) => row(label, now[key], before?.[key], kb));
  const tasks = (results ?? []).flatMap(([was, value], index) => was == null || value == null ? []
    : row(["Tokens per task", "Fix rounds", "Missed requirements"][index], value, was, index ? average : n => tokens(Math.round(n))));
  return `<section class="card"><div class="sec-head"><h2>Is the context getting better?</h2></div>
    <p class="hint">${before ? "Sizes are compared with about 30 days ago." : "Comparison starts after 30 days of readings."}</p>
    <ul class="rows flat history">${sizes.join("")}${tasks.join("")}</ul>
    ${tasks.length ? '<p class="hint">Task results are averages for the last 20 finished tasks against the 20 before.</p>' : ""}
    ${tasks.length < 3 ? '<p class="empty">Not enough tasks yet.</p>' : ""}</section>`;
}

function specRows(areas, filter) {
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  return areas.map(({ name, requirements }) => {
    const label = name[0].toUpperCase() + name.slice(1).replaceAll("-", " ");
    const matches = requirements.filter(({ text }) => {
      const content = (label + " " + text).toLowerCase();
      return words.every(word => content.includes(word));
    });
    if (!matches.length && words.length) return "";
    return `<li id="spec-row-${esc(name)}"><details class="adv" id="spec-area-${esc(name)}"><summary>${esc(label)} <span class="sub">${matches.length} ${matches.length === 1 ? "requirement" : "requirements"}</span></summary>
      ${matches.length ? `<ul>${matches.map(({ text, sources }) => `<li>${esc(text)} ${specSources(sources)}</li>`).join("")}</ul>` : '<p class="empty">This area has no requirements yet.</p>'}</details></li>`;
  }).join("") || '<li class="empty">No matching requirements. Try fewer words or clear the filter.</li>';
}

function specSources(sources = []) {
  return sources.map(({ task, title }) => title
    ? `<a href="/t/${esc(encodeURIComponent(task))}">${esc(title)}</a>`
    : esc(task)).join(", ");
}

export const context = {
    async load({ p }) {
      clearTimeout(this.timer);
      clearTimeout(this.specTimer);
      this.p = p; this.data = null; this.status = null; this.proposals = []; this.picked = new Set(); this.skillTexts = new Map(); this.filePreviews = {}; this.busy = null; this.error = null; this.fetchError = null; this.notice = null;
      this.editor = null; this.expanded = new Set(); this.evaluation = null; this.selected = new Set(); this.evaluationLoaded = false; this.linkUrl = ""; this.linkSkill = null; this.linkError = null; this.linkBusy = null;
      this.pageToken = {}; this.tab = "waiting"; this.spec = null; this.specFilter = ""; this.specError = false;
      document.title = "Context — " + projectName(p);
      view.innerHTML = `<div class="page-head">${trail([`/p/${p}`, projectName(p)])}<h1>Context</h1>${projectNav(p, "context")}</div><div id="context-body" class="stack"><p class="empty" role="status">Loading project context…</p></div>`;
      const body = document.getElementById("context-body");
      body.addEventListener("click", (e) => {
        const tab = e.target.closest("[data-context-tab]");
        if (tab) { this.selectTab(tab.dataset.contextTab); return; }
        const b = e.target.closest("[data-context-action]"); if (!b) return;
        this.act(b.dataset.contextAction, b.dataset.id, b.dataset.enabled === "true", b);
      });
      body.addEventListener("keydown", (e) => {
        const tab = e.target.closest("[data-context-tab]");
        if (!tab) return;
        const tabs = contextTabs(this.data);
        const i = tabs.findIndex(([id]) => id === tab.dataset.contextTab);
        const next = { ArrowLeft: (i + tabs.length - 1) % tabs.length, ArrowRight: (i + 1) % tabs.length, Home: 0, End: tabs.length - 1 }[e.key];
        if (typeof next !== "number") return;
        e.preventDefault();
        this.selectTab(tabs[next][0]);
      });
      body.addEventListener("change", (e) => {
        const id = e.target.dataset.pickProposal;
        if (!id) return;
        if (e.target.checked) this.picked.add(id); else this.picked.delete(id);
        this.paint();
      });
      body.addEventListener("toggle", async (e) => {
        const d = e.target;
        if (!d.open) return;
        if (d.dataset.proposalChange) {
          const slot = d.querySelector("[data-diff-host]");
          const p = this.proposals.find(p => p.id === d.dataset.proposalChange);
          if (slot && p && !slot.hasChildNodes()) mountDiff(slot, { name: p.path, before: p.before, after: p.kind === "skill-promote" ? p.before : p.after });
          return;
        }
        const name = d.dataset.skill;
        if (!name || this.skillTexts.has(name)) return;
        const token = this.pageToken;
        this.skillTexts.set(name, {});
        let result;
        try { result = await api(`/api/projects/${encodeURIComponent(this.p)}/skills/${encodeURIComponent(name)}`); }
        catch (ex) { result = { error: ex.message }; }
        if (current !== this || this.pageToken !== token) return;
        this.skillTexts.set(name, result);
        this.paint();
      }, true);
      await this.refresh();
    },
    async selectTab(id) {
      this.tab = id;
      this.paint();
      document.getElementById("context-tab-" + id)?.focus();
      if (id === "spec") await this.loadSpec();
    },
    async loadSpec(ownerAction = false) {
      clearTimeout(this.specTimer);
      const token = this.pageToken, request = this.specRequest = {};
      try {
        const spec = await api(`/api/projects/${encodeURIComponent(this.p)}/context/spec`);
        if (current !== this || this.pageToken !== token || this.specRequest !== request) return;
        this.spec = spec;
        this.specError = false;
      } catch {
        if (current !== this || this.pageToken !== token || this.specRequest !== request) return;
        this.specError = true;
      }
      this.paint(ownerAction);
      if (this.spec?.running && this.tab === "spec") this.specTimer = pollWhenVisible(() => {
        if (current === this && this.pageToken === token && this.tab === "spec") this.loadSpec();
      }, 3000);
    },
    async refresh(ownerAction = false) {
      clearTimeout(this.timer); const p = this.p, token = this.pageToken;
      try {
        const [data, status, proposals] = await Promise.all([api(`/api/projects/${encodeURIComponent(p)}/context`), api(`/api/projects/${encodeURIComponent(p)}/improve`), api(`/api/projects/${encodeURIComponent(p)}/proposals`)]);
        if (current !== this || this.pageToken !== token) return;
        this.data = data; this.status = status; this.proposals = proposals.proposals; this.fetchError = null;
        const open = new Set(this.proposals.filter(p => p.status === "open" && p.kind !== "project-check").map(p => p.id));
        for (const id of this.picked) if (!open.has(id)) this.picked.delete(id);
        if (!this.evaluationLoaded) {
          const { evaluation } = await api(`/api/projects/${encodeURIComponent(p)}/context/evaluate`);
          if (current !== this || this.pageToken !== token) return;
          if (!this.evaluationLoaded) { this.evaluation = evaluation; this.linkUrl ||= evaluation?.url || ""; this.selected = new Set(evaluation?.verdicts.filter(v => v.verdict === "useful" && v.installable !== false).map(v => v.id)); this.evaluationLoaded = true; }
        }
      } catch (e) { if (current !== this || this.pageToken !== token) return; this.fetchError = e.message; }
      this.paint(ownerAction);
      if (this.tab === "spec" && this.data?.standing_spec) await this.loadSpec(ownerAction);
      if (current !== this || this.pageToken !== token) return;
      if (this.status?.running || this.proposals.some((p) => p.status === "applying")) this.timer = pollWhenVisible(() => { if (current === this && this.pageToken === token) this.refresh(); }, 3000);
    },
    async act(action, id, enabled, button) {
      if (this.busy) { actionMessage(button, "Wait for the current Context change to finish, then try again."); return; }
      if (action === "pick-all") {
        const open = this.proposals.filter(p => p.status === "open" && p.kind !== "project-check");
        this.picked = new Set(this.picked.size === open.length ? [] : open.map(p => p.id));
        this.paint(); return;
      }
      if (action === "expand") { this.expanded.has(id) ? this.expanded.delete(id) : this.expanded.add(id); this.paint(); return; }
      if (action === "edit") {
        const content = id === "managed" ? this.data.rules.managed : id === "whole" ? this.data.rules.whole : id === "shared" ? this.data.shared_rules.content : this.data.agents.find(a => "agent:" + a.id === id)?.content;
        this.editor = { id, content }; this.paint(); document.getElementById("context-edit")?.focus(); return;
      }
      if (action === "cancel-edit") { this.editor = null; this.paint(); return; }
      if (action === "build-spec") {
        const rebuild = hasSpec(this.spec);
        if (!(await confirmAction({ action: rebuild ? "Rebuild" : "Build the first spec", message: rebuild
          ? "Clean the saved spec lines in the background? You can undo changes until a task updates the spec."
          : "Build the first spec from behaviour recorded by landed tasks?" }, button))) return;
      }
      if (action === "undo-spec" && !(await confirmAction({ action: "Undo Rebuild", message: "Restore the spec lines saved just before the last Rebuild changed them?" }, button))) return;
      if (action === "delete-note" && !(await confirmAction({ action: "Delete note", message: `This permanently deletes ${id}, which cannot be undone.` }, button))) return;
      const budget = action === "save-rule-budget" ? Object.fromEntries(["shared", "project"].map(key => [key, document.getElementById("rule-budget-" + key).valueAsNumber])) : null;
      const token = this.pageToken, tab = this.tab;
      const hadFocus = document.activeElement === button;
      this.busy = action + (id || ""); this.error = null; this.notice = null; this.paint();
      const p = encodeURIComponent(this.p);
      const feedback = { control: button, managed: true };
      try {
        if (budget) {
          await api(`/api/projects/${p}`, { method: "PUT", action: feedback, body: { rule_budget_kb: budget } });
          this.notice = "Rule budgets saved.";
        } else if (action === "build-spec") {
          await api(`/api/projects/${p}/context/spec`, { method: "POST", action: feedback, body: {} });
        } else if (action === "undo-spec") {
          await api(`/api/projects/${p}/context/spec/undo`, { method: "POST", action: feedback, body: {} });
          this.notice = "The earlier spec is restored.";
        } else if (action === "save-edit") {
          const { id, content } = this.editor;
          await api(id === "managed" ? `/api/projects/${p}` : id === "whole" ? `/api/projects/${p}/context/rules-file` : id === "shared" ? `/api/projects/${p}/context/shared-rules-file` : `/api/projects/${p}/context/agents/${encodeURIComponent(id.slice(6))}`, { method: "PUT", action: feedback, body: id === "managed" ? { rules: content } : { content } });
          this.editor = null; this.notice = id === "managed" ? "Your rules are saved. Agents will use them on their next run." : "Your file edit is waiting for approval under Waiting for you.";
        } else if (action === "approve-selected") {
          const { proposals, left_open } = await api(`/api/projects/${p}/proposals/approve`, { method: "POST", action: feedback, body: { ids: [...this.picked] } });
          if (this.pageToken !== token) return;
          for (const proposal of proposals) this.closeChange(proposal.id);
          this.picked.clear();
          this.notice = `Approved ${proposals.length} ${proposals.length === 1 ? "change" : "changes"}.`;
          if (proposals.some(p => p.task)) this.notice += " The selected repository file changes will land in one task.";
          if (left_open.length) this.notice += ` These change the same file as another approved change and are still waiting: ${left_open.join(", ")}. Review them after the first change lands.`;
        } else if (["keep-note", "restore-note", "delete-note"].includes(action)) {
          await api(`/api/projects/${p}/context/retired-note`, { method: "POST", action: feedback, body: { file: id, action: action.split("-")[0] } });
          if (this.pageToken !== token) return;
          this.notice = action === "keep-note" ? "The note will stay eligible for prompts for another 60 days." : action === "restore-note" ? "The note can appear in prompts again." : "The note was deleted.";
        } else if (action === "rules-review") {
          const result = await api("/api/context/rules-review", { method: "POST", action: feedback, body: { project: this.p } });
          this.notice = `${result.proposals.length} rules changes waiting for approval. ${result.dropped} invalid proposals dropped.`;
        } else if (action === "review") {
          await api(`/api/projects/${p}/improve`, { method: "POST", action: feedback, body: {} });
          this.notice = "Review requested. It will start as soon as a worker is free.";
        } else if (action === "enabled") {
          await api(`/api/projects/${p}/skills/${encodeURIComponent(id)}/enabled`, { method: "POST", action: feedback, body: { enabled } });
          this.notice = `${id} is now ${enabled ? "on" : "off"} for this project.`;
        } else {
          const { proposal } = await api(`/api/proposals/${encodeURIComponent(id)}/${action}`, { method: "POST", action: feedback, body: {} });
          if (this.pageToken !== token) return;
          this.closeChange(id);
          this.notice = action === "reject" ? "Rejected. This change will not be applied." : proposal.status === "applying" ? "Approved. Follow the file change below as it lands." : proposal.kind === "context-list-off" ? "Approved. Future prompts leave out this list. The notes are still available in Foreman." : proposal.kind === "project-check" ? "Approved. The command was added to project checks." : proposal.kind === "shared-rules-file" ? "Approved. Shared rules are saved in place." : "Approved. The shared skill change is saved.";
        }
      } catch (e) { this.error = e.message; }
      if (current !== this || this.pageToken !== token) return;
      this.busy = null; await this.refresh(true);
      if (hadFocus && current === this && this.pageToken === token && this.tab === tab && document.activeElement === document.body) {
        (button.isConnected && !button.disabled ? button : document.getElementById("context-tab-" + tab))?.focus();
      }
    },
    specCard() {
      if (this.specError) return '<section class="card"><p class="inline-error" role="alert">Couldn’t load requirements. Select Spec to try again.</p></section>';
      if (!this.spec) return '<section class="card"><p class="empty" role="status">Loading requirements…</p></section>';
      const { built, count, areas, failed, running, rebuild, undo } = this.spec;
      const existing = hasSpec(this.spec);
      return `<section class="card"><div class="sec-head"><h2>Standing spec</h2></div>
        ${running ? '<p class="hint" role="status">Foreman is working on the spec in the background.</p>' : ""}
        ${failed && !running ? '<p class="inline-error" role="alert">The last spec build failed. Any saved lines are still available. Try again when the worker and planning agent are available.</p>' : ""}
        ${built ? `<p>Built from ${esc(count)} landed ${count === 1 ? "task" : "tasks"} on ${esc(new Date(built).toLocaleDateString())}</p>` : ""}
        ${rebuild ? `<p>Last Rebuild kept ${esc(rebuild.kept)}, rewrote ${esc(rebuild.rewritten)}, merged ${esc(rebuild.merged)} and dropped ${esc(rebuild.dropped)}.</p>
          ${rebuild.drops.length ? `<details class="adv" id="spec-dropped"><summary>Dropped lines (${rebuild.drops.length})</summary>
            <ul class="rows flat">${rebuild.drops.map(({ text, reason, tasks }) => `<li><span class="source-text">${esc(text)}</span><p class="sub">${esc(reason)} ${specSources(tasks)}</p></li>`).join("")}</ul></details>` : ""}` : ""}
        ${areas.length ? `<label>Filter areas and requirements <input id="spec-filter" type="search" value="${esc(this.specFilter)}"></label>
          <ul class="rows flat" id="spec-areas">${specRows(areas, this.specFilter)}</ul>` : existing
          ? '<p class="empty">No requirements remain. New behaviour will appear here when tasks land.</p>'
          : '<p class="empty">No requirements to show. Build the spec after tasks with behaviour changes land.</p>'}
        <p class="hint">${existing ? "Rebuild checks the saved lines for unclear, duplicate or outdated requirements." : "Build the first spec from landed tasks."}</p>
        <button class="quiet" data-context-action="build-spec" ${this.busy || running ? "disabled" : ""}>${existing ? "Rebuild" : "Build the first spec"}</button>
        ${undo ? `<button class="quiet" data-context-action="undo-spec" aria-describedby="spec-undo-hint" ${this.busy || running ? "disabled" : ""}>Undo</button>
          <p class="hint" id="spec-undo-hint">Undo is available until a task changes this spec.</p>` : ""}</section>`;
    },
    closeChange(id) {
      const details = document.getElementById("proposal-diff-" + id);
      if (details) details.open = false;
    },
    paint() {
      const el = document.getElementById("context-body"); if (!el) return;
      if (!this.data || !this.status) {
        patch(el, this.fetchError ? `<p class="inline-error" role="alert">${esc(this.fetchError)} Refresh Context to try again.</p>` : '<p class="empty" role="status">Loading project context…</p>');
        return;
      }
      const open = this.proposals.filter(p => p.status === "open");
      const tabs = contextTabs(this.data);
      if (this.tab === "spec" && !this.data.standing_spec) this.tab = "waiting";
      const contents = {
        spec: this.tab === "spec" ? this.specCard() : "",
        waiting: this.waitingPanel(open),
        rules: this.rulesPanel(),
        notes: contextNotes(this.data, this.busy, esc),
        skills: this.skillsPanel(),
      };
      patch(el, `<div class="tabs context-tabs" role="tablist" aria-label="Project context">${tabs.map(([id, label]) => `<button type="button" role="tab" id="context-tab-${id}" data-context-tab="${id}" aria-selected="${this.tab === id}" aria-controls="context-panel-${id}" tabindex="${this.tab === id ? 0 : -1}"${id === "waiting" && open.length ? ' class="context-waiting"' : ""}>${label}${id === "waiting" ? ` (${open.length})` : ""}</button>`).join("")}</div>
        ${this.error || this.fetchError ? `<p class="inline-error" role="alert">${esc(this.error || this.fetchError)} Refresh Context to see the latest state.</p>` : ""}
        <div id="context-notice" class="ok-line" role="status">${esc(this.notice || "")}</div>
        ${tabs.map(([id, , hint]) => `<div class="context-panel stack" id="context-panel-${id}" role="tabpanel" aria-labelledby="context-tab-${id}" tabindex="0"${this.tab === id ? "" : " hidden"}><p class="hint">${hint}</p>${contents[id]}</div>`).join("")}
        ${contextTrend(this.data.context_trend)}${this.reviewCard()}`);
      const filter = document.getElementById("spec-filter");
      if (filter) filter.oninput = () => {
        this.specFilter = filter.value;
        patch(document.getElementById("spec-areas"), specRows(this.spec.areas, filter.value), undefined, true);
      };
      const lu = document.getElementById("sk-url"); if (lu) lu.oninput = () => { this.linkUrl = lu.value; };
      const edit = document.getElementById("context-edit"); if (edit) edit.oninput = () => { this.editor.content = edit.value; };
      el.querySelectorAll("[data-candidate]").forEach(box => { box.onchange = () => { box.checked ? this.selected.add(box.dataset.candidate) : this.selected.delete(box.dataset.candidate); }; });
      el.querySelectorAll("[data-file-previews]").forEach(button => { button.onclick = async () => {
        button.disabled = true; const token = this.pageToken;
        for (let fold = button.closest("details"); fold; fold = fold.parentElement.closest("details")) fold.setAttribute("data-loading", "");
        try { const { files } = await api(button.dataset.url, { method: "GET", action: { control: button, busy: "Loading files…" } }); if (this.pageToken !== token) return; this.filePreviews ||= {}; this.filePreviews[button.dataset.filePreviews] = files; }
        catch { button.disabled = false; return; }
        if (current === this && this.pageToken === token) this.paint();
      }; });
      const evaluate = document.getElementById("context-evaluate"); if (evaluate) evaluate.onclick = () => this.linkEvaluate();
      const propose = document.getElementById("context-propose"); if (propose) propose.onclick = () => this.linkPropose();
      const lf = document.getElementById("sk-fetch"); if (lf) lf.onclick = () => this.linkFetch();
      const la = document.getElementById("sk-add"); if (la) la.onclick = () => this.linkAdd();
      const ld = document.getElementById("sk-drop"); if (ld) ld.onclick = () => { this.linkSkill = null; this.linkError = null; this.paint(); };
    },
    waitingPanel(open) {
      const applying = this.proposals.filter(p => p.status === "applying");
      const resolved = this.proposals.filter(p => p.status === "closed" && p.resolution);
      const selectable = open.filter(p => p.kind !== "project-check").length;
      const bulk = selectable > 1 ? `<div class="actions"><button data-context-action="approve-selected" ${this.busy || !this.picked.size ? "disabled" : ""}>${this.busy === "approve-selected" ? "Approving…" : `Approve selected (${this.picked.size})`}</button><button class="quiet" data-context-action="pick-all" data-keep="pick-all" ${this.busy ? "disabled" : ""}>${this.picked.size === selectable ? "Clear selection" : "Select all"}</button></div><p class="hint">Select several changes to approve them together. Selected repository changes land in one task. The rest stay here.</p>` : "";
      const history = resolved.length ? `<details class="adv" id="context-proposal-history"><summary>Previous proposal outcomes</summary><ul class="rows flat">${resolved.map(p => `<li><strong>${esc(p.title)}</strong><span class="sub">${esc(p.resolution)} ${p.task ? `<a href="/t/${esc(p.task)}">Open the original task</a>` : ""}</span></li>`).join("")}</ul></details>` : "";
      return `${open.length ? `<ul class="rows flat context-rows">${open.map((p, i) => this.proposalRow(p, selectable > 1, i === 0)).join("")}</ul>` : '<p class="empty">Nothing is waiting for you. A project review can suggest changes.</p>'}${bulk}
        ${applying.length ? `<ul class="rows flat">${applying.map(p => `<li><strong>${esc(p.title)}</strong><span class="sub">${p.match ? "Waiting to be applied." : "Approved."} <a href="/t/${esc(p.task)}">${tnum(p.task)}Follow the file change</a> to see its progress.</span></li>`).join("")}</ul>` : ""}
        ${adoptedSuggestions(this.proposals, this.data.suggestion_impact)}${history}`;
    },
    proposalRow(p, canPick, first) {
      const check = p.kind === "project-check", listOff = p.kind === "context-list-off", rule = p.kind.startsWith("rule-"), disabled = this.busy ? "disabled" : "";
      const approve = p.refresh_of ? "Approve refreshed edit" : "Approve";
      return `<li data-key="proposal-${esc(p.id)}">
        <div><strong>${esc(p.title)}</strong><p>${esc(p.why)}</p>${p.resolution ? `<p class="hint">${esc(p.resolution)}</p>` : ""}</div>
        ${check ? `<div class="context-row-detail"><p class="hint">Foreman will run this command with the project's other checks. Review the command before approving it on its own.</p><div class="source-text"><code>${esc(p.after)}</code></div></div>` : ""}
        ${suggestionEvidence(p)}
        ${check && (p.evidence_tasks?.length || !p.evidence?.length) ? "" : `<details class="adv context-row-detail" id="proposal-diff-${esc(p.id)}" data-proposal-change="${esc(p.id)}"><summary aria-label="View ${check ? "evidence" : "change"} for ${esc(p.title)}">${check ? "View evidence" : "View change"}</summary>
          ${check ? "" : listOff ? '<p>This change removes a list from future prompts. You can still find its entries in Foreman.</p>' : `<p>File <code>${esc(p.path)}</code></p>
            <p class="hint">The diff marks added and removed lines with + and −.</p>
            ${rule ? '<p class="hint">This change merges into your current rules when it lands, keeping other approved rules.</p>' : ""}
            ${p.before == null ? '<p class="hint">This file does not exist yet.</p>' : ""}
            ${p.after == null ? `<p class="hint">${p.kind === "skill-promote" ? "Copy this skill to shared skills. Keep the project file." : "Remove this file."}</p>` : ""}
            <div data-diff-host></div>`}
          ${p.moved_rules ? `<p class="hint">Approval saves the removed text as an on-demand note ${p.kind === "shared-rules-file" ? "in each project currently using these shared rules" : "in this project"}.</p>` : ""}
          ${!p.evidence_tasks?.length && p.evidence?.length ? `<ul>${p.evidence.map(e => `<li>${esc(e)}</li>`).join("")}</ul>` : ""}
          ${this.companionFiles(p.files, "proposal:" + p.id, `/api/proposals/${encodeURIComponent(p.id)}/files`)}
          ${p.cautions?.length ? `<p><strong>Cautions</strong></p><ul>${p.cautions.map(c => `<li>${esc(c)}</li>`).join("")}</ul>` : ""}
          ${rule && this.data.rules.claude_warning ? '<p class="hint">Approving also adds @AGENTS.md to CLAUDE.md so Claude reads these rules.</p>' : ""}
        </details>`}
        <div class="actions ${check ? "context-row-detail" : "context-row-action"}"><button ${first ? 'class="primary" ' : ""}aria-label="${approve} ${esc(p.title)}"
          data-context-action="approve" data-id="${esc(p.id)}" ${disabled}>${this.busy === "approve" + p.id ? "Approving…" : approve}</button><button class="quiet" aria-label="Reject ${esc(p.title)}" data-context-action="reject" data-id="${esc(p.id)}" ${disabled}>${this.busy === "reject" + p.id ? "Rejecting…" : "Reject"}</button></div>
        ${canPick && !check ? `<label class="pick context-row-detail"><input type="checkbox" data-pick-proposal="${esc(p.id)}" data-keep="pick-${esc(p.id)}" ${this.picked.has(p.id) ? "checked" : ""} ${disabled}> Include in “Approve selected”</label>` : ""}
      </li>`;
    },
    rulesPanel() {
      const { rules, shared_rules, receives = [], rule_budget_kb, rules_review, agents = [], skills, scorecard } = this.data;
      const saving = this.busy === "save-edit", editing = this.editor?.id;
      const projectDetails = `<details class="adv context-row-detail" id="context-project-rules" ${saving && (editing === "managed" || editing === "whole") ? "data-loading" : ""}><summary>Read or edit project rules</summary>
        <h3>Your Foreman rules</h3><p class="hint">Edits save immediately and apply to future runs.</p>${this.fileEditor("managed", rules.managed, "Your Foreman rules")}
        <h3>Repository rules</h3>
        <ul class="rows flat">${(this.data.rule_files || []).map(f => `<li><code>${esc(f.path)}</code><span class="sub">${esc(f.note)}</span></li>`).join("")}</ul>
        <p>Base branch file <code>${esc(rules.path)}</code>, ${esc(rules.whole_lines)} lines</p>
        ${rules.over_budget ? '<p class="hint">Aim for 150 lines or fewer so agents can find the rules that matter.</p>' : ""}
        ${rules.read_error ? `<p class="inline-error">${esc(rules.read_error)} Check the project's base branch and refresh this page.</p>` : ""}
        ${rules.claude_warning ? `<p class="hint">${esc(rules.claude_warning)}</p>` : ""}
        <p class="hint">Saving the repository file creates a proposal for your approval. Keep Foreman’s managed markers in place.</p>${this.fileEditor("whole", rules.whole, "The whole rules file", Boolean(rules.read_error))}
      </details>`;
      const sharedDetails = `<details class="adv context-row-detail" id="context-shared-rules" ${(saving && editing === "shared") || this.busy === "rules-review" ? "data-loading" : ""}><summary>Shared rules and review tools</summary>
        ${shared_rules ? `<p>Used by ${shared_rules.projects.map(p => esc(p.name)).join(", ")}.</p>${this.fileEditor("shared", shared_rules.content, "Shared rules")}<p class="hint">Approval saves this file in place. If it is in a Git repository, Foreman makes a local commit.</p>` : `<p class="empty">No shared rules are loaded. Choose a file in <a href="/p/${esc(this.p)}/settings?section=preparation">Preparation and shared files in Project settings</a>.</p>`}
        <h3>Rules review</h3><p class="hint">Ask for rules to move, checks to add, and new project rules supported by finished tasks. Each change waits for approval.</p>
        <button data-context-action="rules-review" ${this.busy ? "disabled" : ""}>${this.busy === "rules-review" ? "Reviewing rules…" : "Suggest rule moves and checks"}</button>
        ${rules_review ? `<p>Last rules review ${esc(ago(rules_review.date))}. ${esc(rules_review.proposed)} proposed, ${esc(rules_review.dropped)} invalid.</p><p>${esc(rules_review.notes)}</p>` : ""}
      </details>`;
      const names = skills.filter(skill => skill.enabled).map(skill => esc(skill.name));
      const enabledSkills = names.length ? `<span class="sub">Enabled skills: ${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}.</span>${names.length > 3 ? `<details class="adv context-row-detail" id="context-prompt-skills"><summary>See all enabled skills</summary><p>${names.join(", ")}</p></details>` : ""}` : '<span class="sub">No skills are enabled. Turn one on in Skills to include it.</span>';
      const extras = {
        "Project rules": projectDetails,
        "Shared rules": sharedDetails,
        "Notes index": `<details class="adv context-row-detail" id="context-notes-preview"><summary>Preview frequently opened notes</summary><div class="source-text">${esc(this.data.notesIndex || "No frequently opened notes yet. Planning and coding can still receive notes matched to the task.")}</div></details>`,
        "Map index": this.mapDetails(),
        "Skills index": enabledSkills,
      };
      return `${receives.length ? "" : '<p class="empty">Prompt costs are unavailable. Refresh Context to try again.</p>'}
        <details class="adv" id="context-rule-budgets"><summary>Edit rule budgets</summary>
          <p class="hint" id="rule-budget-help">Foreman warns when the text exceeds these budgets. Enter whole numbers from 1 to 1024 KB.</p>
          <div class="actions">${["shared", "project"].map(key => `<label>${key === "shared" ? "Shared rules" : "Project rules"} (KB) <input id="rule-budget-${key}" class="short-field" type="number" min="1" max="1024" step="1" value="${esc(rule_budget_kb[key])}" aria-describedby="rule-budget-help"></label>`).join("")}
          <button data-context-action="save-rule-budget" ${this.busy ? "disabled" : ""}>${this.busy === "save-rule-budget" ? "Saving…" : "Save budgets"}</button></div>
        </details>
        <ul class="rows flat context-rows">${receives.map(r => {
          const budget = r.label === "Shared rules" ? rule_budget_kb.shared : r.label === "Project rules" ? rule_budget_kb.project : null;
          return `<li data-key="${esc(r.label)}"><strong>${esc(r.label.replace(" index", " list"))}</strong><span class="meta">${budget === null ? `About ${Math.round(r.bytes / 4).toLocaleString()} tokens` : `${r.bytes.toLocaleString()} bytes / ${budget} KB budget`}</span>
          ${budget !== null && r.bytes > budget * 1024 ? '<p class="hint">Over budget. Open Shared rules and review tools to look for sections you can move or check.</p>' : ""}
          <span class="sub">${esc(r.note)}</span><span class="sub"><code>${esc(r.path || "Turned off")}</code>, ${esc(r.lines)} lines${r.avg_bytes_30d == null ? "" : `, about ${Math.round(r.avg_bytes_30d / 4).toLocaleString()} tokens per run over the last 30 days`}</span>
          ${extras[r.label] || ""}</li>`; }).join("")}
          <li><strong>Hand-off files blocked</strong><span class="meta">0 tokens</span><span class="sub">Foreman keeps personal hand-off files out of agent prompts.</span></li>
        </ul>
        <details class="adv" id="context-agent-files" ${saving && editing?.startsWith("agent:") ? "data-loading" : ""}><summary>Agent files (${agents.length})</summary><p class="hint">Agents can read these files when relevant.</p>
          ${agents.length ? `<ul class="rows flat context-rows">${agents.map(agent => `<li><strong>${esc(agent.name)}</strong><span class="sub">${esc(agent.description)}, <code>${esc(agent.path)}</code>, ${esc(agent.lines)} lines</span>
            ${suggestionForFile(this.proposals, this.data.suggestion_impact, "agent-new", agent.id)}
            <details class="adv context-row-detail" id="context-agent-${esc(agent.id)}" ${saving && editing === "agent:" + agent.id ? "data-loading" : ""}><summary>Read or edit this agent</summary><p class="hint">Saving creates a proposal for your approval.</p>${this.fileEditor("agent:" + agent.id, agent.content, agent.name)}</details></li>`).join("")}</ul>` : '<p class="empty">No agent files on the base branch. Add an agent from a link under Skills.</p>'}</details>
        <details class="adv" id="context-scorecard"><summary>Project scorecard</summary>${this.scorecard(scorecard)}</details>`;
    },
    skillsPanel() {
      const { skills, other_skills = [], other_runs = 0 } = this.data;
      const other = other_skills.length ? `<details class="adv" id="context-other-skills"><summary>Other skills agents opened</summary><p class="hint">Foreman records use of skills installed elsewhere on this Mac. Counts cover the last ${esc(other_runs)} task runs.</p><ul class="rows flat">${other_skills.map(o => `<li><strong>${esc(o.name)}</strong><span class="sub">Opened in ${esc(o.used)} ${o.used === 1 ? "run" : "runs"}, last opened ${esc(ago(o.last_used))}</span></li>`).join("")}</ul></details>` : "";
      return `${skills.length ? `<ul class="rows flat context-rows">${skills.map(skill => {
        const result = this.skillTexts.get(skill.name);
        return `<li data-key="skill-${esc(skill.name)}">
          <div><strong>${esc(skill.name)}</strong><p>${esc(skill.description || "No description yet.")}</p><p class="hint">${skill.scope === "shared" ? "Shared skill" : "Project skill"}, opened in ${esc(skill.used)} of the last ${esc(skill.recent_runs)} runs</p></div>
          <button type="button" class="context-switch context-row-action" role="switch" aria-checked="${skill.enabled}" aria-label="Use ${esc(skill.name)} in this project"
            data-context-action="enabled" data-id="${esc(skill.name)}" data-enabled="${!skill.enabled}" aria-disabled="${Boolean(this.busy)}" ${this.busy ? "disabled" : ""}>${this.busy === "enabled" + skill.name ? "Saving…" : skill.enabled ? "On" : "Off"}</button>
          ${suggestionForFile(this.proposals, this.data.suggestion_impact, "skill-new", skill.name)}
          <details class="adv context-row-detail" id="context-skill-${esc(skill.name)}" data-skill="${esc(skill.name)}" ${result?.content == null && !result?.error ? "data-loading" : ""}><summary>Read this skill</summary>
            ${skill.last_used ? `<p class="hint">Last opened ${esc(ago(skill.last_used))}.</p>` : ""}
            ${skill.history_pending ? '<p class="hint">Foreman is reading older run history. Counts may increase shortly.</p>' : !skill.last_used && skill.runs_since_added >= 10 ? '<p class="hint">Agents have not opened this skill. Check whether its description matches the work.</p>' : ""}
            ${skill.problems.length ? `<p>To make this skill easier for agents to use:</p><ul>${skill.problems.map(problem => `<li>${esc(problem)}</li>`).join("")}</ul>` : '<p class="hint">No quality problems found.</p>'}
            ${result?.error ? `<p class="inline-error" role="alert">${esc(result.error)} Refresh Context and open this skill again.</p>` : result?.content != null ? this.fileViewer("skill:" + skill.name, result.content, skill.name) : '<p class="hint" role="status">Loading skill…</p>'}
          </details>
        </li>`;
      }).join("")}</ul>` : '<p class="empty">No skills found. Add one to the project repository or find one from a link below.</p>'}
        ${other}<details class="adv" id="context-add-from-link" ${this.linkBusy ? "data-loading" : ""}><summary>Find skills or agents from a link</summary>${this.linkBox()}</details>`;
    },
    reviewCard() {
      const s = this.status, next = s.next_automatic;
      const active = s.running ? (s.last_started && (!s.last_finished || s.last_started > s.last_finished) ? "Reviewing this project's notes, rules, agents and skills now." : "Review requested. It will start as soon as a worker is free.") : "";
      const last = s.last_finished ? `Last review finished ${ago(s.last_finished)}. ${s.last_result || "No result was recorded."}` : s.last_result || "This project has not had a review yet.";
      const due = next.due ? "The next automatic review is due now." : `The next automatic review is due ${when(next.at)} or after ${next.tasks_remaining} more finished ${next.tasks_remaining === 1 ? "task" : "tasks"}, whichever comes first.`;
      return `<section class="card stack" aria-labelledby="context-review-title"><h2 id="context-review-title">Review this project</h2>
        ${active ? `<p role="status">${esc(active)}</p>` : ""}<p>${esc(last)}</p><p class="soft">${esc(due)}</p>
        <p class="hint">Review notes, rules, skills and reviewer agents. Suggestions appear under Waiting for you.</p>
        <div class="actions"><button class="primary" data-context-action="review" ${this.busy || s.running ? "disabled" : ""}>${this.busy === "review" ? "Requesting review…" : "Review this project now"}</button></div></section>`;
    },
    scorecard(scorecard) {
      return scorecard.length ? `<div class="table-wrap" tabindex="0" role="region" aria-label="Weekly project scores"><table><thead><tr><th>Week starting</th><th class="num">Finished tasks</th><th class="num">Tokens per task, median</th><th class="num">Retries per task</th><th class="num">Sent back</th><th class="num">Got stuck</th></tr></thead><tbody>${scorecard.map(w => `<tr><td>${esc(w.week)}</td><td class="num">${esc(w.tasks)}</td><td class="num">${tokens(w.tokens_per_task)}</td><td class="num">${esc(w.retries_per_task.toFixed(1))}</td><td class="num">${Math.round(w.sent_back * 100)}%</td><td class="num">${Math.round(w.stuck * 100)}%</td></tr>`).join("")}</tbody></table></div><p class="hint">Weeks start on Monday in UTC. Each row follows tasks created that week. Tokens and retries use finished tasks. Percentages use all tasks in that week.</p>` : '<p class="empty">The scorecard will appear after this project has tasks.</p>';
    },
    mapDetails() {
      const { mapIndex, map_refreshes = [], map_stale = [], map_trial_off, map_on } = this.data;
      const saved = map_refreshes.map(note => `<li class="source-text">${esc(note.title)} refreshed ${esc(ago(note.refreshed))}. ${esc(note.reason ? note.reason + "." : "Reason unavailable.")}${note.description_stale ? " Description may be old." : ""}</li>`).join("");
      const stale = map_stale.map(note => `<li><strong>${esc(note.file)}</strong><span class="sub source-text">${esc(note.reason)}</span></li>`).join("");
      return `<details class="adv context-row-detail" id="context-map-preview"><summary>Project map and refresh dates</summary>
        ${map_trial_off ? `<p class="hint">Foreman turned the map off after its trial found no benefit with ${esc(map_trial_off.with)} tasks with the map and ${esc(map_trial_off.without)} without.
          ${map_on ? "The map is back on and will stay on." : "Turn it back on in Project settings to use it again."}</p>` : ""}
        ${mapIndex ? `<div class="source-text">${esc(mapIndex)}</div>` : '<p class="empty">No map preview. To make the first map, open Project settings and expand Project map.</p>'}
        ${saved ? `<ul class="rows flat">${saved}</ul>` : ""}
        ${stale ? `<p class="hint">Foreman hides missing paths from the copy agents see. Saved map notes refresh in the background when the base branch changes.</p><ul class="rows flat">${stale}</ul>` : ""}
      </details>`;
    },
    companionFiles(files, key, url) {
      if (!files?.length) return "";
      const shown = this.filePreviews?.[key] || files, companions = shown.filter(f => f.path !== "SKILL.md");
      return `<p><strong>Companion files</strong></p>${companions.length ? `<ul>${companions.map(f => `<li><code>${esc(f.path)}</code>, ${esc(f.bytes)} bytes${f.can_run || f.mode === 493 ? ", can run" : ""}${f.skipped ? `. ${esc(f.skipped)}` : ""}${typeof f.text === "string" ? `<details class="adv" id="companion-${esc(key + ":" + f.path)}"><summary>Read text</summary><pre class="context-file" tabindex="0"><code>${esc(f.text)}</code></pre></details>` : ""}</li>`).join("")}</ul>` : `<p class="hint">No companion files.</p>`}${url && !this.filePreviews?.[key] && shown.some(f => !f.skipped && typeof f.text !== "string") ? `<button type="button" data-file-previews="${esc(key)}" data-url="${esc(url)}">Load text previews</button>` : ""}`;
    },
    fileViewer(id, content, label) {
      const expanded = this.expanded.has(id), target = "context-file-" + id;
      return `<div class="actions"><button type="button" data-context-action="expand" data-keep="expand-${esc(id)}" data-id="${esc(id)}" aria-expanded="${expanded}" aria-controls="${esc(target)}">${expanded ? "Collapse" : "Expand"}</button></div><pre id="${esc(target)}" class="context-file ${expanded ? "expanded" : ""}" tabindex="0" role="region" aria-label="${esc(label)}"><code>${esc(content || "No text yet.")}</code></pre>`;
    },
    fileEditor(id, content, label, disabled = false) {
      if (this.editor?.id === id) return `<div class="form"><label for="context-edit">${esc(label)}</label><textarea id="context-edit" class="code context-edit" data-keep="context-edit">${esc(this.editor.content)}</textarea><div class="actions"><button class="primary" data-context-action="save-edit" ${this.busy ? "disabled" : ""}>${this.busy === "save-edit" ? "Saving…" : "Save"}</button><button data-context-action="cancel-edit" ${this.busy ? "disabled" : ""}>Cancel</button></div></div>`;
      return `${this.fileViewer(id, content, label)}<div class="actions"><button data-context-action="edit" data-id="${esc(id)}" ${this.busy || this.editor || disabled ? "disabled" : ""}>Edit</button></div>`;
    },
    // Fetched text is saved as a proposal, never installed by this view.
    linkBox() {
      const k = this.linkSkill;
      return `<div class="stack"><div class="form"><div><label for="sk-url">Git repository, folder, skill or agent link</label>
        <div class="field-row"><input id="sk-url" class="path" type="text" data-keep="sk-url" value="${esc(this.linkUrl || "")}" placeholder="https://github.com/owner/repo"><button type="button" ${k || this.evaluation ? "" : 'class="primary" '}id="context-evaluate" ${this.linkBusy ? "disabled" : ""}>${this.linkBusy === "evaluate" ? "Evaluating…" : "Evaluate"}</button></div>
        <p class="hint" role="status">${this.linkBusy === "evaluate" ? "Reading the link and comparing it with recent work. This uses one agent run." : "Uses this Mac’s git sign-in for private repositories. Compare files with recent work using one agent run. Nothing is installed until you approve a proposal."}</p></div>
        ${this.linkError ? `<p class="inline-error" role="alert">${esc(this.linkError)}</p>` : ""}
        <details class="adv" id="context-without-evaluation" ${this.linkBusy ? "data-loading" : ""}><summary>Add without evaluating</summary><p class="hint">For one skill: paste its folder or SKILL.md link above, then fetch it to read before proposing it.</p><button type="button" id="sk-fetch" ${this.linkBusy ? "disabled" : ""}>${this.linkBusy === "fetch" ? "Fetching…" : "Fetch a single skill"}</button>
        ${k ? `<div><p><strong>${esc(k.name)}</strong> <span class="soft">from ${esc(k.source)}</span></p>
          <div class="prose">${this.fileViewer("single-skill", k.content, k.name)}</div>
          ${this.companionFiles(k.files, "single-skill")}${k.installable === false ? `<p class="inline-error">Too large to install here.</p>` : ""}${k.cautions?.length ? `<ul>${k.cautions.map(c => `<li>${esc(c)}</li>`).join("")}</ul>` : ""}${k.skipped?.length ? `<p class="hint">${esc(k.skipped.join("\n"))}</p>` : ""}
          <div class="actions"><button type="button" ${this.evaluation ? "" : 'class="primary" '}id="sk-add" ${this.linkBusy || k.installable === false ? "disabled" : ""}>${this.linkBusy === "add" ? "Adding…" : "Add it to the changes waiting for you"}</button><button type="button" class="quiet" id="sk-drop">Discard</button></div>
          <p class="hint">It then appears under Waiting for you. Approve there to put it in this project's repository; Reject to drop it.</p></div>` : ""}</details></div>${this.evaluationBox()}</div>`;
    },
    evaluationBox() {
      const evaluation = this.evaluation; if (!evaluation) return "";
      const list = (label, items) => items?.length ? `<p><strong>${esc(label)}</strong></p><ul>${items.map(item => `<li>${esc(item)}</li>`).join("")}</ul>` : "";
      return `<div class="stack"><h3>Saved evaluation</h3><p>${esc(evaluation.url)}</p><p class="soft">${esc(ago(evaluation.date))}</p>${evaluation.notes ? `<p>${esc(evaluation.notes)}</p>` : ""}<p class="hint">Showing the saved result uses no agent run. Read each item's cautions before proposing it.</p>${list("Skipped while reading the link", evaluation.skipped)}</div>
        ${[["useful", "Useful"], ["maybe", "Maybe"], ["skip", "Not needed"]].map(([verdict, label]) => {
          const items = evaluation.verdicts.filter(v => v.verdict === verdict);
          return items.length ? `<div><h3>${label}</h3><ul class="rows flat context-rows">${items.map(item => `<li><label class="dv-check"><input type="checkbox" data-candidate="${esc(item.id)}" ${item.installable === false ? "disabled" : ""} ${this.selected.has(item.id) ? "checked" : ""}> <strong>${esc(item.name)}</strong></label><span class="meta">${item.kind === "skill" ? "Skill" : "Agent"}</span><p class="sub">${esc(item.why)}</p>${item.installable === false ? `<p class="sub inline-error">Too large to install here.</p>` : ""}<details class="adv context-row-detail" id="candidate-${esc(item.id)}"><summary>Read instructions and cautions</summary><p class="soft">${esc(item.path)}</p>${item.needs_clone ? `<p class="hint">This saved result keeps a preview. Load text previews to read the pinned files. If the repository has moved, evaluate the link again.</p>` : ""}${this.fileViewer("candidate:" + item.id, this.filePreviews?.["candidate:" + item.id]?.find(f => f.path === "SKILL.md")?.text ?? item.content, item.name)}${this.companionFiles(item.files, "candidate:" + item.id, `/api/projects/${encodeURIComponent(this.p)}/context/evaluation-files?id=${encodeURIComponent(item.id)}`)}${list("Recent work it could help", item.evidence)}${list("Overlaps with", item.overlaps)}${list("Cautions", item.cautions)}</details></li>`).join("")}</ul></div>` : "";
        }).join("")}<div class="actions"><button class="primary" id="context-propose" ${this.linkBusy ? "disabled" : ""}>${this.linkBusy === "propose" ? "Proposing…" : "Propose the ticked ones"}</button></div><p class="hint">Each item becomes its own proposal under Waiting for you. Choose which ones to approve there.</p>`;
    },
    async linkEvaluate() {
      if (this.linkBusy) return;
      const p = this.p, token = this.pageToken;
      this.linkBusy = "evaluate"; this.linkError = null; this.paint();
      try {
        const result = await api(`/api/projects/${encodeURIComponent(p)}/context/evaluate`, { method: "POST", body: { url: this.linkUrl || "" } });
        if (this.pageToken !== token) return;
        this.evaluation = result; this.filePreviews = {}; this.evaluationLoaded = true; this.selected = new Set(result.verdicts.filter(v => v.verdict === "useful" && v.installable !== false).map(v => v.id));
      } catch (e) { if (this.pageToken === token) this.linkError = e.message; }
      if (this.pageToken !== token) return;
      this.linkBusy = null; if (current === this) this.paint(true);
    },
    async linkPropose() {
      if (this.linkBusy) return;
      if (!this.selected.size) { this.linkError = "Tick at least one item to propose."; this.paint(); return; }
      this.linkBusy = "propose"; this.linkError = null; this.paint();
      try {
        const result = await api(`/api/projects/${encodeURIComponent(this.p)}/context/propose`, { method: "POST", body: { ids: [...this.selected] } });
        this.notice = `${result.proposals.length} changes are waiting for your approval.`;
        this.selected.clear();
      } catch (e) { this.linkError = e.message; }
      this.linkBusy = null; await this.refresh(true);
    },
    async linkFetch() {
      this.linkBusy = "fetch"; this.linkError = null; this.linkSkill = null; this.paint();
      try { this.linkSkill = await api("/api/skills/fetch", { method: "POST", body: { url: this.linkUrl || "" } }); } catch (e) { this.linkError = e.message; }
      this.linkBusy = null; this.paint();
    },
    async linkAdd() {
      this.linkBusy = "add"; this.linkError = null; this.paint();
      try { await api(`/api/projects/${encodeURIComponent(this.p)}/context/skill-link`, { method: "POST", body: { url: this.linkSkill.url, commit: this.linkSkill.origin?.commit, sha256: this.linkSkill.files?.find(f => f.path === "SKILL.md")?.sha256 } }); this.linkSkill = null; this.linkUrl = ""; }
      catch (e) { this.linkError = e.message; }
      this.linkBusy = null; await this.refresh(true);
    },
};
