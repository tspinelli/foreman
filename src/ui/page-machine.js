import { confirmAction } from "./confirm-dialog.js";
import { upgradeNotices, testUpgrade } from "./upgrade-notice.js";
import { api, esc, friendlyTime, md } from "./view-helpers.js";

import { ago } from "./number-format.js";

const number = value => Number.isFinite(value) ? new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(value) : "Measuring";
const cores = value => value == null ? "Measuring" : number(value) + (number(value) === "1" ? " core" : " cores");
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
  const current = `<p class="hint">CPU in use over the last minute: ${cpuPercent == null ? "Measuring" : number(cpuPercent) + "%"}. One-minute load average: ${number(loadOne)}. ${sleep}.</p>`;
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
    ${current}<p class="hint">${reading.ownerActive ? "Foreman uses the active CPU limit when the Mac reports input in the last five minutes or input timing is unavailable." : "The Mac reports no keyboard or pointer input for at least five minutes."}</p>`;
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

const waitNames = ["The Mac was busy", "Another task was changing the same files", "Another task had to land first",
  "Tests or a shared tool were in use", "A release was running", "All task slots were in use", "Other",
  "Too many finished tasks waiting to land"];
const waitColours = ["pc-plum", "pc-rose", "wait-sky", "wait-indigo", "pc-moss", "pc-blue", "soft", "wait-lilac"];
const swatch = token => `<span aria-hidden="true" style="color:var(--${token})">■</span>`;

const chartPoints = (history, range) => range && range[1] - range[0] < 120 * 60000
  ? history.points : history.overview ?? history.points;

function causes(point) {
  const rows = new Map();
  const entries = new Map((point.labels ?? []).map(([reason, ms, category]) => [reason, { ms, category }]));
  for (const reason of point.reasons ?? []) if (!entries.has(reason)) entries.set(reason, {});
  for (const { reason } of point.tasks ?? []) if (reason && !entries.has(reason)) entries.set(reason, {});
  for (const [reason, { ms = 0, category }] of entries) {
    let label = waitNames[category === 8 ? 3 : category ?? 6];
    if (category == null || category === 6) {
      const cause = reason.startsWith("saving ") ? "reserved resources"
        : reason.replace(/^Waiting for /, "").replace(/\b[a-z][a-z0-9-]*-\d{4,}\b/gi, "another task").replace(/\.+$/, "");
      if (cause) label += " wait: " + cause;
    }
    const key = label.replace(/\d+(?:\.\d+)?/g, "#");
    if (!rows.has(key)) rows.set(key, { key, label, ms: 0, ids: new Set(), files: new Set(), loads: [] });
    const row = rows.get(key);
    row.ms += ms;
    for (const task of point.tasks ?? []) if (task.reason === reason) row.ids.add(task.id);
    if (category === 2 || category === 8) {
      for (const id of reason.match(/\b[a-z][a-z0-9-]*-\d{4,}\b/gi) ?? []) row.ids.add(id);
    }
    const files = reason.split(": both change ")[1];
    if (files) for (const file of files.replace(/\.+$/, "").split(", ")) row.files.add(file);
    const load = reason.match(/load (\d+(?:\.\d+)?)/);
    if (load && category === 0) row.loads.push(Number(load[1]));
    const limit = reason.match(/^Waiting: (\d+).*limit is (\d+)/);
    if (limit) row.limit = ` (${limit[1]}, limit ${limit[2]})`;
  }
  return [...rows.values()].sort((a,b) => b.ms - a.ms);
}

function readingSummary(p, titles) {
  const link = id => `<a href="/t/${encodeURIComponent(id)}">${esc(titles?.[id] ?? "Unavailable task")}</a>`;
  const running = (p.tasks ?? []).filter(t => t.reason === null).map(t => link(t.id));
  const rows = causes(p).map(({ label, ids, loads, files, limit }) => {
    let text = esc(label);
    if (loads.length) {
      const low = number(Math.min(...loads)), high = number(Math.max(...loads));
      text += ", load " + (low === high ? low : low + " to " + high);
    }
    if (files.size) {
      text += ": " + esc([...files].join(", ")) + (ids.size > 1 ? ` (${ids.size} tasks)` : "");
    }
    return `<div>${text}${limit ?? ""}${ids.size ? " — " + [...ids].map(link).join(", ") : ""}</div>`;
  });
  const groups = Object.entries(p.groups ?? {}).sort((a,b) => b[1].cores-a[1].cores).slice(0,5).map(([name,g]) => esc(name) + " " + cores(g.cores));
  return `<strong>${time(p.at)} to ${time(p.at + p.elapsed)}</strong>
    <div>Foreman ${cores(p.used + p.server)}, Everything else ${cores(p.other)}, Allowed share ${cores(p.allowed)}, Load average ${p.load == null ? "unavailable" : number(p.load)}</div>
    <div><strong>Running</strong> ${running.join(", ") || "Nothing was running"}</div>
    ${rows.length ? "<strong>At this time</strong>" + rows.slice(0,3).join("") : ""}
    ${rows.length > 3 ? '<details class="adv"><summary>Show all</summary>' + rows.slice(3).join("") + "</details>" : ""}
    ${groups.length ? '<details class="adv"><summary>Process groups</summary>' + groups.join(", ") + "</details>" : ""}`;
}

export function chart(history, capacity, state = {}) {
  const points = chartPoints(history, state.range);
  const heading = `<div class="sec-head"><h2>Last 24 hours</h2>${state.range ? '<button class="quiet" data-reset>Reset zoom</button>' : ""}</div>`;
  if (!points.length) return heading + empty("Keep this page open until a reading is available.");
  const [from, end] = state.range ?? [history.from, history.now];
  const x = at => 720 * (at - from) / (end - from);
  const top = Math.max(1, capacity ?? 0, ...points.map(p => Math.max(p.used + p.server + (p.other ?? 0), p.allowed)));
  const y = n => 120 - 116 * n / top;
  const paths = [[], [], []];
  const totals = new Map(), bands = [];
  let lastStop;
  for (const p of points) {
    const start = Math.max(from, p.at), stop = Math.min(end, p.at + (p.elapsed ?? 0));
    if (stop <= start) continue;
    const left = x(start), right = x(stop);
    let sum = 0;
    [p.used + p.server, p.other].forEach((n, i) => {
      const base = y(sum);
      sum += n ?? 0;
      paths[i].push(`M${left} ${base}V${y(sum)}H${right}V${base}Z`);
    });
    paths[2].push(`${lastStop === start ? "V" + y(p.allowed) : "M" + left + " " + y(p.allowed)}H${right}`);
    lastStop = stop;
    const fraction = (stop - start) / p.elapsed;
    const waits = [...(p.waits ?? [])];
    // Tests and shared tools have separate scheduler categories.
    waits[3] = (waits[3] ?? 0) + (waits[8] ?? 0);
    waits.length = 8;
    let dominant;
    waits.forEach((ms, i) => {
      if (!ms) return;
      totals.set(i, (totals.get(i) ?? 0) + fraction * ms);
      if (dominant == null || ms > waits[dominant]) dominant = i;
    });
    if (dominant != null) bands.push({ dominant, left, right });
  }
  const ranked = [...totals.keys()].filter(i => i !== 6).sort((a,b) => totals.get(b) - totals.get(a));
  const shown = ranked.slice(0,4);
  for (const i of ranked.slice(4)) totals.set(6, (totals.get(6) ?? 0) + totals.get(i));
  if (totals.has(6)) shown.push(6);
  const runs = [];
  for (const { dominant, left, right } of bands) {
    const cause = shown.includes(dominant) ? dominant : 6;
    const previous = runs.at(-1);
    if (previous?.cause === cause && previous.right === left) previous.right = right;
    else runs.push({ cause, left, right });
  }
  const drawing = ["pc-teal", "chart-4"].map((token,i) => `<path d="${paths[i].join(" ")}" fill="var(--${token})"/>`).join("") +
    `<path d="${paths[2].join(" ")}" fill="none" stroke="var(--ink)" stroke-width="1" vector-effect="non-scaling-stroke"/>` +
    runs.map(({ cause, left, right }) => `<path d="M${left} 126H${right}v8H${left}Z" fill="var(--${waitColours[cause]})"/>`).join("");
  return `<figure class="machine-chart"><figcaption>${heading}<p class="hint">Pick a time for details. Drag to zoom.</p></figcaption>
    <div class="row-actions hint"><span>${swatch("pc-teal")} Foreman</span><span>${swatch("chart-4")} Everything else</span><span><span aria-hidden="true" style="color:var(--ink)">━</span> Allowed share</span></div>
    <div class="machine-plot hint"><div><span>${number(top)}</span><span>0</span><span>Waiting</span></div>
    <svg tabindex="0" aria-label="CPU use and waits by time" viewBox="0 0 720 142" preserveAspectRatio="none">${drawing}<path data-guide fill="none" stroke="var(--ink)" vector-effect="non-scaling-stroke"/></svg>
    <div class="machine-time hint">${[0,.25,.5,.75,1].map(f => `<span>${time(from + f*(end-from))}</span>`).join("")}</div></div>
    <h3>Why work waited</h3>
    ${list(shown, i => `${swatch(waitColours[i])}<span>${waitNames[i]}</span><strong>${duration(totals.get(i))}</strong>`, "No waiting time was recorded in this range.", "machine-waits")}
    <div class="hint" data-reading aria-live="polite" aria-atomic="true"></div></figure>`;
}

export function bindChart(content, data, state) {
  const figure = content.querySelector(".machine-chart");
  if (!figure) return;
  const {from, now} = data.history;
  const points = chartPoints(data.history, state.range);
  const [lo, hi] = state.range ?? [from, now];
  const svg = figure.querySelector("svg");
  const redraw = () => {
    figure.outerHTML = chart(data.history, data.reading?.logicalCores, state);
    bindChart(content, data, state);
  };
  figure.onclick = event => {
    if (!event.target.closest("[data-reset]")) return;
    delete state.range;
    redraw();
    content.querySelector(".machine-chart svg").focus();
  };
  let selected;
  const inspect = at => {
    state.at = at;
    svg.querySelector("[data-guide]").setAttribute("d", `M${720*(at-lo)/(hi-lo)} 0V142`);
    const p = points.findLast(p => p.at <= at);
    const detail = figure.querySelector("[data-reading]");
    if (!p || at > p.at + p.elapsed) {
      selected = undefined;
      detail.textContent = time(at) + ". No reading recorded.";
      return;
    }
    if (selected === p) return;
    selected = p;
    detail.innerHTML = readingSummary(p, data.history.titles);
  };
  const stamp = e => {
    const box = svg.getBoundingClientRect();
    return lo + Math.max(0,Math.min(1,(e.clientX-box.left)/box.width))*(hi-lo);
  };
  svg.onpointermove = e => inspect(stamp(e));
  svg.onpointerdown = e => { state.dragStart = stamp(e); svg.setPointerCapture(e.pointerId); inspect(state.dragStart); };
  svg.onpointercancel = () => { delete state.dragStart; };
  svg.onpointerup = e => {
    const start = state.dragStart, end = stamp(e);
    delete state.dragStart;
    if (start != null && Math.abs(end-start)/(hi-lo) > .02) {
      state.range = [Math.min(start,end),Math.max(start,end)];
      redraw();
      content.querySelector(".machine-chart svg").focus();
    }
  };
  svg.onkeydown = e => {
    if (!["ArrowLeft","ArrowRight"].includes(e.key)) return;
    e.preventDefault();
    const right = e.key === "ArrowRight";
    const step = Math.max(60000, (hi - lo) / 100);
    const at = state.at == null ? (right ? lo : hi) : state.at + (right ? step : -step);
    inspect(Math.max(lo, Math.min(hi, at)));
  };
  if (state.at >= lo && state.at <= hi) inspect(state.at);
}

const size = bytes => bytes >= 1e9 ? number(bytes / 1e9) + " GB"
    : bytes >= 1e6 ? number(bytes / 1e6) + " MB" : number(bytes / 1e3) + " KB";

function cachePanel(cache, pruning, topProcess) {
  const names = ["fseventsd", "mds", "backupd", "photoanalysisd"];
  return `<ul class="rows flat machine-rows"><li><strong class="t">Cache folder</strong><div><code>${esc(cache?.path ?? "unavailable")}</code>
    <p class="hint">${cache?.bytes == null ? "Cache size is still being measured or is unavailable." : `Cache size is ${size(cache.bytes)}.`}
    ${cache?.files == null ? "File count is still being measured or is unavailable." : `${cache.files.toLocaleString()} files.`}</p></div></li></ul>
    ${cache?.byteLimit ? `<p class="hint">Foreman cleans up prepared files automatically. It warns if the rest of the cache exceeds ${size(cache.byteLimit)}, Time Machine backs it up, Spotlight can index it, or cleanup fails.</p>` : ""}
    ${cache?.warning ? `<p class="hint" role="status">${esc(cache.warning)}</p>` : ""}
    ${topProcess ? `<p>Top process while the Mac is busy is <strong>${esc(topProcess.name)}</strong>.</p>` : ""}
    <details class="adv"><summary>System process readings</summary>
      ${list(names, name => {
        const reading = cache?.processes?.find(row => row.name === name);
        return `<strong>${name}</strong><span>${reading ? `${number(reading.cpu)}% of one CPU core, ${memory(reading.bytes)} of memory` : cache?.processes ? "Not running at the last sample" : "No reading yet"}</span>`;
      }, "")}
    </details>
    <button type="button" class="quiet" data-clear-base-cache>Clear saved base results</button><p class="hint">The next failed check will compare against the original code again.</p>
    <details class="adv"><summary>Last prepared cache cleanup by project</summary>
      ${list(pruning, row => `<strong>${esc(row.project)}</strong><div class="prose">
        <p>${row.before == null || row.after == null ? "" : `${size(row.before)} before and ${size(row.after)} after. `}${esc(new Date(row.at).toLocaleString())}</p>
        ${row.kept ? list(row.kept, copy => `<code>${esc(copy.name)}</code> <span>${esc(copy.why)}</span>`, "No prepared copies were kept.") : ""}</div>`,
      "No cleanup recorded yet. Check here after Foreman checks for unused prepared copies.")}
    </details>`;
}

function warningsPanel(alerts, now, showGuide = true) {
  const stamp = value => `<time title="${esc(new Date(value).toLocaleString())}">${ago(value, now)}</time>`;
  const guide = `<p class="hint">See what each warning checks and choose which messages Foreman can send.</p>
    <details class="adv"><summary>How warnings work</summary><p class="prose">Warnings in trial record what they would send. You can allow messages, or Foreman can do so after seven quiet days. A warning that fires on three days needs your review.
    Silence pauses messages for that warning. A continuing warning or alarm can send once a day. A new incident can send as soon as it fires. Learned rules record what they would do and take effect when you approve them or after seven quiet days, with a review required if they fire on three days. Always sends marks a safety alarm: it sends as soon as it fires and cannot be silenced.</p></details>`;
  return `${showGuide ? guide : ""}${list(alerts, ({ id, title, measure, action, value, firing, lastSeenOnly, lastFiredAt, lastSentAt, trial, rule, canSilence, silenced }) => {
      const trying = trial && trial.endedAt == null;
      const status = trying ? (trial.days.length >= 3 ? '<span class="state tone-wait">Needs your look</span> Fired on 3 days. Read the trial message, then choose Looks right if you agree.' : `<span title="${esc(new Date(trial.startedAt).toLocaleString())}">In trial since ${esc(new Date(trial.startedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" }))}</span>`)
        : rule ? "In use" : !canSilence ? "Always sends" : silenced ? "Silenced" : "Can send messages";
      const approve = rule ? "Looks right, use it" : "Looks right, allow messages";
      return `<div><strong class="t">${esc(title)}</strong>
        ${firing ? '<span class="hint">Active now</span>' : lastFiredAt != null ? '<span class="hint">Cleared</span>' : ""}
        ${rule && !firing ? "" : `<div class="hint">${lastSeenOnly ? (lastFiredAt == null ? "" : `Last seen: ${stamp(lastFiredAt)}`) : [measure, value].filter(Boolean).map(esc).join(". ")}</div>`}
        ${trial?.text ? `<details class="adv"><summary>Trial message for ${esc(title)}</summary><p class="prose">${esc(trial.text)}</p><p class="hint">Recorded ${trial.count} ${trial.count === 1 ? "time" : "times"} during the trial.</p></details>` : ""}
      </div>
      ${action && (firing || lastFiredAt != null) ? `<p class="hint">${firing ? "" : "If it returns: "}${esc(action)}</p>` : ""}
      <div>${status}${trying && silenced ? ". Silenced" : ""}</div>
      ${(!lastSeenOnly && lastFiredAt != null) || (!rule && lastSentAt != null) ? `<div class="hint">${lastSeenOnly || lastFiredAt == null ? "" : `<div>Fired: ${stamp(lastFiredAt)}</div>`}${rule || lastSentAt == null ? "" : `<div>Sent: ${stamp(lastSentAt)}</div>`}</div>` : ""}
      ${trying || canSilence ? `<div class="row-actions">
        ${trying ? `<button type="button" data-alert-id="${esc(id)}" data-alert-action="seen" aria-label="${approve} for ${esc(title)}">${approve}</button>` : ""}
        ${canSilence ? `<button type="button" data-alert-id="${esc(id)}" data-alert-action="${silenced ? "unsilence" : "silence"}" aria-pressed="${Boolean(silenced)}" aria-label="${silenced ? "Turn back on" : "Silence"} messages for ${esc(title)}">${silenced ? "Turn back on" : "Silence"}</button>` : ""}
      </div>` : ""}`;
    }, "No warnings are listed yet. Keep this page open for the next reading.")}`;
}

const incidentUptime = ms => ms >= 86400000 ? number(ms / 86400000) + " days" : duration(ms);

function incidentCard(incident) {
  const { name, description, reasons, restart, details } = incident;
  const signs = reasons.map(reason => {
    if (reason === "threads") return `It has held ${number(incident.threads)} threads for at least 10 minutes.`;
    if (reason === "cpu") return `It has used at least 80% of one core for an hour. It is now using ${number(incident.cpu)}%.`;
    return `It is using ${number(incident.bytes / 1e9)} GB of memory and has grown over the past hour.`;
  }).join(" ");
  const advice = incident.systemFileWatcher === true
    ? "File changes may be noticed late and tests may fail at random. Restart the Mac to fix this. Foreman picks up its work afterwards."
    : restart ? "Restart this helper to clear the problem. macOS will open it again when needed."
      : "Try quitting and reopening this program.";
  return `<section class="card stack machine-incident"><h2>${esc(name)}</h2><p>${description ? esc(description) + ". " : ""}${signs} It has been running for ${incidentUptime(incident.uptimeMs)}.</p>
    <p class="hint">${advice}</p>
    ${restart ? `<button type="button" class="quiet" data-helper-pid="${esc(restart.pid)}" data-helper-start="${esc(restart.start)}">Restart</button>` : ""}
    ${details ? `<details class="adv"><summary>Details</summary>
      <p class="hint">When first detected, it was using ${number(details.cpu)}% of one core and ${memory(details.bytes)} of memory after running for ${incidentUptime(details.uptimeMs)}.</p>
      ${details.watches?.length ? `<p>Recent file-watch registrations</p><ul class="rows">${details.watches.map(([program, count]) =>
        `<li>${esc(program)} (${number(count)})</li>`).join("")}</ul>`
        : empty(details.watches ? "No recent file-watch registrations were found." : "The Mac’s log did not provide file-watch registrations.")}
    </details>` : ""}</section>`;
}

function waitingPanel(waiting, taskLink, projectName) {
  const tasks = new Map();
  for (const job of waiting) {
    const key = job.task || job.id;
    if (!tasks.has(key)) tasks.set(key, []);
    tasks.get(key).push(job);
  }
  const groups = new Map();
  for (const jobs of tasks.values()) {
    const job = jobs[0];
    const openTry = job.reason.startsWith("Waiting for your open Try it of ");
    const blocker = !openTry && /^(?:Waiting for |Waiting its turn: |Starts after )/.test(job.reason)
      ? job.reason.split(": both change ")[0].match(/\b[a-z][a-z0-9-]*-\d{4,}\b/i)?.[0] : undefined;
    const files = openTry ? undefined : job.reason.match(/: both change (.+)\.$/)?.[1];
    const landing = job.reason.match(/^Waiting: (\d+) tasks? (?:is|are) built and not yet landed, and the limit is (\d+)\./);
    const busy = /^(Waiting for the Mac to calm down|The Mac is busy)/.test(job.reason);
    const heading = blocker ? "Waiting for another task to finish" : landing ? "Waiting for a landing slot" : busy ? "Waiting for the Mac to calm down" : job.reason;
    const key = landing ? `landing:${job.project}` : heading;
    if (!groups.has(key)) groups.set(key, { heading, landing, openTry, rows: [] });
    groups.get(key).rows.push({ job, jobs, blocker, files, landing });
  }
  const render = ({ job, jobs, blocker, files }) => `<div class="machine-job-title">${job.task ? taskLink(job.task, true) : `<strong>${esc(job.label)}</strong>`}</div>
    ${blocker ? `<span class="machine-job-reason hint">After ${taskLink(blocker)}</span>` : ""}
    ${files || jobs.some(item => item.reason !== job.reason) ? `<details class="adv" id="waiting-task-${encodeURIComponent(job.task || job.id)}"><summary>Details</summary>
      ${files ? `<p>${esc(files)}</p>` : ""}${jobs.filter(item => item.reason !== job.reason).map(item => `<p>${md(item.reason)}</p>`).join("")}</details>` : ""}
    <div class="row-actions">${jobs.some(item => item.front) ? '<span class="hint">At the front</span>' :
      `<button class="quiet" type="button" data-machine-front="${esc(job.id)}" aria-label="Move to front: ${esc(job.label)}">Move to front</button>`}</div>`;
  return waiting.length ? [...groups].map(([key, { heading, landing, openTry, rows }]) => {
    const [count, limit] = landing?.slice(1) ?? [];
    const sameLimit = landing && rows.every(row => row.landing?.[1] === count && row.landing?.[2] === limit);
    return `<div><h3${openTry ? ' class="prose"' : ""}>${esc(heading)} (${rows.length})${landing ? ` for ${esc(projectName(rows[0].job.project))}` : ""}</h3>
    ${landing ? `<p class="hint">${sameLimit
      ? `${count} built ${count === "1" ? "task has" : "tasks have"} yet to land. The limit is ${limit} ${limit === "1" ? "task" : "tasks"}.`
      : "This project is at its limit for built tasks waiting to land."} On a Ready task, choose Accept and land or Ask for changes.</p>` : ""}
    ${list(rows.slice(0, 5), render, "", "machine-rows machine-queue")}
    ${rows.length > 5 ? `<details class="adv" id="waiting-group-${encodeURIComponent(key)}"><summary>Show ${rows.length - 5} more</summary>${list(rows.slice(5), render, "", "machine-rows machine-queue")}</details>` : ""}</div>`;
  }).join("")
    : empty("No jobs are waiting for the scheduler.");
}

/** @param {{now: number, task_titles?: Record<string, string | null>, reading?: object, running?: object[], waiting?: ReturnType<typeof import("../worker/machine-jobs.ts").machineJobs>,
 * environment?: ReturnType<typeof import("../worker/environment.ts").problems>,
 * file_sizes?: Awaited<ReturnType<typeof import("../worker/size-tidy.ts").tidyReport>>,
 * history?: object, scheduler_notice?: object, reading_error?: string, provider_levels?: object[], costs?: object[], projects?: object[], cache?: object, prepared_pruning?: object[], top_process?: object,
 * incidents?: ReturnType<ReturnType<typeof import("../worker/machine-incidents.ts").machineIncidentMonitor>["view"]>, cpu_percent?: number, load_one?: number, alerts?: object[], node_warning?: string, node_restarts?: {at: string, text: string}[], slept_today_ms?: number, cores_share_while_active?: number}} data */
export function renderMachine({ environment = [], now, reading, running = [],
  waiting = /** @type {ReturnType<typeof import("../worker/machine-jobs.ts").machineJobs>} */ ([]), history, scheduler_notice, reading_error, provider_levels = [], costs = [], projects = [], cache, prepared_pruning = [], top_process, incidents = [], cpu_percent, load_one, alerts = [], node_warning, node_restarts = [], slept_today_ms = 0,
  cores_share_while_active, file_sizes, task_titles = {} }, chartState = {}) {
  const name = id => projects.find(project => project.id === id)?.name ?? id ?? "Shared jobs";
  const measured = costs.filter(cost => cost.samples);
  const taskLink = (id, showNumber = false) => `<a href="/t/${encodeURIComponent(id)}">${esc(task_titles[id] || id)}</a>${showNumber && task_titles[id] ? ` <span class="hint">${esc(id)}</span>` : ""}`;
  const jobLabel = job => job.task
    ? `${taskLink(job.task, true)} <span>${esc(kinds[job.kind] ?? job.kind)}</span>`
    : `<strong>${esc(job.label)}</strong>`;
  const card = (title, content) => `<section class="card stack"><h2>${title}</h2>${content}</section>`;
  const restarts = rows => `<ul class="rows">${rows.map(row =>
    `<li><time datetime="${esc(row.at)}">${esc(friendlyTime(row.at))}</time> ${esc(row.text)}</li>`).join("")}</ul>`;
  if (Number.isFinite(reading?.at) && now - reading.at < 120000) {
    alerts = alerts.map(alert => alert.id === "machine-reading"
      ? { ...alert, firing: false, title: "Machine readings", value: `Latest reading ${ago(reading.at, now)}` }
      : alert);
  }
  const attention = alerts.filter(a => a.firing || now - (a.lastFiredAt ?? -Infinity) <= 7 * 86400000 ||
    (a.trial?.endedAt == null && a.trial?.days.length >= 3));
  const quiet = alerts.filter(a => !attention.includes(a));
  const warnings = (attention.length ? warningsPanel(attention, now) : "") +
    (quiet.length ? `<details class="adv" id="machine-warnings"><summary>${quiet.length} ${quiet.length === 1 ? "check is" : "checks are"} fine</summary>${warningsPanel(quiet, now, !attention.length)}</details>` : "");
  const queue = `${waiting.length} Foreman ${waiting.length === 1 ? "job is" : "jobs are"} waiting`;
  const busy = waiting.some(job => /Mac is busy|Mac to calm down/.test(job.reason));
  const mac = reading ? `${busy ? "Busy: other" : "Other"} apps are using ${number(reading.cores.other)} of ${number(reading.logicalCores)} cores, and ${queue}.`
    : `Foreman is waiting for a Mac reading, and ${queue}.`;
  return `${environment.length ? `<div class="card notice tone-wait" role="status">Waiting on the Mac: ${environment.map(row =>
    `${row.id ? `<a href="/t/${encodeURIComponent(row.id)}">${esc(row.id)}</a> ` : ""}<div class="prose">${md(row.message)}</div> ${row.action ? `<button class="quiet" data-repair="${esc(row.id)}" data-agent="${esc(row.agent)}">${esc(row.action)}</button>` : ""}`).join(" ")}</div>` : ""}
    ${node_warning ? `<section class="card notice tone-wait" role="status"><p>${esc(node_warning)}</p><button type="button" data-self-update="restart">Restart</button></section>` : ""}
    ${card('Now <span class="machine-live" aria-hidden="true"></span>', `<p>${mac}</p>` + nowPanel(reading, cpu_percent, load_one, slept_today_ms) +
    (cores_share_while_active === undefined ? "" : activeCpuControl(cores_share_while_active, reading)) +
    (reading_error ? `<p class="hint" role="status">${esc(reading_error)} Keep this page open for the next reading.</p>` : ""))}
    ${incidents.map(incidentCard).join("")}
    ${node_restarts.length ? `<details class="adv"><summary>Node restart history</summary>${restarts(node_restarts.slice(0, 10))}
      ${node_restarts.length > 10 ? `<details class="adv"><summary>Show older</summary>${restarts(node_restarts.slice(10))}</details>` : ""}</details>` : ""}
    ${card("Running", list(running, job => {
      const usual = costs.find(cost => cost.project === job.project && cost.kind === job.kind)?.usualSeconds;
      const elapsed = Math.max(0, now - job.at);
      const [amount, unit] = duration(elapsed).split(" ");
      const expected = duration(usual == null ? null : usual * 1000);
      const timing = usual > 0 ? `${expected.endsWith(" " + unit) ? amount : duration(elapsed)} of about ${expected}
        <div class="ins-track" aria-hidden="true"><span style="width:${Math.min(100, elapsed / (usual * 10))}%"></span></div>` : duration(elapsed) + " so far";
      return `<div class="machine-job-title">${jobLabel(job)}</div><span>${cores(job.cores)}, ${memory(job.bytes)}</span><div class="machine-job-timing">${timing}</div>`;
    }, "Nothing is running. Jobs will appear here as they start."))}
    ${scheduler_notice ? `<p class="hint" role="status">${esc(scheduler_notice)}</p>` : ""}
    ${card("Waiting", waitingPanel(waiting, taskLink, name))}
    ${warnings ? card("Warnings and limits", warnings) : ""}
    <section class="card stack">${chart(history, reading?.logicalCores, chartState)}
      <p>Average utilisation while work was available: <strong>${percent(history.utilization)}</strong></p>
    </section>
    ${card("Agent turns", list(provider_levels, ({ agent, level, running, until }) =>
      `<strong>${agent === "claude" ? "Claude" : "Codex"}</strong><span>${esc(running)} running.${level === null ? "" : ` Foreman allows ${esc(level)} turns at a time this hour.`}${until > now ? " Waiting for the provider to accept new turns." : ""}</span>`,
      "Agent levels will appear when the scheduler loads them."))}
    <section class="card"><details class="adv" id="machine-cache"><summary>System processes and cache${cache?.bytes == null ? "" : ` (${size(cache.bytes)} cached)`}</summary>${cachePanel(cache, prepared_pruning, top_process)}</details>
    <details class="adv" id="machine-source-files"><summary>Largest source files${file_sizes?.length ? ` (${file_sizes.length} files)` : ""}</summary>
      <p class="hint">Foreman’s ten largest committed source files and their change over 14 days. Review the findings or file a tidy task. When the queue is idle, Foreman can start one tidy for a file that grew by at least 5%. Tidies never block work.</p>
      ${list(file_sizes ?? [], ({ file, size, growth, findings, can_tidy }) =>
        `<code>${esc(file)}</code><span class="hint">${number(size)} bytes. ${growth === null ? "No history from 14 days ago." : growth === 0 ? "No change." : `${growth > 0 ? "+" : ""}${number(growth)} bytes.`}
          </span>${findings?.length ? `<details class="adv"><summary>${number(findings.length)} scan findings</summary>
            <ul>${findings.map(finding => `<li>${esc(finding)}</li>`).join("")}</ul></details>
            ${can_tidy ? `<div class="row-actions"><button class="quiet" data-tidy-file="${esc(file)}">Tidy this file</button></div>` : ""}`
          : `<span class="hint">${findings ? "No unused or duplicate code found." : "Scan unavailable. Check that TypeScript is installed in the Foreman checkout."}</span>`}`,
      file_sizes ? "No source sizes available. Check that Foreman’s code folder has a Git checkout." : "Scanning source files…")}</details>
    <details class="adv" id="machine-learned"><summary>Learned settings and job costs (${measured.length} measured groups)</summary><h3>Job costs by project</h3>
      ${list(measured, cost => `<strong>${esc(name(cost.project))} <span class="hint">${esc(kinds[cost.kind] ?? cost.kind)}</span></strong>
        <span>${cost.measured ? cores(cost.measured.cores) + ", " + memory(cost.measured.memory * 1024 ** 3) : "Still measuring"} (${cost.samples} measured)</span>`,
      "No job costs measured yet. Measurements appear after jobs finish.")}
      <details class="adv"><summary>Limits changed today</summary>${list(history.changes, change =>
        `<strong>${esc(limits[change.limit] ?? change.limit)}</strong><span>${change.before ?? "Automatic"} to ${change.after ?? "Automatic"} at ${time(change.at)}</span>`,
      "No limit changes recorded today.")}</details></details></section>`;
}

function focusKey(element) {
  if (element.matches("summary")) return element.parentElement.id || element.textContent;
  return JSON.stringify([element.tagName, element.id, element.getAttribute("href"), element.dataset]);
}

export const machine = {
  async load() {
    const view = document.getElementById("view");
    view.innerHTML = '<div id="machine" class="stack"><h1>Machine</h1><p id="machine-feedback" class="hint" role="status"></p><div id="machine-body" class="stack"><p class="empty">Loading Mac readings…</p></div></div>';
    const root = view.querySelector("#machine");
    const content = root.querySelector("#machine-body");
    const feedback = root.querySelector("#machine-feedback");
    let timer, busy = false, moved = false;
    const chartState = {};
    let data, nextHistory = 0, panelsChanged = false;
    const refresh = async () => {
      if (document.hidden || !root.isConnected || busy || moved) return;
      busy = true;
      try {
        const full = Date.now() >= nextHistory;
        const panels = panelsChanged;
        panelsChanged = false;
        const update = full ? await api("/api/machine/page")
          : panels ? await api("/api/machine/page?refresh=panels")
          : await api("/api/machine/page?refresh=live");
        if (full) nextHistory = Date.now() + 60000;
        if (full) data = update;
        else if (panels) data = { ...update, history: data.history };
        // JSON omits optional readings and notices once they clear.
        else data = { ...data, scheduler_notice: undefined, reading_error: undefined, reading: undefined,
          top_process: undefined, cpu_percent: undefined, load_one: undefined, ...update };
        if (!root.isConnected || document.hidden || moved) return;
        const focused = content.contains(document.activeElement) ? document.activeElement : null;
        if (focused?.matches("input, textarea, select, [contenteditable]")) return;
        const key = focused && focusKey(focused);
        const matches = () => [...content.querySelectorAll("summary, button, a, [tabindex]")].filter(el => focusKey(el) === key);
        const occurrence = focused && matches().indexOf(focused);
        const open = new Set([...content.querySelectorAll("details[open]")].map(detail => detail.id || detail.querySelector("summary").textContent));
        this.patch(content, upgradeNotices(data.cli_updates) + renderMachine(data, chartState), undefined, true);
        bindChart(content, data, chartState);
        content.querySelectorAll("details").forEach(detail => { detail.open = open.has(detail.id || detail.querySelector("summary").textContent); });
        if (focused && document.activeElement !== focused) {
          matches()[occurrence]?.focus({ preventScroll: true });
        }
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
        panelsChanged = true;
        void refresh();
      }
    });
    content.addEventListener("click", async event => {
      const upgrade = event.target.closest("[data-upgrade-test]");
      if (upgrade) { await testUpgrade(upgrade); panelsChanged = true; return; }
      const button = event.target.closest("[data-machine-front], [data-alert-action], [data-repair], [data-clear-base-cache], [data-tidy-file], [data-helper-pid]");
      if (!button) return;
      if (moved) { feedback.textContent = "Wait for the current Machine action to finish."; return; }
      moved = true;
      try {
        if (button.dataset.helperPid && !(await confirmAction({
          action: "Restart QuickLookUIService",
          message: "Open file previews may close. macOS will open the helper again when needed.",
        }, button))) return;
        button.disabled = true;
        delete feedback.dataset.refreshError;
        const requestAction = { control: button, managed: true };
        const action = button.dataset.alertAction;
        if (button.dataset.helperPid) {
          feedback.textContent = "Stopping the file preview helper…";
          const result = await api("/api/machine/restart-helper", { method: "POST", action: requestAction,
            body: { pid: Number(button.dataset.helperPid), start: Number(button.dataset.helperStart), confirmed: true } });
          feedback.textContent = result.message;
        } else if (button.dataset.tidyFile) {
          feedback.textContent = "Queuing a tidy task…";
          const { task } = await api("/api/machine/tidy", { method: "POST", action: requestAction, body: { file: button.dataset.tidyFile } });
          feedback.innerHTML = `Tidy task <a href="/t/${esc(task.id)}">${esc(task.id)}</a> is on the board.`;
        } else if (button.hasAttribute("data-clear-base-cache")) {
          feedback.textContent = "Clearing the saved results…";
          await api("/api/machine/base-check-cache", { method: "DELETE", action: requestAction });
          feedback.textContent = "Saved base results cleared.";
        } else if (button.dataset.repair) {
          feedback.textContent = "Checking the repair…";
          const agent = button.dataset.agent;
          const result = agent ? await api("/api/providers/test", { method: "POST", action: requestAction, body: { agent } })
            : await api("/api/machine/repair", { method: "POST", action: requestAction, body: { id: button.dataset.repair } });
          feedback.textContent = result.message || "Foreman will check again automatically.";
        } else if (action) {
          feedback.textContent = "Saving the alert setting…";
          await api("/api/alerts", { method: "POST", action: requestAction, body: { id: button.dataset.alertId, action } });
          feedback.textContent = action === "silence" ? "Messages silenced." : action === "unsilence" ? "Messages turned back on." : "Trial marked as seen.";
        } else {
          feedback.textContent = "Moving to the front…";
          await api("/api/machine/front", { method: "POST", action: requestAction, body: { id: button.dataset.machineFront } });
          feedback.textContent = "Moved to the front of the queue.";
        }
      } catch (error) {
        feedback.textContent = error.message;
      } finally {
        moved = false;
        if (button.disabled && root.isConnected) { feedback.tabIndex = -1; feedback.focus({ preventScroll: true }); }
        button.disabled = false;
        panelsChanged = true;
        void refresh();
      }
    });
    await visible();
  },
  unmount() { this.cleanup?.(); },
};
