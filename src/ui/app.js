// Foreman board. No build step: one ES module, server-sent events for live updates.
// Rule: every click answers at once (optimistic), the server confirms afterwards.

import { mountChat, chatEvent, isOpen, fitText, imagePreview } from "./chat.js";
import { setupProject, mountSetup, buildStorageHtml, retentionField } from "./setup.js";
import { buildErrorHtml } from "./build-errors.js";
import { outcomeText, suggestionKey, ruleText } from "./insights.js";

const view = document.getElementById("view");
const nav = document.getElementById("nav");
const linkState = document.getElementById("link-state");
const updatePinHeight = () => view.style.setProperty("--pin-h", `${view.querySelector("#task .page-head.pinned")?.offsetHeight || 0}px`);
window.addEventListener("resize", updatePinHeight);
const rail = document.querySelector(".rail");
new ResizeObserver(() => document.documentElement.style.setProperty("--rail-h", `${rail.offsetHeight}px`)).observe(rail);

const searchToggle = document.getElementById("rail-search-toggle");
function toggleRailSearch(open) {
  searchToggle.setAttribute("aria-expanded", String(open));
  if (open) document.getElementById("goto-id").focus();
}
searchToggle.onclick = () => toggleRailSearch(searchToggle.getAttribute("aria-expanded") !== "true");
rail.addEventListener("keydown", e => {
  if (e.key !== "Escape" || searchToggle.getAttribute("aria-expanded") !== "true" || !searchToggle.offsetWidth) return;
  e.preventDefault();
  toggleRailSearch(false);
  searchToggle.focus();
});

let diffModule;
function mountDiff(host, options) {
  if (diffModule) return diffModule.mountDiff(host, options);
  host.innerHTML = '<p class="hint" role="status">Loading changes…</p>';
  let viewer;
  const load = async () => {
    try {
      diffModule = await import("./diff.js");
      if (host.isConnected) viewer = diffModule.mountDiff(host, options);
    } catch (error) {
      host.innerHTML = `<p class="inline-error" role="alert">${esc(error.message)} Reload the page and open the changes again.</p>`;
    }
  };
  void load();
  return { reload: () => viewer ? viewer.reload() : undefined };
}

const store = {
  overview: { needs_you: [], waiting: [], running: [], recent: [], projects: [] },
  activity: new Map(), // task id -> latest plain sentence
  drafts: new Map(),   // task id -> { key, text } an open note box
  answers: new Map(),  // task id -> answers to the planner's questions
  pending: new Map(),  // task id -> "Approving…"
  errors: new Map(),   // task id -> plain sentence
};

// ---------- small helpers ----------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function folderPath(path, { terminal = true } = {}) {
  const value = esc(path);
  return `<span class="prose actions flush"><code class="file">${value}</code>
    <button type="button" class="quiet" data-copy-path="${value}" aria-label="Copy path ${value}">Copy path</button>
    ${terminal ? `<button type="button" class="quiet" data-terminal-path="${value}" aria-label="Open ${value} in Terminal">Open in Terminal</button>` : ""}
    <span class="hint" aria-live="polite"></span></span>`;
}

async function api(path, options) {
  let res;
  try {
    res = await fetch(path, options && { method: options.method, headers: { "content-type": "application/json" }, body: JSON.stringify(options.body ?? {}) });
  } catch {
    throw new Error("Foreman isn't answering. Check that it is running on this Mac.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || "That didn't work. Try again."), { status: res.status, checks: data.checks });
  return data;
}

function normTaskId(value) {
  const match = value.match(/^\s*([a-z0-9]+)-0*(\d{1,4})\s*$/i);
  return match && Number(match[2]) > 0 ? match[1].toLowerCase() + "-" + match[2].padStart(4, "0") : null;
}
document.getElementById("goto").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = document.getElementById("goto-id"), msg = document.getElementById("goto-msg");
  const value = input.value, id = normTaskId(value);
  msg.textContent = "";
  if (!id) { msg.textContent = "No task with that number"; return; }
  try {
    await api("/api/tasks/" + encodeURIComponent(id));
    if (input.value !== value) return;
    input.value = ""; go("/t/" + id);
  } catch (ex) {
    if (input.value === value) msg.textContent = ex.status === 404 ? "No task with that number" : ex.message;
  }
});
async function loadGotoList() {
  try {
    const { tasks } = await api("/api/tasks");
    document.getElementById("goto-list").innerHTML = tasks.map(t => `<option value="${esc(t.id)}">${esc(t.title)}, ${esc(projectName(t.project))}</option>`).join("");
  } catch {}
}
document.getElementById("goto-id").addEventListener("focus", loadGotoList);
document.getElementById("goto-id").addEventListener("input", (e) => {
  document.getElementById("goto-msg").textContent = "";
  if (Array.from(document.getElementById("goto-list").options).some(option => option.value === e.target.value)) e.target.form.requestSubmit();
});

const sameDay = (a, b) => a.toDateString() === b.toDateString();
function when(iso) {
  if (!iso) return "";
  const d = new Date(iso), now = new Date();
  if (sameDay(d, now)) return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const opts = d.getFullYear() === now.getFullYear() ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" };
  return d.toLocaleDateString([], opts);
}
// A plain list of times: browsers draw <input type="time"> as a text box with no picker.
const timeOptions = (value) => { const times = []; for (let m = 5 * 60; m <= 12 * 60; m += 15) times.push(`${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`); if (value && !times.includes(value)) times.push(value); times.sort(); const label = (x) => { const [h, m] = x.split(":").map(Number); return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`; }; return `<option value="" ${value ? "" : "selected"}>Off</option>` + times.map((x) => `<option value="${x}" ${x === value ? "selected" : ""}>${label(x)}</option>`).join(""); };
const dayLabel = (day) => { const d = new Date(day + "T12:00:00"); return sameDay(d, new Date()) ? "Today" : d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" }); };
const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
function tokens(n) {
  n = Number(n) || 0;
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + "M";
  if (n >= 1e3) return Math.round(n / 1e3) + "k";
  return String(n);
}
// List prices per million tokens: input, five-minute cache write, cache hit.
const PRICES = { "opus-5-5": [4, 5, 0.20], "opus 5.5": [4, 5, 0.20], "fable-5-2": [8, 10, 0.20] };
function cacheUsage(runs) {
  let input = 0, read = 0, write = 0, dollars = null;
  for (const run of runs) {
    const t = run.tokens || {}, cached = t.cached || 0, written = t.written || 0;
    input += (t.input || 0) - cached - written;
    read += cached; write += written;
    const price = Object.entries(PRICES).find(([model]) => (run.model || "").toLowerCase().includes(model))?.[1];
    if (price) dollars = (dollars ?? 0) + (cached * (price[0] - price[2]) - written * (price[1] - price[0])) / 1e6;
  }
  return { input, read, write, ratio: input + read + write ? read / (input + read + write) : 0, saved: read, dollars };
}
const projectName = (id) => store.overview.projects.find((p) => p.id === id)?.name || id;

const hasPlan = t => t.has_plan ?? Boolean(t.plan?.trim());
const loadingLine = '<p class="empty" role="status">Loading…</p>';

const STATE_WORDS = {
  inbox: "Waiting to start", planning: "Planning", "plan-ready": "Plan ready for you", queued: "In line",
  running: "Working", checking: "Checking the work", ready: "Ready for you", landing: "Merging and pushing", decision: "Needs your decision", questions: "Has questions for you", stuck: "Stuck", done: "Done", cancelled: "Cancelled",
};
const LIVE = new Set(["planning", "running", "checking", "landing"]);
const stateWord = (t) => t.state === "done" && t.unlanded ? "Done (code not landed)" : (t.kind === "batch" && { running: "Planning the batch", ready: "Batch plan ready" }[t.state]) || (t.kind === "research" ? { running: "Researching", ready: "Report ready" }[t.state] : "") || STATE_WORDS[t.state] || t.state;
const stateClass = (t) => (LIVE.has(t.state) ? "live tone-info" : t.state === "stuck" ? "bad tone-bad" : t.needs_you || t.state === "done" && t.unlanded ? "wait tone-wait" : t.state === "done" ? "tone-good" : "tone-quiet");
function statusSentence(t) {
  if (t.state === "done" && t.unlanded) return `Code not landed: ${t.unlanded} changed ${t.unlanded === 1 ? "file remains" : "files remain"} on branch ${t.branch} or in the task copy. Land it now checks the changes and gets them ready to accept.`;
  const waits = backlogWaits(t);
  if (waits.length) return waits.map(id => `Waits for ${id}, which is in the backlog.`).join(" ");
  if (t.state === "queued" && t.overlap) {
    const elapsed = t.overlap.since ? Math.max(0, Math.floor((Date.now() - Date.parse(t.overlap.since)) / 60000)) : 0;
    const minutes = Math.max(1, t.overlap.expected_minutes - elapsed);
    return `Waiting for ${t.overlap.task}: both change ${t.overlap.files.join(", ")}${t.overlap.why ? " (" + t.overlap.why + ")" : ""}.${t.overlap.expected_minutes ? " " + t.overlap.task + " usually needs about " + minutes + (minutes === 1 ? " more minute." : " more minutes.") : ""} This task starts from the latest code when the overlap clears.`;
  }
  if (["inbox", "queued"].includes(t.state) && t.backlog) return t.state === "queued" ? "Plan approved and in the backlog. It starts when you start it." : "In the backlog. It starts when you start it.";
  if (t.worker?.pause?.reason && t.worker.pause.until > Date.now()) return t.worker.pause.reason;
  if (["inbox", "queued"].includes(t.state) && t.after?.length) return `Waiting for ${t.after.join(", ")} to land${!t.kind && (!hasPlan(t) || t.replan) ? "; it will be planned then" : ""}.`;
  const waiting = store.activity.get(t.id);
  if (["inbox", "queued", ...LIVE].includes(t.state) && waiting?.startsWith("Waiting for the Mac:")) return waiting;
  if (t.kind === "research" && t.state === "ready") return "The research report is ready.";
  if (t.kind === "research" && t.state === "running") return "Investigating the question.";
  if (t.state === "decision" && t.decision?.headline) return t.decision.headline;
  if (t.state === "stuck") {
    const headline = t.needs_you_reason?.match(/^(.+ still fails after two fix attempts: \d+ blocking findings?)/);
    if (headline) return headline[1];
  }
  if (t.state === "stuck" && t.needs_you_reason?.startsWith("You chose to resolve the conflict yourself. Open the task’s working folder under Result")) return "Open the working folder, fix the conflicted files, stage them with git add, then press Try again.";
  if (t.needs_you && t.needs_you_reason) return t.needs_you_reason;
  return {
    inbox: "Waiting to start.", planning: "Working out a plan.", "plan-ready": "The plan is ready for you to approve.",
    queued: "In line. It starts as soon as a slot is free.", running: "Working on it now.", checking: "Checking that the work does what was asked.",
    ready: "Finished and ready for you to look at.", landing: "Merging with the latest code and pushing.", questions: "Foreman has questions before it can plan this.", stuck: "Stopped and needs you.", done: "Done.", cancelled: "Cancelled. Its working folder and unaccepted code are removed; history and usage are kept.",
  }[t.state] || "";
}

// Link plain web addresses while preserving escaped text and existing markup.
function webLinks(html) {
  return html.split(/(<a\b[^>]*>[\s\S]*?<\/a>|<[^>]+>)/g).map((part) => part.startsWith("<") ? part : part.replace(/https?:\/\/(?:&(?!quot;|lt;|gt;)|[^\s<>&])+[a-zA-Z0-9/#=]/g, (url) => `<a href="${url}" target="_blank" rel="noopener">${url}</a>`)).join("");
}

// Minimal, safe markdown: headings, lists, fenced code, inline code, bold, links, paragraphs.
function md(src) {
  if (!src || !src.trim()) return "";
  const inline = (s) => esc(s)
    .replace(/`([^`]+)`/g, (_, c) => (/^[\w@.()\[\]\/-]+\.[a-z]{1,5}(:\d+(-\d+)?)?$/i.test(c) || /^[\w@.()\[\]-]+(\/[\w@.()\[\]-]+)+\/?(:\d+(-\d+)?)?$/.test(c) ? `<code class="file">${c}</code>` : `<code>${c}</code>`))
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\[([a-z0-9]+-\d{4})\]\(\/t\/\1\)/g, '<a href="/t/$1">$1</a>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)<>"\x27]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  const out = [];
  const lines = src.replace(/\r/g, "").split("\n");
  const cells = line => line.trim().replace(/^\||\|$/g, "").split("|").map(cell => cell.trim());
  const item = line => /^(\s*)(?:[-*]|(\d+)[.)])\s+(.*)$/.exec(line ?? "");
  function list(first) {
    const tag = first[2] ? "ol" : "ul";
    const start = first[2] && Number(first[2]) !== 1 ? ` start="${first[2]}"` : "";
    let html = `<${tag}${start}>`;
    while (i < lines.length) {
      const next = item(lines[i]);
      if (!next || next[1].length !== first[1].length || !!next[2] !== !!first[2]) break;
      html += "<li>" + inline(next[3].replace(/^\[( |x)\]\s*/i, (_, c) => c === " " ? "☐ " : "☑ "));
      i++;
      while (true) {
        while (i < lines.length && !lines[i].trim()) i++;
        const child = item(lines[i]);
        if (!child || child[1].length <= first[1].length) break;
        html += list(child);
      }
      html += "</li>";
    }
    return html + `</${tag}>`;
  }
  let i = 0, para = [];
  const flush = () => { if (para.length) { out.push("<p>" + para.map(inline).join("<br>") + "</p>"); para = []; } };
  while (i < lines.length) {
    const line = lines[i];
    if (/^```/.test(line)) {
      flush(); const code = []; i++;
      while (i < lines.length && !/^```/.test(lines[i])) code.push(lines[i++]);
      i++; out.push("<pre><code>" + esc(code.join("\n")) + "</code></pre>"); continue;
    }
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) { flush(); const level = Math.min(4, h[1].length + 1); out.push(`<h${level}>${inline(h[2])}</h${level}>`); i++; continue; }
    if (line.includes("|") && lines[i + 1]?.includes("|")) {
      const header = cells(line), separators = cells(lines[i + 1]);
      if (header.length === separators.length && separators.every(cell => /^:?-+:?$/.test(cell))) {
        flush();
        const align = separators.map(cell => cell.startsWith(":") && cell.endsWith(":") ? "center" : cell.endsWith(":") ? "right" : "left");
        const row = (values, tag) => "<tr>" + align.map((side, n) => `<${tag} class="align-${side}">${inline(values[n] || "")}</${tag}>`).join("") + "</tr>";
        const rows = [];
        i += 2;
        while (i < lines.length && lines[i].includes("|")) rows.push(row(cells(lines[i++]), "td"));
        out.push('<div class="table-wrap" tabindex="0"><table><thead>' + row(header, "th") + "</thead><tbody>" + rows.join("") + "</tbody></table></div>");
        continue;
      }
    }
    const li = item(line);
    if (li) { flush(); out.push(list(li)); continue; }
    if (!line.trim()) { flush(); i++; continue; }
    if (/\(1\)\s.+\s\(2\)\s/.test(line)) {
      lines.splice(i, 1, ...line.trim().replace(/(?:^|\s+)\((\d+)\)\s+/g, "\n$1. ").trim().split("\n"));
      continue;
    }
    para.push(line.trim()); i++;
  }
  flush();
  return webLinks(out.join(""));
}

// Re-render a region without losing what the owner is typing.
function showUndo(host, task) {
  const stuck = task.state === "stuck" && task.reverts;
  const visible = stuck || task.state === "done" && (task.undone || !task.reverts && (task.landed_commit || task.build));
  const key = JSON.stringify([task.id, task.state, task.undone, task.build, task.needs_you_reason]);
  if (!host || host.dataset.key === key) return;
  host.dataset.key = key;
  host.replaceChildren();
  if (!visible) return;
  const link = id => `<a href="/t/${encodeURIComponent(id)}">${esc(id)}</a>`;
  if (task.undone) {
    host.innerHTML = `<p>Undone by ${link(task.undone.by)}.</p>`;
    return;
  }
  host.innerHTML = '<details class="adv"><summary>Undo this change</summary><div class="stack"></div></details>';
  const details = host.firstElementChild, panel = details.querySelector("div");
  const url = `/api/tasks/${encodeURIComponent(task.id)}/undo`;
  details.ontoggle = async () => {
    if (!details.open) return;
    panel.innerHTML = '<p class="hint" role="status">Checking the landing commit…</p>';
    try {
      const preview = stuck ? { reason: task.needs_you_reason, manual: true } : await api(url);
      panel.innerHTML = preview.allowed
        ? `<div class="undo-diff"></div><p class="hint">${preview.later.length ? "Later tasks that changed these files: " + preview.later.map(link).join(", ") : "No later task changed these files."}</p><p class="hint">Confirm to revert this change, run the landing checks and push a new commit. Earlier commits stay in history.</p>`
        : `<p class="hint">${esc(preview.reason)} ${preview.existing ? link(preview.existing) : ""}</p>`;
      if (preview.allowed) mountDiff(panel.querySelector(".undo-diff"), { patch: preview.diff });
      if (!preview.allowed && !preview.manual) return;
      const button = document.createElement("button");
      button.className = "primary";
      button.textContent = preview.allowed ? "Undo this change" : task.build ? "Make a task to undo it" : "Ask an agent to prepare the undo";
      panel.append(button);
      button.onclick = async () => {
        button.disabled = true;
        try {
          const id = task.reverts?.task || task.id, commit = task.reverts?.commit || task.landed_commit;
          const result = preview.allowed ? await api(url, { method: "POST" }) : await api(`/api/projects/${encodeURIComponent(task.project)}/tasks`, {
            method: "POST", body: { title: `Prepare an undo for ${id}`, request: `Prepare an undo for ${id}${commit ? " at commit " + commit : ""}. ${preview.reason} Preserve later changes.`, jira_key: task.jira_key }
          });
          go(`/t/${result.task.id}`);
        } catch (error) {
          panel.querySelector('[role="alert"]')?.remove();
          panel.insertAdjacentHTML("beforeend", `<p class="inline-error" role="alert">${esc(error.message)} Close and reopen this section to check again.</p>`);
          button.disabled = false;
        }
      };
    } catch (error) {
      panel.innerHTML = `<p class="inline-error" role="alert">${esc(error.message)} Close and reopen this section to try again.</p>`;
    }
  };
}

const queued = new Map(), pending = new Map(), newItems = new Map(), revealItems = new Set();
let frame, userTurn = false, turnTimer, above, aboveTarget, updateNotice, showItems;
function updatesNotice() {
  if (!updateNotice) {
    updateNotice = document.createElement("div");
    updateNotice.className = "hint updates-above";
    updateNotice.setAttribute("role", "status");
    document.body.append(updateNotice);
  }
  return updateNotice;
}
function retryPending() {
  for (const [el, retry] of [...pending]) {
    if (el.isConnected) retry();
    else { pending.delete(el); newItems.delete(el); revealItems.delete(el); }
  }
  updateNewItems();
}
function updateNewItems() {
  let count = 0;
  for (const groups of newItems.values()) for (const n of groups.values()) count += n;
  if (count && !showItems) {
    showItems = document.createElement("button");
    showItems.type = "button";
    showItems.className = "quiet";
    showItems.onclick = () => {
      for (const el of newItems.keys()) revealItems.add(el);
      queuePaint(pending, retryPending);
    };
    updatesNotice().append(showItems);
  }
  if (showItems) {
    const label = `${count} new item${count === 1 ? "" : "s"}, show`;
    if (showItems.textContent !== label) showItems.textContent = label;
    showItems.hidden = !count;
  }
}
// Live repaints wait until the owner stops scrolling. A page that changes under a scroll in progress reads as a jump, and Safari drops the scroll's momentum.
let scrolledAt = 0, scrollBegan = 0;
if (typeof addEventListener === "function") for (const type of ["scroll", "wheel", "touchmove"]) {
  addEventListener(type, () => {
    const now = Date.now();
    if (now - scrolledAt > 250) scrollBegan = now;
    scrolledAt = now;
    if (type === "scroll" && newItems.size && !scrollY) queuePaint(pending, retryPending);
  }, { passive: true, capture: true });
}
// Milliseconds left to wait, or 0. A scroll that never pauses stops holding updates back after 8 seconds.
const scrollWait = () => { const now = Date.now(); return now - scrollBegan > 8000 ? 0 : Math.max(0, 250 - (now - scrolledAt)); };
for (const event of ["click", "input", "change", "keydown", "submit"]) {
  document.addEventListener(event, e => {
    // Events the page dispatches itself (e.g. the project page's "change") are not the owner acting.
    if (!e.isTrusted) return;
    userTurn = true;
    clearTimeout(turnTimer);
    turnTimer = setTimeout(() => { userTurn = false; }, 0);
  }, true);
}

function queuePaint(key, paint) {
  queued.set(key, paint);
  if (frame) return;
  const flush = () => {
    const wait = scrollWait();
    if (wait) { frame = setTimeout(() => { frame = requestAnimationFrame(flush); }, wait); return; }
    frame = null;
    const paints = [...queued.values()];
    queued.clear();
    // A live frame can run before the timer that ends the current input turn.
    const previousTurn = userTurn;
    userTurn = false;
    try { holdAnchor(() => paints.forEach(run => run())); }
    finally { userTurn = previousTurn; }
  };
  frame = requestAnimationFrame(flush);
}

function showAbove(target) {
  aboveTarget = target;
  if (!above) {
    above = document.createElement("button");
    above.className = "quiet";
    above.textContent = "New updates above. Show them";
    above.onclick = () => { aboveTarget?.scrollIntoView(); above.hidden = true; };
    updatesNotice().append(above);
    addEventListener("scroll", () => {
      if (!above.hidden && (!aboveTarget?.isConnected || aboveTarget.getBoundingClientRect().top >= 0 || !scrollY)) above.hidden = true;
    }, { passive: true });
  }
  above.hidden = false;
}

let anchoring = false, changedAbove;
function readingTop() {
  const railBottom = rail.getBoundingClientRect().bottom;
  const pinned = view.querySelector(".page-head.pinned")?.getBoundingClientRect();
  return Math.max(0, railBottom, pinned?.top <= railBottom + 4 ? pinned.bottom : 0);
}

function holdAnchor(write) {
  if (anchoring || !scrollY) return write();
  // Sample below the sticky header. Keep nearby fallbacks if the first row disappears.
  const top = readingTop();
  const x = Math.min(innerWidth - 1, view.getBoundingClientRect().left + view.clientWidth / 2);
  const anchors = [];
  for (const y of [top + 1, top + 32, top + 96]) {
    let el = document.elementsFromPoint(x, y).find(node => node !== view && view.contains(node) && !node.closest(".pinned"));
    // A container's top stays put when rows move inside it, so anchor on its first child reaching the line.
    for (let child = el?.firstElementChild; child; child = el.firstElementChild) {
      while (child && child.getBoundingClientRect().bottom <= y) child = child.nextElementSibling;
      if (!child) break;
      el = child;
    }
    if (el) anchors.push([el, el.getBoundingClientRect().top]);
  }
  const start = scrollY;
  anchoring = true;
  changedAbove = [];
  try { return write(); } finally {
    anchoring = false;
    const anchor = anchors.find(([el]) => el.isConnected);
    if (anchor && start === scrollY) {
      const delta = anchor[0].getBoundingClientRect().top - anchor[1];
      if (delta) scrollBy(0, delta);
      if (delta > 3) {
        const target = changedAbove.find(el => el.isConnected && el.getBoundingClientRect().top < 0);
        showAbove(target || view);
      }
    }
  }
}

// A surviving control gets the latest handler and its latest page data.
const bindings = new WeakMap();
function bind(node, type, handler, key = type) {
  if (!node) return;
  let previous = bindings.get(node);
  if (!previous) bindings.set(node, previous = new Map());
  if (previous.has(key)) node.removeEventListener(type, previous.get(key));
  previous.set(key, handler);
  node.addEventListener(type, handler);
}

function nodeKey(node) {
  if (node.nodeType !== 1) return "";
  for (const attr of ["id", "data-key", "data-task", "data-activity", "data-gate-log", "data-log", "data-reply", "data-keep", "data-folder", "aria-label"]) {
    if (node.hasAttribute(attr)) {
      const action = attr === "data-task" ? node.getAttribute("data-act") || "" : "";
      return node.nodeName + attr + "=" + node.getAttribute(attr) + ":" + action;
    }
  }
  return node.localName === "a" ? "a:" + node.getAttribute("href") : "";
}

// Plan the edits before applying them so a protected ancestor can veto a structural change.
function morph(root, fresh, protectedNodes, userAction = false, reading = [], deferInsert) {
  const edits = [];
  let deferred = false;
  const held = node => protectedNodes.some(active => node.contains(active));
  // Only the owner may remove an open section on screen.
  const occupied = node => held(node) || reading.some(open => node.contains(open));
  function children(parent, next) {
    const old = [...parent.childNodes], keyed = new Map();
    for (const node of old) {
      const key = nodeKey(node);
      if (!key) continue;
      if (!keyed.has(key)) keyed.set(key, []);
      keyed.get(key).push(node);
    }
    const nextKeys = new Set([...next.childNodes].map(nodeKey));
    let cursor = 0;
    const used = new Set(), order = [];
    for (const child of [...next.childNodes]) {
      const key = nodeKey(child);
      let match = key ? keyed.get(key)?.shift() : null;
      if (!key) {
        for (let i = cursor; i < old.length; i++) {
          if (nodeKey(old[i])) {
            if (!used.has(old[i]) && nextKeys.has(nodeKey(old[i]))) break;
            continue;
          }
          if (!used.has(old[i]) && old[i].nodeName === child.nodeName) { match = old[i]; break; }
        }
      }
      if (used.has(match)) match = null;
      order.push(match || child);
      if (!match) continue;
      used.add(match);
      while (used.has(old[cursor])) cursor++;
      if (protectedNodes.includes(match)) {
        if (!match.isEqualNode(child) || match.value !== child.value || match.checked !== child.checked ||
            (match.localName === "select" && [...match.options].some((option, i) => option.selected !== child.options[i]?.selected))) deferred = true;
        continue;
      }
      if (match.nodeType !== 1) {
        if (match.data !== child.data) edits.push(() => { match.data = child.data; });
        continue;
      }
      if (match.hasAttribute("data-diff-host") && child.hasAttribute("data-diff-host")) continue;
      // An open section on screen stays as it is until the owner closes it. One still showing
      // its first "Loading…" placeholder (data-loading) may fill in once.
      const frozen = !userAction && reading.includes(match) && !match.hasAttribute("data-loading"), mark = edits.length;
      for (const name of new Set([...match.getAttributeNames(), ...child.getAttributeNames()])) {
        if (name === "open" && match.localName === "details") continue;
        if (name === "data-wired" || name === "style" && match.matches("textarea[data-draft], .chat-form textarea")) continue;
        const value = child.getAttribute(name);
        if (match.getAttribute(name) !== value) edits.push(() => value === null ? match.removeAttribute(name) : match.setAttribute(name, value));
      }
      children(match, child);
      if (frozen && edits.length > mark) { edits.length = mark; deferred = true; continue; }
      // Browser edits change live properties independently of the markup.
      if (child.localName === "select") {
        const selected = [...child.options].map(option => option.selected);
        // Keep the owner's unsaved choice unless the saved choice itself changed.
        const chosen = (select, key) => [...select.options].filter(option => option[key]).map(option => option.value).join("\n");
        const saved = select => chosen(select, "defaultSelected") || (select.multiple ? "" : select.options[0]?.value ?? "");
        const live = [...match.options].filter(option => option.selected).map(option => option.value);
        const keep = chosen(match, "selected") !== saved(match) && saved(match) === saved(child);
        edits.push(() => {
          const options = [...match.options];
          if (keep && live.every(value => options.some(option => option.value === value))) {
            return options.forEach(option => { if (option.selected !== live.includes(option.value)) option.selected = live.includes(option.value); });
          }
          selected.forEach((value, i) => {
            if (match.options[i].selected !== value) match.options[i].selected = value;
          });
        });
      } else if (child.localName === "input" || child.localName === "textarea") {
        const { value, checked } = child;
        // Compare defaults before applying attribute and textarea edits. An unchanged
        // default leaves the owner's live value intact, including after focusout.
        if (match.defaultValue !== child.defaultValue && match.value !== value) edits.push(() => { match.value = value; });
        if (child.localName === "input" && match.defaultChecked !== child.defaultChecked && match.checked !== checked) edits.push(() => { match.checked = checked; });
      }
    }
    if (deferInsert?.(parent, order, used)) { deferred = true; return; }
    const removed = old.filter(node => !used.has(node));
    // A user action can dismiss a protected subtree, for example by switching tabs.
    if (!userAction && removed.some(occupied)) throw blocked;
    if (removed.length || order.some((node, i) => old[i] !== node)) {
      // Walk backwards. Move siblings around protected nodes without detaching them.
      const kept = old.filter(node => used.has(node) && held(node));
      if (order.filter(node => used.has(node) && held(node)).some((node, i) => node !== kept[i])) throw blocked;
      edits.push(() => {
        removed.forEach(node => node.remove());
        let before = null;
        for (const node of order.toReversed()) {
          if (node.parentNode !== parent || node.nextSibling !== before) {
            if (!held(node)) parent.insertBefore(node, before);
            if (anchoring && node.nodeType === 1) changedAbove.push(node);
          }
          before = node;
        }
      });
    }
  }
  const blocked = {};
  try { children(root, fresh); } catch (error) { if (error === blocked) return null; throw error; }
  edits.forEach(edit => edit());
  return !deferred;
}

function visibleInsertions(parent, order, used, top, bottom, alreadyWaiting = false) {
  const cards = ".card, .ticket, .proj:not(.add), li[data-key]";
  const insertions = order.flatMap((node, i) => {
    if (used.has(node) || node.nodeType !== 1) return [];
    const count = node.matches(cards) ? 1 : node.querySelectorAll(cards).length;
    return count ? [{ i, count }] : [];
  });
  if (!insertions.length || !parent.getClientRects().length || parent.closest("details:not([open]), [data-loading]")) return 0;
  const existing = node => used.has(node) && node.nodeType === 1 && node.getClientRects().length;
  // Use surviving siblings as markers for where the next paint would put each card.
  const visible = alreadyWaiting || insertions.some(({ i }) => {
    const next = order.slice(i + 1).find(existing);
    const previous = order.slice(0, i).findLast(existing);
    const start = previous?.getBoundingClientRect().bottom ?? parent.getBoundingClientRect().top;
    const end = next?.getBoundingClientRect().top ?? start;
    // A card can land in the visible gap even if its next sibling is below the viewport.
    return Math.max(start, end) >= top && Math.min(start, end) < bottom;
  });
  return visible ? insertions.reduce((total, { count }) => total + count, 0) : 0;
}

const blockedPaint = Symbol();
let paintingPage;
function patch(el, html, repaint) {
  if (!el) return;
  const template = document.createElement("template");
  template.innerHTML = html;
  const selection = window.getSelection();
  const protectedNodes = [...el.querySelectorAll("#task-edit[open], #c-after[open], [role=menu]:hover")];
  if (el.closest("#c-after[open]")) protectedNodes.push(el);
  if (el.contains(document.activeElement) && document.activeElement.matches("input, select, textarea, [contenteditable]")) protectedNodes.push(document.activeElement);
  if (selection?.rangeCount && !selection.isCollapsed && selection.getRangeAt(0).intersectsNode(el)) {
    const common = selection.getRangeAt(0).commonAncestorContainer;
    const selected = common.parentElement?.closest("pre[data-log]") || (common.nodeType === 1 ? common : common.parentElement);
    protectedNodes.push(el.contains(selected) ? selected : el);
  }
  const reading = [...el.querySelectorAll("details[open]")].filter(open => {
    const { top, bottom } = open.getBoundingClientRect();
    return bottom > 0 && top < innerHeight;
  });
  const logs = [...el.querySelectorAll("pre[data-log]")].map(p => [p, p.scrollTop, p.scrollTop + p.clientHeight >= p.scrollHeight - 4]);
  const reveal = revealItems.delete(el);
  const waitingItems = new Map();
  const deferCards = !userTurn && !reveal && scrollY && view.contains(el) && el.childElementCount;
  const top = deferCards ? readingTop() : 0;
  const deferInsert = deferCards ? (parent, order, used) => {
    const count = visibleInsertions(parent, order, used, top, innerHeight, newItems.get(el)?.has(parent));
    if (count) waitingItems.set(parent, count);
    return count > 0;
  } : undefined;
  holdAnchor(() => {
    const result = protectedNodes.includes(el) ? null : morph(el, template.content, protectedNodes, userTurn, reading, deferInsert);
    if (waitingItems.size) newItems.set(el, waitingItems);
    else if (result !== null || !scrollY) newItems.delete(el);
    else if (reveal) revealItems.add(el);
    updateNewItems();
    if (result) pending.delete(el);
    else {
      pending.set(el, paintingPage?.paint || repaint || (() => patch(el, html)));
      if (result === null && paintingPage) throw blockedPaint;
    }
    for (const p of el.querySelectorAll("pre[data-log]")) {
      const was = logs.find(([node]) => node === p);
      if (!protectedNodes.some(node => node.contains(p) || p.contains(node))) p.scrollTop = !was || was[2] ? p.scrollHeight : was[1];
    }
    el.querySelectorAll("textarea[data-draft]").forEach(t => { if (!t.style.height && !protectedNodes.includes(t)) fitText(t); });
  });
}

for (const event of ["focusout", "selectionchange", "pointerleave", "toggle"]) {
  document.addEventListener(event, () => {
    if (pending.size) queuePaint(pending, retryPending);
  }, true);
}

// ---------- actions the owner can take ----------
function actionsFor(t) {
  const codeDecision = t.state === "decision" && !t.kind && (t.outcome ?? "code") === "code" && (t.branch || t.worktree);
  if (t.kind === "batch" && t.state === "ready") return [{ key: "cancel", action: "cancel", label: "Cancel batch", busy: "Cancelling…", quiet: true }];
  if (t.kind === "batch" && t.state === "done") return [];
  if (t.state === "decision") return [
    ...t.decision.choices.map(({ label, effect }, i) => ({ key: "choose-" + i, action: "choose", label, effect, answer: label + " — " + effect, busy: "Queuing…" })),
    { key: "choose-own", action: "choose", label: "Answer in my own words", note: "What should happen next?", send: "Continue with my answer", busy: "Queuing…" },
    { key: "stop-here", action: "stop-here", label: codeDecision ? "Stop here and get the code ready to land" : "Stop here, nothing more needed", busy: "Finishing…", effect: codeDecision && "Nothing more is coded. Foreman checks the changes and brings them back ready for you to accept. If nothing is left to land, the task finishes." },
    ...(codeDecision && t.branch ? [{ key: "finish-unlanded", action: "finish-unlanded", quiet: true, label: `Finish without landing the code (${t.unlanded === 1 ? "1 changed file stays" : t.unlanded ? t.unlanded + " files changed stay" : "the changed files stay"} on the branch)`, busy: "Finishing…" }] : []),
    { key: "cancel", action: "cancel", label: "Cancel and clean up", busy: "Cancelling…", quiet: true },
  ];
  if (t.kind === "research" && t.state === "ready") return [
    { key: "follow-up", action: "follow-up", label: "Ask a follow-up", busy: "Researching…", note: "What else should it investigate?", send: "Research this" },
    { key: "finish", action: "finish", label: "Done", busy: "Finishing…", primary: true },
  ];
  if (t.state === "plan-ready" && t.plan_stale) return [
    { key: "change-plan", action: "change-plan", label: "Update the plan", hint: "Foreman changed how reports and temporary folders work after this plan was approved. Update the plan to use the new rules, or run the existing plan as written.", busy: "Updating…", primary: true },
    { key: "approve", action: "approve", label: "Run as planned", busy: "Approving…", quiet: true },
  ];
  if (t.state === "plan-ready") return [
    { key: "approve", action: "approve", label: "Approve plan", busy: "Approving…", primary: true },
    { key: "approve-later", action: "approve-later", label: "Approve and save to backlog", busy: "Saving…", quiet: true },
    { key: "change-plan", action: "change-plan", label: "Change the plan", busy: "Sending…", note: "What should change in the plan?", send: "Send changes" },
  ];
  if (t.state === "ready") return [
    { key: "accept", action: "accept", label: "Accept", busy: "Accepting…", primary: true, ...buildBox(t) },
    { key: "request-changes", action: "request-changes", label: "Request changes", busy: "Sending…", note: "What should be different?", send: "Send it back" },
    { key: "cancel", action: "cancel", label: "Cancel and clean up", busy: "Cancelling…", quiet: true },
  ];
  if (t.state === "stuck") {
    const push = t.landing && t.needs_you_reason?.startsWith("The push was rejected:");
    const list = [
      { key: "retry", action: "retry", label: push ? "Push again" : "Try again", busy: push ? "Pushing…" : "Starting again…", primary: true, hint: push && "Pushes the accepted work again. Nothing is coded again." },
      { key: "retry-note", action: "retry", label: "Try again with a note", busy: "Starting again…", note: "What should it know this time?", send: "Try again with this note" },
    ];
    if (t.merge_review) {
      list[0].primary = false;
      list.unshift({ key: "use-resolution", action: "use-resolution", label: "Use this resolution", busy: "Applying…", primary: true },
        { key: "resolve-myself", action: "resolve-myself", label: "I'll resolve it myself", busy: "Saving…" });
    }
    if (!push && /budget|time|token/i.test(t.needs_you_reason || "")) list.unshift({ key: "more-budget", action: "more-budget", label: "Give it more time", busy: "Continuing…", primary: true }), (list[1].primary = false);
    if ((t.gates || []).some((g) => g.status === "failed" && (g.rounds === 2 && (t.needs_you_reason || "").startsWith(`${g.name} still fails after two fix attempts:`) || (t.needs_you_reason || "").startsWith(`${g.name} still fails, and the fix attempt changed nothing,`) || (g.detail || "").startsWith("The check itself couldn't run:") && t.needs_you_reason === g.detail || t.landing && (t.needs_you_reason || "").startsWith("The checks failed after merging newer work:")))) list.push({ key: "accept-anyway", action: "accept-anyway", label: "Accept anyway", busy: "Accepting…", ...buildBox(t) });
    if (!t.kind && t.needs_you_reason === "The agent finished without changing anything." && !t.mismatch && !t.landing && (t.gates || []).every((g) => ["passed", "skipped"].includes(g.status))) list.push({ key: "accept", action: "accept", label: (t.has_result ?? Boolean(t.result?.trim())) ? "Accept the earlier work" : "Accept as done", busy: "Accepting…", ...buildBox(t) });
    if (t.mismatch && !t.mismatch.handoff) list.push({ key: "handoff", action: "handoff", label: `Hand off to ${t.mismatch.project}`, busy: "Handing off…" });
    list.push({ key: "cancel", action: "cancel", label: "Cancel and clean up", busy: "Cancelling…", quiet: true });
    return list;
  }
  if (t.state === "done") return t.kind === "research" ? [] : [
    ...(t.unlanded && !t.kind && !t.reverts ? [{ key: "land", action: "land", label: "Land it now", busy: "Queuing…", primary: true, hint: "Runs the normal checks on the remaining code. It then comes back ready for you to accept. Accepting lands it." }] : []),
    { key: "reopen", action: "reopen", label: "Report a problem", busy: "Creating…", note: "What is wrong now?", send: "Create a fix task" },
  ];
  if (t.state === "cancelled") return [];
  return [{ key: "cancel", action: "cancel", label: "Cancel and clean up", busy: "Cancelling…", quiet: true }];
}

// Try it: run the task's code the way the owner normally runs the app. One button per target.
const tryState = { busy: null, error: new Map() };
const formatDuration = ms => { const s = Math.round(ms / 1000); return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`; };
function tryHtml(t, project) {
  if (t.kind) return "";
  const can = ["ready", "stuck"].includes(t.state), tr = t.trying, targets = project?.try || [];
  if (!can && !tr?.running) return "";
  if (["done", "cancelled"].includes(t.state)) return "";
  const err = tryState.error.get(t.id);
  let body;
  if (tr?.running) body = `<p><strong>${esc(tr.target ? "Trying on " + tr.target : "Trying it")}.</strong> ${esc(tr.reason || "")}</p>
      <div class="actions"><button data-try-stop="${esc(t.id)}" ${tryState.busy ? "disabled" : ""}>Stop</button>${tr.mode === "fast" ? `<button class="quiet" data-try="${esc(t.id)}" data-target="${esc(tr.target || "")}" data-mode="full" data-force="1" ${tryState.busy ? "disabled" : ""}>Do a full build instead</button>` : ""}</div>`;
  else if (!targets.length) body = `<p class="soft">No way to try this project is set up yet. <a href="/p/${esc(t.project)}/settings">Add a Try-it command in Project settings</a>.</p>`;
  else body = `<p class="soft">Runs this task's copy of the code. Loads into the app already installed when it can; builds when the task changed native files.</p>
      <div class="actions">${targets.map((x) => `<button data-try="${esc(t.id)}" data-target="${esc(x.name)}" ${tryState.busy ? "disabled" : ""}>${tryState.busy === t.id + x.name ? "Starting…" : "Try on " + esc(x.name)}</button><button class="quiet" data-try="${esc(t.id)}" data-target="${esc(x.name)}" data-mode="full" ${tryState.busy ? "disabled" : ""}>Full build${targets.length > 1 ? " on " + esc(x.name) : ""}</button>`).join("")}</div>`;
  if (tr && !tr.running && tr.mode === 'fast') body += `<p class="hint">${esc(tr.reason)}</p><button class="quiet" data-try="${esc(t.id)}" data-target="${esc(tr.target || '')}" data-mode="full" data-force="1" ${tryState.busy ? 'disabled' : ''}>Do a full build instead</button>`;
  if (project?.build_speed) {
    const { last, next } = project.build_speed;
    body += `<p class="hint">${last ? `Last full build ${formatDuration(last.ms)} (${last.clean ? 'clean' : 'incremental'}). ` : ''}Next full build: ${next.clean ? 'clean' : 'incremental'} — ${esc(next.why)}.</p>`;
  }
  if (tr?.output) body += `<div class="prose inset-top"><pre class="log" data-log="try-${esc(t.id)}"><code>${webLinks(esc(tr.output))}</code></pre></div>`;
  if (err) body += `<p class="inline-error" role="alert">${esc(err)}</p>`;
  // Always say where this task's code is and give a way to run something there.
  if (t.worktree) body += `<div class="form inset-top"><div><label for="try-cmd-${esc(t.id)}">Run a command in this task's copy of the code</label>
      <div class="field-row"><input id="try-cmd-${esc(t.id)}" class="path" type="text" data-keep="try-cmd-${esc(t.id)}" placeholder="for example: just sim-package" ${tr?.running ? "disabled" : ""}><button data-try-run="${esc(t.id)}" ${tr?.running || tryState.busy ? "disabled" : ""}>Run it</button></div>
      <p class="hint">The output appears above. Run commands in this task’s working folder.</p>${folderPath(t.worktree)}</div></div>`;
  return section("Try it", null, `<div class="card">${body}</div>`);
}
async function tryTask(id, target, mode, stop, force) {
  tryState.busy = id + (target || ""); tryState.error.delete(id); current.paint();
  try { await api(`/api/tasks/${encodeURIComponent(id)}/try${stop ? "/stop" : ""}`, { method: "POST", body: stop ? {} : mode === "command" ? { command: target } : { target, ...(mode ? { mode } : {}), ...(force ? { force: true } : {}) } }); }
  catch (e) { tryState.error.set(id, e.message); }
  tryState.busy = null; await refreshAll();
}

// Jira tasks ask for the build number at Accept; it is the only thing written to the ticket.
// Images added to a note (Request changes, Change the plan, answers): uploaded to the task when the note is sent.
async function addNoteFiles(taskId, list) {
  const dr = store.drafts.get(taskId); if (!dr) return; dr.files ||= [];
  for (const f of list) {
    const base64 = await new Promise((ok) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(",")[1] || ""); r.readAsDataURL(f); });
    const label = f.name || "screenshot.png";
    const preview = f.type.startsWith("image/") ? `data:${f.type};base64,${base64}` : "";
    dr.files.push({ label, name: `note-${Date.now().toString(36)}-${label.replace(/[^a-zA-Z0-9._-]/g, "_")}`.slice(0, 160), base64, preview });
  }
  current.paint();
}
document.addEventListener("change", (e) => {
  if (e.target.id === "mr-research-m" && e.target.value === "__inherit") {
    document.getElementById("mr-research-a").value = "__inherit";
    e.target.disabled = true;
  }
  if (e.target.id === "mr-research-a") {
    const a = e.target.value;
    document.getElementById("mr-research-slot").innerHTML = modelPicker("research", a, a === "__inherit" ? "__inherit" : MODELS[a][0].id, "research", "Same as planning");
  }
});
document.addEventListener("change", (e) => { const i = e.target.closest?.("[data-note-files]"); if (i) addNoteFiles(i.dataset.noteFiles, [...i.files]); });
document.addEventListener("paste", (e) => {
  const box = e.target.closest?.("textarea[data-draft]"), images = [...(e.clipboardData?.items || [])].filter((i) => i.kind === "file" && i.type.startsWith("image/")).map((i) => i.getAsFile()).filter(Boolean);
  if (box && images.length) { e.preventDefault(); addNoteFiles(box.dataset.draft, images); }
});
// A folder dropped on "Add a project" (the board card or the Add a project page) starts adding it.
let folderDropRequest = 0;
async function droppedFolder(e) {
  const request = ++folderDropRequest;
  const entry = [...(e.dataTransfer?.items || [])].map((i) => i.webkitGetAsEntry?.()).find((x) => x?.isDirectory);
  const msg = location.pathname === "/projects/new" ? document.getElementById("pf-check-msg") : e.target.closest?.(".proj.add")?.querySelector("[data-folder-drop-msg]");
  if (msg) {
    msg.setAttribute("role", "status");
    msg.setAttribute("aria-busy", String(!!entry));
    msg.textContent = entry ? `Looking for ${entry.name} on this Mac…` : "Drop a folder, not a file.";
  }
  if (!entry) return false;
  const children = await new Promise((ok) => { try { entry.createReader().readEntries((list) => ok(list.map((x) => x.name)), () => ok([])); } catch { ok([]); } });
  if (request !== folderDropRequest) return false;
  let matches = [];
  try { matches = (await api("/api/find-folder", { method: "POST", body: { name: entry.name, children } })).matches; } catch {}
  if (request !== folderDropRequest) return false;
  msg?.removeAttribute("aria-busy");
  try { sessionStorage.setItem("foreman-dropped-folder", JSON.stringify({ name: entry.name, matches })); } catch {}
  if (location.pathname === "/projects/new") views.projectNew.load(); else go("/projects/new");
  return true;
}
// A file dragged onto Foreman must never replace the page; dropped images go to the open note.
const dragsFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
function folderDropReady(target = null) {
  document.querySelectorAll(".drop-ready").forEach((card) => {
    if (card === target) return;
    card.classList.remove("drop-ready");
    const msg = card.querySelector("[data-folder-drop-msg], #pf-check-msg");
    if (msg?.dataset.dropPrevious !== undefined) { msg.textContent = msg.dataset.dropPrevious; delete msg.dataset.dropPrevious; }
  });
  if (!target || target.classList.contains("drop-ready")) return;
  target.classList.add("drop-ready");
  const msg = target.querySelector("[data-folder-drop-msg], #pf-check-msg");
  if (msg) { msg.dataset.dropPrevious = msg.textContent; msg.textContent = "Drop to add this folder"; }
}
document.addEventListener("dragover", (e) => {
  if (!dragsFiles(e)) return;
  e.preventDefault();
  const target = location.pathname === "/projects/new" ? document.querySelector("#pf .card") : e.target.closest?.(".proj.add");
  folderDropReady(target);
  if (target) e.dataTransfer.dropEffect = "copy";
  else if (location.pathname === "/") e.dataTransfer.dropEffect = "none";
});
document.addEventListener("dragleave", (e) => {
  const target = document.querySelector(".drop-ready");
  if (!e.relatedTarget || (location.pathname !== "/projects/new" && target && !target.contains(e.relatedTarget))) folderDropReady();
});
document.addEventListener("dragend", () => folderDropReady());
document.addEventListener("drop", (e) => {
  folderDropReady();
  if (!dragsFiles(e) || e.target.closest?.(".chat-form")) return;
  e.preventDefault();
  draggedProject = null;
  if (e.target.closest?.(".proj.add") || location.pathname === "/projects/new") { droppedFolder(e); return; }
  const box = document.querySelector("textarea[data-draft]"), images = [...e.dataTransfer.files].filter((f) => f.type.startsWith("image/"));
  if (box && images.length) addNoteFiles(box.dataset.draft, images);
});
document.addEventListener("click", (e) => {
  const b = e.target.closest?.("[data-drop-file]"); if (!b) return;
  store.drafts.get(b.dataset.dropFile)?.files?.splice(Number(b.dataset.i), 1); current.paint();
});
function pollWhenVisible(run, delay) {
  return setTimeout(() => {
    if (!document.hidden) return run();
    const resume = () => {
      if (document.hidden) return;
      document.removeEventListener("visibilitychange", resume);
      run();
    };
    document.addEventListener("visibilitychange", resume);
  }, delay);
}
// A check's full output, fetched the first time its fold is opened.
let consolePoll;
document.addEventListener("toggle", ({ target }) => {
  if (target.id !== "console-detail" || !target.isConnected) return;
  if (!target.open) { consolePoll = null; return; }
  if (consolePoll || current !== views.task) return;
  const id = current.id;
  const token = consolePoll = {};
  const watching = () => consolePoll === token && current === views.task && current.id === id &&
    LIVE.has(current.data?.task.state) && document.getElementById("console-detail")?.open;
  const poll = async () => {
    if (watching()) {
      let result;
      try { result = await api(`/api/tasks/${encodeURIComponent(id)}/console`); }
      catch { result = { lines: ["Could not load the commands. Foreman will try again shortly."] }; }
      if (watching()) {
        if (!current.watchCommand) {
          try { const { command } = await api(`/api/tasks/${encodeURIComponent(id)}/watch`); if (watching()) { current.watchCommand = command; current.watchError = null; } }
          catch { if (watching()) current.watchError = "Could not load the Terminal command. Foreman will try again shortly."; }
          if (!watching()) return;
        }
        current.console = result;
        current.paint();
        pollWhenVisible(poll, 2500);
        return;
      }
    }
    if (consolePoll === token) consolePoll = null;
  };
  poll();
}, true);
const gateLogs = new Map();
const numberOptions = (values, selected) => [...new Set([...values, selected])].map(n => `<option value="${n}" ${n === selected ? "selected" : ""}>${n}</option>`).join("");
const testFileLimits = Array.from({ length: 16 }, (_, i) => i + 1);
function machineSettings(report, settings) {
  const tasks = settings.concurrency ?? 3, heavy = settings.heavy_at_once ?? 1;
  const controls = `<label for="conc">Tasks at once</label><select class="short-field" id="conc">${numberOptions([1, 2, 3, 4, 5, 6], tasks)}</select>
    <p class="hint">Choose how many tasks Foreman can work on together. Chat replies can still run while tasks wait.</p>
    <label for="heavy-jobs">Heavy jobs at once</label><select class="short-field" id="heavy-jobs">${numberOptions([1, 2, 3], heavy)}</select>
    <p class="hint">Builds, installs and checks share these slots across projects. A release has the heavy slots to itself.</p>
    <label for="landing-batch-size">Tasks per landing batch</label><select class="short-field" id="landing-batch-size" aria-describedby="landing-batch-hint">${numberOptions(Array.from({ length: 10 }, (_, i) => i + 1), settings.landing_batch_size ?? 5)}</select>
    <p class="hint" id="landing-batch-hint">Waiting tasks from the same project can share one round of checks. Choose 1 to land each task separately.</p>
    <label for="test-files-at-once">Test files at once</label><select class="short-field" id="test-files-at-once">${numberOptions(testFileLimits, settings.test_files_at_once ?? 4)}</select>
    <p class="hint">Choose how many files a supported test runner can run together in one check. Each project can set its own limit.</p>`;
  const r = report?.reading;
  const gib = n => (n / 1024 ** 3).toFixed(1) + " GB";
  const list = (items, state) => items.length ? `<ul class="rows">${items.map(item => `<li>${esc(item)}</li>`).join("")}</ul>` : `<p class="hint">No jobs ${state}.</p>`;
  return `<section class="card form"><h2>This Mac</h2>${r ? `
    <p>${r.cores} cores, ${gib(r.memory)} memory. Load over 1, 5 and 15 minutes: ${r.load.map(n => n.toFixed(1)).join(", ")}</p>
    <p>Swap: ${r.swapUsed != null && r.swapTotal != null ? gib(r.swapUsed) + " of " + gib(r.swapTotal) + " used" : "unavailable"}. Memory pressure: ${esc(r.pressure ?? "unavailable")}</p>
    ${["heavy", "light"].map(key => `<details class="adv"><summary>${key === "heavy" ? "Heavy" : "Light"} work, ${report[key].running.length} running, ${report[key].waiting.length} waiting</summary>
      <h3>Running</h3>${list(report[key].running, "running")}<h3>Waiting</h3>${list(report[key].waiting, "waiting")}</details>`).join("")}
    <p class="hint">${report.samples ? "Suggested from this week’s measurements" : "Starting suggestion until Foreman records measurements"}: ${report.suggestion.heavy_at_once} heavy, ${report.suggestion.concurrency} tasks at once. Apply suggestion saves both values.</p>` : '<p class="empty">Mac readings are unavailable. Refresh the readings to try again.</p>'}
    <div class="actions"><button type="button" class="quiet" id="machine-refresh">Refresh readings</button></div>
    <form class="form" id="machine-form">${controls}<div class="actions"><button class="primary">Save limits</button>${r ? '<button type="button" id="machine-apply">Apply suggestion</button>' : ''}<span role="status" id="machine-status"></span></div></form></section>`;
}

function healthCard(health, openGroup) {
  const buttons = { secrets: "Check secret files", remote: "Check remotes", cli: "Check agent CLIs", disk: "Check disk space" };
  const hints = { secrets: "Lists secret files allowed in agent copies. Open Agent file access in Project settings to withhold one.", remote: "Checks whether each project can fetch and make a trial push to its remote.", cli: "Asks each signed-in agent for a short reply using its lightest model (Claude Haiku, Codex Luna), only when no tasks are running.", disk: "Measures free space and the space used by project copies and builds." };
  const items = health?.items || [], labels = { info: "Info", pass: "Pass", warn: "Warning", fail: "Fail" };
  const waiting = items.filter(i => i.group === "waiting");
  const timings = items.filter(i => i.group === "performance");
  const row = i => `<li><span class="t">${i.group === "waiting" ? esc(projectName(i.project)) + ", " : ""}${esc(i.title)}, <span class="state ${{ info: "info", pass: "good", warn: "wait", fail: "bad" }[i.status]}">${labels[i.status]}</span></span>
    <p>${esc(i.message)}</p>${i.href ? `<a href="${esc(i.href)}">Review it</a>` : ""}${i.detail ? `<div class="prose"><pre class="log"><code>${esc(i.detail)}</code></pre></div>` : ""}
    ${i.fix ? `<p class="hint">Use this command in the project folder. Replace any text in angle brackets first.</p><div class="prose"><pre class="log"><code>${esc(i.fix)}</code></pre></div><button class="quiet" data-copy="${esc(i.fix)}">Copy command</button>` : ""}
    ${i.id === "space" && i.status !== "pass" ? '<p class="hint">To free space, open a project below and choose Clean up now in its settings.</p>' : ""}
    ${i.storage ? buildStorageHtml(i.project, i.storage, folderPath) : ""}
    ${i.group === "disk" && i.project ? `<a href="/p/${encodeURIComponent(i.project)}/settings#pf-setup-review">Open project settings for cleanup</a>` : ""}</li>`;
  return `<section class="card form" id="health"><h2>Health check</h2><p class="hint">Foreman checks project remotes, agent subscriptions and disk space on startup and daily. Open a section to check it on its own, or choose Check everything to refresh all three.</p>
    ${health?.checked_at ? `<p>Last full check ${esc(when(health.checked_at))}</p>` : '<p class="empty">No full check has run yet. Choose Check everything to run one.</p>'}
    <details class="adv" id="health-waiting"><summary>Waiting on you (${waiting.length})</summary>${waiting.length ? `<ul class="rows">${waiting.map(row).join("")}</ul>` : '<p class="empty">Nothing is waiting on you.</p>'}</details>
    <details class="adv" id="health-performance"><summary>Server performance${timings.some(i => i.status === "warn") ? " (Warning)" : ""}</summary>${timings.length ? `<ul class="rows">${timings.map(row).join("")}</ul>` : '<p class="empty">Open the board to record its response time. CPU results appear after Foreman has been idle for a minute.</p>'}</details>
    ${Object.entries({ remote: "Remotes", cli: "Agent CLIs", disk: "Disk space", secrets: "Secret files" }).map(([key, name]) => {
      const group = items.filter(i => i.group === key), worst = ["fail", "warn", "pass", "info"].find(status => group.some(i => i.status === status));
      const checked = health?.checked?.[key] ?? health?.checked_at;
      return `<details class="adv"${key === openGroup ? " open" : ""}><summary>${name}, ${labels[worst] || "No results"}${checked ? ", " + esc(when(checked)) : ""}</summary>${group.length ? `<ul class="rows">${group.map(row).join("")}</ul>` : '<p class="empty">No results for this group yet. Use the button below to check.</p>'}
        <button type="button" class="quiet" data-health-check="${key}">${buttons[key]}</button><p class="hint">${hints[key]}</p></details>`;
    }).join("")}<button type="button" data-health-check="">Check everything</button><p class="hint" role="status"></p></section>`;
}
document.addEventListener("click", async e => {
  const button = e.target.closest("[data-health-check]");
  if (!button) return;
  const section = button.closest("section"), status = section.querySelector('[role="status"]');
  const group = button.dataset.healthCheck;
  const buttons = section.querySelectorAll("[data-health-check]");
  buttons.forEach(b => { b.disabled = true; }); status.textContent = "Checking… this can take a minute.";
  try {
    const health = await api("/api/health/check" + (group ? "?group=" + encodeURIComponent(group) : ""), { method: "POST" });
    if (section.isConnected) { current.data.health = health; section.outerHTML = healthCard(health, group); document.querySelector(`[data-health-check="${group}"]`)?.focus(); }
    await loadOverview();
  } catch (error) { status.textContent = "Check could not finish. Try again. " + error.message; }
  finally { buttons.forEach(b => { b.disabled = false; }); }
});
function cliUpdatesCard(updates, open) {
  if (!updates) return "";
  const box = (label, value) => value ? `<p>${label}</p><div class="prose"><pre class="log"><code>${esc(value)}</code></pre></div><button class="quiet" data-copy="${esc(value)}">Copy ${label.toLowerCase()}</button>` : "";
  return `<details class="adv" id="cli-updates" ${open ? "open" : ""}><summary>Claude and Codex updates</summary><section class="form"><p class="hint">${updates.enabled ? "Foreman checks daily when work is idle. Check now to look for updates and test any upgraded CLI with your subscription." : "Automatic and manual CLI updates are off in this test copy. Open Settings on your main board to check for updates."}</p>
    ${["claude", "codex"].map(agent => {
      const row = updates.agents[agent] || {}, name = agent === "claude" ? "Claude" : "Codex";
      return `<details class="adv" id="cli-${agent}"><summary>${name}, ${esc(row.version || "Version unknown")}${row.state === "waiting" || row.state === "needs-owner" || row.state === "failed" ? ", " + esc(row.message) : ""}</summary>
        <p>${esc(row.message || "No check recorded.")}</p><p class="hint">Installed with ${esc(row.method || "unknown method")}. Latest version ${esc(row.latest || "unknown")}${row.at ? ", checked " + esc(when(row.at)) : ""}</p>
        ${box("Error", row.error)}${box("Rollback command", row.rollback)}${box("Owner command", row.owner_command)}
        ${row.state === "failed" ? `<p class="hint">After correcting the problem, test your subscription again to resume ${name} runs.</p><button data-cli-action="test" data-agent="${agent}">Test again</button>` : ""}</details>`;
    }).join("")}
    <div class="actions"><button data-cli-action="check" ${updates.enabled ? "" : "disabled"}>Check for updates now</button></div><p role="status" class="hint"></p></section></details>`;
}
document.addEventListener("click", async e => {
  const button = e.target.closest("[data-cli-action]");
  if (!button) return;
  const status = button.closest("section").querySelector('[role="status"]');
  button.disabled = true; status.textContent = "Checking. This can take a few minutes.";
  try {
    await api("/api/cli-updates/" + button.dataset.cliAction, { method: "POST", body: { agent: button.dataset.agent } });
    await current?.fetch?.();
  } catch (error) { status.textContent = error.message; }
  finally { button.disabled = false; }
});
const updateSentence = tasks => {
  if (!tasks.length) return "The latest changes are now running.";
  return tasks.length === 1 ? `Now running: ${tasks[0].title}.` : `${tasks.length} finished tasks are now running.`;
};
const updateList = (tasks, id) => recentRows(tasks, t => `<li><a href="/t/${esc(t.id)}" title="${esc(t.title)}">${tnum(t.id)}${esc(t.title)}</a></li>`,
  "rows update-list", id, tasks.length <= 6 ? 6 : 5, `Show all ${tasks.length}`);
const selfUpdateCard = (u) => {
  if (!u) return "";
  const tasks = u.tasks || [];
  if (u.state === "applied") {
    if (u.dismissed) return "";
    const time = new Date(u.since || u.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    return `<section class="card update-strip" aria-label="Updates"><h2>Updates</h2>
      <h3>${u.updates > 1 ? `${u.updates} updates since ${esc(time)}, ${tasks.length} ${tasks.length === 1 ? "task" : "tasks"}` : `Foreman updated at ${esc(time)}`}</h3>
      <p>${esc(updateSentence(tasks))}</p>${updateList(tasks, "update-more")}
      <p class="hint">Version ${esc(u.current.slice(0, 7))}, previous ${esc(u.previous.slice(0, 7))}</p>
      <div class="actions">${u.actions?.includes("go-back") ? '<button class="quiet" data-self-update="go-back">Go back to the previous version</button>' : ""}
      <button class="quiet" data-self-update="dismiss">Dismiss</button></div></section>`;
  }
  if (!u.message) return "";
  return `<section class="card" role="status"><h3>${esc(u.message)}</h3>${updateList(tasks, "update-more")}
    <div class="actions">${(u.actions || []).map(a => `<button class="${a === "go-back" ? "quiet" : ""}" data-self-update="${a}">${esc({ apply: "Update now", restart: "Restart now", "go-back": "Go back to the previous version" }[a])}</button>`).join("")}</div></section>`;
};
document.addEventListener("click", async e => {
  const button = e.target.closest("[data-self-update]"); if (!button) return;
  if (button.dataset.selfUpdate === "go-back" && !confirm("Switch to a branch at the previous version and restart Foreman? Updates will pause until you switch back to the base branch.")) return;
  button.disabled = true;
  try { const result = await api(`/api/self-update/${button.dataset.selfUpdate}`, { method: "POST" }); store.overview.self_update = result; if (current?.fetch) await current.fetch(); else current?.paint?.(); }
  catch (error) { button.closest("section").insertAdjacentHTML("beforeend", `<p role="alert">${esc(error.message)}</p>`); }
  finally { button.disabled = false; }
});
const reviewOmissions = new Map();
function reviewFindings(rounds, gate, taskId, selectable) {
  const last = rounds?.at(-1);
  const omitted = reviewOmissions.get(taskId);
  if (!last) return "";
  const row = (f, i, note) => `<li><div><strong>${esc(f.priority)}</strong> ${f.file ? `<code>${esc(f.file)}</code>` : ""} ${esc(f.text)}
    ${note ? `<button type="button" class="quiet" data-review-note="${i}" data-review-gate="${esc(gate)}" data-review-task="${esc(taskId)}">Make a follow-up task</button>` : selectable ? `<label><input type="checkbox" data-review-pick="${i}" data-review-gate="${esc(gate)}" data-review-task="${esc(taskId)}" ${omitted?.has(f.id) ? "" : "checked"}> Fix this</label>` : ""}</div></li>`;
  const rows = last.findings.map((f,i) => row(f,i,false));
  return `<div class="card prose"><h3>${gate === "security" ? "Security review" : "Adversarial review"}</h3>
    ${rows.length ? `<ul class="rows">${rows.slice(0,5).join("")}</ul>${rows.length > 5 ? `<details class="adv"><summary>Show all ${rows.length} findings</summary><ul class="rows">${rows.slice(5).join("")}</ul></details>` : ""}
    ${selectable ? '<p class="hint">Keep findings ticked to fix them here. Untick the ones to move to a follow-up.</p>' : ""}` : '<p class="empty">This round passed with no blocking findings.</p>'}
    ${last.notes.length ? `<details class="adv"><summary>Notes, not blocking: ${last.notes.length}</summary><p class="hint">These can wait. Create a backlog task to address a note after this task.</p><ul class="rows">${last.notes.map((f,i) => row(f,i,true)).join("")}</ul></details>` : ""}
    <details class="adv"><summary>Review history: ${rounds.length} rounds</summary><ul class="rows">${rounds.map(r => `<li><details class="adv"><summary>Round ${r.round}, ${esc(r.model)}, ${r.findings.length} blocking, ${r.fixed} fixed, ${r.repeated} repeated, ${r.new} new</summary><ul>${r.findings.map(f => `<li>${r.repeatedIds.includes(f.id) ? "Repeated" : "New"}: ${esc(f.line)}</li>`).join("")}${r.fixedFindings.map(f => `<li>Fixed: ${esc(f.text)}</li>`).join("")}</ul></details></li>`).join("")}</ul>${rounds.length > 1 && rounds.every(r => !r.repeated && r.new) ? '<p class="hint">Each round reported different findings. Use the task actions to choose what to fix.</p>' : ""}</details>
    ${rounds[0].split ? '<p class="hint">The first review found defects across several files. Consider splitting this work.</p>' : ""}</div>`;
}
async function reviewFollowUp(task, items) {
  return api(`/api/projects/${encodeURIComponent(task.project)}/tasks`, { method: "POST", body: {
    title: "Review follow-up for " + task.id + ": " + items[0].text.slice(0, 80), request: items.map(f => f.line).join("\n"), backlog: true, after: [task.id], review_follow_up: true,
  } });
}

document.addEventListener("change", event => {
  const input = event.target.closest("[data-review-pick]");
  if (!input) return;
  const taskId = input.dataset.reviewTask;
  const rounds = current.data?.task?.id === taskId ? current.data.review_rounds : current.ticketReviews?.get(taskId)?.review_rounds;
  const item = rounds?.[input.dataset.reviewGate]?.at(-1)?.findings[Number(input.dataset.reviewPick)];
  if (!item) return;
  const omitted = reviewOmissions.get(taskId) || new Set();
  input.checked ? omitted.delete(item.id) : omitted.add(item.id);
  reviewOmissions.set(taskId, omitted);
});
document.addEventListener("click", async event => {
  const button = event.target.closest("[data-review-note]");
  if (!button) return;
  const taskId = button.dataset.reviewTask;
  const task = knownTasks.get(taskId);
  button.disabled = true;
  try {
    const detail = current.data?.task?.id === taskId ? current.data : await api("/api/tasks/" + encodeURIComponent(taskId) + "?view=review");
    const item = detail.review_rounds[button.dataset.reviewGate].at(-1).notes[Number(button.dataset.reviewNote)];
    const result = await reviewFollowUp(task, [item]);
    go("/t/" + result.task.id);
  } catch (error) { store.errors.set(task.id, error.message); current.paint(); }
});
function gateReviewHtml(gate, reviews) {
  const latest = reviews?.findLast(record => record.gate === gate.key);
  const original = latest?.reused_from ? reviews.find(record => record.id === latest.reused_from) : latest;
  const commit = gate.commit ? `<p class="hint">Reviewed at <code>${esc(gate.commit.slice(0, 8))}</code></p>` : "";
  if (!["review", "security", "report"].includes(gate.key) || !original?.findings.length) return commit;
  return `${commit}<ul>${original.findings.map(finding => `<li>${esc(finding.text)}
    ${finding.correction ? `<span class="hint">${finding.correction.kind === "wrong" ? "Marked wrong" : "Accepted"}</span>` :
      `<button type="button" class="quiet" data-wrong-finding="${esc(finding.id)}" data-review="${esc(original.id)}" data-keep="finding-${esc(finding.id)}">This finding was wrong</button><span class="inline-error" role="alert"></span>`}</li>`).join("")}</ul>
    <p class="hint">${gate.key === "report" ? "" : "When you mark a finding wrong, Foreman asks for a fresh review the next time this check runs. "}Foreman may propose a lesson for your approval.</p>`;
}
const gateLogHtml = (taskId, g) => `<details id="gatelog-${esc(g.key)}" class="more"${(gateLogs.get(taskId + ":" + g.log) ?? "Loading…") === "Loading…" ? " data-loading" : ""} data-task="${esc(taskId)}" data-gate-log="${esc(g.log)}"><summary>Show the output</summary><div class="prose"><pre class="log" data-log="gate-${esc(g.key)}"><code>${esc(gateLogs.get(taskId + ":" + g.log) ?? "Loading…")}</code></pre></div></details>`;
document.addEventListener("toggle", (e) => {
  const d = e.target; if (!d.open || !d.dataset?.gateLog) return;
  const k = d.dataset.task + ":" + d.dataset.gateLog; if (gateLogs.has(k)) return;
  gateLogs.set(k, "Loading…");
  api(`/api/tasks/${encodeURIComponent(d.dataset.task)}/log?file=${encodeURIComponent(d.dataset.gateLog)}`).then((r) => gateLogs.set(k, r.text || "The check printed nothing.")).catch((ex) => gateLogs.set(k, ex.message)).finally(() => current.paint());
}, true);
const buildBox = (t) => (t.jira_key && !store.overview?.projects?.find((p) => p.id === t.project)?.release ? { note: `Build number where ${t.jira_key} is resolved (optional)`, send: "Accept, merge and push", optional: true, field: "build", oneLine: true } : {});

function questionsHtml(t) {
  const busy = store.pending.get(t.id), answers = store.answers.get(t.id) || [];
  return `<div class="note-box">${(t.questions || []).map((q, i) => `<div><label for="q-${esc(t.id)}-${i}">${esc(q)}</label>
      <textarea id="q-${esc(t.id)}-${i}" rows="2" data-keep="q-${esc(t.id)}-${i}" data-answer="${esc(t.id)}" data-index="${i}" ${busy ? "disabled" : ""}>${esc(answers[i] || "")}</textarea></div>`).join("")}</div>
    <div class="actions"><button class="primary" data-answer-send="${esc(t.id)}" ${busy ? "disabled" : ""}>${esc(busy || "Send answers")}</button>
      <button class="quiet" data-act="cancel" data-task="${esc(t.id)}" ${busy ? "disabled" : ""}>Cancel and clean up</button>
      </div>
    ${store.errors.get(t.id) ? `<p class="inline-error" role="alert">${esc(store.errors.get(t.id))}</p>` : ""}`;
}
async function sendAnswers(taskId) {
  const t = knownTasks.get(taskId); if (!t) return;
  const answers = (t.questions || []).map((_, i) => ((store.answers.get(taskId) || [])[i] || "").trim());
  if (answers.some((a) => !a)) { store.errors.set(taskId, "Answer each question first."); current.paint(); return; }
  store.pending.set(taskId, "Sending…"); store.errors.delete(taskId); current.paint();
  try { await api(`/api/tasks/${encodeURIComponent(taskId)}/actions/answer`, { method: "POST", body: { answers } }); store.answers.delete(taskId); }
  catch (e) { store.errors.set(taskId, e.message); }
  store.pending.delete(taskId); await refreshAll();
}

function actionsHtml(t, { showCancelOnly = true, mayBeFixed = false } = {}) {
  if (t.state === "questions") return questionsHtml(t);
  const list = actionsFor(t).filter((a) => showCancelOnly || t.needs_you);
  if (!list.length) return "";
  if (mayBeFixed) {
    const retry = list.find(a => a.key === "retry");
    if (retry) {
      for (const action of list) action.primary = action === retry;
      retry.label = "Try again";
      list.splice(list.indexOf(retry), 1);
      list.unshift(retry);
    }
  }
  const busy = store.pending.get(t.id);
  const draft = store.drafts.get(t.id);
  const open = draft && list.find((a) => a.key === draft.key);
  let html = "";
  if (open) {
    html += `<div class="note-box"><label for="note-${esc(t.id)}">${esc(open.note)}</label>
      ${open.oneLine ? `<input type="text" class="path short-field" id="note-${esc(t.id)}" data-keep="note-${esc(t.id)}" data-draft="${esc(t.id)}" value="${esc(draft.text)}" ${busy ? "disabled" : ""}>`
        : `<textarea id="note-${esc(t.id)}" data-keep="note-${esc(t.id)}" data-draft="${esc(t.id)}" rows="3" ${busy ? "disabled" : ""}>${esc(draft.text)}</textarea>
          <p class="hint"><label class="attach"><input type="file" data-note-files="${esc(t.id)}" accept="image/*" multiple hidden ${busy ? "disabled" : ""}><u>Attach an image</u></label> or paste or drop one here.</p>
          <div class="files">${(draft.files || []).map((f, i) => `<span class="${f.preview ? "thumb" : "chip"}">${f.preview ? imagePreview(f.preview, f.label) : esc(f.label)} <button type="button" class="${f.preview ? "thumb-remove" : "quiet"}" data-drop-file="${esc(t.id)}" data-i="${i}" aria-label="Remove ${esc(f.label)}">×</button></span>`).join("")}</div>`}</div>
      <div class="actions">
        <button class="primary" data-act="${esc(open.key)}" data-task="${esc(t.id)}" ${busy ? "disabled" : ""}>${esc(busy || open.send)}</button>
        <button class="quiet" data-close-note="${esc(t.id)}" ${busy ? "disabled" : ""}>Never mind</button>
      </div>`;
  } else {
    html += `<div class="actions">` + list.map((a) =>
      `<button class="${a.primary ? "primary" : a.quiet ? "quiet" : ""}" data-act="${esc(a.key)}" data-task="${esc(t.id)}" ${busy ? "disabled" : ""}>${esc(busy && a.primary ? busy : a.label)}</button>`).join("") +
      (busy && !list.some((a) => a.primary) ? `<span class="soft">${esc(busy)}</span>` : "") + `</div>`;
    for (const a of list.filter(a => a.effect)) html += `<p class="hint"><strong>${esc(a.label)}</strong> — ${esc(a.effect)}</p>`;
    if (list[0].hint) html += `<p class="hint">${esc(list[0].hint)}</p>`;
  }
  const err = store.errors.get(t.id);
  if (err) html += `<p class="inline-error" role="alert">${esc(err)}</p>`;
  return html;
}

function agentNote(t, reviews) {
  const report = t.state === "decision" ? t.decision.report : t.state === "stuck" && (t.needs_you_reason === "The agent finished without changing anything." || t.needs_you_reason?.startsWith("The plan asked for a report")) ? t.agent_note : "";
  const reportReview = ["decision", "done"].includes(t.state) && reviews?.findLast(record => record.gate === "report");
  const finding = reportReview ? section("Report check", null, gateReviewHtml({ key: "report", commit: reportReview.commit }, reviews)) : t.state === "decision" && t.report_finding ? `<p class="hint">Report check: ${esc(t.report_finding)}</p>` : "";
  const problem = t.state === "plan-ready" && t.plan_problem ? `<p class="hint">The plan needs a correction. ${esc(t.plan_problem.reason)} Read the proposed plan, then approve it or ask for changes.</p>` : "";
  const note = t.research?.note && t.kind !== "research" ? `<p class="hint"><a href="/p/${esc(t.project)}/notes/${encodeURIComponent(t.research.note)}">Read the saved research note</a></p>` : "";
  const warning = t.circling_warning?.split("\n");
  const circle = warning ? `<details class="adv"><summary>${esc(warning[0])}</summary><div class="prose">${warning.slice(1).map(line => `<p>${esc(line)}</p>`).join("")}</div></details>` : "";
  return circle + problem + finding + reportHtml(report, t.id) + note;
}
function reportHtml(report, id) {
  if (!report) return "";
  const lines = report.split("\n");
  if (lines.length <= 25) return `<div class="prose">${md(report)}</div>`;
  return `<div class="prose report-preview">${md(lines.slice(0, 25).join("\n"))}</div><details class="adv" id="report-${esc(id)}"><summary>Show the whole report</summary><div class="prose">${md(report)}</div></details>`;
}
function taskLinks(t) {
  return (t.after?.length ? `<p>Starts after: ${esc(t.after.join(", "))}</p>` : "") + (t.links || []).map(link => `<p><a href="${/^[a-z0-9]+-\d{4}$/.test(link) ? "/t/" + esc(link) : esc(link)}" target="_blank" rel="noopener noreferrer">${esc(link)}</a></p>`).join("");
}
function taskEditor(t) {
  const full = t.state === "inbox";
  const suggest = t.title.length > 70 && readChatStorage("foreman-keep-title-" + t.id, "") !== t.title;
  return `<details class="adv" id="task-edit" data-mode="${full ? "full" : "title"}"><summary>${t.screenshots_missing ? "Attach screenshots" : full ? "Edit task" : "Rename task"}</summary><form class="form" id="task-edit-form">
    <label for="edit-title">Title</label><input id="edit-title" data-keep="edit-title" value="${esc(t.title)}" required maxlength="140">
    <p class="hint">Edit the title and choose Save to rename this task.</p>
    ${suggest ? '<div id="short-title"><p class="hint">This title is long. You can review a shorter version before saving.</p><button type="button" class="quiet" data-suggest>Suggest a shorter title</button><p aria-live="polite" hidden></p><button type="button" class="quiet" data-use hidden>Use this title</button><button type="button" class="quiet" data-keep-title hidden>Keep current</button></div>' : ""}
    ${full ? `<label for="edit-request">Details</label><textarea id="edit-request" data-keep="edit-request" rows="4">${esc(t.request)}</textarea>
    <label for="edit-links">Links</label><textarea id="edit-links" data-keep="edit-links" rows="3">${esc((t.links || []).join("\n"))}</textarea><p class="hint">One website link or task ID per line, up to 20.</p>` : ""}
    ${t.screenshots_missing ? '<p class="hint">Select before.png and after.png, save them, then choose Use attached screenshots.</p>' : ""}
    ${full || t.screenshots_missing ? `<label for="edit-images">Add images</label><input id="edit-images" data-keep="edit-images" type="file" accept="image/*" multiple>` : ""}
    <button class="primary">Save</button><p class="inline-error" role="alert" id="edit-error"></p>
  </form></details>`;
}
function wireTaskEditor(t, refresh) {
  const editor = document.getElementById("task-edit-form");
  if (editor && !editor.dataset.wired) {
    editor.dataset.wired = "true";
    const short = editor.querySelector("#short-title");
    if (short) short.onclick = async e => {
      const button = e.target.closest("button");
      if (!button) return;
      const preview = short.querySelector("p[aria-live]");
      button.disabled = true;
      try {
        if (button.hasAttribute("data-suggest")) {
          const result = await api(`/api/tasks/${encodeURIComponent(t.id)}/title-suggestion`, { method: "POST", body: {} });
          preview.textContent = result.title;
          preview.hidden = false;
          short.querySelector("[data-use]").hidden = short.querySelector("[data-keep-title]").hidden = false;
          button.hidden = true;
        } else if (button.hasAttribute("data-use")) {
          await api(`/api/tasks/${encodeURIComponent(t.id)}`, { method: "PUT", body: { title: preview.textContent } });
          editor.closest("details").open = false;
          await refresh();
        } else {
          localStorage.setItem("foreman-keep-title-" + t.id, JSON.stringify(t.title));
          short.remove();
        }
      } catch (error) { editor.querySelector("#edit-error").textContent = error.message + " Try again."; }
      finally { button.disabled = false; }
    };
    bind(editor, "submit", async e => {
      e.preventDefault(); const form = e.currentTarget, button = form.querySelector("button.primary"); button.disabled = true;
      try {
        await api(`/api/tasks/${encodeURIComponent(t.id)}`, { method: "PUT", body: { title: form.querySelector("#edit-title").value.trim(), ...(form.querySelector("#edit-request") ? { request: form.querySelector("#edit-request").value, links: form.querySelector("#edit-links").value.split("\n") } : {}) } });
        for (const file of form.querySelector("#edit-images")?.files ?? []) {
          const base64 = await new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result).split(",")[1]); r.onerror = reject; r.readAsDataURL(file); });
          await api(`/api/tasks/${encodeURIComponent(t.id)}/attachments`, { method: "POST", body: { name: file.name, base64 } });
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

function backlogWaits(t) {
  return ["inbox", "plan-ready", "queued"].includes(t.state) ? (t.after || []).filter(id => {
    const dep = knownTasks.get(id);
    return dep?.backlog && ["inbox", "queued"].includes(dep.state);
  }) : [];
}
function backlogAction(t, hint = false) {
  if (t.backlog || t.kind === "batch" || t.trying?.running) return "";
  const stop = ["planning", "running"].includes(t.state);
  if (!stop && !["inbox", "questions", "plan-ready", "queued"].includes(t.state)) return "";
  return `<button class="quiet" data-to-backlog="${esc(t.id)}" ${stop ? "data-stop" : ""}>${stop ? "Stop and move to backlog" : "Move to backlog"}</button>${hint ? `<p class="hint">${["queued", "running"].includes(t.state) ? "Keeps the plan and any work on its branch." : "Planning starts again when you start this task."} Start it later from the backlog.</p>` : ""}`;
}
function backlogControls(t) {
  const action = t.backlog && ["inbox", "queued"].includes(t.state) ? '<button class="primary" data-start-backlog>Start now</button>' : backlogAction(t, true);
  return action + backlogWaits(t).map(id => `<div class="actions"><span>${esc(id)}</span><button class="quiet" data-start-dependency="${esc(id)}" data-task="${esc(t.id)}">Start it</button><button class="quiet" data-drop-dependency="${esc(id)}" data-task="${esc(t.id)}">Stop waiting for it</button></div>`).join("");
}

let knownTasks = new Map(); // id -> task, for whatever is on screen
const remember = (list) => list.forEach((t) => knownTasks.set(t.id, t));

async function rememberDependencies(tasks, loaded) {
  const present = new Set(loaded.map(t => t.id));
  const ids = new Set(tasks.filter(t => ["inbox", "plan-ready", "queued"].includes(t.state)).flatMap(t => t.after || []));
  await Promise.all([...ids].filter(id => !present.has(id)).map(async id => {
    try {
      const { task } = await api(`/api/tasks/${encodeURIComponent(id)}?summary=1`);
      remember([{ ...knownTasks.get(id), ...task }]);
    } catch { knownTasks.delete(id); }
  }));
}

async function act(taskId, key) {
  const t = knownTasks.get(taskId);
  if (!t) return;
  const a = actionsFor(t).find((x) => x.key === key);
  if (!a) return;
  if (key === "finish-unlanded" && !confirm(`Finish without landing the code? ${t.unlanded ? t.unlanded + (t.unlanded === 1 ? " changed file stays" : " changed files stay") : "The changed files stay"} on branch ${t.branch} without being merged into the base. You can land them later from this task with Land it now.`)) return;
  if (key === "cancel" && !confirm(`Cancel and clean up this task? Foreman stops all its work, then permanently deletes its working folder${t.worktree ? ` (${t.worktree}) and its branch (${t.branch})` : " and its branch"} with any code you haven't accepted. The task's history and usage are kept.`)) return;
  const draft = store.drafts.get(taskId);
  const gate = t.decision?.gate || t.gates?.find(g => g.status === "failed")?.key;
  let selection;
  if (["review", "security"].includes(gate) && (key === "retry-note" || t.decision?.gate && a.answer)) {
    try {
      const detail = current.data?.task?.id === taskId ? current.data : await api("/api/tasks/" + encodeURIComponent(taskId) + "?view=review");
      const round = detail.review_rounds?.[gate]?.at(-1);
      if (round) {
        const keep = round.findings.filter(f => !reviewOmissions.get(taskId)?.has(f.id));
        const move = round.findings.filter(f => reviewOmissions.get(taskId)?.has(f.id));
        selection = { keep, move, round, note: "Fix these:\n" + keep.map(f => f.line).join("\n") + "\n\nLeave these for a follow-up:\n" + [...move, ...round.notes].map(f => f.line).join("\n") };
      }
    } catch (error) { store.errors.set(taskId, error.message); current.paint(); return; }
  }
  if (a.note && (!draft || draft.key !== key)) {
    store.drafts.set(taskId, { key, text: selection?.note || "" }); store.errors.delete(taskId); current.paint(); document.getElementById("note-" + taskId)?.focus();
    if (a.field === "build") api(`/api/projects/${encodeURIComponent(t.project)}?view=task&release=1`).then((d) => { const dr = store.drafts.get(taskId); if (dr && dr.key === key && !dr.text && (d.next_build || d.project.last_build)) { dr.text = String(d.next_build || d.project.last_build); current.paint(); } }).catch(() => {});
    return;
  }
  const lineNotes = a.key === "request-changes" ? diffModule?.commentsNote(taskId) : "";
  const files = (a.note && draft.files) || [];
  const seeFiles = files.length ? `See the attached image${files.length > 1 ? "s" : ""}: ${files.map((f) => f.name).join(", ")}` : "";
  if (a.note && !a.optional && !draft.text.trim() && !lineNotes && !files.length) { store.errors.set(taskId, "Write a short note first."); current.paint(); return; }
  store.pending.set(taskId, a.busy); store.errors.delete(taskId); current.paint();
  try {
    if (key === "handoff") {
      await api(`/api/tasks/${encodeURIComponent(taskId)}/handoff`, { method: "POST", body: {} });
      store.pending.delete(taskId); await refreshAll(); return;
    }
    if (key === "reopen") {
      const { task } = await api(`/api/tasks/${encodeURIComponent(taskId)}/reopen`, { method: "POST", body: { note: draft.text.trim(), attachments: files.map(f => ({ name: f.name, base64: f.base64 })) } });
      store.drafts.delete(taskId); store.pending.delete(taskId); go('/t/' + task.id); return;
    }
    for (const f of files) await api(`/api/tasks/${encodeURIComponent(taskId)}/attachments`, { method: "POST", body: { name: f.name, base64: f.base64 } });
    let reviewBody;
    if (t.decision?.gate && a.answer) {
      if (!selection) throw new Error("Reload the task to see its review findings.");
      if (key === "choose-0") reviewBody = { note: a.answer, block_only: "P1" };
      if (key === "choose-1" || key === "choose-2") {
        const items = key === "choose-1" ? [...selection.round.findings, ...selection.round.notes] : selection.move;
        if (!items.length) throw new Error("Open the task and untick the findings you want to move.");
        await reviewFollowUp(t, items);
        if (key === "choose-1") a.action = "accept-anyway";
        else reviewBody = { note: a.answer + "\n" + selection.note, waive: items.map(f => f.id) };
      }
    }
    const { task } = await api(`/api/tasks/${encodeURIComponent(taskId)}/actions/${a.action}`, { method: "POST", body: reviewBody ?? (a.action === "use-resolution" ? { review: JSON.stringify(t.merge_review) } : a.answer ? { note: a.answer } : a.note ? (draft.text.trim() || lineNotes || seeFiles ? { [a.field || "note"]: [draft.text.trim(), lineNotes, seeFiles].filter(Boolean).join("\n\n") } : {}) : {}) });
    store.drafts.delete(taskId); knownTasks.set(task.id, task); if (lineNotes) diffModule?.clearComments(taskId);
  } catch (e) { store.errors.set(taskId, e.message); }
  store.pending.delete(taskId);
  await refreshAll();
}

document.addEventListener("click", async (e) => {
  const backlog = e.target.closest("[data-to-backlog], [data-start-dependency], [data-drop-dependency]");
  if (backlog) {
    const { toBacklog, startDependency, dropDependency, task } = backlog.dataset;
    if (backlog.hasAttribute("data-stop") && !confirm("Stop this run and move the task to the backlog? Any work on its branch is kept.")) return;
    const id = toBacklog || task;
    const body = dropDependency ? { after: knownTasks.get(id).after.filter(dep => dep !== dropDependency) } : toBacklog ? { backlog: true, stop_running: backlog.hasAttribute("data-stop") } : { backlog: false };
    backlog.disabled = true;
    store.errors.delete(id);
    try { await api(`/api/tasks/${encodeURIComponent(startDependency || id)}`, { method: "PUT", body }); }
    catch (error) { store.errors.set(id, error.message); }
    finally { backlog.disabled = false; await refreshAll(); }
    return;
  }
  const actBtn = e.target.closest("[data-act]");
  if (actBtn) { act(actBtn.dataset.task, actBtn.dataset.act); return; }
  const tabBtn = e.target.closest("[data-tab]");
  if (tabBtn && current === views.task) {
    if (current.tab === tabBtn.dataset.tab && !current.tabError) return;
    current.tab = tabBtn.dataset.tab;
    current.tabError = null;
    current.paint();
    if (["checks", "history"].includes(current.tab) && current.detailTab !== current.tab) void current.refresh(true, true);
    return;
  }
  const buildRepair = e.target.closest("[data-build-repair]"), buildDiagnose = e.target.closest("[data-build-diagnose]"), buildFinish = e.target.closest("[data-build-finish]"), buildCopy = e.target.closest("[data-build-copy]");
  if (buildCopy) { const d = views.task.buildDetails; navigator.clipboard?.writeText(d?.[buildCopy.dataset.buildCopy] || "").then(() => { buildCopy.textContent = "Copied"; }).catch(() => {}); return; }
  if (buildRepair || buildDiagnose || buildFinish) {
    const v = views.task; if (v.buildBusy) return;
    v.buildBusy = true; if (v.buildDetails) delete v.buildDetails.actionError; v.paint();
    const action = buildRepair ? "repair" : buildDiagnose ? "diagnose" : "finish";
    api(`/api/tasks/${encodeURIComponent(v.id)}/build/${action}`, { method: "POST", body: buildRepair ? { action: buildRepair.dataset.buildRepair } : {} }).then(result => { if (buildDiagnose && v.buildDetails) v.buildDetails.diagnosis = result; }).catch(error => { if (v.buildDetails) v.buildDetails.actionError = error.message; }).finally(async () => { v.buildBusy = false; await v.refresh(); });
    return;
  }
  const openFolder = e.target.closest('[data-open-folder]');
  if (openFolder) {
    openFolder.disabled = true;
    try {
      await api(`/api/projects/${encodeURIComponent(openFolder.dataset.openFolder)}/open-folder`, { method: 'POST', body: { folder: openFolder.dataset.folder } });
      openFolder.textContent = 'Open in Finder';
    } catch (error) { openFolder.textContent = error.message; }
    finally { openFolder.disabled = false; }
    return;
  }
  const clearBuild = e.target.closest('[data-clear-build]');
  if (clearBuild) {
    if (!confirm("Clear this project's build folder and build copy? The next try or release does a full build, which is slower.")) return;
    clearBuild.disabled = true;
    api(`/api/projects/${encodeURIComponent(clearBuild.dataset.clearBuild)}/build-artifacts`, { method: 'DELETE' }).then(async () => { clearBuild.textContent = 'Build copy and build folder cleared'; await refreshAll(); }).catch(error => { clearBuild.disabled = false; clearBuild.textContent = error.message; });
    return;
  }
  const cleanup = e.target.closest("[data-cleanup]");
  if (cleanup) {
    const cleanupView = current, cleanupProject = cleanup.dataset.cleanup;
    cleanup.disabled = true; cleanup.textContent = "Cleaning up…";
    api(`/api/projects/${encodeURIComponent(cleanup.dataset.cleanup)}/cleanup`, { method: "POST", body: { item: cleanup.dataset.item } }).then(st => {
      const health = cleanup.closest("#health");
      cleanup.closest("[data-build-storage]").outerHTML = buildStorageHtml(cleanup.dataset.cleanup, st.builds, folderPath);
      health?.querySelector('[data-health-check="disk"]')?.click();
      if (current === cleanupView && current?.p === cleanupProject && current?.storage) { current.storage = st; current.paint(); }
    }).catch(error => { cleanup.disabled = false; cleanup.textContent = error.message; }); return;
  }
  const clearPrepared = e.target.closest("[data-clear-prepared]");
  if (clearPrepared) { if (!confirm("Clear prepared files? Foreman reinstalls them before the next task, which makes it slower.")) return; clearPrepared.disabled = true; api(`/api/projects/${encodeURIComponent(clearPrepared.dataset.clearPrepared)}/prepared`, { method: "DELETE" }).then(() => { clearPrepared.textContent = "Prepared files cleared"; }).catch(error => { clearPrepared.disabled = false; clearPrepared.textContent = error.message; }); return; }
  const tryBtn = e.target.closest("[data-try]"), tryStop = e.target.closest("[data-try-stop]");
  if (tryBtn) { tryTask(tryBtn.dataset.try, tryBtn.dataset.target, tryBtn.dataset.mode, false, tryBtn.dataset.force === "1"); return; }
  const copyId = e.target.closest("[data-copy-id]");
  if (copyId) {
    const id = copyId.dataset.copyId;
    try {
      await navigator.clipboard.writeText(id);
      copyId.textContent = "Copied";
    } catch { copyId.textContent = "Could not copy"; }
    setTimeout(() => { copyId.textContent = id; }, 1500);
    return;
  }
  const tryRun = e.target.closest("[data-try-run]"), copyBtn = e.target.closest("[data-copy]");
  if (tryRun) { const cmd = document.getElementById("try-cmd-" + tryRun.dataset.tryRun)?.value.trim(); if (cmd) tryTask(tryRun.dataset.tryRun, cmd, "command"); return; }
  if (copyBtn) {
    try { await navigator.clipboard.writeText(copyBtn.dataset.copy); copyBtn.textContent = "Copied"; }
    catch { if (copyBtn.closest("#console-detail")) { current.watchError = "Could not copy the command. Use Watch in Terminal or allow clipboard access and try again."; current.paint(); } }
    return;
  }
  const watchBtn = e.target.closest("[data-watch]");
  if (watchBtn) {
    const id = watchBtn.dataset.watch;
    try { await api(`/api/tasks/${encodeURIComponent(id)}/watch`, { method: "POST" }); }
    catch (ex) { if (current === views.task && current.id === id) { current.watchError = ex.message; current.paint(); } }
    return;
  }
  const folderButton = e.target.closest("[data-copy-path], [data-terminal-path]");
  if (folderButton) {
    const status = folderButton.parentElement.querySelector("[aria-live]");
    if (folderButton.dataset.copyPath) {
      try { await navigator.clipboard.writeText(folderButton.dataset.copyPath); status.textContent = "Copied"; }
      catch { status.textContent = "Could not copy. Select the path and copy it by hand."; }
    } else {
      try { await api("/api/terminal", { method: "POST", body: { path: folderButton.dataset.terminalPath } }); status.textContent = "Opened"; }
      catch (error) { status.textContent = error.message; }
    }
    return;
  }
  if (tryStop) { tryTask(tryStop.dataset.tryStop, null, null, true); return; }
  const nextB = e.target.closest("[data-next-build]");
  if (nextB) { document.getElementById("jira-build").value = nextB.dataset.nextBuild; return; }
  const kd = e.target.closest("[data-kept-delete]"), kc = e.target.closest("[data-kept-copy]");
  if (kd || kc) {
    const v = views.release; v.error = null;
    if (kc && !kc.dataset.sure) { kc.dataset.sure = "1"; kc.textContent = "Press again to remove it for good"; return; }
    api(`/api/projects/${encodeURIComponent(v.p)}/release/storage/${kd ? "file" : "copy"}`, { method: "DELETE", body: kd ? { file: kd.dataset.keptDelete } : {} }).then((st) => { v.storage = st; }).catch((ex) => { v.error = ex.message; }).finally(() => v.paint());
    return;
  }
  const mk = e.target.closest("[data-make]"), rv = e.target.closest("[data-reveal]");
  if (mk || rv) {
    const v = views.release; v.error = null; v.busy = true; v.paint();
    api(`/api/projects/${encodeURIComponent(v.p)}/release/${mk ? "make" : "reveal"}`, { method: "POST", body: mk ? { name: mk.dataset.make } : (rv.dataset.file ? { file: rv.dataset.file } : {}) }).catch((ex) => { v.error = ex.message; }).finally(() => { v.busy = false; v.refresh(); });
    return;
  }
  if (e.target.closest("[data-release-push]")) {
    const v = views.release; v.error = null; v.busy = true; v.paint();
    api(`/api/projects/${encodeURIComponent(v.p)}/release/push`, { method: "POST", body: {} }).catch((ex) => { v.error = ex.message; }).finally(() => { v.busy = false; v.refresh(); });
    return;
  }
  if (e.target.closest("[data-release-ask]")) {
    const v = views.release, out = (v.data?.state?.output || "").split("\n").slice(-60).join("\n");
    try { sessionStorage.setItem("foreman-chat-draft-project-" + v.p, `The release for this project failed. Work out why from the output below, look at the code if you need to, and tell me exactly what to change: a file in the project, the release command, or the git-ignored files Foreman copies into its working copies. Do not change anything yet.\n\nLast output of the release command:\n${out}`); } catch {}
    go(`/p/${v.p}/chat`); return;
  }
  const relStart = e.target.closest("[data-release-start]"), relStop = e.target.closest("[data-release-stop]");
  if (relStart || relStop) { views.release.act(Boolean(relStop), relStart?.dataset.releaseStart === "anyway"); return; }
  const sync = e.target.closest("[data-sync]");
  if (sync) { sync.disabled = true; sync.textContent = "Updating Jira…"; api(`/api/tasks/${encodeURIComponent(sync.dataset.sync)}/jira/sync`, { method: "POST", body: { build: (sync.dataset.build ?? document.getElementById("jira-build")?.value ?? "").trim() } }).then(() => refreshAll()).catch((ex) => { const er = document.getElementById("jira-sync-err"); if (er) { er.textContent = ex.message; er.hidden = false; } else { views.release.error = ex.message; views.release.refresh(); } sync.disabled = false; sync.textContent = "Try the Jira update again"; }); return; }
  const send = e.target.closest("[data-answer-send]");
  if (send) { sendAnswers(send.dataset.answerSend); return; }
  const close = e.target.closest("[data-close-note]");
  if (close) { store.drafts.delete(close.dataset.closeNote); store.errors.delete(close.dataset.closeNote); current.paint(); return; }
  const refreshMap = e.target.closest("[data-refresh-map]");
  if (refreshMap) {
    const item = store.overview.waiting?.find(row => row.id === refreshMap.dataset.refreshMap);
    if (!item?.action) return;
    const page = current;
    refreshMap.disabled = true;
    try {
      await api(item.action.post, { method: "POST", body: { draft_finished: item.since } });
      if (current === page) go(item.href);
      await loadOverview();
    } catch (error) {
      refreshMap.disabled = false;
      if (refreshMap.isConnected) refreshMap.parentElement.querySelector('[role="alert"]').textContent = error.message + " Open the review link to see the latest draft.";
    }
    return;
  }
  const link = e.target.closest("a[href]");
  if (link && link.origin === location.origin && !link.target && !e.metaKey && !e.ctrlKey && !link.pathname.startsWith("/api/")) { e.preventDefault(); go(link.pathname + link.search + link.hash); }
});
document.addEventListener("input", (e) => {
  if (e.target.matches("[data-build-search]")) {
    if (views.task.buildDetails) views.task.buildDetails.search = e.target.value;
    const text = views.task.buildDetails?.log || "", query = e.target.value.toLowerCase();
    const out = document.querySelector("[data-build-full-text] code");
    if (out) out.textContent = query ? text.split("\n").filter(line => line.toLowerCase().includes(query)).join("\n") || "No matching lines." : text;
  }
  const id = e.target.dataset?.draft;
  if (e.target.matches("textarea[data-draft]")) fitText(e.target);
  if (id && store.drafts.has(id)) store.drafts.get(id).text = e.target.value;
  const qa = e.target.dataset?.answer;
  if (qa) { const list = store.answers.get(qa) || []; list[Number(e.target.dataset.index)] = e.target.value; store.answers.set(qa, list); }
});

document.addEventListener("toggle", async ({ target }) => {
  const id = target.dataset?.ticketReview;
  if (!id || !target.open || !target.isConnected) return;
  const page = current, reviews = page.ticketReviews ||= new Map();
  const previous = reviews.get(id);
  if (previous && !previous.error) return;
  reviews.set(id, {});
  page.paint();
  try { reviews.set(id, await api(`/api/tasks/${encodeURIComponent(id)}?view=review`)); }
  catch (error) { reviews.set(id, { error: error.message }); }
  if (current === page) page.paint();
}, true);

// ---------- shared pieces ----------
function ticket(t, { move = false, where = true, review } = {}) {
  const gate = t.decision?.gate || t.gates?.find(g => g.status === "failed")?.key;
  const rounds = review?.review_rounds?.[gate];
  const findings = ["review", "security"].includes(gate) ? `<details class="adv" id="ticket-review-${esc(t.id)}" data-ticket-review="${esc(t.id)}"${review?.review_rounds ? "" : " data-loading"}><summary>Review findings</summary>${review?.error ? `<p class="inline-error" role="alert">${esc(review.error)} Close and reopen to retry.</p>` : review?.review_rounds ? rounds?.length ? reviewFindings(rounds, gate, t.id, true) : '<p class="empty">No findings were saved for this check. Open the task to see its status.</p>' : '<p class="hint" role="status">Loading review findings…</p>'}</details>` : "";
  return `<article data-key="${esc(t.id)}" class="ticket tone-card ${t.state === "stuck" ? "stuck tone-bad" : "tone-wait"}">
    ${t.state === "decision" ? '<span class="state wait tone-wait">Needs your decision</span>' : ""}
    <p class="where">${where ? `<a class="pchip" style="${pc(t.project)}" href="/p/${esc(t.project)}">${pdot(t.project)}${esc(projectName(t.project))}</a> ` : ""}<a class="tnum" href="/t/${esc(t.id)}">${esc(t.id)}</a>${t.jira_key ? ", " + esc(t.jira_key) : ""}</p>
    <h3><a href="/t/${esc(t.id)}">${esc(t.title)}</a></h3>${replyMarker(t.id)}
    <p class="why">${t.state === "decision" ? `<strong>${esc(statusSentence(t))}</strong>` : esc(statusSentence(t))}</p>${findings}${agentNote(t)}
    ${actionsHtml(t, { showCancelOnly: false })}${move ? backlogAction(t) : ""}
  </article>`;
}
// Running work keeps its place (oldest first) instead of jumping each time a task reports progress.
const steady = (list) => [...list].sort((a, b) => String(a.created).localeCompare(String(b.created)));
// Each project has its own muted colour, used wherever a task or page belongs to it.
const PROJECT_COLORS = ["blue", "sage", "clay", "plum", "teal", "ochre", "rose", "moss"];
const pcOf = (id) => store.overview?.projects?.find((p) => p.id === id)?.color || "blue";
const pc = (id) => `--pc:var(--pc-${pcOf(id)});--pc-bg:var(--pc-${pcOf(id)}-bg)`;
const pmark = (id, cls = "") => { const words = projectName(id).split(/[\s_-]+/).filter(Boolean); const text = (words.length > 1 ? words[0][0] + words[1][0] : words[0]?.slice(0, 2) || "?").toUpperCase(); return `<span class="pmark ${cls}" style="${pc(id)}" aria-hidden="true">${esc(text)}</span>`; };
const pdot = (id) => `<span class="pdot" style="${pc(id)}" aria-hidden="true"></span>`;
const tnum = (id) => `<span class="tnum">${esc(id)}</span>&nbsp;`;
function row(t, { move = false, where = true, sub } = {}) {
  const live = LIVE.has(t.state);
  const waiting = ["inbox", "queued"].includes(t.state) && store.activity.get(t.id)?.startsWith("Waiting for the Mac:");
  const line = waiting ? statusSentence(t) : sub ?? (live ? store.activity.get(t.id) || statusSentence(t) : (backlogWaits(t).length || ["inbox", "queued"].includes(t.state) && (t.overlap || t.after?.length)) ? statusSentence(t) : "");
  return `<li data-key="${esc(t.id)}">
    <a class="t" href="/t/${esc(t.id)}">${tnum(t.id)}${esc(t.title)}</a>${replyMarker(t.id)}
    <span class="state ${stateClass(t)}">${esc(stateWord(t))}</span>
    <span class="sub">${where ? pdot(t.project) + esc(projectName(t.project)) + (line ? ". " : "") : ""}<span data-activity="${esc(t.id)}">${esc(line)}</span></span>
    ${move ? backlogAction(t) : ""}${move && store.errors.has(t.id) ? `<span class="inline-error" role="alert">${esc(store.errors.get(t.id))}</span>` : ""}
  </li>`;
}
function finishedRow(t, { where = true } = {}) {
  return `<li data-key="${esc(t.id)}"><a class="t" href="/t/${esc(t.id)}">${tnum(t.id)}${esc(t.title)}</a>${replyMarker(t.id)}<span class="meta">${esc(stateWord(t))}, ${esc(when(t.updated))}</span>${where ? `<span class="sub">${pdot(t.project)}${esc(projectName(t.project))}</span>` : ""}</li>`;
}
function recentRows(items, render, cls, id, limit = 5, label) {
  const list = (rows) => `<ul class="${cls}">${rows.map(render).join("")}</ul>`;
  return list(items.slice(0, limit)) + (items.length > limit ? `<details class="adv" id="${id}"><summary>${label || `Show ${items.length - limit} more`}</summary>${list(items.slice(limit))}</details>` : "");
}
function waitingRow(item, onProject) {
  return `<li data-key="${esc(item.id)}"><div class="prose"><a href="${esc(item.href)}">${esc(item.title)}</a>${onProject ? "" : ` <span class="soft">(${esc(projectName(item.project))})</span>`} ${esc(item.blocked)} <span class="soft">${esc(item.wait)}</span>
    ${onProject && item.stale ? `<p class="hint">This draft is out of date. Its source is ${item.stale.behind} ${item.stale.behind === 1 ? "commit" : "commits"} and ${item.stale.days} ${item.stale.days === 1 ? "day" : "days"} behind the base. Refresh it to prepare a new draft for your approval.</p><button type="button" class="quiet" data-refresh-map="${esc(item.id)}">${esc(item.action.label)}</button><span class="inline-error" role="alert"></span>` : ""}</div></li>`;
}
// Where you are, as a trail of sheets you can step back through.
const trail = (...steps) => `<nav class="trail" aria-label="You are here">${[["/", "Board"], ...steps].map(([href, name]) => `<a href="${esc(href)}">${/^\/p\/[^/]+$/.test(href) ? pdot(decodeURIComponent(href.slice(3))) : ""}${esc(name)}</a>`).join(`<span aria-hidden="true">›</span>`)}</nav>`;
const section = (title, n, body, cls = "sheet") => `<section class="${cls}" data-key="${esc(title)}"><div class="sec-head"><h2>${esc(title)}</h2>${n != null ? `<span class="n">${n}</span>` : ""}</div>${body}</section>`;

// Reorder projects on the board by dragging a card, or with Option + left/right arrow on a focused card.
function moveProject(id, beforeId) {
  const list = store.overview.projects, from = list.findIndex((p) => p.id === id); if (from < 0 || id === beforeId) return;
  const [item] = list.splice(from, 1); const to = beforeId ? list.findIndex((p) => p.id === beforeId) : list.length;
  list.splice(to < 0 ? list.length : to, 0, item); current.paint();
  api("/api/settings", { method: "PUT", body: { project_order: list.map((p) => p.id) } }).catch(() => {});
}
function saveFolders(folders) {
  store.overview.folders = folders; current.paint();
  api("/api/settings", { method: "PUT", body: { folders } }).catch(async (ex) => {
    alert(ex.message);
    try { store.overview = await api("/api/overview"); current.paint(); } catch {}
  });
}
function folderProject(id, name) {
  saveFolders((store.overview.folders || []).map((f) => ({ ...f, projects: [...f.projects.filter((p) => p !== id), ...(f.name === name ? [id] : [])] })));
}
let draggedProject = null;
document.addEventListener("dragstart", (e) => { const c = e.target.closest?.("[data-proj]"); if (!c) return; draggedProject = c.dataset.proj; e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", draggedProject); c.classList.add("dragging"); });
document.addEventListener("dragend", () => { draggedProject = null; document.querySelectorAll(".proj.dragging, .proj.drop-here, .folder.drop-here").forEach((c) => c.classList.remove("dragging", "drop-here")); });
document.addEventListener("dragover", (e) => {
  if (dragsFiles(e) || !draggedProject) return;
  const target = e.target.closest?.(".folder, [data-unfoldered]");
  document.querySelectorAll(".proj.drop-here, .folder.drop-here").forEach((x) => x.classList.remove("drop-here"));
  if (!target) return; e.preventDefault();
  (target.matches(".folder") ? target : e.target.closest?.("[data-proj]"))?.classList.add("drop-here");
});
document.addEventListener("drop", (e) => {
  if (dragsFiles(e) || !draggedProject) return;
  const target = e.target.closest?.(".folder, [data-unfoldered]"); if (!target) return; e.preventDefault();
  const id = draggedProject, c = e.target.closest?.("[data-proj]"), name = target.dataset.folder;
  document.querySelectorAll(".proj.dragging, .proj.drop-here, .folder.drop-here").forEach((x) => x.classList.remove("dragging", "drop-here"));
  draggedProject = null;
  const list = store.overview.projects, from = list.findIndex((p) => p.id === id), to = c ? list.findIndex((p) => p.id === c.dataset.proj) : -1;
  folderProject(id, name);
  // Dropping on a later card puts it after that card; on an earlier card, before it.
  if (c && c.dataset.proj !== id) moveProject(id, from < to ? list[to + 1]?.id : c.dataset.proj);
});
document.addEventListener("keydown", (e) => {
  const c = e.target.closest?.("[data-proj]"); if (!c || !e.altKey || !["ArrowLeft", "ArrowRight"].includes(e.key)) return; e.preventDefault();
  const list = store.overview.projects, at = list.findIndex((p) => p.id === c.dataset.proj), id = c.dataset.proj;
  if (e.key === "ArrowLeft" && at > 0) moveProject(id, list[at - 1].id); else if (e.key === "ArrowRight" && at < list.length - 1) moveProject(id, list[at + 2]?.id);
  document.querySelector(`[data-proj="${CSS.escape(id)}"]`)?.focus();
});

// ---------- views ----------
async function showKnowledge(host, q, project) {
  const params = new URLSearchParams({ q });
  if (project) params.set("project", project);
  host.dataset.query = params.toString();
  host.innerHTML = '<p class="hint" role="status">Searching…</p>';
  try {
    const { groups } = await api("/api/knowledge?" + params);
    if (host.dataset.query !== params.toString()) return;
    const count = Object.values(groups).reduce((sum, items) => sum + items.length, 0);
    const rows = items => `<ul class="rows">${items.map(item => `<li><div><a href="${esc(item.href)}">${esc(item.heading)}</a> <span class="soft">${esc(({ note: "Note", map: "Project map", research: "Research", task: "Finished task" })[item.kind])}, ${esc(item.doc)}</span><p>${esc(item.snippet)}</p></div></li>`).join("")}</ul>`;
    host.innerHTML = count ? `<p class="hint">${count} matching passage${count === 1 ? "" : "s"} shown.</p>` + Object.entries(groups).map(([id, items]) =>
      (project ? "" : `<h2>${esc(projectName(id))}</h2>`) + rows(items.slice(0, 5)) +
      (items.length > 5 ? `<details class="adv"><summary>Show ${items.length - 5} more passages</summary>${rows(items.slice(5))}</details>` : "")).join("")
      : '<p class="empty">Nothing matched. Try fewer or different words.</p>';
  } catch (error) {
    if (host.dataset.query === params.toString()) host.innerHTML = `<p class="empty">${esc(error.message)} Try the search again.</p>`;
  }
}

const views = {
  home: {
    async load() {
      view.innerHTML = `<div id="home" class="stack">${loadingLine}</div>`; document.title = "Foreman";
      let saved; try { saved = localStorage.getItem("foreman-last-here"); } catch {}
      const since = saved && Number.isFinite(Date.parse(saved)) && Date.parse(saved) <= Date.now() ? saved : new Date(Date.now() - 16 * 3600000).toISOString();
      if (this.since !== since) this.summary = null;
      this.since = since; try { localStorage.setItem("foreman-last-here", since); } catch {}
      if (overviewDirty || overviewRequest) await loadOverview();
      if (current === this) await this.refresh();
    },
    async refresh() {
      if (store.overview) { const visible = [...store.overview.needs_you, ...store.overview.running]; await rememberDependencies(visible, visible); }
      this.paint(); const request = this.request = (this.request || 0) + 1, since = this.since;
      try { const data = await api(`/api/summary?since=${encodeURIComponent(since)}`); if (request === this.request && since === this.since) { this.summary = data; if (current === this) this.paint(); } } catch {}
    },
    summaryCard() {
      const s = this.summary; if (!s) return "";
      const waitingIds = new Set([...s.waiting, ...s.stuck].map((t) => t.id));
      const landed = s.finished.filter((t) => !waitingIds.has(t.id)); // "finished" also holds work that is waiting on the owner
      const tokens = s.tokens.new >= 1e6 ? (s.tokens.new / 1e6).toFixed(2) + "M" : s.tokens.new >= 1e3 ? Math.round(s.tokens.new / 1e3) + "k" : String(s.tokens.new);
      const stats = [
        [landed.length, landed.length === 1 ? "task landed" : "tasks landed", "good"],
        [s.waiting.length, "waiting for you", "wait"],
        [s.stuck.length, "stuck", "bad"],
        [s.releases.length, s.releases.length === 1 ? "build cut" : "builds cut", "info"],
        [tokens, `tokens in ${s.tokens.runs} run${s.tokens.runs === 1 ? "" : "s"}`, "quiet", s.tokens.new || s.tokens.runs],
      ].filter(([n, , , show]) => (show === undefined ? n : show));
      if (!stats.length && !s.tuning_changes?.length && !s.cli_updates?.length && !s.updates?.length && !s.cleanup && !s.health && !s.providers?.length) return "";
      const what = { decision: "Needs your decision", ready: "Ready to try and accept", "plan-ready": "Plan to approve", questions: "Has a question for you", stuck: "Stuck" };
      const item = (t, tone) => `<li class="sum-item tone-${tone}"><a class="sum-task" href="/t/${esc(t.id)}"><span class="t">${tnum(t.id)}${esc(t.title)}</span><span class="sum-meta"><span class="pchip" style="${pc(t.project)}">${pdot(t.project)}${esc(projectName(t.project))}</span>${t.jira_key ? `<span>${esc(t.jira_key)}</span>` : ""}<span class="state ${tone}"${tone === "good" ? ' aria-label="Landed"' : ""}>${tone === "good" ? (t.kind === "research" ? "✓ Done" : "✓ Landed") : esc(t.kind === "research" && t.state === "ready" ? "Report ready" : what[t.state] || t.reason || "")}</span></span></a></li>`;
      const time = new Date(s.since).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });
      return `<section id="home-summary" class="card summary">
        <div class="sum-head"><div><h2>Since you were last here</h2><p class="soft">${esc(time)}</p></div><button id="summary-got-it">Got it</button></div>
        <div class="stats">${stats.map(([n, label, tone]) => `<div class="stat tone-${tone}"><b>${esc(String(n))}</b><span>${esc(label)}</span></div>`).join("")}</div>
        ${s.waiting.length || s.stuck.length ? `<div class="sum-group"><h3>Waiting for you <span class="count">${s.waiting.length + s.stuck.length}</span></h3><ul class="rows flat sum-list">${s.stuck.map((t) => item(t, "bad")).join("")}${s.waiting.map((t) => item(t, "wait")).join("")}</ul></div>` : ""}
        ${landed.length ? `<div class="sum-group"><h3>Landed <span class="count">${landed.length}</span></h3>${recentRows(landed, (t) => item(t, "good"), "rows flat sum-list two-col sum-landed", "landed-more", 4)}</div>` : ""}
        ${s.releases.length ? `<div class="sum-group"><h3>Builds cut <span class="count">${s.releases.length}</span></h3>${recentRows(s.releases, (r) => `<li><a class="t" href="/p/${esc(r.project)}/release">Build ${esc(r.build || "(number unknown)")}</a><span class="sub">${pdot(r.project)}${esc(projectName(r.project))}</span></li>`, "rows flat sum-list", "builds-more")}</div>` : ""}
        ${s.cleanup ? `<p>Cleaned up ${(s.cleanup.freed / 1073741824).toFixed(1)} GB of old build folders.</p>` : ""}
        ${s.tuning_changes?.length ? `<div class="sum-group"><h3>Settings Foreman changed <span class="count">${s.tuning_changes.length}</span></h3>${recentRows(s.tuning_changes, (change) => `<li class="sum-setting"><span class="pchip" style="${pc(change.project)}">${pdot(change.project)}${esc(projectName(change.project))}</span><span>${esc(change.text)}</span><a href="/p/${esc(change.project)}/settings">Undo in Project settings</a></li>`, "rows flat sum-list", "tuning-more")}</div>` : ""}
        ${(s.providers || []).map(row => `<p>${esc(row.text)}</p>`).join("")}
        ${s.health ? `<p>${esc(s.health.line)}</p>` : ""}
        ${(s.cli_updates || []).map(line => `<p>${esc(line)}</p>`).join("")}
        ${(s.updates || []).map(u => `<p>Foreman updated. ${esc(updateSentence(u.tasks))}</p>${updateList(u.tasks, "summary-update-" + esc(u.commit))}`).join("")}
      </section>`;
    },
    paint() {
      const host = document.getElementById("home");
      if (!host) return;
      if (overviewError) return patch(host, `<p class="empty" role="alert">${esc(overviewError)} Reload the page to try again.</p>`);
      const o = store.overview; remember([...o.needs_you, ...o.running, ...o.recent]);
      const updateNeedsRecovery = ["blocked", "rolled-back"].includes(o.self_update?.state) || (o.self_update?.state === "restart-pending" && (o.self_update.recovery || o.self_update.failed));
      const waiting = o.waiting || [], n = o.needs_you.length + waiting.length;
      const head = n === 0 ? "Nothing needs you" : n === 1 ? "1 thing needs you" : `${n} things need you`;
      const lede = n === 0
        ? (o.running.length ? "Work is moving. You'll see it here the moment something is ready or stuck." : "Nothing is running. Open a project to start a task.")
        : "Each of these is waiting on a decision only you can make.";
      const folders = o.folders || [], foldered = new Set(folders.flatMap((f) => f.projects));
      const card = (p, inFolder = false) => {
        const active = ["planning", "queued", "running", "checking", "landing"].reduce((a, k) => a + (p.counts[k] || 0), 0); const needs = [...o.needs_you, ...waiting].filter((t) => t.project === p.id).length;
        const link = `<a class="proj" href="/p/${esc(p.id)}" draggable="true" data-proj="${esc(p.id)}" style="${pc(p.id)}" title="Drag to reorder (or hold Option and press the left or right arrow)">${pmark(p.id)}<span class="pbody"><strong>${esc(p.name)}${needs ? `<span class="count">${needs}</span>` : ""}</strong><span class="soft">${active ? `${active} in progress` : "Nothing running"}, ${p.counts.done || 0} done</span></span></a>`;
        return inFolder ? `<div class="folder-project">${link}<button class="quiet" data-unfolder="${esc(p.id)}" aria-label="Remove ${esc(p.name)} from folder">Remove from folder</button></div>` : link;
      };
      patch(host, `
        <div class="page-head"><h1>${esc(head)}</h1><p class="lede">${esc(lede)}</p></div>
        ${o.health?.failing ? `<div class="card notice"><a href="/settings#health">Health check found ${o.health.failing} ${o.health.failing === 1 ? "problem" : "problems"}. Open Settings to see the fix.</a></div>` : ""}
        ${(o.notices || []).map((x) => `<div class="card notice tone-card tone-info"><a href="${esc(x.href || "/settings")}">${esc(x.text)}</a>${x.kind === "models" ? `<p class="hint">Open Models by kind of task in Settings to review the available models and evidence.</p>` : ""}${x.kind === "models" ? '<button type="button" class="quiet" data-dismiss-notice>Dismiss</button>' : ""}</div>`).join("")}
        ${Object.values(o.cli_updates?.agents || {}).filter(row => row.state === "failed").map(row => `<div class="card notice"><a href="/settings">${esc(row.message)}</a></div>`).join("")}
        ${updateNeedsRecovery ? selfUpdateCard(o.self_update) : ""}
        ${n ? `<section aria-label="Needs you">${o.needs_you.map((t) => ticket(t, { review: this.ticketReviews?.get(t.id) })).join("")}${waiting.length ? `<ul class="rows">${waiting.map(item => waitingRow(item, false)).join("")}</ul>` : ""}</section>` : ""}
        ${!updateNeedsRecovery && ["available", "restart-pending", "applied"].includes(o.self_update?.state) ? selfUpdateCard(o.self_update) : ""}
        ${this.summaryCard()}
        ${section("Working now", o.running.length || null, o.running.length ? `<ul class="rows">${steady(o.running).map((t) => row(t, { move: true })).join("")}</ul>` : `<p class="empty">Start a task in a project to see its progress here.</p>`)}
        ${section("Projects", null, `<div class="actions folder-actions"><button id="new-folder">New folder</button></div>${folders.map((f) => `<div class="folder" data-folder="${esc(f.name)}"><div class="folder-head"><span aria-hidden="true">📁</span><h3>${esc(f.name)}</h3><span class="count">${f.projects.length}</span><button class="quiet" data-rename-folder="${esc(f.name)}">Rename</button>${!f.projects.length ? `<button class="quiet" data-delete-folder="${esc(f.name)}">Delete folder</button>` : ""}</div><div class="grid">${o.projects.filter((p) => f.projects.includes(p.id)).map((p) => card(p, true)).join("")}</div>${!f.projects.length ? `<p class="empty">Drag projects here</p>` : ""}</div>`).join("")}<div class="grid" data-unfoldered>${o.projects.filter((p) => !foldered.has(p.id)).map((p) => card(p)).join("")}<a class="proj add" href="/projects/new"><span>Add a project<br><small class="soft"><span data-folder-drop-msg role="status">or drop a folder here</span></small></span></a></div>`, "section-group")}
        ${section("Recently finished", null, o.recent.length ? `<ul class="rows">${[...o.recent, ...(this.recentExtra?.tasks || []).filter(task => !o.recent.some(row => row.id === task.id))].map(t => finishedRow(t)).join("")}</ul>${(this.recentExtra?.more ?? o.recent_more) ? `<button class="quiet" type="button" id="recent-more" ${this.recentBusy ? "disabled" : ""}>${this.recentBusy ? "Loading finished tasks…" : "Show more finished tasks"}</button>` : ""}${this.recentError ? `<p class="inline-error" role="alert">${esc(this.recentError)} Try Show more finished tasks again.</p>` : ""}` : `<p class="empty">Accept a finished task to see it here.</p>`)}`);
      const more = document.getElementById("recent-more");
      if (more) more.onclick = async () => {
        if (this.recentBusy) return;
        const tasks = this.recentExtra?.tasks || [];
        this.recentBusy = more.disabled = true;
        more.textContent = "Loading finished tasks…";
        this.recentError = null;
        try {
          const after = (tasks.at(-1) || o.recent.at(-1)).id;
          const page = await api(`/api/recent-tasks?after=${encodeURIComponent(after)}`);
          this.recentExtra = { tasks: [...tasks, ...page.tasks], more: page.more };
        } catch (error) { this.recentError = error.message; }
        finally { this.recentBusy = false; this.paint(); }
      };
      document.querySelectorAll("[data-dismiss-notice]").forEach((b) => bind(b, "click", async () => {
        try { await api("/api/models/seen", { method: "POST" }); store.overview.notices = store.overview.notices.filter(x => x.kind !== "models"); this.paint(); }
        catch (e) { alert(e.message); }
      }));
      const nameFolder = (oldName) => {
        const dialog = document.createElement("dialog");
        dialog.className = "folder-dialog";
        dialog.setAttribute("aria-labelledby", "folder-dialog-title");
        dialog.innerHTML = `<form class="form"><h2 id="folder-dialog-title">${oldName === undefined ? "New folder" : "Rename folder"}</h2><div><label for="folder-name">Folder name</label><input type="text" id="folder-name" name="name" value="${esc(oldName || "")}" maxlength="60" required autocomplete="off"><p class="inline-error" role="alert"></p></div><div class="actions"><button type="button" data-cancel>Cancel</button><button class="primary" type="submit">${oldName === undefined ? "Create folder" : "Save name"}</button></div></form>`;
        dialog.querySelector("[data-cancel]").addEventListener("click", () => dialog.close());
        dialog.addEventListener("close", () => dialog.remove());
        dialog.querySelector("form").addEventListener("submit", (e) => {
          e.preventDefault();
          const input = dialog.querySelector("input"), name = input.value.trim();
          const latest = store.overview.folders || [];
          if (!name || latest.some((f) => f.name !== oldName && f.name.toLowerCase() === name.toLowerCase())) {
            dialog.querySelector(".inline-error").textContent = "Each folder needs its own name (up to 60 characters).";
            input.focus(); return;
          }
          dialog.close();
          saveFolders(oldName === undefined ? [...latest, { name, projects: [] }] : latest.map((f) => f.name === oldName ? { ...f, name } : f));
        });
        document.body.append(dialog); dialog.showModal();
        dialog.querySelector("input").focus(); dialog.querySelector("input").select();
      };
      bind(document.getElementById("new-folder"), "click", () => nameFolder());
      document.querySelectorAll("[data-rename-folder]").forEach((b) => bind(b, "click", () => nameFolder(b.dataset.renameFolder)));
      document.querySelectorAll("[data-delete-folder]").forEach((b) => bind(b, "click", () => saveFolders(folders.filter((f) => f.name !== b.dataset.deleteFolder))));
      document.querySelectorAll("[data-unfolder]").forEach((b) => bind(b, "click", (e) => { e.preventDefault(); e.stopPropagation(); folderProject(b.dataset.unfolder); }));
      bind(document.getElementById("summary-got-it"), "click", () => {
        this.since = new Date().toISOString(); try { localStorage.setItem("foreman-last-here", this.since); } catch {}
        this.request = (this.request || 0) + 1; this.summary = null; this.paint();
      });
    },
  },

  project: {
    files: [],
    async load({ p }) {
      this.p = p; this.data = null; this.files = [];
      view.innerHTML = `
        <div class="page-head pinned">${trail()}<h1 class="pc-title">${pmark(p, "small")}<span id="p-name">${esc(projectName(p))}</span></h1></div><div id="p-tools"></div>
        <form class="composer" id="composer" autocomplete="off">
          <h2>Start a new task</h2><fieldset class="task-kind"><legend>I'd like to</legend><div class="task-kind-options"><label><input type="radio" name="c-kind" value="change" checked> Change something</label><label><input type="radio" name="c-kind" value="research"> Research a question</label></div></fieldset>
          <p class="hint" id="c-kind-hint">Describe what should change and how you will check it.</p><div class="composer-fields"><div><label for="c-title">Title</label><input class="title-input" id="c-title" type="text" placeholder="What needs doing?" maxlength="140" aria-describedby="c-title-hint"><p class="hint" id="c-title-hint">Leave the title empty and Foreman will write one from the details.</p></div>
          <div id="c-lane-field"><label for="c-lane">How to run it</label><select id="c-lane" aria-describedby="c-lane-hint"><option value="">Automatic</option><option value="fast">Quick change</option><option value="full">Full process</option></select><p id="c-lane-hint" class="hint">Automatic follows the project setting. Quick change starts coding immediately and adds full checks if the finished change exceeds the limits. Full process starts with a plan.</p></div></div>
          <div><label for="c-req">Details</label><textarea id="c-req" rows="3" placeholder="What's wrong or wanted, and how you'll know it's right. Paste or drop screenshots here."></textarea></div>
          <details class="adv" id="c-options">
            <summary>Starts after, branch and links</summary>
            <p class="hint">Optional. Wait for other tasks, copy work from a branch, or add websites the agent should look at.</p>
            <div><label id="c-after-label">Starts after</label>
              <details class="multi" id="c-after">
                <summary aria-labelledby="c-after-label c-after-sum" aria-describedby="c-after-hint"><span id="c-after-sum">None</span></summary>
                <div class="multi-list" id="c-after-list" role="group" aria-labelledby="c-after-label"><p class="empty">Loading…</p></div>
              </details>
              <p class="hint" id="c-after-hint">This task waits until the chosen tasks land.</p></div>
            <div><label for="c-from">Start from the work on a branch</label>
              <select id="c-from" aria-describedby="c-from-hint" disabled><option value="">None</option></select>
              <p class="hint" id="c-from-hint">Foreman copies that branch's commits into this task before the agent starts. If they clash, or the branch has merge commits, the task stops and says why.</p>
              <p class="empty" id="c-from-empty" hidden>No other branches in this project.</p></div>
            <div><label for="c-links">Links</label><textarea id="c-links" rows="2"></textarea><p class="hint">One website link or task ID per line, up to 20.</p></div>
          </details>
          <div class="files" id="c-files"></div>
          <p class="hint" id="c-files-hint" hidden>These files will be attached to the task. Press × to remove one.</p>
          <div class="composer-foot">
            <label class="btn attach-button">Attach files<input id="c-file" type="file" multiple hidden></label>
            <span class="actions flush"><button class="primary" id="c-go">Add task</button><button id="c-backlog" aria-describedby="c-backlog-hint">Save to backlog</button></span>
          </div>
          <p class="hint" id="c-backlog-hint">Save to backlog keeps the task without starting it.</p>
          <p class="inline-error" id="c-err" role="alert" hidden></p>
        </form>
        <div id="p-body" class="stack"><p class="empty">Loading…</p></div>
        <div id="p-jira"></div>`;
      this.backlogLimit = 20;
      this.finishedLimit = 5;
      this.finishedBusy = false;
      this.finishedError = null;
      this.tickets = null; this.loadingTickets = false; this.ticketError = null; this.openTicket = null; this.picked = new Set(); this.batchPicks = new Set(); this.batchNext = ""; this.batchError = "";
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
        form.querySelector('label[for="c-title"]').textContent = research ? "Question" : "Title";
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
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const title = document.getElementById("c-title"), req = document.getElementById("c-req"), btn = document.getElementById("c-go");
        if (!title.value.trim() && !req.value.trim()) { err.textContent = "Enter a title or describe the task in Details."; err.hidden = false; req.focus(); return; }
        btn.disabled = true; document.getElementById("c-backlog").disabled = true; btn.textContent = "Adding…"; err.hidden = true;
        try {
          const from = document.getElementById("c-from");
          await api(`/api/projects/${encodeURIComponent(this.p)}/tasks`, { method: "POST", body: { ...(from.value ? { from_branch: from.value } : {}), title: title.value.trim(), request: req.value, lane: researchSelected() ? undefined : form.querySelector("#c-lane").value || undefined, attachments: this.files.map(({ name, base64 }) => ({ name, base64 })), backlog: e.submitter?.id === "c-backlog", after: selectedAfter().map(input => input.value), links: document.getElementById("c-links").value.split("\n"), ...(researchSelected() ? { kind: "research" } : {}) } });
          selectedAfter().forEach(input => { input.checked = false; });
          updateAfter(); after.open = false;
          from.value = ""; title.value = ""; req.value = ""; document.getElementById("c-links").value = ""; this.files = []; showFiles(); title.focus();
          form.querySelector("details.adv").open = false;
          await this.refresh();
        } catch (ex) { err.textContent = ex.message; err.hidden = false; }
        btn.disabled = false; document.getElementById("c-backlog").disabled = false; updateKind();
      });
    },
    async refresh(tasksOnly = false, loadingMore = false) {
      const partial = tasksOnly && this.data;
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
      const { project, tasks } = this.data; remember(tasks);
      const laneSelect = document.getElementById("c-lane");
      laneSelect.querySelector('[value="fast"]').disabled = Boolean(project.fast_lane?.off);
      if (project.fast_lane?.off && laneSelect.value === "fast") laneSelect.value = "";
      patch(document.getElementById("p-name"), esc(project.name)); document.title = project.name + " — Foreman";
      const tool = (href, name, about, count = 0, countWord = "ready") => `<a class="proj tool" href="${href}"><strong>${name}${count ? `<span class="state tone-wait">${count} ${countWord}</span>` : ""}</strong><span class="soft">${about}</span></a>`;
      const ownerItems = (store.overview.waiting || []).filter(item => item.project === this.p);
      patch(document.getElementById("p-tools"), `${ownerItems.length ? `<ul class="rows">${ownerItems.map(item => waitingRow(item, true)).join("")}</ul>` : ""}${store.overview.self_update?.self_project === this.p ? "<p>This is the Foreman you are using</p>" : ""}<div class="grid tools">
        ${project.release ? tool(`/p/${esc(this.p)}/release`, "Release", "Cut a build with everything accepted since the last one", this.data.release_count ?? tasks.filter((t) => !t.kind && t.state === "done" && !t.build && !t.undone && !t.reverts).length) : ""}${tool(`/p/${esc(this.p)}/chat`, "Chat", "Ask about the code or make a small change", unreadFor("project", this.p), "new")}${tool(`/p/${esc(this.p)}/notes`, "Notes", "What this project has learned")}${tool(`/p/${esc(this.p)}/context`, "Context", "Review rules, skills and suggested changes", (store.overview.proposals || []).filter((p) => p.project === this.p).length, "waiting")}${tool(`/p/${esc(this.p)}/graph`, "Graph", "How notes, tasks and files connect")}${tool(`/usage?project=${esc(this.p)}`, "Usage", "Tokens used by this project")}${tool(`/p/${esc(this.p)}/settings`, "Settings", "Checks, try-it buttons, Jira")}</div>`);
      const by = (f) => tasks.filter((t) => !t.declined && f(t)).sort((a, b) => b.updated.localeCompare(a.updated));
      const afterList = document.getElementById("c-after-list");
      const candidates = by((t) => !["done", "cancelled", "declined"].includes(t.state));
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
      const waiting = by((t) => t.state === "inbox" && !t.backlog).sort(priority), finished = by((t) => ["done", "cancelled"].includes(t.state));
      patch(body, `
        ${this.data.local_base ? `<div class="card notice tone-card tone-info" role="status">${esc(this.data.local_base.text)}</div>` : ""}
        ${!project.checks?.length && !["types", "lint", "tests"].some(key => project.gates?.[key]) ? `<p class="hint">This project has no checks, so tasks land without being tested. <a href="/p/${esc(this.p)}/settings#pf-setup-review">Set them up</a></p>` : ""}
        ${needs.length ? section("Needs you", needs.length, needs.map((t) => ticket(t, { where: false, move: true, review: this.ticketReviews?.get(t.id) })).join(""), "section-group") : ""}
        ${section("Working now", working.length || null, working.length ? `<ul class="rows">${steady(working).map((t) => row(t, { where: false, move: true })).join("")}</ul>` : `<p class="empty">Add a task above to see its progress here.</p>`)}
        <section class="card form"><h2>Plan a batch</h2><p class="hint">Tick 2 to 10 backlog items or Jira tickets, or choose how many to take from the top of the backlog. One agent plans them together. Work starts after you approve the batch.</p>
          <label for="batch-next">Next N by priority</label><select id="batch-next"><option value="">Use ticked items</option>${Array.from({ length: 9 }, (_, i) => i + 2).map(n => `<option value="${n}" ${this.batchNext === String(n) ? "selected" : ""}>Next ${n}</option>`).join("")}</select>
          <button id="batch-start" class="primary">Plan these together</button>${this.batchError ? `<p class="inline-error" role="alert">${esc(this.batchError)}</p>` : ""}</section>
        ${section("Backlog", backlog.length, backlog.length ? `<ul class="rows">${backlog.slice(0, this.backlogLimit ?? 20).map((t, i) => `<li data-key="${esc(t.id)}">${!t.kind && (!hasPlan(t) || t.lane === "fast" && !t.started_at) && !reserved.has(t.id) ? `<label class="pick"><input type="checkbox" data-batch-pick="${esc(t.id)}" aria-label="Include ${esc(t.title)} in batch" ${this.batchPicks.has(t.id) ? "checked" : ""}> Include</label>` : ""}<a class="t" href="/t/${esc(t.id)}">${tnum(t.id)}${esc(t.title)}</a><div class="actions"><button class="quiet" data-backlog-move="${i}" data-direction="-1" aria-label="Move ${esc(t.title)} up" ${i === 0 ? "disabled" : ""}>Move up</button><button class="quiet" data-backlog-move="${i}" data-direction="1" aria-label="Move ${esc(t.title)} down" ${i === backlog.length - 1 ? "disabled" : ""}>Move down</button><button class="quiet" data-backlog-start="${esc(t.id)}" ${reserved.has(t.id) ? "disabled" : ""}>${reserved.has(t.id) ? "In a batch" : "Start"}</button></div></li>`).join("")}</ul>${backlog.length > (this.backlogLimit ?? 20) ? '<button class="quiet" type="button" data-more-backlog>Show more backlog tasks</button>' : ""}` : `<p class="empty">Save tasks here to prioritize and start them later.</p>`)}
        ${waiting.length ? section("Waiting to start", waiting.length, recentRows(waiting, (t) => row(t, { where: false, move: true }), "rows", "waiting-more")) : ""}
        ${finished.length ? section("Finished", this.data.finished_count ?? finished.length, `<ul class="rows">${finished.map(t => finishedRow(t, { where: false })).join("")}</ul>${this.data.finished_count > finished.length ? `<button class="quiet" type="button" data-more-finished ${this.finishedBusy ? "disabled" : ""}>${this.finishedBusy ? "Loading finished tasks…" : "Show more finished tasks"}</button>` : ""}${this.finishedError ? `<p class="inline-error" role="alert">${esc(this.finishedError)} Try Show more finished tasks again.</p>` : ""}`) : ""}`);
      const moreFinished = body.querySelector("[data-more-finished]");
      if (moreFinished) moreFinished.onclick = async () => {
        this.finishedBusy = moreFinished.disabled = true;
        moreFinished.textContent = "Loading finished tasks…";
        this.finishedError = null;
        this.finishedLimit = finished.length + 5;
        try { await this.refresh(true, true); }
        finally { this.finishedBusy = false; this.paint(); }
      };
      const moreBacklog = body.querySelector("[data-more-backlog]");
      if (moreBacklog) moreBacklog.onclick = () => { this.backlogLimit = (this.backlogLimit ?? 20) + 20; this.paint(); };
      body.querySelector("#batch-start").onclick = () => this.startBatch(false);
      body.querySelector("#batch-next").onchange = e => { this.batchNext = e.target.value; };
      body.querySelectorAll("[data-batch-pick]").forEach(c => c.onchange = () => { c.checked ? this.batchPicks.add(c.dataset.batchPick) : this.batchPicks.delete(c.dataset.batchPick); });
      body.querySelectorAll("[data-backlog-move], [data-backlog-start]").forEach(button => bind(button, "click", async () => {
        button.disabled = true;
        try {
          if (button.dataset.backlogStart) await api(`/api/tasks/${encodeURIComponent(button.dataset.backlogStart)}`, { method: "PUT", body: { backlog: false } });
          else {
            const order = backlog.map(t => t.id), i = Number(button.dataset.backlogMove), j = i + Number(button.dataset.direction);
            [order[i], order[j]] = [order[j], order[i]];
            await api(`/api/projects/${encodeURIComponent(this.p)}/backlog`, { method: "PUT", body: { order } });
          }
          await this.refresh();
        } catch (error) { this.error = error.message; this.paint(); }
      }));
    },
  },

  task: {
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
          '<p class="hint">These files have no conflict markers left; press Mark resolved and try again</p><button type="button" class="primary" id="mark-resolved">Mark resolved and try again</button>';
      } catch (error) { panel = `<p class="inline-error" role="alert">${esc(error.message)} Return to this page to check again.</p>`; }
      if (this.conflictRequest !== request || this.data?.task !== task || current !== this) return;
      this.conflictPanel = panel;
      this.paint();
    },
    async load({ id }) { this.id = id; this.conflictPanel = ""; this.conflictTask = null; this.jira = null; this.jiraError = null; this.jiraRequest = null; consolePoll = null; this.console = null; this.watchCommand = null; this.watchError = null; this.buildDetails = null; this.buildBusy = false; this.researchPicks = new Set(); this.batchOrder = null; this.batchDrops = new Set(); this.batchError = ""; this.children = []; this.data = null; this.detailTab = null; this.tabError = null; this.project = null; this.tab = null; this.chatView = null; this.diffView = null; this.diffState = null; view.innerHTML = `<div id="task" class="stack"><p class="empty">Loading…</p></div><div id="undo-host"></div><details class="adv card" id="conversation" hidden><summary>Conversation with the agent</summary><div id="chat-host"></div></details><div id="diff-host"></div><div id="task-rest" class="stack"></div>`; await this.refresh(); if (this.data && ["done", "cancelled"].includes(this.data.task.state) && chatFocused()) markSeen("task", id); },
    async refresh(taskOnly = false, tabOnly = false) {
      const tab = ["checks", "history"].includes(this.tab) ? this.tab : "overview";
      const request = this.detailRequest = api(`/api/tasks/${encodeURIComponent(this.id)}?view=${tab}`);
      try {
        const data = await request;
        if (current !== this || this.detailRequest !== request) return;
        this.data = data;
        this.detailTab = tab;
        this.tabError = this.error = null;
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
            if (!t.kind && t.state === "done" && !t.undone && !t.reverts && (!t.build || t.jira_key)) flags.set("release", "1");
            const key = flags.toString();
            if (taskOnly && this.project && this.projectKey === key) return;
            if (flags.size === 1) return;
            try {
              const d = await api(`/api/projects/${encodeURIComponent(t.project)}?${key}`);
              this.project = { ...d.project, build_speed: d.build_speed };
              this.projectKey = key;
              this.nextBuild = d.next_build;
            } catch {}
          })(),
          Promise.all(related.map(async id => {
            try { return (await api(`/api/tasks/${encodeURIComponent(id)}?summary=related`)).task; }
            catch { return null; }
          })).then(children => { this.children = children.filter(Boolean); }),
          rememberDependencies([t], []),
        ]);
      }
      if (this.data?.task && (this.data.task.state === "stuck" && !this.data.task.mismatch || this.data.task.trying?.exit)) {
        try { const d = await api(`/api/tasks/${encodeURIComponent(this.id)}/build`); this.buildDetails = { ...d, search: this.buildDetails?.search || "", ...(this.buildDetails?.actionError ? { actionError: this.buildDetails.actionError } : {}), ...(this.buildDetails?.diagnosis ? { diagnosis: this.buildDetails.diagnosis } : {}) }; } catch {}
      } else this.buildDetails = null;
      if (this.data?.task.kind === "research" && this.data.task.state === "ready" && !this.data.task.research?.seen) {
        try { this.data.task = (await api(`/api/tasks/${encodeURIComponent(this.id)}/seen`, { method: "POST" })).task; } catch {}
      }
      this.paint();
    },
    paint() {
      const root = document.getElementById("task"); if (!root) return;
      if (this.error) return patch(root, `<p class="crumb"><a href="/">Home</a></p><p class="inline-error" role="alert">${esc(this.error)}</p>`);
      if (!this.data) return;
      const keepY = typeof scrollY === "number" ? scrollY : 0; // a repaint must not move a diff the owner is reading
      const { task: t, events, runs } = this.data; remember([t]); document.title = t.id + ": " + t.title + " — Foreman";
      const taskBar = `<div class="page-head pinned task-bar" id="task-bar"><button type="button" class="quiet tnum" data-copy-id="${esc(t.id)}" aria-label="Copy task number ${esc(t.id)}" aria-live="polite" title="${esc(t.id)}">${esc(t.id)}</button><span class="task-bar-title" title="${esc(t.title)}">${esc(t.title)}</span><span class="state ${stateClass(t)}" title="${esc(stateWord(t))}">${esc(stateWord(t))}</span></div>`;
      const categoryControls = this.data.category_info ? `<div class="meta-line task-category"><label for="task-category">Kind of task</label><select id="task-category" ${this.data.category_info.source === "guess" ? 'aria-describedby="category-hint"' : ""} ${["done", "cancelled"].includes(t.state) ? "disabled" : ""}>${Object.entries(this.data.categories || {}).map(([id, label]) => `<option value="${esc(id)}" ${this.data.category_info.category === id ? "selected" : ""}>${esc(label)}</option>`).join("")}</select>${this.data.category_info.source === "guess" ? '<span class="hint" id="category-hint">Guessed from the task. Choose a kind to correct it.</span>' : ""}</div><p id="category-status" role="status"></p>` : "";
      const trialBadge = t.trial_arm ? `<span class="state">Model comparison (${t.trial_arm.arm ? "candidate" : "control"}): ${esc(ruleText(t.trial_arm.rule))}</span>` : "";
      const wireCategory = () => {
        if (!this.data.category_info) return;
        const category = root.querySelector("#task-category");
        if (category) category.onchange = async () => {
          category.disabled = true;
          try {
            await api(`/api/tasks/${encodeURIComponent(t.id)}`, { method: "PUT", body: { category: category.value } });
            await this.refresh();
          } catch (error) {
            category.disabled = false;
            category.value = this.data.category_info.category;
            root.querySelector("#category-status").textContent = error.message;
          }
        };
      };
      const live = LIVE.has(t.state) ? store.activity.get(t.id) : null;
      const stepLabels = { transition: "Status change", assignee: "Assignee", note: "Build note" };
      const historyStart = Math.max(0, events.length - 60);
      const log = events.slice(historyStart).map((e, i) => {
        const steps = ["jira-updated", "jira-error"].includes(e.type) ? Object.entries(e.data?.steps || {}) : [];
        const details = steps.length ? `<details class="adv"><summary>What Foreman changed in Jira</summary>
          <p class="hint">Foreman lists the changes that apply to this finished ticket. Already done means Jira already matched or Foreman recorded success for this build earlier.</p>
          ${steps.map(([name, step]) => `<p><strong>${esc(stepLabels[name] || name)}</strong>, ${step.result === "failed" ? "Failed: " + esc(step.reason) : step.result === "already" ? "Already done, nothing changed" : "Done"}</p>`).join("")}</details>` : "";
        return `<li data-key="${historyStart + i}"><time datetime="${esc(e.t)}">${esc(clock(e.t))}</time>${details ? `<div><span>${esc(e.text)}</span>${details}</div>` : `<span>${esc(e.text)}</span>`}</li>`;
      }).join("") +
        (live ? `<li class="now"><time>now</time><span data-activity="${esc(t.id)}">${esc(live)}</span></li>` : "");
      const total = runs.reduce((a, r) => ({ i: a.i + (r.tokens?.input || 0), c: a.c + (r.tokens?.cached || 0), o: a.o + (r.tokens?.output || 0) }), { i: 0, c: 0, o: 0 });
      const cache = cacheUsage(runs);
      const history = `${section("What happened", null, log ? `<ol class="log">${log}</ol>` : `<p class="empty">Task activity will appear here as work begins.</p>`)}
        ${runs.length ? `<details class="adv" id="usage-detail"><summary>Usage for this task: ${tokens(total.i + total.o)} tokens over ${runs.length} run${runs.length === 1 ? "" : "s"}</summary>
          <ul class="rows"><li><span>Input</span><span>${tokens(cache.input)}</span></li><li><span>Cache read</span><span>${tokens(cache.read)}</span></li><li><span>Cache write</span><span>${tokens(cache.write)}</span></li><li><span>Cache-hit ratio</span><span>${(cache.ratio * 100).toFixed(1)}%</span></li><li><span>Tokens saved</span><span>${tokens(cache.saved)}</span></li>${cache.dollars !== null ? `<li><span>Estimated saving</span><span>≈ $${cache.dollars.toFixed(2)}</span></li>` : ""}</ul>
          <p class="hint">Estimate from list prices using five-minute cache writes; unknown models show tokens only and are excluded from the dollar total. Older runs did not record cache writes.</p>
          <div class="table-wrap"><table><thead><tr><th>Step</th><th>Agent</th><th>Model</th><th>Effort</th><th class="num">In</th><th class="num">Cached</th><th class="num">Cache write</th><th class="num">Out</th></tr></thead>
          <tbody>${runs.map((r) => `<tr><td>${esc(r.step === "critic" ? "Plan check" : r.step)}</td><td>${esc(r.agent)}</td><td>${esc(r.model || "default")}${r.fallback ? `<br><span class="hint">${esc(fallbackText(r.fallback, r))}</span>` : ""}</td><td>${r.effort_requested ? `${esc(r.effort_requested)} (${r.effort_source === "escalation" ? "retry" : r.effort_source === "trial" ? "trial" : r.effort_source === "auto" ? "auto" : "you"})` : "Agent default"}<br>Reported: ${esc(r.effort_reported || "unknown")}${r.effort_reason ? `<br><span class="hint">${esc(r.effort_reason)}</span>` : ""}</td><td class="num">${tokens(r.tokens?.input)}</td><td class="num">${tokens(r.tokens?.cached)}</td><td class="num">${tokens(r.tokens?.written)}</td><td class="num">${tokens(r.tokens?.output)}</td></tr>`).join("")}</tbody></table></div><p class="hint">Requested is what Foreman asked for. Reported is what the agent said it used, or unknown if it didn’t say.</p></details>` : ""}`;
      if (t.kind === "batch") {
        const b = t.batch, ready = t.state === "ready";
        if (ready && !this.batchOrder) this.batchOrder = [...b.order];
        const order = b.approved || this.batchOrder || b.order || b.items;
        const child = id => this.children.find(c => c.id === id);
        const title = id => child(id)?.title || id;
        patch(root, `<div class="page-head">${trail([`/p/${t.project}`, projectName(t.project)])}<h1>${esc(t.title)}</h1>${categoryControls}${trialBadge}</div>${taskBar}
          <section class="card stack"><h2>${esc(stateWord(t))}</h2><p class="hint">${ready ? "Untick items to leave them in the backlog. Move kept items into your preferred order, then approve once." : esc(statusSentence(t))}</p>
          <ol class="stack">${order.map((id, i) => {
            const p = b.plans?.find(p => p.task === id);
            return `<li class="card" data-key="${esc(id)}"><a href="/t/${esc(id)}">${esc(title(id))}</a>, ${esc(child(id) ? stateWord(child(id)) : id)}
              ${p ? `<p>Size: ${esc(p.size)}. Starts after: ${esc(p.after.filter(dep => order.includes(dep) && !(ready && this.batchDrops.has(dep))).map(title).join(", ") || "No other batch item")}</p><details class="adv" id="plan-${esc(id)}"><summary>Plan and files</summary><div class="prose">${md(p.plan)}</div></details>` : ""}
              ${ready ? `<div class="actions"><label class="pick"><input type="checkbox" data-keep-item="${esc(id)}" aria-label="Keep ${esc(title(id))}" ${this.batchDrops.has(id) ? "" : "checked"}> Keep</label>${[-1, 1].map(d => `<button class="quiet" data-move="${i}" data-by="${d}" aria-label="Move ${esc(title(id))} ${d < 0 ? "up" : "down"}" ${!order[i+d] ? "disabled" : ""}>Move ${d < 0 ? "up" : "down"}</button>`).join("")}</div>` : ""}</li>`;
          }).join("")}</ol>
          ${b.notes ? `<details class="adv" id="batch-notes"><summary>Planning notes</summary><div class="prose">${md(b.notes)}</div></details>` : ""}
          ${ready ? '<button class="primary" id="approve-batch">Approve batch</button>' : ""}${actionsHtml(t)}
          ${this.batchError ? `<p class="inline-error" role="alert">${esc(this.batchError)}</p>` : ""}</section>`);
        wireCategory();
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
          try { await api(`/api/tasks/${encodeURIComponent(t.id)}/batch-approve`, { method: "POST", body: { order: order.filter(id => !this.batchDrops.has(id)) } }); this.batchError = ""; await this.refresh(); }
          catch (error) { this.batchError = error.message; this.paint(); }
        });
        return;
      }
      if (t.kind === "research") {
        const r = t.research?.report;
        patch(root, `<div class="page-head">${trail([`/p/${t.project}`, projectName(t.project)])}<h1 class="${t.title.length > 90 ? "long" : ""}">${esc(t.title)}</h1><div class="meta-line"><a class="pchip" style="${pc(t.project)}" href="/p/${esc(t.project)}">${pdot(t.project)}${esc(projectName(t.project))}</a>${t.jira_key ? `<span class="soft">${esc(t.jira_key)}</span>` : ""}</div>${categoryControls}${trialBadge}</div>${taskBar}
          <div class="panel status-panel tone-card ${stateClass(t)}"><span class="state ${stateClass(t)}">${esc(stateWord(t))}</span><p>${esc(statusSentence(t))}</p>${agentNote(t)}${actionsHtml(t)}${backlogControls(t)}</div>

          ${section("Your question and details", null, `<div class="prose"><h3>${esc(t.title)}</h3>${md(t.request) || `<p class="soft">No details were given.</p>`}</div>
          ${taskLinks(t)}${taskEditor(t)}
          ${t.attachments?.length ? `<div class="attachments">${t.attachments.map((a) => /\.(png|jpe?g|gif|webp|avif|svg|ico)$/i.test(a.name) ? imagePreview(a.url, a.name) : `<a href="${esc(a.url)}" target="_blank" rel="noopener noreferrer">${esc(a.name)}</a>`).join("")}</div>` : ""}`)}
          ${r ? `<div class="card prose">${r.flags.map(x => `<p class="inline-error" role="alert">${esc(x)}</p>`).join("")}${md((t.result || "").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").replace(/^## Sources\r?\n[\s\S]*?(?=^## |$(?![\s\S]))/gm, "")).replaceAll('rel="noopener"', 'rel="noopener noreferrer"')}</div>
          <section class="card form"><h2>Sources</h2><ul>${r.findings.flatMap(f => f.sources).map(s => `<li>${s.url && /^https?:\/\//.test(s.url) ? `<a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">${esc(s.title)}</a> — accessed ${esc(s.accessed)}` : `<code>${esc(s.path)}</code>`}</li>`).join("")}</ul></section>
          <section class="card form"><h2>Proposed follow-up tasks</h2>${r.proposals.map((p, i) => `<div class="card"><label class="dv-check"><input type="checkbox" data-research-pick="${i}" ${this.researchPicks?.has(i) ? "checked" : ""}> ${esc(p.title)} (${esc(p.size)}, finding ${p.finding})</label><p>${esc(p.request)}</p></div>`).join("")}<div class="actions"><button class="primary" id="research-create">Create the ticked tasks</button></div><p class="inline-error" id="research-error" role="alert" hidden></p></section>` : ""}
          ${(t.research?.created || []).length ? `<section class="card"><h2>Tasks from this research</h2><ul>${t.research.created.map(id => { const child = this.children?.find(c => c.id === id); return `<li><a href="/t/${esc(id)}">${tnum(id)}${esc(child?.title || "Task")}</a> — ${esc(child ? stateWord(child) : "Loading")}</li>`; }).join("")}</ul></section>` : ""}`);
        wireCategory();
        patch(document.getElementById("task-rest"), history);
        document.getElementById("conversation").hidden = true;
        document.getElementById("diff-host").hidden = true;
        root.querySelectorAll("[data-research-pick]").forEach(c => bind(c, "change", () => { this.researchPicks ||= new Set(); c.checked ? this.researchPicks.add(Number(c.dataset.researchPick)) : this.researchPicks.delete(Number(c.dataset.researchPick)); }));
        bind(document.getElementById("research-create"), "click", async e => {
          const indexes = [...root.querySelectorAll("[data-research-pick]:checked")].map(c => Number(c.dataset.researchPick));
          if (!indexes.length) return;
          e.target.disabled = true;
          try { await api(`/api/tasks/${encodeURIComponent(t.id)}/research-tasks`, { method: "POST", body: { indexes } }); this.researchPicks.clear(); await this.refresh(); }
          catch (error) { const el = document.getElementById("research-error"); el.textContent = error.message; el.hidden = false; e.target.disabled = false; }
        });
        wireTaskEditor(t, () => this.refresh());
        return;
      }
      const latestRetry = events.findLast(e => e.type === "escalated");
      const reviewGate = t.decision?.gate || t.gates?.find(g => g.status === "failed")?.key;
      const activeRounds = ["stuck", "decision"].includes(t.state) && this.data.review_rounds?.[reviewGate];
      const acts = actionsHtml(t, { mayBeFixed: this.buildDetails?.may_be_fixed });
      // One thing at a time: the summary and the action stay on top, everything else is a tab.
      const failing = (t.gates || []).filter((g) => g.status === "failed").length;
      const tabList = [["overview", "Overview"], ["changes", "Changes"], ["checks", "Checks"], ["plan", "Plan"], ["history", "History"]]
        .filter(([k]) => k === "overview" || k === "history" || (k === "changes" && !["inbox", "planning", "plan-ready", "questions", "queued"].includes(t.state)) || (k === "checks" && t.gates?.length) || (k === "plan" && t.plan?.trim()));
      if (!this.tab) this.tab = t.state === "plan-ready" && t.plan?.trim() ? "plan" : "overview";
      const tab = tabList.some(([k]) => k === this.tab) ? this.tab : "overview";
      const screenshots = t.snapshot_update?.files || [];
      const testUpdates = t.test_updates || [];
      const imageUrl = file => `/api/tasks/${encodeURIComponent(t.id)}/snapshot?file=${encodeURIComponent(file)}`;
      const counts = [
        screenshots.length && `${screenshots.length} screenshot${screenshots.length === 1 ? "" : "s"}`,
        testUpdates.length && `${testUpdates.length} test${testUpdates.length === 1 ? "" : "s"}`,
      ].filter(Boolean).join(" and ");
      const updateHint = tab === "overview" && counts && tabList.some(([k]) => k === "changes")
        ? `<p class="hint">This change updated ${counts}. <button type="button" class="quiet" data-tab="changes">Review in Changes</button>${t.state === "ready" ? " before Accept." : ""}</p>` : "";
      const tabBar = `<nav class="tabs" aria-label="Task sections">${tabList.map(([k, name]) => `<button type="button" data-tab="${k}" aria-pressed="${k === tab}">${name}${k === "checks" && failing ? ` <span class="count bad">${failing}</span>` : ""}</button>`).join("")}</nav>`;
      patch(root, `
        <div class="page-head">
          ${trail([`/p/${t.project}`, projectName(t.project)])}
          <h1 class="${t.title.length > 90 ? "long" : ""}">${esc(t.title)}</h1>${t.from_research ? `<p>From research: <a href="/t/${esc(t.from_research)}">${tnum(t.from_research)}${esc(this.data.research_title || "Research")}</a></p>` : ""}<div class="meta-line"><a class="pchip" style="${pc(t.project)}" href="/p/${esc(t.project)}">${pdot(t.project)}${esc(projectName(t.project))}</a>${t.jira_key ? `<span class="soft" aria-live="polite">${esc(t.jira_key)}${this.jira ? ", in Jira: " + esc(this.jira.status) : this.jiraError ? "" : ", checking Jira…"}</span>` : ""}${!t.kind ? `<span class="chip">${t.lane === "fast" ? "Quick change" : "Full process (plan, code and check)"}</span>` : ""}</div>
          ${t.lane_exit ? `<p class="hint">Left the quick lane: ${esc(t.lane_exit)}.</p>` : ""}
          ${t.screenshots_missing ? `<p class="hint">${esc(t.screenshots_missing)} Attach before.png and after.png or choose to approve without them.</p>` : ""}
          ${categoryControls}${trialBadge}
          ${latestRetry ? `<p class="hint">${esc(latestRetry.text)}</p>` : ""}
          ${t.jira_key ? this.jiraError ? `<p class="inline-error" role="alert">Couldn't read the ticket's status from Jira: ${esc(this.jiraError)} Check the Jira connection in Project settings, then reload this page.</p>` : `<p class="hint">This is the ticket's current status in Jira. Foreman reuses it for up to 30 seconds.</p>` : ""}
          ${t.jira_key && t.state === "done" && !t.undone && !t.reverts && !t.jira_pending && this.jira?.done_status && this.jira.status !== this.jira.done_status && events.some(e => e.type === "jira-updated") ? `<p class="hint" role="status">Foreman's configured done status is “${esc(this.jira.done_status)}”, but Jira now shows “${esc(this.jira.status)}”. Open the ticket in Jira to check what changed.</p>` : ""}
        </div>
        ${taskBar}
        <div class="panel status-panel tone-card ${stateClass(t)}"><span class="state ${stateClass(t)}">${esc(stateWord(t))}</span><p>${t.state === "decision" ? `<strong>${esc(statusSentence(t))}</strong>` : t.resolve_files?.length ? esc(statusSentence(t)).replaceAll("\n", "<br>") : this.buildDetails?.may_be_fixed ? esc(this.buildDetails.may_be_fixed.reason) : esc(statusSentence(t))}</p>
          ${t.state === "stuck" && t.worktree ? folderPath(t.worktree) : ""}
          ${t.state === "stuck" && t.resolve_files?.length ? `<div id="conflict-status"${this.conflictPanel ? "" : " data-loading"}>${this.conflictPanel || '<p class="hint">Checking the conflicted files…</p>'}</div>` : ""}
          ${activeRounds?.length ? reviewFindings(activeRounds, reviewGate, t.id, true) : ""}${agentNote(t, this.data.reviews)}${t.state === "plan-ready" && t.after_hint?.length ? `<p class="hint">The request mentions waiting for ${esc(t.after_hint.join(", "))}. Set it as "Starts after"?</p><button type="button" class="quiet" id="wait-for-task">Wait for ${esc(t.after_hint.join(", "))}</button><p id="wait-error" class="inline-error" role="alert"></p>` : ""}${t.mismatch?.handoff ? `<p class="hint">Handed off to ${esc(t.mismatch.project)} as <a href="/t/${esc(t.mismatch.handoff)}">${esc(t.mismatch.handoff)}</a>.</p>` : ""}${updateHint}${acts}${t.state === "queued" && t.overlap ? `<button class="quiet" data-start-anyway aria-describedby="overlap-hint">Start anyway</button><p class="hint" id="overlap-hint">Starting now may cause a merge conflict when both tasks land.</p>` : ""}${backlogControls(t)}</div>
        ${t.state === "stuck" && t.merge_review ? `<details class="adv" id="merge-review" open><summary>Proposed resolution</summary><p class="hint">Each card shows this task's version, the newer work on main, and the proposed result. Highlights show where each part came from. Nothing is merged until you choose.</p><div id="merge-diff-host" data-diff-host></div></details>` : ""}
        ${LIVE.has(t.state) ? `<details class="adv" id="console-detail"${this.console ? "" : " data-loading"}><summary data-keep="console-summary">Watch the agent's commands</summary><p class="hint">Shows commands and file actions from the latest run. While this section is open on screen it stays still so you can read it; close and reopen it to see newer commands.</p><div class="actions"><button class="quiet" data-watch="${esc(t.id)}">Watch in Terminal</button><button class="quiet" data-copy="${esc(this.watchCommand || "")}" ${this.watchCommand ? "" : "disabled"}>Copy the command</button></div><p class="hint">Open a read-only Terminal window to watch live, or paste the copied command into Terminal. Close the window or press Ctrl-C to stop watching.</p>${this.watchError ? `<p class="inline-error" role="alert">${esc(this.watchError)}</p>` : ""}${this.console?.lines.length === 0 ? `<p class="empty">No commands yet. They will appear here once the agent starts working.</p>` : `<div class="prose"><pre class="log" data-log="console"><code>${esc(this.console?.lines.join("\n") ?? "Loading commands…")}</code></pre></div>`}</details>` : ""}
        ${t.state === "done" && !t.undone && !t.reverts && this.project?.release && !t.build && !t.jira_pending ? `<div class="card"><p>Goes out in ${this.nextBuild ? "build " + esc(this.nextBuild) : "the next build"}.${t.jira_key ? ` ${esc(t.jira_key)} is updated in Jira when that release is cut.` : ""} <a href="/p/${esc(t.project)}/release">Open Release</a></p></div>` : t.state === "done" && !t.undone && !t.reverts && t.jira_key ? `<div class="card form">${t.jira_pending ? `<p><strong>Jira update pending.</strong> ${esc(t.jira_pending.reason)}</p>` : ""}<div><label for="jira-build">Build number where ${esc(t.jira_key)} is resolved</label><div class="field-row"><input id="jira-build" class="path" type="text" data-keep="jira-build" value="${esc(t.build || "")}"><button id="jira-sync" data-sync="${esc(t.id)}">${t.jira_pending ? "Try the Jira update again" : "Update the Jira ticket"}</button></div>${this.nextBuild ? `<p><button class="quiet" data-next-build="${esc(this.nextBuild)}">Use the next build, ${esc(this.nextBuild)}</button></p>` : ""}
          <p class="hint">Applies this project's Jira choices: the done status, the assignee, and one internal note with the build number.</p><p class="inline-error" id="jira-sync-err" role="alert" hidden></p></div></div>` : ""}
        ${buildErrorHtml(t, this.buildDetails, this.buildBusy, md)}
        ${tryHtml(t, this.project)}
        ${t.check_steps?.length ? section("How to check it", null, `<div class="prose"><ol>${t.check_steps.map((x) => `<li>${esc(x)}</li>`).join("")}</ol>${t.watch_for?.length ? `<h3>Also watch for</h3><ul>${t.watch_for.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : ""}</div>`) : ""}
        ${t.options?.length ? section("Choose an option", t.options.length, `<div class="stack">${t.options.map((o, i) => `<div class="card"><h3>${esc(o.title)}</h3><p class="soft">${esc(o.size)}</p><div class="prose">${md(o.request)}</div><div class="actions">${o.task ? `Task created: <a href="/t/${esc(o.task)}">${esc(o.task)}</a>` : `<button type="button" data-option-task="${i}">Create a task for this option</button>`}</div></div>`).join("")}</div><p class="inline-error" id="option-error" role="alert" hidden></p>`) : ""}
        ${tabBar}`);
      showUndo(document.getElementById("undo-host"), t);
      wireCategory();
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
          await this.refresh();
        } catch (error) { document.getElementById("wait-error").textContent = error.message; waitButton.disabled = false; }
      };
      root.querySelectorAll("[data-option-task]").forEach(button => bind(button, "click", async () => {
        button.disabled = true;
        const error = document.getElementById("option-error");
        error.hidden = true;
        try { await api(`/api/tasks/${encodeURIComponent(t.id)}/option-task`, { method: "POST", body: { index: Number(button.dataset.optionTask) } }); await this.refresh(); }
        catch (ex) { error.textContent = ex.message; error.hidden = false; button.disabled = false; }
      }));
      updatePinHeight();
      // Conversation with the agent: steer it while it works, or ask about a plan or result.
      const conversation = document.getElementById("conversation");
      conversation.hidden = ["done", "cancelled"].includes(t.state);
      const mountConversation = () => {
        if (conversation.hidden || !conversation.open || this.chatView) return;
        const now = () => this.data.task.state;
        this.chatView = openChat(conversation.querySelector("#chat-host"), { scope: "task", id: t.id, project: t.project, api, md,
          title: () => (LIVE.has(now()) ? "Message the agent" : "Ask the agent"),
          hint: () => (LIVE.has(now()) ? "It gets your message at its next step and keeps working." : ["inbox", "queued"].includes(now()) ? "Your message is saved as a note for when work starts." : "Ask about this plan or result. Nothing changes until you use a button above."),
          onSuggest: (action, text) => { store.drafts.set(t.id, { key: action === "retry" ? "retry-note" : action, text }); this.paint(); scrollTo(0, 0); } });
      };
      conversation.ontoggle = () => { mountConversation(); if (conversation.open) seenOpenChats(); };
      if (location.hash === "#conversation" && !this.chatView) conversation.open = true;
      mountConversation();
      if (conversation.open) this.chatView?.repaint();
      const hasCode = !["inbox", "planning", "plan-ready", "questions", "queued"].includes(t.state);
      const reviews = this.data.reviews ?? [];
      const earlierFindings = reviews.filter(record => {
        if (record.reused_from || !record.findings.length) return false;
        const latest = reviews.findLast(r => r.gate === record.gate);
        const shown = t.gates?.some(g => g.key === record.gate) || record.gate === "report" && ["decision", "done"].includes(t.state);
        return !shown || (latest.reused_from ?? latest.id) !== record.id;
      });
      const pages = {
        overview: () => `${t.result?.trim() ? section("Result", null, t.decision && t.state === "done" ? reportHtml(t.result, t.id) : `<div class="prose">${md(t.result.split(t.check_steps?.length ? /\n(?:How to check it:|Branch: `)/ : /\nBranch: `/)[0])}</div>`) : ""}
          ${section("Request", null, `<div class="prose">${md(t.request) || `<p class="soft">No details were given.</p>`}</div>
          ${taskLinks(t)}${taskEditor(t)}
          ${t.attachments?.length ? `<div class="attachments">${t.attachments.map((a) => /\.(png|jpe?g|gif|webp|avif|svg|ico)$/i.test(a.name) ? imagePreview(a.url, a.name) : `<a href="${esc(a.url)}" target="_blank">${esc(a.name)}</a>`).join("")}</div>` : ""}`)}
          ${t.owner_notes?.trim() ? section("Your notes", null, `<div class="prose">${md(t.owner_notes)}</div>`) : ""}`,
        checks: () => `${section("Checks", null, t.gates?.length ? (`<ul class="rows">${t.gates.map((g) => `<li><span class="t">${esc(g.name)}</span>
          <span class="state tone-${g.status === "passed" ? "good" : g.status === "failed" ? "bad" : g.status === "overridden" ? "wait" : g.status === "running" ? "info" : "quiet"}">${esc({ pending: "Waiting", running: "Running", passed: "Passed", failed: "Failed", skipped: "Not needed", overridden: "Accepted anyway" }[g.status] || g.status)}</span>
          <span class="sub">${esc(g.why || "")} ${(g.detail || "").length > 220 ? `<details id="gate-${esc(g.key)}" class="more"><summary>${esc(g.detail.slice(0, 180))}…</summary>${esc(g.detail)}</details>` : esc(g.detail || "")}${g.log ? gateLogHtml(t.id, g) : ""}</span>${g.tests_ran?.length ? `<details class="adv sub" id="test-files-${esc(g.key)}"><summary>Test files at the gate (${g.tests_ran.length})</summary><ul class="rows">${g.tests_ran.map(file => `<li><code>${esc(file)}</code></li>`).join("")}</ul></details>` : ""}${g.landing_tests ? `<p class="hint">${esc(g.landing_tests)}</p>` : ""}<div class="sub">${gateReviewHtml(g, this.data.reviews)}${activeRounds && reviewGate === g.key ? "" : reviewFindings(this.data.review_rounds?.[g.key], g.key, t.id, false)}</div></li>`).join("")}</ul>`) : `<p class="empty">Checks appear here when the task runs its verification.</p>`)}`,
        plan: () => `${section("Plan", null, t.plan?.trim() ? `<div class="prose">${md(t.plan)}</div>` : `<p class="empty">The plan appears here after Foreman reads the request.</p>`)}`,
        history: () => history + (earlierFindings.length ? `<details class="adv" id="earlier-findings"><summary>Earlier review findings</summary>
          ${earlierFindings.map(r => gateReviewHtml({ key: r.gate, commit: r.commit }, [r])).join("")}</details>` : ""),
        changes: () => `${t.worktree ? `<p class="hint">This task’s code is in this folder.</p>${folderPath(t.worktree)}` : ""}
          ${t.test_weakening?.length ? `<section class="card"><details class="adv" id="test-weakening" open><summary>This change weakens ${t.test_weakening.length} test${t.test_weakening.length === 1 ? "" : "s"}</summary>
          <p class="hint">Foreman spotted test or check changes that could make a failing test pass without fixing the code. The reviewer must explain each one, or the task is blocked until it is fixed.</p>
          <ul class="rows">${t.test_weakening.map(f => `<li><span class="t">${esc(f.kind)}</span><span class="sub">${esc(f.key)}, ${esc(f.file)}<br><code>${esc(f.line)}</code></span></li>`).join("")}</ul></details></section>` : ""}
          ${screenshots.length ? `<section class="card"><details class="adv" id="snapshot-updates" open><summary>Foreman updated ${screenshots.length} screenshot${screenshots.length === 1 ? "" : "s"}</summary>
            <p class="hint">Compare each pair before Accept. Screenshots the plan didn’t mention appear first.</p>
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
      document.querySelectorAll("#task [data-wrong-finding], #task-rest [data-wrong-finding]").forEach(button => {
        button.onclick = async () => {
          button.disabled = true;
          try {
            await api(`/api/tasks/${encodeURIComponent(t.id)}/reviews/${encodeURIComponent(button.dataset.review)}/findings/${encodeURIComponent(button.dataset.wrongFinding)}/wrong`, { method: "POST", body: {} });
            if (this.id === t.id) await this.refresh();
          } catch (error) {
            button.disabled = false;
            button.nextElementSibling.textContent = error.message;
          }
        };
      });
      wireTaskEditor(t, () => this.refresh());
      document.getElementById("diff-host").hidden = tab !== "changes";
      // The diff lives outside the repainted region so comments and scroll survive live updates.
      const review = document.getElementById("merge-review");
      const reviewKey = review && JSON.stringify([t.id, t.merge_review]);
      if (review && (review !== this.review || this.reviewKey !== reviewKey)) {
        let host = review.querySelector("#merge-diff-host");
        if (review === this.review) {
          const fresh = host.cloneNode(false);
          host.replaceWith(fresh);
          host = fresh;
        }
        mountDiff(host, { taskId: t.id + ":merge", api, url: `/api/tasks/${encodeURIComponent(t.id)}/merge-diff` });
      }
      this.review = review;
      this.reviewKey = reviewKey;
      if ((review || this.diffView) && typeof scrollTo === "function" && scrollY !== keepY) scrollTo(0, keepY);
      if (hasCode && tab === "changes" && !this.diffView) { this.diffView = mountDiff(document.getElementById("diff-host"), { taskId: t.id, api }); this.diffState = t.state; }
      else if (tab === "changes" && this.diffView && this.diffState !== t.state) { this.diffState = t.state; this.diffView.reload(); }
    },
  },

  graph: {
    async load({ p }) {
      document.title = "Graph — " + projectName(p);
      view.innerHTML = `<div class="page-head">${trail([`/p/${p}`, projectName(p)])}<h1>Graph</h1><p class="lede">How notes, tasks and files connect.</p></div><div id="graph-host">${loadingLine}</div>`;
      const host = document.getElementById("graph-host");
      const { mountGraph } = await import("./graph.js");
      if (host.isConnected) this.graph = mountGraph(host, { project: p, api, go });
    },
    async refresh() { this.graph?.reload(); },
    unmount() { this.graph?.unmount(); },
  },
  context: {
    async load({ p }) {
      clearTimeout(this.timer);
      this.p = p; this.data = null; this.status = null; this.proposals = []; this.diffs = new Map(); this.picked = new Set(); this.skillTexts = new Map(); this.filePreviews = {}; this.busy = null; this.error = null; this.fetchError = null; this.notice = null;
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
          this.notice = action === "reject" ? "Rejected. This change will not be applied." : proposal.status === "applying" ? "Approved. The file change will merge and push through the usual task landing steps." : proposal.kind === "shared-rules-file" ? "Approved. Shared rules are saved in place; any workspace commit stays local." : "Approved. The shared skill change is saved.";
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
      const waiting = `<p class="hint">Approve to apply a change. Reject to leave it out. Shared rules are saved in place with a local commit when the folder is a git repository. Other repository changes use the usual task landing steps.</p>${bulk}${open.length ? `<div class="stack">${open.map((p) => `<div class="card prose tone-card tone-wait"><h3>${esc(p.title)}</h3><p>${esc(p.why)}</p>${p.evidence?.length ? `<ul>${p.evidence.map(e => `<li>${esc(e)}</li>`).join("")}</ul>` : ""}<p>File: <code>${esc(p.path)}</code></p>${this.companionFiles(p.files, "proposal:" + p.id, `/api/proposals/${encodeURIComponent(p.id)}/files`)}${p.cautions?.length ? `<p><strong>Cautions</strong></p><ul>${p.cautions.map(c => `<li>${esc(c)}</li>`).join("")}</ul>` : ""}<details class="adv" id="proposal-diff-${esc(p.id)}"><summary>Read the proposed edits</summary><p class="hint">Green lines are added, red lines are removed.</p>${p.kind.startsWith("rule-") ? '<p class="hint">This change merges into your current rules when it lands, keeping other approved rules.</p>' : ""}${p.before == null ? '<p class="hint">This file does not exist yet.</p>' : ""}${p.after == null ? `<p class="hint">${p.kind === "skill-promote" ? "Copy this skill to shared skills. Keep the project file." : "Remove this file."}</p>` : ""}<div data-proposal-diff="${esc(p.id)}" data-diff-host></div></details>${p.kind.startsWith("rule-") && rules.claude_warning ? '<p class="hint">Approving also adds the line @AGENTS.md to the end of CLAUDE.md so Claude reads these rules. The rest of CLAUDE.md is kept as it is.</p>' : ""}<div class="actions">${open.length > 1 ? `<label class="pick"><input type="checkbox" data-pick-proposal="${esc(p.id)}" data-keep="pick-${esc(p.id)}" ${this.picked.has(p.id) ? "checked" : ""} ${this.busy ? "disabled" : ""}> Include in “Approve selected”</label>` : ""}<button class="primary" data-context-action="approve" data-id="${esc(p.id)}" ${this.busy ? "disabled" : ""}>Approve</button><button data-context-action="reject" data-id="${esc(p.id)}" ${this.busy ? "disabled" : ""}>Reject</button></div></div>`).join("")}</div>` : `<p class="empty">Suggested changes appear here after a project review; request one below.</p>`}${applying.length ? `<ul class="rows">${applying.map((p) => `<li><strong>${esc(p.title)}</strong><span class="sub">Approved. <a href="/t/${esc(p.task)}">${tnum(p.task)}Follow the file change</a> to see its progress or any problem landing it.</span></li>`).join("")}</ul>` : ""}`;
      const ruleBlock = `<div class="stack"><div class="card prose"><h3>What every run is given</h3><ul class="rows">${receives.map(r => `<li><strong>${esc(r.label)}</strong><span class="sub"><code>${esc(r.path || "Turned off")}</code></span><span class="sub">${esc(r.lines)} lines, about ${Math.round(r.bytes / 4).toLocaleString()} tokens now${r.avg_bytes_30d == null ? "" : `, about ${Math.round(r.avg_bytes_30d / 4).toLocaleString()} tokens per run over the last 30 days`}</span><span class="sub">${esc(r.note)}</span></li>`).join("")}</ul>${receives.every(r => r.avg_bytes_30d == null) ? '<p class="hint">No runs recorded yet. Sizes appear after the next task runs.</p>' : ""}<details class="adv"><summary>See which repository rules are included</summary><ul class="rows">${(this.data.rule_files || []).map(f => `<li><span class="sub"><code>${esc(f.path)}</code></span><span class="sub">${esc(f.note)}</span></li>`).join("")}</ul></details><details class="adv"><summary>Read the Notes index</summary><div class="source-text">${esc(this.data.notesIndex || "No notes are available to agents yet.")}</div></details><p class="hint">Hand-off files are never given to Foreman’s agents and must not be read or followed.</p></div>
        <div class="card prose"><h3>Shared rules</h3>${shared_rules ? `<p><code>${esc(shared_rules.path)}</code></p><p>${esc(shared_rules.lines)} lines. Used by ${shared_rules.projects.map(p => esc(p.name)).join(", ")}.</p>${this.fileEditor("shared", shared_rules.content, "Shared rules")}<p class="hint">Approval writes this file in place and commits only this file in its workspace repository, without pushing; outside git it just saves the file.</p>` : `<p class="hint">No shared rules are loaded. Choose a file or use the detected workspace file in <a href="/p/${esc(this.p)}/settings">Project settings</a>.</p>`}</div>
        <div class="card prose"><h3>Your rules</h3><p class="hint">These are saved in Foreman and included in agents' instructions. Edits save at once, as they do in Project settings.</p>${this.fileEditor("managed", rules.managed, "Your rules")}</div>
        <div class="card prose"><h3>The whole file agents read</h3><p>File: <code>${esc(rules.path)}</code> on the base branch. ${esc(rules.whole_lines)} lines.</p>${rules.over_budget ? `<p class="hint">This file has ${esc(rules.whole_lines)} lines. Aim for 150 or fewer so agents can find the rules that matter.</p>` : ""}${rules.read_error ? `<p class="inline-error">${esc(rules.read_error)}</p>` : ""}${rules.claude_warning ? `<p class="hint">${esc(rules.claude_warning)}</p>` : ""}<p class="hint">Saving an edit creates a proposal under Waiting for you; it lands through the usual task steps after approval. Keep Foreman's managed markers unchanged.</p>${this.fileEditor("whole", rules.whole, "The whole rules file", Boolean(rules.read_error))}</div></div>`;
      const agentList = `<p class="hint">Agent files describe helpers for part of a job. Foreman's current launch settings do not enable delegation; both agents can read the files when relevant.</p>${agents.length ? `<div class="stack">${agents.map(agent => `<div class="card prose"><h3>${esc(agent.name)}</h3><p>${esc(agent.description)}</p><p class="soft"><code>${esc(agent.path)}</code></p><p class="soft">${esc(agent.lines)} lines</p><details id="context-agent-${esc(agent.id)}"><summary>Read or edit this agent</summary><p class="hint">Saving creates a proposal for your approval.</p>${this.fileEditor("agent:" + agent.id, agent.content, agent.name)}</details></div>`).join("")}</div>` : `<p class="empty">No agent files on the base branch.</p>`}`;
      const otherSkills = other_skills.length ? `<div class="card prose"><h3>Other skills agents opened</h3><p class="hint">These are installed on this Mac outside the project (for example in ~/.agents/skills), so Foreman does not manage them. Counts cover the last ${esc(other_runs)} task runs.</p><ul>${other_skills.map((o) => `<li><strong>${esc(o.name)}</strong>: opened in ${esc(o.used)} ${o.used === 1 ? "run" : "runs"}, last on ${esc(date(o.last_used))}</li>`).join("")}</ul></div>` : "";
      const skillList = skills.length ? `<p class="hint">Counts cover the last 100 completed task runs, including task conversations.</p><div class="stack">${skills.map((skill) => `<div class="card prose"><h3>${esc(skill.name)}</h3><p>${esc(skill.description || "No description yet.")}</p><div class="meta-line soft"><span>${skill.scope === "shared" ? "Shared skill" : "Project skill"}</span><span>Opened in ${esc(skill.used)} of the last ${esc(skill.recent_runs)} runs</span>${skill.last_used ? `<span>Last opened ${esc(date(skill.last_used))}</span>` : ""}</div>${skill.history_pending ? `<p class="hint">Reading older run history in the background. Counts may increase shortly.</p>` : !skill.last_used && skill.runs_since_added >= 10 ? `<p class="hint">Agents have not opened this. Its description may not match the work, or it may not be needed.</p>` : ""}${skill.problems.length ? `<p>To make this skill easier for agents to use:</p><ul>${skill.problems.map((problem) => `<li>${esc(problem)}</li>`).join("")}</ul>` : `<p class="hint">No quality problems found.</p>`}<div class="actions"><button role="switch" aria-checked="${skill.enabled}" aria-label="Use ${esc(skill.name)} in this project" data-context-action="enabled" data-id="${esc(skill.name)}" data-enabled="${!skill.enabled}" ${this.busy ? "disabled" : ""}>${skill.enabled ? "On — turn off" : "Off — turn on"}</button></div><details id="context-skill-${esc(skill.name)}" data-skill="${esc(skill.name)}"><summary>Read this skill</summary>${this.fileViewer("skill:" + skill.name, this.skillTexts.get(skill.name) ?? "Loading…", skill.name)}</details></div>`).join("")}</div>` : `<p class="empty">Skills appear here when you add one from a link below or to the project repository.</p>`;
      const table = scorecard.length ? `<div class="table-wrap"><table><thead><tr><th>Week starting</th><th class="num">Finished tasks</th><th class="num">Tokens per task, median</th><th class="num">Retries per task</th><th class="num">Sent back</th><th class="num">Got stuck</th></tr></thead><tbody>${scorecard.map((w) => `<tr><td>${esc(w.week)}</td><td class="num">${esc(w.tasks)}</td><td class="num">${tokens(w.tokens_per_task)}</td><td class="num">${esc(w.retries_per_task.toFixed(1))}</td><td class="num">${Math.round(w.sent_back * 100)}%</td><td class="num">${Math.round(w.stuck * 100)}%</td></tr>`).join("")}</tbody></table></div><p class="hint">Weeks start on Monday in UTC. Each row follows tasks created that week. Tokens and retries use finished tasks. Percentages use all tasks in that week.</p>` : `<p class="empty">The scorecard will appear after this project has tasks.</p>`;
      patch(el, `${this.error || this.fetchError ? `<p class="inline-error" role="alert">${esc(this.error || this.fetchError)}</p>` : ""}${this.notice ? `<p class="ok-line" role="status">${esc(this.notice)}</p>` : ""}${section("Waiting for you", open.length, waiting, "section-group")}${section("Review now", null, review)}${section("Rules agents read", null, ruleBlock)}${section("Agents", agents.length, agentList, "section-group")}${section("Skills", skills.length, skillList + otherSkills, "section-group")}${section("Find skills or agents from a link", null, this.linkBox())}${section("Scorecard", null, table)}`);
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
  },
  search: {
    async load() {
      const q = new URLSearchParams(location.search).get("q")?.trim();
      document.title = "Search knowledge — Foreman";
      view.innerHTML = `<h1>Search knowledge</h1>
        <form class="form" role="search" aria-label="Search all projects" action="/search">
          <label for="knowledge-query">What do you want to find?</label>
          <input type="search" id="knowledge-query" name="q" value="${esc(q)}" required aria-describedby="knowledge-search-hint"${q ? "" : " autofocus"}>
          <p class="hint" id="knowledge-search-hint">Enter words or a quoted phrase to find notes, research, project maps and finished tasks across all projects.</p>
          <button>Search</button>
        </form>
        ${q ? `<h2 class="knowledge-results">Results for “${esc(q)}”</h2>` : ""}<div class="knowledge-results" aria-live="polite">${q ? loadingLine : ""}</div>`;
      if (!q) view.querySelector("#knowledge-query").focus({ preventScroll: true });
      if (q) await showKnowledge(view.querySelector("div.knowledge-results"), q);
    },
    refresh() {},
  },
  notes: {
    async load({ p, file }) {
      this.query = ""; this.tag = ""; this.p = p; this.file = file || null; this.editing = false; this.saved = false;
      view.innerHTML = `<div class="page-head">${trail([`/p/${p}`, projectName(p)])}<h1>Notes</h1>
        <p class="lede">What this project has learned. Agents read these before they start and add to them when they finish.</p></div>
        <form id="knowledge-notes" class="form" role="search" aria-label="Project knowledge">
          <label for="notes-query">Search project knowledge</label><input type="search" id="notes-query" name="q" required aria-describedby="notes-search-hint">
          <p class="hint" id="notes-search-hint">Enter words or a quoted phrase to find notes, research, project map entries and finished tasks in this project.</p><button>Search notes</button>
        </form><div id="notes-results" class="knowledge-results" aria-live="polite"></div>
        <details class="adv card"><summary>Add to knowledge</summary>
        <form class="form" id="source-add"><label>Choose or drop files <input type="file" multiple id="source-files"></label>
        <label>Web addresses, one per line <textarea id="source-urls" rows="3"></textarea></label>
        <p class="hint">Add up to 20 Markdown, text, email or HTML files (.md, .txt, .eml, .html, .htm) and web addresses. Each file can be up to 10 MB and each web page up to 5 MB. Originals stay on this Mac. One subscription agent run receives extracted text to write a summary and tags.</p>
        <button class="primary">Add</button><p role="status" id="source-message"></p></form></details><div id="notes-body"><p class="empty">Loading…</p></div>`;
      document.getElementById("knowledge-notes").onsubmit = e => {
        e.preventDefault();
        showKnowledge(document.getElementById("notes-results"), e.currentTarget.elements.q.value.trim(), p);
      };
      document.title = "Notes — " + projectName(p);
      const form = document.getElementById("source-add"), picker = form.querySelector("input");
      form.ondragover = e => e.preventDefault();
      form.ondrop = e => { e.preventDefault(); picker.files = e.dataTransfer.files; };
      form.onsubmit = async e => {
        e.preventDefault();
        const message = form.querySelector("[role=status]"), button = form.querySelector("button");
        button.disabled = true;
        let added = 0;
        try {
          const urls = form.querySelector("textarea").value.split(/\s+/).filter(Boolean);
          const count = picker.files.length + urls.length;
          if (!count || count > 20) throw new Error("Choose between 1 and 20 files or web addresses.");
          const endpoint = `/api/projects/${encodeURIComponent(p)}/sources`;
          // Submit files individually to stay within the server's JSON request limit.
          for (const file of [...picker.files]) {
            if (file.size > 10 * 1024 * 1024) throw new Error("Choose a file of 10 MB or smaller.");
            message.textContent = "Adding " + file.name + "…";
            const base64 = await new Promise((ok, fail) => {
              const reader = new FileReader(); reader.onload = () => ok(reader.result.split(",")[1]);
              reader.onerror = () => fail(new Error("Choose the file again.")); reader.readAsDataURL(file);
            });
            await api(endpoint, { method: "POST", body: { files: [{ name: file.name, base64 }] } }); added++;
            const remaining = new DataTransfer();
            for (const f of [...picker.files].slice(1)) remaining.items.add(f);
            picker.files = remaining.files;
          }
          if (urls.length) { await api(endpoint, { method: "POST", body: { urls } }); added += urls.length; }
          form.reset(); message.textContent = `Added ${added} to Sources.`;
        } catch (error) { message.textContent = (added ? `Added ${added}. ` : "") + error.message; }
        finally { button.disabled = false; if (form.isConnected) await this.refresh(); }
      };
      await this.refresh();
    },
    async refresh() {
      if (this.editing || document.getElementById("source-rename")?.open || document.activeElement?.matches("#source-search, #source-tag")) return; // never pull the page out from under an edit
      try { this.list = (await api(`/api/notes/${encodeURIComponent(this.p)}`)).notes; this.error = null; } catch (e) { this.error = e.message; }
      this.paint();
      clearTimeout(this.summaryTimer);
      if (this.list?.some(n => n.source?.summary === "pending")) {
        this.summaryTimer = pollWhenVisible(() => { if (current === this) this.refresh(); }, 3000);
      }
    },
    paint() {
      const body = document.getElementById("notes-body"); if (!body) return;
      if (this.error) return patch(body, `<p class="inline-error" role="alert">${esc(this.error)}</p>`);
      const list = this.list || [];
      const cur = list.find((n) => n.file === this.file) || (this.file ? null : list[0]);
      const href = (f) => `/p/${esc(this.p)}/notes/${encodeURIComponent(f)}`;
      const side = `<nav class="card note-nav" aria-label="Notes"><h2>Project notes</h2>${[["", ""], ["research/", "Research"], ["map/", "Project map"]].map(([prefix, heading]) => {
        const notes = list.filter(n => prefix ? n.file.startsWith(prefix) : !n.file.includes("/"));
        return (heading && notes.length ? `<h2>${heading}</h2>` : "") + notes.map(n => `<a href="${href(n.file)}" ${cur && n.file === cur.file ? 'aria-current="true"' : ""}>${esc(n.file.slice(prefix.length).replace(/\.md$/, ""))}</a>`).join("");
      }).join("")}
        <h2>Sources</h2><label>Search sources <input id="source-search" type="search" value="${esc(this.query)}"></label>
        <label>Filter by tag <select id="source-tag"><option value="">All tags</option>${[...new Set(list.flatMap(n => n.source?.tags || []))].sort().map(t => `<option ${t === this.tag ? "selected" : ""}>${esc(t)}</option>`).join("")}</select></label>
        <div id="source-list" class="stack"></div>
        <form id="new-note" class="form inset-top"><label for="nn">New note</label><input id="nn" type="text" placeholder="Name" required><button>Create</button></form></nav>`;
      let main;
      if (!cur) main = `<p class="empty">${list.length ? "That note doesn't exist; choose a note or create one." : "No notes yet. Create the first one, or let a finished task write it."}</p>`;
      else if (this.editing) main = `<div class="card editor"><h2>${esc(cur.source?.title || cur.file.replace(/\.md$/, ""))}</h2><label for="note-text" class="soft">${cur.source ? "Extracted text" : "Markdown"}</label><textarea id="note-text">${esc(this.draft ?? cur.content)}</textarea>
        <div class="actions"><button class="primary" id="note-save">Save note</button><button class="quiet" id="note-cancel">Discard changes</button></div><p class="inline-error" id="note-err" role="alert" hidden></p></div>`;
      else if (cur.source) {
        const h = cur.source, endpoint = `/api/projects/${encodeURIComponent(this.p)}/sources/${encodeURIComponent(cur.file.slice(8, -3))}`;
        main = `<section class="card editor"><h2>${esc(h.title)}</h2>
          <p>${h.url ? `<a href="${esc(h.url)}" target="_blank" rel="noreferrer">Open web page</a> <span class="soft">(fetched ${esc(when(h.fetched))})</span>` : `Added ${esc(when(h.added))}`}<br><a href="${endpoint}/original" download>Download ${esc(h.original)}</a></p>
          <p role="status">${h.summary === "done" ? esc(h.description) : h.summary === "pending" ? "Writing summary and tags…" : esc(h.error)}</p>
          ${h.tags.length ? `<p>Tags: ${esc(h.tags.join(", "))}</p>` : ""}
          <details class="adv" id="source-text"><summary>Read extracted text</summary><div class="source-text">${esc(cur.content)}</div></details>
          <label><input id="source-agents" type="checkbox" ${h.agents ? "checked" : ""}> Use for agents</label><p class="hint">Include this reference in the Notes index for future agent runs.</p>
          <details class="adv" id="source-rename"><summary>Rename</summary><form class="form"><label>Source title <input required maxlength="200" value="${esc(h.title)}"></label><button>Save title</button></form></details>
          <div class="actions"><button id="note-edit">Edit note</button>${h.url ? '<button data-source="refresh">Refresh page</button>' : ""}${h.summary === "error" ? '<button data-source="summarise">Summarise again</button>' : ""}<button data-source="delete">Delete source</button></div>
          <p class="inline-error" role="alert" id="source-error"></p></section>`;
      }
      else main = `<div class="card editor"><div class="composer-foot"><h2>${esc(cur.source?.title || cur.file.replace(/\.md$/, ""))}</h2><span>${this.saved ? `<span class="saved" role="status">Saved</span> ` : `<span class="soft">Updated ${esc(when(cur.updated))}</span> `}<button id="note-edit">Edit note</button></span></div><div class="prose">${md(cur.content) || `<p class="soft">Edit this note to add what the project should remember.</p>`}</div></div>`;
      const reading = body.querySelector("#source-text")?.open;
      body.innerHTML = `<div class="notes">${side}<div>${main}</div></div>`;
      if (reading && body.querySelector("#source-text")) body.querySelector("#source-text").open = true;
      const filter = () => {
        const sources = list.filter(n => n.source && (!this.tag || n.source.tags.includes(this.tag)) && [n.source.title, n.source.description, n.content].some(s => s.toLowerCase().includes(this.query.toLowerCase())));
        body.querySelector("#source-list").innerHTML = sources.map(n => `<a href="${href(n.file)}" ${n === cur ? 'aria-current="true"' : ""}>${esc(n.source.title)}</a>`).join("") || `<p class="empty">${list.some(n => n.source) ? "No matches. Change the search or tag." : "Open Add to knowledge to save your first source."}</p>`;
      };
      filter();
      for (const control of body.querySelectorAll("#source-search, #source-tag")) control.onblur = () => {
        if (list.some(n => n.source?.summary === "pending")) {
          clearTimeout(this.summaryTimer);
          this.summaryTimer = pollWhenVisible(() => { if (current === this) this.refresh(); }, 3000);
        }
      };
      body.querySelector("#source-search").oninput = e => { this.query = e.target.value; filter(); };
      body.querySelector("#source-tag").onchange = e => { this.tag = e.target.value; filter(); };
      if (cur?.source && !this.editing) {
        const endpoint = `/api/projects/${encodeURIComponent(this.p)}/sources/${encodeURIComponent(cur.file.slice(8, -3))}`;
        const act = async (action, input, control) => {
          control.disabled = true;
          try {
            await api(endpoint + (["refresh", "summarise"].includes(action) ? "/" + action : ""), { method: action === "delete" ? "DELETE" : action === "update" ? "PATCH" : "POST", body: input });
            if (action === "delete") return go(`/p/${this.p}/notes`);
            body.querySelector("#source-rename").open = false; await this.refresh();
          } catch (err) {
            body.querySelector("#source-error").textContent = err.message;
            if (control.type === "checkbox") control.checked = cur.source.agents;
          } finally { control.disabled = false; }
        };
        body.querySelector("#source-agents").onchange = e => act("update", { agents: e.target.checked }, e.target);
        body.querySelector("#source-rename form").onsubmit = e => { e.preventDefault(); act("update", { title: e.target.querySelector("input").value }, e.submitter); };
        for (const button of body.querySelectorAll("[data-source]")) button.onclick = () => {
          const action = button.dataset.source;
          if (action !== "delete" || confirm("Delete this source note and its saved original?")) act(action, {}, button);
        };
      }
      document.getElementById("new-note").addEventListener("submit", async (e) => {
        e.preventDefault(); const name = document.getElementById("nn").value.trim().replace(/[^\w .-]+/g, "").replace(/\s+/g, "-").toLowerCase(); if (!name) return;
        const file = name.endsWith(".md") ? name : name + ".md";
        try { await api(`/api/notes/${encodeURIComponent(this.p)}/${encodeURIComponent(file)}`, { method: "PUT", body: { content: `# ${name.replace(/-/g, " ")}\n` } }); go(`/p/${this.p}/notes/${encodeURIComponent(file)}`); } catch (ex) { this.error = ex.message; this.paint(); }
      });
      document.getElementById("note-edit")?.addEventListener("click", () => { this.editing = true; this.saved = false; this.draft = cur.content; this.paint(); document.getElementById("note-text").focus(); });
      document.getElementById("note-text")?.addEventListener("input", (e) => { this.draft = e.target.value; });
      document.getElementById("note-cancel")?.addEventListener("click", () => { this.editing = false; this.draft = null; this.paint(); });
      document.getElementById("note-save")?.addEventListener("click", async (e) => {
        e.target.disabled = true; e.target.textContent = "Saving…";
        try { await api(`/api/notes/${encodeURIComponent(this.p)}/${encodeURIComponent(cur.file)}`, { method: "PUT", body: { content: this.draft } }); this.editing = false; this.draft = null; this.saved = true; await this.refresh(); }
        catch (ex) { const er = document.getElementById("note-err"); er.textContent = ex.message; er.hidden = false; e.target.disabled = false; e.target.textContent = "Save note"; }
      });
    },
  },

  usage: {
    async load(params) {
      this.module = (await import("./page-usage.js")).usage;
      if (current === this) await this.module.load.call(this, params);
    },
    async refresh() { if (this.module && document.getElementById("usage-body")) await this.module.refresh.call(this); },
    paint() { this.module?.paint.call(this); },
  },

  projectNew: {
    async load() {
      document.title = "Add a project — Foreman"; this.check = null;
      view.innerHTML = `<div class="page-head">${trail()}<h1>Add a project</h1>
        <p class="lede">Point Foreman at a folder on this Mac that is a git repository. It works in its own copies and never touches your checkout.</p></div>
        <form class="form project-form" id="pf" autocomplete="off">
          <div class="card form"><h2>Project folder</h2><div><label for="pf-path">Folder</label><div class="field-row"><input class="path" id="pf-path" type="text" placeholder="~/Development/my-app" required><button type="button" id="pf-pick">Choose a folder…</button><button type="button" id="pf-check">Check folder</button></div>
            <p class="hint" id="pf-check-msg">Drop a folder here, choose one, or make a new one with the chooser's New Folder button. Foreman reads it to suggest the settings below.</p><div id="pf-init"></div></div></div>
          <div id="pf-rest"></div>
        </form>`;
      const run = async () => {
        const msg = document.getElementById("pf-check-msg"), btn = document.getElementById("pf-check");
        btn.disabled = true; btn.textContent = "Checking…";
        try {
          const r = await api("/api/repo-check", { method: "POST", body: { path: document.getElementById("pf-path").value.trim() } });
          const init = document.getElementById("pf-init"); init.innerHTML = "";
          if (!r.ok) {
            msg.className = "inline-error"; msg.textContent = r.error; this.check = null;
            if (/not a git repository/.test(r.error)) {
              init.innerHTML = `<div class="actions"><button type="button" id="pf-init-go">Start a git repository in this folder</button></div><p class="hint">Runs git init there and makes a first commit of whatever the folder holds, so Foreman has something to branch from.</p>`;
              document.getElementById("pf-init-go").onclick = async (ev) => {
                ev.target.disabled = true; ev.target.textContent = "Starting…";
                try { await api("/api/repo-init", { method: "POST", body: { path: document.getElementById("pf-path").value.trim() } }); run(); }
                catch (ex) { msg.textContent = ex.message; ev.target.disabled = false; ev.target.textContent = "Start a git repository in this folder"; }
              };
            }
          }
          else { this.check = r; msg.className = "ok-line"; msg.textContent = "Found a git repository" + (r.subdir ? `, project folder ${r.subdir}` : "") + "."; }
        } catch (e) { msg.className = "inline-error"; msg.textContent = e.message; this.check = null; }
        btn.disabled = false; btn.textContent = "Check folder";
        document.getElementById("pf-rest").innerHTML = this.check ? `<section class="card form" id="pf-found"></section>` + projectFields(setupProject(this.check), this.check.branches) + `<div class="card save-card"><div class="actions flush"><button class="primary" id="pf-save">Add project</button></div><p class="inline-error" id="pf-err" role="alert" hidden></p></div>` : "";
        if (this.check) mountSetup(document.getElementById("pf-found"), { api, folder: () => this.check.repo + (this.check.subdir ? "/" + this.check.subdir : ""), initial: this.check.suggestion, adding: true });
      };
      document.getElementById("pf-check").addEventListener("click", run);
      // Arriving from a dropped folder: use it if Foreman found exactly one, otherwise offer the candidates.
      let dropped = null; try { dropped = JSON.parse(sessionStorage.getItem("foreman-dropped-folder") || "null"); sessionStorage.removeItem("foreman-dropped-folder"); } catch {}
      if (dropped) {
        const msg = document.getElementById("pf-check-msg"), init = document.getElementById("pf-init"), input = document.getElementById("pf-path");
        if (dropped.matches.length === 1) { input.value = dropped.matches[0]; run(); }
        else if (dropped.matches.length) {
          msg.textContent = `Foreman found ${dropped.matches.length} folders called ${dropped.name}. Which one did you drop?`;
          init.innerHTML = `<div class="actions" style="flex-direction:column;align-items:flex-start">${dropped.matches.map((m) => `<button type="button" class="quiet" data-folder-choice="${esc(m)}"><code class="file">${esc(m)}</code></button>`).join("")}</div>`;
          init.insertAdjacentHTML("beforeend", '<p class="hint">If none of these is right, use Choose a folder or type the path.</p>');
          init.querySelectorAll("[data-folder-choice]").forEach((b) => b.addEventListener("click", () => { input.value = b.dataset.folderChoice; run(); }));
        } else { msg.className = "inline-error"; msg.textContent = `Foreman couldn't find a folder called ${dropped.name} under your home folder. Use Choose a folder, or type its path.`; }
      }
      document.getElementById("pf-pick").addEventListener("click", async (e) => {
        const b = e.target, msg = document.getElementById("pf-check-msg"); b.disabled = true; b.textContent = "Waiting for you to choose…";
        try { const r = await api("/api/pick-folder", { method: "POST" }); if (r.path) { document.getElementById("pf-path").value = r.path; run(); } }
        catch (ex) { msg.className = "inline-error"; msg.textContent = ex.message; }
        b.disabled = false; b.textContent = "Choose a folder…";
      });
      document.getElementById("pf").addEventListener("submit", async (e) => {
        e.preventDefault(); if (!this.check) return run();
        const btn = document.getElementById("pf-save"), err = document.getElementById("pf-err"); btn.disabled = true; btn.textContent = "Adding…"; err.hidden = true;
        try { const { project } = await api("/api/projects", { method: "POST", body: { ...readProjectFields(this.check.suggestion.prepare), repo: this.check.repo, subdir: this.check.subdir || "" } }); await loadOverview(); go(`/p/${project.id}`); }
        catch (ex) { err.textContent = ex.message; err.hidden = false; btn.disabled = false; btn.textContent = "Add project"; }
      });
    },
    async refresh() {}, paint() {},
  },

  projectEdit: {
    async load({ p }) {
      this.p = p; document.title = "Project settings — Foreman";
      view.innerHTML = `<div class="page-head">${trail([`/p/${p}`, projectName(p)])}<h1>Project settings</h1></div><div id="pe" class="stack"><p class="empty">Loading…</p></div>`;
      let project; try { const data = await api(`/api/projects/${encodeURIComponent(p)}?view=settings`); project = { ...data.project, share_access: data.share_access, shared_rules_default: data.shared_rules_default }; } catch (e) { document.getElementById("pe").innerHTML = `<p class="inline-error" role="alert">${esc(e.message)}</p>`; return; }
      document.getElementById("pe").innerHTML = `<form class="form project-form" id="pf" autocomplete="off">
        <div class="card form"><h2>Project folder</h2><div class="prose actions flush">${folderPath(project.repo + (project.subdir ? "/" + project.subdir : ""))}<button type="button" class="quiet" data-open-folder="${esc(p)}" data-folder="project">Open in Finder</button></div><p class="hint">Open in Finder shows this folder on this Mac.</p></div>
        <section class="card form" id="pf-setup-review"></section>
        ${projectFields(project)}
        <section class="card form"><h2>Project map</h2><label><input id="pf-map" type="checkbox" ${(project.project_map ?? ["ibird-react", "db"].includes(p)) ? "checked" : ""}> Keep a project map</label><div id="project-map"></div></section>
        <div class="card save-card"><div class="actions flush"><button class="primary" id="pf-save">Save project settings</button><span class="ok-line" id="pf-ok" role="status"></span></div><p class="hint">Saves everything above. Models are saved separately below.</p><p class="inline-error" id="pf-err" role="alert" hidden></p></div></form><section id="project-tuning" class="stack"><p class="empty">Loading models…</p></section><section id="kind-models" class="card form"></section>`;
      const mapPanel = document.getElementById("project-map"), mapUrl = `/api/projects/${encodeURIComponent(p)}/map`;
      let enabled = document.getElementById("pf-map").checked;
      this.mapRefresh = async () => {
        try {
          const state = await api(mapUrl);
          const titles = { layout: "Layout", assets: "Assets", database: "Database", "how-to-work": "How to work here", native: "Native dependencies" };
          const draft = state.status === "review" && state.finished ? `data-finished="${esc(state.finished)}"` : "";
          patch(mapPanel, `<button type="button" data-map="" ${draft} ${!enabled || state.status === "running" ? "disabled" : ""}>${state.status === "running" ? "Mapping…" : "Map this project"}</button>
            <p class="hint">${!enabled ? "Tick Keep a project map and save to turn mapping on."
              : state.status === "running" ? "Mapping is running in the background. You can leave this page. Come back here to review the map when it finishes."
              : state.status === "review" ? "Open each section below to read it, then choose Use this map so agents can use it."
              : "Map this project has an agent describe the project's layout, assets, database and how to work in it. It runs in the background, so you can leave this page and come back."}</p>
            ${state.error ? `<p class="inline-error" role="alert">${esc(state.error)}</p>` : ""}
            ${Object.entries(state.notes || {}).map(([key, note]) => `<p>${esc(titles[key])}${note.refreshed ? `, ${esc(when(note.refreshed))}, <code>${esc(note.commit.slice(0, 9))}</code>` : ""}${note.error ? ` <span class="inline-error">${esc(note.error)}</span>` : ""}</p>`).join("")}
            ${Object.entries(state.drafts || {}).map(([key, body]) => `<details class="adv" id="map-draft-${esc(key)}"><summary>${esc(titles[key])}</summary><div class="prose">${md(body)}</div></details>`).join("")}
            ${state.status === "review" && enabled ? `<button type="button" class="primary" data-map="/approve" ${draft}>Use this map</button>` : ""}`);
        } catch (e) { patch(mapPanel, `<p class="inline-error" role="alert">${esc(e.message)} Reload the page to try again.</p>`); }
      };
      mapPanel.onclick = async e => {
        const button = e.target.closest("button[data-map]"); if (!button) return;
        button.disabled = true;
        try { await api(mapUrl + button.dataset.map, { method: "POST", body: { draft_finished: button.dataset.finished } }); await this.mapRefresh(); }
        catch (err) { button.disabled = false; mapPanel.append(err.message); }
      };
      void this.mapRefresh();
      mountSetup(document.getElementById("pf-setup-review"), { api, folder: project.repo + (project.subdir ? "/" + project.subdir : ""), project: p });
      if (["#pf-setup-review", "#project-map"].includes(location.hash)) document.getElementById(location.hash.slice(1)).scrollIntoView();
      this.tuningRefresh = null; void mountProjectTuning(project).then((refresh) => { if (this.p === p) this.tuningRefresh = refresh; });
      paintJiraOptions(p, project.jira); paintJiraPicker(p); wireRuleHelp(p); await paintProjectConnections(p);
      document.getElementById("pf").addEventListener("submit", async (e) => {
        e.preventDefault(); const btn = document.getElementById("pf-save"), err = document.getElementById("pf-err"), ok = document.getElementById("pf-ok"); btn.disabled = true; btn.textContent = "Saving…"; err.hidden = true; ok.textContent = "";
        try { await api(`/api/projects/${encodeURIComponent(p)}`, { method: "PUT", body: { ...readProjectFields(project.prepare), project_map: document.getElementById("pf-map").checked } }); enabled = document.getElementById("pf-map").checked; await this.mapRefresh(); await loadOverview(); ok.textContent = "Saved"; }
        catch (ex) { err.textContent = ex.message; err.hidden = false; }
        btn.disabled = false; btn.textContent = "Save project settings";
      });
    },
    async refresh() { await paintProjectConnections(this.p); await this.mapRefresh?.(); await this.tuningRefresh?.(); }, paint() {},
  },

  settings: {
    async load() {
      document.title = "Settings — Foreman";
      view.innerHTML = `<div class="page-head"><h1>Settings</h1></div>
        <section class="card form"><h2>Appearance</h2><div>${themeControl()}<p class="hint">System follows your Mac’s theme. Changes save immediately.</p></div></section>
        ${replySettings()}
        <div id="set" class="stack"><p class="empty">Loading…</p></div><section id="kind-models" class="card form"></section>`;
      await this.fetch();
      if (current !== this) return;
      const host = document.getElementById("kind-models");
      const { mountKindModels } = await import("./page-models.js");
      if (!host.isConnected) return;
      this.refreshKinds = await mountKindModels(host);
      if (["#health", "#providers"].includes(location.hash)) document.getElementById(location.hash.slice(1))?.scrollIntoView();
    },
    async fetch() {
      // Model lists come from the providers when Foreman can read them; the built-in list is the fallback.
      try { const m = await api("/api/models"); this.models = m; for (const a of ["claude", "codex"]) if (m.agents?.[a]?.some((model) => model.id)) MODELS[a] = m.agents[a]; } catch {}
      try { [this.data, this.providerInfo, this.machine] = await Promise.all([api("/api/settings"), api("/api/providers"), api("/api/machine").catch(() => null)]); this.error = null; } catch (e) { this.error = e.message; }
      this.paint();
    },
    async refresh() {},
    paint() {
      const el = document.getElementById("set"); if (!el) return;
      if (this.error) { patch(el, `<p class="inline-error" role="alert">${esc(this.error)}</p>`); return; }
      const d = this.data, mr = d.model_rules || {};
      patch(el, `
        <section><form class="card form" id="morning-summary"><h2>Morning summary</h2>
          <div><label for="morning-time">Local time</label><select id="morning-time" class="short-field">${timeOptions(d.morning_summary ?? "08:00")}</select><p class="hint">Finished tasks, decisions waiting for you, stuck tasks, builds cut and tokens used go to each paired project's Telegram chat. Uses this Mac's local time. Choose Off to stop it. Jira and Telegram are set up per project, in Project settings.</p></div>
          <div class="actions"><button class="primary" id="morning-save">Save time</button><button type="button" id="morning-send">Send it now</button><span id="morning-ok" role="status"></span></div><p class="inline-error" id="morning-err" role="alert" hidden></p></form></section>
        <div id="machine-card">${machineSettings(this.machine, d)}</div>
        <section class="card form" id="providers"><h2>AI providers</h2>
          <p class="hint">Choose which providers Foreman can use for new steps.</p>
          <p class="hint" id="provider-limit-hint">At the limit, Foreman switches providers for eligible steps. Leave a field blank to turn its limit off.</p>
          <div id="provider-rows">${providerRows(this.providerInfo, d.ceilings)}</div>
          ${this.models ? `<p class="hint">Model lists checked ${esc(when(this.models.checked))}${this.models.stale ? " (couldn't reach a CLI; showing the last list)" : ""}. <button type="button" class="quiet" id="models-refresh">Check for new models</button></p>` : ""}
          ${cliUpdatesCard(d.cli_updates, el.querySelector("#cli-updates")?.open)}
        </section>
        <section><form class="card form" id="work"><h2>How work runs</h2>
          <p class="hint">These are the defaults for every project. A project's own settings override them.</p>
          <div><label for="terminal-app">Terminal app</label><select id="terminal-app" aria-describedby="terminal-app-hint">${(d.terminal_apps ?? ["Terminal"]).map(app => `<option ${app === d.terminal_app ? "selected" : ""}>${esc(app)}</option>`).join("")}</select><p class="hint" id="terminal-app-hint">Open in Terminal on a task page opens this app in the task's folder. Pick the one installed on this Mac.</p></div>
          ${MODEL_STEPS.map((step) => modelRuleFields(step, step, mr[step])).join("")}
          <div id="global-routing">${routingRows(this.providerInfo)}</div>
          <details class="adv" id="map-draft-limits"><summary>When a map draft is out of date</summary><div class="form">
            <label>Commits behind the base<select id="map-stale-commits">${numberOptions([20, 50, 100, 200], d.map_stale_commits ?? 50)}</select></label>
            <label>Days behind the base<select id="map-stale-days">${numberOptions([7, 14, 30], d.map_stale_days ?? 14)}</select></label>
            <p class="hint">If the base has moved beyond either limit since the draft’s source commit, the project page offers Refresh and review. Save work settings to apply these limits.</p>
          </div></details>
          <details class="adv" id="global-small-models"><summary>Small tasks</summary><div class="form">${MODEL_STEPS.map((step) => modelRuleFields(`small-${step}`, step, d.model_rules_small?.[step], mr[step])).join("")}</div></details>
          <details class="adv"><summary>When a task keeps failing</summary><div class="form">
            <label><input id="retry-on" type="checkbox" ${d.escalation?.off ? "" : "checked"}> Raise coding effort or switch models on retry</label>
            <p class="hint">After a fix fails its check again, or you retry a task stuck twice for the same reason, Foreman moves up one setting. Turn this off to keep using the project's coding rule.</p>
            ${["codex", "claude"].map(agent => `<label>Strongest retry model for ${esc(agent)}<select id="retry-limit-${agent}"><option value="">Default (${esc(d.default_escalation_ceiling?.[agent] || "")})</option>${d.escalation?.ceiling?.[agent] && !d.retry_models?.[agent]?.includes(d.escalation.ceiling[agent]) ? `<option selected disabled value="${esc(d.escalation.ceiling[agent])}">Saved limit unavailable — choose another</option>` : ""}${(this.models?.agents?.[agent] || []).filter(m => d.retry_models?.[agent]?.includes(m.id)).map(m => `<option value="${esc(m.id)}" ${m.id === d.escalation?.ceiling?.[agent] ? "selected" : ""}>${esc(m.name)}</option>`).join("")}</select></label>`).join("")}
            <p class="hint">Choose the highest model each agent may use on retry. Save work settings to update the list below.</p>
            <h3>Default coding ladder</h3><p class="hint">These settings use the global coding rule for a medium task. Project rules and task effort can change the starting point. With agent-default effort, the first increase requests high effort.</p>
            ${d.coding_ladder?.length ? `<ol>${d.coding_ladder.map(r => `<li>${esc(modelLabel(r))}, ${esc(r.effort)} effort</li>`).join("")}</ol>` : '<p class="empty">No retry settings are available. Check for new models and choose a reported coding model.</p>'}
          </div></details>
          ${(d.model_warnings || []).map((w) => `<p class="inline-error">${esc(w)}</p>`).join("")}
          <div class="actions"><button class="primary" id="work-save">Save work settings</button><span class="ok-line" id="work-ok" role="status"></span></div><p class="inline-error" id="work-err" role="alert" hidden></p></form></section>
        <section class="card form"><h2>Foreman updates</h2><div class="actions flush"><label><input type="checkbox" id="self-update-auto" ${d.self_update_auto !== false ? "checked" : ""}> Update Foreman automatically after its tasks land (saves immediately)</label><button type="button" data-self-update="check">Check for updates now</button></div></section>
        ${selfUpdateCard(d.self_update)}
        ${healthCard(d.health)}
        <section class="card form"><h2>Start when you log in</h2><div class="form">${d.login_item
          ? `<p>${d.login_item.active ? "<strong>On.</strong> Foreman starts by itself when you log in to this Mac." : d.login_item.installed ? "Set up, but not running under the login item yet." : "<strong>Off.</strong> Foreman only runs while you start it yourself."}</p>
             <div class="actions flush"><button class="${d.login_item.active ? "" : "primary"}" id="login-toggle" data-on="${d.login_item.active ? "0" : "1"}">${d.login_item.active ? "Turn off" : "Turn on"}</button></div>
             <p class="hint">${d.login_item.active ? "Turning it off stops Foreman; start it again from Terminal with npm start." : "Foreman restarts once to hand itself over. It takes a few seconds and this page reconnects by itself."}</p>`
          : `<p class="soft">Not available in this version of Foreman.</p>`}<p class="inline-error" id="login-err" role="alert" hidden></p></div></section>`);
      const machine = document.getElementById("machine-card");
      bind(machine, "click", async event => {
        if (event.target.id === "machine-refresh") {
          this.machine = await api("/api/machine").catch(() => null);
          machine.innerHTML = machineSettings(this.machine, { concurrency: Number(machine.querySelector("#conc").value), heavy_at_once: Number(machine.querySelector("#heavy-jobs").value), landing_batch_size: Number(machine.querySelector("#landing-batch-size").value), test_files_at_once: Number(machine.querySelector("#test-files-at-once").value) });
        }
        if (event.target.id === "machine-apply") {
          machine.querySelector("#conc").value = this.machine.suggestion.concurrency;
          machine.querySelector("#heavy-jobs").value = this.machine.suggestion.heavy_at_once;
          machine.querySelector("form").requestSubmit();
        }
      });
      bind(machine, "submit", async event => {
        event.preventDefault();
        const status = machine.querySelector("#machine-status");
        try {
          const limits = { concurrency: Number(machine.querySelector("#conc").value), heavy_at_once: Number(machine.querySelector("#heavy-jobs").value), landing_batch_size: Number(machine.querySelector("#landing-batch-size").value), test_files_at_once: Number(machine.querySelector("#test-files-at-once").value) };
          await api("/api/settings", { method: "PUT", body: limits });
          Object.assign(this.data, limits);
          status.textContent = "Limits saved.";
        } catch (error) { status.textContent = error.message + " Try saving again."; }
      });
      const providerSection = document.getElementById("provider-rows");
      let changingProvider = false;
      const changeProvider = async (event) => {
        const control = event.target.closest("[data-provider-toggle], [data-provider-ceiling], [data-provider-test]");
        if (!control || changingProvider) return;
        const toggle = control.hasAttribute("data-provider-toggle");
        const ceiling = control.hasAttribute("data-provider-ceiling");
        const saving = toggle || ceiling;
        if ((event.type === "change") !== saving) return;
        const action = toggle ? "toggle" : ceiling ? "ceiling" : "test";
        const agent = control.getAttribute("data-provider-" + action);
        const status = providerSection.querySelector(`[data-provider-status="${agent}"]`);
        if (ceiling && !control.validity.valid) {
          status.textContent = "Enter a whole percentage from 1 to 100, or leave it blank.";
          return;
        }
        const previous = !control.checked;
        changingProvider = true;
        const enabledControls = [...providerSection.querySelectorAll("button:enabled,input:enabled")];
        enabledControls.forEach(input => { input.disabled = true; });
        status.textContent = saving ? "Saving…" : "Testing…";
        try {
          if (toggle) await api("/api/settings", { method: "PUT", body: { providers: { [agent]: { off: !control.checked } } } });
          else if (ceiling) {
            const saved = await api("/api/settings", { method: "PUT", body: { ceilings: { [agent]: control.value === "" ? null : control.valueAsNumber } } });
            this.data.ceilings = saved.ceilings;
          } else await api("/api/providers/test", { method: "POST", body: { agent } });
          const [providerInfo, health] = await Promise.all([api("/api/providers"), api("/api/health")]);
          if (!providerSection.isConnected) return;
          this.providerInfo = providerInfo;
          this.data.health = health;
          document.getElementById("health").outerHTML = healthCard(health);
          providerSection.innerHTML = providerRows(this.providerInfo, this.data.ceilings);
          document.getElementById("global-routing").innerHTML = routingRows(this.providerInfo);
          if (!ceiling || document.activeElement === document.body) providerSection.querySelector(`[data-provider-${action}="${agent}"]`)?.focus();
          if (saving) providerSection.querySelector(`[data-provider-status="${agent}"]`).textContent = "Saved";
        } catch (error) {
          if (toggle) control.checked = previous;
          status.textContent = error.message;
        } finally {
          changingProvider = false;
          enabledControls.forEach(input => { input.disabled = false; });
        }
      };
      bind(providerSection, "change", changeProvider);
      bind(providerSection, "click", changeProvider);
      bind(document.getElementById("self-update-auto"), "change", async e => {
        try { await api("/api/settings", { method: "PUT", body: { self_update_auto: e.target.checked } }); }
        catch (error) { e.target.checked = !e.target.checked; alert(error.message); }
      });
      for (const step of MODEL_STEPS) {
        wireModelRule(step, step);
        wireModelRule(`small-${step}`, step, () => readModelRule(step));
        const update = () => refreshModelInheritance(`small-${step}`, step, readModelRule(step));
        bind(document.getElementById(`mr-${step}-a`), "change", update, "inheritance");
        bind(document.getElementById(`mr-${step}-slot`), "change", update, "inheritance");
      }
      bind(document.getElementById("models-refresh"), "click", async (e) => { e.target.textContent = "Checking…"; try { const m = await api("/api/models?refresh=1"); this.models = m; for (const a of ["claude", "codex"]) if (m.agents?.[a]?.some((model) => model.id)) MODELS[a] = m.agents[a]; this.data = await api("/api/settings"); await this.refreshKinds?.(); } catch {} this.paint(); });
      const fail = (id, e) => { const er = document.getElementById(id); er.textContent = e.message; er.hidden = false; };
      const busy = (b, t) => { b.disabled = true; b.textContent = t; };
      bind(document.getElementById("morning-summary"), "submit", async (e) => {
        e.preventDefault(); const b = document.getElementById("morning-save"); busy(b, "Saving…"); document.getElementById("morning-err").hidden = true;
        try { const data = await api("/api/settings", { method: "PUT", body: { morning_summary: document.getElementById("morning-time").value } }); this.data.morning_summary = data.morning_summary; document.getElementById("morning-ok").textContent = "Saved"; }
        catch (ex) { fail("morning-err", ex); } finally { b.disabled = false; b.textContent = "Save time"; }
      });
      bind(document.getElementById("morning-send"), "click", async (e) => {
        const b = e.target; busy(b, "Sending…"); document.getElementById("morning-err").hidden = true;
        try { const data = await api("/api/summary/send", { method: "POST" }); document.getElementById("morning-ok").textContent = `${data.sent} message${data.sent === 1 ? "" : "s"} sent.${data.failed ? ` ${data.failed} could not be sent.` : data.sent ? "" : " Nothing new to send to paired projects."}`; }
        catch (ex) { fail("morning-err", ex); } finally { b.disabled = false; b.textContent = "Send it now"; }
      });
      bind(document.getElementById("login-toggle"), "click", async (e) => {
        const on = e.target.dataset.on === "1"; busy(e.target, on ? "Turning on…" : "Turning off…");
        try { await api("/api/settings/login-item", { method: "POST", body: { enabled: on } }); setTimeout(() => this.fetch(), 4000); }
        catch (ex) { fail("login-err", ex); e.target.disabled = false; e.target.textContent = on ? "Turn on" : "Turn off"; }
      });
      bind(document.getElementById("work"), "submit", async (e) => {
        e.preventDefault(); const b = document.getElementById("work-save"); busy(b, "Saving…");
        const pick = (prefix = "") => Object.fromEntries(MODEL_STEPS.map((step) => [step, readModelRule(prefix + step)]));
        try { this.data = await api("/api/settings", { method: "PUT", body: { map_stale_commits: Number(document.getElementById("map-stale-commits").value), map_stale_days: Number(document.getElementById("map-stale-days").value), terminal_app: document.getElementById("terminal-app").value, escalation: { off: !document.getElementById("retry-on").checked, ceiling: Object.fromEntries(["codex", "claude"].map(agent => [agent, document.getElementById("retry-limit-" + agent).value])) }, model_rules: pick(), model_rules_small: pick("small-") } }); api("/api/models/seen", { method: "POST" }).catch(() => {}); [this.data, this.providerInfo] = await Promise.all([api("/api/settings"), api("/api/providers")]); this.paint(); document.getElementById("work-ok").textContent = "Saved"; await this.refreshKinds?.(); }
        catch (ex) { fail("work-err", ex); b.disabled = false; b.textContent = "Save work settings"; }
      });
      paintTheme();
    },
  },

  projectChat: {
    async load({ p }) {
      this.p = p; this.diffView = null; document.title = "Chat — " + projectName(p);
      view.innerHTML = `<div class="page-head"><p class="crumb"><a class="pchip" style="${pc(p)}" href="/p/${esc(p)}">${pdot(p)}${esc(projectName(p))}</a></p><h1>Chat</h1>
        <p class="lede">Ask about the code, or ask for a small change. Changes stay in a separate copy of the code until you turn them into a task, which then runs the project's checks.</p></div>
        <div id="pc-chat"></div><div id="pc-actions"></div><div id="pc-diff"></div>`;
      this.chat = openChat(document.getElementById("pc-chat"), { scope: "project", id: p, project: p, api, md, title: "Conversation", hint: "Message the agent", onChange: () => this.refresh() });
    },
    async refresh() {
      if (document.hidden) { liveReconnect = true; return; }
      let d; try { d = await api(`/api/projects/${encodeURIComponent(this.p)}/chat`); } catch { return; }
      const el = document.getElementById("pc-actions"); if (!el) return;
      el.innerHTML = d.messages.length ? `<div class="card"><h2>Continue this work</h2><div class="actions"><button class="primary" id="pc-task">${d.changes ? "Turn these changes into a task" : "Turn this into a task"}</button><button id="pc-reset">Start a new conversation</button></div><p class="inline-error" id="pc-err" role="alert" hidden></p></div>` : "";
      const fail = (e) => { const er = document.getElementById("pc-err"); er.textContent = e.message; er.hidden = false; };
      document.getElementById("pc-task")?.addEventListener("click", async (e) => { e.target.disabled = true; e.target.textContent = "Creating the task…";
        try { const { task } = await api(`/api/projects/${encodeURIComponent(this.p)}/chat/task`, { method: "POST" }); go(`/t/${task.id}`); } catch (ex) { fail(ex); e.target.disabled = false; e.target.textContent = "Turn this into a task"; } });
      document.getElementById("pc-reset")?.addEventListener("click", async () => { try { await api(`/api/projects/${encodeURIComponent(this.p)}/chat`, { method: "DELETE" }); render(); } catch (ex) { fail(ex); } });
      const host = document.getElementById("pc-diff");
      if (d.changes) { if (this.diffView) this.diffView.reload(); else this.diffView = mountDiff(host, { taskId: "chat:" + this.p, api, url: `/api/projects/${encodeURIComponent(this.p)}/chat/diff` }); }
      else { host.innerHTML = ""; this.diffView = null; }
    },
    paint() {},
  },
  release: {
    edits: new Map(),
    async load({ p }) {
      this.storage = null; this.storageRequest = null; this.storageError = null;
      this.p = p; this.data = null; this.preflight = null; this.checks = null; this.checking = false; this.notes = null; this.batch = null; this.draft = null; this.draftError = null; this.drafting = null; this.error = null; document.title = "Release — " + projectName(p);
      view.innerHTML = `<div class="page-head">${trail([`/p/${p}`, projectName(p)])}<h1>Release</h1><p class="lede">Everything accepted since the last build goes out together.</p></div><div id="rel" class="stack"><p class="empty">Loading…</p></div>`;
      await this.refresh();
      if (this.p === p && this.data?.command) this.checkRelease();
      this.checkPreflight();
    },
    async writeNotes(fresh) {
      const p = this.p, request = {}, originalEdit = this.edits.get(p);
      this.drafting = request; this.draftError = null; this.paint();
      try {
        const draft = await api(`/api/projects/${encodeURIComponent(p)}/release/notes`, { method: "POST", body: { fresh } });
        if (this.drafting !== request) return;
        this.draft = draft;
        if (fresh && this.edits.get(p) === originalEdit) this.edits.delete(p);
        this.notes = this.edits.get(p)?.text ?? draft.notes;
      } catch (e) {
        if (this.drafting !== request) return;
        this.draftError = e.message; this.draft = null; this.notes = this.edits.get(p)?.text ?? null;
      } finally {
        if (this.drafting === request) { this.drafting = null; if (current === this) this.paint(); }
      }
    },
    async checkRelease() {
      const p = this.p, request = {};
      this.checking = request; this.error = null; this.paint();
      try {
        const { checks } = await api(`/api/projects/${encodeURIComponent(p)}/release/checks`);
        if (this.checking === request) this.checks = checks;
      } catch (e) { if (this.checking === request) { this.error = e.message; this.checks = null; } }
      finally { if (this.checking === request) { this.checking = false; if (current === this) this.paint(); } }
    },
    async checkPreflight(refresh = false) {
      const p = this.p;
      try { const data = await api(`/api/projects/${encodeURIComponent(p)}/release/preflight${refresh ? "?refresh=1" : ""}`); if (p === this.p) this.preflight = data; }
      catch (e) { if (p === this.p) this.error = e.message; }
      if (current === this && p === this.p) this.paint();
    },
    async refresh() {
      const p = this.p, refresh = {};
      this.pendingRefresh = refresh;
      try {
        const data = await api(`/api/projects/${encodeURIComponent(p)}/release`);
        if (this.p !== p || this.pendingRefresh !== refresh || current !== this) return;
        this.data = data;
        const released = data.state?.ok ? data.state.finished : undefined;
        const edit = this.edits.get(p);
        if (released && edit && edit.released !== released) this.edits.delete(p);
        const batch = JSON.stringify([data.waiting.map(t => t.id).sort(), data.state?.running, released, data.command]);
        if (this.batch !== batch) {
          this.batch = batch; this.drafting = null; this.draft = null; this.draftError = null;
          this.notes = this.edits.get(p)?.text ?? null;
          if (data.command && data.waiting.length && !data.state?.running) this.writeNotes(false);
        }
      } catch (e) { if (this.p !== p || this.pendingRefresh !== refresh) return; this.error = e.message; }
      if (document.getElementById("release-storage")?.open) void this.loadStorage();
      this.paint(); clearTimeout(this.timer);
      if (this.data?.state?.running || this.data?.made?.running) this.timer = pollWhenVisible(() => { if (current === this) this.refresh(); }, 3000);
    },
    async loadStorage() {
      if (current !== this || this.storageRequest) return;
      this.storageError = null;
      const request = this.storageRequest = api(`/api/projects/${encodeURIComponent(this.p)}/release/storage`);
      this.paint();
      try { this.storage = await request; }
      catch (error) { this.storageError = error.message; }
      finally { this.storageRequest = null; this.paint(); }
    },
    async act(stop, anyway) {
      this.error = null; this.busy = true; this.paint();
      try { await api(`/api/projects/${encodeURIComponent(this.p)}/release${stop ? "/stop" : ""}`, { method: "POST", body: stop ? {} : { anyway, notes: document.getElementById("rel-notes")?.value || "" } }); } catch (e) { this.error = e.message; if (e.checks) this.checks = e.checks; }
      this.busy = false; await this.refresh();
    },
    paint() {
      const el = document.getElementById("rel"); if (!el) return;
      if (!this.data) return patch(el, this.error ? `<p class="inline-error" role="alert">${esc(this.error)}</p>` : `<p class="empty">Loading…</p>`);
      const { command, next_build: n, waiting, state: s } = this.data;
      const pending = this.data.jira_pending || [];
      const jira = pending.length ? section("Jira update pending", pending.length, `<ul class="rows">${pending.map((t) => `<li><a class="t" href="/t/${esc(t.id)}">${tnum(t.id)}${esc(t.jira_key)}: ${esc(t.title)}</a><p>${esc(t.jira_pending.reason)}</p><div class="actions"><button data-sync="${esc(t.id)}" data-build="${esc(t.jira_pending.build)}">Try the Jira update again</button></div></li>`).join("")}</ul>`) : "";
      if (!command) return patch(el, `<p class="empty">This project has no release command yet. <a href="/p/${esc(this.p)}/settings">Add one in Project settings, under Advanced</a>.</p>${jira}`);
      const build = n ? "build " + n : "the next build";
      const list = waiting.length ? `<ul class="rows">${waiting.map((t) => row(t, { where: false })).join("")}</ul>` : `<p class="empty">Accept a task to include it in the next build.</p>`;
      const log = s?.output ? `<div class="prose inset-top"><pre class="log" data-log="release"><code>${esc(s.output)}</code></pre></div>` : "";
      const skipped = (s?.skipped || []).map(({ id, reason }) => `<p class="hint"><a href="/t/${esc(id)}">${tnum(id)}</a> was waiting but wasn't included: ${reason === "no-commit" ? "Foreman had no recorded commit for it" : "its commit isn't in the released code yet"}. It stays waiting for the next build.</p>`).join("");
      const failed = this.checks?.some(c => c.status === "fail"), warned = !failed && this.checks?.some(c => c.status === "warn");
      const checksCard = `<section class="card form"><h2>Checks before you cut</h2><ul class="rows">${(this.checks || []).map(c => `<li><strong>${esc(c.title)}</strong> <span class="state tone-${{pass:"good",warn:"wait",fail:"bad"}[c.status]}">${{pass:"Pass",warn:"Warning",fail:"Fail"}[c.status]}</span><p>${esc(c.detail)}</p>${c.fix ? `<p class="hint">${esc(c.fix)}</p>` : ""}${c.output ? `<details class="adv"><summary>Command output</summary><pre class="log">${esc(c.output)}</pre></details>` : ""}</li>`).join("")}</ul><p class="hint" role="status">${this.checking ? "Checking release readiness…" : failed ? "Fix the failed checks, then check again." : warned ? "Review the warnings before choosing Cut anyway." : this.checks ? "Ready to cut. Foreman checks again when you start." : "Choose Check again to check release readiness."}</p><button class="quiet" data-release-check ${this.checking || this.busy ? "disabled" : ""}>Check again</button></section>`;
      const unpushed = s?.ok && s.unpushed;
      let body;
      if (s?.running) body = `<div class="card tone-card tone-info"><h2>Release in progress</h2><p><strong>Cutting ${esc(s.build ? "build " + s.build : "the release")}.</strong> ${s.result ? esc(s.result) + ". " : ""}A full build and upload takes a while. You can leave this page.</p><div class="actions"><button data-release-stop ${this.busy ? "disabled" : ""}>Stop</button></div>${log}</div>`;
      else body = `${s?.result ? `<div class="card tone-card ${unpushed ? "tone-wait" : s.ok ? "tone-good" : "tone-bad"}"><h2>${unpushed ? `Build ${esc(s.build)} went out, but its version commit is not on ${esc(this.data.base)}` : s.ok ? `Previous release: build ${esc(s.build)}` : "Release needs attention"}</h2>${s.ok ? `<p>Finished ${when(s.finished || s.since)}</p><p>${(s.carried || s.tasks).length ? (s.carried || s.tasks).map((id) => `<a href="/t/${esc(id)}">${tnum(id)}</a>`).join(", ") : "No tasks"}</p>${skipped}` : ""}${unpushed ? `<p>Push the version commit before cutting another release.</p><pre class="log"><code>${esc(s.unpushed)}</code></pre><div class="actions"><button data-release-push ${this.busy ? "disabled" : ""}>Push it now</button></div>` : ""}<p ${s.ok ? "" : 'class="inline-error" role="alert"'}>${esc(s.result)}</p>${s.ok ? "" : `${log}<div class="actions"><button data-release-ask>Ask an agent what went wrong</button></div><p class="hint">Opens this project's chat with the failure filled in. The agent reads the code and the output and tells you what to change. Nothing is sent until you press Send.</p>`}</div>` : ""}
          <div class="card form"><h2>Cut the release</h2><div><label for="rel-notes">Notes for testers</label><textarea id="rel-notes" data-keep="rel-notes" rows="${Math.max(3, waiting.length + 1)}">${esc(this.notes ?? waiting.map((t) => "- " + t.title + (t.jira_key ? ` (${t.jira_key})` : "")).join("\n"))}</textarea><p class="hint">Handed to the release command as the notes for this build.</p></div>
          ${waiting.length ? `<div><button class="quiet" data-rewrite-notes ${this.drafting ? "disabled" : ""}>Rewrite the notes</button><p class="hint">An agent writes one plain line per change testers will notice, grouped as New, Improved and Fixed. Rewrite replaces what is in the box, including your edits.</p>
          ${this.drafting ? '<p class="hint" role="status">Writing notes for testers… You can edit the notes meanwhile. Your edits are kept.</p>' : ""}
          ${this.draftError ? `<p class="hint" role="alert">Couldn't write tester notes: ${esc(this.draftError)} ${this.edits.has(this.p) ? "Your edits are kept." : "The box shows the task titles instead."} Edit the notes or press Rewrite to try again.</p>` : ""}</div>` : ""}
          ${this.draft?.left_out.length ? `<details class="adv" id="rel-left-out"><summary>Not mentioned to testers (${this.draft.left_out.length})</summary><p class="hint">These tasks are waiting for the build and have nothing testers would notice.</p><ul class="rows">${this.draft.left_out.map(t => `<li><a class="t" href="/t/${esc(t.id)}">${tnum(t.id)}${esc(t.title)}</a><p>${esc(t.why)}</p></li>`).join("")}</ul></details>` : ""}
          <div class="actions"><button class="primary" data-release-start="${warned ? "anyway" : ""}" ${this.busy || this.checking || !this.checks || failed || unpushed ? "disabled" : ""}>${this.busy ? "Starting…" : warned ? "Cut anyway" : "Cut " + esc(build)}</button></div>
          ${unpushed ? `<p class="hint">Push build ${esc(s.build)}'s version commit first, so the next build gets a new number and includes newly accepted tasks.</p>` : ""}
          <p class="hint">Runs this project's release command in Foreman's own copy of the code; your checkout isn't touched. When it finishes, each task above is marked with the build, and its Jira ticket gets the done status, the assignee and the build note.</p></div>`;
      const m = this.data.made, names = this.data.exports || [];
      const mlog = m?.output ? `<div class="prose inset-top"><pre class="log" data-log="made"><code>${esc(m.output)}</code></pre></div>` : "";
      const share = !names.length ? "" : section("Make something to share", null, `<div class="card ${m?.result || m?.running ? `tone-card tone-${m.running ? "info" : m.ok ? "good" : "bad"}` : ""}">${m?.running
        ? `<p><strong>Making ${esc(m.name)}${m.build ? " from build " + esc(m.build) : ""}.</strong> ${m.result ? esc(m.result) + ". " : ""}You can leave this page.</p><div class="actions"><button data-release-stop>Stop</button></div>${mlog}`
        : `${m?.result ? `<p ${m.ok ? "" : 'class="inline-error" role="alert"'}>${esc(m.result)}</p>${m.ok ? `<div class="actions"><button data-reveal>Show the file in Finder</button></div>` : mlog}` : ""}
          <div class="actions">${names.map((x) => `<button data-make="${esc(x)}" ${this.busy || s?.running ? "disabled" : ""}>Make ${esc(x)}</button>`).join("")}</div>
          <p class="hint">Built in Foreman's own copy from ${esc(this.data.base || "the base branch")} as it is now, so right after cutting a build it is exactly that build. Your checkout isn't touched. Set these up in Project settings, under Advanced.</p>`}</div>`);
      const st = this.storage, size = (b) => (b == null ? "size unknown" : b >= 1073741824 ? (b / 1073741824).toFixed(1) + " GB" : Math.max(1, Math.round(b / 1048576)) + " MB");
      const problems = this.preflight?.problems || [];
      const preflight = problems.length ? `<section class="card form tone-card tone-wait"><h2>Before you cut <span class="state tone-wait">${problems.length} to check</span></h2><p>${problems.length} file${problems.length === 1 ? "" : "s"} your build mentions are in your checkout but not in Foreman's copies.</p>
        <p>You can still cut this build. Sharing these files adds them to Foreman's copies.</p>
        <ul class="rows">${problems.map((problem) => `<li><span class="t">${esc(problem.path)}</span><span class="sub">Mentioned in ${problem.mentioned_in.map(esc).join(", ")}</span><div class="actions"><button data-preflight-share="${esc(problem.path)}" ${this.sharing ? "disabled" : ""}>Share it</button></div></li>`).join("")}</ul>
        ${this.preflight.partial ? `<p class="hint">The check reached its time limit. There may be more files.</p>` : ""}</section>` : "";
      const kept = st ? `<div class="card">
        ${buildStorageHtml(this.p, st.builds, folderPath)}
        ${st.prepared ? `<p>Prepared files: <strong>${esc(size(st.prepared.bytes))}</strong>. Build folder: <strong>${esc(size(st.prepared.build_bytes))}</strong>. Build copy: <strong>${esc(size(st.prepared.copy_bytes || 0))}</strong>.</p><button data-clear-prepared="${esc(this.p)}">Clear prepared files</button><button data-clear-build="${esc(this.p)}">Clear this project’s build folder</button>` : ""}
        ${st.files.length ? recentRows(st.files, (f) => `<li><span class="t">${esc(f.file.split("/").at(-1))}</span>
          <span class="actions flush">${f.exists ? `<button class="quiet" data-reveal data-file="${esc(f.file)}">Show in Finder</button>` : ""}<button class="quiet" data-kept-delete="${esc(f.file)}">${f.exists ? "Delete" : "Forget"}</button></span><span class="sub meta-line"><span>${esc(f.name)}${f.build ? ", build " + esc(f.build) : ""}</span><span>Made ${esc(when(f.at))}</span><span>${f.exists ? esc(size(f.bytes)) : "No longer on disk"}</span></span></li>`, "rows", "kept-more") : `<p class="soft">No made files are being kept.</p>`}
        ${st.copy ? `<p class="inset-top">Foreman's release copy takes <strong>${esc(size(st.copy.bytes))}</strong>. It holds the installed packages and build leftovers that make the next release faster, and the files above.</p>${folderPath(st.copy.path)}
          <div class="actions"><button data-kept-copy ${s?.running || m?.running ? "disabled" : ""}>Remove the release copy</button></div>
          <p class="hint">Removing it also deletes the files above. Nothing in your checkout or on Develop changes, and Foreman rebuilds the copy the next time you cut a build, which makes that build slower. The size counts large asset folders in full even though they share disk space with your checkout.</p>` : ""}</div>` : this.storageError
        ? `<p class="inline-error" role="alert">${esc(this.storageError)} Close and reopen this section to try again.</p>`
        : `<p class="hint" role="status">Loading storage…</p>`;
      const storage = `<section class="sheet"><details class="adv" id="release-storage"><summary>Kept on this Mac</summary>${kept}</details></section>`;
      patch(el, `${section("Going out in " + build, waiting.length || null, list)}${checksCard}${preflight}${body}${jira}${share}${storage}${this.error ? `<p class="inline-error" role="alert">${esc(this.error)}</p>` : ""}`);
      el.querySelector("#release-storage").ontoggle = ({ target }) => {
        if (target.open && !this.storage) void this.loadStorage();
      };
      el.querySelector("[data-release-check]").onclick = () => this.checkRelease();
      el.querySelectorAll("[data-preflight-share]").forEach((button) => bind(button, "click", async () => {
        const p = this.p, path = button.dataset.preflightShare; this.sharing = true; this.error = null; this.paint();
        try { const { project } = await api(`/api/projects/${encodeURIComponent(p)}`); await api(`/api/projects/${encodeURIComponent(p)}`, { method: "PUT", body: { share: [...new Set([...(project.share || []), path])] } }); await this.checkPreflight(true); }
        catch (e) { this.error = e.message; } finally { this.sharing = false; if (current === this && this.p === p) this.paint(); }
      }));
      const ta = document.getElementById("rel-notes"); if (ta) ta.oninput = () => {
        this.notes = ta.value;
        this.edits.set(this.p, { text: ta.value, released: this.data.state?.ok ? this.data.state.finished : undefined });
      };
      bind(el.querySelector("[data-rewrite-notes]"), "click", () => this.writeNotes(true));
    },
  },
  tickets: {
    async load({ p }) {
      return go(`/p/${encodeURIComponent(p)}`);
    },
    async refresh() {}, paint() {},
  },

  missing: { async load() { view.innerHTML = `<div class="page-head"><h1>That page doesn't exist</h1><p class="lede"><a href="/">Go to the board</a></p></div>`; }, async refresh() {}, paint() {} },
};

// Model choices per agent, with what each is for. "" means whatever the CLI itself is set to.
const MODELS = {
  claude: [
    { id: "opus", name: "Opus", about: "Strong reasoning for hard problems. A good fit for plans and reviews." },
    { id: "fable", name: "Fable", about: "The most capable Claude model. Uses your Claude limit fastest, so keep it for the hardest work." },
    { id: "sonnet", name: "Sonnet", about: "Faster and lighter on your Claude limit. Fine for small, clear tasks." },
    { id: "", name: "Claude's own default", about: "Whatever model the Claude CLI is set to on this Mac." },
  ],
  codex: [
    { id: "gpt-6.1-sol", name: "GPT-6.1 Sol", about: "Your Codex default. The model that has done the coding so far." },
    { id: "gpt-6-luna", name: "GPT-6 Luna", about: "Lighter and quicker. Suits small edits and docs-only work." },
    { id: "", name: "Codex's own default", about: "Whatever model the Codex CLI is set to on this Mac." },
  ],
};
const RECOMMENDED = { plan: { claude: "opus", codex: "gpt-6.1-sol" }, execute: { claude: "sonnet", codex: "gpt-6.1-sol" }, review: { claude: "opus", codex: "gpt-6.1-sol" } };
const MODEL_STEPS = ["plan", "execute", "review"];
const modelStepName = (step) => ({ research: "Research", plan: "Planning", execute: "Coding", review: "Review" })[step];
const modelLabel = (rule) => `${rule?.agent === "codex" ? "Codex" : "Claude"} ${rule?.model || "default"}`;
function modelPicker(step, agent, model, prefix = step, inherit = "") {
  const list = MODELS[agent] || [], cur = list.find((m) => m.id === model);
  return `<select id="mr-${prefix}-m" ${step === "research" && model === "__inherit" ? "disabled" : ""}>${inherit ? `<option value="__inherit" ${model === "__inherit" ? "selected" : ""}>${esc(inherit)}</option>` : ""}${!cur && model !== "__inherit" ? `<option value="${esc(model)}" selected>${esc(model)} (not in the current list)</option>` : ""}${list.map((m) => `<option value="${esc(m.id)}" ${m.id === model ? "selected" : ""}>${esc(m.name)}${(RECOMMENDED[step] || RECOMMENDED.plan)[agent] === m.id ? " (recommended)" : ""}${m.isNew ? " (new)" : ""}</option>`).join("")}</select>
    ${cur?.about ? `<p class="hint">${esc(cur.about)}</p>` : ""}`;
}
function providerRows(info, ceilings) {
  const rows = Object.entries(info.providers);
  return `<ul class="rows">${rows.map(([agent, row]) => {
    const name = agent === "codex" ? "Codex" : "Claude";
    const last = row.on && rows.filter(([, r]) => r.on).length === 1;
    const info = [row.installed === false ? "CLI missing" : row.version && "CLI " + row.version,
      row.signed_in === true ? "Signed in" : row.signed_in === false ? "Signed out" : "",
      row.model_count + " listed models", row.allowance?.percent != null && row.allowance.percent + "% of allowance used"].filter(Boolean);
    return `<li><div class="form"><div class="sec-head"><h3>${name}</h3><label><input type="checkbox" aria-label="I have this provider, ${name}" data-provider-toggle="${agent}" ${row.on ? "checked" : ""} ${last ? "disabled" : ""}> Use ${name}</label></div>
      ${last ? '<p class="hint">Keep one provider on. Turn on the other provider first to switch.</p>' : ""}
      <p class="hint">${esc(row.why)} ${esc(info.join(", "))}</p>
      <div class="actions flush"><label>Stop using ${name} above (%) <input id="ceiling-${agent}" data-provider-ceiling="${agent}" type="number" class="short-field" min="1" max="100" step="1" value="${esc(ceilings?.[agent] ?? "")}" aria-describedby="provider-limit-hint"></label><button type="button" class="quiet" data-provider-test="${agent}" aria-label="Test ${name} now">Test now</button></div>
      <p class="hint" role="status" data-provider-status="${agent}">${row.last_test ? esc(when(row.last_test.at) + ", " + row.last_test.message) : "No test yet."}</p></div></li>`;
  }).join("")}</ul>`;
}

function routingRows(info) {
  if (!info?.routes?.length) return "";
  const label = { plan: "Planning", code: "Coding", review: "Review", security: "Security review", critic: "Plan check", research: "Research" };
  return `<details class="adv"><summary>Models used for new runs</summary>${["small", "medium", "large"].map(size => `<h3>${size[0].toUpperCase() + size.slice(1)} tasks</h3><ul class="rows">${info.routes.filter(r => r.size === size).map(r =>
    `<li><div><strong>${label[r.step]}</strong><p class="hint">Configured ${esc(modelLabel(r.configured))}. ${r.using ? "Using " + esc(modelLabel(r.using)) : "Waiting for a provider"}${r.why ? " because " + esc(r.why.replace(/[.!]$/, "")) : ""}.</p></div></li>`).join("")}</ul>`).join("")}</details>`;
}

function fallbackText(fallback, run) {
  return fallback.reason === "ceiling" ? `${fallback.from.startsWith("codex") ? "Codex" : "Claude"} is at its ceiling (${fallback.percent}% used, limit ${fallback.ceiling}%); using ${run.model || run.agent} instead of the recommended ${fallback.from}.` : `${({ limit: "Subscription limit", missing: "CLI missing", off: "Provider turned off", auth: "Sign-in needed", upgrade: "Upgrade check failed" })[fallback.reason] || "Provider unavailable"}, switched from ${fallback.from}`;
}

function allowanceSection(data) {
  const rows = Object.entries(data.allowance || {}).map(([agent, reading]) => {
    const codex = agent === "codex", name = codex ? "Codex" : "Claude";
    const limit = reading.ceiling == null ? "No limit" : `Limit ${reading.ceiling}%`;
    const unknown = codex ? "Foreman checks before the next Codex step when its limit is on. Until a reading is available, Codex can run." : "Updates after each Claude task run.";
    return `<li><div><strong>${name}</strong>, ${limit}
      ${reading.percent != null ? `<p>${esc(reading.percent)}% used</p><div class="allowance-bar"><span class="bar" style="width:${Number(reading.percent)}%"></span>${reading.ceiling != null ? `<i style="left:${Number(reading.ceiling)}%"></i>` : ""}</div>` : `<p class="empty">${esc(reading.error || (reading.checked ? "No current reading." : "Not read yet."))} ${unknown}</p>`}
      <p class="hint">${reading.resets_at ? "Allowance reset " + esc(new Date(reading.resets_at).toLocaleString()) + ". " : ""}${reading.checked ? "Checked " + esc(new Date(reading.checked).toLocaleString()) + "." : ""} ${esc(reading.executable || "")}</p></div></li>`;
  }).join("");
  const runs = data.usage.filter(r => r.fallback);
  return section("Allowance", null, `<ul class="rows allowance">${rows}</ul><details class="adv"><summary>Fallback runs (${runs.length})</summary>${runs.length ? runs.map(r => `<p><a href="/t/${esc(r.task)}">${esc(data.titles?.[r.task] || r.task)}</a> <span class="soft">(${esc(r.step === "critic" ? "Plan check" : r.step)})</span><br>${esc(fallbackText(r.fallback, r))}${r.fallback.reason === "ceiling" ? "" : " to " + esc(r.agent) + " " + esc(r.model)}</p>`).join("") : '<p class="empty">No steps switched agents in this period. Choose a longer period to see earlier runs.</p>'}</details>`);
}

function modelRuleFields(prefix, step, rule, inherited, inheritLabel = "Same as above") {
  const inherit = inherited ? (step === "research" ? inheritLabel : `${inheritLabel} (currently ${modelLabel(inherited)})`) : "";
  return `<div class="two"><div><label for="mr-${prefix}-a">${modelStepName(step)} agent</label><select id="mr-${prefix}-a">${inherit ? `<option value="__inherit" ${!rule ? "selected" : ""}>${esc(inherit)}</option>` : ""}${["claude", "codex"].map((a) => `<option value="${a}" ${rule?.agent === a ? "selected" : ""}>${a === "claude" ? "Claude" : "Codex"}</option>`).join("")}</select></div>
    <div><label for="mr-${prefix}-m">Model</label><span id="mr-${prefix}-slot">${modelPicker(step, rule?.agent || inherited?.agent || "claude", rule ? rule.model : inherited ? "__inherit" : "", prefix, inherit)}</span></div></div>
    <label for="mr-${prefix}-e">Effort</label><select id="mr-${prefix}-e">${[["", inherited && !rule ? `${inheritLabel} (currently ${inherited.effort === "auto" ? "Auto" : inherited.effort || "agent default"})` : "Agent default"], ["auto", "Auto — Foreman picks from the task"], ["low", "Low"], ["medium", "Medium"], ["high", "High"]].map(([value, label]) => `<option value="${value}" ${rule?.effort === value ? "selected" : ""}>${label}</option>`).join("")}</select>
    <p class="hint">Auto chooses low for small routine edits and high for sensitive changes, large tasks and reviews. Pick a level to always use it for this step. A step that uses “Same as…” for its model takes that effort too; to set a different effort here, pick an agent and model for this step.</p>`;
}
function readModelRule(prefix) {
  const agent = document.getElementById(`mr-${prefix}-a`).value, model = document.getElementById(`mr-${prefix}-m`).value;
  const effort = document.getElementById(`mr-${prefix}-e`).value;
  return agent === "__inherit" || model === "__inherit" ? null : { agent, model, ...(effort ? { effort } : {}) };
}
function wireModelRule(prefix, step, inherited, inheritLabel = "Same as above") {
  const agent = document.getElementById(`mr-${prefix}-a`), slot = document.getElementById(`mr-${prefix}-slot`);
  const fallback = () => inherited?.();
  const label = () => inherited ? `${inheritLabel} (currently ${modelLabel(fallback())})` : "";
  bind(agent, "change", () => {
    const a = agent.value === "__inherit" ? fallback().agent : agent.value;
    const model = agent.value === "__inherit" ? "__inherit" : (MODELS[a] || []).some((m) => m.id === RECOMMENDED[step][a]) ? RECOMMENDED[step][a] : (MODELS[a] || [])[0]?.id || "";
    slot.innerHTML = modelPicker(step, a, model, prefix, label());
  });
  bind(slot, "change", (e) => {
    const model = e.target.value;
    if (model === "__inherit") agent.value = "__inherit";
    else if (agent.value === "__inherit") agent.value = fallback().agent;
    slot.innerHTML = modelPicker(step, agent.value === "__inherit" ? fallback().agent : agent.value, model, prefix, label());
  });
}
function refreshModelInheritance(prefix, step, inherited, inheritLabel = "Same as above") {
  const agent = document.getElementById(`mr-${prefix}-a`), slot = document.getElementById(`mr-${prefix}-slot`);
  const label = `${inheritLabel} (currently ${modelLabel(inherited)})`;
  agent.querySelector('option[value="__inherit"]').textContent = label;
  if (agent.value === "__inherit") slot.innerHTML = modelPicker(step, inherited.agent, "__inherit", prefix, label);
  else slot.querySelector('option[value="__inherit"]').textContent = label;
}
function wireTuningCards(host, suggestions, states, paint, changed, agent = false) {
  host.querySelectorAll("[data-tuning-action]").forEach((button) => bind(button, "click", async () => {
    const s = suggestions[Number(button.closest("[data-tuning-card]").dataset.tuningCard)], key = suggestionKey(s);
    const state = states.get(key) || {}; if (state.busy) return;
    const action = button.dataset.tuningAction;
    state.busy = true; state.action = action; state.error = ""; states.set(key, state); paint();
    try {
      const result = await api(`/api/projects/${encodeURIComponent(s.apply.project)}/tuning/${action}`, { method: "POST", body: action === "undo" ? { id: state.appliedId } : agent ? { changes: s.apply.changes } : { key: s.apply.key } });
      if (action === "apply") { state.appliedId = result.applied?.id || result.history?.at(-1)?.id; state.undone = false; }
      else if (action === "undo") { delete state.appliedId; state.undone = true; }
      state.busy = false; await changed(s, result, action);
    } catch (e) { state.error = e.message; }
    finally { state.busy = false; paint(); }
  }));
}

async function mountProjectTuning(project) {
  const p = project.id, host = document.getElementById("project-tuning");
  const routingUrl = "/api/providers?project=" + encodeURIComponent(p);
  let data, providerInfo, error = "", saving = false, saved = "", draft;
  try {
    const catalog = await api("/api/models").catch(() => null);
    for (const agent of ["claude", "codex"]) if (catalog?.agents?.[agent]?.some(model => model.id)) MODELS[agent] = catalog.agents[agent];
    [data, providerInfo] = await Promise.all([api(`/api/projects/${encodeURIComponent(p)}/tuning`), api(routingUrl)]);
  } catch (e) { host.innerHTML = `<p class="inline-error" role="alert">${esc(e.message)}</p>`; return; }
  if (!host.isConnected) return;
  const { mountKindModels } = await import("./page-models.js");
  if (!host.isConnected) return;
  const refreshKinds = await mountKindModels(document.getElementById("kind-models"), p, data, state => {
    data = state;
    paint();
  });
  const globalRule = (step) => data.global?.general?.[step] || data.current.general[step];
  const overrides = () => data.overrides || { general: project.model_rules || {}, small: project.model_rules_small || {} };
  const smallFallback = (step) => readModelRule(`pg-${step}`) || data.global?.small?.[step] || globalRule(step);
  function paint() {
    if (!host.isConnected) return;
    void refreshKinds?.(data);
    const trialStep = host.querySelector("#trial-step")?.value || "plan";
    const trialEffort = host.querySelector("#trial-effort")?.value || "low";
    const own = draft || overrides();
    patch(host, `<form class="card form" id="project-models"><h2>Models for this project</h2><p class="hint">These choices override the global ones in Settings for this project only. They are saved on their own with Save models and apply to runs that start afterwards.</p>
      ${MODEL_STEPS.map((step) => modelRuleFields(`pg-${step}`, step, own.general[step], globalRule(step), "Same as global")).join("")}
      ${routingRows(providerInfo)}
      <details class="adv" id="project-small-models"><summary>Small tasks</summary><div class="form">${MODEL_STEPS.map((step) => modelRuleFields(`ps-${step}`, step, own.small[step], own.general[step] || data.global?.small?.[step] || globalRule(step))).join("")}</div></details>
      <div class="actions"><button class="primary" id="project-models-save" ${saving ? "disabled" : ""}>${saving ? "Saving…" : "Save models"}</button><span role="status" class="ok-line">${esc(saved)}</span></div></form>
      ${data.trial?.category ? "" : `<section class="card form"><h3>Effort trial for small tasks</h3><p class="hint">Choose one step and effort for new small tasks. Planning trials apply when a task is already sized small before its first plan, such as a small follow-up created from research or a small option chosen from a plan. Foreman checks hourly and stops the trial if acceptance falls or fix rounds rise beyond the allowed margin.</p>
      ${data.trial ? `<strong>${esc(data.trial.step)}, ${esc(data.trial.effort)} effort</strong>
        <ul class="rows"><li>Trial: ${outcomeText(data.trial.evaluation.trial)}</li><li>Normal: ${outcomeText(data.trial.evaluation.normal)}</li></ul>
        <p class="hint">Normal counts comparable small tasks whose first run for this step used the regular setting during the trial.</p>
        <p class="hint">${data.trial.evaluation.verdict === "not-enough" ? "Not enough evidence yet (needs 5 finished tasks each); the current setting stays." : data.trial.evaluation.verdict === "worse" ? "Quality fell outside the margin. Foreman will stop this trial at its next check." : "Quality is within the margin. Keep this effort to use it for small tasks."} Stop trial returns new runs to the normal setting.</p>
        <div class="actions"><button type="button" data-trial="stop">Stop trial</button>${data.trial.evaluation.verdict === "ok" ? '<button type="button" data-trial="keep">Keep this effort</button>' : ""}</div>` :
        `<label for="trial-step">Step to try</label><select id="trial-step"><option value="plan">Planning</option><option value="code">Coding</option><option value="review">Review</option></select>
        <label for="trial-effort">Effort to try</label><select id="trial-effort"><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option></select><button type="button" data-trial="start">Start trial</button>`}</section>`}
      ${error ? `<p class="inline-error" role="alert">${esc(error)}</p>` : ""}`);
    for (const step of MODEL_STEPS) {
      wireModelRule(`pg-${step}`, step, () => globalRule(step), "Same as global");
      wireModelRule(`ps-${step}`, step, () => smallFallback(step));
      const update = () => refreshModelInheritance(`ps-${step}`, step, smallFallback(step));
      bind(document.getElementById(`mr-pg-${step}-a`), "change", update, "inheritance");
      bind(document.getElementById(`mr-pg-${step}-slot`), "change", update, "inheritance");
    }
    bind(document.getElementById("project-models"), "change", () => {
      draft = { general: Object.fromEntries(MODEL_STEPS.map((step) => [step, readModelRule(`pg-${step}`)])), small: Object.fromEntries(MODEL_STEPS.map((step) => [step, readModelRule(`ps-${step}`)])) }; saved = "";
    });
    bind(document.getElementById("project-models"), "submit", async (e) => {
      e.preventDefault(); const general = Object.fromEntries(MODEL_STEPS.map((step) => [step, readModelRule(`pg-${step}`)])), small = Object.fromEntries(MODEL_STEPS.map((step) => [step, readModelRule(`ps-${step}`)]));
      draft = { general, small }; saving = true; saved = ""; error = ""; paint();
      try { await api(`/api/projects/${encodeURIComponent(p)}`, { method: "PUT", body: { model_rules: general, model_rules_small: small } }); [data, providerInfo] = await Promise.all([api(`/api/projects/${encodeURIComponent(p)}/tuning`), api(routingUrl)]); draft = null; saved = "Saved"; }
      catch (e) { error = e.message; }
      finally { saving = false; paint(); }
    });
    if (!data.trial) {
      host.querySelector("#trial-step").value = trialStep;
      host.querySelector("#trial-effort").value = trialEffort;
    }
    host.querySelectorAll("[data-trial]").forEach(button => bind(button, "click", async () => {
      button.disabled = true; error = "";
      const action = button.dataset.trial;
      try {
        data = await api(`/api/projects/${encodeURIComponent(p)}/tuning/trial`, { method: "POST", body: { action, step: host.querySelector("#trial-step")?.value, effort: host.querySelector("#trial-effort")?.value } });
        if (draft && action === "keep") {
          const step = data.history.at(-1).trial.step;
          const name = step === "code" ? "execute" : step;
          draft.small[name] = overrides().small[name];
        }
      } catch (e) { error = e.message; }
      paint();
    }));

  }
  paint();
  return async () => {
    try { data = await api(`/api/projects/${encodeURIComponent(p)}/tuning`); }
    catch (e) { error = e.message; }
    paint();
  };
}

function projectFields(pr, branches) {
  const base = branches?.length
    ? `<select id="pf-base">${branches.map((b) => `<option ${b === pr.base ? "selected" : ""}>${esc(b)}</option>`).join("")}</select>`
    : `<input id="pf-base" class="path" type="text" value="${esc(pr.base || "")}" placeholder="The repository's main branch">`;
  return `<section class="card form"><h2>Project</h2>
    ${pr.id ? `<div><label>Colour</label><div class="swatches" role="radiogroup" aria-label="Project colour">${PROJECT_COLORS.map((c) => `<label title="${c}"><input type="radio" name="pf-color" value="${c}" ${pcOf(pr.id) === c ? "checked" : ""}><span style="--pc:var(--pc-${c})"></span><span class="sr">${c}</span></label>`).join("")}</div><p class="hint">Marks this project's tasks and pages across Foreman.</p></div>` : ""}
    ${store.overview.self_update?.self_project === pr.id ? "<p>This is the Foreman you are using</p>" : ""}
    <div class="two"><div><label for="pf-name">Name</label><input id="pf-name" type="text" value="${esc(pr.name || "")}" required></div><div><label for="pf-base">Start new work from</label>${base}<p class="hint">The branch each task begins from.</p></div></div>
    <div><label><input type="checkbox" id="pf-keep-local" ${pr.keep_local_base !== false ? "checked" : ""}> Keep my local ${esc(pr.base || "base branch")} up to date</label><p class="hint">After Foreman pushes, it fast-forwards this branch in your own folder. It never merges, resets or switches branches, and leaves the branch alone if you have changes.</p></div>
    <details class="adv" data-build-gate><summary>Compile the app</summary><div class="form">
      <label><input type="checkbox" id="pf-build-enabled" aria-describedby="pf-build-hint" ${pr.build_gate?.enabled ? "checked" : ""}> Compile the app when a task changes native files</label>
      <p class="hint" id="pf-build-hint">Foreman compiles native changes for the simulator before the task reaches Ready. JavaScript-only changes skip this check.</p>
      ${pr.id ? '<div class="actions flush"><button type="button" class="quiet" disabled>Use the detected command</button></div><p class="hint" data-build-detection role="status">Looking for a simulator compile command…</p>' : ""}
      <div><label for="pf-build-command">Simulator compile command</label><input id="pf-build-command" class="path" type="text" value="${esc(pr.build_gate?.command || "")}" aria-describedby="pf-build-command-hint"><p class="hint" id="pf-build-command-hint">Use a command that compiles without signing, installing or launching the app.</p></div>
      <p class="hint" data-build-time></p>
    </div></details>
    <div><label><input type="checkbox" id="pf-plan-critic" aria-describedby="pf-plan-critic-hint" ${pr.plan_critic !== false ? "checked" : ""}> Check plans before approval</label><p class="hint" id="pf-plan-critic-hint">Foreman checks the plan for contradictions and missing pieces before approval. It uses another provider when available, then another model, then the same model in a fresh session. Turn off to save usage.</p></div>
    </section><section class="card form"><h2>Research</h2>
    <label><input type="checkbox" id="pf-research-web" ${pr.research_web !== false ? "checked" : ""}> Research may use the web</label>
    ${modelRuleFields("research", "research", pr.model_rules?.research, pr.model_rules?.plan || store.overview.settings?.model_rules?.plan || { agent: pr.agent || "claude", model: "" }, "Same as planning")}
    <div class="two"><div><label for="pf-research-minutes">Research time limit (minutes)</label><input type="number" min="1" id="pf-research-minutes" value="${pr.research_budget?.minutes ?? 45}"></div><div><label for="pf-research-tokens">Research token limit</label><input type="number" min="1" id="pf-research-tokens" value="${pr.research_budget?.tokens ?? 2000000}"></div></div>
    </section><details class="adv" id="pf-adv"><summary>Advanced: setup, checks and try-it commands</summary><div class="form">
    <section class="card form"><h2>Getting a copy ready</h2><p class="hint">What Foreman does to each fresh copy of the code before any work.</p>
    <div><label for="pf-setup">Get it ready</label><input id="pf-setup" class="path" type="text" value="${esc(pr.setup || "")}" placeholder="npm ci"><p class="hint">Runs once in each fresh copy, before any work. Usually the install command.</p></div>
    <div><label for="pf-packages">Package folders</label><input id="pf-packages" class="path" value="${esc(pr.prepare?.packages?.join(", ") ?? "")}" placeholder="Detect automatically"><p class="hint">Folders with their own lockfile, separated by commas. Use . for the project root. Empty detects them.</p></div>
    <div><label for="pf-pods">CocoaPods folders</label><input id="pf-pods" class="path" value="${esc(pr.prepare?.pods?.join(", ") ?? "")}" placeholder="Detect automatically"></div>
    <div><label for="pf-generated">Generated native folders</label><input id="pf-generated" class="path" value="${esc(pr.prepare?.generated?.join(", ") ?? "")}" placeholder="Detect automatically"></div>
    <div class="two"><div><label for="pf-install">Dependency install command</label><input id="pf-install" class="path" value="${esc(pr.prepare?.install_command || "")}" placeholder="Detect from each lockfile"></div><div><label for="pf-pod-command">CocoaPods command</label><input id="pf-pod-command" class="path" value="${esc(pr.prepare?.pod_command || "")}" placeholder="pod install"></div></div>
    <div><label for="pf-build-dir">Build folder inside this project's Foreman cache</label><input id="pf-build-dir" class="path" value="${esc(pr.prepare?.build_dir || "")}" placeholder="Use this project's cache folder"><p class="hint">A relative folder inside Foreman's cache. Full commands can use FOREMAN_BUILD_DIR for incremental builds. Direct xcodebuild commands receive -derivedDataPath automatically.</p></div>
    <div><label for="pf-share">Local files each task needs</label><textarea id="pf-share" class="code" rows="3" placeholder=".env&#10;assets/db">${esc((pr.share || []).join("\n"))}</textarea><p class="hint">Files and folders git ignores that the app needs to run, one per line. Foreman copies them from your checkout into each task's copy. It never changes your originals.</p></div>
    <label for="pf-protected">Other files to protect</label><textarea id="pf-protected" class="code" rows="2"></textarea><p class="hint">Enter a path relative to the project folder on each line to protect a file with an ordinary name.</p>
    <details class="adv"><summary>Agent file access</summary><p class="hint">Clear a box to withhold a shared file from the agent’s task copy. Foreman restores shared files for preparation, checks, Try it and release. If Git contains a protected file, agents can still edit the copy, but Git history is restricted. Save new shared paths to see them here.</p>${pr.share_access?.length ? `<ul class="rows">${pr.share_access.map(({path, readable}) => `<li><label><input type="checkbox" data-agent-path="${esc(path)}" ${readable ? "checked" : ""}> Allow agents to read ${esc(path)}</label></li>`).join("")}</ul>` : `<p class="empty">${pr.share_access === null ? "Could not list files. Check the repository and shared paths." : "No shared or protected files listed."}</p>`}</details>
    </section><section class="card form"><h2>Checks</h2><p class="hint">A task cannot be marked ready until these pass.</p>
    <div class="two"><div><label for="pf-g-types">Type check</label><input id="pf-g-types" class="path" type="text" value="${esc(pr.gates?.types || "")}" placeholder="npx tsc --noEmit"></div><div><label for="pf-g-lint">Lint</label><input id="pf-g-lint" class="path" type="text" value="${esc(pr.gates?.lint || "")}" placeholder="npx eslint {files}"></div></div>
    <div><label for="pf-g-tests">Related tests</label><input id="pf-g-tests" class="path" type="text" value="${esc(pr.gates?.tests || "")}" placeholder="npx jest --findRelatedTests {files} --passWithNoTests"><p class="hint">Include {files} to select related tests. Jest and Vitest receive changed source files. Other runners receive test files.</p></div>
    <details class="adv"><summary>Full suite and test files</summary><div class="form">
      <div><label for="pf-g-tests_full">Full test suite</label><input id="pf-g-tests_full" class="path" type="text" value="${esc(pr.gates?.tests_full || "")}" placeholder="npm test"><p class="hint">Runs at landing and when Foreman cannot safely narrow the tests. Leave empty to use the related command in full-suite mode.</p></div>
      <div><label for="pf-test-files-at-once">Test files at once</label><select id="pf-test-files-at-once" class="short-field"><option value="">Use global setting</option>${testFileLimits.map(n => `<option value="${n}" ${n === pr.gates?.test_files_at_once ? 'selected' : ''}>${n}</option>`).join('')}</select><p class="hint">Choose a limit for this project’s supported test runners or use the limit in Settings.</p></div>
      ${[["tests_always", "Always run these tests", "Choose a file or enter one project-relative path per line. These tests run on every change."], ["tests_alone", "Tests that must run alone", "Choose a Node test or enter one project-relative path per line. Foreman adds files that pass alone after failing in parallel and also uses the project's tracked run-alone list."]].map(([key, label, hint]) => `<div><label for="pf-g-${key}">${label}</label><select aria-label="Add a file to ${label.toLowerCase()}" data-test-picker="pf-g-${key}" hidden></select><textarea id="pf-g-${key}" class="code" rows="2">${esc((pr.gates?.[key] || []).join("\n"))}</textarea><p class="hint">${hint}</p></div>`).join("")}
    </div></details>
    <div><label for="pf-g-sens">Sensitive code</label><input id="pf-g-sens" class="path" type="text" value="${esc((pr.gates?.sensitive || []).join(", "))}" placeholder="auth, token, sync, package.json"><p class="hint">Words in file paths, separated by commas. Touching one adds an adversarial review and a security check.</p></div>
    <details class="adv"><summary>Quick changes</summary>
      <label><input id="pf-quick" type="checkbox" ${pr.fast_lane?.off ? "" : "checked"}> Allow quick changes</label><p class="hint">When on, new direct tasks start coding right away unless you choose Full process.</p>
      <div class="two"><div><label for="pf-quick-lines">Maximum changed lines</label><input id="pf-quick-lines" type="number" min="1" required value="${esc(pr.fast_lane?.lines ?? 40)}"><p class="hint">Count additions and deletions together. Larger changes get the full checks.</p></div>
      <div><label for="pf-quick-files">Maximum changed files</label><input id="pf-quick-files" type="number" min="1" required value="${esc(pr.fast_lane?.files ?? 3)}"><p class="hint">Touching more files switches the task to full checks. Sensitive changes always get full checks.</p></div></div></details>
    ${retentionField(pr)}
    <div><label for="pf-checks">Checks</label><textarea id="pf-checks" class="code" rows="3" placeholder="One command per line">${esc((pr.checks || []).join("\n"))}</textarea><p class="hint">Extra commands Foreman runs itself after every change.</p><label><input type="checkbox" id="pf-checks-serial" ${pr.checks_one_at_a_time ? "checked" : ""}> Run this project's checks one at a time</label></div>
    <div><label for="pf-overlap">When two tasks change the same file</label><select id="pf-overlap" aria-describedby="pf-overlap-hint"><option value="strict" ${pr.overlap_hold === "strict" ? "selected" : ""}>Strict: wait for any shared file</option><option value="balanced" ${!pr.overlap_hold || pr.overlap_hold === "balanced" ? "selected" : ""}>Balanced: wait only for risky overlaps</option><option value="off" ${pr.overlap_hold === "off" ? "selected" : ""}>Off: never wait for shared files</option></select><p class="hint" id="pf-overlap-hint">Balanced waits when a shared file is sensitive, both tasks are large, both change the same area, or the other task is landing.</p></div>
    </section><section class="card form"><h2>Trying it yourself</h2><p class="hint">The buttons you get on a finished task.</p>
    <div><label for="pf-try">Try it</label><textarea id="pf-try" class="code" rows="3" placeholder="iPhone | just sim-iphone | npx expo start --dev-client">${esc((pr.try || []).map((x) => [x.name, x.full, x.fast || "", x.native?.join(", ") || ""].join(" | ")).join("\n"))}</textarea><p class="hint">One line per button: name | command that builds and runs the app | optional faster command that only loads the code into an app that is already installed | optional native paths, separated by commas. Leave the last field empty to use detected defaults. {port} is filled with a free local port when Try-it starts.</p></div>
    </section><section class="card form"><h2>Releases</h2><p class="hint">Cutting a build from the project's Release page.</p>
    <div><label for="pf-release">Release command</label><input id="pf-release" class="path" type="text" value="${esc(pr.release || "")}" placeholder="cd ios && bundle exec fastlane beta"><p class="hint">Builds and uploads a release. Foreman runs it in its own clean copy of the base branch, pushes the version commit it makes, then updates the Jira tickets that went out. Leave empty to update Jira at Accept instead.</p></div>
    <div><label for="pf-release-checks">Extra checks before a release</label><textarea id="pf-release-checks" rows="3" placeholder='security find-identity -v -p codesigning | grep -q "Apple Distribution"'>${esc((pr.release_checks || []).join("\n"))}</textarea><p class="hint">Enter one read-only command per line. These run when you open the Release page, check again or cut a release. Exit 0 passes. Any other exit stops the cut. Leave empty to use only the standard checks.</p></div>
    <div><label for="pf-release-style">Style for tester notes</label><textarea id="pf-release-style" rows="2" maxlength="2000" placeholder="Short, friendly, English. Max 10 lines.">${esc(pr.release_style || "")}</textarea><p class="hint">Set the length, tone or language for notes on the Release page. Leave empty for short plain English.</p></div>
    <div><label for="pf-exports">Things to make for a release</label><textarea id="pf-exports" class="code" rows="2" placeholder="a simulator build | just sim-package | dist/sim/app.zip">${esc((pr.exports || []).map((x) => [x.name, x.command, x.file].join(" | ")).join("\n"))}</textarea><p class="hint">One line per button on the Release page: name | command | the file it produces (a path inside the project). If the command prints the file's path as its last line, Foreman uses that.</p></div>
    </section></div></details>
    <section class="card form"><h2>Agents</h2>
    <div><label for="pf-agent">Usual coder</label><select id="pf-agent"><option value="codex" ${pr.agent === "codex" ? "selected" : ""}>Codex</option><option value="claude" ${pr.agent === "claude" ? "selected" : ""}>Claude</option></select></div>
    <div><label for="pf-shared-mode">Shared rules file</label><select id="pf-shared-mode"><option value="auto" ${pr.shared_rules === undefined ? "selected" : ""}>Use the detected workspace file</option><option value="file" ${pr.shared_rules ? "selected" : ""}>Choose a file</option><option value="off" ${pr.shared_rules === "" ? "selected" : ""}>Turn shared rules off</option></select><input id="pf-shared-rules" class="path" type="text" aria-label="Shared rules file path" value="${esc(pr.shared_rules || "")}" placeholder="Absolute path, for example /Users/you/Development/Workspace/AGENTS.md"><p class="hint">${pr.shared_rules_default ? `Detected default: ${esc(pr.shared_rules_default)}.` : "The default is AGENTS.md in the folder above the project repository, when present."} Choose a file to use the path above. Agents read it before project rules.</p></div>
    <div><label for="pf-rules">Rules for agents</label><textarea id="pf-rules" rows="4" placeholder="Short, plain rules every agent should follow in this project.">${esc(pr.rules || "")}</textarea>
      ${pr.id ? `<div class="rule-help"><label for="pf-rule-ask">Get help writing a rule</label>
        <div class="field-row"><input id="pf-rule-ask" type="text" placeholder="Say it in your own words, e.g. leave the assets folder alone except the database"><button type="button" id="pf-rule-go">Draft a rule</button></div>
        <p class="hint">An agent looks at the project (read only) and writes the rule. It may ask you a question first. Nothing is kept until you add the rule and save these settings.</p>
        <div id="pf-rule-out"></div></div>` : ""}</div>
    </section>${pr.id ? '<section class="card form"><h2>Jira connection</h2><div id="pf-jira-connection"></div></section>' : ''}
    ${pr.id ? "" : '<p class="hint">After adding this project, connect Jira in Project settings.</p>'}
    <section class="card form" id="pf-jira-tickets" hidden><h2>Jira tickets</h2><p class="hint">Link this project to Jira and choose what Foreman changes on a ticket.</p>
    <div><label for="pf-jira">Jira project keys</label><input id="pf-jira" class="path" type="text" value="${esc(jiraKeys(pr.jira).join(", "))}" placeholder="Optional, for example HELP"><p class="hint">One key, or several separated by commas. Each key gets its own choices below; save after adding a key to set them.</p><div id="pf-jira-pick"></div></div>
    <div id="pf-jira-opts"></div>
    </section>${pr.id ? '<section class="card form"><h2>Telegram</h2><p class="hint">Choose a bot and pair this project with a chat.</p><div id="pf-tg-connection"></div></section>' : ''}`;
}
// A Jira ticket shown in place: what the reporter wrote, their comments and screenshots.
// For a ticket whose work is already done elsewhere: apply the project's "finished" Jira choices without a task.
function markDoneHtml(pv, key) {
  const j = pv.data?.project?.jira || {}, n = pv.data?.next_build, k = esc(key), busy = pv.marking === key;
  const does = [j.done_status && `moves it to ${esc(j.done_status)}`, j.done_assignee && `assigns it to ${esc(j.done_assignee_name || "the person you chose")}`].filter(Boolean);
  if (!does.length) return `<p class="hint">To mark a ticket as already implemented, first choose its finished status in <a href="/p/${esc(pv.p)}/settings">Project settings</a>.</p>`;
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

// "Get help writing a rule": a short back-and-forth with a read-only agent; the result lands in the Rules box.
function wireRuleHelp(p) {
  const ask = document.getElementById("pf-rule-ask"), go = document.getElementById("pf-rule-go"), out = document.getElementById("pf-rule-out"), rules = document.getElementById("pf-rules");
  if (!ask) return;
  let said = [];
  const send = async () => {
    const text = ask.value.trim(); if (!text || go.disabled) return;
    said.push("Owner: " + text); go.disabled = true; go.textContent = "Thinking…";
    const draft = document.getElementById("pf-rule-draft")?.value || "";
    try {
      const r = await api(`/api/projects/${encodeURIComponent(p)}/rules/draft`, { method: "POST", body: { ask: said.join("\n"), draft, rules: rules.value } });
      ask.value = "";
      if (r.question) { said.push("Agent asked: " + r.question); out.innerHTML = `<p><strong>The agent asks:</strong> ${esc(r.question)}</p><p class="hint">Answer in the box above and press Draft a rule.</p>`; ask.focus(); }
      else {
        out.innerHTML = `<label for="pf-rule-draft">Draft rule</label><textarea id="pf-rule-draft" rows="4">${esc(r.rule)}</textarea>
          <div class="actions"><button type="button" class="primary" id="pf-rule-add">Add to rules</button><button type="button" class="quiet" id="pf-rule-drop">Discard</button></div>
          <p class="hint">Want it different? Edit it here, or say what to change in the box above and press Draft a rule again.</p>`;
        document.getElementById("pf-rule-add").onclick = () => { rules.value = [rules.value.trim(), document.getElementById("pf-rule-draft").value.trim()].filter(Boolean).join("\n\n"); out.innerHTML = `<p class="ok-line">Added. Save project settings to keep it.</p>`; said = []; };
        document.getElementById("pf-rule-drop").onclick = () => { out.innerHTML = ""; said = []; };
      }
    } catch (e) { said.pop(); out.innerHTML = `<p class="inline-error" role="alert">${esc(e.message)}</p>`; }
    go.disabled = false; go.textContent = "Draft a rule";
  };
  go.addEventListener("click", send);
  ask.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); send(); } });
}

// Each connection saves separately, so editing a bot never submits the project fields.
async function paintProjectConnections(p) {
  const jiraEl = document.getElementById("pf-jira-connection"), tgEl = document.getElementById("pf-tg-connection");
  if (!jiraEl || !tgEl) return;
  const base = `/api/projects/${encodeURIComponent(p)}`;
  let connections, others;
  try {
    connections = await api(base + "/connections");
    const projects = (await api("/api/projects")).projects.filter((pr) => pr.id !== p);
    others = await Promise.all(projects.map(async (pr) => ({ ...pr, connections: await api(`/api/projects/${encodeURIComponent(pr.id)}/connections`) })));
  } catch (ex) {
    if (!jiraEl.dataset.state) patch(jiraEl, `<p class="inline-error" role="alert">${esc(ex.message)}</p>`);
    return;
  }
  // Ignore responses for a page that has been left while requests were in flight.
  if (document.getElementById("pf-jira-connection") !== jiraEl) return;
  const draw = (el, state, html, wire) => {
    const key = JSON.stringify(state);
    if (el.dataset.state === key) return;
    el.dataset.state = key; patch(el, html); wire();
  };
  const fail = (id, ex) => { const el = document.getElementById(id); if (el) { el.textContent = ex.message; el.hidden = false; } };
  const save = async (button, path, body, error, after) => {
    const label = button.textContent; button.disabled = true; button.textContent = "Saving…";
    document.getElementById(error).hidden = true;
    try {
      await api(base + path, { method: body === null ? "DELETE" : "PUT", ...(body === null ? {} : { body }) });
      await paintProjectConnections(p);
      if (after) await after();
    } catch (ex) { fail(error, ex); button.disabled = false; button.textContent = label; }
  };
  const select = (id, label, list) => list.length ? `<div><label for="${id}">${label}</label><div class="field-row"><select id="${id}">${list.map((pr) => `<option value="${esc(pr.id)}">${esc(pr.name)}</option>`).join("")}</select><button type="button" id="${id}-use">${label}</button></div></div>` : "";
  const j = connections.jira, jiraPeers = others.filter((pr) => pr.connections.jira.configured);
  const tickets = document.getElementById("pf-jira-tickets");
  if (tickets) tickets.hidden = !j.configured;
  draw(jiraEl, [j, jiraPeers.map((pr) => [pr.id, pr.name])], `<div class="form">
    ${j.configured ? `<p>Connected to <strong>${esc(j.site)}</strong> as ${esc(j.email)}.</p><div class="actions flush"><button type="button" id="j-off">Disconnect Jira</button></div>` : `
      <div class="two"><div><label for="j-site">Site</label><input id="j-site" type="text" placeholder="yourname.atlassian.net" data-keep="j-site"></div><div><label for="j-email">Email</label><input id="j-email" type="text" data-keep="j-email"></div></div>
      <div><label for="j-token">API token</label><input id="j-token" type="password" autocomplete="off" data-keep="j-token"><p class="hint">Create one at id.atlassian.com under Security, API tokens. It is stored only in a private file on this Mac.</p></div>
      <div class="actions flush"><button type="button" class="primary" id="j-save">Connect Jira</button></div>
      ${select("j-same", "Use the same Jira connection as", jiraPeers)}`}
    <p class="inline-error" id="j-err" role="alert" hidden></p></div>`, () => {
    const after = async () => { document.getElementById("pf-jira-pick").innerHTML = ""; await paintJiraPicker(p); const pr = (await api(base)).project; await paintJiraOptions(p, pr.jira); };
    bind(document.getElementById("j-save"), "click", (e) => save(e.target, "/jira/connection", { site: "https://" + document.getElementById("j-site").value.trim().replace(/^https?:\/\//, "").replace(/\/.*$/, ""), email: document.getElementById("j-email").value.trim(), token: document.getElementById("j-token").value }, "j-err", after));
    bind(document.getElementById("j-same-use"), "click", (e) => save(e.target, "/jira/connection", { same_as: document.getElementById("j-same").value }, "j-err", after));
    bind(document.getElementById("j-off"), "click", (e) => save(e.target, "/jira/connection", null, "j-err", after));
  });
  const tg = connections.telegram, botPeers = others.filter((pr) => pr.connections.telegram.configured);
  draw(tgEl, [tg, botPeers.map((pr) => [pr.id, pr.name])], `<div class="form">
    ${tg.configured ? tg.paired ? `<p>Connected as <strong>@${esc(tg.bot_username)}</strong> in ${esc(tg.chat_title)}.</p>` : `
      <p>In Telegram, send this to <strong>@${esc(tg.bot_username)}</strong> in the chat for this project:</p><div class="prose"><pre><code>/pair ${esc(tg.pairing_code)}</code></pre></div>
      <div class="actions flush"><button type="button" id="tg-done">Check pairing</button></div>` : `
      <div><label for="tg-token">Bot token</label><input id="tg-token" type="password" autocomplete="off" data-keep="tg-token"><p class="hint">Message @BotFather in Telegram and send /newbot to create a bot. For a topic per project, add it to a group with Topics turned on and make it an admin.</p></div>
      <div class="actions flush"><button type="button" class="primary" id="tg-save">Connect this bot</button></div>
      ${select("tg-same", "Use the same bot as", botPeers)}`}
    ${tg.shares_bot_with?.length ? `<p class="hint">Shares a bot with ${tg.shares_bot_with.map((id) => esc(projectName(id))).join(", ")}.</p>` : ""}
    ${tg.configured ? '<div class="actions flush"><button type="button" id="tg-off">Disconnect Telegram</button></div>' : ""}
    <p class="inline-error" id="tg-err" role="alert" hidden></p></div>`, () => {
    bind(document.getElementById("tg-save"), "click", (e) => save(e.target, "/telegram", { token: document.getElementById("tg-token").value }, "tg-err"));
    bind(document.getElementById("tg-same-use"), "click", (e) => save(e.target, "/telegram", { same_as: document.getElementById("tg-same").value }, "tg-err"));
    bind(document.getElementById("tg-off"), "click", (e) => save(e.target, "/telegram", null, "tg-err"));
    bind(document.getElementById("tg-done"), "click", async (e) => {
      const button = e.target; button.disabled = true; button.textContent = "Checking…";
      try {
        const result = await api(base + "/connections");
        if (!result.telegram.paired) throw new Error("Foreman hasn't seen the pairing message yet. Send it, then check again.");
        await paintProjectConnections(p);
      } catch (ex) { fail("tg-err", ex); button.disabled = false; button.textContent = "Check pairing"; }
    });
  });
}

// Jira workflow choices for a linked project: the only things Foreman ever writes to a ticket.
// The Jira projects the connected account can see, as tick boxes that fill the keys box.
async function paintJiraPicker(p) {
  const el = document.getElementById("pf-jira-pick"), box = document.getElementById("pf-jira"); if (!el || !box) return;
  let list; try { list = (await api(`/api/projects/${encodeURIComponent(p)}/jira/projects`)).projects; } catch { return; }
  if (!list.length) return;
  const chosen = () => box.value.toUpperCase().split(/[\s,]+/).filter(Boolean);
  const draw = () => { const on = chosen(); el.innerHTML = `<p class="hint">Or pick from your Jira projects:</p>${list.map((j) => `<label class="pick"><input type="checkbox" value="${esc(j.key)}" ${on.includes(j.key.toUpperCase()) ? "checked" : ""}> <strong>${esc(j.key)}</strong> ${esc(j.name)}</label>`).join("")}`; };
  draw();
  el.onchange = (e) => { const k = e.target.value.toUpperCase(), on = chosen().filter((x) => x !== k); if (e.target.checked) on.push(k); box.value = on.join(", "); };
  box.oninput = draw;
}
const jiraKeys = (jira) => (jira?.project ? [jira.project, ...(jira.also || []).map((f) => f.project)] : []);
let savedJiraFlows = {}; // what is stored, so a key whose choices could not be shown keeps them on save
async function paintJiraOptions(p, jira) {
  const el = document.getElementById("pf-jira-opts"); if (!el || !jira?.project) return;
  const all = [jira, ...(jira.also || [])];
  savedJiraFlows = Object.fromEntries(all.map((f) => [f.project.toUpperCase(), { start_status: f.start_status, done_status: f.done_status, done_assignee: f.done_assignee, done_assignee_name: f.done_assignee_name }]));
  el.innerHTML = all.map((f) => `<section class="form workflow"><h3>${esc(f.project)} tickets</h3><div class="form" id="pf-jira-opts-${esc(f.project.toUpperCase())}"><p class="hint">Loading the choices for ${esc(f.project)}…</p></div></section>`).join("");
  await Promise.all(all.map((f) => paintJiraFlow(p, f)));
}
async function paintJiraFlow(p, jira) {
  const K = jira.project.toUpperCase(), el = document.getElementById("pf-jira-opts-" + K); if (!el) return;
  try {
    const o = await api(`/api/projects/${encodeURIComponent(p)}/jira/options?key=${encodeURIComponent(jira.project)}`);
    const sel = (id, label, hint, items, cur, none) => `<div><label for="${id}">${label}</label><select id="${id}"><option value="">${none}</option>${items.map((i) => `<option value="${esc(i.value)}" ${i.value === cur ? "selected" : ""}>${esc(i.name)}</option>`).join("")}</select><p class="hint">${hint}</p></div>`;
    const st = o.statuses.map((x) => ({ value: x.name, name: x.name })), people = o.assignees.map((x) => ({ value: x.accountId, name: x.name }));
    el.innerHTML = `<div class="two">${sel("pf-jstart-" + K, "When work starts, move the ticket to", "Leave unset to not touch the ticket at the start.", st, jira.start_status, "Leave it alone")}
      ${sel("pf-jdone-" + K, "When you accept, move the ticket to", "Applied after the merge and push succeed, or when the release is cut if this project has a release command.", st, jira.done_status, "Leave it alone")}</div>
      ${sel("pf-jdone-who-" + K, "And assign it to", "Foreman also adds one internal note with the build number you give at Accept. Nothing else is written to Jira.", people, jira.done_assignee, "Leave the assignee")}`;
  } catch (e) { el.innerHTML = `<p class="hint">Ticket workflow choices appear here once Jira is connected. ${esc(e.message)}</p>`; }
}
function readProjectFields(prepare) {
  const v = (id) => document.getElementById(id).value.trim(), jira = v("pf-jira").toUpperCase();
  const pick = (id) => document.getElementById(id)?.value || undefined;
  const keys = [...new Set(jira.split(/[\s,]+/).filter(Boolean))];
  const flowOf = (K) => { const who = document.getElementById("pf-jdone-who-" + K); return who ? { start_status: pick("pf-jstart-" + K), done_status: pick("pf-jdone-" + K), done_assignee: who.value || undefined, done_assignee_name: who.value ? who.selectedOptions[0].textContent : undefined } : (savedJiraFlows[K] || {}); };
  const flow = keys.length ? { ...flowOf(keys[0]), ...(keys.length > 1 ? { also: keys.slice(1).map((K) => ({ project: K, ...flowOf(K) })) } : {}) } : {};
  return { fast_lane: { off: !document.getElementById("pf-quick").checked, lines: Number(v("pf-quick-lines")), files: Number(v("pf-quick-files")) }, keep_local_base: document.getElementById("pf-keep-local").checked, keep_release_cache: document.getElementById("pf-keep-release-cache").checked, keep_finished_days: Number(v("pf-keep-finished")), overlap_hold: v("pf-overlap"), checks_one_at_a_time: document.getElementById("pf-checks-serial").checked, plan_critic: document.getElementById("pf-plan-critic").checked, research_web: document.getElementById("pf-research-web").checked, research_budget: { minutes: Number(v("pf-research-minutes")), tokens: Number(v("pf-research-tokens")) }, model_rules: { research: readModelRule("research") }, name: v("pf-name"), base: v("pf-base"), setup: v("pf-setup"), checks: v("pf-checks").split("\n").map((x) => x.trim()).filter(Boolean), agent: v("pf-agent"), rules: v("pf-rules"), shared_rules: v("pf-shared-mode") === "off" ? "" : v("pf-shared-mode") === "file" ? v("pf-shared-rules") : null, ...(keys.length ? { jira: { project: keys[0], ...flow } } : {}),
    build_gate: { enabled: document.getElementById("pf-build-enabled").checked, command: v("pf-build-command") },
    prepare: { generated_from: prepare?.generated_from, ...Object.fromEntries([["packages", "pf-packages"], ["pods", "pf-pods"], ["generated", "pf-generated"]].filter(([, id]) => v(id)).map(([key, id]) => [key, v(id).split(",").map(x => x.trim()).filter(Boolean)])), ...(v("pf-install") ? { install_command: v("pf-install") } : {}), ...(v("pf-pod-command") ? { pod_command: v("pf-pod-command") } : {}), ...(v("pf-build-dir") ? { build_dir: v("pf-build-dir") } : {}) },
    ...((document.querySelector("[data-agent-path]") || v("pf-protected").trim()) ? { share_agents: Object.fromEntries([...document.querySelectorAll("[data-agent-path]")].map(box => [box.dataset.agentPath, box.checked]).concat(v("pf-protected").split("\n").map(path => path.trim()).filter(Boolean).map(path => [path, false]))) } : {}),
    share: v("pf-share").split("\n").map((x) => x.trim()).filter(Boolean),
    release: v("pf-release"),
    release_checks: v("pf-release-checks").split("\n").map(line => line.trim()).filter(Boolean),
    release_style: v("pf-release-style"),
    ...(document.querySelector('input[name="pf-color"]:checked') ? { color: document.querySelector('input[name="pf-color"]:checked').value } : {}),
    exports: v("pf-exports").split("\n").map((l) => l.split("|").map((x) => x.trim())).filter((x) => x[0] && x[1] && x[2]).map(([name, command, file]) => ({ name, command, file })),
    try: v("pf-try").split("\n").map((l) => l.split("|").map((x) => x.trim())).filter((x) => x[0] && x[1]).map(([name, full, fast, native]) => ({ name, full, ...(fast ? { fast } : {}), ...(native ? { native: native.split(",").map(x => x.trim()).filter(Boolean) } : {}) })),
    gates: { ...(v("pf-test-files-at-once") ? { test_files_at_once: Number(v("pf-test-files-at-once")) } : {}), ...(v("pf-g-types") ? { types: v("pf-g-types") } : {}), ...(v("pf-g-lint") ? { lint: v("pf-g-lint") } : {}), ...(v("pf-g-tests") ? { tests: v("pf-g-tests") } : {}), ...(v("pf-g-tests_full") ? { tests_full: v("pf-g-tests_full") } : {}), tests_always: v("pf-g-tests_always").split("\n").map(x => x.trim()).filter(Boolean), tests_alone: v("pf-g-tests_alone").split("\n").map(x => x.trim()).filter(Boolean), sensitive: v("pf-g-sens").split(",").map((x) => x.trim()).filter(Boolean) } };
}

// Chats mounted on the current page; unmounted when the page changes.
const openChats = [];
function openChat(host, options) { const c = mountChat(host, { ...options, patch, onSeen: (scope, id, messages) => { if (chatFocused()) markSeen(scope, id, messages); } }); openChats.push(c); return c; }

// ---------- routing ----------
const routes = [
  [/^\/search$/, "search", []],
  [/^\/$/, "home", []], [/^\/p\/([^/]+)$/, "project", ["p"]], [/^\/p\/([^/]+)\/notes(?:\/([^/]+))?$/, "notes", ["p", "file"]],
  [/^\/p\/([^/]+)\/graph$/, "graph", ["p"]], [/^\/p\/([^/]+)\/context$/, "context", ["p"]], [/^\/t\/([^/]+)$/, "task", ["id"]], [/^\/usage$/, "usage", []],
  [/^\/projects\/new$/, "projectNew", []], [/^\/p\/([^/]+)\/settings$/, "projectEdit", ["p"]], [/^\/settings$/, "settings", []], [/^\/p\/([^/]+)\/tickets$/, "tickets", ["p"]], [/^\/p\/([^/]+)\/release$/, "release", ["p"]], [/^\/p\/([^/]+)\/chat$/, "projectChat", ["p"]],
];
let current = views.home;
async function render() {
  queued.clear();
  pending.clear();
  if (above) above.hidden = true;
  newItems.clear();
  revealItems.clear();
  updateNewItems();
  toggleRailSearch(false);
  const path = location.pathname;
  let name = "missing", params = {};
  for (const [re, v, keys] of routes) { const m = re.exec(path); if (m) { name = v; keys.forEach((k, i) => (params[k] = m[i + 1] && decodeURIComponent(m[i + 1]))); break; } }
  openChats.splice(0).forEach((c) => c.unmount());
  current.unmount?.();
  // A late fetch keeps its old receiver, even on navigation between two task URLs.
  const page = views[name] = { ...views[name], ticketReviews: new Map(), recentExtra: null, recentBusy: false, recentError: null };
  current = page;
  view.innerHTML = loadingLine;
  const paint = page.originalPaint ||= page.paint || (() => {});
  let loading = true;
  const commit = () => {
    if (current !== page) return;
    paintingPage = page;
    try { paint.call(page); } catch (error) { if (error !== blockedPaint) throw error; }
    finally { paintingPage = null; }
  };
  page.paint = () => {
    if (current !== page) return;
    if (loading || userTurn || !["home", "task", "project", "release", "usage"].includes(name)) { queued.delete(page); return holdAnchor(commit); }
    queuePaint(page, commit);
  };
  paintNav();
  try { await current.load(params); seenOpenChats(); paintTheme(); }
  catch (error) {
    if (current === page && !uiStale()) view.innerHTML = `<p class="empty" role="alert">${esc(error.message)} Reload the page to try again.</p>`;
  }
  finally { loading = false; showStale(); }
}
function go(url) { if (url !== location.pathname + location.search + location.hash) history.pushState(null, "", url); render().then(() => { (view.querySelector("#knowledge-query[autofocus]") || view).focus({ preventScroll: true }); const anchor = location.hash && document.getElementById(location.hash.slice(1)); if (anchor) anchor.scrollIntoView(); else scrollTo(0, 0); }); }
addEventListener("popstate", render);

function paintNav() { return holdAnchor(updateNav); }
function updateNav() {
  document.getElementById("update-notice").hidden = !uiStale();
  document.getElementById("test-copy-notice").hidden = store.overview.worker_enabled !== false;
  const path = location.pathname;
  const cur = (on) => (on ? 'aria-current="page"' : "");
  const n = store.overview.needs_you.length + (store.overview.waiting?.length || 0);
  patch(nav, `<a href="/" ${cur(path === "/" || path.startsWith("/p/") || path.startsWith("/t/") || path.startsWith("/projects"))}>Board${unreadTotal() ? `<span class="dot-new" role="img" aria-label="${unreadTotal()} new replies"></span>` : ""}${n ? `<span class="count" aria-label="${n} need you">${n}</span>` : ""}</a>
    <a href="/usage" ${cur(path.startsWith("/usage"))}>Usage</a>
    <a href="/settings" ${cur(path.startsWith("/settings"))}>Settings</a>`);
}

// ---------- theme ----------
function theme() { try { return localStorage.getItem("foreman-theme") || "system"; } catch { return "system"; } }
function setTheme(t) {
  try { t === "system" ? localStorage.removeItem("foreman-theme") : localStorage.setItem("foreman-theme", t); } catch {}
  if (t === "system") delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = t;
  paintTheme();
}
function paintTheme() { const t = theme(); document.querySelectorAll("[data-theme-set]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.themeSet === t))); }
document.addEventListener("click", (e) => { const b = e.target.closest("[data-theme-set]"); if (b) setTheme(b.dataset.themeSet); });
const themeControl = () => `<div class="theme" role="group" aria-label="Theme"><button type="button" data-theme-set="system">System</button><button type="button" data-theme-set="light">Light</button><button type="button" data-theme-set="dark">Dark</button></div>`;

// Reply attention stays in this browser, independently of agent progress.
function readChatStorage(key, fallback) { try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch { return fallback; } }
const chatSeen = readChatStorage("foreman-chat-seen", {});
const chatUnread = readChatStorage("foreman-chat-unread", {});
const replyIds = new Set();
const replyToasts = new Map();
const toastHost = document.createElement("div");
toastHost.className = "toasts"; toastHost.setAttribute("role", "status"); toastHost.setAttribute("aria-live", "polite"); document.body.append(toastHost);
const chatFocused = () => document.visibilityState === "visible" && document.hasFocus();
const unreadFor = (scope, id) => chatUnread[scope + ":" + id]?.n || 0;
const unreadTotal = () => Object.values(chatUnread).reduce((n, entry) => n + entry.n, 0);
const replyMarker = (id) => unreadFor("task", id) ? '<span class="state tone-info">New reply</span>' : "";
function alertsOn() { try { return localStorage.getItem("foreman-chat-alerts") !== "off"; } catch { return true; } }
function saveChatState() { try { localStorage.setItem("foreman-chat-seen", JSON.stringify(chatSeen)); localStorage.setItem("foreman-chat-unread", JSON.stringify(chatUnread)); } catch {} }
function replyTitle() {
  const base = document.title.replace(/^\(\d+\) /, "").replace(/ \(\d+\)$/, "");
  const count = !chatFocused() && unreadTotal() ? `(${unreadTotal()})` : "";
  const title = current === views.task ? base + (count ? " " + count : "") : (count ? count + " " : "") + base;
  if (title !== document.title) document.title = title;
}
new MutationObserver(replyTitle).observe(document.querySelector("title"), { childList: true, subtree: true, characterData: true });
function dismissToast(key) {
  const entry = replyToasts.get(key); if (!entry) return;
  clearTimeout(entry.timer); entry.el?.remove(); replyToasts.delete(key); paintToasts();
}
function paintToasts() {
  toastHost.querySelector(".toast-more")?.remove();
  [...replyToasts].forEach(([key, entry], i) => {
    if (i >= 3) return;
    if (!entry.el) {
      const el = document.createElement("div"); el.className = "reply-toast"; entry.el = el;
      el.addEventListener("pointerenter", () => clearTimeout(entry.timer));
      el.addEventListener("focusin", () => clearTimeout(entry.timer));
      const resume = () => { clearTimeout(entry.timer); if (!el.matches(":hover") && !el.contains(document.activeElement)) entry.timer = setTimeout(() => dismissToast(key), 12000); };
      entry.resume = resume;
      el.addEventListener("pointerleave", resume); el.addEventListener("focusout", () => setTimeout(resume));
      el.innerHTML = `<a href="${esc(entry.url)}"><strong>Reply in ${entry.scope === "task" ? tnum(entry.id) + esc(knownTasks.get(entry.id)?.title || "Task") : esc(entry.title)}</strong><span>${esc(entry.preview)}</span><span class="hint">${entry.n} new ${entry.n === 1 ? "reply" : "replies"}</span></a><button type="button">Dismiss</button>`;
      el.querySelector("button").addEventListener("click", () => dismissToast(key));
      toastHost.append(el); resume();
    } else {
      entry.el.querySelector("a > span").textContent = entry.preview;
      entry.el.querySelector(".hint").textContent = `${entry.n} new ${entry.n === 1 ? "reply" : "replies"}`;
    }
  });
  if (replyToasts.size > 3) { const more = document.createElement("p"); more.className = "toast-more"; more.textContent = `and ${replyToasts.size - 3} more`; toastHost.append(more); }
}
function markSeen(scope, id, messages = []) {
  const key = scope + ":" + id;
  const hadUnread = !!chatUnread[key];
  const times = (messages || []).filter((m) => m.role === "agent" && m.state === "answered").map((m) => m.t);
  chatSeen[key] = [chatSeen[key] || "", chatUnread[key]?.t || "", ...times].sort().at(-1);
  delete chatUnread[key]; saveChatState(); dismissToast(key); paintNav(); replyTitle();
  if (hadUnread) current.paint?.();
}
function onChatReply({ scope, id, message }) {
  if (message.role !== "agent" || message.state !== "answered") return;
  const key = scope + ":" + id, identity = key + ":" + message.id;
  if (replyIds.has(identity) || message.t <= (chatSeen[key] || "") || (chatUnread[key]?.messageIds || [chatUnread[key]?.messageId]).includes(message.id)) return;
  replyIds.add(identity);
  if (isOpen(scope, id) && chatFocused()) { markSeen(scope, id, [message]); return; }
  const title = scope === "project" ? "Project chat, " + projectName(id) : id + ": " + (knownTasks.get(id)?.title || "Task");
  const preview = message.text.replace(/!?(\[([^\]]*)\])\([^)]*\)/g, "$2").replace(/[`*_#>~]/g, "").replace(/\s+/g, " ").slice(0, 120);
  const url = scope === "project" ? `/p/${encodeURIComponent(id)}/chat` : `/t/${encodeURIComponent(id)}#conversation`;
  const entry = { t: message.t, scope, id, title, preview, n: unreadFor(scope, id) + 1, messageId: message.id, messageIds: [...(chatUnread[key]?.messageIds || [chatUnread[key]?.messageId].filter(Boolean)), message.id], url };
  chatUnread[key] = entry; saveChatState(); paintNav(); current.paint?.(); replyTitle();
  if (!alertsOn()) return;
  const toast = replyToasts.get(key);
  if (toast) { Object.assign(toast, entry); toast.resume?.(); } else replyToasts.set(key, { ...entry });
  paintToasts();
  if (!chatFocused() && "Notification" in window && Notification.permission === "granted") {
    try { const notification = new Notification("Foreman: reply in " + title, { body: preview, tag: key }); notification.onclick = () => { window.focus(); go(url); notification.close(); }; } catch {}
  }
}
function seenOpenChats() {
  if (chatFocused()) for (const entry of Object.values(chatUnread)) if (isOpen(entry.scope, entry.id)) markSeen(entry.scope, entry.id);
  replyTitle();
}
addEventListener("focus", () => views.task.checkConflicts());
addEventListener("focus", seenOpenChats); document.addEventListener("visibilitychange", seenOpenChats); addEventListener("blur", () => setTimeout(replyTitle));
function notificationStatus() {
  if (!("Notification" in window)) return { label: "Not supported", tone: "", hint: "This browser can only show reply pop-ups inside Foreman." };
  if (Notification.permission === "granted") return { label: "Notifications on", tone: " good", hint: "" };
  if (Notification.permission === "denied") return { label: "Blocked", tone: " bad", hint: "Allow notifications for this site in your browser settings." };
  return { label: "Notifications off", tone: " wait", hint: "Turn on notifications to see replies while Foreman is in the background.", canRequest: true };
}
function replySettings() {
  const { label, tone, hint, canRequest } = notificationStatus();
  return `<section class="card form"><div class="sec-head"><h2>Reply alerts</h2><span class="state${tone}" id="chat-notification-status" role="status">${label}</span></div>
    <label><input type="checkbox" id="chat-alerts" ${alertsOn() ? "checked" : ""}> Show reply pop-ups and allowed system notifications (saves immediately)</label>
    <button type="button" id="chat-notifications" ${canRequest ? "" : "hidden"}>Turn on notifications</button>
    <p class="hint" id="chat-notification-hint" ${hint ? "" : "hidden"}>${hint}</p></section>`;
}
document.addEventListener("change", (e) => {
  if (e.target.id !== "chat-alerts") return;
  try { localStorage.setItem("foreman-chat-alerts", e.target.checked ? "on" : "off"); } catch {}
  if (!e.target.checked) for (const key of [...replyToasts.keys()]) dismissToast(key);
});
document.addEventListener("click", async (e) => {
  if (!e.target.closest("#chat-notifications") || !("Notification" in window)) return;
  try { await Notification.requestPermission(); } catch {}
  const button = document.getElementById("chat-notifications");
  if (!button) return;
  const { label, tone, hint, canRequest } = notificationStatus();
  button.hidden = !canRequest;
  const status = document.getElementById("chat-notification-status");
  status.className = "state" + tone;
  status.textContent = label;
  const message = document.getElementById("chat-notification-hint");
  message.textContent = hint;
  message.hidden = !hint;
});

// ---------- live updates ----------
let loadedUi;
function uiStale() { return !!loadedUi && !!store.overview.ui_version && store.overview.ui_version !== loadedUi; }
const staleHtml = () => '<div class="card notice meta-line" role="status"><span>Foreman was updated. Reload to use the new version.</span><button type="button" class="primary" data-reload>Reload</button></div>';
function showStale() {
  if (uiStale()) holdAnchor(showStaleNotice);
}
function showStaleNotice() {
  for (const el of view.querySelectorAll("p.empty, .inline-error")) {
    if (el.matches("p.empty") ? el.textContent.trim() === "Loading…" : !el.hidden && el.textContent.trim()) el.outerHTML = staleHtml();
  }
  if (!view.innerHTML.trim()) view.innerHTML = staleHtml();
}
addEventListener("unhandledrejection", showStale);
addEventListener("error", showStale);
document.addEventListener("click", (e) => { if (e.target.closest("[data-reload]")) location.reload(); });
document.addEventListener("click", (e) => {
  const trigger = e.target.closest("[data-image-preview]");
  if (!trigger) return;
  const preview = trigger.querySelector("img");
  const dialog = document.createElement("dialog");
  dialog.className = "image-viewer";
  dialog.setAttribute("aria-label", preview.alt);
  dialog.innerHTML = `<form method="dialog"><button autofocus>Close image</button></form>
    <p class="hint" id="image-size-hint">Shown at original size. Scroll to see any part that does not fit.</p>
    <div class="image-scroll" tabindex="0" role="region" aria-label="Original-size image" aria-describedby="image-size-hint"></div>
    <p class="hint" role="status"></p>`;
  const image = document.createElement("img");
  image.alt = preview.alt;
  image.addEventListener("error", () => {
    dialog.querySelector("[role=status]").textContent = "This image could not be opened. Close the viewer and try again.";
  });
  image.src = preview.src;
  dialog.querySelector(".image-scroll").append(image);
  dialog.addEventListener("close", () => { dialog.remove(); trigger.focus(); });
  document.body.append(dialog);
  dialog.showModal();
});
document.addEventListener("click", (e) => {
  const after = document.querySelector("#c-after[open]");
  if (after && !after.contains(e.target)) after.open = false;
}, { capture: true });
let overviewDirty = true, overviewRequest, overviewError;
async function loadOverview() {
  if (!overviewRequest) {
    overviewDirty = false;
    overviewRequest = api("/api/overview").then(data => {
      store.overview = data;
      overviewError = null;
      loadedUi ??= data.ui_version;
      remember([...data.needs_you, ...data.running, ...data.recent]);
    }).catch(error => { overviewDirty = true; overviewError = error.message; }).finally(() => { overviewRequest = null; });
  }
  await overviewRequest;
  paintNav(); showStale();
}
let refreshTimer;
let refreshing = false, again = false;
async function refreshAll() {
  if (refreshing) { again = true; return; }
  refreshing = true;
  try {
    do {
      again = false;
      const page = current;
      await loadOverview();
      if (current === page) await page.refresh();
      showStale();
    } while (again);
  } finally { refreshing = false; }
}
const liveTasks = new Map();
const liveProjects = new Set();
let liveOverview = false, liveReconnect = false, liveRunning = false, liveReady = false, liveLast = 0;
function refreshSoon() {
  if (!liveReady || refreshTimer || liveRunning || document.hidden) return;
  refreshTimer = setTimeout(async () => {
    refreshTimer = null;
    if (document.hidden) return;
    const wait = scrollWait();
    if (wait) { refreshTimer = setTimeout(() => { refreshTimer = null; refreshSoon(); }, wait); return; }
    const page = current, changes = [...liveTasks.values()], projects = new Set(liveProjects), overview = liveOverview, reconnect = liveReconnect;
    liveTasks.clear(); liveProjects.clear(); liveOverview = liveReconnect = false;
    liveRunning = true; liveLast = Date.now();
    try {
      const listChanges = changes.filter(change => !change.detail_only);
      const refreshOverview = reconnect || overview || listChanges.length > 0;
      if (refreshOverview) await loadOverview();
      if (current !== page) return;
      if (document.hidden) { liveReconnect = true; return; }
      if (page === views.home) {
        if (!refreshOverview) return;
        if (reconnect || overview) await page.refresh();
        else {
          const visible = [...store.overview.needs_you, ...store.overview.running];
          await rememberDependencies(visible, visible);
          page.paint();
        }
      } else if (page === views.task) {
        if (reconnect || projects.has(page.data?.task?.project) || changes.some(({ id, project }) => !id && project === page.data?.task?.project ||
          id === page.id || page.data?.task?.after?.includes(id) ||
          page.data?.task?.batch?.items.includes(id) || page.data?.task?.research?.created?.includes(id))) {
          const related = changes.some(({ id }) => id !== page.id);
          await page.refresh(!reconnect && !related && !projects.has(page.data?.task?.project));
        }
      } else if (page === views.project) {
        const local = listChanges.some(({ id, project }) => project === page.p || page.data?.tasks.some(t => t.after?.includes(id)));
        if (reconnect || local || projects.has(page.p)) await page.refresh(!reconnect && !projects.has(page.p));
        else if (refreshOverview) page.paint();
      } else if (reconnect || overview || page.p && listChanges.some(({ project }) => project === page.p)) {
        await page.refresh();
      }
    } finally {
      liveRunning = false;
      if (liveTasks.size || liveOverview || liveReconnect) refreshSoon();
    }
  }, Math.max(120, liveLast + 1000 - Date.now()));
}

function connect() {
  const es = new EventSource("/api/stream");
  let connected = false;
  es.addEventListener("open", () => {
    linkState.textContent = "Live"; linkState.classList.remove("off");
    if (connected) { liveReconnect = overviewDirty = true; refreshSoon(); }
    connected = true;
  });
  es.addEventListener("task", e => {
    try {
      const change = JSON.parse(e.data);
      if (!change.detail_only) overviewDirty = true;
      else if (current !== views.task || current.id !== change.id) return;
      const key = change.id || change.project;
      if (!change.detail_only || !liveTasks.has(key)) liveTasks.set(key, change);
      refreshSoon();
    } catch {}
  });
  es.addEventListener("provider-notices", e => {
    const notices = JSON.parse(e.data);
    store.overview.notices = [...(store.overview.notices || []).filter(row => row.kind !== "provider"), ...notices];
    if (document.hidden) liveOverview = true;
    else if (current === views.home) current.paint();
  });
  es.addEventListener("overview", (e) => {
    try {
      const { ui_version, project } = JSON.parse(e.data);
      if (ui_version) { store.overview.ui_version = ui_version; showStale(); return; }
      if (project) liveProjects.add(project);
      liveOverview = overviewDirty = true; refreshSoon();
    } catch {}
  });
  es.addEventListener("activity", (e) => {
    try {
      const { id, text } = JSON.parse(e.data); const line = String(text ?? "").split("\n").find((l) => l.trim()) ?? ""; store.activity.set(id, line.length > 200 ? line.slice(0, 200).trimEnd() + "…" : line); // a tile shows one short sentence, never a command's whole output
      queuePaint("activity:" + id, () => {
        const nodes = document.querySelectorAll(`[data-activity="${CSS.escape(id)}"]`);
        if (nodes.length) nodes.forEach(node => patch(node, esc(store.activity.get(id))));
        else if (current === views.task && current.id === id && store.activity.get(id)) current.paint();
      });
    } catch {}
  });
  // A reply arriving between a keystroke and the end of its turn is still a live paint.
  es.addEventListener("chat", (e) => { userTurn = false; try { const data = JSON.parse(e.data); chatEvent(data); onChatReply(data); } catch {} });
  es.addEventListener("error", () => { linkState.textContent = "Reconnecting to Foreman…"; linkState.classList.add("off"); });
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && (liveTasks.size || liveOverview || liveReconnect)) refreshSoon();
});

async function start() {
  loadedUi = /\/assets\/([a-f0-9]{12})\/app\.js$/.exec(new URL(import.meta.url).pathname)?.[1];
  connect();
  const taskOrProject = /^\/(?:p|t)\/[^/]+$/.test(location.pathname);
  if (!taskOrProject && location.pathname !== "/") await loadOverview();
  const initialPage = render();
  const startingPage = current;
  if (taskOrProject) void loadOverview().then(() => {
    if (current === startingPage && (startingPage === views.project || startingPage === views.task) && startingPage.data) startingPage.paint();
  });
  liveReady = true;
  if (liveTasks.size || liveOverview || liveReconnect) refreshSoon();
  await initialPage;
}
void start();

export { view, store, esc, folderPath, api, patch, pc, pdot, projectName, wireTuningCards, allowanceSection, cacheUsage, section, tokens, dayLabel, tnum, knownTasks };
