import { stageStatePill } from "./stage-rail.js";

export async function showKnowledge(host, q, project, { api, esc, projectName }) {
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

function matchedSnippet({ snippet, matches }, esc) {
  let end = 0;
  let html = "";
  for (const [start, next] of matches) {
    html += esc(snippet.slice(end, start)) + '<strong class="search-match">' + esc(snippet.slice(start, next)) + '</strong>';
    end = next;
  }
  return html + esc(snippet.slice(end));
}

export function searchResults(items, { esc, projectName, pdot }) {
  const byDocument = new Map();
  for (const item of items) {
    const group = item.group || item.doc;
    const key = JSON.stringify([item.project, group]);
    if (!byDocument.has(key)) byDocument.set(key, { heading: item, passages: [] });
    const result = byDocument.get(key);
    if (item.doc === group && result.heading.doc !== group) result.heading = item;
    result.passages.push(item);
  }
  const results = [...byDocument.values()];
  const groups = [
    ["Tasks", results.filter(result => result.heading.kind === "task")],
    ["Notes and research", results.filter(result => result.heading.kind !== "task")],
  ];
  const snippets = passages => passages.map(p => `<p class="sub">${matchedSnippet(p, esc)}</p>`).join("");
  const rows = results => `<ul class="rows">${results.map(({ heading: item, passages }) => {
    const title = item.kind === "task" ? item.doc.slice(5) + " " + item.title : item.title;
    const number = item.kind === "task" ? `<span>${esc(item.doc.slice(5))}</span> ` : "";
    const pill = item.kind === "task" ? stageStatePill(item.state)
      : `<span class="state">${{ note: "Note", map: "Project map", research: "Research" }[item.kind]}</span>`;
    return `<li><div><a class="result-title" href="${esc(item.href)}" title="${esc(title)}">${number}${esc(item.title)}</a>
      <div class="meta">${pdot(item.project)} ${esc(projectName(item.project))}</div></div>
      ${pill}${snippets(passages.slice(0, 2))}
      ${passages.length > 2 ? `<details class="adv"><summary>Show ${passages.length - 2} more passage${passages.length === 3 ? "" : "s"}</summary>${snippets(passages.slice(2))}</details>` : ""}</li>`;
  }).join("")}</ul>`;
  const html = groups.filter(([, results]) => results.length).map(([heading, results]) =>
    `<section class="card stack"><h2>${heading}</h2>${rows(results.slice(0, 5))}
      ${results.length > 5 ? `<details class="adv"><summary>Show ${results.length - 5} more</summary>${rows(results.slice(5))}</details>` : ""}</section>`).join("");
  return { html, count: results.length };
}

async function loadSearch(view, params, helpers) {
  const { api, esc, go, projects } = helpers;
  const q = params.get("q")?.trim();
  const project = params.get("project") || "";
  document.title = "Search knowledge — Foreman";
  view.innerHTML = `<div class="page-head"><h1>Search knowledge</h1></div>
    <div class="stack">
      <form class="form" role="search" aria-label="Search knowledge" action="/search">
        <div class="field-row knowledge-fields">
          <label>Query<input type="search" id="knowledge-query" name="q" value="${esc(q)}" required aria-describedby="knowledge-search-hint"${q ? "" : " autofocus"}></label>
          <label>Project<select name="project" aria-describedby="knowledge-search-hint">
            <option value="">All projects</option>
            ${projects.map(p => `<option value="${esc(p.id)}"${p.id === project ? " selected" : ""}>${esc(p.name)}</option>`).join("")}
          </select></label>
          <button class="primary">Search</button>
        </div>
        <p class="hint" id="knowledge-search-hint">Enter words or a quoted phrase. Choose a project to limit where Foreman looks.</p>
      </form>
      <p class="hint" role="status">${q ? "Searching…" : ""}</p>
      <div class="knowledge-results stack"></div>
    </div>`;
  const form = view.querySelector("form");
  form.addEventListener("submit", event => {
    event.preventDefault();
    const query = form.elements.q.value.trim();
    if (!query) { form.elements.q.value = ""; form.reportValidity(); return; }
    const next = new URLSearchParams({ q: query });
    if (form.elements.project.value) next.set("project", form.elements.project.value);
    go("/search?" + next);
  });
  if (!q) { form.querySelector("#knowledge-query").focus({ preventScroll: true }); return; }
  const status = view.querySelector('[role="status"]');
  const results = view.querySelector(".knowledge-results");
  const request = new URLSearchParams({ q, include_stuck: "1" });
  if (project) request.set("project", project);
  try {
    const { groups } = await api("/api/knowledge?" + request);
    const items = Object.values(groups).flat().sort((a, b) => b.score - a.score);
    const { html, count } = searchResults(items, helpers);
    status.textContent = count + (count === 1 ? " result, " : " results, ") + items.length + (items.length === 1 ? " matching passage" : " matching passages") + " shown";
    results.innerHTML = html || '<p class="empty">Nothing matched. Try different words or choose All projects.</p>';
  } catch (error) {
    status.textContent = "";
    results.innerHTML = `<p class="empty" role="alert">${esc(error.message)} Check the project filter and try the search again.</p>`;
  }
}

export const search = { load: loadSearch };
