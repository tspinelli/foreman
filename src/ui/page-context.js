import { view, api, esc, patch, section, tnum, tokens, projectName, trail, current, mountDiff, pollWhenVisible } from "./app.js";
import { contextNotes } from "./context-notes.js";

export const context = {
    async load({ p }) {
      clearTimeout(this.timer);
      this.p = p; this.data = null; this.status = null; this.topicProposal = null; this.proposals = []; this.diffs = new Map(); this.picked = new Set(); this.skillTexts = new Map(); this.filePreviews = {}; this.busy = null; this.error = null; this.fetchError = null; this.notice = null;
      this.editor = null; this.expanded = new Set(); this.evaluation = null; this.selected = new Set(); this.evaluationLoaded = false; this.linkUrl = ""; this.linkSkill = null; this.linkError = null; this.linkBusy = null;
      this.pageToken = {};
      document.title = "Context — " + projectName(p);
      view.innerHTML = `<div class="page-head">${trail([`/p/${p}`, projectName(p)])}<h1>Context</h1><p class="lede">Review what this project has learned and choose which changes agents should use.</p></div><div id="context-body" class="stack"><p class="empty">Loading…</p></div>`;
      document.getElementById("context-body").addEventListener("click", (e) => {
        const b = e.target.closest("[data-context-action]"); if (!b) return;
        this.act(b.dataset.contextAction, b.dataset.id, b.dataset.enabled === "true");
      });
      document.getElementById("context-body").addEventListener("change", (e) => {
        const id = e.target.dataset.pickProposal;
        if (!id) return;
        if (e.target.checked) this.picked.add(id); else this.picked.delete(id);
        this.paint();
      });
      document.getElementById("context-body").addEventListener("toggle", async (e) => {
        const d = e.target, name = d.dataset?.skill;
        if (!d.open || !name || this.skillTexts.has(name)) return;
        const p = this.p; this.skillTexts.set(name, "Loading…");
        try { const skill = await api(`/api/projects/${encodeURIComponent(p)}/skills/${encodeURIComponent(name)}`); if (this.p === p) this.skillTexts.set(name, skill.content); }
        catch (ex) { if (this.p === p) this.skillTexts.set(name, ex.message); }
        if (current === this && this.p === p) this.paint();
      }, true);
      await this.refresh();
    },
    async refresh() {
      clearTimeout(this.timer); const p = this.p;
      try {
        const [data, status, proposals] = await Promise.all([api(`/api/projects/${encodeURIComponent(p)}/context`), api(`/api/projects/${encodeURIComponent(p)}/improve`), api(`/api/projects/${encodeURIComponent(p)}/proposals`)]);
        if (current !== this || this.p !== p) return;
        this.data = data; this.status = status; this.proposals = proposals.proposals; this.fetchError = null;
        const open = new Set(this.proposals.filter(p => p.status === "open").map(p => p.id));
        for (const id of this.picked) if (!open.has(id)) this.picked.delete(id);
        if (!this.evaluationLoaded) {
          const { evaluation } = await api(`/api/projects/${encodeURIComponent(p)}/context/evaluate`);
          if (current !== this || this.p !== p) return;
          if (!this.evaluationLoaded) { this.evaluation = evaluation; this.linkUrl ||= evaluation?.url || ""; this.selected = new Set(evaluation?.verdicts.filter(v => v.verdict === "useful" && v.installable !== false).map(v => v.id)); this.evaluationLoaded = true; }
        }
      } catch (e) { if (current !== this || this.p !== p) return; this.fetchError = e.message; }
      this.paint();
      if (this.status?.running || this.proposals.some((p) => p.status === "applying")) this.timer = pollWhenVisible(() => { if (current === this && this.p === p) this.refresh(); }, 3000);
    },
    async act(action, id, enabled) {
      if (this.busy) return;
      if (action === "pick-all") {
        const open = this.proposals.filter(p => p.status === "open");
        this.picked = new Set(this.picked.size === open.length ? [] : open.map(p => p.id));
        this.paint(); return;
      }
      if (action === "expand") { this.expanded.has(id) ? this.expanded.delete(id) : this.expanded.add(id); this.paint(); return; }
      if (action === "edit") {
        const content = id === "managed" ? this.data.rules.managed : id === "whole" ? this.data.rules.whole : id === "shared" ? this.data.shared_rules.content : this.data.agents.find(a => "agent:" + a.id === id)?.content;
        this.editor = { id, content }; this.paint(); document.getElementById("context-edit")?.focus(); return;
      }
      if (action === "cancel-edit") { this.editor = null; this.paint(); return; }
      if (action === "delete-note" && !confirm(`Permanently delete ${id}?`)) return;
      this.busy = action + (id || ""); this.error = null; this.notice = null; this.paint();
      const p = encodeURIComponent(this.p);
      try {
        if (action === "save-edit") {
          const { id, content } = this.editor;
          await api(id === "managed" ? `/api/projects/${p}` : id === "whole" ? `/api/projects/${p}/context/rules-file` : id === "shared" ? `/api/projects/${p}/context/shared-rules-file` : `/api/projects/${p}/context/agents/${encodeURIComponent(id.slice(6))}`, { method: "PUT", body: id === "managed" ? { rules: content } : { content } });
          this.editor = null; this.notice = id === "managed" ? "Your rules are saved. Agents will use them on their next run." : "Your file edit is waiting for approval under Waiting for you.";
        } else if (action === "approve-selected") {
          const { proposals, left_open } = await api(`/api/projects/${p}/proposals/approve`, { method: "POST", body: { ids: [...this.picked] } });
          this.picked.clear();
          this.notice = `Approved ${proposals.length} ${proposals.length === 1 ? "change" : "changes"}.`;
          if (proposals.some(p => p.task)) this.notice += " The selected repository file changes will land in one task.";
          if (left_open.length) this.notice += ` These change the same file as another approved change and are still waiting: ${left_open.join(", ")}. Review them after the first change lands.`;
        } else if (action === "restore-note" || action === "delete-note") {
          await api(`/api/projects/${p}/context/retired-note`, { method: "POST", body: { file: id, action: action === "restore-note" ? "restore" : "delete" } });
          this.notice = action === "restore-note" ? "The note can appear in prompts again." : "The note was deleted.";
        } else if (action === "preview-topic-notes") {
          this.topicProposal = (await api(`/api/projects/${p}/context/topic-notes`)).proposal;
        } else if (action === "approve-topic-notes") {
          await api(`/api/projects/${p}/context/topic-notes`, { method: "POST", body: { token: this.topicProposal.token } });
          this.topicProposal = null;
          this.notice = "Topic notes saved. The original task notes remain searchable.";
        } else if (action === "rules-review") {
          const result = await api("/api/context/rules-review", { method: "POST", body: { project: this.p } });
          this.notice = `${result.proposals.length} rules changes waiting for approval. ${result.dropped} invalid proposals dropped.`;
        } else if (action === "review") {
          await api(`/api/projects/${p}/improve`, { method: "POST", body: {} });
          this.notice = "Review requested. It will start as soon as a worker is free.";
        } else if (action === "enabled") {
          await api(`/api/projects/${p}/skills/${encodeURIComponent(id)}/enabled`, { method: "POST", body: { enabled } });
          this.notice = `${id} is now ${enabled ? "on" : "off"} for this project.`;
        } else {
          const { proposal } = await api(`/api/proposals/${encodeURIComponent(id)}/${action}`, { method: "POST", body: {} });
          this.notice = action === "reject" ? "Rejected. This change will not be applied." : proposal.status === "applying" ? "Approved. The file change will merge and push through the usual task landing steps." : proposal.kind === "context-list-off" ? "Approved. Future prompts leave out this list. The notes are still available in Foreman." : proposal.kind === "shared-rules-file" ? "Approved. Shared rules are saved in place; any workspace commit stays local." : "Approved. The shared skill change is saved.";
        }
      } catch (e) { this.error = e.message; }
      this.busy = null; await this.refresh();
    },
    paint() {
      const el = document.getElementById("context-body"); if (!el) return;
      if (!this.data || !this.status) { patch(el, `<p class="${this.fetchError ? "inline-error" : "empty"}" role="status">${esc(this.fetchError || "Loading…")}</p>`); return; }
      const { rules, shared_rules, receives = [], rules_review, skills, agents = [], scorecard, other_skills = [], other_runs = 0 } = this.data, s = this.status, next = s.next_automatic;
      const date = (iso) => new Date(iso).toLocaleString();
      const active = s.running ? (s.last_started && (!s.last_finished || s.last_started > s.last_finished) ? "Reviewing this project's notes, rules, agents and skills now." : "Review requested. It will start as soon as a worker is free.") : "";
      const last = s.last_finished ? `Last review finished ${date(s.last_finished)}. ${s.last_result || "No result was recorded."}` : s.last_result || "This project has not had a review yet.";
      const due = next.due ? "The next automatic review is due now." : `The next automatic review is due ${date(next.at)} or after ${next.tasks_remaining} more finished ${next.tasks_remaining === 1 ? "task" : "tasks"}, whichever comes first.`;
      const review = `<div class="card prose"><p role="status">${esc(active || last)}</p>${active ? `<p>${esc(last)}</p>` : ""}<p class="soft">${esc(due)}</p><div class="actions"><button class="primary" data-context-action="review" ${this.busy || s.running ? "disabled" : ""}>Review this project now</button></div><p class="hint">Reviews notes, rules, agents and skills. Notes can be updated now. Repository file changes wait for your approval.</p></div>
        <div class="card prose"><h3>Rules across projects</h3><p class="hint">Uses one read-only agent run to suggest clearer shared and project rules. Each change waits for your approval.</p><div class="actions"><button data-context-action="rules-review" ${this.busy || !shared_rules ? "disabled" : ""}>${this.busy === "rules-review" ? "Reviewing rules using one agent run…" : "Ask an agent to tidy rules across projects"}</button></div>${!shared_rules ? `<p class="hint">Choose a shared rules file in Project settings first.</p>` : ""}${rules_review ? `<p>Last rules review: ${esc(date(rules_review.date))}. ${esc(rules_review.proposed)} changes proposed. ${esc(rules_review.dropped)} invalid proposals dropped.</p><p>${esc(rules_review.notes)}</p>` : ""}</div>`;
      const open = this.proposals.filter((p) => p.status === "open"), applying = this.proposals.filter((p) => p.status === "applying");
      const bulk = open.length > 1 ? `<div class="actions"><button class="primary" data-context-action="approve-selected" ${this.busy || !this.picked.size ? "disabled" : ""}>Approve selected (${this.picked.size})</button><button class="quiet" data-context-action="pick-all" data-keep="pick-all" ${this.busy ? "disabled" : ""}>${this.picked.size === open.length ? "Clear selection" : "Select all"}</button></div><p class="hint">Tick the changes you want, then choose Approve selected. Ticked rule suggestions for the same file are combined into one change. Selected repository file changes are combined into one commit and merged once. Shared rules and shared skills are saved in place. Changes you leave unticked stay here.</p>` : "";
      const resolved = this.proposals.filter(p => p.status === "closed" && p.resolution);
      const history = resolved.length ? `<details class="adv"><summary>Previous proposal outcomes</summary><ul class="rows">${resolved.map(p => `<li><strong>${esc(p.title)}</strong><span class="sub">${esc(p.resolution)} ${p.task ? `<a href="/t/${esc(p.task)}">Open the original task</a>` : ""}</span></li>`).join("")}</ul></details>` : "";
      const waiting = `<p class="hint">Approve to apply a change. Reject to leave it out. Shared rules are saved in place with a local commit when the folder is a git repository. Context list changes take effect in prompts immediately. Other repository changes use the usual task landing steps.</p>${bulk}${open.length ? `<div class="stack">${open.map((p) => `<div class="card prose tone-card tone-wait"><h3>${esc(p.title)}</h3><p>${esc(p.why)}</p>${p.resolution ? `<p class="hint">${esc(p.resolution)}</p>` : ""}${p.evidence?.length ? `<ul>${p.evidence.map(e => `<li>${esc(e)}</li>`).join("")}</ul>` : ""}${p.kind === "context-list-off" ? "" : `<p>File: <code>${esc(p.path)}</code></p>`}${this.companionFiles(p.files, "proposal:" + p.id, `/api/proposals/${encodeURIComponent(p.id)}/files`)}${p.cautions?.length ? `<p><strong>Cautions</strong></p><ul>${p.cautions.map(c => `<li>${esc(c)}</li>`).join("")}</ul>` : ""}${p.kind === "context-list-off" ? "" : `<details class="adv" id="proposal-diff-${esc(p.id)}"><summary>Read the proposed edits</summary><p class="hint">Green lines are added, red lines are removed.</p>${p.kind.startsWith("rule-") ? '<p class="hint">This change merges into your current rules when it lands, keeping other approved rules.</p>' : ""}${p.before == null ? '<p class="hint">This file does not exist yet.</p>' : ""}${p.after == null ? `<p class="hint">${p.kind === "skill-promote" ? "Copy this skill to shared skills. Keep the project file." : "Remove this file."}</p>` : ""}<div data-proposal-diff="${esc(p.id)}" data-diff-host></div></details>`}${p.kind.startsWith("rule-") && rules.claude_warning ? '<p class="hint">Approving also adds the line @AGENTS.md to the end of CLAUDE.md so Claude reads these rules. The rest of CLAUDE.md is kept as it is.</p>' : ""}<div class="actions">${open.length > 1 ? `<label class="pick"><input type="checkbox" data-pick-proposal="${esc(p.id)}" data-keep="pick-${esc(p.id)}" ${this.picked.has(p.id) ? "checked" : ""} ${this.busy ? "disabled" : ""}> Include in “Approve selected”</label>` : ""}<button class="primary" data-context-action="approve" data-id="${esc(p.id)}" ${this.busy ? "disabled" : ""}>${p.refresh_of ? "Approve refreshed edit" : "Approve"}</button><button data-context-action="reject" data-id="${esc(p.id)}" ${this.busy ? "disabled" : ""}>Reject</button></div></div>`).join("")}</div>` : `<p class="empty">Suggested changes appear here after a project review; request one below.</p>`}${applying.length ? `<ul class="rows">${applying.map((p) => `<li><strong>${esc(p.title)}</strong><span class="sub">Approved. <a href="/t/${esc(p.task)}">${tnum(p.task)}Follow the file change</a> to see its progress or any problem landing it.</span></li>`).join("")}</ul>` : ""}${history}`;
      const ruleBlock = `<div class="stack"><div class="card prose"><h3>What prompts can include</h3><ul class="rows">${receives.map(r => `<li><strong>${esc(r.label)}</strong><span class="sub"><code>${esc(r.path || "Turned off")}</code></span><span class="sub">${esc(r.lines)} lines, about ${Math.round(r.bytes / 4).toLocaleString()} tokens now${r.avg_bytes_30d == null ? "" : `, about ${Math.round(r.avg_bytes_30d / 4).toLocaleString()} tokens per run over the last 30 days`}</span><span class="sub">${esc(r.note)}</span></li>`).join("")}</ul>${receives.every(r => r.avg_bytes_30d == null) ? '<p class="hint">No runs recorded yet. Sizes appear after the next task runs.</p>' : ""}<details class="adv"><summary>See which repository rules are included</summary><ul class="rows">${(this.data.rule_files || []).map(f => `<li><span class="sub"><code>${esc(f.path)}</code></span><span class="sub">${esc(f.note)}</span></li>`).join("")}</ul></details><details class="adv"><summary>Preview frequently opened notes</summary><div class="source-text">${esc(this.data.notesIndex || "No frequently opened notes to preview yet. Planning and coding can still receive notes matched to the task.")}</div></details><p class="hint">Hand-off files are never given to Foreman’s agents and must not be read or followed.</p></div>
        <div class="card prose"><h3>Shared rules</h3>${shared_rules ? `<p><code>${esc(shared_rules.path)}</code></p><p>${esc(shared_rules.lines)} lines. Used by ${shared_rules.projects.map(p => esc(p.name)).join(", ")}.</p>${this.fileEditor("shared", shared_rules.content, "Shared rules")}<p class="hint">Approval writes this file in place and commits only this file in its workspace repository, without pushing; outside git it just saves the file.</p>` : `<p class="hint">No shared rules are loaded. Choose a file or use the detected workspace file in <a href="/p/${esc(this.p)}/settings">Project settings</a>.</p>`}</div>
        <div class="card prose"><h3>Your rules</h3><p class="hint">These are saved in Foreman and included in agents' instructions. Edits save at once, as they do in Project settings.</p>${this.fileEditor("managed", rules.managed, "Your rules")}</div>
        <div class="card prose"><h3>The whole file agents read</h3><p>File: <code>${esc(rules.path)}</code> on the base branch. ${esc(rules.whole_lines)} lines.</p>${rules.over_budget ? `<p class="hint">This file has ${esc(rules.whole_lines)} lines. Aim for 150 or fewer so agents can find the rules that matter.</p>` : ""}${rules.read_error ? `<p class="inline-error">${esc(rules.read_error)}</p>` : ""}${rules.claude_warning ? `<p class="hint">${esc(rules.claude_warning)}</p>` : ""}<p class="hint">Saving an edit creates a proposal under Waiting for you; it lands through the usual task steps after approval. Keep Foreman's managed markers unchanged.</p>${this.fileEditor("whole", rules.whole, "The whole rules file", Boolean(rules.read_error))}</div></div>`;
      const agentList = `<p class="hint">Agent files describe helpers for part of a job. Foreman's current launch settings do not enable delegation; both agents can read the files when relevant.</p>${agents.length ? `<div class="stack">${agents.map(agent => `<div class="card prose"><h3>${esc(agent.name)}</h3><p>${esc(agent.description)}</p><p class="soft"><code>${esc(agent.path)}</code></p><p class="soft">${esc(agent.lines)} lines</p><details id="context-agent-${esc(agent.id)}"><summary>Read or edit this agent</summary><p class="hint">Saving creates a proposal for your approval.</p>${this.fileEditor("agent:" + agent.id, agent.content, agent.name)}</details></div>`).join("")}</div>` : `<p class="empty">No agent files on the base branch.</p>`}`;
      const otherSkills = other_skills.length ? `<div class="card prose"><h3>Other skills agents opened</h3><p class="hint">These are installed on this Mac outside the project (for example in ~/.agents/skills), so Foreman does not manage them. Counts cover the last ${esc(other_runs)} task runs.</p><ul>${other_skills.map((o) => `<li><strong>${esc(o.name)}</strong>: opened in ${esc(o.used)} ${o.used === 1 ? "run" : "runs"}, last on ${esc(date(o.last_used))}</li>`).join("")}</ul></div>` : "";
      const skillList = skills.length ? `<p class="hint">Counts cover the last 100 completed task runs, including task conversations.</p><div class="stack">${skills.map((skill) => `<div class="card prose"><h3>${esc(skill.name)}</h3><p>${esc(skill.description || "No description yet.")}</p><div class="meta-line soft"><span>${skill.scope === "shared" ? "Shared skill" : "Project skill"}</span><span>Opened in ${esc(skill.used)} of the last ${esc(skill.recent_runs)} runs</span>${skill.last_used ? `<span>Last opened ${esc(date(skill.last_used))}</span>` : ""}</div>${skill.history_pending ? `<p class="hint">Reading older run history in the background. Counts may increase shortly.</p>` : !skill.last_used && skill.runs_since_added >= 10 ? `<p class="hint">Agents have not opened this. Its description may not match the work, or it may not be needed.</p>` : ""}${skill.problems.length ? `<p>To make this skill easier for agents to use:</p><ul>${skill.problems.map((problem) => `<li>${esc(problem)}</li>`).join("")}</ul>` : `<p class="hint">No quality problems found.</p>`}<div class="actions"><button role="switch" aria-checked="${skill.enabled}" aria-label="Use ${esc(skill.name)} in this project" data-context-action="enabled" data-id="${esc(skill.name)}" data-enabled="${!skill.enabled}" ${this.busy ? "disabled" : ""}>${skill.enabled ? "On — turn off" : "Off — turn on"}</button></div><details id="context-skill-${esc(skill.name)}" data-skill="${esc(skill.name)}"><summary>Read this skill</summary>${this.fileViewer("skill:" + skill.name, this.skillTexts.get(skill.name) ?? "Loading…", skill.name)}</details></div>`).join("")}</div>` : `<p class="empty">Skills appear here when you add one from a link below or to the project repository.</p>`;
      const table = scorecard.length ? `<div class="table-wrap"><table><thead><tr><th>Week starting</th><th class="num">Finished tasks</th><th class="num">Tokens per task, median</th><th class="num">Retries per task</th><th class="num">Sent back</th><th class="num">Got stuck</th></tr></thead><tbody>${scorecard.map((w) => `<tr><td>${esc(w.week)}</td><td class="num">${esc(w.tasks)}</td><td class="num">${tokens(w.tokens_per_task)}</td><td class="num">${esc(w.retries_per_task.toFixed(1))}</td><td class="num">${Math.round(w.sent_back * 100)}%</td><td class="num">${Math.round(w.stuck * 100)}%</td></tr>`).join("")}</tbody></table></div><p class="hint">Weeks start on Monday in UTC. Each row follows tasks created that week. Tokens and retries use finished tasks. Percentages use all tasks in that week.</p>` : `<p class="empty">The scorecard will appear after this project has tasks.</p>`;
      patch(el, `${this.error || this.fetchError ? `<p class="inline-error" role="alert">${esc(this.error || this.fetchError)}</p>` : ""}${this.notice ? `<p class="ok-line" role="status">${esc(this.notice)}</p>` : ""}${section("Waiting for you", open.length, waiting, "section-group")}${section("Review now", null, review)}${section("Notes", null, contextNotes(this.data, this.topicProposal, this.busy, esc))}${section("Rules agents read", null, ruleBlock)}${section("Agents", agents.length, agentList, "section-group")}${section("Skills", skills.length, skillList + otherSkills, "section-group")}${section("Find skills or agents from a link", null, this.linkBox())}${section("Scorecard", null, table)}`);
      el.querySelectorAll("[data-proposal-diff]").forEach(slot => {
        const id = slot.dataset.proposalDiff;
        const existing = this.diffs.get(id);
        if (existing) { if (slot !== existing) slot.replaceWith(existing); return; }
        const p = open.find(proposal => proposal.id === id);
        mountDiff(slot, { name: p.path, before: p.before, after: p.kind === "skill-promote" ? p.before : p.after });
        this.diffs.set(id, slot);
      });
      const lu = document.getElementById("sk-url"); if (lu) lu.oninput = () => { this.linkUrl = lu.value; };
      const edit = document.getElementById("context-edit"); if (edit) edit.oninput = () => { this.editor.content = edit.value; };
      el.querySelectorAll("[data-candidate]").forEach(box => { box.onchange = () => { box.checked ? this.selected.add(box.dataset.candidate) : this.selected.delete(box.dataset.candidate); }; });
      el.querySelectorAll("[data-file-previews]").forEach(button => { button.onclick = async () => {
        button.disabled = true; const token = this.pageToken;
        try { const { files } = await api(button.dataset.url); if (this.pageToken !== token) return; this.filePreviews ||= {}; this.filePreviews[button.dataset.filePreviews] = files; }
        catch (e) { if (this.pageToken === token) this.error = e.message; }
        if (current === this && this.pageToken === token) this.paint();
      }; });
      const evaluate = document.getElementById("context-evaluate"); if (evaluate) evaluate.onclick = () => this.linkEvaluate();
      const propose = document.getElementById("context-propose"); if (propose) propose.onclick = () => this.linkPropose();
      const lf = document.getElementById("sk-fetch"); if (lf) lf.onclick = () => this.linkFetch();
      const la = document.getElementById("sk-add"); if (la) la.onclick = () => this.linkAdd();
      const ld = document.getElementById("sk-drop"); if (ld) ld.onclick = () => { this.linkSkill = null; this.linkError = null; this.paint(); };
    },
    companionFiles(files, key, url) {
      if (!files?.length) return "";
      const shown = this.filePreviews?.[key] || files, companions = shown.filter(f => f.path !== "SKILL.md");
      return `<p><strong>Companion files</strong></p>${companions.length ? `<ul>${companions.map(f => `<li><code>${esc(f.path)}</code>, ${esc(f.bytes)} bytes${f.can_run || f.mode === 493 ? ", can run" : ""}${f.skipped ? `. ${esc(f.skipped)}` : ""}${typeof f.text === "string" ? `<details id="companion-${esc(key + ":" + f.path)}"><summary>Read text</summary><pre class="context-file" tabindex="0"><code>${esc(f.text)}</code></pre></details>` : ""}</li>`).join("")}</ul>` : `<p class="hint">No companion files.</p>`}${url && !this.filePreviews?.[key] && shown.some(f => !f.skipped && typeof f.text !== "string") ? `<button type="button" data-file-previews="${esc(key)}" data-url="${esc(url)}">Load text previews</button>` : ""}`;
    },
    fileViewer(id, content, label) {
      const expanded = this.expanded.has(id), target = "context-file-" + id;
      return `<div class="actions"><button type="button" data-context-action="expand" data-keep="expand-${esc(id)}" data-id="${esc(id)}" aria-expanded="${expanded}" aria-controls="${esc(target)}">${expanded ? "Collapse" : "Expand"}</button></div><pre id="${esc(target)}" class="context-file ${expanded ? "expanded" : ""}" tabindex="0" role="region" aria-label="${esc(label)}"><code>${esc(content || "No text yet.")}</code></pre>`;
    },
    fileEditor(id, content, label, disabled = false) {
      if (this.editor?.id === id) return `<div class="form"><label for="context-edit">${esc(label)}</label><textarea id="context-edit" class="code context-edit" data-keep="context-edit">${esc(this.editor.content)}</textarea><div class="actions"><button class="primary" data-context-action="save-edit" ${this.busy ? "disabled" : ""}>${this.busy ? "Saving…" : "Save"}</button><button data-context-action="cancel-edit" ${this.busy ? "disabled" : ""}>Cancel</button></div></div>`;
      return `${this.fileViewer(id, content, label)}<div class="actions"><button data-context-action="edit" data-id="${esc(id)}" ${this.busy || this.editor || disabled ? "disabled" : ""}>Edit</button></div>`;
    },
    // Fetched text is saved as a proposal, never installed by this view.
    linkBox() {
      const k = this.linkSkill;
      return `<div class="stack"><div class="card form"><div><label for="sk-url">Git repository, folder, skill or agent link</label>
        <div class="field-row"><input id="sk-url" class="path" type="text" data-keep="sk-url" value="${esc(this.linkUrl || "")}" placeholder="https://github.com/owner/repo"><button type="button" class="primary" id="context-evaluate" ${this.linkBusy ? "disabled" : ""}>${this.linkBusy === "evaluate" ? "Evaluating…" : "Evaluate"}</button></div>
        <p class="hint" role="status">${this.linkBusy === "evaluate" ? "Reading the link and comparing it with recent work. This uses one agent run." : "Uses this Mac’s git sign-in for private repositories. Compare files with recent work using one agent run. Nothing is installed until you approve a proposal."}</p></div>
        ${this.linkError ? `<p class="inline-error" role="alert">${esc(this.linkError)}</p>` : ""}
        <details id="context-without-evaluation"><summary>Add without evaluating</summary><p class="hint">For one skill: paste its folder or SKILL.md link above, then fetch it to read before proposing it.</p><button type="button" id="sk-fetch" ${this.linkBusy ? "disabled" : ""}>${this.linkBusy === "fetch" ? "Fetching…" : "Fetch a single skill"}</button>
        ${k ? `<div><p><strong>${esc(k.name)}</strong> <span class="soft">from ${esc(k.source)}</span></p>
          <div class="prose">${this.fileViewer("single-skill", k.content, k.name)}</div>
          ${this.companionFiles(k.files, "single-skill")}${k.installable === false ? `<p class="inline-error">Too large to install here.</p>` : ""}${k.cautions?.length ? `<ul>${k.cautions.map(c => `<li>${esc(c)}</li>`).join("")}</ul>` : ""}${k.skipped?.length ? `<p class="hint">${esc(k.skipped.join("\n"))}</p>` : ""}
          <div class="actions"><button type="button" class="primary" id="sk-add" ${this.linkBusy || k.installable === false ? "disabled" : ""}>${this.linkBusy === "add" ? "Adding…" : "Add it to the changes waiting for you"}</button><button type="button" class="quiet" id="sk-drop">Discard</button></div>
          <p class="hint">It then appears under Waiting for you. Approve there to put it in this project's repository; Reject to drop it.</p></div>` : ""}</details></div>${this.evaluationBox()}</div>`;
    },
    evaluationBox() {
      const evaluation = this.evaluation; if (!evaluation) return "";
      const list = (label, items) => items?.length ? `<p><strong>${esc(label)}</strong></p><ul>${items.map(item => `<li>${esc(item)}</li>`).join("")}</ul>` : "";
      return `<div class="card prose"><h3>Saved evaluation</h3><p>${esc(evaluation.url)}</p><p class="soft">${esc(new Date(evaluation.date).toLocaleString())}</p>${evaluation.notes ? `<p>${esc(evaluation.notes)}</p>` : ""}<p class="hint">Showing the saved result uses no agent run. Skills and agents are instructions; read their cautions before proposing them.</p>${list("Skipped while reading the link", evaluation.skipped)}</div>
        ${[["useful", "Useful"], ["maybe", "Maybe"], ["skip", "Not needed"]].map(([verdict, label]) => {
          const items = evaluation.verdicts.filter(v => v.verdict === verdict);
          return items.length ? `<div class="stack"><h3>${label}</h3>${items.map(item => `<div class="card prose tone-card tone-${verdict === "useful" ? "good" : verdict === "maybe" ? "wait" : "quiet"}"><label class="dv-check"><input type="checkbox" data-candidate="${esc(item.id)}" ${item.installable === false ? "disabled" : ""} ${this.selected.has(item.id) ? "checked" : ""}> <strong>${esc(item.name)}</strong></label><p class="soft">${item.kind === "skill" ? "Skill" : "Agent"}</p><p>${esc(item.why)}</p>${item.installable === false ? `<p class="inline-error">Too large to install here.</p>` : ""}${this.companionFiles(item.files, "candidate:" + item.id, `/api/projects/${encodeURIComponent(this.p)}/context/evaluation-files?id=${encodeURIComponent(item.id)}`)}${list("Recent work it could help", item.evidence)}${list("Overlaps with", item.overlaps)}${list("Cautions", item.cautions)}<details id="candidate-${esc(item.id)}"><summary>${item.needs_clone && !this.filePreviews?.["candidate:" + item.id] ? "Read instruction preview" : "Read the full file"}</summary><p class="soft">${esc(item.path)}</p>${item.needs_clone ? `<p class="hint">This saved result keeps a preview. Load text previews to read the pinned files; a moved repository needs re-evaluation.</p>` : ""}${this.fileViewer("candidate:" + item.id, this.filePreviews?.["candidate:" + item.id]?.find(f => f.path === "SKILL.md")?.text ?? item.content, item.name)}</details></div>`).join("")}</div>` : "";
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
      this.linkBusy = null; if (current === this) this.paint();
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
      this.linkBusy = null; await this.refresh();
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
      this.linkBusy = null; await this.refresh();
    },
};
