import { api, esc } from "./view-helpers.js";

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
  const current = `<div><dt>CPU in use</dt><dd>${cpuPercent == null ? "Measuring" : number(cpuPercent) + "%"}</dd></div>
    <div><dt>One-minute load average</dt><dd>${number(loadOne)}</dd></div>
    <div><dt>Sleep</dt><dd>${sleep}</dd></div>`;
  if (!reading) return `<dl class="totals machine-grid">${current}</dl>` + empty("Keep this page open for the breakdown by job.");
  const usage = [["Foreman’s jobs", "jobs"], ["Foreman itself", "server"], ["Everything else", "other"], ["Total", "total"]];
  return `<dl class="totals machine-grid">${current}${usage.map(([label, key]) => `<div><dt>${label}</dt><dd>${cores(reading.cores[key])}, ${memory(reading.memory[key])}</dd></div>`).join("")}
    <div><dt>Your activity</dt><dd>${reading.ownerActive ? "Active" : "Away"}</dd></div>
    <div><dt>Allowed for jobs</dt><dd>${cores(reading.allowed.cores)}, ${memory(reading.allowed.memoryBytes)}</dd></div></dl>`;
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
  const dots = points.filter((point, i) => point.idle && (!i || point.gap || !points[i - 1].idle));
  return `<figure class="machine-chart">
    <figcaption class="hint">Scale from zero to ${cores(top)}. The dashed line shows the share allowed at each minute’s peak job use.</figcaption>
    <svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Core usage over the last 24 hours with the allowed share and points where jobs waited while idle">
      <path d="M0 ${y(0)} H${width} M0 ${y(top / 2)} H${width} M0 ${y(top)} H${width}" class="machine-gridline"/>
      <path d="${line("used")}" class="machine-used"/>
      <path d="${line("allowed")}" class="machine-allowed"/>
      <path d="${line("server")}" class="machine-server"/>
      ${dots.map(point => `<circle cx="${x(point.at)}" cy="${y(0)}" r="3"/>`).join("")}
    </svg>
    <div class="machine-time hint"><span>24 hours ago</span><span>Now</span></div>
    <p class="hint">Green is peak CPU used by Foreman’s jobs each minute. The thin solid line shows Foreman’s own peaks. Dots mark the start of an idle wait.</p>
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
    <details class="adv"><summary>Last prepared cache cleanup by project</summary>
      ${list(pruning, row => `<strong>${esc(row.project)}</strong><div class="prose">
        <p>${row.before == null || row.after == null ? "" : `${size(row.before)} before and ${size(row.after)} after. `}${esc(new Date(row.at).toLocaleString())}</p>
        ${row.kept ? list(row.kept, copy => `<code>${esc(copy.name)}</code> <span>${esc(copy.why)}</span>`, "No prepared copies were kept.") : ""}</div>`,
      "No cleanup recorded yet. Check here after Foreman checks for unused prepared copies.")}
    </details>`;
}

function warningsPanel(alerts) {
  const stamp = value => value == null ? "Never" : esc(new Date(value).toLocaleString());
  return `<p class="hint">See what each warning checks and choose which messages Foreman can send.</p>
    <details class="adv"><summary>How warnings work</summary><p class="prose">Warnings in trial record what they would send. You can allow messages, or Foreman can do so after seven quiet days. A warning that fires on three days needs your review.
    Silence pauses messages for that warning. A continuing warning or alarm can send once a day. A new incident can send as soon as it fires. Learned rules record what they would do and take effect when you approve them or after seven quiet days, with a review required if they fire on three days. Always sends marks a safety alarm: it sends as soon as it fires and cannot be silenced.</p></details>
    ${list(alerts, ({ id, title, measure, value, firing, lastSeenOnly, lastFiredAt, lastSentAt, trial, rule, canSilence, silenced }) => {
      const trying = trial && trial.endedAt == null;
      const status = trying ? (trial.days.length >= 3 ? "Needs your look: fired on 3 days" : `<span title="${stamp(trial.startedAt)}">In trial since ${esc(new Date(trial.startedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" }))}</span>`)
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

export function renderMachine({ now, reading, running = [],
  waiting = /** @type {ReturnType<typeof import("../worker/machine-jobs.ts").machineJobs>} */ ([]), history, scheduler_notice, reading_error, provider_levels = [], costs = [], projects = [], cache, prepared_pruning = [], top_process, cpu_percent, load_one, alerts = [], slept_today_ms = 0,
  cores_share_while_active }) {
  const name = id => projects.find(project => project.id === id)?.name ?? id ?? "Shared jobs";
  const measured = costs.filter(cost => cost.samples);
  const jobLabel = job => job.task
    ? `<a href="/t/${encodeURIComponent(job.task)}">${esc(job.task)}</a> <span>${esc(kinds[job.kind] ?? job.kind)}</span>`
    : `<strong>${esc(job.label)}</strong>`;
  const card = (title, content) => `<section class="card stack"><h2>${title}</h2>${content}</section>`;
  return `${card("Now", nowPanel(reading, cpu_percent, load_one, slept_today_ms) +
    (cores_share_while_active === undefined ? "" : activeCpuControl(cores_share_while_active, reading)) +
    (reading_error ? `<p class="hint" role="status">${esc(reading_error)} Keep this page open for the next reading.</p>` : ""))}
    ${card("System processes and cache", cachePanel(cache, prepared_pruning, top_process))}
    ${card("Warnings and limits", warningsPanel(alerts))}
    ${card("Running", list(running, job => {
      const usual = costs.find(cost => cost.project === job.project && cost.kind === job.kind)?.usualSeconds;
      return `<div>${jobLabel(job)}</div><span>${cores(job.cores)}, ${memory(job.bytes)}</span><span>${duration(now - job.at)} running. Usual time: ${duration(usual == null ? null : usual * 1000)}.</span>`;
    }, "Nothing is running. Jobs will appear here as they start.", "cols"))}
    ${scheduler_notice ? `<p class="hint" role="status">${esc(scheduler_notice)}</p>` : ""}
    ${card("Agent turns", list(provider_levels, ({ agent, level, running, until }) =>
      `<strong>${agent === "claude" ? "Claude" : "Codex"}</strong><span>${esc(running)} running. ${level === null ? "No learned limit for this hour." : `Current level is ${esc(level)} at once.`}${until > now ? " Waiting for the provider to accept new turns." : ""}</span>`,
      "Agent levels will appear when the scheduler loads them.", "cols"))}
    ${card("Waiting", `${waiting.length ? `<p class="hint">Move one waiting job to the front of the queue. It starts when its resources are free.</p>` : ""}
      ${list(waiting, job => `<div>${jobLabel(job)}</div><span>${esc(job.reason)}</span>
        <span></span><div class="row-actions">${job.front ? `<span class="hint">At the front</span>` : `<button type="button" data-machine-front="${esc(job.id)}" aria-label="Move to front: ${esc(job.label)}">Move to front</button>`}</div>`,
      "No jobs are waiting for the scheduler.", "cols")}`)}
    ${card("Last 24 hours", `${chart(history, reading?.logicalCores)}
      <p>Average utilisation while work was available: <strong>${percent(history.utilization)}</strong></p>
      <details class="adv"><summary>Time spent waiting by reason</summary>
        <p class="hint">Times are sampled. Several reasons can apply at once.</p>
        ${list(history.waiting, ([reason, ms]) => `<span>${esc(reason)}</span><strong>${duration(ms)}</strong>`, "No waiting time recorded in this window.")}
      </details>`)}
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
        if (!root.isConnected || document.hidden || moved || content.contains(document.activeElement)) return;
        const open = new Set([...content.querySelectorAll("details[open] summary")].map(summary => summary.textContent));
        content.innerHTML = renderMachine(data);
        content.querySelectorAll("details").forEach(detail => { detail.open = open.has(detail.querySelector("summary").textContent); });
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
      const button = event.target.closest("[data-machine-front], [data-alert-action]");
      if (!button || moved) return;
      moved = true;
      button.disabled = true;
      delete feedback.dataset.refreshError;
      try {
        const action = button.dataset.alertAction;
        if (action) {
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
