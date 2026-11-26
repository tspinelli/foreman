import { buildTime } from "./ui-helpers.js";
import { view, store, patch, pc, pdot, projectName, bind, allowanceSection, tnum, knownTasks } from "./app.js";
import { esc, api, cacheUsage, section, tokens, dayLabel } from "./view-helpers.js";
import { outcomeText, insightsHtml, suggestionKey } from "./insights.js";

function wireTuningCards(host, suggestions, states, paint, changed, agent = false) {
  host.querySelectorAll("[data-tuning-action]").forEach((button) => bind(button, "click", async () => {
    const s = suggestions[Number(button.closest("[data-tuning-card]").dataset.tuningCard)], key = suggestionKey(s);
    const state = states.get(key) || {}; if (state.busy) return;
    const action = button.dataset.tuningAction;
    state.busy = true; state.action = action; state.error = ""; states.set(key, state); paint();
    try {
      const projectPath = `/api/projects/${encodeURIComponent(s.apply.project)}`;
      let result;
      if (s.review && s.apply.planCheck) {
        result = await api(projectPath, { method: "PUT", body: { plan_critic: action === "apply" } });
      } else if (s.review) {
        result = action === "apply"
          ? await api(`${projectPath}/review-rule`, { method: "POST", body: { key: s.apply.key } })
          : await api(`/api/proposals/${encodeURIComponent(state.appliedId || s.apply.proposalId)}/reject`, { method: "POST", body: {} });
      } else {
        result = await api(`${projectPath}/tuning/${action}`, { method: "POST", body: action === "undo" ? { id: state.appliedId } : agent ? { changes: s.apply.changes } : { key: s.apply.key } });
      }
      if (action === "apply") { state.appliedId = result.proposal?.id || result.applied?.id || result.history?.at(-1)?.id || (s.review && s.apply.planCheck); state.undone = false; }
      else if (action === "undo") { delete state.appliedId; state.undone = true; }
      state.busy = false; await changed(s, result, action);
    } catch (e) { state.error = e.message; }
    finally { state.busy = false; paint(); }
  }));
}

function reviewsHtml(report) {
  const labels = { fixed: "Fixed", overruled: "Overruled", "arbiter-overruled": "Overruled by arbiter", withdrawn: "Withdrawn", foreman: "Foreman-caused", accepted: "Accepted", unresolved: "Unresolved" };
  const tasks = n => `${n} task${n === 1 ? "" : "s"}`;
  const metric = (name, value) => `<div><dt>${name}</dt><dd>${value}</dd></div>`;
  const cost = measure => `${measure.median == null ? "—" : measure.median.toLocaleString(undefined, { maximumFractionDigits: 1 })} (${measure.records} reviews, ${tasks(measure.tasks)})`;
  const cards = (heading, groups, label) => `<h3>${heading}</h3><div class="stack">${groups.map(g => `<details class="adv card"><summary class="prose">${esc(label(g))} (${tasks(g.tasks)})</summary>
    ${g.enough ? "" : '<p class="hint">Not enough reviews yet. About ten reviewed tasks are needed before these shares mean much.</p>'}
    <dl class="totals">${metric("Findings", g.findings + " (" + tasks(g.finding_tasks) + ")")}
    ${Object.entries(labels).map(([k, name]) => { const o = g.outcomes[k]; return metric(name, `${o.count}, ${Math.round(o.share * 100)}% (${tasks(o.tasks)})`); }).join("")}
    ${metric("Reused reviews", g.reused.count + " (" + tasks(g.reused.tasks) + ")")}
    ${metric("Median fix rounds", cost(g.fix_rounds))}${metric("Median fix minutes", cost(g.fix_minutes))}</dl></details>`).join("")}</div>`;
  return `<section class="sheet"><details class="adv" id="usage-reviews"><summary>Reviews</summary><p class="hint">See what happened to blocking findings and how many fix rounds and minutes each failed review cost. Each percentage is a share of all findings in that group.</p>${report?.by_project.length
    ? cards("Reviews by project", report.by_project, g => projectName(g.project)) + cards("Reviews by reviewer, model and effort", report.by_model, g => `${g.agent}, ${g.model || "Default model"}, ${g.effort || "Default effort"}`)
    : '<p class="empty">No reviews recorded yet for this period. They appear here after a task passes through review. Choose a longer period to see earlier reviews.</p>'}</details></section>`;
}

export const usage = {
    async load() {
      this.project = new URLSearchParams(location.search).get("project") || ""; this.days = 14; this.tuningStates = new Map(); this.appliedSuggestions = new Map();
      view.innerHTML = `<div class="page-head"><h1>Usage</h1><p class="lede">Tokens used by every agent run. Cached input is context the model had already seen, which costs far less.</p></div>
        <div class="card filters"><div><label for="u-p">Project</label><select id="u-p"><option value="">All projects</option>${store.overview.projects.map((p) => `<option value="${esc(p.id)}" ${p.id === this.project ? "selected" : ""}>${esc(p.name)}</option>`).join("")}</select></div>
        <div><label for="u-d">Period</label><select id="u-d"><option value="7">Last 7 days</option><option value="14" selected>Last 14 days</option><option value="30">Last 30 days</option><option value="0">All time</option></select></div></div>
        <p id="usage-progress" class="hint" role="status" hidden></p><div id="insights-body" class="stack"></div><div id="usage-body" class="stack"><p class="empty">Loading…</p></div>`;
      document.title = "Usage — Foreman";
      document.getElementById("u-p").addEventListener("change", (e) => { this.project = e.target.value; this.tuningStates.clear(); this.appliedSuggestions.clear(); history.replaceState(null, "", this.project ? `/usage?project=${this.project}` : "/usage"); this.refresh(); });
      document.getElementById("u-d").addEventListener("change", (e) => { this.days = Number(e.target.value); this.tuningStates.clear(); this.appliedSuggestions.clear(); this.refresh(); });
      await this.refresh();
    },
    async refresh() {
      const version = this.version = (this.version || 0) + 1;
      const progress = document.getElementById("usage-progress");
      if (progress) { progress.textContent = "Updating usage…"; progress.hidden = false; }
      const q = new URLSearchParams({ tz: Intl.DateTimeFormat().resolvedOptions().timeZone }); if (this.project) q.set("project", this.project);
      if (this.days) {
        const start = new Date(); start.setHours(0, 0, 0, 0); start.setDate(start.getDate() - this.days + 1);
        q.set("from", start.toISOString());
      }
      try { const [data, insights] = await Promise.all([api(`/api/usage?${q}`), api(`/api/insights?${new URLSearchParams({ project: this.project, days: String(this.days) })}`)]); if (version !== this.version) return; this.data = data; this.insights = insights; this.error = null; } catch (e) { if (version !== this.version) return; this.error = e.message; }
      if (progress) progress.hidden = true;
      this.paint();
    },
    paint() {
      const body = document.getElementById("usage-body"); if (!body) return;
      if (this.error) { patch(document.getElementById("insights-body"), ""); return patch(body, `<p class="inline-error" role="alert">${esc(this.error)}</p>`); }
      const suggestions = [...this.insights.suggestions];
      for (const [key, s] of this.appliedSuggestions) if (this.tuningStates.get(key)?.appliedId && (!this.project || s.apply.project === this.project)) {
        const index = suggestions.findIndex((item) => suggestionKey(item) === key);
        if (index >= 0) suggestions[index] = s; else suggestions.push(s);
      }
      const host = document.getElementById("insights-body");
      patch(host, insightsHtml({ ...this.insights, suggestions }, { project: this.project, states: this.tuningStates, allowDismiss: true, projectChip: (s) => (!this.project || s.review) && s.project ? `<p><a class="pchip" style="${pc(s.project)}" href="/p/${esc(s.project)}/settings">${pdot(s.project)}${esc(s.project_name || projectName(s.project))}</a></p>` : "" }));
      wireTuningCards(host, suggestions, this.tuningStates, () => this.paint(), async (s, result, action) => { if (action === "apply") this.appliedSuggestions.set(suggestionKey(s), s); await this.refresh(); });
      const { days, models, biggest, totals, builds } = this.data;
      const testNumber = (value) => value.toLocaleString(undefined, { maximumFractionDigits: 1 });
      const testCell = (stats) => stats ? `${stats.running == null ? "—" : testNumber(stats.running) + " min"} running<br>${stats.waiting == null ? "—" : testNumber(stats.waiting) + " min"} waiting<br>${testNumber(stats.runs)} runs` : "—";
      const testTime = section("Test minutes per task", null, `<p class="hint">For each project and test mode, this shows average minutes with test commands running, average minutes waiting for the first command to start, and average completed test checks per task.</p>${this.insights.project_test_minutes?.length
        ? `<div class="table-wrap"><table><thead><tr><th scope="col">Project</th><th scope="col" style="white-space:normal">Full suite</th><th scope="col" style="white-space:normal">Related tests only</th></tr></thead><tbody>${this.insights.project_test_minutes.map(row => `<tr><th scope="row" style="white-space:normal;overflow-wrap:anywhere">${esc(projectName(row.project))}</th>${[row.full, row.related].map(stats => `<td style="white-space:normal">${testCell(stats)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`
        : '<p class="empty">Complete a test check to start tracking time for its project.</p>'}`);
      const landing = this.insights.landing_minutes;
      const landingTime = landing ? section("Minutes from acceptance to landing", null, `<p class="hint">Median time until a task landed, including waiting and checks. Choose a longer period to see earlier landings.</p><dl class="totals">${[["Landed separately", landing.separate], ["Landed together", landing.together]].map(([label, group]) => `<div><dt>${label}</dt><dd>${group.median == null ? "—" : group.median.toLocaleString(undefined, { maximumFractionDigits: 1 }) + " min"}, ${group.tasks} task${group.tasks === 1 ? "" : "s"}</dd></div>`).join("")}</dl>`) : "";
      const appBuilds = section("App builds", null, `<p class="hint">Foreman compiles tasks that changed native files. Build time is counted separately from agent tokens.</p>${builds?.runs
        ? `<dl class="totals"><div><dt>Builds</dt><dd>${builds.runs}</dd></div><div><dt>Failed</dt><dd>${builds.failed}</dd></div><div><dt>Mac time</dt><dd>${buildTime(builds.ms)}</dd></div></dl>`
        : '<p class="empty">No app builds in this period. Choose a longer period to see earlier builds.</p>'}`);
      if (!totals.runs) return patch(body, `${allowanceSection(this.data)}${appBuilds}${testTime}${landingTime}${reviewsHtml(this.insights.reviews)}<p class="empty">Agent runs appear here after a task starts; choose a longer period to see earlier work.</p>`);
      const max = Math.max(...days.map((d) => d.i + d.o), 1);
      const stepModels = this.insights.by_step_model || [];
      const estimatedCost = (n) => n == null ? "—" : `≈ $${n.toFixed(2)}`;
      const cache = cacheUsage(this.data.cache);
      const share = (cache.ratio * 100).toFixed(1);
      const table = (head, rows, label) => `<div class="table-wrap"><table><thead><tr><th>${head}</th><th class="num">Runs</th><th class="num">In</th><th class="num">Cached</th><th class="num">Out</th></tr></thead><tbody>${rows.map((g) => `<tr><td>${label(g)}</td><td class="num">${g.runs}</td><td class="num">${tokens(g.i)}</td><td class="num">${tokens(g.c)}</td><td class="num">${tokens(g.o)}</td></tr>`).join("")}</tbody></table></div>`;
      patch(body, `
        ${this.project ? `<p><a class="pchip" style="${pc(this.project)}" href="/p/${esc(this.project)}">${pdot(this.project)}${esc(projectName(this.project))}</a></p>` : ""}
        <dl class="totals"><div class="tone-quiet"><dt>Runs</dt><dd>${totals.runs}</dd></div><div class="tone-info"><dt>Input</dt><dd>${tokens(cache.input)}</dd></div><div class="tone-good"><dt>Cache-hit ratio</dt><dd>${share}%</dd></div><div class="tone-info"><dt>Tokens out</dt><dd>${tokens(totals.output)}</dd></div><div class="tone-info"><dt>Cache read</dt><dd>${tokens(cache.read)}</dd></div><div class="tone-info"><dt>Cache write</dt><dd>${tokens(cache.write)}</dd></div><div class="tone-good"><dt>Tokens saved</dt><dd>${tokens(cache.saved)}</dd></div>${cache.dollars !== null ? `<div class="tone-good"><dt>Est. saving</dt><dd>≈ $${cache.dollars.toFixed(2)}</dd></div>` : ""}</dl>
        <p class="hint">Estimate from list prices using five-minute cache writes; unknown models show tokens only and are excluded from the dollar total. Older runs did not record cache writes.</p>
        ${allowanceSection(this.data)}
        ${appBuilds}${testTime}${landingTime}
        ${reviewsHtml(this.insights.reviews)}
        ${section("By day", null, `<div class="table-wrap"><table><thead><tr><th>Day</th><th class="bar-column">Tokens</th><th class="num">Total</th><th class="num">Runs</th></tr></thead><tbody>${days.map((d) => `<tr><td>${esc(dayLabel(d.k))}</td><td><span class="bar" style="width:${Math.max(1, Math.round(((d.i + d.o) / max) * 100))}%"></span></td><td class="num">${tokens(d.i + d.o)}</td><td class="num">${d.runs}</td></tr>`).join("")}</tbody></table></div>`)}
        ${section("By agent and model", null, table("Agent and model", models, (g) => esc(g.k)))}
        ${section("Biggest tasks", null, table("Task", biggest, (g) => { if (g.k.startsWith("source:")) return "Source summary"; if (g.k.startsWith("map:")) return esc(this.data.titles?.[g.k] || "Project map (mapping)"); const p = !this.project && g.project; return `<span style="white-space:normal">${p ? `<a class="pchip" style="${pc(p)}" href="/p/${esc(p)}">${pdot(p)}${esc(projectName(p))}</a> ` : ""}<a href="/t/${esc(g.k)}">${tnum(g.k)}${esc(this.data.titles?.[g.k] || knownTasks.get(g.k)?.title || "Task")}</a></span>`; }))}
        <section class="sheet"><details class="adv" id="effort-outcomes"><summary>Effort outcomes by task</summary>
          <p class="hint">Each task counts once per step, using its first effort for that step. Accepted tasks finished without owner changes or review and check fixes. Tokens include every run, including retries and fixes.</p>
          ${this.insights.effort_outcomes?.length ? `<ul class="rows">${this.insights.effort_outcomes.map(g => `<li><div><strong>${esc(g.size)}, ${esc(g.step === "critic" ? "Plan check" : g.step)}, ${esc(g.agent)} ${esc(g.model || "default")}, ${esc(g.effort || "Agent default")}</strong><p>${outcomeText(g)}</p>${g.enough ? "" : '<p class="hint">Not enough evidence yet. Five finished tasks are needed.</p>'}</div></li>`).join("")}</ul>` : '<p class="empty">Not enough evidence yet. Finish tasks or choose a longer period to see outcomes.</p>'}
        </details></section>
        <section class="sheet"><details class="adv" id="usage-by-step" ${this.stepOpen ? "open" : ""}><summary>By step, model and effort (${stepModels.length} groups)</summary>
          <p class="hint">Costs are client-side estimates from the agent SDK, not billing. Runs without a cost or turn count are left out of those columns. Success means the task landed without a fix round or owner change; only runs on done or cancelled tasks count. Few runs mean the comparison is weak.</p>
          <div class="table-wrap"><table><thead><tr><th>Step</th><th>Agent and model</th><th>Effort</th><th class="num">Runs</th><th class="num">Median est. cost</th><th class="num">Total est. cost</th><th class="num">Median out</th><th class="num">Median turns</th><th class="num">Success</th></tr></thead><tbody>${stepModels.map((g) => `<tr><td>${esc(g.step === "critic" ? "Plan check" : g.step)}</td><td>${esc(g.model)}</td><td>${esc(g.effort ?? "Not recorded")}</td><td class="num">${g.runs}</td><td class="num">${estimatedCost(g.median_cost)}</td><td class="num">${estimatedCost(g.total_cost)}</td><td class="num">${g.median_output == null ? "—" : tokens(g.median_output)}</td><td class="num">${g.median_turns ?? "—"}</td><td class="num">${g.success_rate == null ? "—" : `${Math.round(g.success_rate * 100)}%`}</td></tr>`).join("")}</tbody></table></div>
        </details></section>`);
      document.getElementById("usage-by-step").ontoggle = e => { this.stepOpen = e.target.open; };
    },
};
