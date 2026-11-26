// Foreman board. No build step: ES modules, server-sent events for live updates.
// Rule: every click answers at once (optimistic), the server confirms afterwards.

import { fitText, imagePreview } from "./ui-helpers.js";
import { esc, folderPath, api, when, timeOptions, dayLabel, clock, tokens, cacheUsage, webLinks, md, numberOptions, testFileLimits, section } from "./view-helpers.js";
import { installSuggestionLists, refreshSuggestionState, suggestionList } from "./suggested-tasks.js";

let chatModule, setupModule, buildErrors, insightsModule, featuresModule, mergeReviewModule;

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

const projectName = (id) => store.overview.projects.find((p) => p.id === id)?.name || id;

const hasPlan = t => t.has_plan ?? Boolean(t.plan?.trim());
const loadingLine = '<p class="empty" role="status">Loading…</p>';

const STATE_WORDS = {
  inbox: "Waiting to start", planning: "Planning", "plan-ready": "Plan ready for you", queued: "In line",
  running: "Working", checking: "Checking the work", ready: "Ready for you", landing: "Merging and pushing", decision: "Needs your decision", questions: "Has questions for you", stuck: "Stuck", done: "Done", cancelled: "Cancelled",
};
const LIVE = new Set(["planning", "running", "checking", "landing"]);
const stateWord = (t) => t.state === "done" && t.unlanded ? "Done (code not landed)" : (t.kind === "batch" && { running: "Planning the batch", ready: "Batch plan ready" }[t.state]) || (t.kind === "research" ? { running: "Researching", ready: "Report ready" }[t.state] : "") || STATE_WORDS[t.state] || t.state;
installSuggestionLists(api, stateWord);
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

// Re-render a region without losing what the owner is typing.
function showUndo(host, task) {
  const stuck = task.state === "stuck" && task.reverts;
  const visible = stuck || !task.feature && task.state === "done" && (task.undone || !task.reverts && (task.landed_commit || task.build));
  const key = JSON.stringify([task.id, task.state, task.undone, task.build, task.feature, task.needs_you_reason]);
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
      if ((match.hasAttribute("data-diff-host") && child.hasAttribute("data-diff-host")) || match.localName === "foreman-suggestions") continue;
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
  if (t.feature_work?.action === "try") return t.state === "ready" ? [{ key: "cancel", action: "cancel", label: "Close feature Try it", busy: "Closing…", quiet: true }] : [];
  if (t.feature_work && t.state === "done") return [];
  if (t.state === "ready") return [
    { key: "accept", action: "accept", label: "Accept", busy: "Accepting…", primary: true, ...buildBox(t) },
    ...(!t.feature_work ? [{ key: "request-changes", action: "request-changes", label: "Request changes", busy: "Sending…", note: "What should be different?", send: "Send it back" }] : []),
    { key: "cancel", action: "cancel", label: "Cancel and clean up", busy: "Cancelling…", quiet: true },
  ];
  if (t.state === "stuck") {
    if (t.proposal_id && /changed since this proposal/.test(t.needs_you_reason || "")) return [
      { key: "refresh-proposals", action: "retry", label: "Apply the proposals that still fit and refresh the others", busy: "Checking approved changes…", primary: true },
      { key: "cancel", action: "cancel", label: "Cancel and clean up", busy: "Cancelling…", quiet: true },
    ];
    const push = t.landing && t.needs_you_reason?.startsWith("The push was rejected:");
    const list = [
      { key: "retry", action: "retry", label: push ? "Push again" : "Try again", busy: push ? "Pushing…" : "Starting again…", primary: true, hint: push && "Pushes the accepted work again. Nothing is coded again." },
      { key: "retry-note", action: "retry", label: "Try again with a note", busy: "Starting again…", note: "What should it know this time?", send: "Try again with this note" },
    ];
    if (t.merge_review) {
      list[0].primary = false;
      list[1] = { ...list[1], label: "Ask for a different merge", note: "What should the merge do differently?", send: "Request a different merge" };
      list.unshift({ key: "use-resolution", action: "use-resolution", label: "Approve this result and land", busy: "Applying…", primary: true },
        { key: "resolve-myself", action: "resolve-myself", label: "I'll resolve it myself", busy: "Saving…" });
    }
    if (!push && /budget|time|token/i.test(t.needs_you_reason || "")) list.unshift({ key: "more-budget", action: "more-budget", label: "Give it more time", busy: "Continuing…", primary: !t.merge_review }), (list[1].primary = Boolean(t.merge_review));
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
  else if (!targets.length) body = `<p class="soft">No way to try this project is set up yet. <a href="/p/${esc(t.project)}/settings?section=release">Add a Try-it command in Project settings</a>.</p>`;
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
function resetConsolePoll() { consolePoll = null; }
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
    ${i.storage ? setupModule.buildStorageHtml(i.project, i.storage, folderPath) : ""}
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
  const rows = last.findings.map((f, i) => `<li><div><strong>${esc(f.priority)}</strong> ${f.file ? `<code>${esc(f.file)}</code>` : ""} ${esc(f.text)}
    ${selectable ? `<label><input type="checkbox" data-review-pick="${i}" data-review-gate="${esc(gate)}" data-review-task="${esc(taskId)}" ${omitted?.has(f.id) ? "" : "checked"}> Fix this</label>` : ""}</div></li>`);
  return `<div class="card prose"><h3>${gate === "security" ? "Security review" : "Adversarial review"}</h3>
    ${rows.length ? `<ul class="rows">${rows.slice(0,5).join("")}</ul>${rows.length > 5 ? `<details class="adv"><summary>Show all ${rows.length} findings</summary><ul class="rows">${rows.slice(5).join("")}</ul></details>` : ""}
    ${selectable ? '<p class="hint">Keep findings ticked to fix them here. Untick the ones to move to a follow-up.</p>' : ""}` : '<p class="empty">This round passed with no blocking findings.</p>'}
    ${last.notes.length ? `<details class="adv"><summary>Follow-up notes (${last.notes.length})</summary>${suggestionList("tasks", taskId, "review", gate + "-" + last.round)}</details>` : ""}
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
const buildBox = (t) => (!t.feature && t.jira_key && !store.overview?.projects?.find((p) => p.id === t.project)?.release ? { note: `Build number where ${t.jira_key} is resolved (optional)`, send: "Accept, merge and push", optional: true, field: "build", oneLine: true } : {});

function questionsHtml(t, includeCancel = true) {
  const busy = store.pending.get(t.id), answers = store.answers.get(t.id) || [];
  return `<div class="note-box">${(t.questions || []).map((q, i) => `<div><label for="q-${esc(t.id)}-${i}">${esc(q)}</label>
      <textarea id="q-${esc(t.id)}-${i}" rows="2" data-keep="q-${esc(t.id)}-${i}" data-answer="${esc(t.id)}" data-index="${i}" ${busy ? "disabled" : ""}>${esc(answers[i] || "")}</textarea></div>`).join("")}</div>
    <div class="actions"><button class="primary" data-answer-send="${esc(t.id)}" ${busy ? "disabled" : ""}>${esc(busy || "Send answers")}</button>
      ${includeCancel ? `<button class="quiet" data-act="cancel" data-task="${esc(t.id)}" ${busy ? "disabled" : ""}>Cancel and clean up</button>` : ""}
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

function actionsHtml(t, { showCancelOnly = true, mayBeFixed = false, stagePart } = {}) {
  if (t.state === "questions" && stagePart !== "side") return questionsHtml(t, !stagePart);
  const list = actionsFor(t).filter(a => (showCancelOnly || t.needs_you) &&
    (t.merge_review && ["use-resolution", "resolve-myself", "retry-note"].includes(a.key)
      ? stagePart === "merge" : stagePart !== "merge" && (!stagePart || (a.key === "cancel") === (stagePart === "side"))));
  if (!list.length) {
    const error = stagePart === "main" && store.errors.get(t.id);
    return error ? `<p class="inline-error" role="alert">${esc(error)}</p>` : "";
  }
  if (mayBeFixed && !t.merge_review) {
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
      (busy && stagePart !== "side" && !list.some((a) => a.primary) ? `<span class="soft">${esc(busy)}</span>` : "") + `</div>`;
    for (const a of list.filter(a => a.effect)) html += `<p class="hint"><strong>${esc(a.label)}</strong> — ${esc(a.effect)}</p>`;
    if (list[0].hint) html += `<p class="hint">${esc(list[0].hint)}</p>`;
  }
  const err = store.errors.get(t.id);
  if (err && stagePart !== "side") html += `<p class="inline-error" role="alert">${esc(err)}</p>`;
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
  if (["review", "security"].includes(gate) && !t.merge_review && (key === "retry-note" || t.decision?.gate && a.answer)) {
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
      cleanup.closest("[data-build-storage]").outerHTML = setupModule.buildStorageHtml(cleanup.dataset.cleanup, st.builds, folderPath);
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

function lazyPage(importPage) {
  return {
    async load(params) {
      if (!this.implementation) {
        const { load, refresh, paint, unmount, ...members } = await importPage();
        if (current !== this) return;
        Object.assign(this, members);
        this.implementation = { load, refresh, paint, unmount };
      }
      return this.implementation.load.call(this, params);
    },
    refresh(...args) { return this.implementation?.refresh?.apply(this, args); },
    paint() { this.implementation?.paint?.call(this); },
    unmount() { this.implementation?.unmount?.call(this); },
  };
}

const views = {
  home: lazyPage(() => import("./page-board.js").then(module => module.home)),

  project: lazyPage(() => import("./page-project.js").then(module => module.project)),

  task: lazyPage(() => import("./page-task.js").then(module => module.task)),

  graph: lazyPage(() => import("./page-graph.js").then(module => module.graph)),
  context: {
    // The Context page lives in page-context.js and loads when it is first opened. load, refresh and paint stay as stable delegates, as on Usage.
    async load(params) {
      if (!this.module) {
        this.module = (await import("./page-context.js")).context;
        for (const [name, method] of Object.entries(this.module)) if (!["load", "refresh", "paint"].includes(name)) this[name] = method;
      }
      if (current === this) await this.module.load.call(this, params);
    },
    async refresh() { if (this.module) await this.module.refresh.call(this); },
    paint() { this.module?.paint.call(this); },
  },
  search: lazyPage(() => import("./page-search.js").then(module => module.search)),
  notes: {
    async load(params) {
      this.module = (await import("./page-notes.js")).notes;
      if (current === this) await this.module.load.call(this, params);
    },
    async refresh() { await this.module?.refresh.call(this); },
    paint() { this.module?.paint.call(this); },
    unmount() { this.module?.unmount.call(this); },
  },

  usage: {
    async load(params) {
      this.module = (await import("./page-usage.js")).usage;
      if (current === this) await this.module.load.call(this, params);
    },
    async refresh() { if (this.module && document.getElementById("usage-body")) await this.module.refresh.call(this); },
    paint() { this.module?.paint.call(this); },
  },

  projectNew: lazyPage(() => import("./page-project-new.js").then(module => module.projectNew)),

  projectEdit: {
    async load(params) { this.refreshSettings = null; const { projectSettings } = await import("./page-project-settings.js"); if (current === this) await projectSettings.load.call(this, params); },
    async refresh() { await this.refreshSettings?.(); }, paint() {},
  },
  settings: {
    async load() { this.fetch = this.unmount = null; const { settings } = await import("./page-settings.js"); if (current === this) await settings.load.call(this); },
    async refresh() {}, paint() {},
  },

  projectChat: lazyPage(() => import("./page-project-chat.js").then(module => module.projectChat)),
  release: lazyPage(() => import("./page-release.js").then(module => module.release)),
  tickets: lazyPage(() => import("./page-tickets.js").then(module => module.tickets)),

  missing: lazyPage(() => import("./page-missing.js").then(module => module.missing)),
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
  return `<select id="mr-${prefix}-m" ${step === "research" && model === "__inherit" ? "disabled" : ""}>${inherit ? `<option value="__inherit" ${model === "__inherit" ? "selected" : ""}>${esc(inherit)}</option>` : ""}${!cur && model !== "__inherit" ? `<option value="${esc(model)}" selected>${esc(model)} (not in the current list)</option>` : ""}${list.map((m) => `<option value="${esc(m.id)}" ${m.id === model ? "selected" : ""}>${esc(m.name)}${(RECOMMENDED[step] || RECOMMENDED.plan)[agent] === m.id ? " (suggested)" : ""}${m.isNew ? " (new)" : ""}</option>`).join("")}</select>
    ${cur?.about ? `<p class="hint">${esc(cur.about)}</p>` : ""}`;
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
  const runs = data.fallbackRuns;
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
    const focused = e.target === document.activeElement;
    slot.innerHTML = modelPicker(step, agent.value === "__inherit" ? fallback().agent : agent.value, model, prefix, label());
    if (focused) slot.querySelector("select").focus();
  });
}
function setModelFields(prefix, step, rule, inherited, inheritLabel = "Same as above") {
  const agent = document.getElementById(`mr-${prefix}-a`);
  agent.value = rule?.agent ?? "__inherit";
  const label = inherited ? (step === "research" ? inheritLabel : `${inheritLabel} (currently ${modelLabel(inherited)})`) : "";
  document.getElementById(`mr-${prefix}-slot`).innerHTML = modelPicker(step, rule?.agent || inherited?.agent || "claude", rule?.model ?? "__inherit", prefix, label);
  document.getElementById(`mr-${prefix}-e`).value = rule?.effort || "";
}
function refreshModelInheritance(prefix, step, inherited, inheritLabel = "Same as above") {
  const agent = document.getElementById(`mr-${prefix}-a`), slot = document.getElementById(`mr-${prefix}-slot`);
  const label = `${inheritLabel} (currently ${modelLabel(inherited)})`;
  agent.querySelector('option[value="__inherit"]').textContent = label;
  if (agent.value === "__inherit") slot.innerHTML = modelPicker(step, inherited.agent, "__inherit", prefix, label);
  else slot.querySelector('option[value="__inherit"]').textContent = label;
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
        document.getElementById("pf-rule-add").onclick = () => { rules.value = [rules.value.trim(), document.getElementById("pf-rule-draft").value.trim()].filter(Boolean).join("\n\n"); out.innerHTML = ""; rules.dispatchEvent(new Event("change", { bubbles: true })); said = []; };
        document.getElementById("pf-rule-drop").onclick = () => { out.innerHTML = ""; said = []; };
      }
    } catch (e) { said.pop(); out.innerHTML = `<p class="inline-error" role="alert">${esc(e.message)}</p>`; }
    go.disabled = false; go.textContent = "Draft a rule";
  };
  go.addEventListener("click", send);
  ask.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); send(); } });
}

// Each connection saves separately, so editing a bot never submits the project fields.
async function paintProjectConnections(p, layout) {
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
    el.dataset.state = key; patch(el, html); layout?.(el); wire();
  };
  const fail = (id, ex) => { const el = document.getElementById(id); if (el) { el.textContent = ex.message; el.hidden = false; } };
  const save = async (button, path, body, error, after) => {
    const label = button.textContent; button.disabled = true; button.textContent = "Saving…";
    document.getElementById(error).hidden = true;
    try {
      await api(base + path, { method: body === null ? "DELETE" : "PUT", ...(body === null ? {} : { body }) });
      await paintProjectConnections(p, layout);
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
    const after = async () => { document.getElementById("pf-jira-pick").innerHTML = ""; await paintJiraPicker(p); const pr = (await api(base)).project; await paintJiraOptions(p, pr.jira); layout?.(document.getElementById("pf-jira-opts")); };
    bind(document.getElementById("j-save"), "click", (e) => save(e.target, "/jira/connection", { site: "https://" + document.getElementById("j-site").value.trim().replace(/^https?:\/\//, "").replace(/\/.*$/, ""), email: document.getElementById("j-email").value.trim(), token: document.getElementById("j-token").value }, "j-err", after));
    bind(document.getElementById("j-same-use"), "click", (e) => save(e.target, "/jira/connection", { same_as: document.getElementById("j-same").value }, "j-err", after));
    bind(document.getElementById("j-off"), "click", (e) => save(e.target, "/jira/connection", null, "j-err", after));
  });
  const tg = connections.telegram, botPeers = others.filter((pr) => pr.connections.telegram.configured);
  draw(tgEl, [tg, j.configured, botPeers.map((pr) => [pr.id, pr.name])], `<div class="form">
    ${tg.configured ? tg.paired ? `<p>Connected as <strong>@${esc(tg.bot_username)}</strong> in ${esc(tg.chat_title)}.</p>` : `
      <p>In Telegram, send this to <strong>@${esc(tg.bot_username)}</strong> in the chat for this project:</p><div class="prose"><pre><code>/pair ${esc(tg.pairing_code)}</code></pre></div>
      <div class="actions flush"><button type="button" id="tg-done">Check pairing</button></div>` : `
      <div><label for="tg-token">Bot token</label><input id="tg-token" type="password" autocomplete="off" data-keep="tg-token"><p class="hint">Message @BotFather in Telegram and send /newbot to create a bot. For a topic per project, add it to a group with Topics turned on and make it an admin.</p></div>
      <div class="actions flush"><button type="button" class="${j.configured ? "primary" : "quiet"}" id="tg-save">Connect this bot</button></div>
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
        await paintProjectConnections(p, layout);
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
  el.onchange = (e) => { const k = e.target.value.toUpperCase(), on = chosen().filter((x) => x !== k); if (e.target.checked) on.push(k); box.value = on.join(", "); box.dispatchEvent(new Event("change", { bubbles: true })); };
  box.oninput = draw;
}
const jiraKeys = (jira) => (jira?.project ? [jira.project, ...(jira.also || []).map((f) => f.project)] : []);
let savedJiraFlows = {}; // what is stored, so a key whose choices could not be shown keeps them on save
async function paintJiraOptions(p, jira) {
  const el = document.getElementById("pf-jira-opts"); if (!el) return;
  const all = jira?.project ? [jira, ...(jira.also || [])] : [];
  savedJiraFlows = Object.fromEntries(all.map((f) => [f.project.toUpperCase(), { start_status: f.start_status, done_status: f.done_status, done_assignee: f.done_assignee, done_assignee_name: f.done_assignee_name }]));
  el.innerHTML = all.map((f) => `<section class="form workflow"><h3>${esc(f.project)} tickets</h3><div class="form" id="pf-jira-opts-${esc(f.project.toUpperCase())}"><p class="hint">Loading the choices for ${esc(f.project)}…</p></div></section>`).join("");
  await Promise.all(all.map((f) => paintJiraFlow(p, f)));
}
async function paintJiraFlow(p, jira) {
  const K = jira.project.toUpperCase(), el = document.getElementById("pf-jira-opts-" + K); if (!el) return;
  try {
    const o = await api(`/api/projects/${encodeURIComponent(p)}/jira/options?key=${encodeURIComponent(jira.project)}`);
    const sel = (id, label, hint, items, cur, none) => `<div><label for="${id}">${label}</label><select id="${id}"><option value="">${none}</option>${cur && !items.some(item => item.value === cur) ? `<option value="${esc(cur)}" selected>${esc(jira.done_assignee === cur && jira.done_assignee_name || cur)} (saved)</option>` : ""}${items.map((i) => `<option value="${esc(i.value)}" ${i.value === cur ? "selected" : ""}>${esc(i.name)}</option>`).join("")}</select><p class="hint">${hint}</p></div>`;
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
    gates: { ...(v("pf-test-files-at-once") ? { test_files_at_once: Number(v("pf-test-files-at-once")) } : {}), ...(v("pf-g-types") ? { types: v("pf-g-types") } : {}), ...(v("pf-g-lint") ? { lint: v("pf-g-lint") } : {}), ...(v("pf-g-tests") ? { tests: v("pf-g-tests") } : {}), ...(v("pf-g-tests_full") ? { tests_full: v("pf-g-tests_full") } : {}), ...(document.getElementById("pf-g-tests-full-at-landing").checked ? { tests_full_at_landing: true } : {}), tests_always: v("pf-g-tests_always").split("\n").map(x => x.trim()).filter(Boolean), tests_alone: v("pf-g-tests_alone").split("\n").map(x => x.trim()).filter(Boolean), sensitive: v("pf-g-sens").split(",").map((x) => x.trim()).filter(Boolean) } };
}

// Chats mounted on the current page; unmounted when the page changes.
const openChats = [];
function openChat(host, options) { const c = chatModule.mountChat(host, { ...options, patch, onSeen: (scope, id, messages) => { if (chatFocused()) markSeen(scope, id, messages); } }); openChats.push(c); return c; }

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
  try {
    if (name !== "home") await Promise.all([
      /^(task|projectChat)$/.test(name) && (chatModule || import("./chat.js").then(module => chatModule = module)),
      /^(projectNew|projectEdit|settings|release)$/.test(name) && (setupModule || import("./setup.js").then(module => setupModule = module)),
      name === "task" && (buildErrors || import("./build-errors.js").then(module => buildErrors = module)),
      name === "task" && (mergeReviewModule || import("./page-merge-review.js").then(module => mergeReviewModule = module)),
      /^(task|projectEdit)$/.test(name) && (insightsModule || import("./insights.js").then(module => insightsModule = module)),
      /^(project|task|release)$/.test(name) && (featuresModule || import("./features.js").then(module => featuresModule = module)),
    ]);
    if (current === page) { await page.load(params); seenOpenChats(); }
  }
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
  t === "system" ? localStorage.removeItem("foreman-theme") : localStorage.setItem("foreman-theme", t);
  if (t === "system") delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = t;
}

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
  if (chatModule?.isOpen(scope, id) && chatFocused()) { markSeen(scope, id, [message]); return; }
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
  if (chatFocused()) for (const entry of Object.values(chatUnread)) if (chatModule?.isOpen(entry.scope, entry.id)) markSeen(entry.scope, entry.id);
  replyTitle();
}
addEventListener("focus", () => views.task.checkConflicts?.());
addEventListener("focus", seenOpenChats); document.addEventListener("visibilitychange", seenOpenChats); addEventListener("blur", () => setTimeout(replyTitle));
function notificationStatus() {
  if (!("Notification" in window)) return { label: "Not supported", tone: "", hint: "This browser can only show reply pop-ups inside Foreman." };
  if (Notification.permission === "granted") return { label: "Notifications on", tone: " good", hint: "" };
  if (Notification.permission === "denied") return { label: "Blocked", tone: " bad", hint: "Allow notifications for this site in your browser settings." };
  return { label: "Notifications off", tone: " wait", hint: "Turn on notifications to see replies while Foreman is in the background.", canRequest: true };
}
function setReplyAlerts(on) {
  localStorage.setItem("foreman-chat-alerts", on ? "on" : "off");
  if (!on) for (const key of [...replyToasts.keys()]) dismissToast(key);
}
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
let loadedUi = /^\/assets\/([a-f0-9]{12})\/app\.js$/.exec(new URL(import.meta.url).pathname)?.[1];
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
      if (!uiStale() && current === page) await page.refresh();
      showStale();
    } while (again);
  } finally { refreshing = false; }
}
const liveTasks = new Map();
const liveProjects = new Set();
let liveOverview = false, liveReconnect = false, liveRunning = false, liveReady = false, liveLast = 0;
function refreshOnReconnect() { liveReconnect = true; }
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
      if (uiStale() || current !== page) return;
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
      if (change.id) refreshSuggestionState(change.id);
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
      if (ui_version) { store.overview.ui_version = ui_version; paintNav(); showStale(); return; }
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
  es.addEventListener("chat", (e) => { userTurn = false; try { const data = JSON.parse(e.data); chatModule?.chatEvent(data); onChatReply(data); } catch {} });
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
const started = start();

export { started, routes, backlogControls, view, store, esc, folderPath, api, patch, pc, pdot, projectName, bind, allowanceSection, cacheUsage, section, tokens, dayLabel, tnum, knownTasks, current, trail, mountDiff, pollWhenVisible, setupModule, insightsModule, loadOverview, when, md, healthCard, cliUpdatesCard, selfUpdateCard, theme, setTheme, alertsOn, setReplyAlerts, notificationStatus, MODELS, MODEL_STEPS, modelLabel, modelRuleFields, readModelRule, wireModelRule, setModelFields, refreshModelInheritance, routingRows, numberOptions, testFileLimits, timeOptions, pcOf, PROJECT_COLORS, jiraKeys, readProjectFields, paintJiraOptions, paintJiraPicker, wireRuleHelp, paintProjectConnections, showKnowledge, go, dragsFiles, loadingLine, overviewDirty, overviewRequest, rememberDependencies, recentRows, updateSentence, updateList, overviewError, remember, pmark, ticket, waitingRow, steady, row, finishedRow, featuresModule, mergeReviewModule, holdAnchor, unreadFor, hasPlan, readChatStorage, resetConsolePoll, chatFocused, markSeen, stateClass, stateWord, LIVE, fallbackText, statusSentence, actionsHtml, agentNote, reviewFindings, buildErrors, tryHtml, showUndo, refreshAll, updatePinHeight, openChat, seenOpenChats, reportHtml, gateLogHtml, gateReviewHtml, refreshOnReconnect, render };
