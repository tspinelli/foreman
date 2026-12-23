import { api, esc } from "./view-helpers.js";

function decisionsUrl(project) {
  return `/api/projects/${encodeURIComponent(project)}/decisions`;
}

export function readTaskDecisions(task) {
  return api(decisionsUrl(task.project) + "?task=" + encodeURIComponent(task.id));
}

export function taskDecisions(entries) {
  if (!entries?.length) return "";
  return `<details class="adv" id="task-decisions"><summary>Decisions (${entries.length})</summary><ul class="rows knowledge-results">${entries.map(entry =>
    `<li><span class="t">${esc(entry.decided)}</span><time class="meta" datetime="${esc(entry.date)}">${esc(entry.date)}</time>${entry.why && entry.why !== "(not recorded)" ? `<p class="sub">${esc(entry.why)}</p>` : ""}</li>`).join("")}</ul></details>`;
}

export const decisionsSection = `<details class="adv card" id="project-decisions"><summary>Decisions</summary>
  <div class="stack">
    <div><label for="decision-find">Find a decision</label><input id="decision-find" type="search" aria-describedby="decision-find-hint">
    <p class="hint" id="decision-find-hint">Search by a word from a decision, its reason or the options ruled out.</p></div>
    <p class="inline-error" role="alert" hidden></p>
    <button class="quiet" type="button" data-retry-decisions hidden>Retry loading decisions</button>
    <div class="knowledge-results" data-decisions role="region" aria-label="Project decisions" aria-live="polite"><p class="empty">Loading decisions…</p></div>
    <details class="adv"><summary>Add a decision</summary>
      <form class="form">
        <div><label for="decision-what">What was decided</label><input id="decision-what" name="decided" required maxlength="300" aria-describedby="decision-what-hint">
          <p class="hint" id="decision-what-hint">Record the approach you chose.</p></div>
        <div><label for="decision-why">Why</label><input id="decision-why" name="why" maxlength="300" aria-describedby="decision-why-hint">
          <p class="hint" id="decision-why-hint">Give the reason if you want future tasks to see it.</p></div>
        <div><label for="decision-rejected">What was rejected</label><input id="decision-rejected" name="rejected" maxlength="300" aria-describedby="decision-rejected-hint">
          <p class="hint" id="decision-rejected-hint">Name any other options you ruled out.</p></div>
        <div><label for="decision-replaces">Replaces</label><select id="decision-replaces" name="replaces" aria-describedby="decision-replaces-hint"><option value="">Nothing</option></select>
          <p class="hint" id="decision-replaces-hint">Choose an earlier decision to mark it as replaced and leave it in the history.</p></div>
        <div class="actions"><button class="primary">Save decision</button><p class="hint" role="status"></p></div>
      </form>
    </details>
  </div>
</details>`;

const entryLink = id => `<a href="#decision-${esc(id)}">${esc(id)}</a>`;
export function bindDecisions(panel, project) {
  const find = panel.querySelector("#decision-find"), result = panel.querySelector("[data-decisions]");
  const form = panel.querySelector("form"), status = form.querySelector("[role=status]");
  const error = panel.querySelector("[role=alert]"), retry = panel.querySelector("[data-retry-decisions]");
  let entries = null, loading = false, saves = 0;
  const paint = () => {
    if (!entries) return;
    const replaced = new Map(entries.filter(entry => entry.replaces).map(entry => [entry.replaces, entry.id]));
    const terms = find.value.toLowerCase().trim().split(/\s+/);
    const visible = entries.filter(entry => {
      const words = [entry.heading, entry.decided, entry.why, entry.rejected].join(" ").toLowerCase();
      return terms.every(term => words.includes(term));
    });
    result.innerHTML = visible.length ? `<ul class="rows">${visible.map(entry =>
      `<li id="decision-${esc(entry.id)}" tabindex="-1"><span class="t">${esc(entry.id)} ${esc(entry.decided)}</span><time class="meta">${esc(entry.date)}</time>
        ${entry.task ? `<div class="sub"><a href="/t/${encodeURIComponent(entry.task)}">${esc(entry.task)} ${esc(entry.title)}</a></div>` : ""}
        <div class="sub">Why: ${esc(entry.why)}<br>Rejected: ${esc(entry.rejected)}
        ${entry.replaces ? `<br>Replaces ${entryLink(entry.replaces)}` : ""}
        ${replaced.has(entry.id) ? `<br>Replaced by ${entryLink(replaced.get(entry.id))}` : ""}</div></li>`).join("")}</ul>`
      : `<p class="empty">${entries.length ? "No matching decisions. Try a different word." : "No decisions recorded yet. Answer a task decision or add one below."}</p>`;
  };
  const update = data => {
    entries = data.entries;
    const select = form.elements.replaces, selected = select.value;
    const replaced = new Set(entries.map(entry => entry.replaces));
    select.innerHTML = '<option value="">Nothing</option>' + entries.filter(entry => !replaced.has(entry.id))
      .map(entry => `<option value="${esc(entry.id)}">${esc(entry.id)} ${esc(entry.title)}</option>`).join("");
    if ([...select.options].some(option => option.value === selected)) select.value = selected;
    paint();
  };
  const load = async () => {
    if (loading) return;
    const version = saves;
    loading = true; retry.hidden = error.hidden = true;
    try {
      const data = await api(decisionsUrl(project));
      if (version === saves) update(data);
    }
    catch (err) {
      if (version !== saves) return;
      if (!entries) result.textContent = "";
      error.textContent = `${err.message} Retry loading decisions.`;
      retry.hidden = error.hidden = false;
    } finally { loading = false; }
  };
  panel.ontoggle = () => { if (panel.open) void load(); };
  retry.onclick = load;
  find.oninput = paint;
  result.onclick = e => {
    const link = e.target.closest('a[href^="#decision-"]');
    if (!link || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    find.value = ""; paint();
    const entry = document.getElementById(link.hash.slice(1));
    entry?.focus();
    entry?.scrollIntoView({ block: "nearest" });
  };
  form.onsubmit = async e => {
    e.preventDefault();
    e.submitter.disabled = true;
    try {
      const data = await api(decisionsUrl(project), { method: "POST", body: Object.fromEntries(new FormData(form)) });
      saves++;
      retry.hidden = error.hidden = true;
      form.reset(); find.value = ""; update(data); status.textContent = "Decision saved.";
    } catch (err) { status.textContent = `${err.message} Check the fields and try again.`; }
    finally { e.submitter.disabled = false; }
  };
}
