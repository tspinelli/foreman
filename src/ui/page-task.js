import { checkInstructions, ownerTurn } from "./action-area.js";
import { readChatStorage, bind, store, current, resetConsolePoll, view, chatFocused, markSeen, rememberDependencies, patch, remember, stateClass, stateWord, featuresModule, mergeReviewModule, researchModule, insightsModule, LIVE, fallbackText, trail, go, pdot, projectName, statusSentence, actionsFor, actionsHtml, backlogControls, agentNote, tnum, reviewFindings, buildErrors, tryHtml, showUndo, loadOverview, refreshAll, updatePinHeight, openChat, seenOpenChats, reportHtml, gateLogHtml, gateReviewHtml, loadingLine, mountDiff } from "./app.js";
import { taskRequirements } from "./task-requirements.js";
import { taskWaiting, bindTaskWaiting } from "./page-task-waiting.js";
import { snoozed } from "./needs-row.js";
import { speedHtml } from "./page-check-speed.js";
import { wouldBlockHtml, bindVerdicts } from "./page-check-verdicts.js";
import { imagePreview } from "./ui-helpers.js";
import { pageCheckComparison } from "./page-check-compare.js";
import { planFindings } from "./page-plan-approval.js";
import { lowRiskTask } from "./low-risk.js";
import { checkList, taskTop, stageRail, bindStageRail, unverifiedNote } from "./stage-rail.js";
import { acceptRows, launchCheckCard, changeActionsBelowDiff, landingPriorityControl, mountSinceAccepted, sinceAcceptedCard } from "./page-task-changes.js";
import { featureFinishHtml, bindFeatureFinish } from "./page-feature-finish.js";
import { taskStop } from "./page-task-stop.js";
import { suggestionList } from "./suggested-tasks.js";
import { esc, api, clock, friendlyTime, cacheUsage, section, tokens, md, folderPath, jiraDoneHint } from "./view-helpers.js";
import { readTaskDecisions, taskDecisions } from "./decisions.js";

function reviewDetail(detail, records, data = {}) {
  const outcome = detail.match(/^(No blocking findings\.|\d+ blocking findings?:)/)?.[0] ?? "";
  const record = outcome && records.findLast(record => {
    const message = record.findings.length
      ? outcome + " " + record.findings.map(item => item.text).join("; ")
      : ["No blocking findings.", ...record.notes].join(" ");
    return detail === message || detail.startsWith(message + " Reviewed by ");
  });
  const findings = data.findings?.length ? data.findings : record?.findings;
  const notes = record?.notes ?? data.notes ?? [];
  const device = note => (typeof note === "string" ? note : note.text).startsWith("Needs a device check: ");
  const groups = [["Blocking findings", findings], ["Follow-up notes", notes.filter(note => !device(note))],
    ["Device checks", notes.filter(device)]].map(([heading, items]) =>
    items?.length ? `<h4>${heading}</h4><ul>${items.map(item => `<li>
      ${item.priority ? `<strong>${esc(item.priority)}</strong> ` : ""}${item.file ? `<code>${esc(item.file)}</code>` : ""}
      ${md((typeof item === "string" ? item : item.text).replace(/^Needs a device check: /, ""))}</li>`).join("")}</ul>` : "").join("");
  let remaining = detail.slice(outcome.length).trim();
  const listed = record ? (record.findings.length ? record.findings : record.notes) : [...(findings ?? []), ...notes];
  for (const item of listed) {
    const text = typeof item === "string" ? item : item.text;
    if (remaining.startsWith(text)) remaining = remaining.slice(text.length).replace(/^; /, "").trimStart();
  }
  const paragraphs = remaining.split(/\s+(?=Reviewed by )/);
  return { outcome, body: groups + paragraphs.map(part => md(part.startsWith("Reviewed by ") ? part
    : part.replace(/; (?=\[P[123]\] )| (?=W-[0-9a-f]{6} |Needs a device check:)|(?<=[.!?]) (?=[A-Z])/g, "\n\n"))).join("") };
}

function reviewHistoryEvent(event, reviews = []) {
  const { gate, status } = event.data ?? {};
  if (event.type !== "gate-finished" || !["review", "security"].includes(gate) || !["passed", "failed"].includes(status)) return "";
  const label = gate === "review" ? "Adversarial review" : "Security review";
  const prefix = label + " " + status;
  const detail = event.text.startsWith(prefix + ": ") ? event.text.slice(prefix.length + 2) : event.text;
  const { outcome, body } = reviewDetail(detail, reviews.filter(record => record.gate === gate && record.at <= event.t), event.data);
  const summary = prefix + (outcome ? ": " + outcome.replace(/[:.]$/, "") : "");
  return body ? `<details class="adv review-history"><summary>${esc(summary)}</summary>${body}</details>`
    : `<p>${esc(summary)}</p>`;
}

function gateDetail(gate, reviews) {
  const detail = gate.detail || "";
  const review = ["review", "security"].includes(gate.key) && detail
    ? reviewDetail(detail, reviews.filter(record => record.gate === gate.key && (!gate.commit || record.commit === gate.commit))) : null;
  if (review?.outcome) return md(review.outcome.replace(/:$/, ".")) + (review.body
    ? `<details id="gate-${esc(gate.key)}" class="adv review-history"><summary>Show details</summary>${review.body}</details>` : "");
  return detail.length > 220 ? `<details id="gate-${esc(gate.key)}" class="adv"><summary>Show details</summary>${md(detail)}</details>` : md(detail);
}

function reviewNotes(groups = {}) {
  const rows = notes => `<ul class="rows">${notes.map(note => `<li><div class="prose">${md(note.text.replace(/\bW-[0-9a-f]{6}\b\s*/gi, ""))}</div>
    ${note.file ? `<span class="sub"><code>${esc(note.file)}</code></span>` : ""}</li>`).join("")}</ul>`;
  const lists = [["review", "Review notes"], ["security", "Security review notes"]].map(([gate, label]) => {
    const notes = groups[gate] ?? [];
    if (!notes.length) return "";
    const more = notes.length - 3;
    return `<h3>${label}</h3>${rows(notes.slice(0, 3))}${more > 0
      ? `<details class="adv" id="${gate}-overview-notes"><summary>${more} more ${more === 1 ? "note" : "notes"}</summary>${rows(notes.slice(3))}</details>` : ""}`;
  }).join("");
  return lists && `<div class="card review-notes">${lists}<p class="hint">These notes do not block landing. Read them in case one points to a fault.</p></div>`;
}

function landingPosition({ place, behind }) {
  const suffix = { one: "st", two: "nd", few: "rd", other: "th" }[new Intl.PluralRules("en", { type: "ordinal" }).select(place)];
  return `<p class="hint" role="status">Waiting to land: ${place}${suffix} in line${behind ? " behind " + esc(behind) : ""}.</p>`;
}

function taskLinks(t) {
  return (t.after?.length ? `<p>Starts after: ${esc(t.after.join(", "))}</p>` : "") + [...new Set([...(t.links || []), ...(t.suggestion_links || [])])].map(link => `<p><a href="${/^[a-z0-9]+-\d{4}$/.test(link) ? "/t/" + esc(link) : esc(link)}" target="_blank" rel="noopener noreferrer">${esc(link)}</a></p>`).join("");
}
function taskEditor(t) {
  const full = t.state === "inbox";
  const suggest = t.title.length > 70 && readChatStorage("foreman-keep-title-" + t.id, "") !== t.title;
  return `<details class="adv" id="task-edit" data-mode="${full ? "full" : "title"}"><summary>${full ? "Edit task" : "Rename task"}</summary><form class="form" id="task-edit-form">
    <label for="edit-title">Title</label><input id="edit-title" data-keep="edit-title" value="${esc(t.title)}" required maxlength="140">
    <p class="hint">Edit the title and choose Save to rename this task.</p>
    ${suggest ? '<div id="short-title"><p class="hint">This title is long. You can review a shorter version before saving.</p><button type="button" class="quiet" data-suggest>Suggest a shorter title</button><p aria-live="polite" hidden></p><p class="inline-error" role="alert" data-title-error hidden></p><button type="button" class="quiet" data-use hidden>Use this title</button><button type="button" class="quiet" data-keep-title hidden>Keep current</button></div>' : ""}
    ${full ? `<label for="edit-request">Details</label><textarea id="edit-request" data-keep="edit-request" rows="4">${esc(t.request)}</textarea>
    <label for="edit-links">Links</label><textarea id="edit-links" data-keep="edit-links" rows="3">${esc((t.links || []).join("\n"))}</textarea><p class="hint">One website link or task ID per line, up to 20.</p>` : ""}
    ${full ? `<label for="edit-images">Add images</label><input id="edit-images" data-keep="edit-images" type="file" accept="image/*" multiple>` : ""}
    <button class="primary">Save</button><p class="inline-error" role="alert" id="edit-error"></p>
  </form></details>`;
}
function reviewRisk(t) {
  const risk = t.review_risk;
  const floor = t.review_risk_min;
  const canRaise = !t.kind && ["inbox", "plan-ready", "queued", "stuck"].includes(t.state) &&
    floor !== "high" && risk?.level !== "high";
  if (!risk && !floor && !canRaise) return "";
  const label = risk ? risk.level[0].toUpperCase() + risk.level.slice(1) : "Set after coding";
  const steps = risk?.level === "low" ? "Foreman runs at most one review pass."
    : risk?.level === "normal" ? "If a review issue stays open after a fix, Foreman may ask you what to do."
    : risk?.level === "high" ? "Foreman runs all review steps, including a security review."
    : "Foreman checks the changes after coding.";
  return `<details class="adv" id="task-risk"><summary>Review risk (${label})</summary>
    <p class="hint">${steps}</p>
    ${floor ? `<p class="hint">You set the minimum to ${esc(floor)}.</p>` : ""}
    ${canRaise ? `<details class="adv"><summary>Raise review risk</summary><form class="form" id="review-risk-form">
      <label for="review-risk-level">Minimum review risk</label>
      <select id="review-risk-level">${floor !== "normal" && risk?.level !== "normal" ? '<option value="normal">Normal</option>' : ""}<option value="high">High</option></select>
      <p class="hint">Choose High to require a security review as well. Foreman applies the new minimum the next time it checks this task.</p>
      <button class="quiet">Raise risk</button><p class="inline-error" role="alert"></p>
    </form></details>` : ""}
  </details>`;
}
function pageCheck(t) {
  const check = t.page_check;
  if (!check) return "";
  return `<details class="adv" id="page-check"><summary>Page check${check.unchecked.length ? ` (${check.unchecked.length} still to check)` : ""}</summary>
    ${pageCheckComparison(t)}
    ${speedHtml(t)}
    ${wouldBlockHtml(t)}
    ${check.notes.map(note => `<p class="hint">${esc(note)}</p>`).join("")}
    ${check.unchecked.length ? `<p class="hint">Pages still to check in Try it: ${esc(check.unchecked.join(", "))}.</p>` : ""}
  </details>`;
}
function wireTaskEditor(t, refresh) {
  const riskForm = document.getElementById("review-risk-form");
  if (riskForm) riskForm.onsubmit = async event => {
    event.preventDefault();
    const button = riskForm.querySelector("button");
    button.disabled = true;
    try {
      await api(`/api/tasks/${encodeURIComponent(t.id)}`, { method: "PUT", body: { review_risk_min: riskForm.querySelector("select").value } });
      await refresh();
    } catch (error) {
      riskForm.querySelector('[role="alert"]').textContent = error.message;
      button.disabled = false;
    }
  };
  const editor = document.getElementById("task-edit-form");
  if (editor && !editor.dataset.wired) {
    editor.dataset.wired = "true";
    const short = editor.querySelector("#short-title");
    if (short) short.onclick = async e => {
      const button = e.target.closest("button");
      if (!button) return;
      const preview = short.querySelector("p[aria-live]");
      const errorLine = short.querySelector("[data-title-error]");
      errorLine.hidden = true;
      errorLine.textContent = "";
      button.disabled = true;
      try {
        if (button.hasAttribute("data-suggest")) {
          preview.hidden = false;
          preview.textContent = "Suggesting a shorter title…";
          const result = await api(`/api/tasks/${encodeURIComponent(t.id)}/title-suggestion`, { method: "POST", body: {}, action: { control: button, busy: "Suggesting…", managed: true } });
          preview.textContent = result.title;
          preview.hidden = false;
          short.querySelector("[data-use]").hidden = short.querySelector("[data-keep-title]").hidden = false;
          button.hidden = true;
        } else if (button.hasAttribute("data-use")) {
          await api(`/api/tasks/${encodeURIComponent(t.id)}`, { method: "PUT", body: { title: preview.textContent }, action: { control: button, busy: "Saving title…", error: errorLine } });
          editor.closest("details").open = false;
          await refresh();
        } else {
          localStorage.setItem("foreman-keep-title-" + t.id, JSON.stringify(t.title));
          short.remove();
        }
      } catch (error) {
        if (button.hasAttribute("data-suggest")) { preview.hidden = true; preview.textContent = ""; }
        errorLine.textContent = error.message + " Try again.";
        errorLine.hidden = false;
      }
      finally { button.disabled = false; }
    };
    bind(editor, "submit", async e => {
      e.preventDefault(); const form = e.currentTarget, button = form.querySelector("button.primary"); button.disabled = true;
      try {
        await api(`/api/tasks/${encodeURIComponent(t.id)}`, { method: "PUT", body: { title: form.querySelector("#edit-title").value.trim(), ...(form.querySelector("#edit-request") ? { request: form.querySelector("#edit-request").value, links: form.querySelector("#edit-links").value.split("\n") } : {}) } });
        for (const file of form.querySelector("#edit-images")?.files ?? []) {
          const base64 = await new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result).split(",")[1]); r.onerror = reject; r.readAsDataURL(file); });
          await api(`/api/tasks/${encodeURIComponent(t.id)}/attachments`, { method: "POST", body: { name: file.name, base64 }, action: { control: button, busy: "Attaching images…", error: form.querySelector("#edit-error") } });
        }
        document.getElementById("task-edit").open = false;
        await refresh();
      } catch (error) { form.querySelector("#edit-error").textContent = error.message; }
      button.disabled = false;
    });
  }
  bind(document.querySelector("[data-start-backlog], [data-start-anyway]"), "click", async e => {
    e.target.disabled = true;
    try { await api(`/api/tasks/${encodeURIComponent(t.id)}`, { method: "PUT", body: e.target.hasAttribute("data-start-anyway") ? { overlap_ok: true } : { backlog: false } }); await refresh(); }
    catch (error) { store.errors.set(t.id, error.message); await refresh(); }
  });
}

export const task = {
    async checkConflicts() {
      const task = this.data?.task;
      if (current !== this || task?.state !== "stuck" || !task.resolve_files?.length) return;
      this.conflictTask = task;
      const request = this.conflictRequest = api(`/api/tasks/${encodeURIComponent(task.id)}/conflicts`);
      let panel;
      try {
        const { files } = await request;
        const remaining = files.filter(entry => entry.markers).map(entry => entry.file);
        panel = remaining.length ? `<p class="hint">Fix the conflict markers in ${esc(remaining.join(", "))}, then return to this page.</p>` :
          '<p class="hint">These files have no conflict markers left; press Mark resolved and try again</p><button type="button" class="quiet" id="mark-resolved">Mark resolved and try again</button>';
      } catch (error) { panel = `<p class="inline-error" role="alert">${esc(error.message)} Return to this page to check again.</p>`; }
      if (this.conflictRequest !== request || this.data?.task !== task || current !== this) return;
      this.conflictPanel = panel;
      this.paint();
    },
    async load({ id }) {
      this.front = undefined; this.id = id;
      this.planFollowUps = null; this.featureMove = null; this.selectedStage = null; this.conflictPanel = ""; this.conflictTask = null; this.jira = null; this.jiraError = null; this.jiraRequest = null; resetConsolePoll(); this.console = null; this.watchCommand = null; this.watchError = null; this.buildDetails = null; this.buildBusy = false; this.batchOrder = null; this.batchDrops = new Set(); this.batchError = ""; this.children = []; this.data = null; this.detailTab = null; this.tabError = null; this.project = null; this.tab = location.hash === "#task-rest" ? "history" : null; this.chatView = null; this.diffView = null; this.diffState = null; view.innerHTML = `<div id="task" class="stack"><p class="empty">Loading…</p></div><div id="undo-host"></div><div id="diff-host"></div><div id="change-actions" hidden></div><div id="task-rest" class="stack"></div><details class="adv card" id="conversation" hidden><summary>Conversation with the agent</summary><div id="chat-host"></div></details>`; await this.refresh(); if (this.data && ["done", "cancelled"].includes(this.data.task.state) && chatFocused()) markSeen("task", id); },
    landingPriorityControl(task, disabled) { return task.id === this.id ? landingPriorityControl(task, disabled) : ""; },
    async refresh(taskOnly = false, tabOnly = false, immediate = false) {
      const tab = ["checks", "history"].includes(this.tab) ? this.tab : "overview";
      const request = this.detailRequest = api(`/api/tasks/${encodeURIComponent(this.id)}?view=${tab}`);
      try {
        const data = await request;
        if (current !== this || this.detailRequest !== request) return;
        if (this.data?.task.current_stage !== data.task.current_stage) this.selectedStage = null;
        const decided = this.data?.task.state === "decision" && data.task.state !== "decision";
        if (this.data?.chosen && (data.task.state === "queued" || LIVE.has(data.task.state))) data.chosen = this.data.chosen;
        this.data = data;
        this.detailTab = tab; this.tabError = this.error = null;
        if (decided) this.paint(true);
      } catch (e) {
        if (current !== this || this.detailRequest !== request) return;
        if (tabOnly) this.tabError = e.message;
        else this.error = e.message;
      }
      if (tabOnly) { this.paint(); return; }
      const t = this.data?.task;
      if (t?.jira_key && t.kind !== "research" && t.id === this.id) {
        const request = this.jiraRequest = api(`/api/tasks/${encodeURIComponent(t.id)}/jira/status`);
        request.then(jira => {
          if (this.jiraRequest === request) { this.jira = jira; this.jiraError = null; this.paint(); }
        }, error => {
          if (this.jiraRequest === request) { this.jira = null; this.jiraError = error.message; this.paint(); }
        });
      }
      if (t) {
        const related = [...new Set([...(t.batch?.items || []), ...(t.research?.created || [])])];
        await Promise.all([
          (async () => {
            const flags = new URLSearchParams({ view: "task" });
            if (!t.kind && (["ready", "stuck"].includes(t.state) || t.trying?.running)) flags.set("try", "1");
            if (t.feature_work?.action === "finish" || !t.kind && t.state === "done" && !t.undone && !t.reverts && (!t.build || t.jira_key)) flags.set("release", "1");
            const url = "/api/projects/" + encodeURIComponent(t.project);
            const localSkip = t.state === "done" && this.data.latest_events?.some(e => e.type === "landing-local" && !e.text.endsWith(" now includes this."));
            const key = flags.toString() + (localSkip ? "#local" : "");
            if (taskOnly && this.project && this.projectKey === key) return;
            if (!localSkip && flags.size === 1 && !t.gates?.some(g => g.key === "launch")) return;
            try {
              const [d, notice] = await Promise.all([api(url + "?" + flags), localSkip ? api(url + "?view=project").catch(() => null) : null]);
              if (this.detailRequest !== request || current !== this) return;
              this.project = { ...d.project, local_base: notice?.local_base, build_speed: d.build_speed, build_times: d.build_times };
              this.projectKey = key;
              this.nextBuild = d.next_build;
            } catch {}
          })(),
          Promise.all(related.map(async id => {
            try { return (await api(`/api/tasks/${encodeURIComponent(id)}?summary=related`)).task; }
            catch { return null; }
          })).then(children => { this.children = children.filter(Boolean); }),
          rememberDependencies([t], []),
          readTaskDecisions(t).then(({ entries }) => {
            if (this.detailRequest === request && current === this) this.decisions = { task: t.id, entries };
          }).catch(() => {}),
        ]);
      }
      if (this.data?.task && (this.data.task.state === "stuck" && !this.data.task.mismatch || this.data.task.trying?.exit)) {
        try { const d = await api(`/api/tasks/${encodeURIComponent(this.id)}/build`); this.buildDetails = { ...d, search: this.buildDetails?.search || "", ...(this.buildDetails?.actionError ? { actionError: this.buildDetails.actionError } : {}), ...(this.buildDetails?.diagnosis ? { diagnosis: this.buildDetails.diagnosis } : {}) }; } catch {}
      } else this.buildDetails = null;
      if (this.data?.task.kind === "research" && this.data.task.state === "ready" && !this.data.task.research?.seen && !snoozed(this.data.task)) {
        try { this.data.task = (await api(`/api/tasks/${encodeURIComponent(this.id)}/seen`, { method: "POST", action: { control: null } })).task; } catch {}
      }
      this.paint(immediate);
    },
    paint(immediate = false) {
      const root = document.getElementById("task"); if (!root) return;
      if (this.error) return patch(root, `<p class="crumb"><a href="/">Home</a></p><p class="inline-error" role="alert">${esc(this.error)}</p>`);
      if (!this.data) return;
      const keepY = typeof scrollY === "number" ? scrollY : 0; // a repaint must not move a diff the owner is reading
      const { task: t, events, runs } = this.data; remember([t]); document.title = t.id + ": " + t.title + " — Foreman";
      const categoryControls = this.data.category_info ? `<div class="meta-line task-category"><label for="task-category">Kind of task</label><select id="task-category" ${this.data.category_info.source === "guess" ? 'aria-describedby="category-hint"' : ""} ${["done", "cancelled"].includes(t.state) ? "disabled" : ""}>${Object.entries(this.data.categories || {}).map(([id, label]) => `<option value="${esc(id)}" ${this.data.category_info.category === id ? "selected" : ""}>${esc(label)}</option>`).join("")}</select>${this.data.category_info.source === "guess" ? '<span class="hint" id="category-hint">Guessed from the task. Choose a kind to correct it.</span>' : ""}</div><p id="category-status" role="status"></p>` : "";
      const trialBadge = t.trial_arm ? `<span class="state">Model comparison (${t.trial_arm.arm ? "candidate" : "control"}): ${esc(insightsModule.ruleText(t.trial_arm.rule))}</span>` : "";
      const waiting = taskWaiting(t, store.overview, this.front);
      const wireTaskControls = () => {
        bindTaskWaiting(root, this, { bind, loadOverview, active: () => current === this && this.id === t.id });
        featuresModule.bindTaskFeature(root, bind, api, t.id, move => {
          if (current !== this || this.id !== move.id) return;
          this.featureMove = move;
          if (move.state === "done") return this.refresh(false, false, true);
          this.paint(true);
        }, this.featureMove);
        if (!this.data.category_info) return;
        const category = root.querySelector("#task-category");
        if (category) category.onchange = async () => {
          try {
            await api(`/api/tasks/${encodeURIComponent(t.id)}`, { method: "PUT", body: { category: category.value }, action: { control: category, busy: "Saving task kind…", error: root.querySelector("#category-status") } });
            await this.refresh(false, false, true);
          } catch { category.value = this.data.category_info.category; }
        };
      };
      const live = LIVE.has(t.state) ? store.activity.get(t.id) : null;
      const stepLabels = { transition: "Status change", assignee: "Assignee", note: "Build note" };
      const historyStart = Math.max(0, events.length - 60);
      const eventRows = events.slice(historyStart).map((e, i) => {
        const leftOut = e.type === "left-out" && Array.isArray(e.data?.files) ? e.data.files : [];
        const text = leftOut.length ? e.text.split("\n", 1)[0] : e.text;
        const steps = ["jira-updated", "jira-error"].includes(e.type) ? Object.entries(e.data?.steps || {}) : [];
        const details = steps.length ? `<details class="adv"><summary>Jira update details</summary>
          ${steps.map(([name, step]) => {
            const result = { failed: "Failed", already: "Already done", left: "Left alone", done: "Done" }[step.result];
            return `<p><strong>${esc(stepLabels[name] || name)}</strong> ${esc(result)}${step.status ? ` (${esc(step.status)})` : ""}${step.reason ? `. ${esc(step.reason)}` : ""}</p>`;
          }).join("")}</details>` : leftOut.length
          ? `<details class="adv"><summary>Temporary files moved</summary><p class="source-text">${esc(leftOut.join("\n"))}</p></details>` : "";
        const message = reviewHistoryEvent(e, this.data.reviews) || md(text, true);
        return `<li data-key="${historyStart + i}"><time datetime="${esc(e.t)}">${esc(friendlyTime(e.t))}</time><div class="prose">${message}${details}</div></li>`;
      }).reverse();
      const liveRow = live ? `<li class="now"><time>now</time><span data-activity="${esc(t.id)}">${esc(live)}</span></li>` : "";
      const log = liveRow + eventRows.slice(0, 10).join("");
      const total = runs.reduce((a, r) => ({ i: a.i + (r.tokens?.input || 0), c: a.c + (r.tokens?.cached || 0), o: a.o + (r.tokens?.output || 0) }), { i: 0, c: 0, o: 0 });
      const cache = cacheUsage(runs);
      const history = `${section("What happened", null, log ? `<ol class="log">${log}</ol>${eventRows.length > 10 ? `<details class="adv"><summary>Show older</summary><ol class="log">${eventRows.slice(10).join("")}</ol></details>` : ""}` : `<p class="empty">Task activity will appear here as work begins.</p>`)}
        ${runs.length ? `<details class="adv" id="usage-detail"><summary>Usage for this task: ${tokens(total.i + total.o)} tokens over ${runs.length} run${runs.length === 1 ? "" : "s"}</summary>
          <ul class="rows"><li><span>Input</span><span>${tokens(cache.input)}</span></li><li><span>Cache read</span><span>${tokens(cache.read)}</span></li><li><span>Cache write</span><span>${tokens(cache.write)}</span></li><li><span>Cache-hit ratio</span><span>${(cache.ratio * 100).toFixed(1)}%</span></li><li><span>Tokens saved</span><span>${tokens(cache.saved)}</span></li>${cache.dollars !== null ? `<li><span>Estimated saving</span><span>≈ $${cache.dollars.toFixed(2)}</span></li>` : ""}</ul>
          <p class="hint">Estimate from list prices using five-minute cache writes; unknown models show tokens only and are excluded from the dollar total. Older runs did not record cache writes.</p>
          <div class="table-wrap"><table><thead><tr><th>Step</th><th>Agent</th><th>Model</th><th>Effort</th><th class="num">In</th><th class="num">Cached</th><th class="num">Cache write</th><th class="num">Out</th></tr></thead>
          <tbody>${runs.map((r) => `<tr><td>${esc(r.fix_round ? `Fix round ${r.fix_round}` : r.step === "critic" ? "Plan check" : r.step)}</td><td>${esc(r.agent)}</td><td>${esc(r.model || "default")}${r.fallback ? `<br><span class="hint">${esc(fallbackText(r.fallback, r))}</span>` : ""}</td><td>${r.effort_requested ? `${esc(r.effort_requested)} (${r.effort_source === "escalation" ? "retry" : r.effort_source === "trial" ? "trial" : r.effort_source === "auto" ? "auto" : "you"})` : "Agent default"}<br>Reported: ${esc(r.effort_reported || "unknown")}${r.effort_reason ? `<br><span class="hint">${esc(r.effort_reason)}</span>` : ""}</td><td class="num">${tokens(r.tokens?.input)}</td><td class="num">${tokens(r.tokens?.cached)}${r.fix_round && r.tokens?.input ? ` (${(100 * r.tokens.cached / r.tokens.input).toFixed(1)}%)` : ""}</td><td class="num">${tokens(r.tokens?.written)}</td><td class="num">${tokens(r.tokens?.output)}</td></tr>`).join("")}</tbody></table></div><p class="hint">Requested is what Foreman asked for. Reported is what the agent said it used, or unknown if it didn’t say.</p></details>` : ""}`;
      const stop = t.kind && t.stages?.length ? taskStop(t, this.data.recommendation, statusSentence(t)) : null;
      const stopRail = stop && t.kind === "batch" ? stageRail(t, this.selectedStage, { esc, stop,
        controls: actionsHtml(t, { stop }) + agentNote(t, this.data.reviews) }) : "";
      if (t.kind === "batch") {
        const featureName = featuresModule.taskFeatureName(this.data);
        const taskBarTitle = featureName ? featureName + ", " + t.title : t.title;
        const taskBar = `<div class="page-head pinned task-bar" id="task-bar"><button type="button" class="quiet tnum" data-copy-id="${esc(t.id)}" aria-label="Copy task number ${esc(t.id)}" aria-live="polite" title="${esc(t.id)}">${esc(t.id)}</button><span class="task-bar-title" title="${esc(taskBarTitle)}">${esc(taskBarTitle)}</span><span class="state ${stateClass(t)}" title="${esc(stateWord(t))}">${esc(stateWord(t))}</span></div>${featuresModule.taskFeatureStatus(t, this.featureMove, esc)}${featuresModule.taskFeatureControls(this.data, esc)}`;
        const b = t.batch, ready = t.state === "ready";
        if (ready && !this.batchOrder) this.batchOrder = [...b.order];
        const order = b.approved || this.batchOrder || b.order || b.items;
        const child = id => this.children.find(c => c.id === id);
        const title = id => child(id)?.title || id;
        patch(root, `<div class="page-head">${trail([`/p/${t.project}`, projectName(t.project)])}<h1>${esc(t.title)}</h1>${categoryControls}${trialBadge}
          ${t.also_read?.length ? `<p class="soft">Can also read: ${esc(t.also_read.map(projectName).join(", "))}</p>` : ""}</div>${taskBar}
          ${t.state === "stuck" ? '<div class="sec-head"><h2>Why it is stuck</h2></div>' : ""}
          ${stopRail}${stopRail ? waiting : ""}
          <section class="card stack">${stopRail ? "<h2>Batch items</h2>" : `<h2>${esc(stateWord(t))}</h2><p class="hint">${ready ? "Untick items to leave them in the backlog. Move kept items into your preferred order, then approve once." : esc(statusSentence(t))}</p>`}
          <ol class="stack">${order.map((id, i) => {
            const p = b.plans?.find(p => p.task === id);
            return `<li class="card" data-key="${esc(id)}"><a href="/t/${esc(id)}">${esc(title(id))}</a>, ${esc(child(id) ? stateWord(child(id)) : id)}
              ${p ? `<p>Size: ${esc(p.size)}. Starts after: ${esc(p.after.filter(dep => order.includes(dep) && !(ready && this.batchDrops.has(dep))).map(title).join(", ") || "No other batch item")}</p><details class="adv" id="plan-${esc(id)}"><summary>Plan and files</summary><div class="prose">${md(p.plan)}</div></details>` : ""}
              ${ready ? `<div class="actions"><label class="pick"><input type="checkbox" data-keep-item="${esc(id)}" aria-label="Keep ${esc(title(id))}" ${this.batchDrops.has(id) ? "" : "checked"}> Keep</label>${[-1, 1].map(d => `<button class="quiet" data-move="${i}" data-by="${d}" aria-label="Move ${esc(title(id))} ${d < 0 ? "up" : "down"}" ${!order[i+d] ? "disabled" : ""}>Move ${d < 0 ? "up" : "down"}</button>`).join("")}</div>` : ""}</li>`;
          }).join("")}</ol>
          ${b.notes ? `<details class="adv" id="batch-notes"><summary>Planning notes</summary><div class="prose">${md(b.notes)}</div></details>` : ""}
          ${ready ? '<button class="primary" id="approve-batch">Approve batch</button>' : ""}${stopRail ? "" : actionsHtml(t, { quiet: ready }) + waiting}
          ${this.batchError ? `<p class="inline-error" role="alert">${esc(this.batchError)}</p>` : ""}</section>`);
        if (stopRail) bindStageRail(root, this);
        wireTaskControls();
        patch(document.getElementById("task-rest"), history);
        root.querySelectorAll("[data-keep-item]").forEach(c => c.onchange = () => {
          c.checked ? this.batchDrops.delete(c.dataset.keepItem) : this.batchDrops.add(c.dataset.keepItem);
          this.paint();
        });
        root.querySelectorAll("[data-move]").forEach(button => button.onclick = () => {
          const i = Number(button.dataset.move), j = i + Number(button.dataset.by);
          [order[i], order[j]] = [order[j], order[i]];
          this.paint();
        });
        bind(root.querySelector("#approve-batch"), "click", async e => {
          e.target.disabled = true;
          try { await api(`/api/tasks/${encodeURIComponent(t.id)}/batch-approve`, { method: "POST", body: { order: order.filter(id => !this.batchDrops.has(id)) } }); this.batchError = ""; await this.refresh(false, false, true); }
          catch (error) { this.batchError = error.message; this.paint(); }
        });
        return;
      }
      const consoleDetail = LIVE.has(t.state) ? `<details class="adv" id="console-detail"${this.console ? "" : " data-loading"}><summary data-keep="console-summary">Agent commands</summary><p class="hint">Shows commands and file actions from the latest run. While this section is open on screen it stays still so you can read it; close and reopen it to see newer commands.</p><div class="actions"><button class="quiet" data-watch="${esc(t.id)}">Watch in Terminal</button><button class="quiet" data-copy="${esc(this.watchCommand || "")}" ${this.watchCommand ? "" : "disabled"}>Copy the command</button></div><p class="hint">Open a read-only Terminal window to watch live, or paste the copied command into Terminal. Close the window or press Ctrl-C to stop watching.</p>${this.watchError ? `<p class="inline-error" role="alert">${esc(this.watchError)}</p>` : ""}${this.console?.lines.length === 0 ? `<p class="empty">No commands yet. They will appear here once the agent starts working.</p>` : `<div class="prose"><pre class="log" data-log="console"><code>${esc(this.console?.lines.join("\n") ?? "Loading commands…")}</code></pre></div>`}</details>` : "";
      const bindConversation = (showingChanges) => {
        const conversation = document.getElementById("conversation");
        conversation.querySelector("summary").textContent = showingChanges ? "Ask about this change" : "Conversation with the agent";
        conversation.hidden = ["done", "cancelled"].includes(t.state);
        const mountConversation = () => {
          if (conversation.hidden || !conversation.open || this.chatView) return;
          const now = () => this.data.task.state;
          this.chatView = openChat(conversation.querySelector("#chat-host"), { scope: "task", id: t.id, project: t.project, api, md,
            canStart: () => now() === "ready" && !this.data.task.kind && !this.data.task.feature_work,
            stuckContext: () => now() === "stuck" && { task: this.data.task, actions: actionsFor(this.data.task) },
            onAmend: () => this.refresh(),
            title: () => (LIVE.has(now()) ? "Message the agent" : "Ask the agent"),
            hint: () => (LIVE.has(now()) ? "It gets your message at its next step and keeps working." : ["inbox", "queued"].includes(now()) ? "Your message is saved as a note for when work starts." : "Ask about this plan or result. Nothing changes until you use a button above."),
            onSuggest: (action, text) => { store.drafts.set(t.id, { key: action === "retry" ? "retry-note" : action, text }); this.paint(); scrollTo(0, 0); } });
        };
        conversation.ontoggle = () => { mountConversation(); if (conversation.open) seenOpenChats(); };
        if (location.hash === "#conversation" && !this.chatView) conversation.open = true;
        mountConversation();
        if (conversation.open) this.chatView?.repaint();
      };
      const requirements = taskRequirements(t.requirements);
      const howTo = t.check_steps?.length ? section("How to test it yourself", null, checkInstructions(t), "card") : "";
      if (t.kind === "research") {
        const running = !stop && LIVE.has(t.state) && t.stages?.some(stage => stage.name === t.current_stage && stage.state === "in progress");
        patch(root, researchModule.researchPage(this, {
          esc, md, trail, projectName, categoryControls, trialBadge, statusSentence, stateClass,
          agentNote, actionsHtml, stop, howTo: waiting + howTo,
          backlogControls, taskLinks, taskEditor, imagePreview, tnum, stateWord, activity: live, live: running,
        }) + (running ? consoleDetail : ""), undefined, immediate);
        bindStageRail(root, this);
        wireTaskControls();
        patch(document.getElementById("task-rest"), history);
        if (running) bindConversation(false);
        else document.getElementById("conversation").hidden = true;
        document.getElementById("diff-host").hidden = true;
        wireTaskEditor(t, () => this.refresh());
        researchModule.wireTeamChoice(root, t, () => this.refresh());
        return;
      }
      const latestRetry = events.findLast(e => e.type === "escalated");
      const reviewGate = t.decision?.gate || t.gates?.find(g => g.status === "failed")?.key;
      const activeRounds = ["stuck", "decision"].includes(t.state) && this.data.review_rounds?.[reviewGate];
      const adversarialRounds = this.data.review_rounds?.review ?? [];
      const lastReview = adversarialRounds.at(-1);
      const reviewing = t.gates?.some(g => g.key === "review" && g.status === "running");
      const visibleGates = (t.gates || []).filter(g => g.key !== "launch" || this.project?.release_launch_check === true).filter(g => g.status !== "not set");
      const androidLaunch = t.android_launch_check;
      const androidLaunchRow = androidLaunch ? `<ul class="rows"><li><span class="t">Android release launch</span>
        <span class="state tone-${androidLaunch.status === "crashed" ? "bad" : androidLaunch.status === "launched" ? "good" : "quiet"}">${esc({ launched: "Launched", crashed: "Crashed", skipped: "Skipped", "did-not-build": "Did not build" }[androidLaunch.status])}</span>
        <div class="sub prose">${md(androidLaunch.detail)}${androidLaunch.log ? gateLogHtml(t.id, { key: "android-launch", log: androidLaunch.log }) : ""}</div></li></ul>` : "";
      const failing = visibleGates.filter((g) => g.status === "failed").length;
      const tabList = [["overview", "Overview"], ["changes", "Changes"], ["checks", "Checks"], ["plan", "Plan"], ["history", "History"]]
        .filter(([k]) => k === "overview" || k === "history" || (k === "changes" && !["inbox", "planning", "plan-ready", "questions", "queued"].includes(t.state)) || (k === "checks" && (visibleGates.length || androidLaunch)) || (k === "plan" && t.plan?.trim()));
      this.tab ??= location.hash === "#changes" && tabList.some(([k]) => k === "changes") ? "changes" : "overview";
      const tab = tabList.some(([k]) => k === this.tab) ? this.tab : "overview";
      const showingChanges = tab === "changes";
      const remarks = this.data.test_review_notes ?? [];
      const featureReview = this.data.feature_review;
      const finishOverview = featureReview && tab === "overview";
      const turn = ownerTurn(t) && !featureReview;
      const actionsBelow = !turn && changeActionsBelowDiff(tab, t) && !featureReview;
      const finishStop = finishOverview && t.state === "stuck" && !t.merge_review;
      const rows = acceptRows(t, actionsHtml, { finishStop, mayBeFixed: this.buildDetails?.may_be_fixed, move: this.featureMove });
      const finish = finishOverview ? featureFinishHtml(featureReview, {
        project: t.project, projectName: projectName(t.project), dot: pdot(t.project), task: t, nextBuild: this.project?.release ? this.nextBuild : undefined,
        stoppedActions: rows.stopped,
      }) : "";
      const trySection = tryHtml({ ...t, launch_waiting: this.data.launch_waiting, launch_check: this.data.launch_check && t.launch_check }, this.project);
      const featureTry = t.feature_work?.action === "try" && t.state === "ready";
      const finished = t.state === "done";
      const completedAt = t.landed_at;
      const landingDate = completedAt ? `<p class="hint">Landed <time datetime="${esc(completedAt)}">${esc(new Date(completedAt).toLocaleString())}</time></p>` : "";
      const result = `${t.result?.trim() ? section("Result", null, landingDate + (t.decision && t.state === "done" ? reportHtml(t.result, t.id) : `<div class="prose">${md(t.result.split(t.check_steps?.length ? /\n(?:How to check it:|Branch: `)/ : /\nBranch: `/)[0])}</div>`), "card") : ""}
        ${t.proposal_id && t.result?.trim() ? `<p class="hint"><a href="/p/${esc(t.project)}/context">Open Context to review refreshed proposals</a></p>` : ""}`;
      const finishedStatus = finished ? result.trim() || section("Finished", null, landingDate + (t.change_report?.plain_words ? `<p>${esc(t.change_report.plain_words)}</p>` : ""), "card") : "";
      const railActions = (task, options) => {
        if (actionsBelow && options?.stagePart === "main" || featureReview && t.state === "ready" || finishStop) return "";
        return rows.rail(task, options);
      };
      const screenshots = t.snapshot_update?.files || [];
      const testUpdates = t.test_updates || [];
      const imageUrl = file => `/api/tasks/${encodeURIComponent(t.id)}/snapshot?file=${encodeURIComponent(file)}`;
      const counts = [
        screenshots.length && `${screenshots.length} screenshot${screenshots.length === 1 ? "" : "s"}`,
        testUpdates.length && `${testUpdates.length} test${testUpdates.length === 1 ? "" : "s"}`,
      ].filter(Boolean).join(" and ");
      const updateHint = tab === "overview" && counts && tabList.some(([k]) => k === "changes")
        ? `<p class="hint">This change updated ${counts}. <button type="button" class="quiet" data-tab="changes">Review in Changes</button>${t.state === "ready" ? " before choosing Accept and land." : ""}</p>` : "";
      const behind = this.data.base_behind;
      const baseHint = tab === "overview" && behind
        ? `<p class="hint">Checked against ${esc(behind.name)} as of <time datetime="${esc(behind.at)}">${esc(clock(behind.at))}</time>. ${behind.landings} ${behind.landings === 1 ? "landing" : "landings"} since. Foreman checks the merge when you accept.</p>` : "";
      const shareEvents = tab === "overview" || turn ? events.slice(events.findLastIndex(e => e.type === "run-started") + 1) : [];
      const missingFile = /^Couldn't find (.+) in your checkout to share\.$/s;
      const missingShareEvents = shareEvents.filter(e => e.type === "share" && missingFile.test(e.text));
      const missingShares = new Set(missingShareEvents.map(e => e.text.match(missingFile)[1]));
      const missingShareHint = missingShares.size ? `<p class="hint" role="status">Your checkout is missing shared files (${[...missingShares].map(esc).join(", ")}). Checks may fail until you restore them or remove them from Local files each task needs in Project settings.</p>` : "";
      const tabBar = `<nav class="tabs" aria-label="Task sections">${tabList.map(([k, name]) => `<button type="button" data-tab="${k}" aria-pressed="${k === tab}">${name}${k === "checks" && failing ? ` <span class="count bad">${failing}</span>` : ""}</button>`).join("")}</nav>`;
      const mergeActions = (task, options) => actionsHtml(task, { ...options,
        stop: this.data.recommendation?.key === "use-resolution" ? taskStop(task, this.data.recommendation, statusSentence(task)) : {} });
      const jiraHint = this.jira && jiraDoneHint({ ...this.jira, build: t.build, pending: t.jira_pending?.reason });
      const jiraHintHtml = jiraHint ? `<p class="hint" role="status">${esc(jiraHint.text)}</p>` : "";
      const findings = `${reviewing ? `<p class="hint">Review round ${(lastReview?.round ?? 0) + 1} is in progress.</p>` : ""}
        ${lastReview ? `<p class="hint">${reviewing ? "Last completed round " : "Review round "}${esc(lastReview.round)}. ${lastReview.findings.length ? `${lastReview.findings.length} ${lastReview.findings.length === 1 ? "finding" : "findings"} left open.${tab !== "checks" && tabList.some(([key]) => key === "checks") ? ' <button type="button" class="quiet" data-tab="checks">See open findings in Checks</button>' : ""}` : "No findings left open."}</p>` : ""}`;
      const waitingRelease = !t.build && !t.jira_pending && (this.jira?.waiting || this.project?.release);
      patch(root, `
        ${finish}
        ${finishOverview && !finished ? '<details class="adv card" id="feature-task-details"><summary>Task activity and controls</summary>' : ""}
        ${taskTop(this, { esc, md, projectName, stateWord, stateClass, breadcrumb: trail([`/p/${t.project}`, projectName(t.project)]),
          categoryControls, trialBadge, featureControls: featuresModule.taskFeatureControls(this.data, esc, this.featureMove),
          latestRetry, reviewGate, activeRounds, missingShareEvents, updateHint: updateHint + baseHint + missingShareHint, activity: live, live: LIVE.has(t.state), statusSentence, folderPath,
          reviewFindings, agentNote, actionsHtml: railActions, afterStatus: waiting + (finished ? "" : result) + howTo + findings, finishedStatus, detailSections: consoleDetail + reviewRisk(t) + taskDecisions(this.decisions?.task === t.id ? this.decisions.entries : []) + pageCheck(t), tryArea: featureTry ? trySection : "",
          backlogControls, taskLinks, taskEditor, imagePreview, tnum, mergeReview: mergeReviewModule.mergeReviewHtml(t, mergeActions, { folderPath, conflictPanel: this.conflictPanel }) })}
        ${finishOverview && !finished ? "</details>" : ""}
        ${lowRiskTask(t)}
        ${this.data.landing_position ? landingPosition(this.data.landing_position) : ""}
        ${t.feature ? "" : t.state === "done" && !t.undone && !t.reverts && waitingRelease ? `<div class="card"><p>Goes out in ${this.nextBuild ? "build " + esc(this.nextBuild) : "the next build"}.${t.jira_key && !this.jira ? ` ${esc(t.jira_key)} is updated in Jira when that release is cut.` : ""} <a href="/p/${esc(t.project)}/release">Open Release</a></p>${jiraHintHtml}</div>` : t.state === "done" && !t.undone && !t.reverts && t.jira_key ? `<div class="card form">${jiraHintHtml || (t.jira_pending ? `<p><strong>Jira update pending.</strong> ${esc(t.jira_pending.reason)}</p>` : "")}<div><label for="jira-build">Build number where ${esc(t.jira_key)} is resolved</label><div class="field-row"><input id="jira-build" class="path" type="text" data-keep="jira-build" value="${esc(t.build || "")}"><button id="jira-sync" data-sync="${esc(t.id)}">${t.jira_pending ? "Try the Jira update again" : "Update the Jira ticket"}</button></div>${this.nextBuild ? `<p><button class="quiet" data-next-build="${esc(this.nextBuild)}">Use the next build, ${esc(this.nextBuild)}</button></p>` : ""}
          <p class="hint">Foreman checks Jira first, then applies only the changes needed for this project's finished status, assignee and internal build note.</p><p class="inline-error" id="jira-sync-err" role="alert" hidden></p></div></div>` : ""}
        ${buildErrors.buildErrorHtml(t, this.buildDetails, this.buildBusy, md)}
        ${launchCheckCard(t, this.data.launch_check, esc, this.project)}
        ${showingChanges || featureTry ? "" : finishOverview && trySection ? `<details class="adv card" id="feature-try-panel" data-live><summary>Try it</summary>${trySection}</details>` : trySection}
        ${t.options?.length ? section("Choose one alternative", t.options.length, suggestionList("tasks", t.id, "options")) : ""}
        ${sinceAcceptedCard(t, esc)}
        ${tabBar}
        ${showingChanges && remarks.length ? `<details class="adv card" id="test-review-remarks" open><summary>What the reviewer said about tests</summary>
          <p class="hint">These notes do not block landing. Read them in case one points to a fault.</p>
          <ul class="rows">${remarks.map(n => `<li><span class="sub">${esc(n.slice("About a test file:".length).trim())}</span></li>`).join("")}</ul></details>` : ""}`, undefined, immediate);
      bindStageRail(root, this);
      mountSinceAccepted(root, t, mountDiff);
      showUndo(document.getElementById("undo-host"), t);
      if (finishOverview) bindFeatureFinish(root, { project: t.project, review: featureReview, task: t, go, refresh: () => this.refresh() });
      wireTaskControls();
      bind(root.querySelector("#launch-check-action"), "click", async ({ currentTarget: button }) => {
        button.disabled = true;
        const target = root.querySelector("#launch-target")?.value;
        try {
          await api(`/api/tasks/${encodeURIComponent(t.id)}/try/launch-check`, { method: "POST", body: target ? { target } : { confirm: true } });
          if (current === this && this.id === t.id) await this.refresh(false, false, true);
        } catch (error) {
          const hint = root.querySelector("#launch-check-error");
          if (hint) { hint.textContent = error.message; hint.hidden = false; }
        } finally { button.disabled = false; }
      });
      if (t.state === "stuck" && t.resolve_files?.length && this.conflictTask !== t) this.checkConflicts();
      bind(root.querySelector("#mark-resolved"), "click", async e => {
        const button = e.currentTarget;
        button.disabled = true;
        try { await api(`/api/tasks/${encodeURIComponent(t.id)}/mark-resolved`, { method: "POST" }); await refreshAll(); }
        catch (error) {
          if (current !== this || this.id !== t.id) return;
          this.conflictRequest = null;
          this.conflictPanel = `<p class="inline-error" role="alert">${esc(error.message)} Return to this page to check again.</p>`;
          this.paint();
        }
      });
      const waitButton = document.getElementById("wait-for-task");
      if (waitButton) waitButton.onclick = async () => {
        waitButton.disabled = true;
        try {
          await api(`/api/tasks/${encodeURIComponent(t.id)}`, { method: "PUT", body: { after: t.after_hint } });
          await this.refresh(false, false, true);
        } catch (error) { document.getElementById("wait-error").textContent = error.message; waitButton.disabled = false; }
      };
      updatePinHeight();
      bindConversation(showingChanges);
      const reviews = this.data.reviews ?? [];
      const earlierFindings = reviews.filter(record => {
        if (record.reused_from || !record.findings.length) return false;
        const latest = reviews.findLast(r => r.gate === record.gate);
        const shown = t.gates?.some(g => g.key === record.gate) || record.gate === "report" && ["decision", "done"].includes(t.state);
        return !shown || (latest.reused_from ?? latest.id) !== record.id;
      });
      const pages = {
        overview: () => `${requirements}
          ${reviewNotes(this.data.review_notes)}
          ${t.state !== "decision" && !t.result?.trim() && !t.owner_notes?.trim() && !Object.values(this.data.review_notes || {}).some(notes => notes.length) ? '<p class="empty">The result appears here when the work is done.</p>' : ""}
          ${t.owner_notes?.trim() ? section("Your notes", null, `<div class="prose">${md(t.owner_notes)}</div>`) : ""}`,
        checks: () => `${section("Checks", null, visibleGates.length ? checkList(visibleGates, g => `<li><span class="t">${esc(g.name)}</span>
          <span class="state tone-${g.status === "passed" ? "good" : g.status === "failed" ? "bad" : g.status === "running" ? "info live" : "quiet"}">${esc({ pending: "Waiting", running: "Running", passed: "Passed", failed: "Failed", skipped: g.key === "layout" ? "Could not run" : "Not needed", overridden: "Accepted anyway" }[g.status] || g.status)}</span>
          ${g.status === "running" && t.review_explanations?.[g.key] ? '<p class="hint">The reviewer is reading the agent’s explanation.</p>' : ""}
          <div class="sub prose">${md(g.why || "")} ${gateDetail(g, reviews)}${g.log ? gateLogHtml(t.id, g) : ""}</div>
          ${g.base_reused ? `<div class="hint">Base result reused from ${esc(new Date(g.base_reused.at).toLocaleString())}.${gateLogHtml(g.base_reused.task, { key: "base-" + g.key, log: g.base_reused.log }).replace("Show the output", "Show the base log")}</div>
            ${["ready", "stuck"].includes(t.state) && t.worker?.result && !t.landing && !t.decision ? `<button type="button" class="quiet" data-run-base-again="${esc(g.key)}">Run base again</button><p class="hint">Queues the check with a fresh comparison if it still fails.</p><p class="inline-error" role="alert" hidden></p>` : ""}` : ""}
          ${g.key === "launch" && g.status === "skipped" && g.detail?.startsWith("Not set up") ? `<p class="sub"><a href="/p/${encodeURIComponent(t.project)}/settings#release-launch">Set up the release build launch check</a></p>` : ""}
          ${g.tests_ran?.length ? `<details class="adv sub" id="test-files-${esc(g.key)}"><summary>Test files at the gate (${g.tests_ran.length})</summary><ul class="rows">${g.tests_ran.map(file => `<li><code>${esc(file)}</code></li>`).join("")}</ul></details>` : ""}${g.landing_tests ? `<p class="hint">${esc(g.landing_tests)}</p>` : ""}<div class="sub">${gateReviewHtml(g, this.data.reviews)}${activeRounds && reviewGate === g.key ? "" : reviewFindings(this.data.review_rounds?.[g.key], g.key, t.id, false)}</div></li>`) + androidLaunchRow : androidLaunchRow || `<p class="empty">Checks appear here when the task runs its verification.</p>`)}`,
        plan: () => `${t.state === "plan-ready" ? "" : planFindings(t, esc)}${section("Plan", null, t.plan?.trim() ? `<div class="prose">${md(t.plan)}</div>` : `<p class="empty">The plan appears here after Foreman reads the request.</p>`)}`,
        history: () => history + adversarialRounds.slice(0, -1).filter(round => round.notes.length).map(round =>
          `<details class="adv"><summary>Suggested follow-up tasks from review round ${esc(round.round)}</summary>${suggestionList("tasks", t.id, "review", "review-" + round.round)}</details>`).join("") + (earlierFindings.length ? `<details class="adv" id="earlier-findings"><summary>Earlier review findings</summary>
          ${earlierFindings.map(r => gateReviewHtml({ key: r.gate, commit: r.commit }, [r])).join("")}</details>` : ""),
        changes: () => `${t.worktree ? `<p class="hint">This task’s code is in this folder.</p>${folderPath(t.worktree)}` : ""}
          ${t.test_weakening?.length ? `<section class="card"><details class="adv" id="test-weakening" open><summary>Changes to tests and checks</summary>
          ${[true, false].map(blocking => {
            const rows = t.test_weakening.filter(f => (f.blocking ?? (!f.excused && f.kind !== "Inline rule disabled")) === blocking);
            return rows.length ? `<h3>${blocking ? "Blocks landing until fixed or you waive it" : "Noted, does not block"}</h3>
              <p class="hint">${blocking ? "Check the lines below. Fix the change or waive the finding in review." : "Read these changes for context. They do not stop landing."}</p>
              <ul class="rows">${rows.map(f => `<li><span class="t">${esc(f.kind)}</span><span class="sub">${f.description ? esc(f.description) : `${esc(f.key)}, ${esc(f.file)}${f.lineNumber ? ":" + esc(f.lineNumber) : ""}<br><code>${esc(f.line)}</code>`}
                ${f.waived ? "<br>You waived this finding." : f.coverageRestored || f.excused ? "<br>" + esc(f.coverageRestored || f.excused) : ""}</span></li>`).join("")}</ul>` : "";
          }).join("")}</details></section>` : ""}
          ${screenshots.length ? `<section class="card"><details class="adv" id="snapshot-updates" open><summary>Foreman updated ${screenshots.length} screenshot${screenshots.length === 1 ? "" : "s"}</summary>
            <p class="hint">Compare each pair before choosing Accept and land. Screenshots the plan didn’t mention appear first.</p>
            <ul class="rows">${[...screenshots].sort((a, b) => Number(a.expected) - Number(b.expected)).map(shot => {
              return `<li><div class="sub"><strong class="t">${esc(shot.key)}, ${esc(shot.test)}</strong>${shot.expected ? "" : " <strong>(unexpected change)</strong>"}<br><code>${esc(shot.path)}</code></div>
                <div class="snapshot-pair sub">${[["Before", shot.before], [shot.current === undefined ? "After" : "After later edits", shot.current === undefined ? shot.after : shot.current]].map(([label, file]) =>
                  `<figure><figcaption>${label}</figcaption>${file ? imagePreview(imageUrl(file), `${label} screenshot for ${shot.test}`) : label === "Before" ? "<p>No previous screenshot</p>" : "<p>The task removed this screenshot.</p>"}</figure>`).join("")}</div></li>`;
            }).join("")}</ul></details></section>` : ""}
          ${testUpdates.length ? `<section class="card"><details class="adv" id="test-updates" open><summary>Tests this change updated</summary>
            <ul class="rows">${testUpdates.map(update => `<li><div class="sub"><strong class="t">${esc(update.key)}, ${esc(update.test)}</strong><br><code>${esc(update.file)}</code></div><p class="sub">${esc(update.reason?.trim() || "No reason given")}</p></li>`).join("")}</ul></details></section>` : ""}`.trim(),
      };
      const waitingForTab = ["checks", "history"].includes(tab) && this.detailTab !== tab;
      patch(document.getElementById("task-rest"), waitingForTab
        ? this.tabError ? `<p class="inline-error" role="alert">${esc(this.tabError)} Select the tab again to retry.</p>` : loadingLine
        : pages[tab]());
      document.querySelectorAll("[data-run-base-again]").forEach(button => {
        button.onclick = async () => {
          button.disabled = true;
          try {
            await api(`/api/tasks/${encodeURIComponent(t.id)}/run-base-again`, { method: "POST", body: { gate: button.dataset.runBaseAgain } });
            await this.refresh(false, false, true);
          } catch (error) {
            const feedback = button.parentElement.querySelector(".inline-error");
            feedback.textContent = error.message;
            feedback.hidden = false;
          } finally { button.disabled = false; }
        };
      });
      bindVerdicts(t, () => this.id === t.id && this.refresh(false, false, true));
      document.querySelectorAll("#task [data-wrong-finding], #task-rest [data-wrong-finding]").forEach(button => {
        button.onclick = async () => {
          button.disabled = true;
          try {
            await api(`/api/tasks/${encodeURIComponent(t.id)}/reviews/${encodeURIComponent(button.dataset.review)}/findings/${encodeURIComponent(button.dataset.wrongFinding)}/wrong`, { method: "POST", body: {} });
            if (this.id === t.id) await this.refresh(false, false, true);
          } catch (error) {
            button.disabled = false;
            button.nextElementSibling.textContent = error.message;
          }
        };
      });
      wireTaskEditor(t, () => this.refresh());
      const diffHost = document.getElementById("diff-host");
      diffHost.hidden = !showingChanges;
      const changesActions = document.getElementById("change-actions");
      const controls = showingChanges
        ? (actionsBelow ? unverifiedNote(t, esc) + rows.changes : "") + (featureTry ? "" : trySection)
        : "";
      changesActions.hidden = !controls;
      patch(changesActions, controls, undefined, immediate);
      // The diff lives outside the repainted region so comments and scroll survive live updates.
      const review = mergeReviewModule.syncMergeReview(document.getElementById("merge-diff-host"), t, api, mountDiff);
      if ((review || this.diffView) && typeof scrollTo === "function" && scrollY !== keepY) scrollTo(0, keepY);
      if (showingChanges) {
        const report = t.change_report;
        const diffState = JSON.stringify([t.state, t.feature, t.feature_work?.reviewed_base, t.feature_work?.reviewed_tree, report]);
        if (!this.diffView) this.diffView = mountDiff(diffHost, { taskId: t.id, api, taskChanges: true, report });
        else if (this.diffState !== diffState) this.diffView.reload(report);
        this.diffState = diffState;
      }
    },
  };
