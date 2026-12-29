import { confirmAction } from "./confirm-dialog.js";
import { view, patch, projectName, trail, projectNav, current, pollWhenVisible, go } from "./app.js";
import { api, esc, when, md } from "./view-helpers.js";
import { showKnowledge } from "./page-search.js";
import { bindDecisions, decisionsSection } from "./decisions.js";

const filters = [["All", "all"], ["Topics", "Topic"], ["Task facts", "Task facts"], ["Research", "Research"], ["Retiring soon", "soon"]];
const title = note => note.source?.title || note.content.match(/^# ([^\r\n]+)/m)?.[1].trim() || note.file.replace(/^(research|map)\//, "").replace(/\.md$/, "");
const date = iso => new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

export function withoutTitle(content, heading) {
  const first = /^# ([^\r\n]+)(?:\r?\n|$)/.exec(content);
  return first?.[1].trim() === heading ? content.slice(first[0].length) : content;
}

export function noteSelection(list, query, filter, tag, file) {
  const q = query.trim().toLowerCase();
  const matches = list.filter(n => (!tag || n.source?.tags.includes(tag)) &&
    [title(n), n.file, n.content, n.source?.description].some(value => value?.toLowerCase().includes(q)));
  const inFilter = (n, k) => k === "all" || (k === "soon" ? Boolean(n.retiring_on) : n.kind === k);
  const visible = matches.filter(n => inFilter(n, filter));
  return {
    counts: filters.map(([, k]) => matches.filter(n => inFilter(n, k)).length),
    visible,
    selected: visible.find(n => n.file === file) || (!file ? visible[0] : null),
  };
}

export async function setNoteRetirement(api, project, note, action) {
  await api(`/api/projects/${encodeURIComponent(project)}/context/retired-note`, { method: "POST", body: { file: note.file, action } });
  note.retiring_on = null;
  note.retired = action === "retire";
}

export const notes = {
  async load({ p, file }) {
    this.list = null; this.error = null;
    this.query = ""; this.tag = ""; this.filter = "all"; this.p = p; this.file = file || null; this.editing = false; this.saved = false;
    view.innerHTML = `<div class="page-head">${trail([`/p/${p}`, projectName(p)])}<h1>Notes</h1>
      <p class="lede">Saved project notes and reference material.</p>${projectNav(p, "notes")}</div>
      <div class="stack">
      ${decisionsSection}
      <div class="filters"><div><label for="note-find">Find</label><input type="search" id="note-find" aria-describedby="note-find-hint"></div>
      <div class="actions flush" role="group" aria-label="Filter notes">${filters.map(([label, key]) =>
        `<button class="quiet" data-note-filter="${key}" aria-pressed="${key === "all"}">${label} <span class="soft">0</span></button>`).join("")}</div></div>
      <p class="hint" id="note-find-hint">Find words in note titles and text. Retiring soon shows notes due to leave the agents’ list in the next seven days.</p>
      <p class="hint" id="notes-status" role="status"></p>
      <div id="notes-body"><p class="empty">Loading…</p></div>
      <details class="adv card"><summary>Search project knowledge</summary>
      <form id="knowledge-notes" class="form" role="search" aria-label="Project knowledge">
        <label for="notes-query">Search notes and finished tasks</label><input type="search" id="notes-query" name="q" required aria-describedby="notes-search-hint">
        <p class="hint" id="notes-search-hint">Enter words or a quoted phrase to find notes, research, project map entries and finished tasks in this project.</p><button>Search notes</button>
      </form><div id="notes-results" class="knowledge-results" aria-live="polite"></div></details>
      <details class="adv card"><summary>Add to knowledge</summary>
      <form class="form" id="source-add"><label>Choose or drop files <input type="file" multiple id="source-files"></label>
      <label>Web addresses, one per line <textarea id="source-urls" rows="3"></textarea></label>
      <p class="hint">Add up to 20 Markdown, text, email or HTML files (.md, .txt, .eml, .html, .htm) and web addresses. Each file can be up to 10 MB and each web page up to 5 MB. Originals stay on this Mac. One subscription agent run receives extracted text to write a summary and tags.</p>
      <button>Add</button><p role="status" id="source-message"></p></form></details></div>`;
    bindDecisions(view.querySelector("#project-decisions"), p);
    const changeFilter = () => {
      this.file = null;
      history.replaceState(null, "", `/p/${encodeURIComponent(p)}/notes`);
      this.saved = false;
      document.getElementById("notes-status").textContent = "";
      this.paint();
    };
    const find = document.getElementById("note-find");
    find.oninput = () => { this.query = find.value; changeFilter(); };
    for (const button of view.querySelectorAll("[data-note-filter]")) button.onclick = () => {
      this.filter = button.dataset.noteFilter;
      this.tag = "";
      changeFilter();
    };
    document.getElementById("knowledge-notes").onsubmit = e => {
      e.preventDefault();
      showKnowledge(document.getElementById("notes-results"), e.currentTarget.elements.q.value.trim(), p, { api, esc, projectName });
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
          await api(endpoint, { method: "POST", body: { files: [{ name: file.name, base64 }] }, action: { control: button, managed: true } }); added++;
          const remaining = new DataTransfer();
          for (const f of [...picker.files].slice(1)) remaining.items.add(f);
          picker.files = remaining.files;
        }
        if (urls.length) { await api(endpoint, { method: "POST", body: { urls }, action: { control: button, managed: true } }); added += urls.length; }
        form.reset(); message.textContent = `Added ${added} to Sources.`;
      } catch (error) { message.textContent = (added ? `Added ${added}. ` : "") + error.message; }
      finally { button.disabled = false; if (form.isConnected) await this.refresh(); }
    };
    await this.refresh();
  },
  unmount() { clearTimeout(this.summaryTimer); },
  async refresh(force = false) {
    if (this.editing || this.retirementBusy || document.getElementById("source-rename")?.open || document.activeElement?.matches("#source-tag")) return;
    let repaint = true;
    const request = this.request = (this.request || 0) + 1;
    try {
      const result = await api(`/api/notes/${encodeURIComponent(this.p)}`);
      if (current !== this || request !== this.request || this.editing || this.retirementBusy) return;
      repaint = force || this.error || this.historyPending !== result.history_pending || JSON.stringify(this.list) !== JSON.stringify(result.notes);
      if (repaint) this.list = result.notes;
      this.historyPending = result.history_pending; this.error = null;
    } catch (e) {
      if (current !== this || request !== this.request) return;
      this.error = e.message;
    }
    if (repaint) this.paint();
    clearTimeout(this.summaryTimer);
    if (this.list?.some(n => n.source?.summary === "pending")) {
      this.summaryTimer = pollWhenVisible(() => { if (current === this) this.refresh(); }, 3000);
    }
  },
  paint() {
    const body = document.getElementById("notes-body"); if (!body) return;
    if (this.error) return patch(body, `<p class="empty" role="alert">${esc(this.error)} Reload the page to try again.</p>`);
    if (!this.list) return;
    const list = this.list;
    const { counts, visible, selected: cur } = noteSelection(list, this.query, this.filter, this.tag, this.file);
    const notesPath = `/p/${encodeURIComponent(this.p)}/notes`;
    const href = f => `${notesPath}/${encodeURIComponent(f)}`;
    for (const [i, button] of [...view.querySelectorAll("[data-note-filter]")].entries()) {
      button.disabled = this.editing || this.retirementBusy;
      button.setAttribute("aria-pressed", String(button.dataset.noteFilter === this.filter));
      button.querySelector("span").textContent = counts[i];
    }
    document.getElementById("note-find").disabled = this.editing || this.retirementBusy;
    const side = `<aside class="card note-nav"><nav aria-label="Notes"><ul class="rows note-rows">${visible.map(n => `<li><a data-note-link href="${href(n.file)}" ${n === cur ? 'aria-current="true"' : ""}>
      <strong>${esc(title(n))}</strong><span>${esc(n.kind)}, ${n.runs} ${n.runs === 1 ? "run" : "runs"}, updated ${esc(when(n.updated))}</span></a></li>`).join("")}</ul>
      ${visible.length ? "" : '<p class="empty">No matching notes. Change Find or choose All.</p>'}
      ${this.filter === "soon" && this.historyPending ? '<p class="hint">The retirement dates need older run records. Open the project’s Context page to refresh that history.</p>' : ""}</nav>
      <details class="adv" id="note-tools"><summary>New note and source tags</summary>
      <label for="source-tag">Filter sources by tag</label><select id="source-tag"><option value="">All tags</option>${[...new Set(list.flatMap(n => n.source?.tags || []))].sort().map(t => `<option ${t === this.tag ? "selected" : ""}>${esc(t)}</option>`).join("")}</select>
      <p class="hint">Choose a tag to show only sources with that tag.</p>
      <form id="new-note" class="form inset-top"><label for="nn">New note name</label><input id="nn" type="text" required><button>Create note</button><p class="hint">Enter a name to create a Markdown note.</p><p class="hint" id="new-note-error" role="alert"></p></form></details></aside>`;
    const metadata = cur ? `<div class="actions flush"><span class="state ${cur.retiring_on || cur.retired ? "" : "good"}">${cur.retired ? "Retired" : cur.retiring_on ? "Retiring on " + esc(date(cur.retiring_on)) : "In use"}</span>
      <span class="soft">Updated ${esc(when(cur.updated))}</span> <span class="soft">${cur.updated_by ? "By " + esc(cur.updated_by) : "Updater unknown"}</span></div>` : "";
    const usage = cur ? `<details class="adv" id="note-usage"><summary>See the tasks that used it</summary>
      ${this.historyPending ? '<p class="hint">Some older runs have no recorded usage yet.</p>' : ""}
      ${cur.tasks.length ? `<ul class="rows">${cur.tasks.map(id => `<li><a href="/t/${encodeURIComponent(id)}">${esc(id)}</a></li>`).join("")}</ul>`
      : '<p class="empty">No tasks have recorded opening this note yet.</p>'}</details>` : "";
    const retirement = cur ? `<div class="actions flush">
      ${cur.retired || cur.retiring_on ? '<button class="primary" data-note-retirement="keep">Keep it</button>' : ""}
      ${cur.retired ? "" : '<button class="quiet" data-note-retirement="retire">Retire now</button>'}</div>
      <p class="hint">${cur.retired ? "Keep it to return this note to the agents’ list." : "Retiring removes it from the agents’ usual notes list. You can still find and edit it here."}</p>` : "";
    let main;
    if (!cur) main = `<p class="empty">${list.length ? "Choose a note from the list to read it." : "No notes yet. Open New note and source tags to create one."}</p>`;
    else if (this.editing) main = `<div class="card editor"><h2 id="note-heading" tabindex="-1">${esc(title(cur))}</h2><label for="note-text" class="soft">${cur.source ? "Extracted text" : "Markdown"}</label><textarea id="note-text">${esc(this.draft ?? cur.content)}</textarea>
      <div class="actions"><button class="primary" id="note-save">Save note</button><button class="quiet" id="note-cancel">Discard changes</button></div><p class="inline-error" id="note-err" role="alert" hidden></p></div>`;
    else if (cur.source) {
      const h = cur.source, endpoint = `/api/projects/${encodeURIComponent(this.p)}/sources/${encodeURIComponent(cur.file.slice(8, -3))}`;
      const extracted = /\.md$/i.test(h.original) ? `<div class="prose">${md(withoutTitle(cur.content, title(cur)))}</div>` : `<div class="source-text">${esc(cur.content)}</div>`;
      main = `<div class="card editor"><h2 id="note-heading" tabindex="-1">${esc(h.title)}</h2>${metadata}
        <p>${h.url ? `<a href="${esc(h.url)}" target="_blank" rel="noreferrer">Open web page</a> <span class="soft">(fetched ${esc(when(h.fetched))})</span>` : `Added ${esc(when(h.added))}`}<br><a href="${endpoint}/original" download>Download ${esc(h.original)}</a></p>
        <p role="status">${h.summary === "done" ? esc(h.description) : h.summary === "pending" ? "Writing summary and tags…" : esc(h.error)}</p>
        ${h.tags.length ? `<p>Tags: ${esc(h.tags.join(", "))}</p>` : ""}
        <details class="adv" id="source-text"><summary>Read extracted text</summary>${extracted}</details>
        <label><input id="source-agents" type="checkbox" role="switch" ${h.agents ? "checked" : ""}> Use for agents</label><p class="hint">Allow this reference to appear in the notes list when it matches a task.</p>
        <details class="adv" id="source-rename"><summary>Rename</summary><form class="form"><label>Source title <input required maxlength="200" value="${esc(h.title)}"></label><button>Save title</button></form></details>
        <div class="actions"><button id="note-edit">Edit note</button>${h.url ? '<button data-source="refresh">Refresh page</button>' : ""}${h.summary === "error" ? '<button data-source="summarise">Summarise again</button>' : ""}<button class="quiet note-delete" data-source="delete">Delete source</button></div>
        ${usage}${retirement}<p class="inline-error" role="alert" id="source-error"></p></div>`;
    }
    else main = `<div class="card editor"><h2 id="note-heading" tabindex="-1">${esc(title(cur))}</h2>${metadata}
      <div class="prose">${md(withoutTitle(cur.content, title(cur))) || '<p class="hint">Edit this note to add what the project should remember.</p>'}</div>
      <div class="actions flush"><button id="note-edit" class="quiet">Edit note</button>${this.saved ? '<span class="saved" role="status">Saved</span>' : ""}</div>
      ${usage}${retirement}</div>`;
    const focused = body.contains(document.activeElement) ? document.activeElement : null;
    const open = new Set([...body.querySelectorAll("details[open][id]")].map(d => d.id));
    const listScroll = body.querySelector(".note-nav nav")?.scrollTop;
    body.innerHTML = `<div class="notes">${side}<div>${main}</div></div>`;
    if (listScroll) body.querySelector(".note-nav nav").scrollTop = listScroll;
    for (const d of body.querySelectorAll("details[id]")) if (open.has(d.id)) d.open = true;
    if (focused?.id) document.getElementById(focused.id)?.focus({ preventScroll: true });
    else if (focused?.matches("[data-note-link]")) {
      [...body.querySelectorAll("[data-note-link]")].find(link => link.href === focused.href)?.focus({ preventScroll: true });
    }
    const select = async link => {
      if (this.editing && !(await confirmAction({ action: "Discard changes", message: "Your unsaved edits to this note are thrown away, which cannot be undone." }, link))) return;
      this.editing = false; this.saved = false; this.draft = null;
      this.file = decodeURIComponent(link.pathname.split("/").at(-1));
      if (location.pathname !== link.pathname) history.pushState(null, "", link.pathname);
      document.getElementById("notes-status").textContent = "";
      for (const id of ["note-usage", "source-text", "source-rename"]) {
        const details = document.getElementById(id);
        if (details) details.open = false;
      }
      this.paint();
      document.getElementById("note-heading")?.focus();
    };
    for (const link of body.querySelectorAll("[data-note-link]")) link.onclick = e => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      e.stopPropagation();
      if (!this.retirementBusy) select(link);
    };
    const tag = body.querySelector("#source-tag");
    tag.disabled = this.editing || this.retirementBusy;
    tag.onchange = () => {
      this.tag = tag.value; this.filter = "all"; this.file = null; this.saved = false;
      history.replaceState(null, "", notesPath);
      this.paint();
      body.querySelector("#source-tag").focus();
    };
    tag.onblur = () => {
      if (list.some(n => n.source?.summary === "pending")) {
        clearTimeout(this.summaryTimer);
        this.summaryTimer = pollWhenVisible(() => { if (current === this) this.refresh(); }, 3000);
      }
    };
    for (const button of body.querySelectorAll("[data-note-retirement]")) button.onclick = async () => {
      const action = button.dataset.noteRetirement;
      this.retirementBusy = true;
      this.request++;
      for (const control of view.querySelectorAll("[data-note-retirement], [data-note-filter], #note-find, #note-edit, #source-tag")) control.disabled = true;
      const status = document.getElementById("notes-status");
      try {
        await setNoteRetirement(api, this.p, cur, action);
        if (current !== this) return;
        if (this.filter === "soon") {
          this.file = null;
          if (location.pathname === href(cur.file)) history.replaceState(null, "", notesPath);
        }
        status.textContent = action === "keep" ? "Note kept." : "Note retired. You can still find it under All.";
      } catch (error) { status.textContent = `${error.message} Try again.`; }
      finally { this.retirementBusy = false; }
      if (current !== this) return;
      this.paint();
      const activeFilter = view.querySelector('[data-note-filter][aria-pressed="true"]');
      (this.filter === "soon" ? activeFilter : body.querySelector("[data-note-retirement]"))?.focus();
    };
    if (cur?.source && !this.editing) {
      const endpoint = `/api/projects/${encodeURIComponent(this.p)}/sources/${encodeURIComponent(cur.file.slice(8, -3))}`;
      const act = async (action, input, control) => {
        const error = body.querySelector("#source-error");
        try {
          await api(endpoint + (["refresh", "summarise"].includes(action) ? "/" + action : ""), { method: action === "delete" ? "DELETE" : action === "update" ? "PATCH" : "POST", body: input, action: { control, error, busy: ({ refresh: "Refreshing the source…", summarise: "Summarising…", delete: "Deleting the note…" })[action] || "Saving the note…" } });
          if (action === "delete") return go(`/p/${this.p}/notes`);
          body.querySelector("#source-rename").open = false; await this.refresh();
        } catch {
          if (control.type === "checkbox") control.checked = cur.source.agents;
        }
      };
      body.querySelector("#source-agents").onchange = e => act("update", { agents: e.target.checked }, e.target);
      body.querySelector("#source-rename form").onsubmit = e => { e.preventDefault(); act("update", { title: e.target.querySelector("input").value }, e.submitter); };
      for (const button of body.querySelectorAll("[data-source]")) button.onclick = async () => {
        const action = button.dataset.source;
        if (action !== "delete" || await confirmAction({ action: "Delete source note", message: "This permanently deletes the source note and its saved original, which cannot be undone." }, button)) act(action, {}, button);
      };
    }
    document.getElementById("new-note").addEventListener("submit", async (e) => {
      e.preventDefault(); const error = body.querySelector("#new-note-error");
      const name = document.getElementById("nn").value.trim().replace(/[^\w .-]+/g, "").replace(/\s+/g, "-").toLowerCase();
      if (!name) { error.textContent = "Enter a name with letters or numbers."; return; }
      const file = name.endsWith(".md") ? name : name + ".md";
      try { await api(`/api/notes/${encodeURIComponent(this.p)}/${encodeURIComponent(file)}`, { method: "PUT", body: { content: `# ${name.replace(/-/g, " ")}\n` } }); go(`/p/${this.p}/notes/${encodeURIComponent(file)}`); } catch (ex) { error.textContent = `${ex.message} Try another name or try again.`; }
    });
    document.getElementById("note-edit")?.addEventListener("click", () => { this.editing = true; this.saved = false; this.draft = cur.content; this.paint(); document.getElementById("note-text").focus(); });
    document.getElementById("note-text")?.addEventListener("input", (e) => { this.draft = e.target.value; });
    document.getElementById("note-cancel")?.addEventListener("click", () => { this.editing = false; this.draft = null; this.paint(); document.getElementById("note-edit")?.focus(); });
    document.getElementById("note-save")?.addEventListener("click", async (e) => {
      e.target.disabled = true; e.target.textContent = "Saving…";
      try { await api(`/api/notes/${encodeURIComponent(this.p)}/${encodeURIComponent(cur.file)}`, { method: "PUT", body: { content: this.draft } }); this.editing = false; this.draft = null; this.saved = true; await this.refresh(true); if (current === this) document.getElementById("note-edit")?.focus(); }
      catch (ex) { if (current !== this) return; const er = document.getElementById("note-err"); er.textContent = `${ex.message} Try saving again.`; er.hidden = false; e.target.disabled = false; e.target.textContent = "Save note"; }
    });
  },
};
