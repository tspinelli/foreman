import { activeRequests, actionMessage, actionPending, captureApiActions } from "./api-action.js";
// Foreman board. No build step: ES modules, server-sent events for live updates.
// Rule: every click answers at once (optimistic), the server confirms afterwards.

import { confirmAction } from "./confirm-dialog.js";
import { readAutomaticPlanApproval, readTryFields } from "./project-fields.js";
import { installMotion, quiet } from "./motion.js";
import { projectTabs } from "./project-tabs.js";
import { installJump } from "./jump.js";
import { decisionRows, toggleDecision, selectedAnswers } from "./decision-options.js";
import { mergeReady } from "./stage-rail.js";
import { boardWaiting, snoozed } from "./needs-row.js";
import { boardOwnerNotices } from "./notice-row.js";
import { routes } from "./routes.js";
import { paintMachineMeter } from "./machine-meter.js";
import { planRiskActions, planApprovalActions } from "./page-plan-approval.js";
import { retryNote, stopActions, stopAdvice } from "./stop-actions.js";
import { fitText, imagePreview, boardMac } from "./ui-helpers.js";
import { esc, folderPath, api, when, timeOptions, dayLabel, clock, tokens, deepReviewLabel, cacheUsage, webLinks, md, numberOptions, testFileLimits, section, tryWaitLink } from "./view-helpers.js";
import { installSuggestionLists, refreshSuggestionState, suggestionList } from "./suggested-tasks.js";
let chatModule, setupModule, buildErrors, insightsModule, featuresModule, mergeReviewModule, researchModule, tryPage;

const view = document.getElementById("view");
const nav = document.getElementById("nav");
const linkState = document.getElementById("link-state");
const updatePinHeight = () => view.style.setProperty("--pin-h", `${view.querySelector("#task .page-head.pinned")?.offsetHeight || 0}px`);
window.addEventListener("resize", updatePinHeight);
const rail = document.querySelector(".rail");
new ResizeObserver(() => document.documentElement.style.setProperty("--rail-h", `${rail.offsetHeight}px`)).observe(rail);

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
  const ready = load().then(() => viewer?.ready);
  return { ready, reload: report => viewer ? viewer.reload(report) : (options.report = report, undefined) };
}

const store = {
  overview: { needs_you: [], waiting: [], running: [], recent: [], projects: [] },
  activity: new Map(), waiting: new Set(), // task activity and current waits
  drafts: new Map(),   // task id -> { key, text } an open note box
  answers: new Map(),  // task id -> answers to the planner's questions
  pending: new Map(),  // task id -> { key, busy }
  errors: new Map(),   // task id -> plain sentence
};

// ---------- small helpers ----------
const projectName = (id) => store.overview.projects.find((p) => p.id === id)?.name || id;

installMotion({ view, nav });
installJump({ go, api, esc, projectName });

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
  if (current === views.task && t === current.data?.task && ["inbox", "queued"].includes(t.state)) {
    const reason = t.stages?.find(stage => stage.waiting_reason)?.waiting_reason;
    if (reason) return reason;
  }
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
  if (["inbox", "queued"].includes(t.state) && t.after?.length) {
    const reasons = t.after.map(id => knownTasks.get(id)?.kind === "research" ? `the report in ${id} to be ready` : `${id} to land`);
    return `Waiting for ${reasons.join(" and ")}${!t.kind && (!hasPlan(t) || t.replan) ? "; it will be planned then" : ""}.`;
  }
  const waiting = store.activity.get(t.id);
  if (["inbox", "queued", ...LIVE].includes(t.state) && store.waiting.has(t.id)) return waiting;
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
  const link = id => `<a href="/t/${encodeURIComponent(id)}">${esc(id)}</a>`, undoLabel = task.feature_work?.action === "finish" ? "Undo the feature" : "Undo this change";
  if (task.undone) {
    host.innerHTML = `<p>Undone by ${link(task.undone.by)}.</p>`;
    return;
  }
  host.innerHTML = `<details class="adv"><summary>${undoLabel}</summary><div class="stack"></div></details>`;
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
      button.textContent = preview.allowed ? undoLabel : task.build ? "Make a task to undo it" : "Ask an agent to prepare the undo";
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
      if (actionPending(match)) continue;
      // Keep open sections steady while reading. Loading sections may fill in once,
      // and live sections keep updating while open.
      const frozen = !userAction && reading.includes(match) && !match.hasAttribute("data-loading") && !match.hasAttribute("data-live"), mark = edits.length;
      for (const name of new Set([...match.getAttributeNames(), ...child.getAttributeNames()])) {
        if (name === "open" && match.localName === "details") continue;
        if (name === "data-wired" || name === "style" && match.matches("textarea[data-draft], .chat-form textarea")) continue;
        let value = child.getAttribute(name);
        if (name === "class" && match.motionCue) value = [value, match.motionCue].filter(Boolean).join(" ");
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
    if (used.has(node) || node.nodeType !== 1 || node.closest("#try-it,#feature-try-panel")) return [];
    const count = node.matches(cards) ? 1 : [...node.querySelectorAll(cards)].filter(card => !card.closest("#try-it,#feature-try-panel")).length;
    return count ? [{ i, count }] : [];
  });
  if (!insertions.length || !parent.getClientRects().length || parent.closest("details:not([open]), [data-loading], #try-it")) return 0;
  const existing = node => used.has(node) && node.nodeType === 1 && node.getClientRects().length;
  const visible = alreadyWaiting || insertions.some(({ i }) => {
    const next = order.slice(i + 1).find(existing);
    const previous = order.slice(0, i).findLast(existing);
    const start = previous?.getBoundingClientRect().bottom ?? parent.getBoundingClientRect().top;
    const end = next?.getBoundingClientRect().top ?? start;
    return Math.max(start, end) >= top && Math.min(start, end) < bottom;
  });
  return visible ? insertions.reduce((total, { count }) => total + count, 0) : 0;
}

const blockedPaint = Symbol();
let paintingPage;
function patch(el, html, repaint, immediate = false) {
  if (!el) return;
  const template = document.createElement("template");
  template.innerHTML = html;
  // A hidden set of results is being updated for a new filter. Old selections must not defer it.
  const hidden = immediate === "hidden";
  const selection = hidden ? null : window.getSelection();
  const protectedNodes = hidden ? [] : [...el.querySelectorAll("#task-edit[open], #c-after[open], [role=menu]:hover")];
  if (el.closest("#c-after[open]")) protectedNodes.push(el);
  if (!hidden && el.contains(document.activeElement) && document.activeElement.matches("input:not([data-try-device]), select, textarea, [contenteditable]")) protectedNodes.push(document.activeElement);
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
  const deferCards = !immediate && !userTurn && !reveal && scrollY && view.contains(el) && el.childElementCount;
  const top = deferCards ? readingTop() : 0;
  const deferInsert = deferCards ? (parent, order, used) => {
    const count = visibleInsertions(parent, order, used, top, innerHeight, newItems.get(el)?.has(parent));
    if (count) waitingItems.set(parent, count);
    return count > 0;
  } : undefined;
  holdAnchor(() => {
    const result = protectedNodes.includes(el) ? null : morph(el, template.content, protectedNodes, immediate || userTurn, reading, deferInsert);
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
  const planAction = planRiskActions(t);
  if (planAction) return planAction;
  const codeDecision = t.state === "decision" && !t.kind && (t.outcome ?? "code") === "code" && (t.branch || t.worktree);
  if (t.kind === "batch" && t.state === "ready") return [{ key: "cancel", action: "cancel", label: "Cancel batch", busy: "Cancelling…", quiet: true }];
  if (t.kind === "batch" && t.state === "done") return [];
  if (t.state === "decision") return [
    ...(t.decision?.choices || []).map(({ label, effect }, i) => ({ key: "choose-" + i, action: "choose", label, effect: t.screenshots_missing ? "Mark this task Ready." : effect, answer: label + " — " + effect, busy: t.screenshots_missing ? "Marking Ready…" : "Queuing…" })),
    { key: "choose-own", action: "choose", label: "Answer in my own words", note: "What should happen next?", send: "Continue with my answer", busy: "Queuing…" },
    { key: "stop-here", action: "stop-here", label: codeDecision ? "Stop here and get the code ready to land" : "Stop here, nothing more needed", busy: "Finishing…", effect: codeDecision && "Nothing more is coded. Foreman checks the changes and brings them back ready for you to accept. If nothing is left to land, the task finishes." },
    ...(codeDecision && t.branch ? [{ key: "finish-unlanded", action: "finish-unlanded", quiet: true, label: `Finish without landing the code (${t.unlanded === 1 ? "1 changed file stays" : t.unlanded ? t.unlanded + " files changed stay" : "the changed files stay"} on the branch)`, busy: "Finishing…" }] : []),
    { key: "cancel", action: "cancel", label: "Cancel and clean up", busy: "Cancelling…", quiet: true },
  ];
  if (t.kind === "research" && t.state === "ready") return [
    { key: "follow-up", action: "follow-up", label: "Ask a follow-up", busy: "Researching…", note: "What else should it investigate?", send: "Research this" },
    { key: "finish", action: "finish", label: "Close this research", busy: "Finishing…", primary: true },
  ];
  if (t.state === "plan-ready") return planApprovalActions(t.plan_stale);
  if (t.feature_work?.action === "try") return t.state === "ready" ? [{ key: "cancel", action: "cancel", label: "Close feature Try it", busy: "Closing…", quiet: true }] : [];
  if (t.feature_work && t.state === "done") return [];
  if (t.state === "ready") return [
    { key: "accept", action: "accept", label: "Accept and land", busy: "Accepting…", primary: true, ...buildBox(t) },
    ...(!t.feature_work ? [{ key: "request-changes", action: "request-changes", label: "Ask for changes", busy: "Sending…", note: "What should be different?", send: "Ask for changes" }] : []),
    { key: "cancel", action: "cancel", label: "Cancel and clean up", busy: "Cancelling…", quiet: true },
  ];
  if (t.state === "stuck") {
    const special = (t.proposal_id || t.secrets?.found) && stopActions(t, buildBox);
    if (special) return special;
    const reason = t.needs_you_reason || "";
    const push = t.landing && reason.startsWith("The push was rejected:");
    const testsBudget = reason.startsWith("The Tests gate ran out of its time budget.");
    const list = [
      { key: "retry", action: "retry", label: push ? "Push again" : reason.startsWith("This check cannot pass on the base either:") ? "Run checks again" : "Try again", busy: push ? "Pushing…" : "Starting again…", primary: true, effect: retryNote(t), hint: push && "Pushes the accepted work again. Nothing is coded again." },
      { key: "retry-note", action: "retry", label: "Try again with a note", busy: "Starting again…", note: "What should it know this time?", send: "Try again with this note" },
    ];
    if (t.merge_review) {
      const failed = Boolean(t.merge_review.checks?.failed?.length);
      list[0].primary = false;
      list[1] = { ...list[1], primary: failed, label: "Ask for changes", note: "What should the merge do differently?", send: "Ask for changes" };
      list.unshift({ key: "use-resolution", action: "use-resolution", label: failed ? "Approve anyway (fails its checks)" : t.check_merge ? "Accept" : "Accept and land", busy: "Applying…", primary: !failed },
        { key: "resolve-myself", action: "resolve-myself", label: "I'll resolve it myself", busy: "Saving…" });
    }
    if (!push && /budget|time|token/i.test(reason)) list.unshift({ key: "more-budget", action: "more-budget", label: testsBudget ? "Give tests 45 more minutes" : "Give it more time", busy: "Continuing…", primary: !t.merge_review }), (list[1].primary = Boolean(t.merge_review));
    if (t.gates?.some(g => g.status === "failed" && (
      g.key === "layout" && reason.startsWith("Page layout fails:") ||
      (g.key === "launch" ? g.rounds >= 1 && reason.startsWith(`${g.name} still fails after one fix attempt:`) : g.rounds === 2 && reason.startsWith(`${g.name} still fails after two fix attempts:`)) ||
      reason.startsWith(`${g.name} still fails, and the fix attempt changed nothing,`) || (g.detail || "").startsWith("The check itself couldn't run:") && reason === g.detail ||
      (t.landing || t.worker?.landing_fix?.gate === g.key) && reason.startsWith("The checks failed after merging newer work:")))) list.push({ key: "accept-anyway", action: "accept-anyway", label: "Accept anyway", busy: "Accepting…", ...buildBox(t) });
    if (!t.kind && reason === "The agent finished without changing anything." && !t.mismatch && !t.landing && (t.gates || []).every((g) => ["passed", "skipped"].includes(g.status))) list.push({ key: "accept", action: "accept", label: (t.has_result ?? Boolean(t.result?.trim())) ? "Accept and land" : "Accept", busy: "Accepting…", ...buildBox(t) });
    if (t.mismatch && !t.mismatch.handoff) list.push({ key: "handoff", action: "handoff", label: `Hand off to ${t.mismatch.project}`, busy: "Handing off…" });
    list.push({ key: "cancel", action: "cancel", label: "Cancel and clean up", busy: "Cancelling…", quiet: true });
    return testsBudget ? list.filter(action => action.action !== "retry") : list;
  }
  if (t.state === "done") return t.kind === "research" ? [] : [
    ...(t.unlanded && !t.kind && !t.reverts ? [{ key: "land", action: "land", label: "Land it now", busy: "Queuing…", primary: true, hint: "Runs the normal checks on the remaining code. It then comes back ready for you to accept. Accepting lands it." }] : []),
    { key: "reopen", action: "reopen", label: "Report a problem", busy: "Creating…", note: "What is wrong now?", send: "Create a fix task" },
  ];
  if (t.state === "cancelled") return [];
  return [{ key: "cancel", action: "cancel", label: "Cancel and clean up", busy: "Cancelling…", quiet: true }];
}
function boardStopAdvice(t) {
  return t.href ? "" : stopAdvice(t);
}
// End of task actions (read by worker/chat-context.ts).
function tryHtml(task, project) {
  tryPage.loadTryTargets(task, project, { api, paint: () => { if (current.data?.task?.id === task.id) current.paint(); } });
  const html = tryPage.tryHtml(task, project, { esc, webLinks, folderPath, pending: store.pending.has(task.id) });
  return project?.try?.length ? html : html.replace(`href="/p/${esc(task.project)}/settings"`, `href="/p/${esc(task.project)}/settings?section=release"`);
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
  const request = ++folderDropRequest, control = e.target.closest?.(".proj.add, #pf-path");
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
  try { matches = (await api("/api/find-folder", { method: "POST", body: { name: entry.name, children }, action: { control, managed: true } })).matches; } catch (error) {
    if (request === folderDropRequest && msg) { msg.removeAttribute("aria-busy"); msg.textContent = error.message + " Drop the folder again or choose it on Add a project."; }
    return false;
  }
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
function cliUpdatesCard(updates, open) {
  if (!updates) return "";
  const box = (label, value) => value ? `<p>${label}</p><div class="prose"><pre class="log"><code>${esc(value)}</code></pre></div><button class="quiet" data-copy="${esc(value)}">Copy ${label.toLowerCase()}</button>` : "";
  return `<details class="adv" id="cli-updates" ${open ? "open" : ""}><summary>Claude and Codex updates</summary><section class="form"><p class="hint">${updates.enabled ? "Foreman checks daily. Choose Update when work is idle to install and test the new version." : "Automatic and manual CLI updates are off in this test copy. Open Settings on your main board to check for updates."}</p>
    ${["claude", "codex"].map(agent => {
      const row = updates.agents[agent] || {}, name = agent === "claude" ? "Claude" : "Codex";
      return `<details class="adv" id="cli-${agent}"><summary>${name}, ${esc(row.version || "Version unknown")}${row.state === "available" || row.state === "waiting" || row.state === "needs-owner" || row.state === "failed" ? ", " + esc(row.message) : ""}</summary>
        <div class="prose">${md(row.message || "No check recorded.")}</div><p class="hint">Installed with ${esc(row.method || "unknown method")}. Latest version ${esc(row.latest || "unknown")}${row.at ? ", checked " + esc(when(row.at)) : ""}</p>
        ${row.state === "available" ? `<button data-cli-action="update" data-agent="${agent}">Update</button>` : ""}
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
    await api("/api/cli-updates/" + button.dataset.cliAction, { method: "POST", body: { agent: button.dataset.agent }, action: { control: button, managed: true } });
    await current?.fetch?.();
  } catch (error) { status.textContent = error.message; }
  finally { button.disabled = false; }
});
const updateSentence = tasks => {
  if (!tasks.length) return "The latest changes are now running.";
  return tasks.length === 1 ? `Now running: ${tasks[0].title}.` : `${tasks.length} finished tasks are now running.`;
};
const updateList = (tasks, id) => recentRows(tasks, t => `<li><a href="/t/${esc(t.id)}" title="${esc(t.title)}">${esc(t.title)} ${tnum(t.id)}</a></li>`,
  "rows update-list", id, tasks.length <= 6 ? 6 : 5, `Show all ${tasks.length}`);
const selfUpdateCard = (u) => {
  if (!u) return "";
  const tasks = u.tasks || [];
  if (u.state === "applied") {
    if (u.dismissed) return "";
    const time = new Date(u.updates > 1 ? u.since || u.at : u.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    const stamp = u.updates > 1 ? `${u.updates} updates since ${time}` : `Foreman updated at ${time}`;
    return `<section class="card board-update" aria-label="Updates"><h2>Foreman updates</h2><span>${esc(stamp)}${tasks.length ? `, ${tasks.length} ${tasks.length === 1 ? "task" : "tasks"}` : ""}.</span>
      <details class="adv" data-key="update-changes"><summary>What changed</summary>${tasks.length ? updateList(tasks, "update-more") : '<p class="hint">No finished tasks in this update.</p>'}
        <p class="hint">Version ${esc(u.current.slice(0, 7))}, previous ${esc(u.previous.slice(0, 7))}</p></details>
      ${u.actions?.includes("go-back") ? '<button data-self-update="go-back">Go back to the previous version</button>' : ""}
      <button class="quiet" data-self-update="dismiss">Dismiss</button></section>`;
  }
  if (!u.message) return "";
  return `<section class="card" role="status"><h3>${esc(u.message)}</h3>${updateList(tasks, "update-more")}
    <div class="actions">${(u.actions || []).map(a => `<button class="${a === "go-back" ? "quiet" : ""}" data-self-update="${a}">${esc({ apply: "Update now", restart: "Restart now", "go-back": "Go back to the previous version" }[a])}</button>`).join("")}</div></section>`;
};
document.addEventListener("click", async e => {
  const button = e.target.closest("[data-self-update]"); if (!button) return;
  if (button.dataset.selfUpdate === "go-back" && !(await confirmAction({ action: "Go back a version", message: "Foreman switches to the previous version and restarts, and updates pause until you switch back, so you can undo this later." }, button))) return;
  const busy = { apply: "Updating…", restart: "Restarting…", "go-back": "Switching versions…", dismiss: "Dismissing…" };
  await api(`/api/self-update/${button.dataset.selfUpdate}`, { method: "POST", action: { control: button, busy: busy[button.dataset.selfUpdate], repaint: async result => {
    store.overview.self_update = result; if (current?.fetch) await current.fetch(); else current?.paint?.();
  } } }).catch(() => {});
});
const reviewOmissions = new Map();
function reviewFindings(rounds, gate, taskId, selectable) {
  const last = rounds?.at(-1);
  const omitted = reviewOmissions.get(taskId);
  if (!last) return "";
  const rows = last.findings.map((f, i) => `<li><div><strong>${esc(f.priority)}</strong> ${f.file ? `<code>${esc(f.file)}</code>` : ""} ${md(f.text)}
    ${selectable ? `<label><input type="checkbox" data-review-pick="${i}" data-review-gate="${esc(gate)}" data-review-task="${esc(taskId)}" ${omitted?.has(f.id) ? "" : "checked"}> Fix this</label>` : ""}</div></li>`);
  return `<div class="card prose"><h3>${gate === "security" ? "Security review" : "Adversarial review"}</h3>
    ${rows.length ? `<ul class="rows">${rows.slice(0,5).join("")}</ul>${rows.length > 5 ? `<details class="adv"><summary>Show all ${rows.length} findings</summary><ul class="rows">${rows.slice(5).join("")}</ul></details>` : ""}
    ${selectable ? '<p class="hint">Keep findings ticked to fix them here. Untick the ones to move to a follow-up.</p>' : ""}` : '<p class="empty">This round passed with no blocking findings.</p>'}
    ${last.notes.length ? `<details class="adv"><summary>Follow-up notes (${last.notes.length})</summary>${suggestionList("tasks", taskId, "review", gate + "-" + last.round)}</details>` : ""}
    <details class="adv"><summary>Review history: ${rounds.length} rounds</summary><ul class="rows">${rounds.map(r => `<li><details class="adv"><summary>Round ${r.round}, ${esc(r.model)}, ${r.findings.length} blocking, ${r.fixed} fixed, ${r.repeated} repeated, ${r.new} new</summary><ul>${r.findings.map(f => `<li>${r.repeatedIds.includes(f.id) ? "Repeated" : "New"}: ${md(f.line)}</li>`).join("")}${r.fixedFindings.map(f => `<li>Fixed: ${md(f.text)}</li>`).join("")}</ul></details></li>`).join("")}</ul>${rounds.length > 1 && rounds.every(r => !r.repeated && r.new) ? '<p class="hint">Each round reported different findings. Use the task actions to choose what to fix.</p>' : ""}</details>
    ${rounds[0].split ? '<p class="hint">The first review found defects across several files. Consider splitting this work.</p>' : ""}</div>`;
}
async function reviewFollowUp(task, items, control, managed = false) {
  return api(`/api/projects/${encodeURIComponent(task.project)}/tasks`, { method: "POST", action: { control, managed }, body: {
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
  return `${commit}<ul>${original.findings.map(finding => `<li><div class="prose">${md(finding.text)}</div>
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
const buildBox = (t) => (!t.feature && t.jira_key && !store.overview?.projects?.find((p) => p.id === t.project)?.release ? { note: `Build number where ${t.jira_key} is resolved (optional)`, send: "Accept and land", optional: true, field: "build", oneLine: true } : {});

function questionsHtml(t, includeCancel = true) {
  const { key, busy } = store.pending.get(t.id) || {}, answers = store.answers.get(t.id) || [];
  return `<div class="note-box">${(t.questions || []).map((q, i) => `<div><label for="q-${esc(t.id)}-${i}">${esc(q)}</label>
      <textarea id="q-${esc(t.id)}-${i}" rows="2" data-keep="q-${esc(t.id)}-${i}" data-answer="${esc(t.id)}" data-index="${i}" ${busy ? "disabled" : ""}>${esc(answers[i] || "")}</textarea></div>`).join("")}</div>
    <div class="actions"><button class="primary" data-answer-send="${esc(t.id)}" ${busy ? "disabled" : ""}>${esc(key === "answer" ? busy : "Send answers")}</button>
      ${includeCancel ? `<button class="quiet" data-act="cancel" data-task="${esc(t.id)}" ${busy ? "disabled" : ""}>${esc(key === "cancel" ? busy : "Cancel and clean up")}</button>` : ""}
      </div>
    ${store.errors.get(t.id) ? `<p class="inline-error" role="alert">${esc(store.errors.get(t.id))}</p>` : ""}`;
}
async function sendAnswers(taskId, control) {
  const t = knownTasks.get(taskId); if (!t) return;
  const answers = (t.questions || []).map((_, i) => ((store.answers.get(taskId) || [])[i] || "").trim());
  if (answers.some((a) => !a)) { store.errors.set(taskId, "Answer each question first."); current.paint(); return; }
  store.pending.set(taskId, { key: "answer", busy: "Sending…" }); store.errors.delete(taskId); current.paint();
  try { await api(`/api/tasks/${encodeURIComponent(taskId)}/actions/answer`, { method: "POST", body: { answers }, action: { control, managed: true } }); store.answers.delete(taskId); }
  catch (e) { store.errors.set(taskId, e.message); }
  store.pending.delete(taskId); await refreshAll();
}

function actionsHtml(t, { showCancelOnly = true, mayBeFixed = false, stagePart, label, singlePrimary = false, quiet = false, areaNotes, optionRows, stop, move } = {}) {
  if (stagePart === "merge" && t.merge_review?.checks?.failed?.length) stop = undefined;
  const quietPrimary = !areaNotes && stagePart && !t.kind && !t.merge_review && ["ready", "stuck"].includes(t.state) &&
    (Boolean(current?.project?.try?.length) || typeof tryPage !== "undefined" && tryPage?.hasTryTarget(t, current?.project));
  if (t.state === "questions" && stagePart !== "side") return questionsHtml(t, !stagePart);
  const side = a => a.key === "cancel" || a.key === "finish-unlanded" && Boolean(areaNotes);
  const available = actionsFor(t);
  const list = available.filter(a => (showCancelOnly || t.needs_you) &&
    (t.merge_review && ["use-resolution", "resolve-myself", "retry-note"].includes(a.key)
      ? stagePart === "merge" : stagePart !== "merge" && (!stagePart || (stop && !areaNotes ? stagePart === "main" : side(a) === (stagePart === "side")))));
  if (!list.length) {
    const error = stagePart === "main" && store.errors.get(t.id);
    return error ? `<p class="inline-error" role="alert">${esc(error)}</p>` : "";
  }
  if (mayBeFixed && !t.merge_review && !t.secrets?.found) {
    const retry = list.find(a => a.key === "retry");
    if (retry) {
      for (const action of list) action.primary = action === retry;
      list.splice(list.indexOf(retry), 1);
      list.unshift(retry);
    }
  }
  if (singlePrimary && !stop) {
    const primary = list.find(a => a.primary) || list.find(a => a.key !== "cancel");
    for (const action of list) action.primary = action === primary;
  }
  const { key, busy } = store.pending.get(t.id) || {}, recommended = (stop && list.find(a => a.key === stop.recommendation?.key));
  const primary = areaNotes && stagePart === "main" ? recommended || list.find(a => a.primary) || list[0] : null;
  const draft = store.drafts.get(t.id);
  const open = draft && list.find((a) => a.key === draft.key);
  const rows = optionRows && stagePart === "main" && t.state === "decision" && !open;
  const isPrimary = a => rows ? false : areaNotes ? stagePart === "main" && a === primary && !mergeReady(t) : stop ? a === recommended : a.primary;
  const accepts = a => ["accept", "accept-anyway"].includes(a.action);
  const acceptNote = move && featuresModule.acceptMoveNote(t, move);
  const disabled = a => busy || accepts(a) && move?.state === "pending";
  const quietAction = a => quiet || (quietPrimary && !accepts(a));
  const noteId = `accept-move-${esc(t.id)}`;
  const noteAttrs = a => accepts(a) && acceptNote ? ` aria-describedby="${noteId}"` : "";
  const moveHint = a => accepts(a) && acceptNote ? `<span class="hint" id="${noteId}" role="status">${esc(acceptNote)}</span>` : "";
  const detail = content => {
    if (!areaNotes || stagePart !== "main" || !content) return content;
    areaNotes.push(content);
    return "";
  };
  const advice = stopAdvice(t);
  let html = advice && !areaNotes && (!stagePart || stagePart === "main") ? `<p class="hint"><strong>${esc(advice)}</strong></p>` : "";
  if (open) {
    html += `<div class="note-box"><label for="note-${esc(t.id)}">${esc(open.note)}</label>
      ${open.oneLine ? `<input type="text" class="path short-field" id="note-${esc(t.id)}" data-keep="note-${esc(t.id)}" data-draft="${esc(t.id)}" value="${esc(draft.text)}" ${busy ? "disabled" : ""}>`
        : `<textarea id="note-${esc(t.id)}" data-keep="note-${esc(t.id)}" data-draft="${esc(t.id)}" rows="3" ${busy ? "disabled" : ""}>${esc(draft.text)}</textarea>
          <p class="hint"><label class="attach"><input type="file" data-note-files="${esc(t.id)}" accept="image/*" multiple hidden ${busy ? "disabled" : ""}><u>Attach an image</u></label> or paste or drop one here.</p>
          <div class="files">${(draft.files || []).map((f, i) => `<span class="${f.preview ? "thumb" : "chip"}">${f.preview ? imagePreview(f.preview, f.label) : esc(f.label)} <button type="button" class="${f.preview ? "thumb-remove" : "quiet"}" data-drop-file="${esc(t.id)}" data-i="${i}" aria-label="Remove ${esc(f.label)}">×</button></span>`).join("")}</div>`}</div>
      <div class="actions">
        <button class="${areaNotes || !stop || open === recommended ? (quietAction(open) ? "quiet" : "primary") : ""}" data-act="${esc(open.key)}" data-task="${esc(t.id)}" ${disabled(open) ? "disabled" : ""}${noteAttrs(open)}>${esc(key === open.key ? busy : open.key === "accept" ? open.label : open.send)}</button>${moveHint(open)}${accepts(open) ? current?.landingPriorityControl?.(t, busy) ?? "" : ""}
        <button class="quiet" data-close-note="${esc(t.id)}" ${busy ? "disabled" : ""}>Cancel</button>
      </div>`;
  } else {
    const choices = rows || t.decision?.multi ? list.filter(a => /^choose-\d+$/.test(a.key)) : [];
    if (choices.length) {
      const options = decisionRows(choices, { taskId: t.id, recommendation: stop?.recommendation, busy, esc, multi: t.decision?.multi });
      if (rows) optionRows.push(options);
      else html += options;
    }
    const buttons = list.filter(a => !choices.includes(a));
    html += `<div class="actions">` + buttons.map((a) =>
      `<button class="${isPrimary(a) && !quietAction(a) ? "primary" : !accepts(a) && (isPrimary(a) || a.quiet) ? "quiet" : ""}" data-act="${esc(a.key)}" data-task="${esc(t.id)}" ${disabled(a) ? "disabled" : ""}${noteAttrs(a)}>${esc(key === a.key ? busy : label ? label(a) : a.label)}</button>` +
      detail(moveHint(a) + (accepts(a) ? current?.landingPriorityControl?.(t, busy) ?? "" : ""))).join("") +
      (busy && !choices.length && stagePart !== "side" && !list.some(a => a.key === key) ? `<span class="hint" role="status">${esc(busy)}</span>` : "") + `</div>`;
    for (const a of buttons.filter(a => a.effect)) html += detail(`<p class="hint"><strong>${esc(a.label)}</strong>: ${esc(a.effect)}</p>`);
    if (list[0].hint) html += detail(`<p class="hint">${esc(list[0].hint)}</p>`);
  }
  const err = store.errors.get(t.id);
  if (err && rows) optionRows.push(`<p class="inline-error" role="alert">${esc(err)}</p>`);
  else if (err && stagePart !== "side") html += detail(`<p class="inline-error" role="alert">${esc(err)}</p>`);
  return html;
}

function agentNote(t, reviews) {
  const report = t.state === "decision" ? t.decision?.report : t.state === "stuck" && (t.needs_you_reason === "The agent finished without changing anything." || t.needs_you_reason?.startsWith("The plan asked for a report")) ? t.agent_note : "";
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
function backlogAction(t, hint = false, { card } = {}) {
  if (t.backlog || t.kind === "batch" || t.trying?.running) return "";
  const stop = ["planning", "running"].includes(t.state);
  if (!stop && !["inbox", "questions", "plan-ready", "queued"].includes(t.state)) return "";
  const tip = (["queued", "running"].includes(t.state) ? "Keeps the plan and any work on its branch." : "Planning starts again when you start this task.") + " Start it later from the backlog.";
  return `<button class="quiet" data-to-backlog="${esc(t.id)}" ${stop ? "data-stop" : ""}${card ? ` data-card title="${tip}"` : ""}>${stop && !card ? "Stop and move to backlog" : "Move to backlog"}</button>${hint && !card ? `<p class="hint">${tip}</p>` : ""}`;
}
function backlogControls(t, options) {
  const action = t.backlog && ["inbox", "queued"].includes(t.state) ? '<button class="primary" data-start-backlog>Start now</button>' : backlogAction(t, true, options);
  return action + backlogWaits(t).map(id => `<div class="actions"><span>${esc(id)}</span><button class="quiet" data-start-dependency="${esc(id)}" data-task="${esc(t.id)}">Start it</button><button class="quiet" data-drop-dependency="${esc(id)}" data-task="${esc(t.id)}">Stop waiting for it</button></div>`).join("");
}

let knownTasks = new Map(); // id -> task, for whatever is on screen
const remember = (list) => list.forEach((t) => knownTasks.set(t.id, t));

async function rememberDependencies(tasks, loaded) {
  const present = new Set(loaded.map(t => t.id));
  const ids = new Set(tasks.filter(t => ["inbox", "plan-ready", "queued"].includes(t.state)).flatMap(t => t.after || []));
  await Promise.all([...ids].filter(id => !present.has(id)).map(async id => {
    try {
      const { task } = await api(`/api/tasks/${encodeURIComponent(id)}?summary=related`);
      remember([{ ...knownTasks.get(id), ...task }]);
    } catch { knownTasks.delete(id); }
  }));
}

async function act(taskId, key, note, trigger = document.activeElement) {
  const t = knownTasks.get(taskId);
  if (!t) { actionMessage(trigger, "Reload the page to see this task’s available actions."); return; }
  if (store.pending.has(taskId)) { actionMessage(trigger, "Wait for the current action to finish."); return; }
  const a = actionsFor(t).find((x) => x.key === key);
  if (!a || ["accept", "accept-anyway"].includes(a.action) && current?.featureMove?.id === taskId && current.featureMove.state === "pending") { actionMessage(trigger, "This action is unavailable. Wait for any changes to finish, then check the available actions."); return; }
  if (key === "finish-unlanded" && !(await confirmAction({ action: "Finish without landing", message: `The changed files stay on branch ${t.branch} without being merged, and you can still land them later from this task.` }, trigger))) return;
  if (key === "cancel" && !(await confirmAction({ action: "Cancel this task", message: "Foreman stops this task and permanently deletes its working folder and branch (history and usage are kept), which cannot be undone." }, trigger))) return;
  const draft = note === undefined ? store.drafts.get(taskId) : { key, text: note, files: store.drafts.get(taskId)?.key === key ? store.drafts.get(taskId).files : [] };
  const gate = t.decision?.gate || t.gates?.find(g => g.status === "failed")?.key;
  const acceptFollowUp = a.label === "Accept and put the rest in a follow-up task";
  const splitReview = a.label === "Split this task";
  let selection;
  if (["review", "security"].includes(gate) && !t.merge_review && (key === "retry-note" || t.decision?.gate && a.answer && (acceptFollowUp || splitReview))) {
    try {
      const detail = current.data?.task?.id === taskId ? current.data : await api("/api/tasks/" + encodeURIComponent(taskId) + "?view=review", { method: "GET", action: { control: trigger, busy: "Loading review findings…" } });
      const round = detail.review_rounds?.[gate]?.at(-1);
      if (round) {
        const keep = round.findings.filter(f => !reviewOmissions.get(taskId)?.has(f.id));
        const move = round.findings.filter(f => reviewOmissions.get(taskId)?.has(f.id));
        const oneLine = f => f.line.replace(/\s*\n\s*/g, " ");
        selection = { keep, move, round, note: "Fix these:\n" + keep.map(oneLine).join("\n") + "\n\nLeave these for a follow-up:\n" + [...move, ...round.notes].map(oneLine).join("\n") };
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
  const landFirst = document.getElementById("land-first-" + taskId)?.checked; store.pending.set(taskId, { key, busy: a.busy }); store.errors.delete(taskId); current.paint();
  try {
    if (key === "handoff") {
      await api(`/api/tasks/${encodeURIComponent(taskId)}/handoff`, { method: "POST", body: {}, action: { control: trigger, managed: true } });
      store.pending.delete(taskId); await refreshAll(); return;
    }
    if (key === "reopen") {
      const { task } = await api(`/api/tasks/${encodeURIComponent(taskId)}/reopen`, { method: "POST", action: { control: trigger, managed: true }, body: { note: draft.text.trim(), attachments: files.map(f => ({ name: f.name, base64: f.base64 })) } });
      store.drafts.delete(taskId); store.pending.delete(taskId); go('/t/' + task.id); return;
    }
    for (const f of files) await api(`/api/tasks/${encodeURIComponent(taskId)}/attachments`, { method: "POST", body: { name: f.name, base64: f.base64 }, action: { control: trigger, managed: true } });
    let reviewBody = t.decision?.multi && a.answer ? { answers: selectedAnswers(taskId, actionsFor(t)) } : undefined;
    if (t.decision?.gate && a.answer && (acceptFollowUp || splitReview)) {
      if (!selection) throw new Error("Reload the task to see its review findings.");
      const items = acceptFollowUp ? [...selection.round.findings, ...selection.round.notes] : selection.move;
      if (!items.length) throw new Error("Open the task and untick the findings you want to move.");
      await reviewFollowUp(t, items, trigger, true);
      if (acceptFollowUp) a.action = "accept-anyway";
      else reviewBody = { note: a.answer + "\n" + selection.note, waive: items.map(f => f.id) };
    }
    const { task } = await api(`/api/tasks/${encodeURIComponent(taskId)}/actions/${a.action}`, { method: "POST", action: { control: trigger, busy: a.busy, managed: true }, body: { land_first: landFirst, ...(reviewBody ?? (a.action === "use-resolution" ? { review: JSON.stringify(t.merge_review) } : a.answer ? { note: a.answer } : a.note ? (draft.text.trim() || lineNotes || seeFiles ? { [a.field || "note"]: [draft.text.trim(), lineNotes, seeFiles].filter(Boolean).join("\n\n") } : {}) : {})) } });
    store.drafts.delete(taskId); knownTasks.set(task.id, task);
    if (current.data?.task?.id === taskId) {
      current.detailRequest = null;
      if (task.current_stage && current.data.task.current_stage !== task.current_stage) current.selectedStage = null;
      const { current_stage, stages, stage_time, batch_activity } = current.data.task;
      current.data.task = { current_stage, stages, stage_time, batch_activity, ...task };
    }
    if (lineNotes) diffModule?.clearComments(taskId);
    if (a.action === "choose" && current.data?.task?.id === taskId) {
      current.detailRequest = null;
      current.selectedStage = null;
      delete current.data.task.decision;
      current.data.chosen = a.answer ? a.label : draft.text.trim();
    }
  } catch (e) { store.errors.set(taskId, e.message); }
  store.pending.delete(taskId);
  if (current.data?.task?.id === taskId) current.paint(true);
  await refreshAll();
}

document.addEventListener("click", async (e) => {
  const backlog = e.target.closest("[data-to-backlog], [data-start-dependency], [data-drop-dependency]");
  if (backlog) {
    const { toBacklog, startDependency, dropDependency, task } = backlog.dataset;
    if (backlog.hasAttribute("data-stop") && !(await confirmAction({ action: "Move to backlog", message: "Foreman stops this run but keeps the work on its branch, so you can start it again later." }, backlog))) return;
    const id = toBacklog || task;
    const body = dropDependency ? { after: knownTasks.get(id).after.filter(dep => dep !== dropDependency) } : toBacklog ? { backlog: true, stop_running: backlog.hasAttribute("data-stop") } : { backlog: false };
    const label = backlog.textContent;
    backlog.disabled = true;
    backlog.textContent = dropDependency ? "Removing dependency…" : toBacklog ? "Moving to backlog…" : "Starting…";
    store.errors.delete(id);
    try { await api(`/api/tasks/${encodeURIComponent(startDependency || id)}`, { method: "PUT", body, action: { control: backlog, managed: true } }); }
    catch (error) { store.errors.set(id, error.message); }
    finally { backlog.disabled = false; backlog.textContent = label; await refreshAll(); }
    return;
  }
  if (tryPage?.handleTryClick(e, { api, current, refreshAll, act, go })) return;
  if (e.target.matches("input[data-decision]")) return toggleDecision(e.target);
  const actBtn = e.target.closest("[data-act]");
  if (actBtn) { act(actBtn.dataset.task, actBtn.dataset.act, undefined, actBtn); return; }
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
    await api(`/api/projects/${encodeURIComponent(openFolder.dataset.openFolder)}/open-folder`, {
      method: "POST", body: { folder: openFolder.dataset.folder }, action: {
        control: openFolder, busy: "Opening Finder…", repaint: () => actionMessage(openFolder, "Opened in Finder."),
      },
    }).catch(() => {});
    return;
  }
  const clearBuild = e.target.closest('[data-clear-build]');
  if (clearBuild) {
    if (!(await confirmAction({ action: "Clear build folder", message: "Foreman deletes the build folder and build copy, which cannot be undone, but the next try or release simply rebuilds them more slowly." }, clearBuild))) return;
    await api(`/api/projects/${encodeURIComponent(clearBuild.dataset.clearBuild)}/build-artifacts`, { method: "DELETE", action: {
      control: clearBuild, busy: "Clearing build files…", repaint: storage => {
        const diskUse = clearBuild.closest("[data-disk-use]");
        const report = { "[data-build-size]": storage.build_bytes, "[data-copy-size]": storage.copy_bytes };
        for (const [selector, bytes] of Object.entries(report)) {
          const size = diskUse?.querySelector(selector);
          if (size) size.textContent = setupModule.preparedSize(bytes);
        }
        actionMessage(clearBuild, "Build copy and build folder cleared.");
      },
    } }).catch(() => {});
    return;
  }
  const cleanup = e.target.closest("[data-cleanup]");
  if (cleanup) {
    const cleanupView = current, cleanupProject = cleanup.dataset.cleanup;
    api(`/api/projects/${encodeURIComponent(cleanup.dataset.cleanup)}/cleanup`, { method: "POST", body: { item: cleanup.dataset.item }, action: { control: cleanup, busy: "Cleaning up…" } }).then(st => {
      const health = cleanup.closest("#health");
      cleanup.closest("[data-build-storage]").outerHTML = setupModule.buildStorageHtml(cleanup.dataset.cleanup, st.builds, folderPath, { compact: Boolean(health) });
      health?.querySelector('[data-health-check="disk"]')?.click();
      if (current === cleanupView && current?.p === cleanupProject && current?.storage) { current.storage = st; current.paint(); }
    }).catch(() => {}); return;
  }
  const clearPrepared = e.target.closest("[data-clear-prepared]");
  if (clearPrepared) { if (!(await confirmAction({ action: "Clear prepared files", message: "Foreman deletes the prepared files, which cannot be undone, but it reinstalls them before the next task." }, clearPrepared))) return; const page = current;
    await api(`/api/projects/${encodeURIComponent(clearPrepared.dataset.clearPrepared)}/prepared`, { method: "DELETE", action: {
      control: clearPrepared, busy: "Clearing prepared files…", repaint: async storage => {
        if (current !== page) return;
        if (page.storage) { page.storage = { ...page.storage, prepared: storage }; page.paint(true); }
        else {
          const value = clearPrepared.closest("[data-disk-use]")?.querySelector("[data-prepared-size]");
          if (value) value.textContent = setupModule.preparedSize(storage.bytes);
        }
      },
    } }).catch(() => {}); return; }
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
  const copyBtn = e.target.closest("[data-copy]");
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
  const nextB = e.target.closest("[data-next-build]");
  if (nextB) { document.getElementById("jira-build").value = nextB.dataset.nextBuild; return; }
  if (current === views.release && current.releaseClick?.(e.target, current)) return;
  const sync = e.target.closest("[data-sync]");
  if (sync) { sync.disabled = true; sync.textContent = "Updating Jira…"; api(`/api/tasks/${encodeURIComponent(sync.dataset.sync)}/jira/sync`, { method: "POST", body: { build: (sync.dataset.build ?? document.getElementById("jira-build")?.value ?? "").trim() } }).then(() => refreshAll()).catch((ex) => { const er = document.getElementById("jira-sync-err"); if (er) { er.textContent = ex.message; er.hidden = false; } else { views.release.error = ex.message; views.release.refresh(); } sync.disabled = false; sync.textContent = "Try the Jira update again"; }); return; }
  const send = e.target.closest("[data-answer-send]");
  if (send) { sendAnswers(send.dataset.answerSend, send); return; }
  const close = e.target.closest("[data-close-note]");
  if (close) { store.drafts.delete(close.dataset.closeNote); store.errors.delete(close.dataset.closeNote); current.paint(); return; }
  const refreshMap = e.target.closest("[data-refresh-map]");
  if (refreshMap) {
    const item = store.overview.waiting?.find(row => row.id === refreshMap.dataset.refreshMap);
    if (!item?.action) { actionMessage(refreshMap, "Open the review to see the latest map draft."); return; }
    const page = current;
    refreshMap.disabled = true;
    try {
      await api(item.action.post, { method: "POST", body: { draft_finished: item.since }, action: { control: refreshMap, busy: "Refreshing the map…", error: refreshMap.parentElement.querySelector('[role="alert"]') } });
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
    ${t.state === "decision" ? '<span class="state wait tone-wait">Needs your decision</span>' : t.state === "stuck" ? '<span class="state bad stuck-segment">Stuck, needs you</span>' : ""}
    <p class="where">${where ? `<a class="pchip" style="${pc(t.project)}" href="/p/${esc(t.project)}">${pdot(t.project)}${esc(projectName(t.project))}</a> ` : ""}<a class="tnum" href="/t/${esc(t.id)}">${esc(t.id)}</a>${t.jira_key ? ", " + esc(t.jira_key) : ""}</p>
    <h3><a href="/t/${esc(t.id)}">${esc(t.title)}</a></h3>${replyMarker(t.id)}
    <p class="why">${t.state === "decision" ? `<strong>${esc(statusSentence(t))}</strong>` : esc(statusSentence(t))}</p>${findings}${agentNote(t)}
    ${actionsHtml(t, { showCancelOnly: false, stop: t.state === "stuck" || t.state === "decision" ? {} : null })}${move ? backlogAction(t) : ""}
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
  const waiting = ["inbox", "queued"].includes(t.state) && store.waiting.has(t.id);
  const line = waiting ? statusSentence(t) : sub ?? (live ? store.activity.get(t.id) || statusSentence(t) : (backlogWaits(t).length || ["inbox", "queued"].includes(t.state) && (t.overlap || t.after?.length)) ? statusSentence(t) : "");
  return `<li data-key="${esc(t.id)}" class="action-row">
    <div><a class="t" href="/t/${esc(t.id)}">${esc(t.title)}</a>${replyMarker(t.id)}
    <span class="state ${stateClass(t)}">${esc(stateWord(t))}</span>
    <span class="sub">${tnum(t.id)}${t.deep_review ? esc(deepReviewLabel(t)) + ". " : ""}${where ? pdot(t.project) + esc(projectName(t.project)) + (line ? ". " : "") : ""}<span data-activity="${esc(t.id)}">${esc(line)}</span></span></div>
    ${move ? backlogAction(t) : ""}${move && store.errors.has(t.id) ? `<span class="inline-error" role="alert">${esc(store.errors.get(t.id))}</span>` : ""}
  </li>`;
}
function finishedRow(t, { where = true } = {}) {
  return `<li data-key="${esc(t.id)}"><a class="t" href="/t/${esc(t.id)}">${esc(t.title)}</a>${replyMarker(t.id)}<span class="meta">${esc(stateWord(t))}, ${esc(when(t.updated))}</span>
    <span class="sub">${tnum(t.id)}${where ? pdot(t.project) + esc(projectName(t.project)) : ""}${t.deep_review ? (where ? ". " : "") + esc(deepReviewLabel(t)) : ""}</span></li>`;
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
const trail = (...steps) => `<nav class="trail" aria-label="You are here">${[["/", "Board"], ...steps].map(([href, name]) => `<a href="${esc(href)}">${/^\/p\/[^/]+$/.test(href) ? pdot(decodeURIComponent(href.slice(3))) : ""}${esc(name)}</a>`).join("")}</nav>`;
function projectNav(p, current) {
  return `<nav class="project-tabs" aria-label="Project pages">${projectTabs({ base: "/p/" + encodeURIComponent(p), p, current, esc })}</nav>`;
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
    paint(...args) { this.implementation?.paint?.apply(this, args); },
    unmount() { this.implementation?.unmount?.call(this); },
  };
}

const views = {
  setup: lazyPage(() => import("./page-setup.js").then(module => module.setup)),
  home: lazyPage(() => import("./page-board.js").then(module => module.home)),

  project: lazyPage(() => import("./page-project.js").then(module => module.project)),

  task: lazyPage(() => import("./page-task.js").then(module => module.task)),
  featureFinish: lazyPage(() => import("./page-feature-finish.js").then(module => module.featureFinish)),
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
    async refresh(ownerAction) { if (this.module) await this.module.refresh.call(this, ownerAction); },
    paint() { this.module?.paint.call(this); },
  },
  search: lazyPage(() => import("./page-search.js").then(({ search }) => ({
    load() { return search.load(view, new URLSearchParams(location.search), { api, esc, go, projectName, pdot, projects: store.overview.projects }); },
  }))),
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
    async refresh() { await this.refreshModelCards?.(); }, paint() {},
  },
  projectChat: lazyPage(() => import("./page-project-chat.js").then(module => module.projectChat)),
  machine: lazyPage(() => import("./page-machine.js").then(module => ({ ...module.machine, patch }))),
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

function allowanceSection(data, figure) {
  const rows = Object.entries(data.allowance || {}).map(([agent, reading]) => {
    const codex = agent === "codex", name = codex ? "Codex" : "Claude";
    const limit = reading.ceiling == null ? "No limit" : `Limit ${figure(reading.ceiling / 100, "percent")}`;
    const unknown = codex ? "Foreman checks before the next Codex step when its limit is on. Until a reading is available, Codex can run." : "Updates after each Claude task run.";
    return `<li><div><strong>${name}</strong>, ${limit}
      ${reading.percent != null ? `<p>${figure(reading.percent / 100, "percent")} used</p><div class="allowance-bar"><span class="bar" style="width:${Number(reading.percent)}%"></span>${reading.ceiling != null ? `<i style="left:${Number(reading.ceiling)}%"></i>` : ""}</div>` : `<p class="empty">${esc(reading.error || (reading.checked ? "No current reading." : "Not read yet."))} ${unknown}</p>`}
      <p class="hint">${reading.resets_at ? "Allowance reset " + esc(new Date(reading.resets_at).toLocaleString()) + ". " : ""}${reading.checked ? "Checked " + esc(new Date(reading.checked).toLocaleString()) + "." : ""} ${esc(reading.executable || "")}</p></div></li>`;
  }).join("");
  const runs = data.fallbackRuns;
  return section("Allowance", null, `<ul class="rows allowance">${rows}</ul><details class="adv"><summary>Fallback runs (${figure(runs.length)})</summary>${runs.length ? runs.map(r => `<p><a href="/t/${esc(r.task)}">${esc(data.titles?.[r.task] || r.task)}</a> <span class="soft">(${esc(r.step === "critic" ? "Plan check" : r.step)})</span><br>${esc(fallbackText(r.fallback, r))}${r.fallback.reason === "ceiling" ? "" : " to " + esc(r.agent) + " " + esc(r.model)}</p>`).join("") : '<p class="empty">No steps switched agents in this period. Choose a longer period to see earlier runs.</p>'}</details>`);
}

function modelRuleFields(prefix, step, rule, inherited, inheritLabel = "Same as above") {
  const inherit = inherited ? (step === "research" ? inheritLabel : `${inheritLabel} (currently ${modelLabel(inherited)})`) : "";
  return `<div class="two"><div><label for="mr-${prefix}-a">${modelStepName(step)} agent</label><select id="mr-${prefix}-a">${inherit ? `<option value="__inherit" ${!rule ? "selected" : ""}>${esc(inherit)}</option>` : ""}${["claude", "codex"].map((a) => `<option value="${a}" ${rule?.agent === a ? "selected" : ""}>${a === "claude" ? "Claude" : "Codex"}</option>`).join("")}</select></div>
    <div><label for="mr-${prefix}-m">Model</label><span id="mr-${prefix}-slot">${modelPicker(step, rule?.agent || inherited?.agent || "claude", rule ? rule.model : inherited ? "__inherit" : "", prefix, inherit)}</span></div></div>
    <label for="mr-${prefix}-e">Effort</label><select id="mr-${prefix}-e">${[["", inherited && !rule ? `${inheritLabel} (currently ${inherited.effort === "auto" ? "Auto" : inherited.effort || "agent default"})` : "Agent default"], ["auto", "Auto, Foreman picks from the task"], ["low", "Low"], ["medium", "Medium"], ["high", "High"]].map(([value, label]) => `<option value="${value}" ${rule?.effort === value ? "selected" : ""}>${label}</option>`).join("")}</select>
    <p class="hint">Auto chooses low for small routine edits and high for sensitive changes, large tasks and reviews. Pick a level to always use it for this step. A step that uses “Same as…” for its model takes that effort too; to set a different effort here, pick an agent and model for this step.</p>`;
}
function readModelRule(prefix) {
  const agent = document.getElementById(`mr-${prefix}-a`).value, model = document.getElementById(`mr-${prefix}-m`).value;
  const effort = document.getElementById(`mr-${prefix}-e`).value;
  return agent === "__inherit" || model === "__inherit" ? null : { agent, model, ...(effort ? { effort } : {}) };
}
function setModelFields(prefix, step, rule, inherited, inheritLabel = "Same as above") {
  const agent = document.getElementById(`mr-${prefix}-a`);
  agent.value = rule?.agent ?? "__inherit";
  const label = inherited ? (step === "research" ? inheritLabel : `${inheritLabel} (currently ${modelLabel(inherited)})`) : "";
  document.getElementById(`mr-${prefix}-slot`).innerHTML = modelPicker(step, rule?.agent || inherited?.agent || "claude", rule?.model ?? "__inherit", prefix, label);
  document.getElementById(`mr-${prefix}-e`).value = rule?.effort || "";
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
      const r = await api(`/api/projects/${encodeURIComponent(p)}/rules/draft`, { method: "POST", body: { ask: said.join("\n"), draft, rules: rules.value }, action: { control: go, managed: true } });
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
      await api(base + path, { method: body === null ? "DELETE" : "PUT", action: { control: button, managed: true }, ...(body === null ? {} : { body }) });
      // An open disclosure would defer replacing the form with the connected controls.
      const disclosure = button.closest("#pf-jira-connection, #pf-tg-connection")?.querySelector("details[open]");
      if (disclosure) disclosure.open = false;
      await paintProjectConnections(p, layout);
      if (after) await after();
    } catch (ex) { fail(error, ex); button.disabled = false; button.textContent = label; }
  };
  const connectionForm = (id, label, peers, summary, fields) => peers.length ? `
    <div><label for="${id}">${label}</label><div class="field-row">
      <select id="${id}">${peers.map(([value, name]) => `<option value="${esc(value)}">${esc(name)}</option>`).join("")}</select>
      <button type="button" id="${id}-use">Use this connection</button></div>
      <p class="hint">Choose a project to reuse its connection without entering a token.</p></div>
    <details class="adv"><summary>${summary}</summary><div class="form">${fields}</div></details>` : fields;
  const j = connections.jira, jiraPeers = others.filter((pr) => pr.connections.jira.configured)
    .map(({ id, name, connections }) => [id, `${name} (${connections.jira.site.replace(/^https?:\/\//, "")})`]);
  const tickets = document.getElementById("pf-jira-tickets");
  if (tickets) tickets.hidden = !j.configured;
  draw(jiraEl, [j, jiraPeers], `<div class="form">
    ${j.configured ? `<p>Connected to <strong>${esc(j.site)}</strong> as ${esc(j.email)}.</p><div class="actions flush"><button type="button" id="j-off">Disconnect Jira</button></div>` :
      connectionForm("j-same", "Use the same Jira connection as", jiraPeers, "Connect a different Jira site", `
      <div class="two"><div><label for="j-site">Site</label><input id="j-site" type="text" placeholder="yourname.atlassian.net" data-keep="j-site"></div><div><label for="j-email">Email</label><input id="j-email" type="text" data-keep="j-email"></div></div>
      <div><label for="j-token">API token</label><input id="j-token" type="password" autocomplete="off" data-keep="j-token"><p class="hint">Create one at id.atlassian.com under Security, API tokens. It is stored only in a private file on this Mac.</p></div>
      <div class="actions flush"><button type="button" class="primary" id="j-save">Connect Jira</button></div>`)}
    <p class="inline-error" id="j-err" role="alert" hidden></p></div>`, () => {
    const after = async () => { document.getElementById("pf-jira-pick").innerHTML = ""; await paintJiraPicker(p); const pr = (await api(base + "?view=settings")).project; await paintJiraOptions(p, pr.jira); layout?.(document.getElementById("pf-jira-opts")); };
    bind(document.getElementById("j-save"), "click", (e) => save(e.target, "/jira/connection", { site: "https://" + document.getElementById("j-site").value.trim().replace(/^https?:\/\//, "").replace(/\/.*$/, ""), email: document.getElementById("j-email").value.trim(), token: document.getElementById("j-token").value }, "j-err", after));
    bind(document.getElementById("j-same-use"), "click", (e) => save(e.target, "/jira/connection", { same_as: document.getElementById("j-same").value }, "j-err", after));
    bind(document.getElementById("j-off"), "click", (e) => save(e.target, "/jira/connection", null, "j-err", after));
  });
  const tg = connections.telegram, botPeers = others.filter((pr) => pr.connections.telegram.configured)
    .map(({ id, name, connections }) => [id, connections.telegram.bot_username ? `${name} (@${connections.telegram.bot_username})` : name]);
  draw(tgEl, [tg, j.configured, botPeers], `<div class="form">
    ${tg.configured ? tg.paired ? `<p>Connected as <strong>@${esc(tg.bot_username)}</strong> in ${esc(tg.chat_title)}.</p>` : `
      <p>In Telegram, send this to <strong>@${esc(tg.bot_username)}</strong> in the chat for this project:</p><div class="prose"><pre><code>/pair ${esc(tg.pairing_code)}</code></pre></div>
      <div class="actions flush"><button type="button" id="tg-done">Check pairing</button></div>` :
      connectionForm("tg-same", "Use the same bot as", botPeers, "Connect a different Telegram bot", `
      <div><label for="tg-token">Bot token</label><input id="tg-token" type="password" autocomplete="off" data-keep="tg-token"><p class="hint">Message @BotFather in Telegram and send /newbot to create a bot. For a topic per project, add it to a group with Topics turned on and make it an admin.</p></div>
      <div class="actions flush"><button type="button" class="${j.configured ? "primary" : "quiet"}" id="tg-save">Connect this bot</button></div>`)}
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

async function paintJiraPicker(p) {
  const el = document.getElementById("pf-jira-pick"), box = document.getElementById("pf-jira"); if (!el || !box) return;
  if (document.getElementById("pf-jira-tickets").hidden) { box.oninput = null; return; }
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
  if (document.getElementById("pf-jira-tickets").hidden) { el.innerHTML = ""; return; }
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
      ${sel("pf-jdone-who-" + K, "And assign it to", "Foreman also adds one internal note with the build number you give when you choose Accept and land. Nothing else is written to Jira.", people, jira.done_assignee, "Leave the assignee")}`;
  } catch (e) { el.innerHTML = `<p class="hint">Ticket workflow choices appear here once Jira is connected. ${esc(e.message)}</p>`; }
}
function readProjectFields(prepare) {
  const v = (id) => document.getElementById(id).value.trim(), jira = v("pf-jira").toUpperCase();
  const pick = (id) => document.getElementById(id)?.value || undefined;
  const keys = [...new Set(jira.split(/[\s,]+/).filter(Boolean))];
  const flowOf = (K) => { const who = document.getElementById("pf-jdone-who-" + K); return who ? { start_status: pick("pf-jstart-" + K), done_status: pick("pf-jdone-" + K), done_assignee: who.value || undefined, done_assignee_name: who.value ? who.selectedOptions[0].textContent : undefined } : (savedJiraFlows[K] || {}); };
  const flow = keys.length ? { ...flowOf(keys[0]), ...(keys.length > 1 ? { also: keys.slice(1).map((K) => ({ project: K, ...flowOf(K) })) } : {}) } : {};
  return { ...readAutomaticPlanApproval(),
    fast_lane: { off: !document.getElementById("pf-quick").checked, lines: Number(v("pf-quick-lines")), files: Number(v("pf-quick-files")) }, keep_local_base: document.getElementById("pf-keep-local").checked, ...setupModule.readCacheFields(), keep_finished_days: Number(v("pf-keep-finished")), checks_one_at_a_time: document.getElementById("pf-checks-serial").checked, plan_critic: document.getElementById("pf-plan-critic").checked, research_web: document.getElementById("pf-research-web").checked,
    research_team: document.getElementById("pf-research-team")?.checked, research_budget: { minutes: Number(v("pf-research-minutes")), tokens: Number(v("pf-research-tokens")) }, model_rules: { research: readModelRule("research") }, name: v("pf-name"), task_prefix: document.getElementById("pf-task-prefix")?.value.trim(), base: v("pf-base"), setup: v("pf-setup"), checks: v("pf-checks").split("\n").map((x) => x.trim()).filter(Boolean), agent: v("pf-agent"), rules: v("pf-rules"), shared_rules: v("pf-shared-mode") === "off" ? "" : v("pf-shared-mode") === "file" ? v("pf-shared-rules") : null, ...(keys.length ? { jira: { project: keys[0], ...flow } } : {}),
    build_gate: { enabled: document.getElementById("pf-build-enabled").checked, command: v("pf-build-command") },
    prepare: { generated_from: prepare?.generated_from, ...Object.fromEntries([["packages", "pf-packages"], ["pods", "pf-pods"], ["generated", "pf-generated"]].filter(([, id]) => v(id)).map(([key, id]) => [key, v(id).split(",").map(x => x.trim()).filter(Boolean)])), ...(v("pf-install") ? { install_command: v("pf-install") } : {}), ...(v("pf-pod-command") ? { pod_command: v("pf-pod-command") } : {}), ...(v("pf-build-dir") ? { build_dir: v("pf-build-dir") } : {}) },
    ...((document.querySelector("[data-agent-path]") || v("pf-protected").trim()) ? { share_agents: Object.fromEntries([...document.querySelectorAll("[data-agent-path]")].map(box => [box.dataset.agentPath, box.checked]).concat(v("pf-protected").split("\n").map(path => path.trim()).filter(Boolean).map(path => [path, false]))) } : {}),
    share: v("pf-share").split("\n").map((x) => x.trim()).filter(Boolean),
    release: v("pf-release"),
    release_checks: v("pf-release-checks").split("\n").map(line => line.trim()).filter(Boolean),
    release_style: v("pf-release-style"),
    release_notes_file: document.getElementById("pf-release-notes-on").checked ? v("pf-release-notes-file").trim() : "",
    ...(document.querySelector('input[name="pf-color"]:checked') ? { color: document.querySelector('input[name="pf-color"]:checked').value } : {}),
    exports: v("pf-exports").split("\n").map((l) => l.split("|").map((x) => x.trim())).filter((x) => x[0] && x[1] && x[2]).map(([name, command, file]) => ({ name, command, file })),
    ...readTryFields(v),
    gates: { ...(v("pf-picture-update") ? { picture_update: v("pf-picture-update") } : {}),
      ...(v("pf-test-files-at-once") ? { test_files_at_once: Number(v("pf-test-files-at-once")) } : {}), ...(v("pf-g-types") ? { types: v("pf-g-types") } : {}), ...(document.getElementById("pf-g-types-strict").checked ? { types_strict: true } : {}), ...(v("pf-g-lint") ? { lint: v("pf-g-lint") } : {}), ...(v("pf-g-tests") ? { tests: v("pf-g-tests") } : {}), ...(v("pf-g-tests_full") ? { tests_full: v("pf-g-tests_full") } : {}), ...(document.getElementById("pf-g-tests-full-at-landing").checked ? { tests_full_at_landing: true } : {}), tests_always: v("pf-g-tests_always").split("\n").map(x => x.trim()).filter(Boolean), tests_alone: v("pf-g-tests_alone").split("\n").map(x => x.trim()).filter(Boolean), sensitive: v("pf-g-sens").split(",").map((x) => x.trim()).filter(Boolean) } };
}

// Chats mounted on the current page; unmounted when the page changes.
const openChats = [];
function openChat(host, options) { const c = chatModule.mountChat(host, { ...options, patch: (el, html, repaint) => patch(el, html, repaint, true), onSeen: (scope, id, messages) => { if (chatFocused()) markSeen(scope, id, messages); } }); openChats.push(c); return c; }

// ---------- routing ----------
let current = views.home;
async function render() {
  queued.clear();
  const painted = quiet();
  pending.clear();
  if (above) above.hidden = true;
  newItems.clear();
  revealItems.clear();
  updateNewItems();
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
  page.paint = (ownerAction = false) => {
    if (current !== page) return;
    if (ownerAction === true) {
      const previousTurn = userTurn;
      userTurn = true;
      queued.delete(page);
      try { return holdAnchor(commit); }
      finally { userTurn = previousTurn; }
    }
    if (loading || userTurn || !["home", "task", "project", "release", "usage"].includes(name)) { queued.delete(page); return holdAnchor(commit); }
    queuePaint(page, commit);
  };
  paintNav();
  try {
    if (name === "home") {
      try {
        if (!sessionStorage.getItem("foreman-setup-seen")) {
          const { finished } = await api("/api/setup?finished");
          if (current !== page) return;
          sessionStorage.setItem("foreman-setup-seen", "1");
          if (!finished) { history.replaceState(null, "", "/setup"); return render(); }
        }
      } catch { /* The board remains available if setup cannot be checked. */ }
    }
    if (name !== "home") await Promise.all([
      /^(task|projectChat)$/.test(name) && (chatModule || import("./chat.js").then(module => chatModule = module)),
      /^(projectNew|projectEdit|settings|release)$/.test(name) && (setupModule || import("./setup.js").then(module => setupModule = module)),
      name === "task" && (tryPage || import("./page-try.js").then(module => tryPage = module)),
      name === "task" && (buildErrors || import("./build-errors.js").then(module => buildErrors = module)),
      name === "task" && (mergeReviewModule || import("./page-merge-review.js").then(module => mergeReviewModule = module)),
      name === "task" && (researchModule || import("./page-research.js").then(module => researchModule = module)),
      /^(task|projectEdit)$/.test(name) && (insightsModule || import("./insights.js").then(module => insightsModule = module)),
      /^(project|task|release)$/.test(name) && (featuresModule || import("./features.js").then(module => featuresModule = module)),
    ]);
    if (current === page) { await page.load(params); seenOpenChats(); }
  }
  catch (error) {
    if (current === page && !uiStale()) view.innerHTML = `<p class="empty" role="alert">${esc(error.message)} Reload the page to try again.</p>`;
  }
  finally { loading = false; showStale(); void Promise.resolve(overviewRequest).then(painted); }
}
function go(url) {
  if (url !== location.pathname + location.search + location.hash) history.pushState(null, "", url);
  render().then(() => {
    if (document.activeElement?.id && location.hash === "#" + document.activeElement.id) return;
    (view.querySelector("#knowledge-query[autofocus]") || view).focus({ preventScroll: true });
    const anchor = location.hash && document.getElementById(location.hash.slice(1));
    if (anchor) anchor.scrollIntoView(); else scrollTo(0, 0);
  });
}
addEventListener("popstate", render);
function paintNav() { return holdAnchor(updateNav); }
function updateNav() {
  document.getElementById("update-notice").hidden = !uiStale();
  document.getElementById("test-copy-notice").hidden = store.overview.worker_enabled !== false;
  paintMachineMeter(store.machine, store.overview.mac);
  document.getElementById("mac-status").textContent = boardMac(store.overview);
  const path = location.pathname;
  const cur = (on) => (on ? 'aria-current="page"' : "");
  const n = boardWaiting(store.overview).filter(t => !snoozed(t)).length + boardOwnerNotices(store.overview.task_notices || []).length;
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
  if (Notification.permission === "denied") return { label: "Blocked", tone: "", hint: "Your browser is blocking notifications for this site. Open the site settings in your browser (the icon left of the address), allow notifications, then reload this page." };
  return { label: "Notifications off", tone: "", hint: "Turn on notifications to see replies while Foreman is in the background.", canRequest: true };
}
function setReplyAlerts(on) {
  localStorage.setItem("foreman-chat-alerts", on ? "on" : "off");
  if (!on) for (const key of [...replyToasts.keys()]) dismissToast(key);
}

// ---------- live updates ----------
let loadedUi = /^\/assets\/([a-f0-9]{12})\/app\.js$/.exec(new URL(import.meta.url).pathname)?.[1];
function uiStale() { return !!loadedUi && !!store.overview.ui_version && store.overview.ui_version !== loadedUi; }
const staleHtml = () => '<div class="card notice meta-line" role="status"><span>Foreman was updated. Reload to use the new version.</span><button type="button" class="primary" data-reload>Reload</button></div>';
let reloadTimer;
const editedFields = new WeakSet();
function rememberEdit({ target }) {
  if (target.matches("textarea, input, [contenteditable]")) editedFields.add(target);
}
function reloadWhenSafe() {
  reloadTimer = null;
  if (!uiStale()) return;
  const edited = [...document.querySelectorAll("textarea, input, [contenteditable]")].some(field => {
    if (field.matches("[type=checkbox],[type=radio],[type=range],[type=color],#jump:not([open]) input")) return false;
    if (field.isContentEditable) return editedFields.has(field);
    return field.value !== field.defaultValue || (field.value && editedFields.has(field));
  });
  const unsent = current.hasDraft?.() || diffModule?.hasComments() || current.files?.length || current.readingFiles || openChats.some(chat => chat.hasDraft());
  if (unsent || activeRequests || store.pending.size || store.drafts.size || store.answers.size || edited || document.querySelector("dialog[open], [role=dialog]:not([hidden])")) {
    reloadTimer = setTimeout(reloadWhenSafe, 500);
    return;
  }
  history.replaceState({ ...history.state, uiReturn: { tab: current.tab, y: scrollY } }, "");
  location.reload();
}
function showStale() {
  if (!uiStale()) return;
  holdAnchor(showStaleNotice);
  reloadTimer ??= setTimeout(reloadWhenSafe, 0);
}
function showStaleNotice() {
  for (const el of view.querySelectorAll("p.empty, .inline-error")) {
    if (el.matches("p.empty") ? el.textContent.trim() === "Loading…" : !el.hidden && el.textContent.trim()) el.outerHTML = staleHtml();
  }
  if (!view.innerHTML.trim()) view.innerHTML = staleHtml();
}
addEventListener("unhandledrejection", showStale);
addEventListener("error", showStale);
document.addEventListener("input", rememberEdit, true);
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
async function loadOverview(afterWrite = false) {
  if (afterWrite || !overviewRequest) {
    overviewDirty = false;
    const request = overviewRequest = api("/api/overview").then(data => {
      if (overviewRequest !== request) return;
      store.overview = data;
      overviewError = null;
      loadedUi ??= data.ui_version;
      remember([...data.needs_you, ...data.running, ...data.recent]);
    }).catch(error => {
      if (overviewRequest !== request) return;
      overviewDirty = true; overviewError = error.message;
    }).finally(() => { if (overviewRequest === request) overviewRequest = null; });
  }
  await overviewRequest;
  // A second write may have superseded our refresh while it was in flight.
  while (afterWrite && overviewRequest) await overviewRequest;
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
        await page.refresh();
      } else if (page === views.task) {
        if (reconnect || projects.has(page.data?.task?.project) || changes.some(({ id, project }) => !id && project === page.data?.task?.project ||
          id === page.id || ["inbox", "queued"].includes(page.data?.task?.state) || page.data?.task?.state === "landing" && project === page.data.task.project || page.data?.task?.after?.includes(id) ||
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
      if (change.detail_only && store.overview.running?.some(task => task.state === "landing" && task.id === change.id) &&
        store.overview.running.some(task => ["inbox", "queued"].includes(task.state) && task.project === change.project)) change.detail_only = false;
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
      const { ui_version, project, machine } = JSON.parse(e.data);
      if (machine) { store.machine = machine; return paintMachineMeter(machine, store.overview.mac); }
      if (ui_version) { store.overview.ui_version = ui_version; paintNav(); showStale(); return; }
      if (project) liveProjects.add(project);
      liveOverview = overviewDirty = true; refreshSoon();
    } catch {}
  });
  es.addEventListener("activity", (e) => {
    try {
      const { id, text, wait_kind } = JSON.parse(e.data); if (wait_kind) store.waiting.add(id); else store.waiting.delete(id); const line = String(text ?? "").split("\n").find((l) => l.trim()) ?? ""; store.activity.set(id, line.length > 200 ? line.slice(0, 200).trimEnd() + "…" : line);
      queuePaint("activity:" + id, () => {
        const nodes = document.querySelectorAll(`[data-activity="${CSS.escape(id)}"]`);
        if (nodes.length) nodes.forEach(node => patch(node, esc(store.activity.get(id) || node.dataset.fallback || "") + tryWaitLink(store.activity.get(id) || node.dataset.fallback)));
        else if (current === views.home && store.overview.running.some(task => task.id === id) || current === views.task && current.id === id && store.activity.get(id)) current.paint();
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
  captureApiActions(document);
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
  const saved = history.state?.uiReturn;
  if (saved && current === startingPage) {
    const { uiReturn, ...state } = history.state;
    history.replaceState(state, "");
    if (saved.tab && saved.tab !== current.tab) {
      if (current === views.task) {
        current.tab = saved.tab;
        await current.refresh(true, true);
        if (current === startingPage) current.paint(true);
      } else if (current.selectTab) await current.selectTab(saved.tab);
      else [...view.querySelectorAll("[data-queue-tab]")].find(b => b.dataset.queueTab === saved.tab)?.click();
    }
    if (current === startingPage && saved.tab === "changes") await current.diffView?.ready;
    if (current === startingPage) scrollTo(0, saved.y);
  }
}
const started = start();

export {
  boardStopAdvice, paintNav, started, routes, backlogControls, view, store, esc, folderPath, api, patch, pc, pdot, projectName, bind, allowanceSection, cacheUsage, section, tokens, dayLabel, tnum, knownTasks, current, trail, projectNav, mountDiff, pollWhenVisible, setupModule, insightsModule, loadOverview, when, md, cliUpdatesCard, selfUpdateCard, theme, setTheme,
  alertsOn, setReplyAlerts, notificationStatus, MODELS, modelLabel, modelRuleFields, readModelRule, setModelFields, routingRows, numberOptions, testFileLimits, timeOptions, pcOf, PROJECT_COLORS, jiraKeys, readProjectFields, paintJiraOptions, paintJiraPicker, wireRuleHelp, paintProjectConnections, go, dragsFiles,
  loadingLine, overviewDirty, overviewRequest, rememberDependencies, recentRows, updateSentence, updateList, overviewError, remember, pmark, ticket, waitingRow, steady, row, finishedRow, featuresModule, mergeReviewModule, researchModule, holdAnchor, unreadFor, hasPlan, readChatStorage, resetConsolePoll,
  chatFocused, markSeen, stateClass, stateWord, LIVE, fallbackText, statusSentence, actionsHtml, agentNote, reviewFindings, buildErrors, tryHtml, showUndo, refreshAll, updatePinHeight, openChat, seenOpenChats, reportHtml, gateLogHtml, gateReviewHtml, refreshOnReconnect, render,
};
