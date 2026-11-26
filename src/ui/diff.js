// Diff review: file list, collapsible files, folded unchanged code, unified or side by side,
// line comments that go back to the agent with "Request changes".
import { parseConflicts, mapResults, resultOrigins, conflictSentence, markerLine } from "./conflicts.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const comments = new Map(); // task id -> Map("file:line" -> { file, line, text })
const KEEP = 3;             // unchanged lines kept around each change

export function commentsNote(taskId) {
  const list = [...(comments.get(taskId)?.values() || [])].filter((c) => c.text.trim());
  return list.length ? "Line comments:\n" + list.map((c) => `- ${c.file}:${c.line}: ${c.text.trim()}`).join("\n") : "";
}
export function clearComments(taskId) { comments.delete(taskId); }

export function textLines(before, after) {
  const lines = (text) => text ? text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n") : [];
  const old = lines(before), next = lines(after);
  const rows = [];
  let o = 1, n = 1;
  function row(sign, line) {
    rows.push({ t: sign || " ", o: sign === "+" ? undefined : o++, n: sign === "-" ? undefined : n++, s: line });
  }
  let i = 0, j = 0, endOld = old.length, endNext = next.length;
  while (i < endOld && j < endNext && old[i] === next[j]) {
    row("", old[i++]); j++;
  }
  while (endOld > i && endNext > j && old[endOld - 1] === next[endNext - 1]) {
    endOld--; endNext--;
  }
  const height = endOld - i, width = endNext - j, stride = width + 1;
  // Bound the LCS table for large whole-file replacements.
  if (height && width && height * width <= 2000000) {
    const lengths = new Uint32Array((height + 1) * stride);
    for (let a = height - 1; a >= 0; a--) {
      for (let b = width - 1; b >= 0; b--) {
        const k = a * stride + b;
        lengths[k] = old[i + a] === next[j + b] ? 1 + lengths[k + stride + 1] : Math.max(lengths[k + stride], lengths[k + 1]);
      }
    }
    let k = 0;
    while (i < endOld && j < endNext) {
      if (old[i] === next[j]) { row("", old[i++]); j++; k += stride + 1; }
      else if (lengths[k + stride] >= lengths[k + 1]) { row("-", old[i++]); k += stride; }
      else { row("+", next[j++]); k++; }
    }
  }
  while (i < endOld) row("-", old[i++]);
  while (j < endNext) row("+", next[j++]);
  while (i < old.length) row("", old[i++]);
  return rows;
}

function parse(diff) {
  const files = []; let f = null, o = 0, n = 0;
  for (const l of diff.replace(/\n$/, "").split("\n")) {
    if (l.startsWith("diff --git")) { f = { name: l.replace(/^diff --git a\/(.*?) b\/(.*)$/, "$2"), lines: [], add: 0, del: 0, note: "" }; files.push(f); continue; }
    if (!f) continue;
    if (l.startsWith("new file")) f.note = "New file"; else if (l.startsWith("deleted file")) f.note = "Deleted";
    else if (l.startsWith("rename to ")) f.note = "Renamed"; else if (l.startsWith("Binary files")) f.note = "Binary file";
    if (l.startsWith("@@")) { const m = /@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(l); o = +m[1]; n = +m[2]; continue; }
    if (/^(index |--- |\+\+\+ |new file|deleted file|similarity|rename |old mode|new mode|Binary|\\ No newline)/.test(l)) continue;
    if (l.startsWith("+")) { f.lines.push({ t: "+", n: n++, s: l.slice(1) }); f.add++; }
    else if (l.startsWith("-")) { f.lines.push({ t: "-", o: o++, s: l.slice(1) }); f.del++; }
    else if (l.startsWith(" ") || l === "") { f.lines.push({ t: " ", o: o++, n: n++, s: l.slice(1) }); }
  }
  return files;
}

// Split a file's lines into visible chunks and folded runs of unchanged code.
function chunks(lines) {
  const out = []; let i = 0;
  while (i < lines.length) {
    if (lines[i].t !== " ") { let j = i; while (j < lines.length && lines[j].t !== " ") j++; out.push({ show: lines.slice(i, j) }); i = j; continue; }
    let j = i; while (j < lines.length && lines[j].t === " ") j++;
    const run = lines.slice(i, j), first = i === 0, last = j === lines.length;
    if (run.length <= KEEP * 2 + 2) out.push({ show: run });
    else {
      if (!first) out.push({ show: run.slice(0, KEEP) });
      out.push({ fold: run.slice(first ? 0 : KEEP, last ? run.length : run.length - KEEP) });
      if (!last) out.push({ show: run.slice(-KEEP) });
    }
    i = j;
  }
  return out;
}

const WORDS = new Set("const let var function return if else for while do switch case break continue new class extends import export from default async await try catch finally throw typeof instanceof in of void null undefined true false this super interface type enum implements public private protected readonly static struct func guard self nil def elif pass lambda None True False package".split(" "));
const CODE = /\.(m?[jt]sx?|json|swift|kt|java|c|h|cpp|cs|go|rs|py|rb|php|css|scss|sh|ya?ml|sql)$/i;
function color(src, name) {
  if (!CODE.test(name)) return esc(src);
  let out = "", i = 0;
  const re = /(\/\/.*$|#(?![0-9a-fA-F]{3,8}\b).*$|\/\*.*?\*\/)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)|\b(\d[\d_.]*\w*)\b|\b([A-Za-z_$][\w$]*)\b/g;
  const hash = /\.(py|rb|sh|ya?ml)$/i.test(name);
  for (let m; (m = re.exec(src)); ) {
    if (m[1] && m[1][0] === "#" && !hash) continue;
    const cls = m[1] ? "c" : m[2] ? "s" : m[3] ? "n" : WORDS.has(m[4]) ? "k" : "";
    if (!cls) continue;
    out += esc(src.slice(i, m.index)) + `<span class="${cls}">${esc(m[0])}</span>`; i = m.index + m[0].length;
  }
  return out + esc(src.slice(i));
}

const modeKey = "foreman-diff-view";
function conflictBody(card, from) {
  const origins = resultOrigins(card);
  const labels = { task: "From this task", main: "From main", new: "New text" };
  const code = (tokens, style) => {
    if (!tokens.length) return '<p class="hint">This version has no text here.</p>';
    let html = "", last = "";
    tokens.forEach((token, i) => {
      const cls = style(token);
      if (cls !== last) {
        if (last) html += "</span>";
        if (cls) html += `<span class="mc-${cls}" role="group" aria-label="${labels[cls]}">`;
        last = cls;
      }
      html += (origins.byLine && i ? "\n" : "") + esc(token.text);
    });
    return "<pre><code>" + html + (last ? "</span>" : "") + "</code></pre>";
  };
  const side = (label, tokens, origin) => `<div><h4>${label}</h4>${code(tokens, t => t.added ? origin : "")}</div>`;
  const fresh = origins.result.some(t => t.origin === "new");
  return `<p>${esc(conflictSentence(card, origins))}</p>
    ${card.sure ? "" : `<p class="hint">${card.count > 1 ? `These ${card.count} conflicts share one result. ` : ""}Foreman could not tell exactly which result lines belong to this conflict, so the result below may include nearby edits.</p>`}
    <div class="mc-versions">${side("This task's version", origins.ours, "task")}${side("Newer work on main" + (from ? " (from " + esc(from) + ")" : ""), origins.theirs, "main")}</div>
    <details class="adv"><summary>Before either change</summary>${card.base === null ? '<p class="hint">The saved conflict did not include the original version.</p>' : card.base.length ? `<pre><code>${esc(card.base.join("\n"))}</code></pre>` : '<p class="hint">There was no text here before either change.</p>'}</details>
    <div><h4>Proposed result</h4><p class="hint">Highlights show <span class="mc-task">this task</span>, <span class="mc-main">main</span> and <span class="mc-new">new text</span>. Plain text appears in both versions.</p>
    ${code(origins.result, t => t.origin === "both" ? "" : t.origin)}</div>
    ${fresh ? '<p class="hint">Highlighted new text is in neither version. Check it most carefully.</p>' : ""}`;
}

function mergeFile({ name, conflict, proposed }, from) {
  const segments = parseConflicts(conflict);
  // An incomplete block stays plain text. Omit its delimiters from the review too.
  for (const s of segments) if (s.stable) s.stable = s.stable.filter(line => !markerLine.test(line));
  proposed = proposed.replace(/\r\n/g, "\n").split("\n").filter(line => !markerLine.test(line)).join("\n");
  const { cards, outside } = mapResults(segments, proposed);
  const lines = textLines(outside, proposed);
  return { name, cards: cards.map(c => conflictBody(c, from)), lines,
    add: lines.filter(l => l.t === "+").length, del: lines.filter(l => l.t === "-").length };
}

const viewers = new WeakMap();
let narrow;
function updateViewers(mode) {
  for (const section of globalThis.document?.querySelectorAll("section.dv") || []) {
    viewers.get(section.parentElement)?.(mode);
  }
}
export function mountDiff(host, { taskId, api, url, before, after, name = "Changes", patch }) {
  const supplied = before !== undefined || after !== undefined || patch !== undefined;
  const canComment = taskId && !supplied && !url?.endsWith("/merge-diff");
  if (!narrow && typeof matchMedia === "function") {
    narrow = matchMedia("(max-width: 60rem)");
    narrow.addEventListener?.("change", () => updateViewers());
  }
  let shown;
  const state = { files: null, error: null, view: "unified", closed: new Set(), open: new Set(), since: false, prev: null, head: null, editing: null };
  try { if (localStorage.getItem(modeKey) === "split") state.view = "split"; } catch {}
  viewers.set(host, (mode) => { if (mode) state.view = mode; paint(); });
  if (supplied) {
    if (patch !== undefined) state.files = parse(patch);
    else {
      const lines = textLines(before, after);
      state.files = lines.length ? [{ name, lines, add: lines.filter(l => l.t === "+").length, del: lines.filter(l => l.t === "-").length }] : [];
    }
  }
  const mine = () => { if (!comments.has(taskId)) comments.set(taskId, new Map()); return comments.get(taskId); };
  const seenKey = "foreman-seen-" + taskId;

  async function load() {
    if (supplied) { paint(); return; }
    try {
      let seen = {};
      try { seen = JSON.parse(localStorage.getItem(seenKey) || "{}") || {}; } catch {}
      const q = state.since && seen.prev ? `&since=${seen.prev}` : "";
      const d = await api(`${url || `/api/tasks/${encodeURIComponent(taskId)}/diff`}?full=1${q}`);
      state.merge = Array.isArray(d.files);
      state.files = state.merge ? d.files.map(file => mergeFile(file, d.from)) : parse(d.diff || "");
      state.pods = d.pods || []; state.head = d.head || null; state.error = null;
      if (d.head && seen.cur !== d.head) {
        seen = { prev: seen.cur || null, cur: d.head };
        try { localStorage.setItem(seenKey, JSON.stringify(seen)); } catch {}
      }
      state.prev = seen.prev || null;
    } catch (e) { state.error = e.message; }
    paint();
  }

  function row(file, fi, l) {
    const where = l.t === "-" ? `${l.o} (removed line)` : l.n, key = `${file.name}:${where}`, code = color(l.s, file.name) || " ";
    const cls = l.t === "+" ? "a" : l.t === "-" ? "d" : "";
    const num = (v) => `<td class="ln">${v == null ? "" : !canComment ? v : `<button type="button" data-comment="${esc(key)}" data-file="${fi}" data-line="${where}" aria-label="Comment on line ${v}">${v}</button>`}</td>`;
    let html = shown === "split"
      ? `<tr class="${cls}">${num(l.t === "+" ? null : l.o)}<td class="code">${l.t === "+" ? "" : code}</td>${num(l.t === "-" ? null : l.n)}<td class="code">${l.t === "-" ? "" : code}</td></tr>`
      : `<tr class="${cls}">${num(l.o)}${num(l.n)}<td class="sign">${l.t === " " ? "" : l.t}</td><td class="code">${code}</td></tr>`;
    return html + cmRow(key, fi, where);
  }
  function cmRow(key, fi, line) {
    if (!canComment) return "";
    const c = mine().get(key); let html = "";
    if (c || state.editing === key) {
      html += `<tr class="cm"><td colspan="4">${state.editing === key
        ? `<textarea rows="2" data-cm-text="${esc(key)}" placeholder="What should change on this line?">${esc(c?.text || "")}</textarea><div class="actions compact"><button class="primary" type="button" data-cm-save="${esc(key)}">Save comment</button><button class="quiet" type="button" data-cm-remove="${esc(key)}">${c ? "Remove" : "Never mind"}</button></div>`
        : `<button type="button" class="cm-chip" data-comment="${esc(key)}" data-file="${fi}" data-line="${line}">${esc(c.text)}</button>`}</td></tr>`;
    }
    return html;
  }
  // In side-by-side, pair removed lines with the added lines that replace them.
  function pair(lines) {
    if (shown !== "split") return lines;
    const out = []; let i = 0;
    while (i < lines.length) {
      if (lines[i].t !== "-") { out.push(lines[i++]); continue; }
      const dels = []; while (i < lines.length && lines[i].t === "-") dels.push(lines[i++]);
      const adds = []; while (i < lines.length && lines[i].t === "+") adds.push(lines[i++]);
      for (let k = 0; k < Math.max(dels.length, adds.length); k++) out.push(dels[k] && adds[k] ? { t: "~", del: dels[k], add: adds[k] } : dels[k] || adds[k]);
    }
    return out;
  }
  function rows(file, fi, lines) {
    return pair(lines).map((l) => l.t !== "~" ? row(file, fi, l) : (() => {
      const k = `${file.name}:${l.add.n}`, kd = `${file.name}:${l.del.o} (removed line)`, btn = (v, line) => !canComment ? `<td class="ln">${v}</td>` : `<td class="ln"><button type="button" data-comment="${esc(`${file.name}:${line}`)}" data-file="${fi}" data-line="${line}" aria-label="Comment on line ${v}">${v}</button></td>`;
      return `<tr>${btn(l.del.o, `${l.del.o} (removed line)`)}<td class="code d">${color(l.del.s, file.name) || " "}</td>${btn(l.add.n, l.add.n)}<td class="code a">${color(l.add.s, file.name) || " "}</td></tr>` +
        cmRow(kd, fi, `${l.del.o} (removed line)`) + cmRow(k, fi, l.add.n);
    })()).join("");
  }

  function diffTable(f, i) {
    return `<div class="dv-scroll"><table class="${shown}${supplied || state.merge ? " wrap" : ""}"><tbody>${chunks(f.lines).map((c, ci) => c.show ? rows(f, i, c.show).replace(/^<tr/, c.show[0].t === " " ? "<tr" : "<tr data-change") : state.open.has(`${i}:${ci}`) ? rows(f, i, c.fold) : `<tr class="fold"><td colspan="4"><button type="button" data-open="${i}:${ci}">Show ${c.fold.length} unchanged lines</button></td></tr>`).join("")}</tbody></table></div>`;
  }

  function paint() {
    if (state.error) { host.innerHTML = `<section><div class="sec-head"><h2>Code changes</h2></div><p class="inline-error" role="alert">${esc(state.error)}</p></section>`; return; }
    if (!state.files) { host.innerHTML = ""; return; }
    const files = state.files, add = files.reduce((a, f) => a + f.add, 0), del = files.reduce((a, f) => a + f.del, 0), nc = canComment && [...mine().values()].filter((c) => c.text.trim()).length;
    if (!files.length && !state.since) { host.innerHTML = supplied ? '<p class="hint">There are no lines to show.</p>' : ""; return; }
    shown = narrow?.matches ? "unified" : state.view;
    const visibleChanges = files.some((f, i) => !state.closed.has(i) && (f.cards?.length || f.add || f.del));
    const count = files.reduce((n, f) => n + (f.cards?.length || 0), 0);
    const stats = f => state.merge ? `${f.cards.length} conflict card${f.cards.length === 1 ? "" : "s"}` : `<b class="p">+${f.add}</b> <b class="m">−${f.del}</b>`;
    let number = 0;
    const fileBody = (f, i) => {
      if (!state.merge) return state.closed.has(i) ? "" : diffTable(f, i);
      const first = number + 1;
      number += f.cards.length;
      if (state.closed.has(i)) return "";
      const cleanOpen = host.querySelector(`[data-clean="${i}"]`)?.open;
      return `<div class="mc-review ${shown}">${f.cards.length ? f.cards.map((body, j) => `<article class="card mc-card" data-conflict="${first + j}"><h3>Conflict ${first + j} of ${count}</h3>${body}</article>`).join("") : '<p class="hint">The saved file has no separate conflict versions. Open Merged without conflict to review its changes.</p>'}
        <details class="adv" data-clean="${i}" ${cleanOpen ? "open" : ""}><summary>Merged without conflict</summary>${f.add || f.del ? diffTable(f, i) : '<p class="hint">Every other line merged on its own; nothing else was changed.</p>'}</details></div>`;
    };
    const keepY = scrollY;
    const podsOpen = host.querySelector("details[data-pod-changes]")?.open;
    const pods = state.pods?.length ? `<details class="adv" data-pod-changes ${podsOpen ? "open" : ""}>
      <summary>Pods that changed</summary><p class="hint">These are the locked CocoaPods versions in the selected diff. A change with no reason found needs a closer look.</p>
      <table class="rows prose"><thead><tr><th scope="col">Pod</th><th scope="col">Old version</th><th scope="col">New version</th><th scope="col">Why it changed</th></tr></thead>
      <tbody>${state.pods.map(p => `<tr><th scope="row">${esc(p.pod)}${p.path ? `<div class="hint">${esc(p.path)}</div>` : ""}</th><td>${esc(p.from ?? "Added")}</td><td>${esc(p.to ?? "Removed")}</td><td>${esc(p.why ?? "No reason found")}</td></tr>`).join("")}</tbody></table></details>` : "";
    host.innerHTML = `<section class="dv">${supplied ? "" : `<div class="sec-head"><h2>Code changes</h2><span class="n">${files.length} file${files.length === 1 ? "" : "s"}${state.merge ? "" : `, +${add} −${del}`}</span></div>`}
      ${pods}<div class="dv-bar card"><div class="theme" role="group" aria-label="Layout"><button type="button" data-view="unified" aria-pressed="${state.view === "unified"}">Unified</button><button type="button" data-view="split" aria-pressed="${state.view === "split"}">Side by side</button></div>
        ${state.prev || state.since ? `<label class="dv-check"><input type="checkbox" data-since ${state.since ? "checked" : ""}> Only what changed since I last looked</label>` : ""}
        ${state.merge ? "" : `<button type="button" class="quiet" data-step="-1" ${visibleChanges ? "" : "disabled"}>Previous change</button>
        <button type="button" class="quiet" data-step="1" ${visibleChanges ? "" : "disabled"}>Next change</button>
        <span class="dv-pos" data-pos aria-live="polite"></span>`}
        <span class="dv-cnav" data-cnav hidden><button type="button" class="quiet" data-cstep="-1">Previous conflict</button><button type="button" class="quiet" data-cstep="1">Next conflict</button><span class="dv-pos" data-cpos aria-live="polite"></span></span>
        ${!visibleChanges ? '<span class="hint">No changes in the open files.</span>' : ""}
        ${supplied ? "" : `<button type="button" class="quiet" data-all="${state.closed.size ? "open" : "close"}">${state.closed.size ? "Expand all files" : "Collapse all files"}</button>`}
        ${nc ? `<span class="dv-count">${nc} line comment${nc === 1 ? "" : "s"}, sent with Request changes</span>` : ""}</div>
      ${shown !== state.view ? '<p class="hint">Showing unified because this window is narrow. Widen the window to see both sides.</p>' : ""}
      ${supplied ? "" : files.length ? `<ol class="dv-files">${files.map((f, i) => { const cut = f.name.lastIndexOf("/") + 1; return `<li><a href="#dv-${i}" data-jump="${i}"><span class="soft">${esc(f.name.slice(0, cut))}</span>${esc(f.name.slice(cut))}</a><span class="dv-stat">${stats(f)}</span></li>`; }).join("")}</ol>` : `<p class="empty">Nothing has changed since you last looked.</p>`}
      ${files.map((f, i) => `<div class="dv-file" ${supplied ? "" : `id="dv-${i}"`}><div class="dv-head"><button type="button" class="dv-toggle" data-toggle="${i}" aria-expanded="${!state.closed.has(i)}">${state.closed.has(i) ? "▸" : "▾"} <code>${esc(f.name)}</code></button><span class="dv-stat">${f.note ? `<span class="soft">${f.note}</span> ` : ""}${stats(f)}</span></div>
        ${fileBody(f, i)}</div>`).join("")}</section>`;
    scrollTo(0, keepY);
    host.querySelector("[data-cm-text]")?.focus();
    if (typeof host.querySelectorAll === "function") {
      if (!state.merge) for (const row of host.querySelectorAll(".dv-scroll tr")) if (/<{7}(?: |$)/.test(row.textContent)) row.dataset.conflict = "";
      locate();
    }
  }

  // Where the reader is: the last change (and conflict) at or above the middle of the window.
  const lists = () => ({ c: state.merge ? [] : [...host.querySelectorAll("[data-change]")], k: [...host.querySelectorAll("[data-conflict]")] });
  // The reading line sits just under the sticky bar, where a stepped-to change lands.
  const stuck = () => { const bar = host.querySelector(".dv-bar"); return bar ? (parseFloat(getComputedStyle(bar).top) || 0) + bar.offsetHeight + 14 : 14; };
  const line = () => Math.max(stuck(), (host.querySelector(".dv-bar")?.getBoundingClientRect().bottom ?? 0) + 14);
  const at = (rows) => rows.findLastIndex(row => row.getBoundingClientRect().top <= line() + 1);
  let highlight = "c";
  // Near the bottom of the page a chosen card may not reach the reading line.
  let steppedCard, steppedY;
  const cardAt = rows => steppedY === scrollY && rows.includes(steppedCard) ? rows.indexOf(steppedCard) : at(rows);
  function locate() {
    const { c, k } = lists(), ci = at(c), ki = state.merge ? cardAt(k) : at(k);
    const say = (i, n, word) => !n ? "" : i >= 0 ? `${word} ${i + 1} of ${n}` : `${n} ${word.toLowerCase()}${n === 1 ? "" : "s"}`;
    const pos = host.querySelector("[data-pos]"), cnav = host.querySelector("[data-cnav]");
    if (pos) pos.textContent = say(ci, c.length, "Change");
    if (cnav) { cnav.hidden = !k.length; cnav.querySelector("[data-cpos]").textContent = state.merge && ki >= 0 ? k[ki].querySelector("h3").textContent : say(ki, k.length, "Conflict"); }
    const current = state.merge || highlight === "k" ? k[ki] : c[ci];
    for (const row of host.querySelectorAll(".dv-current")) if (row !== current) row.classList.remove("dv-current");
    current?.classList.add("dv-current");
  }
  function step(kind, direction) {
    const rows = lists()[kind]; if (!rows.length) return;
    const i = state.merge ? cardAt(rows) : at(rows), rect = rows[i]?.getBoundingClientRect();
    const onLine = rect && Math.abs(rect.top - line()) <= rect.height;
    const next = direction > 0 ? i + 1 : onLine || (state.merge && i >= 0) ? i - 1 : i;
    highlight = kind;
    const target = rows[(next + rows.length) % rows.length];
    scrollBy({ top: target.getBoundingClientRect().top - stuck(), behavior: "instant" });
    if (state.merge) { steppedCard = target; steppedY = scrollY; }
    locate();
  }
  let locating = false;
  const onScroll = () => {
    if (!host.isConnected) { removeEventListener("scroll", onScroll); return; }
    if (locating) return;
    locating = true; requestAnimationFrame(() => { locating = false; locate(); });
  };
  if (typeof addEventListener === "function") addEventListener("scroll", onScroll, { passive: true });

  host.addEventListener("click", (e) => {
    const t = e.target.closest("button, a, input"); if (!t || !host.contains(t)) return;
    const d = t.dataset;
    if (d.view) {
      try { localStorage.setItem(modeKey, d.view); } catch {}
      state.view = d.view; updateViewers(d.view);
      if (!host.isConnected) paint();
      host.querySelector(`[data-view="${d.view}"]`)?.focus();
    }
    else if (d.step) step("c", Number(d.step));
    else if (d.cstep) step("k", Number(d.cstep));
    else if (d.all) { state.closed = d.all === "close" ? new Set(state.files.map((_, i) => i)) : new Set(); paint(); }
    else if (d.toggle != null) { const i = +d.toggle; state.closed.has(i) ? state.closed.delete(i) : state.closed.add(i); paint(); }
    else if (d.open) { state.open.add(d.open); paint(); }
    else if (d.jump != null) { e.preventDefault(); e.stopPropagation(); state.closed.delete(+d.jump); paint(); document.getElementById("dv-" + d.jump)?.scrollIntoView({ block: "start" }); }
    else if (d.comment) { state.editing = d.comment; if (!mine().has(d.comment)) state.pendingMeta = { file: state.files[+d.file].name, line: d.line }; paint(); }
    else if (d.cmSave) { const text = host.querySelector("[data-cm-text]").value; const prev = mine().get(d.cmSave) || state.pendingMeta; if (text.trim()) mine().set(d.cmSave, { ...prev, text }); else mine().delete(d.cmSave); state.editing = null; paint(); }
    else if (d.cmRemove) { mine().delete(d.cmRemove); state.editing = null; paint(); }
  });
  host.addEventListener("change", (e) => { if (e.target.matches("[data-since]")) { state.since = e.target.checked; load(); } });

  load();
  return { reload: load };
}
