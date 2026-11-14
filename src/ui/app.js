// Foreman board. No build step: one ES module, server-sent events for live updates.
// Rule: every click answers at once (optimistic), the server confirms afterwards.

const view = document.getElementById("view");
const nav = document.getElementById("nav");
const linkState = document.getElementById("link-state");

const store = {
  overview: { needs_you: [], running: [], recent: [], projects: [] },
  activity: new Map(), // task id -> latest plain sentence
  drafts: new Map(),   // task id -> { key, text } an open note box
  pending: new Map(),  // task id -> "Approving…"
  errors: new Map(),   // task id -> plain sentence
};

// ---------- small helpers ----------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function api(path, options) {
  let res;
  try {
    res = await fetch(path, options && { method: options.method, headers: { "content-type": "application/json" }, body: JSON.stringify(options.body ?? {}) });
  } catch {
    throw new Error("Foreman isn't answering. Check that it is running on this Mac.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "That didn't work. Try again.");
  return data;
}

const sameDay = (a, b) => a.toDateString() === b.toDateString();
function when(iso) {
  if (!iso) return "";
  const d = new Date(iso), now = new Date();
  if (sameDay(d, now)) return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const opts = d.getFullYear() === now.getFullYear() ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" };
  return d.toLocaleDateString([], opts);
}
const dayLabel = (day) => { const d = new Date(day + "T12:00:00"); return sameDay(d, new Date()) ? "Today" : d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" }); };
const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
function tokens(n) {
  n = Number(n) || 0;
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + "M";
  if (n >= 1e3) return Math.round(n / 1e3) + "k";
  return String(n);
}
const projectName = (id) => store.overview.projects.find((p) => p.id === id)?.name || id;

const STATE_WORDS = {
  inbox: "Waiting to start", planning: "Planning", "plan-ready": "Plan ready for you", queued: "In line",
  running: "Working", checking: "Checking the work", ready: "Ready for you", stuck: "Stuck", done: "Done", cancelled: "Cancelled",
};
const LIVE = new Set(["planning", "running", "checking"]);
const stateWord = (t) => STATE_WORDS[t.state] || t.state;
function statusSentence(t) {
  if (t.needs_you && t.needs_you_reason) return t.needs_you_reason;
  return {
    inbox: "Waiting to start.", planning: "Working out a plan.", "plan-ready": "The plan is ready for you to approve.",
    queued: "In line. It starts as soon as a slot is free.", running: "Working on it now.", checking: "Checking that the work does what was asked.",
    ready: "Finished and ready for you to look at.", stuck: "Stopped and needs you.", done: "Done.", cancelled: "Cancelled. Nothing more will run.",
  }[t.state] || "";
}

// Minimal, safe markdown: headings, lists, fenced code, inline code, bold, links, paragraphs.
function md(src) {
  if (!src || !src.trim()) return "";
  const inline = (s) => esc(s)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  const out = [];
  const lines = src.replace(/\r/g, "").split("\n");
  let i = 0, para = [];
  const flush = () => { if (para.length) { out.push("<p>" + inline(para.join(" ")) + "</p>"); para = []; } };
  while (i < lines.length) {
    const line = lines[i];
    if (/^```/.test(line)) {
      flush(); const code = []; i++;
      while (i < lines.length && !/^```/.test(lines[i])) code.push(lines[i++]);
      i++; out.push("<pre><code>" + esc(code.join("\n")) + "</code></pre>"); continue;
    }
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) { flush(); out.push("<h3>" + inline(h[2]) + "</h3>"); i++; continue; }
    const li = /^\s*(?:[-*]|(\d+)[.)])\s+(.*)$/.exec(line);
    if (li) {
      flush(); const ordered = Boolean(li[1]); const items = [];
      while (i < lines.length) {
        const m = /^\s*(?:[-*]|(\d+)[.)])\s+(.*)$/.exec(lines[i]);
        if (!m) break;
        items.push("<li>" + inline(m[2].replace(/^\[( |x)\]\s*/i, (_, c) => (c === " " ? "☐ " : "☑ "))) + "</li>"); i++;
      }
      out.push((ordered ? "<ol>" : "<ul>") + items.join("") + (ordered ? "</ol>" : "</ul>")); continue;
    }
    if (!line.trim()) { flush(); i++; continue; }
    para.push(line.trim()); i++;
  }
  flush();
  return out.join("");
}

// Re-render a region without losing what the owner is typing.
function patch(el, html) {
  if (!el) return;
  const a = document.activeElement;
  const key = a && el.contains(a) ? a.getAttribute("data-keep") : null;
  const sel = key && "selectionStart" in a ? [a.selectionStart, a.selectionEnd] : null;
  el.innerHTML = html;
  if (key) {
    const again = el.querySelector(`[data-keep="${CSS.escape(key)}"]`);
    if (again) { again.focus(); if (sel) try { again.setSelectionRange(sel[0], sel[1]); } catch {} }
  }
}

// ---------- actions the owner can take ----------
function actionsFor(t) {
  if (t.state === "plan-ready") return [
    { key: "approve", action: "approve", label: "Approve plan", busy: "Approving…", primary: true },
    { key: "change-plan", action: "change-plan", label: "Change the plan", busy: "Sending…", note: "What should change in the plan?", send: "Send changes" },
  ];
  if (t.state === "ready") return [
    { key: "accept", action: "accept", label: "Accept", busy: "Accepting…", primary: true },
    { key: "request-changes", action: "request-changes", label: "Request changes", busy: "Sending…", note: "What should be different?", send: "Send it back" },
  ];
  if (t.state === "stuck") {
    const list = [
      { key: "retry", action: "retry", label: "Try again", busy: "Starting again…", primary: true },
      { key: "retry-note", action: "retry", label: "Try again with a note", busy: "Starting again…", note: "What should it know this time?", send: "Try again with this note" },
    ];
    if (/budget|time|token/i.test(t.needs_you_reason || "")) list.unshift({ key: "more-budget", action: "more-budget", label: "Give it more time", busy: "Continuing…", primary: true }), (list[1].primary = false);
    list.push({ key: "cancel", action: "cancel", label: "Cancel task", busy: "Cancelling…", quiet: true });
    return list;
  }
  if (t.state === "done" || t.state === "cancelled") return [];
  return [{ key: "cancel", action: "cancel", label: "Cancel task", busy: "Cancelling…", quiet: true }];
}

function actionsHtml(t, { showCancelOnly = true } = {}) {
  const list = actionsFor(t).filter((a) => showCancelOnly || t.needs_you);
  if (!list.length) return "";
  const busy = store.pending.get(t.id);
  const draft = store.drafts.get(t.id);
  const open = draft && list.find((a) => a.key === draft.key);
  let html = "";
  if (open) {
    html += `<div class="note-box"><label for="note-${esc(t.id)}">${esc(open.note)}</label>
      <textarea id="note-${esc(t.id)}" data-keep="note-${esc(t.id)}" data-draft="${esc(t.id)}" rows="3" ${busy ? "disabled" : ""}>${esc(draft.text)}</textarea></div>
      <div class="actions">
        <button class="primary" data-act="${esc(open.key)}" data-task="${esc(t.id)}" ${busy ? "disabled" : ""}>${esc(busy || open.send)}</button>
        <button class="quiet" data-close-note="${esc(t.id)}" ${busy ? "disabled" : ""}>Never mind</button>
      </div>`;
  } else {
    html += `<div class="actions">` + list.map((a) =>
      `<button class="${a.primary ? "primary" : a.quiet ? "quiet" : ""}" data-act="${esc(a.key)}" data-task="${esc(t.id)}" ${busy ? "disabled" : ""}>${esc(busy && a.primary ? busy : a.label)}</button>`).join("") +
      (busy && !list.some((a) => a.primary) ? `<span class="soft">${esc(busy)}</span>` : "") + `</div>`;
  }
  const err = store.errors.get(t.id);
  if (err) html += `<p class="inline-error" role="alert">${esc(err)}</p>`;
  return html;
}

let knownTasks = new Map(); // id -> task, for whatever is on screen
const remember = (list) => list.forEach((t) => knownTasks.set(t.id, t));

async function act(taskId, key) {
  const t = knownTasks.get(taskId);
  if (!t) return;
  const a = actionsFor(t).find((x) => x.key === key);
  if (!a) return;
  const draft = store.drafts.get(taskId);
  if (a.note && (!draft || draft.key !== key)) { store.drafts.set(taskId, { key, text: "" }); store.errors.delete(taskId); current.paint(); document.getElementById("note-" + taskId)?.focus(); return; }
  if (a.note && !draft.text.trim()) { store.errors.set(taskId, "Write a short note first."); current.paint(); return; }
  store.pending.set(taskId, a.busy); store.errors.delete(taskId); current.paint();
  try {
    const { task } = await api(`/api/tasks/${encodeURIComponent(taskId)}/actions/${a.action}`, { method: "POST", body: a.note ? { note: draft.text.trim() } : {} });
    store.drafts.delete(taskId); knownTasks.set(task.id, task);
  } catch (e) { store.errors.set(taskId, e.message); }
  store.pending.delete(taskId);
  await refreshAll();
}

document.addEventListener("click", (e) => {
  const actBtn = e.target.closest("[data-act]");
  if (actBtn) { act(actBtn.dataset.task, actBtn.dataset.act); return; }
  const close = e.target.closest("[data-close-note]");
  if (close) { store.drafts.delete(close.dataset.closeNote); store.errors.delete(close.dataset.closeNote); current.paint(); return; }
  const link = e.target.closest("a[href]");
  if (link && link.origin === location.origin && !link.target && !e.metaKey && !e.ctrlKey && !link.pathname.startsWith("/api/")) { e.preventDefault(); go(link.pathname + link.search); }
});
document.addEventListener("input", (e) => {
  const id = e.target.dataset?.draft;
  if (id && store.drafts.has(id)) store.drafts.get(id).text = e.target.value;
});

// ---------- shared pieces ----------
function ticket(t, { where = true } = {}) {
  return `<article class="ticket ${t.state === "stuck" ? "stuck" : ""}">
    ${where ? `<p class="where"><a href="/p/${esc(t.project)}">${esc(projectName(t.project))}</a>${t.jira_key ? ", " + esc(t.jira_key) : ""}</p>` : t.jira_key ? `<p class="where">${esc(t.jira_key)}</p>` : ""}
    <h3><a href="/t/${esc(t.id)}">${esc(t.title)}</a></h3>
    <p class="why">${esc(statusSentence(t))}</p>
    ${actionsHtml(t, { showCancelOnly: false })}
  </article>`;
}
function row(t, { where = true, sub } = {}) {
  const live = LIVE.has(t.state);
  const line = sub ?? (live ? store.activity.get(t.id) || statusSentence(t) : "");
  return `<li>
    <a class="t" href="/t/${esc(t.id)}">${esc(t.title)}</a>
    <span class="state ${live ? "live" : t.state === "stuck" ? "bad" : ""}">${esc(stateWord(t))}</span>
    <span class="sub">${where ? esc(projectName(t.project)) + (line ? ". " : "") : ""}<span data-activity="${esc(t.id)}">${esc(line)}</span></span>
  </li>`;
}
function finishedRow(t, { where = true } = {}) {
  return `<li><a class="t" href="/t/${esc(t.id)}">${esc(t.title)}</a><span class="meta">${esc(stateWord(t))}, ${esc(when(t.updated))}</span>${where ? `<span class="sub">${esc(projectName(t.project))}</span>` : ""}</li>`;
}
const section = (title, n, body) => `<section><div class="sec-head"><h2>${esc(title)}</h2>${n != null ? `<span class="n">${n}</span>` : ""}</div>${body}</section>`;

// ---------- views ----------
const views = {
  home: {
    async load() { view.innerHTML = `<div id="home" class="stack"></div>`; document.title = "Foreman"; this.paint(); },
    async refresh() { this.paint(); },
    paint() {
      const o = store.overview; remember([...o.needs_you, ...o.running, ...o.recent]);
      const n = o.needs_you.length;
      const head = n === 0 ? "Nothing needs you" : n === 1 ? "1 thing needs you" : `${n} things need you`;
      const lede = n === 0
        ? (o.running.length ? "Work is moving. You'll see it here the moment something is ready or stuck." : store.overview.projects.length ? "Nothing is running. Open a project to start a task." : "")
        : "Each of these is waiting on a decision only you can make.";
      patch(document.getElementById("home"), `
        <div class="page-head"><h1>${esc(head)}</h1><p class="lede">${esc(lede)}</p></div>
        ${n ? `<section aria-label="Needs you">${o.needs_you.map((t) => ticket(t)).join("")}</section>` : ""}
        ${section("Working now", o.running.length || null, o.running.length ? `<ul class="rows">${o.running.map((t) => row(t)).join("")}</ul>` : `<p class="empty">Nothing is running.</p>`)}
        ${section("Recently finished", null, o.recent.length ? `<ul class="rows">${o.recent.slice(0, 12).map((t) => finishedRow(t)).join("")}</ul>` : `<p class="empty">Finished tasks show up here.</p>`)}`);
    },
  },

  project: {
    files: [],
    async load({ p }) {
      this.p = p; this.data = null; this.files = [];
      view.innerHTML = `
        <div class="page-head"><h1 id="p-name">${esc(projectName(p))}</h1><p class="crumb"><a href="/p/${esc(p)}/notes">Notes</a> &nbsp; <a href="/usage?project=${esc(p)}">Usage</a></p></div>
        <form class="composer" id="composer" autocomplete="off">
          <div><label for="c-title" class="soft">New task</label><input class="title-input" id="c-title" type="text" placeholder="What needs doing?" required maxlength="140"></div>
          <div><label for="c-req">Details</label><textarea id="c-req" rows="3" placeholder="What's wrong or wanted, and how you'll know it's right. Paste or drop screenshots here."></textarea></div>
          <div class="files" id="c-files"></div>
          <div class="composer-foot">
            <label class="btn" style="margin:0">Attach files<input id="c-file" type="file" multiple hidden></label>
            <button class="primary" id="c-go">Add task</button>
          </div>
          <p class="inline-error" id="c-err" role="alert" hidden></p>
        </form>
        <div id="p-body" class="stack"><p class="empty">Loading…</p></div>`;
      this.wireComposer();
      await this.refresh();
    },
    wireComposer() {
      const form = document.getElementById("composer"), err = document.getElementById("c-err"), filesEl = document.getElementById("c-files");
      const showFiles = () => { filesEl.innerHTML = this.files.map((f) => `<span>${esc(f.name)}</span>`).join(""); };
      const add = async (list) => {
        for (const f of list) {
          const base64 = await new Promise((ok) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(",")[1] || ""); r.readAsDataURL(f); });
          this.files.push({ name: f.name || `pasted-${this.files.length + 1}.png`, base64 });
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
        if (!title.value.trim()) return;
        btn.disabled = true; btn.textContent = "Adding…"; err.hidden = true;
        try {
          await api(`/api/projects/${encodeURIComponent(this.p)}/tasks`, { method: "POST", body: { title: title.value.trim(), request: req.value.trim(), attachments: this.files } });
          title.value = ""; req.value = ""; this.files = []; showFiles(); title.focus();
          await this.refresh();
        } catch (ex) { err.textContent = ex.message; err.hidden = false; }
        btn.disabled = false; btn.textContent = "Add task";
      });
    },
    async refresh() {
      try { this.data = await api(`/api/projects/${encodeURIComponent(this.p)}`); this.error = null; } catch (e) { this.error = e.message; }
      this.paint();
    },
    paint() {
      const body = document.getElementById("p-body"); if (!body) return;
      if (this.error) return patch(body, `<p class="inline-error" role="alert">${esc(this.error)}</p>`);
      if (!this.data) return;
      const { project, tasks } = this.data; remember(tasks);
      document.getElementById("p-name").textContent = project.name; document.title = project.name + " — Foreman";
      const by = (f) => tasks.filter(f).sort((a, b) => b.updated.localeCompare(a.updated));
      const needs = by((t) => t.needs_you), working = by((t) => !t.needs_you && ["planning", "queued", "running", "checking"].includes(t.state));
      const waiting = by((t) => t.state === "inbox"), finished = by((t) => ["done", "cancelled"].includes(t.state));
      patch(body, `
        ${needs.length ? section("Needs you", needs.length, needs.map((t) => ticket(t, { where: false })).join("")) : ""}
        ${section("Working now", working.length || null, working.length ? `<ul class="rows">${working.map((t) => row(t, { where: false })).join("")}</ul>` : `<p class="empty">Nothing is running in this project.</p>`)}
        ${waiting.length ? section("Waiting to start", waiting.length, `<ul class="rows">${waiting.map((t) => row(t, { where: false, sub: "" })).join("")}</ul>`) : ""}
        ${finished.length ? section("Finished", finished.length, `<ul class="rows">${finished.map((t) => finishedRow(t, { where: false })).join("")}</ul>`) : ""}`);
    },
  },

  task: {
    async load({ id }) { this.id = id; this.data = null; this.diff = null; view.innerHTML = `<div id="task" class="stack"><p class="empty">Loading…</p></div>`; await this.refresh(); },
    async refresh() {
      try { this.data = await api(`/api/tasks/${encodeURIComponent(this.id)}`); this.error = null; } catch (e) { this.error = e.message; }
      this.paint();
    },
    async loadDiff() {
      try { this.diff = (await api(`/api/tasks/${encodeURIComponent(this.id)}/diff`)).diff || ""; } catch (e) { this.diff = ""; }
      const el = document.getElementById("diff"); if (el) el.innerHTML = diffHtml(this.diff);
    },
    paint() {
      const root = document.getElementById("task"); if (!root) return;
      if (this.error) return patch(root, `<p class="crumb"><a href="/">Home</a></p><p class="inline-error" role="alert">${esc(this.error)}</p>`);
      if (!this.data) return;
      const { task: t, events, runs } = this.data; remember([t]); document.title = t.title + " — Foreman";
      const wasOpen = document.getElementById("changes")?.open;
      const live = LIVE.has(t.state) ? store.activity.get(t.id) : null;
      const log = events.slice(-60).map((e) => `<li><time datetime="${esc(e.t)}">${esc(clock(e.t))}</time><span>${esc(e.text)}</span></li>`).join("") +
        (live ? `<li class="now"><time>now</time><span data-activity="${esc(t.id)}">${esc(live)}</span></li>` : "");
      const total = runs.reduce((a, r) => ({ i: a.i + (r.tokens?.input || 0), c: a.c + (r.tokens?.cached || 0), o: a.o + (r.tokens?.output || 0) }), { i: 0, c: 0, o: 0 });
      const acts = actionsHtml(t);
      patch(root, `
        <div class="page-head">
          <p class="crumb"><a href="/p/${esc(t.project)}">${esc(projectName(t.project))}</a>${t.jira_key ? ", " + esc(t.jira_key) : ""}</p>
          <h1>${esc(t.title)}</h1>
          <p class="status-line"><span class="state ${LIVE.has(t.state) ? "live" : t.state === "stuck" ? "bad" : ""}">${esc(stateWord(t))}</span></p>
        </div>
        ${t.needs_you ? `<div class="panel needs ${t.state === "stuck" ? "stuck" : ""}"><p>${esc(statusSentence(t))}</p>${acts}</div>` : `<div><p class="soft">${esc(statusSentence(t))}</p>${acts}</div>`}
        ${t.result?.trim() ? section("Result", null, `<div class="prose">${md(t.result)}</div>`) : ""}
        ${t.plan?.trim() ? section("Plan", null, `<div class="prose">${md(t.plan)}</div>`) : ""}
        ${section("Request", null, `<div class="prose">${md(t.request) || `<p class="soft">No details were given.</p>`}</div>
          ${t.attachments?.length ? `<div class="attachments">${t.attachments.map((a) => /\.(png|jpe?g|gif|webp)$/i.test(a.name) ? `<a href="${esc(a.url)}" target="_blank"><img src="${esc(a.url)}" alt="${esc(a.name)}"></a>` : `<a href="${esc(a.url)}" target="_blank">${esc(a.name)}</a>`).join("")}</div>` : ""}`)}
        ${t.owner_notes?.trim() ? section("Your notes", null, `<div class="prose">${md(t.owner_notes)}</div>`) : ""}
        ${section("What happened", null, log ? `<ol class="log">${log}</ol>` : `<p class="empty">Nothing yet.</p>`)}
        <details id="changes" ${wasOpen ? "open" : ""}><summary>Code changes</summary><div class="diff" id="diff">${this.diff == null ? `<div class="h">Loading…</div>` : diffHtml(this.diff)}</div></details>
        ${runs.length ? `<details><summary>Usage for this task: ${tokens(total.i + total.o)} tokens over ${runs.length} run${runs.length === 1 ? "" : "s"}</summary>
          <div class="table-wrap"><table><thead><tr><th>Step</th><th>Agent</th><th>Model</th><th class="num">In</th><th class="num">Cached</th><th class="num">Out</th></tr></thead>
          <tbody>${runs.map((r) => `<tr><td>${esc(r.step)}</td><td>${esc(r.agent)}</td><td>${esc(r.model || "default")}</td><td class="num">${tokens(r.tokens?.input)}</td><td class="num">${tokens(r.tokens?.cached)}</td><td class="num">${tokens(r.tokens?.output)}</td></tr>`).join("")}</tbody></table></div></details>` : ""}`);
      const d = document.getElementById("changes");
      d.addEventListener("toggle", () => { if (d.open) this.loadDiff(); });
      if (d.open && this.diff == null) this.loadDiff();
    },
  },

  notes: {
    async load({ p, file }) {
      this.p = p; this.file = file ? decodeURIComponent(file) : null; this.editing = false; this.saved = false;
      view.innerHTML = `<div class="page-head"><p class="crumb"><a href="/p/${esc(p)}">${esc(projectName(p))}</a></p><h1>Notes</h1>
        <p class="lede">What this project has learned. Agents read these before they start and add to them when they finish.</p></div><div id="notes-body"><p class="empty">Loading…</p></div>`;
      document.title = "Notes — " + projectName(p);
      await this.refresh();
    },
    async refresh() {
      if (this.editing) return; // never pull the page out from under an edit
      try { this.list = (await api(`/api/notes/${encodeURIComponent(this.p)}`)).notes; this.error = null; } catch (e) { this.error = e.message; }
      this.paint();
    },
    paint() {
      const body = document.getElementById("notes-body"); if (!body) return;
      if (this.error) return patch(body, `<p class="inline-error" role="alert">${esc(this.error)}</p>`);
      const list = this.list || [];
      const cur = list.find((n) => n.file === this.file) || (this.file ? null : list[0]);
      const href = (f) => `/p/${esc(this.p)}/notes/${encodeURIComponent(f)}`;
      const side = `<nav aria-label="Notes">${list.map((n) => `<a href="${href(n.file)}" ${cur && n.file === cur.file ? 'aria-current="true"' : ""}>${esc(n.file.replace(/\.md$/, ""))}</a>`).join("")}
        <form id="new-note" style="margin-top:.75rem;display:grid;gap:.4rem"><label for="nn">New note</label><input id="nn" type="text" placeholder="Name" required><button>Create</button></form></nav>`;
      let main;
      if (!cur) main = `<p class="empty">${list.length ? "That note doesn't exist." : "No notes yet. Create the first one, or let a finished task write it."}</p>`;
      else if (this.editing) main = `<div class="editor"><h2>${esc(cur.file.replace(/\.md$/, ""))}</h2><label for="note-text" class="soft">Markdown</label><textarea id="note-text">${esc(this.draft ?? cur.content)}</textarea>
        <div class="actions"><button class="primary" id="note-save">Save note</button><button class="quiet" id="note-cancel">Discard changes</button></div><p class="inline-error" id="note-err" role="alert" hidden></p></div>`;
      else main = `<div class="editor"><div class="composer-foot"><h2>${esc(cur.file.replace(/\.md$/, ""))}</h2><span>${this.saved ? `<span class="saved" role="status">Saved</span> ` : `<span class="soft">Updated ${esc(when(cur.updated))}</span> `}<button id="note-edit">Edit note</button></span></div><div class="prose panel">${md(cur.content) || `<p class="soft">Empty.</p>`}</div></div>`;
      body.innerHTML = `<div class="notes">${side}<div>${main}</div></div>`;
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
    async load() {
      this.project = new URLSearchParams(location.search).get("project") || ""; this.days = 14;
      view.innerHTML = `<div class="page-head"><h1>Usage</h1><p class="lede">Tokens used by every agent run. Cached input is context the model had already seen, which costs far less.</p></div>
        <div class="filters"><div><label for="u-p">Project</label><select id="u-p"><option value="">All projects</option>${store.overview.projects.map((p) => `<option value="${esc(p.id)}" ${p.id === this.project ? "selected" : ""}>${esc(p.name)}</option>`).join("")}</select></div>
        <div><label for="u-d">Period</label><select id="u-d"><option value="7">Last 7 days</option><option value="14" selected>Last 14 days</option><option value="30">Last 30 days</option><option value="0">All time</option></select></div></div>
        <div id="usage-body" class="stack"><p class="empty">Loading…</p></div>`;
      document.title = "Usage — Foreman";
      document.getElementById("u-p").addEventListener("change", (e) => { this.project = e.target.value; history.replaceState(null, "", this.project ? `/usage?project=${this.project}` : "/usage"); this.refresh(); });
      document.getElementById("u-d").addEventListener("change", (e) => { this.days = Number(e.target.value); this.refresh(); });
      await this.refresh();
    },
    async refresh() {
      const q = new URLSearchParams(); if (this.project) q.set("project", this.project);
      if (this.days) q.set("from", new Date(Date.now() - this.days * 864e5).toISOString().slice(0, 10));
      try { this.data = await api(`/api/usage?${q}`); this.error = null; } catch (e) { this.error = e.message; }
      this.paint();
    },
    paint() {
      const body = document.getElementById("usage-body"); if (!body) return;
      if (this.error) return patch(body, `<p class="inline-error" role="alert">${esc(this.error)}</p>`);
      const { usage, totals } = this.data;
      if (!usage.length) return patch(body, `<p class="empty">No agent runs in this period.</p>`);
      const group = (keyFn) => { const m = new Map(); for (const u of usage) { const k = keyFn(u); const g = m.get(k) || { k, runs: 0, i: 0, c: 0, o: 0 }; g.runs++; g.i += u.tokens?.input || 0; g.c += u.tokens?.cached || 0; g.o += u.tokens?.output || 0; m.set(k, g); } return [...m.values()]; };
      const days = group((u) => (u.started || "").slice(0, 10)).sort((a, b) => b.k.localeCompare(a.k));
      const models = group((u) => `${u.agent} ${u.model || "default"}`).sort((a, b) => b.i + b.o - (a.i + a.o));
      const tasks = group((u) => u.task).sort((a, b) => b.i + b.o - (a.i + a.o)).slice(0, 15);
      const max = Math.max(...days.map((d) => d.i + d.o), 1);
      const share = totals.input ? Math.round((totals.cached / totals.input) * 100) : 0;
      const table = (head, rows, label) => `<div class="table-wrap"><table><thead><tr><th>${head}</th><th class="num">Runs</th><th class="num">In</th><th class="num">Cached</th><th class="num">Out</th></tr></thead><tbody>${rows.map((g) => `<tr><td>${label(g)}</td><td class="num">${g.runs}</td><td class="num">${tokens(g.i)}</td><td class="num">${tokens(g.c)}</td><td class="num">${tokens(g.o)}</td></tr>`).join("")}</tbody></table></div>`;
      patch(body, `
        <dl class="totals"><div><dt>Runs</dt><dd>${totals.runs}</dd></div><div><dt>Tokens in</dt><dd>${tokens(totals.input)}</dd></div><div><dt>Of which cached</dt><dd>${share}%</dd></div><div><dt>Tokens out</dt><dd>${tokens(totals.output)}</dd></div></dl>
        ${section("By day", null, `<div class="table-wrap"><table><thead><tr><th>Day</th><th style="width:45%">Tokens</th><th class="num">Total</th><th class="num">Runs</th></tr></thead><tbody>${days.map((d) => `<tr><td>${esc(dayLabel(d.k))}</td><td><span class="bar" style="width:${Math.max(1, Math.round(((d.i + d.o) / max) * 100))}%"></span></td><td class="num">${tokens(d.i + d.o)}</td><td class="num">${d.runs}</td></tr>`).join("")}</tbody></table></div>`)}
        ${section("By agent and model", null, table("Agent and model", models, (g) => esc(g.k)))}
        ${section("Biggest tasks", null, table("Task", tasks, (g) => `<a href="/t/${esc(g.k)}">${esc(knownTasks.get(g.k)?.title || g.k)}</a>`))}`);
    },
  },

  missing: { async load() { view.innerHTML = `<div class="page-head"><h1>That page doesn't exist</h1><p class="lede"><a href="/">Go to the board</a></p></div>`; }, async refresh() {}, paint() {} },
};

function diffHtml(diff) {
  if (!diff || !diff.trim()) return `<div class="h">No code changes yet.</div>`;
  return diff.split("\n").map((l) => {
    if (l.startsWith("diff --git")) return `<div class="f">${esc(l.replace(/^diff --git a\/(.*?) b\/.*$/, "$1"))}</div>`;
    if (/^(index |--- |\+\+\+ |new file|deleted file|similarity|rename )/.test(l)) return "";
    const c = l.startsWith("@@") ? "h" : l.startsWith("+") ? "a" : l.startsWith("-") ? "d" : "";
    return `<div class="${c}">${esc(l) || " "}</div>`;
  }).join("");
}

// ---------- routing ----------
const routes = [
  [/^\/$/, "home", []], [/^\/p\/([^/]+)$/, "project", ["p"]], [/^\/p\/([^/]+)\/notes(?:\/([^/]+))?$/, "notes", ["p", "file"]],
  [/^\/t\/([^/]+)$/, "task", ["id"]], [/^\/usage$/, "usage", []],
];
let current = views.home;
async function render() {
  const path = location.pathname;
  let name = "missing", params = {};
  for (const [re, v, keys] of routes) { const m = re.exec(path); if (m) { name = v; keys.forEach((k, i) => (params[k] = m[i + 1] && decodeURIComponent(m[i + 1]))); break; } }
  current = views[name]; paintNav();
  await current.load(params);
}
function go(url) { if (url !== location.pathname + location.search) history.pushState(null, "", url); render().then(() => { view.focus({ preventScroll: true }); scrollTo(0, 0); }); }
addEventListener("popstate", render);

function paintNav() {
  const path = location.pathname;
  const cur = (href, exact) => (exact ? path === href : path.startsWith(href)) ? 'aria-current="page"' : "";
  const needs = (id) => store.overview.needs_you.filter((t) => t.project === id).length;
  nav.innerHTML = `<a href="/" ${cur("/", true)}>Board${store.overview.needs_you.length ? `<span class="count" aria-label="${store.overview.needs_you.length} need you">${store.overview.needs_you.length}</span>` : ""}</a>
    <span class="nav-group">Projects</span>
    ${store.overview.projects.map((p) => `<a href="/p/${esc(p.id)}" ${cur("/p/" + p.id)}>${esc(p.name)}${needs(p.id) ? `<span class="count" aria-label="${needs(p.id)} need you">${needs(p.id)}</span>` : ""}</a>`).join("")}
    <span class="nav-group">Record</span>
    <a href="/usage" ${cur("/usage")}>Usage</a>`;
}

// ---------- live updates ----------
async function loadOverview() { try { store.overview = await api("/api/overview"); remember([...store.overview.needs_you, ...store.overview.running, ...store.overview.recent]); } catch {} paintNav(); }
let refreshTimer;
async function refreshAll() { await loadOverview(); await current.refresh(); }
function refreshSoon() { clearTimeout(refreshTimer); refreshTimer = setTimeout(refreshAll, 120); }

function connect() {
  const es = new EventSource("/api/stream");
  es.addEventListener("open", () => { linkState.textContent = "Live"; linkState.classList.remove("off"); refreshSoon(); });
  es.addEventListener("task", refreshSoon);
  es.addEventListener("overview", (e) => { try { store.overview = JSON.parse(e.data); paintNav(); } catch {} refreshSoon(); });
  es.addEventListener("activity", (e) => {
    try {
      const { id, text } = JSON.parse(e.data); store.activity.set(id, text);
      const nodes = document.querySelectorAll(`[data-activity="${CSS.escape(id)}"]`);
      if (nodes.length) nodes.forEach((n) => (n.textContent = text)); else if (current === views.task && current.id === id) current.paint();
    } catch {}
  });
  es.addEventListener("error", () => { linkState.textContent = "Reconnecting to Foreman…"; linkState.classList.add("off"); });
}

await loadOverview();
await render();
connect();
