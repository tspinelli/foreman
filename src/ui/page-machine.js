import { upgradeNotices, testUpgrade } from "./upgrade-notice.js";
import { api, esc, md } from "./view-helpers.js";

import { ago } from "./number-format.js";

const number = value => Number.isFinite(value) ? new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(value) : "Measuring";
const cores = value => value == null ? "Measuring" : number(value) + " cores";
const memory = value => value == null ? "Measuring" : number(value / 1024 ** 3) + " GB";
const percent = value => value == null ? "Unavailable" : number(value * 100) + "%";
const time = value => new Date(value).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const duration = ms => {
  if (ms == null) return "No runs measured yet";
  if (ms < 60000) return number(ms / 1000) + " sec";
  if (ms < 3600000) return number(ms / 60000) + " min";
  return number(ms / 3600000) + " hr";
};
const empty = message => `<p class="empty">${esc(message)}</p>`;
const list = (items, render, message, layout = "machine-rows") => items.length
  ? `<ul class="rows flat ${layout}">${items.map(item => `<li>${render(item)}</li>`).join("")}</ul>`
  : empty(message);
const kinds = {
  plan: "Planning", code: "Coding", review: "Review", chat: "Chat", prepare: "Preparation",
  install: "Install", test: "Tests", typecheck: "Type check", build: "Build", try: "Try it",
  release: "Release", merge: "Merge", push: "Push", background: "Background work",
};
const limits = { test_files_at_once: "Test files at once" };

function nowPanel(reading, cpuPercent, loadOne, sleptToday) {
  const minutes = Math.floor(sleptToday / 60000);
  const sleep = sleptToday ? `Slept ${minutes >= 60 ? Math.floor(minutes / 60) + " h " : ""}${minutes % 60} min today` : "Has not slept today";
  const current = `<p class="hint">CPU in use: ${cpuPercent == null ? "Measuring" : number(cpuPercent) + "%"}. One-minute load average: ${number(loadOne)}. ${sleep}.</p>`;
  if (!reading) return current + empty("Keep this page open for the breakdown by job.");
  const meter = (name, used, capacity, allowed, format) => {
    const parts = [["Foreman’s jobs", used.jobs, "--running"], ["Foreman itself", used.server, "--soft"], ["Everything else", used.other, "--chart-4"]];
    let offset = 0;
    const bars = parts.map(([, value, color]) => {
      const x = offset;
      offset += value;
      return `<rect x="${100 * x / capacity}%" width="${100 * value / capacity}%" height="100%" fill="var(${color})"/>`;
    });
    const mark = Math.min(99.8, 100 * allowed / capacity) + "%";
    return `<div><dt>${name}</dt><dd>${format(used.total)} used</dd>
      ${capacity ? `<svg width="100%" height="12" aria-hidden="true"><rect width="100%" height="100%" fill="var(--line)"/>${bars.join("")}
        <line x1="${mark}" x2="${mark}" y2="100%" stroke="var(--ink)" stroke-width="3"/></svg>` : ""}
      <p class="hint">${parts.map(([label, value, color]) => `<svg width="8" height="8" aria-hidden="true"><circle cx="4" cy="4" r="4" fill="var(${color})"/></svg> ${label}: ${format(value)}`).join(". ")}.</p>
      <p class="hint">Allowed for jobs: ${format(allowed)}${capacity ? " of " + format(capacity) : ""}.</p></div>`;
  };
  return `<dl class="totals machine-grid">${meter("Cores", reading.cores, reading.logicalCores, reading.allowed.cores, cores)}
    ${meter("Memory", reading.memory, reading.totalMemoryBytes, reading.allowed.memoryBytes, memory)}</dl>
    ${current}<p class="hint">Your activity: ${reading.ownerActive ? "Active" : "Away"}.</p>`;
}

function activeCpuControl(share, reading) {
  const choices = [[0.5, "Half"], [0.9, "Most of it"]];
  if (!choices.some(([value]) => value === share)) choices.push([share, percent(share)]);
  const options = choices.map(([value, label]) => `<option value="${value}" ${value === share ? "selected" : ""}>${label}</option>`).join("");
  const current = reading
    ? `Foreman jobs can use about ${number(reading.allowed.cores)} of ${reading.logicalCores} cores right now.`
    : "Keep this page open to see how many cores Foreman jobs can use.";
  return `<div><label for="machine-active-share">While I'm using the Mac, Foreman may use</label>
    <select id="machine-active-share" class="short-field" aria-describedby="machine-share-hint">${options}</select>
    <p id="machine-share-hint" class="hint">Choose how much CPU Foreman can use while you're active. ${current}</p></div>`;
}

function chart({ points, from, now }, capacity) {
  if (points.length < 2) return empty("The chart needs readings from two different minutes. Keep this page open for more readings.");
  const width = 720, height = 144;
  const top = Math.max(capacity ?? 1, ...points.map(point => Math.max(point.used, point.allowed)));
  const x = at => ((at - from) / (now - from) * width).toFixed(2);
  const y = value => ((1 - value / top) * (height - 4) + 2).toFixed(2);
  const line = field => points.map((point, index) =>
    `${index && !point.gap ? "L" : "M"}${x(point.at)} ${y(point[field])}`).join(" ");
  const bands = [];
  for (const point of points) {
    if (!bands.length || point.gap) bands.push([]);
    bands.at(-1).push(point);
  }
  const dots = points.filter((point, i) => point.idle && (!i || point.gap || !points[i - 1].idle));
  return `<figure class="machine-chart">
    <figcaption class="hint">Scale from zero to ${cores(top)}. The dashed line shows the share allowed at each minute’s peak job use.</figcaption>
    <svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Core usage over the last 24 hours with the allowed share and points where jobs waited while idle">
      <path d="M0 ${y(0)} H${width} M0 ${y(top / 2)} H${width} M0 ${y(top)} H${width}"
        class="machine-gridline" fill="none" stroke="var(--line)" vector-effect="non-scaling-stroke"/>
      ${bands.map(group => `<polygon fill="var(--chart-4)" fill-opacity=".12" points="${x(group[0].at)},${y(0)} ${group.map(p => x(p.at) + "," + y(p.allowed)).join(" ")} ${x(group.at(-1).at)},${y(0)}"/>`).join("")}
      <path d="${line("used")}" class="machine-used" fill="none" stroke="var(--chart-1)" stroke-width="2" vector-effect="non-scaling-stroke"/>
      <path d="${line("allowed")}" class="machine-allowed" fill="none" stroke="var(--chart-4)" stroke-dasharray="5 4" vector-effect="non-scaling-stroke"/>
      <path d="${line("server")}" class="machine-server" fill="none" stroke="var(--chart-4)" vector-effect="non-scaling-stroke"/>
      ${dots.map(point => `<circle cx="${x(point.at)}" cy="${y(0)}" r="3" fill="var(--chart-1)"/>`).join("")}
    </svg>
    <div class="machine-time hint">${[0, 6, 12, 18, 24].map(hour => `<span>${time(from + hour * 3600000)}</span>`).join("")}</div>
    <p class="hint">The thicker solid line shows peak CPU used by Foreman’s jobs each minute. The thin solid line shows Foreman’s own peaks. Dots mark the start of an idle wait.</p>
  </figure>`;
}

function cachePanel(cache, pruning, topProcess) {
  const size = bytes => bytes >= 1e9 ? number(bytes / 1e9) + " GB"
    : bytes >= 1e6 ? number(bytes / 1e6) + " MB" : number(bytes / 1e3) + " KB";
  const names = ["fseventsd", "mds", "backupd", "photoanalysisd"];
  return `<ul class="rows flat cols"><li><strong class="t">Cache folder</strong><div><code>${esc(cache?.path ?? "unavailable")}</code>
    <p class="hint">${cache?.bytes == null ? "Cache size is still being measured or is unavailable." : `Cache size is ${size(cache.bytes)}.`}
    ${cache?.files == null ? "File count is still being measured or is unavailable." : `${cache.files.toLocaleString()} files.`}</p></div></li></ul>
    ${cache?.byteLimit ? `<p class="hint">Foreman warns if Time Machine includes the cache, Spotlight can index it, disk usage exceeds ${size(cache.byteLimit)}, or cleanup fails.</p>` : ""}
    ${cache?.warning ? `<p class="hint" role="status">${esc(cache.warning)}</p>` : ""}
    ${topProcess ? `<p>Top process while the Mac is busy is <strong>${esc(topProcess.name)}</strong>.</p>` : ""}
    <details class="adv"><summary>System process readings</summary>
      ${list(names, name => {
        const reading = cache?.processes?.find(row => row.name === name);
        return `<strong>${name}</strong><span>${reading ? `${number(reading.cpu)}% of one CPU core, ${memory(reading.bytes)} of memory` : cache?.processes ? "Not running at the last sample" : "No reading yet"}</span>`;
      }, "", "cols")}
    </details>
    <button type="button" class="quiet" data-clear-base-cache>Clear saved base results</button><p class="hint">The next failed check will compare against the original code again.</p>
    <details class="adv"><summary>Last prepared cache cleanup by project</summary>
      ${list(pruning, row => `<strong>${esc(row.project)}</strong><div class="prose">
        <p>${row.before == null || row.after == null ? "" : `${size(row.before)} before and ${size(row.after)} after. `}${esc(new Date(row.at).toLocaleString())}</p>
        ${row.kept ? list(row.kept, copy => `<code>${esc(copy.name)}</code> <span>${esc(copy.why)}</span>`, "No prepared copies were kept.") : ""}</div>`,
      "No cleanup recorded yet. Check here after Foreman checks for unused prepared copies.")}
    </details>`;
}

function warningsPanel(alerts, now) {
  const stamp = value => value == null ? "Never" : `<time title="${esc(new Date(value).toLocaleString())}">${ago(value, now)}</time>`;
  return `<p class="hint">See what each warning checks and choose which messages Foreman can send.</p>
    <details class="adv"><summary>How warnings work</summary><p class="prose">Warnings in trial record what they would send. You can allow messages, or Foreman can do so after seven quiet days. A warning that fires on three days needs your review.
    Silence pauses messages for that warning. A continuing warning or alarm can send once a day. A new incident can send as soon as it fires. Learned rules record what they would do and take effect when you approve them or after seven quiet days, with a review required if they fire on three days. Always sends marks a safety alarm: it sends as soon as it fires and cannot be silenced.</p></details>
    ${list(alerts, ({ id, title, measure, value, firing, lastSeenOnly, lastFiredAt, lastSentAt, trial, rule, canSilence, silenced }) => {
      const trying = trial && trial.endedAt == null;
      const status = trying ? (trial.days.length >= 3 ? '<span class="state tone-wait">Needs your look</span> Fired on 3 days. Read the trial message, then choose Looks right if you agree.' : `<span title="${esc(new Date(trial.startedAt).toLocaleString())}">In trial since ${esc(new Date(trial.startedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" }))}</span>`)
        : rule ? "In use" : !canSilence ? "Always sends" : silenced ? "Silenced" : "Can send messages";
      const approve = rule ? "Looks right, use it" : "Looks right, allow messages";
      return `<div><strong class="t">${esc(title)}</strong>
        ${rule && !firing ? "" : `<div class="hint">${lastSeenOnly ? `Last seen: ${stamp(lastFiredAt)}` : [measure, value, canSilence && firing ? "Firing now" : ""].filter(Boolean).map(esc).join(". ")}</div>`}
        ${trial?.text ? `<details class="adv"><summary>Trial message for ${esc(title)}</summary><p class="prose">${esc(trial.text)}</p><p class="hint">Recorded ${trial.count} ${trial.count === 1 ? "time" : "times"} during the trial.</p></details>` : ""}
      </div>
      <div>${status}${trying && silenced ? ". Silenced" : ""}</div>
      <div class="hint">${lastSeenOnly ? "" : `<div>Fired: ${stamp(lastFiredAt)}</div>`}${rule ? "" : `<div>Sent: ${stamp(lastSentAt)}</div>`}</div>
      <div class="row-actions">
        ${trying ? `<button type="button" data-alert-id="${esc(id)}" data-alert-action="seen" aria-label="${approve} for ${esc(title)}">${approve}</button>` : ""}
        ${canSilence ? `<button type="button" data-alert-id="${esc(id)}" data-alert-action="${silenced ? "unsilence" : "silence"}" aria-pressed="${Boolean(silenced)}" aria-label="${silenced ? "Turn back on" : "Silence"} messages for ${esc(title)}">${silenced ? "Turn back on" : "Silence"}</button>` : ""}
      </div>`;
    }, "No warnings are listed yet. Keep this page open for the next reading.", "cols")}`;
}

/** @param {{now: number, reading: object, running?: object[], waiting?: ReturnType<typeof import("../worker/machine-jobs.ts").machineJobs>,
 * environment?: ReturnType<typeof import("../worker/environment.ts").problems>,
 * file_sizes?: Awaited<ReturnType<typeof import("../worker/size-tidy.ts").sizeReport>>,
 * history?: object, scheduler_notice?: object, reading_error?: string, provider_levels?: object[], costs?: object[], projects?: object[], cache?: object, prepared_pruning?: object[], top_process?: object, cpu_percent?: number, load_one?: number, alerts?: object[], node_warning?: string, node_restarts?: {at: string, text: string}[], slept_today_ms?: number, cores_share_while_active?: number}} data */
export function renderMachine({ environment = [], now, reading, running = [],
  waiting = /** @type {ReturnType<typeof import("../worker/machine-jobs.ts").machineJobs>} */ ([]), history, scheduler_notice, reading_error, provider_levels = [], costs = [], projects = [], cache, prepared_pruning = [], top_process, cpu_percent, load_one, alerts = [], node_warning, node_restarts = [], slept_today_ms = 0,
  cores_share_while_active, file_sizes = [] }) {
  const name = id => projects.find(project => project.id === id)?.name ?? id ?? "Shared jobs";
  const measured = costs.filter(cost => cost.samples);
  const jobLabel = job => job.task
    ? `<a href="/t/${encodeURIComponent(job.task)}">${esc(job.task)}</a> <span>${esc(kinds[job.kind] ?? job.kind)}</span>`
    : `<strong>${esc(job.label)}</strong>`;
  const card = (title, content) => `<section class="card stack"><h2>${title}</h2>${content}</section>`;
  const warnings = warningsPanel(alerts, now);
  const needsLook = alerts.some(a => a.firing || (a.trial && a.trial.endedAt == null && a.trial.days.length >= 3));
  const lastWarning = alerts.reduce((last, a) => Math.max(last, a.lastFiredAt ?? 0), 0);
  const clear = `<details class="adv" id="machine-warnings"><summary>All clear. ${lastWarning ? "Last warning " + ago(lastWarning, now) + "." : "No warnings recorded."}</summary>${warnings}</details>`;
  return `${environment.length ? `<div class="card notice tone-wait" role="status">Waiting on the Mac: ${environment.map(row =>
    `${row.id ? `<a href="/t/${encodeURIComponent(row.id)}">${esc(row.id)}</a> ` : ""}<div class="prose">${md(row.message)}</div> ${row.action ? `<button class="quiet" data-repair="${esc(row.id)}" data-agent="${esc(row.agent)}">${esc(row.action)}</button>` : ""}`).join(" ")}</div>` : ""}
    ${node_warning ? `<section class="card notice tone-wait" role="status"><p>${esc(node_warning)}</p><button type="button" data-self-update="restart">Restart</button></section>` : ""}
    ${node_restarts.length ? `<details class="adv"><summary>Node restart history</summary><ul class="rows">${node_restarts.map(row =>
      `<li><time datetime="${esc(row.at)}">${esc(new Date(row.at).toLocaleString())}</time> ${esc(row.text)}</li>`).join("")}</ul></details>` : ""}
    ${card('Now <span class="machine-live" aria-hidden="true"></span>', nowPanel(reading, cpu_percent, load_one, slept_today_ms) +
    (cores_share_while_active === undefined ? "" : activeCpuControl(cores_share_while_active, reading)) +
    (reading_error ? `<p class="hint" role="status">${esc(reading_error)} Keep this page open for the next reading.</p>` : ""))}
    ${card("Running", list(running, job => {
      const usual = costs.find(cost => cost.project === job.project && cost.kind === job.kind)?.usualSeconds;
      const elapsed = Math.max(0, now - job.at);
      const [amount, unit] = duration(elapsed).split(" ");
      const expected = duration(usual == null ? null : usual * 1000);
      const timing = usual > 0 ? `${expected.endsWith(" " + unit) ? amount : duration(elapsed)} of about ${expected}
        <div class="ins-track" aria-hidden="true"><span style="width:${Math.min(100, elapsed / (usual * 10))}%"></span></div>` : duration(elapsed) + " so far";
      return `<div>${jobLabel(job)}</div><span>${cores(job.cores)}, ${memory(job.bytes)}</span><div>${timing}</div>`;
    }, "Nothing is running. Jobs will appear here as they start.", "cols"))}
    ${scheduler_notice ? `<p class="hint" role="status">${esc(scheduler_notice)}</p>` : ""}
    ${card("Waiting", `${waiting.length ? `<p class="hint">Move one waiting job to the front of the queue. It starts when its resources are free.</p>` : ""}
      ${list(waiting, job => `<div>${jobLabel(job)}</div><div class="prose">${md(job.reason)}</div>
        <span></span><div class="row-actions">${job.front ? `<span class="hint">At the front</span>` : `<button type="button" data-machine-front="${esc(job.id)}" aria-label="Move to front: ${esc(job.label)}">Move to front</button>`}</div>`,
      "No jobs are waiting for the scheduler.", "cols")}`)}
    ${needsLook ? card("Warnings and limits", warnings) : clear}
    ${card("Last 24 hours", `${chart(history, reading?.logicalCores)}
      <p>Average utilisation while work was available: <strong>${percent(history.utilization)}</strong></p>
      <details class="adv"><summary>Time spent waiting by reason</summary>
        <p class="hint">Times are sampled. Several reasons can apply at once.</p>
        ${list(history.waiting, ([reason, ms]) => `<span>${esc(reason)}</span><strong>${duration(ms)}</strong>`, "No waiting time recorded in this window.")}
      </details>`)}
    ${card("Agent turns", list(provider_levels, ({ agent, level, running, until }) =>
      `<strong>${agent === "claude" ? "Claude" : "Codex"}</strong><span>${esc(running)} running. ${level === null ? "No learned limit for this hour." : `Current level is ${esc(level)} at once.`}${until > now ? " Waiting for the provider to accept new turns." : ""}</span>`,
      "Agent levels will appear when the scheduler loads them.", "cols"))}
    ${card("System processes and cache", cachePanel(cache, prepared_pruning, top_process))}
    <section class="card"><details class="adv"><summary>Largest source files</summary>
      <p class="hint">Foreman’s ten largest committed source files and their change over 14 days. Growth of 5% or more suggests a tidy. This never blocks work or creates a task.</p>
      ${list(file_sizes, ({ file, size, growth, suggest }) =>
        `<code>${esc(file)}</code><span class="hint">${number(size)} bytes. ${growth === null ? "No history from 14 days ago." : growth === 0 ? "No change." : `${growth > 0 ? "+" : ""}${number(growth)} bytes.`}
          ${suggest ? "Consider removing duplicate or unused code." : ""}</span>`,
      "No source sizes available. Check that Foreman’s code folder has a Git checkout.")}</details></section>
    ${card("What it has learned", `<details class="adv"><summary>Job costs by project</summary>
      ${list(measured, cost => `<strong>${esc(name(cost.project))} <span class="hint">${esc(kinds[cost.kind] ?? cost.kind)}</span></strong>
        <span>${cost.measured ? cores(cost.measured.cores) + ", " + memory(cost.measured.memory * 1024 ** 3) : "Still measuring"} (${cost.samples} measured)</span>`,
      "No job costs measured yet. Measurements appear after jobs finish.", "cols")}</details>
      <details class="adv"><summary>Limits changed today</summary>${list(history.changes, change =>
        `<strong>${esc(limits[change.limit] ?? change.limit)}</strong><span>${change.before ?? "Automatic"} to ${change.after ?? "Automatic"} at ${time(change.at)}</span>`,
      "No limit changes recorded today.", "cols")}</details>`)}`;
}

export const machine = {
  async load() {
    const view = document.getElementById("view");
    view.innerHTML = '<div id="machine" class="stack"><h1>Machine</h1><p id="machine-feedback" class="hint" role="status"></p><div id="machine-body" class="stack"><p class="empty">Loading Mac readings…</p></div></div>';
    const root = view.querySelector("#machine");
    const content = root.querySelector("#machine-body");
    const feedback = root.querySelector("#machine-feedback");
    let timer, busy = false, moved = false;
    const refresh = async () => {
      if (document.hidden || !root.isConnected || busy || moved) return;
      busy = true;
      try {
        const data = await api("/api/machine/page");
        if (!root.isConnected || document.hidden || moved || content.contains(document.activeElement) && !document.activeElement.matches("[data-upgrade-test]")) return;
        const open = new Set([...content.querySelectorAll("details[open]")].map(detail => detail.id || detail.querySelector("summary").textContent));
        this.patch(content, upgradeNotices(data.cli_updates) + renderMachine(data), undefined, true);
        content.querySelectorAll("details").forEach(detail => { detail.open = open.has(detail.id || detail.querySelector("summary").textContent); });
        if (feedback.dataset.refreshError) { feedback.textContent = ""; delete feedback.dataset.refreshError; }
      } catch {
        if (!root.isConnected || document.hidden) return;
        feedback.dataset.refreshError = "true";
        feedback.textContent = "Could not refresh Machine. Keep this page open to try again.";
      } finally { busy = false; }
    };
    const visible = () => {
      clearInterval(timer);
      if (document.hidden || !root.isConnected) return;
      timer = setInterval(refresh, 5000);
      return refresh();
    };
    this.cleanup = () => { clearInterval(timer); document.removeEventListener("visibilitychange", visible); };
    document.addEventListener("visibilitychange", visible);
    content.addEventListener("change", async event => {
      const select = event.target;
      if (select.id !== "machine-active-share" || moved) return;
      moved = true;
      select.disabled = true;
      delete feedback.dataset.refreshError;
      try {
        await api("/api/settings", { method: "PUT", body: { cores_share_while_active: Number(select.value) } });
        feedback.textContent = "CPU share saved. The core limit updates with the next reading.";
      } catch {
        select.value = [...select.options].find(option => option.defaultSelected).value;
        feedback.textContent = "Could not save the CPU share. Choose it again to retry.";
      } finally {
        select.disabled = false;
        moved = false;
        if (root.isConnected) { feedback.tabIndex = -1; feedback.focus({ preventScroll: true }); }
        void refresh();
      }
    });
    content.addEventListener("click", async event => {
      const upgrade = event.target.closest("[data-upgrade-test]");
      if (upgrade) { await testUpgrade(upgrade); return; }
      const button = event.target.closest("[data-machine-front], [data-alert-action], [data-repair], [data-clear-base-cache]");
      if (!button || moved) return;
      moved = true;
      button.disabled = true;
      delete feedback.dataset.refreshError;
      try {
        const action = button.dataset.alertAction;
        if (button.hasAttribute("data-clear-base-cache")) {
          await api("/api/machine/base-check-cache", { method: "DELETE" });
          feedback.textContent = "Saved base results cleared.";
        } else if (button.dataset.repair) {
          const agent = button.dataset.agent;
          const result = agent ? await api("/api/providers/test", { method: "POST", body: { agent } })
            : await api("/api/machine/repair", { method: "POST", body: { id: button.dataset.repair } });
          feedback.textContent = result.message || "Foreman will check again automatically.";
        } else if (action) {
          await api("/api/alerts", { method: "POST", body: { id: button.dataset.alertId, action } });
          feedback.textContent = action === "silence" ? "Messages silenced." : action === "unsilence" ? "Messages turned back on." : "Trial marked as seen.";
        } else {
          await api("/api/machine/front", { method: "POST", body: { id: button.dataset.machineFront } });
          feedback.textContent = "Moved to the front of the queue.";
        }
      } catch (error) {
        feedback.textContent = error.message;
      } finally {
        moved = false;
        button.disabled = false;
        if (root.isConnected) { feedback.tabIndex = -1; feedback.focus({ preventScroll: true }); }
        void refresh();
      }
    });
    await visible();
  },
  unmount() { this.cleanup?.(); },
};
