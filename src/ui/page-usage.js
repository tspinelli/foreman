import { buildTime } from "./ui-helpers.js";
import { view, store, patch, pc, pdot, projectName, bind, allowanceSection, tnum, knownTasks, MODELS } from "./app.js";
import { esc, api, cacheUsage, section, tokens, dayLabel } from "./view-helpers.js";
import { outcomeText, insightsHtml, stepName, suggestionsHtml, suggestionKey } from "./insights.js";
import { stageTimeBar } from "./stage-rail.js";

const periods = [[7, "7 days"], [14, "14 days"], [30, "30 days"], [0, "All time"]];
const breakdowns = [["step", "By step"], ["model", "By model"], ["project", "By project"]];
const percent = value => `${Math.round(value * 100)}%`;
const compact = value => value >= 1e6 ? `${(value / 1e6).toFixed(1)}M` : tokens(Math.round(value));
function duration(ms) {
  if (ms > 0 && ms < 1000) return "Under 1 s";
  if (ms < 60000) return `${+(ms / 1000).toFixed(1)} s`;
  if (ms < 3600000) return `${+(ms / 60000).toFixed(1)} min`;
  return `${+(ms / 3600000).toFixed(1)} h`;
}
const timeSplit = (work, wait) => [
  work > 0 ? `${duration(work)} working` : "No working time",
  wait > 0 ? `${duration(wait)} waiting` : "no waiting time",
].join(", ");
const choices = (label, key, options, selected) => `<div class="usage-choices" role="group" aria-label="${label}">${options.map(([value, text]) =>
  `<button class="quiet" type="button" data-usage-${key}="${value}" aria-pressed="${value === selected}">${text}</button>`).join("")}</div>`;
const disclosure = (title, content) => `<section class="card" data-key="${esc(title)}"><details class="adv"><summary>${esc(title)}</summary>${content}</details></section>`;
const modelName = label => {
  const [agent, ...parts] = label.split(" ");
  const model = parts.join(" ");
  const name = MODELS[agent]?.find(option => option.id === model)?.name;
  return `${agent === "codex" ? "Codex" : "Claude"}, ${name || (model === "default" || model === "subscription-default" ? "Default model" : model)}`;
};

function usageFigures(h, days) {
  const delta = h.change === null ? (days ? "No comparable previous period" : "All time has no previous period")
    : h.change === 0 ? "Same as the previous period" : `${percent(Math.abs(h.change))} ${h.change > 0 ? "higher" : "lower"} than the previous period`;
  const metric = (label, value, hint) => `<div><dt>${label}</dt><dd>${value}</dd><p class="hint">${hint}</p></div>`;
  return `<dl class="totals usage-figures">
    ${metric("New tokens", compact(h.new_tokens), "New input plus output. Cached input is excluded.")}
    ${metric("Tokens per landed task", h.tokens_per_landed == null ? "—" : compact(h.tokens_per_landed), delta + ". Counts tokens used this period by tasks that landed this period.")}
    ${metric("Share spent on rework", h.rework_share == null ? "—" : percent(h.rework_share), "Fix rounds and changes you requested.")}
    ${metric("Average time per task", h.average_time ? duration(h.average_time.working_ms + h.average_time.waiting_ms) : "—",
      h.average_time ? `${timeSplit(h.average_time.working_ms, h.average_time.waiting_ms)} per landed task.` : "Land a task to see its working and waiting time.")}
  </dl>`;
}

function dayChart(days, cached = false) {
  const label = cached ? "cached input tokens" : "new tokens";
  const rows = [...days].reverse().map(d => ({ date: d.k, total: cached ? d.c : d.i - d.c + d.o }));
  const peak = rows.reduce((best, row) => !best || row.total > best.total ? row : best, null);
  const chart = peak?.total > 0
    ? `<p class="hint">${cached ? "Most cached input" : "Busiest day"}: ${esc(dayLabel(peak.date))}, ${compact(peak.total)} ${label}.</p>
      <ol class="usage-day-bars" role="list" aria-label="${label} by recorded day">${rows.map(row =>
        `<li><span class="sr-only">${esc(row.date)}, ${row.total.toLocaleString()} ${label}</span><span aria-hidden="true" title="${esc(row.date)}, ${compact(row.total)} ${label}" style="height:${100 * row.total / peak.total}%"></span></li>`).join("")}</ol>
      <div class="usage-chart-dates hint" aria-hidden="true"><span>${esc(dayLabel(rows[0].date))}</span>${rows.length > 1 ? `<span>${esc(dayLabel(rows.at(-1).date))}</span>` : ""}</div>`
    : '<p class="empty">No new tokens recorded. Choose a longer period to see earlier work.</p>';
  return cached ? `<details class="adv"><summary>Cached input by day</summary>${chart}</details>`
    : `<section class="card stack"><h2>Tokens by day</h2>${chart}</section>`;
}

function savedCard(data, cache) {
  const cacheActivity = (data.cache ?? []).filter(row => row.tokens.cached || row.tokens.written);
  const { dollars } = cacheUsage(cacheActivity);
  const cantTell = "Can't tell yet";
  const amount = dollars !== null ? `${dollars < 0 ? "-" : ""}$${Math.abs(dollars).toFixed(2)}`
    : cacheActivity.length ? "List prices unavailable" : cantTell;
  const cacheHint = dollars !== null
    ? "Estimates use known list prices for cache hits and five-minute writes, with Opus 5.5 rates for runs recorded as Opus. Older runs may lack write counts."
    : cacheActivity.length ? "Foreman has no list prices for the models with cache activity in this period."
    : "No cache hits or writes were recorded. Choose a longer period to see earlier work.";
  const number = value => value.toLocaleString(undefined, { maximumFractionDigits: 1 });
  const whole = value => value.toLocaleString(undefined, { maximumFractionDigits: 0 });
  const activity = group => `offered in ${whole(group.offered)} runs, opened in ${whole(group.opened)}`;
  const labels = { reads: ["file read", "file reads"], searches: ["search", "searches"], tokens: ["new token", "new tokens"], minutes: ["minute", "minutes"], fixes: ["fix round", "fix rounds"] };
  const comparison = group => {
    const differences = Object.entries(group.difference ?? {}).filter(([, value]) => value !== null);
    const counts = `${whole(group.offered)} with, ${whole(group.withheld)} without`;
    if (!differences.length) return `can't tell yet (${counts})`;
    const values = differences.map(([key, value]) => `${value > 0 ? "+" : ""}${whole(value)} ${labels[key][Math.abs(value) === 1 ? 0 : 1]}`);
    const missing = Object.keys(group.difference).filter(key => group.difference[key] === null).map(key => labels[key][1]);
    return `${values.join(", ")} (${counts}${missing.length ? `, can't tell yet for ${missing.join(" and ")}` : ""})`;
  };
  const projects = (data.context_usage ?? []).map(row => ({ ...row, name: projectName(row.project) }));
  projects.sort((a, b) => a.name.localeCompare(b.name));
  return `<section class="card stack" id="usage-saved"><h2>Saved</h2>
    <section><h3 class="sec-head">AI cache</h3>
      <dl class="totals usage-figures">
        <div><dt>Cached input tokens</dt><dd>${data.totals.input ? number(cache.read) : cantTell}</dd></div>
        <div><dt>Share of input cached</dt><dd>${data.totals.input ? `${(cache.ratio * 100).toFixed(1)}%` : cantTell}</dd></div>
        <div><dt>Estimated net cache savings</dt><dd>${amount}</dd></div>
      </dl>
      <p class="hint">${cacheHint}</p>
      ${cache.read > 0 ? dayChart(data.days, true) : ""}
    </section>
    <section><h3>Notes and map</h3>
      <p class="hint">Offers and openings count only recorded first coding runs in the selected dates. The map trial includes finished tasks across all dates. Each comparison matches tasks by size, with changes shown for the group that received the list. The first-run comparison needs 5 matched runs on each side and the trial needs 15 matched tasks on each side.</p>
      ${projects.length ? `<ul class="rows flat usage-context">${projects.map(row => `<li><p>
        <strong>${esc(row.name)}</strong> — notes ${activity(row.notes)} and map ${activity(row.map)}, with first coding runs showing ${comparison(row)}${row.trial ? ` and the map trial showing ${comparison(row.trial)}` : ""}.
      </p></li>`).join("")}</ul>` : `<p class="empty">${cantTell}. Add a project and finish a coding run to see activity here.</p>`}
    </section>
  </section>`;
}

function timeChart(stages) {
  const longest = stages.reduce((best, stage) => !best || stage.waiting_ms > best.waiting_ms ? stage : best, null);
  const max = Math.max(1, ...stages.map(stage => stage.working_ms + stage.waiting_ms));
  return `<section class="card stack"><h2>Where the time went</h2>${stages.length
    ? `<p class="hint">${longest.waiting_ms ? `${esc(longest.name)} waited longest, at ${duration(longest.waiting_ms)} across landed tasks.` : "No waiting time was recorded for these tasks."}</p>
      <ul class="usage-time-legend hint" aria-label="Stage time legend"><li>Working</li><li>Waiting</li></ul>
      <ul class="ins-bars">${stages.map(stage => stageTimeBar(stage, max, esc, timeSplit)).join("")}</ul>`
    : '<p class="empty">No tasks landed in this period. Choose a longer period to see earlier work.</p>'}</section>`;
}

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
      this.project = new URLSearchParams(location.search).get("project") || ""; this.days = 14; this.breakdown = "step"; this.tuningStates = new Map(); this.appliedSuggestions = new Map();
      view.innerHTML = `<div class="page-head"><h1>Usage</h1><p class="lede">See how many new tokens Foreman used and where tasks spent their time.</p></div>
        <div class="card filters"><div><label for="u-p">Project</label><select id="u-p"><option value="">All projects</option>${store.overview.projects.map((p) => `<option value="${esc(p.id)}" ${p.id === this.project ? "selected" : ""}>${esc(p.name)}</option>`).join("")}</select></div>
        <div><span class="hint">Period</span>${choices("Usage period", "period", periods, this.days)}</div></div>
        <p id="usage-progress" class="hint" role="status" hidden></p><div id="usage-headlines" class="stack"></div><div id="usage-breakdown"></div><div id="usage-time"></div>
        <div id="insights-body" class="stack"></div><div id="usage-body" class="stack"><p class="empty">Loading…</p></div>`;
      document.title = "Usage — Foreman";
      document.getElementById("u-p").addEventListener("change", (e) => { this.project = e.target.value; this.tuningStates.clear(); this.appliedSuggestions.clear(); history.replaceState(null, "", this.project ? `/usage?project=${encodeURIComponent(this.project)}` : "/usage"); this.refresh(); });
      view.querySelectorAll("[data-usage-period]").forEach(button => bind(button, "click", () => {
        const days = Number(button.dataset.usagePeriod);
        if (days === this.days) return;
        this.days = days;
        view.querySelectorAll("[data-usage-period]").forEach(option => option.setAttribute("aria-pressed", String(option === button)));
        this.tuningStates.clear(); this.appliedSuggestions.clear(); this.refresh();
      }));
      await this.refresh();
    },
    async refresh() {
      const version = this.version = (this.version || 0) + 1;
      const progress = document.getElementById("usage-progress");
      if (progress) { progress.textContent = "Updating usage…"; progress.hidden = false; }
      const now = new Date();
      const q = new URLSearchParams({ tz: Intl.DateTimeFormat().resolvedOptions().timeZone, to: now.toISOString() }); if (this.project) q.set("project", this.project);
      if (this.days) {
        const start = new Date(now); start.setHours(0, 0, 0, 0); start.setDate(start.getDate() - this.days + 1);
        q.set("from", start.toISOString());
        start.setDate(start.getDate() - this.days);
        q.set("previousFrom", start.toISOString());
      }
      try { const [data, insights] = await Promise.all([api(`/api/usage?${q}`), api(`/api/insights?${new URLSearchParams({ ...Object.fromEntries(q), dashboard: "1", days: String(this.days) })}`)]); if (version !== this.version) return; this.data = data; this.insights = insights; this.error = null; } catch (e) { if (version !== this.version) return; this.error = e.message; }
      if (progress) progress.hidden = true;
      this.paint();
    },
    paintBreakdown() {
      const host = document.getElementById("usage-breakdown");
      const rows = this.insights[`by_${this.breakdown}`];
      patch(host, `<section class="card stack"><h2>Where the tokens went</h2>
        ${choices("Token breakdown", "breakdown", breakdowns, this.breakdown)}
        <div aria-live="polite">${rows.length ? `<ul class="ins-bars">${rows.map(row => {
          const label = this.breakdown === "step" ? stepName(row.label) : this.breakdown === "model" ? modelName(row.label) : row.label;
          return `<li><div><span>${row.project ? pdot(row.project) : ""}${esc(label)}</span><span class="hint">${compact(row.new_tokens)} tokens (${percent(row.share)})</span></div>
            <div class="ins-track" aria-hidden="true"><span style="width:${row.share * 100}%"></span></div></li>`;
        }).join("")}</ul>` : '<p class="empty">No tokens recorded. Choose a longer period to see earlier work.</p>'}</div></section>`);
      host.querySelectorAll("[data-usage-breakdown]").forEach(button => bind(button, "click", () => {
        this.breakdown = button.dataset.usageBreakdown;
        usage.paintBreakdown.call(this);
        host.querySelector(`[data-usage-breakdown="${this.breakdown}"]`).focus();
      }));
    },
    paint() {
      const body = document.getElementById("usage-body"); if (!body) return;
      if (this.error) {
        for (const id of ["usage-headlines", "usage-breakdown", "usage-time", "insights-body"]) patch(document.getElementById(id), "");
        return patch(body, `<p class="inline-error" role="alert">${esc(this.error)} Choose another filter or reload Usage to try again.</p>`);
      }
      const { headlines } = this.insights;
      const cache = cacheUsage(this.data.cache ?? []);
      patch(document.getElementById("usage-headlines"), usageFigures(headlines, this.days) + savedCard(this.data, cache) + dayChart(this.data.days));
      usage.paintBreakdown.call(this);
      patch(document.getElementById("usage-time"), timeChart(headlines.stages));
      const suggestions = [...this.insights.suggestions];
      for (const [key, s] of this.appliedSuggestions) if (this.tuningStates.get(key)?.appliedId && (!this.project || s.apply.project === this.project)) {
        const index = suggestions.findIndex((item) => suggestionKey(item) === key);
        if (index >= 0) suggestions[index] = s; else suggestions.push(s);
      }
      const host = document.getElementById("insights-body");
      const options = { project: this.project, states: this.tuningStates, allowDismiss: true, quietApply: true, projectChip: (s) => (!this.project || s.review) && s.project ? `<p><a class="pchip" style="${pc(s.project)}" href="/p/${esc(s.project)}/settings">${pdot(s.project)}${esc(s.project_name || projectName(s.project))}</a></p>` : "" };
      patch(host, section("Suggestions", null, suggestionsHtml(suggestions, options)) + insightsHtml(this.insights, options));
      wireTuningCards(host, suggestions, this.tuningStates, () => this.paint(), async (s, result, action) => { if (action === "apply") this.appliedSuggestions.set(suggestionKey(s), s); await this.refresh(); });
      const { days, models, biggest, totals, builds } = this.data;
      const testNumber = (value) => value.toLocaleString(undefined, { maximumFractionDigits: 1 });
      const testCell = (stats) => stats ? `${stats.running == null ? "—" : testNumber(stats.running) + " min"} running<br>${stats.waiting == null ? "—" : testNumber(stats.waiting) + " min"} waiting<br>${testNumber(stats.runs)} runs` : "—";
      const testTime = disclosure("Test minutes per task", `<p class="hint">For each project and test mode, this shows average minutes with test commands running, average minutes waiting for the first command to start, and average completed test checks per task.</p>${this.insights.project_test_minutes?.length
        ? `<div class="table-wrap"><table><thead><tr><th scope="col">Project</th><th scope="col" style="white-space:normal">Full suite</th><th scope="col" style="white-space:normal">Related tests only</th></tr></thead><tbody>${this.insights.project_test_minutes.map(row => `<tr><th scope="row" style="white-space:normal;overflow-wrap:anywhere">${esc(projectName(row.project))}</th>${[row.full, row.related].map(stats => `<td style="white-space:normal">${testCell(stats)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`
        : '<p class="empty">Complete a test check to start tracking time for its project.</p>'}`);
      const landing = this.insights.landing_minutes;
      const landingTime = landing ? disclosure("Minutes from acceptance to landing", `<p class="hint">Median time until a task landed, including waiting and checks. Choose a longer period to see earlier landings.</p><dl class="totals">${[["Landed separately", landing.separate], ["Landed together", landing.together]].map(([label, group]) => `<div><dt>${label}</dt><dd>${group.median == null ? "—" : group.median.toLocaleString(undefined, { maximumFractionDigits: 1 }) + " min"}, ${group.tasks} task${group.tasks === 1 ? "" : "s"}</dd></div>`).join("")}</dl>`) : "";
      const appBuilds = disclosure("App builds", `<p class="hint">Foreman compiles tasks that changed native files. Build time is counted separately from agent tokens.</p>${builds?.runs
        ? `<dl class="totals"><div><dt>Builds</dt><dd>${builds.runs}</dd></div><div><dt>Failed</dt><dd>${builds.failed}</dd></div><div><dt>Mac time</dt><dd>${buildTime(builds.ms)}</dd></div></dl>`
        : '<p class="empty">No app builds in this period. Choose a longer period to see earlier builds.</p>'}`);
      const stepModels = this.insights.by_step_model || [];
      const estimatedCost = (n) => n == null ? "—" : `≈ $${n.toFixed(2)}`;
      const table = (head, rows, label) => rows.length ? `<div class="table-wrap"><table><thead><tr><th>${head}</th><th class="num">Runs</th><th class="num">In</th><th class="num">Cached</th><th class="num">Out</th></tr></thead><tbody>${rows.map((g) => `<tr><td>${label(g)}</td><td class="num">${g.runs}</td><td class="num">${tokens(g.i)}</td><td class="num">${tokens(g.c)}</td><td class="num">${tokens(g.o)}</td></tr>`).join("")}</tbody></table></div>` : '<p class="empty">No runs recorded. Choose a longer period to see earlier work.</p>';
      patch(body, `
        ${this.project ? `<p><a class="pchip" style="${pc(this.project)}" href="/p/${esc(this.project)}">${pdot(this.project)}${esc(projectName(this.project))}</a></p>` : ""}
        ${disclosure("Token and cache totals", `<dl class="totals"><div class="tone-quiet"><dt>Runs</dt><dd>${totals.runs}</dd></div><div class="tone-info"><dt>Uncached input</dt><dd>${tokens(cache.input)}</dd></div><div class="tone-info"><dt>Tokens out</dt><dd>${tokens(totals.output)}</dd></div><div class="tone-info"><dt>Cache write</dt><dd>${tokens(cache.write)}</dd></div></dl>`)}
        ${disclosure("Allowance", allowanceSection(this.data))}
        ${appBuilds}${testTime}${landingTime}
        ${reviewsHtml(this.insights.reviews)}
        ${disclosure("By day table", days.length ? `<div class="table-wrap"><table><thead><tr><th>Day</th><th class="num">New tokens</th><th class="num">Runs</th></tr></thead><tbody>${days.map((d) => `<tr><td>${esc(dayLabel(d.k))}</td><td class="num">${compact(d.i - d.c + d.o)}</td><td class="num">${d.runs}</td></tr>`).join("")}</tbody></table></div>` : '<p class="empty">No daily totals yet. Choose a longer period to see earlier work.</p>')}
        ${disclosure("By agent and model", table("Agent and model", models, (g) => esc(g.k)))}
        ${disclosure("Biggest tasks", table("Task", biggest, (g) => { if (g.k.startsWith("source:")) return "Source summary"; if (g.k.startsWith("map:")) return esc(this.data.titles?.[g.k] || "Project map (mapping)"); const p = !this.project && g.project; return `<span style="white-space:normal">${p ? `<a class="pchip" style="${pc(p)}" href="/p/${esc(p)}">${pdot(p)}${esc(projectName(p))}</a> ` : ""}<a href="/t/${esc(g.k)}">${tnum(g.k)}${esc(this.data.titles?.[g.k] || knownTasks.get(g.k)?.title || "Task")}</a></span>`; }))}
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
