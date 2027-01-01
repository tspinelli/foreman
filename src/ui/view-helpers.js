import { runApiAction } from "./api-action.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export function tryWaitLink(line) {
  const id = /^Waiting for the test copy for ([a-z0-9-]+-\d+) to stop\./i.exec(line)?.[1];
  return id ? ` <a href="/t/${id}#try-it">Open test copy controls</a>` : "";
}

function folderPath(path, { terminal = true } = {}) {
  const value = esc(path);
  return `<span class="prose actions flush"><code class="file">${value}</code>
    <button type="button" class="quiet" data-copy-path="${value}" aria-label="Copy path ${value}">Copy path</button>
    ${terminal ? `<button type="button" class="quiet" data-terminal-path="${value}" aria-label="Open ${value} in Terminal">Open in Terminal</button>` : ""}
    <span class="hint" aria-live="polite"></span></span>`;
}

function api(path, options) {
  const method = options?.method || "GET";
  return runApiAction(() => requestJson(path, options), {
    key: method + " " + path, control: /^(GET|HEAD)$/i.test(method) ? null : undefined, ...options?.action,
  });
}

async function requestJson(path, options) {
  const settingsRequest = path === "/api/settings";
  const body = settingsRequest && options?.body?.test_files_at_once === 0 ? { ...options.body, test_files_at_once: null } : options?.body;
  const res = await fetch(path, options?.method && !/^(GET|HEAD)$/i.test(options.method) ? { method: options.method, headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) } : undefined)
    .catch(() => { throw new Error("Foreman isn't answering. Check that it is running on this Mac."); });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || "That didn't work. Try again."), { status: res.status, checks: data.checks, commit: data.commit, fix: data.fix });
  if (settingsRequest) data.test_files_at_once ??= 0;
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
function deepReviewLabel(t) {
  if (!t.deep_review) return "";
  const { agent, model } = t.deep_review, { minutes, tokens: limit } = t.budget;
  const time = minutes % 60 === 0 ? `${minutes / 60} h` : `${minutes} min`;
  const second = t.second_opinion;
  const models = `${agent} ${model}${second ? `, then a second opinion from ${second.agent} ${second.model}` : ""}`;
  return `Deep review with ${models}, up to ${time} and ${tokens(limit)} tokens`;
}
// List prices per million tokens: input, five-minute cache write, cache hit.
const PRICES = { "opus-5-5": [4, 5, 0.20], "opus 5.5": [4, 5, 0.20], "fable-5-2": [8, 10, 0.20] };
function cacheUsage(runs) {
  let input = 0, read = 0, write = 0, dollars = null;
  for (const run of runs) {
    const t = run.tokens || {}, cached = t.cached || 0, written = t.written || 0;
    input += (t.input || 0) - cached - written;
    read += cached; write += written;
    const model = (run.model || "").toLowerCase();
    const price = model === "opus" ? PRICES["opus-5-5"] : Object.entries(PRICES).find(([name]) => model.includes(name))?.[1];
    if (price) dollars = (dollars ?? 0) + (cached * (price[0] - price[2]) - written * (price[1] - price[0])) / 1e6;
  }
  return { input, read, write, ratio: input + read + write ? read / (input + read + write) : 0, saved: read, dollars };
}
// Link plain web addresses while preserving escaped text and existing markup.
function webLinks(html) {
  return html.split(/(<a\b[^>]*>[\s\S]*?<\/a>|<[^>]+>)/g).map((part) => part.startsWith("<") ? part : part.replace(/https?:\/\/(?:&(?!quot;|lt;|gt;)|[^\s<>&])+[a-zA-Z0-9/#=]/g, (url) => `<a href="${url}" target="_blank" rel="noopener">${url}</a>`)).join("");
}

function friendlyTime(value) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

// Minimal, safe markdown: headings, lists, fenced code, inline code, bold, links, paragraphs.
function md(src, activity = false) {
  if (!src || !src.trim()) return "";
  let shortened = false;
  const readable = (s, markPaths) => s.replace(/(`[^`]*`|https?:\/\/\S+)|(^|[\s"'\[=]|(?<!\])\()(\/(?:[\w.@+-]+\/)+[\w@+-]+(?:\.[\w@+-]+)*)/g,
    (match, protectedText, space, path) => {
      if (protectedText) return match;
      const short = path.endsWith("/bin/node") ? "node" : /^\/(?:private\/)?(?:tmp|var\/folders)\//.test(path) ? path.split("/").pop() : path;
      if (short !== path) shortened = true;
      return space + (markPaths ? "`" + short + "`" : short);
    }).replace(/\b\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z\b/g, friendlyTime);
  const split = activity ? src.indexOf("\n") : -1;
  const first = split > 0 ? src.slice(0, split) : "";
  const summary = readable(first, false);
  const inline = (s) => esc(readable(s, true)
    .replace(/(`[^`]*`|https?:\/\/\S+)|(^|\s)((?:[\w.-]*\/){2,}[\w.-]+)(?=\s|$|[,):])/g,
      (_, protectedText, space, path) => protectedText || space + "`" + path + "`"))
    .replace(/`([^`]+)`/g, (_, c) => (/^[\w@.()\[\]\/-]+\.[a-z]{1,5}(:\d+(-\d+)?)?$/i.test(c) || /^[\w@.()\[\]-]+(\/[\w@.()\[\]-]+)+\/?(:\d+(-\d+)?)?$/.test(c) ? `<code class="file">${c}</code>` : `<code>${c}</code>`))
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\[([a-z0-9]+-\d{4})\]\(\/t\/\1\)/g, '<a href="/t/$1">$1</a>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)<>"\x27]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  const out = [];
  const lines = src.slice(split + 1).replace(/\r/g, "").split("\n");
  const cells = line => line.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map(cell => cell.trim().replaceAll("\\|", "|"));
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
    const label = /^(Cause|Evidence|Smallest fix|Why|What to do|Steps|How to check it)(?:\s*:\s*(.*)|\s*)$/i.exec(line.trim());
    if (label) {
      flush(); out.push("<h4>" + esc(label[1][0].toUpperCase() + label[1].slice(1).toLowerCase()) + "</h4>");
      if (label[2]) para.push(label[2]);
      i++; continue;
    }
    if (/^\s*(?:\$\s+|(?:node|npm|git|xcodebuild|gradle)\s+[-\w])/.test(line)) {
      flush(); out.push("<p><code>" + esc(readable(line.trim(), false)) + "</code></p>"); i++; continue;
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
  const body = webLinks(out.join("")) + (shortened || summary !== first ? '<details class="adv"><summary>Show details</summary><pre><code>' + esc(src) + "</code></pre></details>" : "");
  return first ? `<details class="adv"><summary>${esc(summary)}</summary>${body}</details>` : body;
}

// Zero represents Automatic for test files.
const numberOptions = (values, selected, suggested) => [...new Set([...(values === testFileLimits ? [0, ...values] : values), selected, ...(suggested == null ? [] : [suggested])])].map(n => `<option value="${n}" ${n === selected ? "selected" : ""}>${n === 0 && values === testFileLimits ? "Automatic" : n}${n === suggested ? " (suggested)" : ""}</option>`).join("");
const testFileLimits = Array.from({ length: 16 }, (_, i) => i + 1);
const section = (title, n, body, cls = "sheet", key = title) => `<section class="${cls}" data-key="${esc(key)}"><div class="sec-head"><h2>${esc(title)}</h2>${n != null ? `<span class="n">${n}</span>` : ""}</div>${body}</section>`;

/** @param {{key: string, status?: string, done_status?: string, build?: string, moved?: string, pending?: string, waiting?: boolean, keep_open?: boolean}} ticket */
function jiraDoneHint({ key, status, done_status, build, moved, pending, waiting, keep_open }) {
  if (keep_open) {
    const text = `Foreman leaves ${key} open for this task.`;
    return { text: pending ? `${text} Jira build note failed: ${pending}` : text, update: Boolean(pending) };
  }
  if (done_status && status === done_status) return null;
  if (pending) return { text: `Jira update failed: ${pending}`, update: true };
  if (!done_status || !status) return null;
  if (waiting) return { text: `${key} shows ${status} in Jira. Foreman moves it to ${done_status} when the next release build is cut, so it is waiting for the next release build.`, update: false };
  if (moved && status !== moved) return { text: `${key} was moved to ${moved}${build ? ` for build ${build}` : ""} and has been reopened in Jira since (now ${status}). Foreman will not move it again by itself.`, update: true };
  return { text: `${key} shows ${status} in Jira, not ${done_status}. Foreman has no confirmed move for this ticket.`, update: true };
}

export { friendlyTime, esc, folderPath, api, when, timeOptions, dayLabel, clock, tokens, deepReviewLabel, cacheUsage, webLinks, md, numberOptions, testFileLimits, section, jiraDoneHint };
