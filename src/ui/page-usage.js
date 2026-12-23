import { figure, short } from "./number-format.js";
import { usageFigures, savings } from "./usage-tiles.js";
import { view, store, patch, pc, pdot, projectName, bind, allowanceSection, tnum, knownTasks, MODELS } from "./app.js";
import { esc, api, cacheUsage, dayLabel } from "./view-helpers.js";
import { outcomeText, insightsHtml, stepName, suggestionsHtml, suggestionKey } from "./insights.js";
import { stageTimeBar } from "./stage-rail.js";
import { loadLowRiskUsage } from "./low-risk.js";

const periods = [[7, "7 days"], [14, "14 days"], [30, "30 days"], [0, "All time"]];
const breakdowns = [["step", "By step"], ["model", "By model"], ["project", "By project"]];
const timeSplit = (work, wait) => [
  work > 0 ? `${figure(work, "time")} working` : "No working time",
  wait > 0 ? `${figure(wait, "time")} waiting` : "no waiting time",
].join(", ");
const choices = (label, key, options, selected) => `<div class="usage-choices" role="group" aria-label="${label}">${options.map(([value, text]) =>
  `<button class="quiet" type="button" data-usage-${key}="${value}" aria-pressed="${value === selected}">${text}</button>`).join("")}</div>`;
const details = (title, content, id) => `<details class="adv"${id ? ` id="${id}"` : ""}><summary>${esc(title)}</summary>${content}</details>`;
const modelName = label => {
  const [agent, ...parts] = label.split(" ");
  const model = parts.join(" ");
  const name = MODELS[agent]?.find(option => option.id === model)?.name;
  return `${agent === "codex" ? "Codex" : "Claude"}, ${name || (model === "default" || model === "subscription-default" ? "Default model" : model)}`;
};

function dayChart(days, cached = false) {
  const label = cached ? "cached input tokens" : "new tokens";
  const rows = [...days].reverse().map(d => ({ date: d.k, total: cached ? d.c : d.i - d.c + d.o }));
  const peak = rows.reduce((best, row) => !best || row.total > best.total ? row : best, null);
  const stride = Math.max(1, Math.ceil(rows.length / 4));
  const dateLabel = date => new Date(date + "T12:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric" });
  const detail = row => esc(`${dateLabel(row.date)}: ${row.total.toLocaleString()} ${label}`);
  const chart = peak?.total > 0
    ? `${cached ? `<p class="hint">Most cached input: ${esc(peak.date)}, ${figure(peak.total)} ${label}.</p>` : ""}
      <div class="usage-plot"><div class="hint usage-axis">${[peak.total, peak.total / 2, 0].map(value => `<span>${short(value)}</span>`).join("")}</div>
      <div class="usage-day-plot">
        <ol class="usage-day-bars" ${cached ? `role="list" aria-label="${label} by recorded day"` : 'aria-hidden="true"'}>${rows.map(row => {
          const size = `--bar-size:${100 * row.total / peak.total}%`;
          if (cached) {
            const text = esc(`${row.date}, ${row.total.toLocaleString()} ${label}`);
            return `<li><button type="button" aria-label="${text}" style="${size}"></button></li>`;
          }
          return `<li${row === peak ? " data-selected" : ""} data-day-value="${detail(row)}"><span style="${size}"></span></li>`;
        }).join("")}</ol>
        ${cached ? "" : `<input type="range" id="usage-day-slider" aria-label="New tokens by day" min="0" max="${rows.length - 1}" step="1"
          value="${rows.indexOf(peak)}" aria-valuetext="${detail(peak)}">`}
      </div><div></div><div class="usage-chart-dates hint" style="grid-template-columns:repeat(${rows.length},minmax(0,1fr))">
        ${rows.map((row, i) => i % stride === 0 ? `<span style="grid-column:${i + 1};justify-self:${i && i >= rows.length - stride ? "end" : "start"}">${dateLabel(row.date)}</span>` : "").join("")}</div></div>
      ${cached ? "" : `<p class="hint" id="usage-day-value">${detail(peak)}</p>`}`
    : '<p class="empty">No tokens recorded. Choose a longer period to see earlier work.</p>';
  return cached ? `<details class="adv"><summary>Cached input by day</summary>${chart}</details>`
    : `<section class="card stack"><h2>Tokens by day</h2>${chart}</section>`;
}

function bindDayChart(slider, readout) {
  if (!slider) return;
  const bars = slider.previousElementSibling.children;
  let selected = Array.from(bars).find(bar => bar.hasAttribute("data-selected"));
  const selectDay = () => {
    const bar = bars[slider.valueAsNumber];
    selected?.removeAttribute("data-selected");
    bar.setAttribute("data-selected", "");
    selected = bar;
    slider.setAttribute("aria-valuetext", bar.dataset.dayValue);
    readout.textContent = bar.dataset.dayValue;
  };
  const selectPointerDay = event => {
    const { left, width } = slider.getBoundingClientRect();
    const index = Math.floor((event.clientX - left) / width * bars.length);
    slider.valueAsNumber = Math.max(0, Math.min(bars.length - 1, index));
    selectDay();
  };
  bind(slider, "input", selectDay);
  bind(slider, "pointerdown", event => {
    if (!event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    slider.focus({ preventScroll: true });
    slider.setPointerCapture(event.pointerId);
    selectPointerDay(event);
  });
  bind(slider, "pointermove", event => {
    if (event.pointerType === "mouse" || slider.hasPointerCapture(event.pointerId)) selectPointerDay(event);
  });
  selectDay();
}

function savedDetails(data, cache, project) {
  const cacheActivity = (data.cache ?? []).filter(row => row.tokens.cached || row.tokens.written);
  const dollars = savings(data.cache);
  const cantTell = "Can't tell yet";
  const amount = dollars !== null ? figure(dollars, "money")
    : cacheActivity.length ? "List prices unavailable" : cantTell;
  const cacheHint = dollars !== null
    ? "This compares API list prices with and without caching. Subscription charges are unchanged. The estimate includes known five-minute write prices and uses Opus 5.5 prices for runs recorded as Opus. Older runs may lack write counts."
    : cacheActivity.length ? "Foreman has no list prices for the models with cache activity in this period."
    : "No cache hits or writes were recorded. Choose a longer period to see earlier work.";
  const activity = group => `offered in ${figure(group.offered)} ${group.offered === 1 ? "run" : "runs"}, opened in ${figure(group.opened)} ${group.opened === 1 ? "run" : "runs"}`;
  const labels = { reads: ["file read", "file reads"], searches: ["search", "searches"], tokens: ["new token", "new tokens"], minutes: ["minute", "minutes"], fixes: ["fix round", "fix rounds"] };
  const comparison = group => {
    const differences = Object.entries(group.difference ?? {}).filter(([, value]) => value !== null);
    const counts = `${figure(group.offered)} with, ${figure(group.withheld)} without`;
    if (!differences.length) return `can't tell yet (${counts})`;
    const values = differences.map(([key, value]) => `${value > 0 ? "+" : ""}${figure(value)} ${labels[key][Math.abs(value) === 1 ? 0 : 1]}`);
    const missing = Object.keys(group.difference).filter(key => group.difference[key] === null).map(key => labels[key][1]);
    return `${values.join(", ")} (${counts}${missing.length ? `, can't tell yet for ${missing.join(" and ")}` : ""})`;
  };
  const projects = (data.context_usage ?? []).map(row => ({ ...row, name: projectName(row.project) }));
  projects.sort((a, b) => a.name.localeCompare(b.name));
  const verdict = row => {
    const tokens = row.difference?.tokens;
    if (row.offered < 15 || row.withheld < 15 || !Number.isFinite(tokens)) return "Too few comparable runs to tell";
    if (!tokens) return "Comparable runs used the same number of new tokens";
    return `Runs offered notes or map used ${tokens > 0 ? "more" : "fewer"} new tokens`;
  };
  return `<details class="adv" id="usage-saved"><summary>Cache, notes and map (${projects.length} projects)</summary>
    <section><h3 class="sec-head">AI cache</h3>
      <dl class="totals usage-figures">
        <div><dt>Cached input tokens</dt><dd>${data.totals.input ? figure(cache.read) : cantTell}</dd></div>
        <div><dt>Share of input cached</dt><dd>${data.totals.input ? figure(cache.ratio, "percent") : cantTell}</dd></div>
        <div><dt>Estimated API cache price difference</dt><dd>${amount}</dd></div>
      </dl>
      <p class="hint">${cacheHint}</p>
      ${cache.read > 0 ? dayChart(data.days, true) : ""}
    </section>
    <section><h3>Notes and map</h3>
      ${project ? "" : '<p class="hint">Choose a project to see whether its notes and map help.</p>'}
      <p class="hint">Offers and openings count only recorded first coding runs in the selected dates. The map trial includes finished tasks across all dates. Each comparison matches tasks by size, with changes shown for the group that received the list.
        The numbers for first runs need at least 5 matched runs on each side. A project summary needs at least 15 recorded runs on each side. The map trial needs 15 matched tasks on each side.</p>
      ${projects.map(row => `<details class="adv"><summary><strong>${esc(row.name)}</strong>. ${verdict(row)}</summary>
        <p>Notes in the selected period: ${activity(row.notes)}. Map: ${activity(row.map)}.</p>
        <p>First coding runs: ${comparison(row)}.</p>
        <p>Map trial across all dates: ${row.trial ? comparison(row.trial) : cantTell}.</p></details>`).join("")}
      ${projects.length ? "" : `<p class="empty">${cantTell}. Add a project and finish a coding run to see activity here.</p>`}
    </section>
  </details>`;
}

function usageReadings({ metrics, titles }) {
  const { cache, runs } = metrics;
  const cacheRows = (rows, field) => rows.length ? `<ul class="rows">${rows.map(row => `<li>
    <div><strong>${row.agent === "codex" ? "Codex" : "Claude"}, ${esc(stepName(row.step))}</strong>
    ${field === "rate" && row.low ? `<p class="hint">Below recent average (${figure(row.baseline, "percent")})</p>` : ""}</div>
    <span>${row[field] === null ? "Not available" : figure(row[field], "percent")}</span></li>`).join("")}</ul>`
    : '<p class="empty">No readings in this period. Choose a longer period or check after more agent runs.</p>';
  return details(runs.median === null ? "Run and cache readings (no task runs)" : `Run and cache readings (median ${short(runs.median)} runs per task)`,
    `<details class="adv"><summary>Cache hit rate by provider and step</summary>
    <p class="hint">Share of input tokens read from cache. A drop of at least 10 percentage points is marked against the same provider and step in the 30 days before the selected period. All time has no prior period.</p>
    ${cacheRows(cache.filter(row => row.rate !== null), "rate")}</details>
    <details class="adv"><summary>Cache on new sessions</summary><p class="hint">Share of input read from cache on the first request of a new Claude session, available for runs recorded after tracking starts. Codex reports only whole-run totals.</p>
    ${cacheRows(cache.filter(row => row.first !== null || row.agent === "codex"), "first")}</details>
    <details class="adv" data-key="runs-per-task"><summary>Runs per task</summary>
    <p class="hint">Counts agent runs recorded in the selected period for each task with activity.</p>
    ${runs.median === null ? '<p class="empty">No task runs in this period. Choose a longer period to see earlier runs.</p>' :
    `<dl class="totals"><div><dt>Median</dt><dd>${figure(runs.median)}</dd></div>
    <div><dt>90th percentile</dt><dd>${figure(runs.p90)}</dd></div></dl>
    ${runs.above15.length ? `<details class="adv"><summary>Tasks above 15 runs (${figure(runs.above15.length)})</summary>
      <ul class="rows">${runs.above15.map(row => `<li><div class="prose"><a href="/t/${encodeURIComponent(row.task)}">${tnum(row.task)}${esc(titles[row.task] || row.task)}</a>
      <p class="hint">${esc(projectName(row.project))}</p></div><span>${figure(row.runs)} runs</span></li>`).join("")}</ul></details>`
      : '<p class="hint">No tasks above 15 runs in this period.</p>'}`}</details>`, "usage-readings");
}

function timeChart(stages) {
  const longest = stages.filter(stage => stage.name !== "Waiting to start").reduce((best, stage) => !best || stage.waiting_ms > best.waiting_ms ? stage : best, null);
  const max = Math.max(1, ...stages.map(stage => stage.working_ms + stage.waiting_ms));
  return `<section class="card stack"><h2>Where the time went</h2>${stages.length
    ? `<p class="hint">${longest?.waiting_ms ? `${esc(longest.name)} waited longest, at ${figure(longest.waiting_ms, "time")} across landed tasks. Waiting to start is shown separately. Time parked in the backlog is excluded.` : "No stage waiting time was recorded."}</p>
      <ul class="usage-time-legend hint" aria-label="Stage time legend"><li>Working</li><li>Waiting</li></ul>
      <ul class="ins-bars">${stages.map(stage => stageTimeBar(stage, max, esc, ["You", "Waiting to start"].includes(stage.name) ? (_, wait) => `${figure(wait, "time")} waiting` : timeSplit)).join("")}</ul>`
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
  const tasks = n => `${figure(n)} task${n === 1 ? "" : "s"}`;
  const metric = (name, value) => `<div><dt>${name}</dt><dd>${value}</dd></div>`;
  const cost = measure => `${measure.median == null ? "—" : figure(measure.median)} (${figure(measure.records)} reviews, ${tasks(measure.tasks)})`;
  const cards = (heading, groups, label) => `<h3>${heading}</h3><div class="stack">${groups.map(g => `<details class="adv"><summary class="prose">${esc(label(g))} (${tasks(g.tasks)})</summary>
    ${g.enough ? "" : '<p class="hint">Not enough reviews yet. About ten reviewed tasks are needed before these shares mean much.</p>'}
    <dl class="totals">${metric("Findings", figure(g.findings) + " (" + tasks(g.finding_tasks) + ")")}
    ${Object.entries(labels).map(([k, name]) => { const o = g.outcomes[k]; return metric(name, `${figure(o.count)}, ${figure(o.share, "percent")} (${tasks(o.tasks)})`); }).join("")}
    ${metric("Reused reviews", figure(g.reused.count) + " (" + tasks(g.reused.tasks) + ")")}
    ${metric("Median fix rounds", cost(g.fix_rounds))}${metric("Median fix minutes", cost(g.fix_minutes))}</dl></details>`).join("")}</div>`;
  return `<details class="adv" id="usage-reviews"><summary>Reviews (${figure(report?.by_project.length ?? 0)} project groups)</summary><p class="hint">See what happened to blocking findings and how many fix rounds and minutes each failed review cost. Each percentage is a share of all findings in that group.</p>${report?.by_project.length
    ? cards("Reviews by project", report.by_project, g => projectName(g.project)) + cards("Reviews by reviewer, model and effort", report.by_model, g => `${g.agent}, ${g.model || "Default model"}, ${g.effort || "Default effort"}`)
    : '<p class="empty">No reviews recorded yet for this period. They appear here after a task passes through review. Choose a longer period to see earlier reviews.</p>'}</details>`;
}

export const usage = {
    async load() {
      this.project = new URLSearchParams(location.search).get("project") || ""; this.days = 14; this.breakdown = "step"; this.tuningStates = new Map(); this.appliedSuggestions = new Map();
      view.innerHTML = `<div class="page-head"><h1>Usage</h1><p class="lede">See how many new tokens Foreman used and where tasks spent their time.</p></div>
        <div class="card filters"><div><label for="u-p">Project</label><select id="u-p"><option value="">All projects</option>${store.overview.projects.map((p) => `<option value="${esc(p.id)}" ${p.id === this.project ? "selected" : ""}>${esc(p.name)}</option>`).join("")}</select></div>
        <div><span class="hint">Period</span>${choices("Usage period", "period", periods, this.days)}</div></div>
        <p id="usage-progress" class="hint" role="status" hidden></p><div id="usage-results" class="stack"><p id="usage-period-label" class="hint"></p><div id="usage-headlines" class="stack"></div><div id="usage-breakdown"></div><div id="usage-time" class="stack"></div>
        <section class="card" aria-label="Usage details">
          <details class="adv"><summary>Low-risk landings and follow-up fixes</summary><div id="usage-low-risk" class="stack"></div></details>
          <div id="insights-body"></div><div id="usage-body"><p class="empty">Loading…</p></div>
        </section></div>`;
      document.title = "Usage — Foreman";
      document.getElementById("u-p").addEventListener("change", (e) => { this.project = e.target.value; this.tuningStates.clear(); this.appliedSuggestions.clear(); history.replaceState(null, "", this.project ? `/usage?project=${encodeURIComponent(this.project)}` : "/usage"); usage.refresh.call(this, true); });
      view.querySelectorAll("[data-usage-period]").forEach(button => bind(button, "click", () => {
        const days = Number(button.dataset.usagePeriod);
        if (days === this.days) return;
        this.days = days;
        view.querySelectorAll("[data-usage-period]").forEach(option => option.setAttribute("aria-pressed", String(option === button)));
        this.tuningStates.clear(); this.appliedSuggestions.clear(); usage.refresh.call(this, true);
      }));
      await this.refresh();
    },
    async refresh(filtersChanged = false) {
      const results = document.getElementById("usage-results");
      if (!results) return;
      if (filtersChanged) this.filtersPending = true;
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
      void loadLowRiskUsage(results.querySelector("#usage-low-risk"), q);
      try { const [data, insights] = await Promise.all([api(`/api/usage?${q}`), api(`/api/insights?${new URLSearchParams({ ...Object.fromEntries(q), dashboard: "1", days: String(this.days) })}`)]); if (version !== this.version) return; this.data = data; this.insights = insights; this.error = null; } catch (e) { if (version !== this.version) return; this.error = e.message; }
      if (!results.isConnected) return;
      if (this.filtersPending) {
        usage.paint.call(this, "hidden");
        this.filtersPending = false;
      } else {
        this.paint();
      }
      if (progress) progress.hidden = true;
    },
    paintBreakdown(immediate = false) {
      const host = document.getElementById("usage-breakdown");
      const sorted = [...this.insights[`by_${this.breakdown}`]].sort((a, b) => b.new_tokens - a.new_tokens);
      const rows = sorted.slice(0, 5), rest = sorted.slice(5);
      if (rest.length) rows.push({ label: "Other", other: true, new_tokens: rest.reduce((n, row) => n + row.new_tokens, 0), share: rest.reduce((n, row) => n + row.share, 0) });
      patch(host, `<section class="card stack"><h2>Where the tokens went</h2>
        ${choices("Token breakdown", "breakdown", breakdowns, this.breakdown)}
        <div aria-live="polite">${rows.length ? `<ul class="ins-bars">${rows.map(row => {
          const label = row.other ? "Other" : this.breakdown === "step" ? stepName(row.label) : this.breakdown === "model" ? modelName(row.label) : row.label;
          return `<li><div><span>${row.project ? pdot(row.project) : ""}${esc(label)}</span><span class="hint">${figure(row.new_tokens)} tokens (${figure(row.share, "percent")})</span></div>
            <div class="ins-track" aria-hidden="true"><span style="width:${row.share * 100}%"></span></div></li>`;
        }).join("")}</ul>` : '<p class="empty">No tokens recorded. Choose a longer period to see earlier work.</p>'}</div></section>`, undefined, immediate);
      host.querySelectorAll("[data-usage-breakdown]").forEach(button => bind(button, "click", () => {
        this.breakdown = button.dataset.usageBreakdown;
        usage.paintBreakdown.call(this);
        host.querySelector(`[data-usage-breakdown="${this.breakdown}"]`).focus();
      }));
    },
    paint(immediate = false) {
      const body = document.getElementById("usage-body");
      if (!body || (!immediate && document.getElementById("usage-results").hidden)) return;
      const update = (el, html) => patch(el, html, undefined, immediate);
      if (this.error) {
        for (const id of ["usage-headlines", "usage-breakdown", "usage-time", "insights-body"]) update(document.getElementById(id), "");
        return update(body, `<p class="inline-error" role="alert">${esc(this.error)} Choose another filter or reload Usage to try again.</p>`);
      }
      const periodLabel = document.getElementById("usage-period-label");
      if (periodLabel) periodLabel.textContent = this.days ? `Figures cover the last ${this.days} calendar days, including today, unless stated otherwise.` : "Figures cover all recorded usage unless stated otherwise.";
      const { headlines } = this.insights;
      const cache = cacheUsage(this.data.cache ?? []);
      update(document.getElementById("usage-headlines"), usageFigures({ ...headlines, cache: this.data.cache }, this.days) + dayChart(this.data.days));
      usage.paintBreakdown.call(this, immediate);
      update(document.getElementById("usage-time"), timeChart(headlines.stages));
      const suggestions = [...this.insights.suggestions];
      for (const [key, s] of this.appliedSuggestions) if (this.tuningStates.get(key)?.appliedId && (!this.project || s.apply.project === this.project)) {
        const index = suggestions.findIndex((item) => suggestionKey(item) === key);
        if (index >= 0) suggestions[index] = s; else suggestions.push(s);
      }
      const host = document.getElementById("insights-body");
      const options = { flat: true, project: this.project, states: this.tuningStates, allowDismiss: true, quietApply: true, projectChip: (s) => (!this.project || s.review) && s.project ? `<p><a class="pchip" style="${pc(s.project)}" href="/p/${esc(s.project)}/settings">${pdot(s.project)}${esc(s.project_name || projectName(s.project))}</a></p>` : "" };
      update(host, `<details class="adv" id="usage-suggestions" data-live>
        <summary>Suggestions (${suggestions.filter(s => s.apply || (s.action?.href && s.action?.label)).length})</summary>
        ${suggestionsHtml(suggestions, options)}</details>` + insightsHtml(this.insights, options));
      wireTuningCards(host, suggestions, this.tuningStates, () => this.paint(), async (s, result, action) => { if (action === "apply") this.appliedSuggestions.set(suggestionKey(s), s); await this.refresh(); });
      const { days, models, biggest, totals, builds } = this.data;
      const testCell = (stats) => stats ? `${stats.running == null ? "—" : figure(stats.running) + " min"} running<br>${stats.waiting == null ? "—" : figure(stats.waiting) + " min"} waiting<br>${figure(stats.runs)} runs` : "—";
      const testTime = details("Test minutes per task", `<p class="hint">For each project and test mode, this shows average minutes with test commands running, average minutes waiting for the first command to start, and average completed test checks per task.</p>${this.insights.project_test_minutes?.length
        ? `<div class="table-wrap"><table><thead><tr><th scope="col">Project</th><th scope="col" style="white-space:normal">Full suite</th><th scope="col" style="white-space:normal">Related tests only</th></tr></thead><tbody>${this.insights.project_test_minutes.map(row => `<tr><th scope="row" style="white-space:normal;overflow-wrap:anywhere">${esc(projectName(row.project))}</th>${[row.full, row.related].map(stats => `<td style="white-space:normal">${testCell(stats)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`
        : '<p class="empty">Complete a test check to start tracking time for its project.</p>'}`);
      const landing = this.insights.landing_minutes;
      const landingTime = landing ? details("Minutes from acceptance to landing", `<p class="hint">Median time until a task landed, including waiting and checks. Choose a longer period to see earlier landings.</p><dl class="totals">${[["Landed separately", landing.separate], ["Landed together", landing.together]].map(([label, group]) => `<div><dt>${label}</dt><dd>${group.median == null ? "—" : figure(group.median) + " min"}, ${figure(group.tasks)} task${group.tasks === 1 ? "" : "s"}</dd></div>`).join("")}</dl>`) : "";
      const appBuilds = details("App builds", `<p class="hint">Foreman compiles tasks that changed native files. Build time is counted separately from agent tokens.</p>${builds?.runs
        ? `<dl class="totals"><div><dt>Builds</dt><dd>${figure(builds.runs)}</dd></div><div><dt>Failed</dt><dd>${figure(builds.failed)}</dd></div><div><dt>Mac time</dt><dd>${figure(builds.ms, "time")}</dd></div></dl>`
        : '<p class="empty">No app builds in this period. Choose a longer period to see earlier builds.</p>'}`);
      const stepModels = this.insights.by_step_model || [];
      const estimatedCost = (n) => n == null ? "—" : `≈ ${figure(n, "money")}`;
      const table = (head, rows, label) => rows.length ? `<div class="table-wrap"><table><thead><tr><th>${head}</th><th class="num">Runs</th><th class="num">Input tokens</th><th class="num">Cached tokens</th><th class="num">Output tokens</th></tr></thead><tbody>${rows.map((g) => `<tr><td>${label(g)}</td><td class="num">${figure(g.runs)}</td><td class="num">${figure(g.i)}</td><td class="num">${figure(g.c)}</td><td class="num">${figure(g.o)}</td></tr>`).join("")}</tbody></table></div>` : '<p class="empty">No runs recorded. Choose a longer period to see earlier work.</p>';
      update(body, savedDetails(this.data, cache, this.project) + usageReadings(this.data) +
        details(`Detailed totals (${short(totals.runs)} runs)`, `
        ${this.project ? `<p><a class="pchip" style="${pc(this.project)}" href="/p/${esc(this.project)}">${pdot(this.project)}${esc(projectName(this.project))}</a></p>` : ""}
        ${details("Token and cache totals", `<dl class="totals"><div class="tone-quiet"><dt>Runs</dt><dd>${figure(totals.runs)}</dd></div><div class="tone-info"><dt>Uncached input tokens</dt><dd>${figure(cache.input)}</dd></div><div class="tone-info"><dt>Tokens out</dt><dd>${figure(totals.output)}</dd></div><div class="tone-info"><dt>Cache write tokens</dt><dd>${figure(cache.write)}</dd></div></dl>`)}
        ${details("Allowance", allowanceSection(this.data, figure))}
        ${details("By day table", days.length ? `<div class="table-wrap"><table><thead><tr><th>Day</th><th class="num">New tokens</th><th class="num">Runs</th></tr></thead><tbody>${days.map((d) => `<tr><td>${esc(dayLabel(d.k))}</td><td class="num">${figure(d.i - d.c + d.o)}</td><td class="num">${figure(d.runs)}</td></tr>`).join("")}</tbody></table></div>` : '<p class="empty">No daily totals yet. Choose a longer period to see earlier work.</p>')}
        ${details("By agent and model", table("Agent and model", models, (g) => esc(g.k)))}
        ${details("Biggest tasks", table("Task", biggest, (g) => { if (g.k.startsWith("source:")) return "Source summary"; if (g.k.startsWith("map:")) return esc(this.data.titles?.[g.k] || "Project map (mapping)"); const p = !this.project && g.project; return `<span style="white-space:normal">${p ? `<a class="pchip" style="${pc(p)}" href="/p/${esc(p)}">${pdot(p)}${esc(projectName(p))}</a> ` : ""}<a href="/t/${esc(g.k)}">${tnum(g.k)}${esc(this.data.titles?.[g.k] || knownTasks.get(g.k)?.title || "Task")}</a></span>`; }))}
        <details class="adv" id="effort-outcomes"><summary>Effort outcomes by task</summary>
          <p class="hint">Each task counts once per step, using its first effort for that step. Accepted tasks finished without owner changes or review and check fixes. Tokens include every run, including retries and fixes.</p>
          ${this.insights.effort_outcomes?.length ? `<ul class="rows">${this.insights.effort_outcomes.map(g => `<li><div><strong>${esc(g.size)}, ${esc(g.step === "critic" ? "Plan check" : g.step)}, ${esc(g.agent)} ${esc(g.model || "default")}, ${esc(g.effort || "Agent default")}</strong>
            <p>${outcomeText(g, figure)}</p>${g.enough ? "" : '<p class="hint">Not enough evidence yet. Five finished tasks are needed.</p>'}</div></li>`).join("")}</ul>` : '<p class="empty">Not enough evidence yet. Finish tasks or choose a longer period to see outcomes.</p>'}
        </details>
        <details class="adv" id="usage-by-step" ${this.stepOpen ? "open" : ""}><summary>By step, model and effort (${figure(stepModels.length)} groups)</summary>
          <p class="hint">Costs are client-side estimates from the agent SDK, not billing. Runs without a cost or turn count are left out of those columns. Success means the task landed without a fix round or owner change; only runs on done or cancelled tasks count. Few runs mean the comparison is weak.</p>
          <div class="table-wrap"><table><thead><tr><th>Step</th><th>Agent and model</th><th>Effort</th><th class="num">Runs</th><th class="num">Median est. cost</th><th class="num">Total est. cost</th><th class="num">Median output tokens</th><th class="num">Median turns</th><th class="num">Success</th></tr></thead><tbody>
            ${stepModels.map((g) => `<tr><td>${esc(g.step === "critic" ? "Plan check" : g.step)}</td><td>${esc(g.model)}</td><td>${esc(g.effort ?? "Not recorded")}</td><td class="num">${figure(g.runs)}</td><td class="num">${estimatedCost(g.median_cost)}</td><td class="num">${estimatedCost(g.total_cost)}</td>
              <td class="num">${figure(g.median_output)}</td><td class="num">${figure(g.median_turns)}</td><td class="num">${figure(g.success_rate, "percent")}</td></tr>`).join("")}</tbody></table></div>
        </details>`, "usage-totals") +
        details(`Build and check times (${short(builds?.runs ?? 0)} app builds)`, appBuilds + testTime + landingTime, "usage-check-times") +
        reviewsHtml(this.insights.reviews));
      bindDayChart(document.getElementById("usage-day-slider"), document.getElementById("usage-day-value"));
      body.querySelectorAll(".usage-day-bars button").forEach(button => bind(button, "click", () => button.focus()));
      document.getElementById("usage-by-step").ontoggle = e => { this.stepOpen = e.target.open; };
    },
};
