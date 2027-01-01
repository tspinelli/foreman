import { api, esc, jiraDoneHint } from "./view-helpers.js";

const emptyNote = () => ({ text: "", public: false, assign: false });

export function jiraTaskState(id) {
  const key = "jira-note:" + id;
  let draft = emptyNote();
  try { draft = { ...draft, ...JSON.parse(sessionStorage.getItem(key) || "{}") }; } catch {}
  return { key, draft, sending: false };
}

function saveDraft(state) {
  try {
    const { text, public: reply, assign } = state.draft;
    if (text || reply || assign) {
      const saved = JSON.stringify({ ...state.draft, revision: crypto.getRandomValues(new Uint32Array(2)).join("-") });
      sessionStorage.setItem(state.key, saved);
      return saved;
    }
    sessionStorage.removeItem(state.key);
  } catch {}
}

export function keepJiraOpen(task, state, disabled = false) {
  if (!task.jira_key) return "";
  return `<div data-key="jira-keep-open"><label class="pick">
    <input type="checkbox" data-jira-keep-open ${(state.saving ?? task.jira_keep_open) ? "checked" : ""} ${disabled || state.saving !== undefined ? "disabled" : ""}>
    Keep the Jira ticket open <span class="hint">Leave its status and assignee as they are.</span>
  </label><p class="hint${state.saveError ? " inline-error" : ""}" role="status" ${state.saving === undefined && !state.saveError ? "hidden" : ""}>${esc(state.saveError || "Saving Jira choice…")}</p></div>`;
}

export function jiraCompletion(task, jira, project, nextBuild, state) {
  if (task.state !== "done" || task.undone || task.reverts) return "";
  const keep = task.jira_keep_open;
  const canChange = task.jira_key && !task.unlanded && !task.build && !task.jira_released && (jira?.waiting ?? project?.release);
  const waiting = !task.feature && !task.build && !(keep && task.jira_released) && !task.jira_pending && (jira?.waiting || project?.release);
  const hint = (jira || keep) && jiraDoneHint({ ...jira, key: task.jira_key, build: task.build, pending: task.jira_pending?.reason, keep_open: keep });
  const hintHtml = hint ? `<p class="hint" role="status">${esc(hint.text)}</p>` : "";
  const choice = canChange ? keepJiraOpen(task, state) : "";
  if (waiting) return `<div class="card">
    <p>Goes out in ${nextBuild ? "build " + esc(nextBuild) : "the next build"}.${task.jira_key && !jira && !keep ? ` ${esc(task.jira_key)} is updated in Jira when that release is cut.` : ""} <a href="/p/${esc(task.project)}/release">Open Release</a></p>
    ${hintHtml}${choice}</div>`;
  if (keep || task.feature || !task.jira_key) return choice || keep ? `<div class="card">${hintHtml}${choice}
    ${keep && task.jira_pending ? `<button data-sync="${esc(task.id)}" data-build="">Try the Jira update again</button>
    <p class="inline-error" id="jira-sync-err" role="alert" hidden></p>` : ""}</div>` : "";
  return `<div class="card form">${hintHtml || (task.jira_pending ? `<p><strong>Jira update pending.</strong> ${esc(task.jira_pending.reason)}</p>` : "")}${choice}
    <div><label for="jira-build">Build number where ${esc(task.jira_key)} is resolved</label>
    <div class="field-row"><input id="jira-build" class="path" type="text" data-keep="jira-build" value="${esc(task.build || "")}">
    <button id="jira-sync" data-sync="${esc(task.id)}">${task.jira_pending ? "Try the Jira update again" : "Update the Jira ticket"}</button></div>
    ${nextBuild ? `<p><button class="quiet" data-next-build="${esc(nextBuild)}">Use the next build, ${esc(nextBuild)}</button></p>` : ""}
    <p class="hint">Foreman checks Jira first, then applies only the changes needed for this project's finished status, assignee and internal build note.</p>
    <p class="inline-error" id="jira-sync-err" role="alert" hidden></p></div></div>`;
}

const audience = reply => reply ? "Reply the reporter sees" : "Internal note";
const preview = (task, draft, assignee) => [
  draft.assign && assignee ? `First assign ${task.jira_key} to ${assignee}.` : "",
  `${audience(draft.public)} on ${task.jira_key}`,
].filter(Boolean).join(" ");

export function jiraNoteForm(task, jira, error, state) {
  if (!task.jira_key) return "";
  const { draft, sending, notice, failed } = state, assignee = jira?.done_assignee_name;
  const disabled = sending ? "disabled" : "";
  return `<details class="adv card" id="jira-note" data-live ${draft.text || draft.public || draft.assign ? "open" : ""}>
    <summary>Add a note to Jira</summary>
    <form class="form">
      <p class="hint">${jira?.url ? `Send a note to <a href="${esc(jira.url)}">${esc(task.jira_key)}</a>.` : `Send a note to ${esc(task.jira_key)}.`} ${esc(error || "Choose who can see it, then review the preview before sending.")}</p>
      <div><label for="jira-note-text">Note</label><textarea id="jira-note-text" rows="4" ${disabled}>
${esc(draft.text)}</textarea></div>
      <div><label for="jira-note-visibility">Who can see the note</label>
      <select id="jira-note-visibility" ${disabled}><option value="internal">${audience(false)}</option>
      <option value="public" ${draft.public ? "selected" : ""}>${audience(true)}</option></select>
      <p class="hint">Internal notes are visible to Jira staff. Replies are visible to the reporter.</p></div>
      ${assignee ? `<label class="pick"><input id="jira-note-assign" type="checkbox"
        data-account-id="${esc(jira.done_assignee)}" data-assignee-name="${esc(assignee)}" ${draft.assign ? "checked" : ""} ${disabled}> Assign to ${esc(assignee)}</label>` : draft.assign ?
        '<div><p class="hint">Foreman cannot show your saved assignment choice. Refresh to check it or clear it to send just the note.</p><button type="button" class="quiet" id="jira-note-clear-assignee">Clear assignment choice</button></div>' : ""}
      <div><h3>Preview</h3><p class="hint" id="jira-note-audience">${esc(preview(task, draft, assignee))}</p>
      <p class="source-text" id="jira-note-preview">${esc(draft.text)}</p>
      <p class="empty" id="jira-note-empty" ${draft.text.trim() ? "hidden" : ""}>Type a note to see what will be sent.</p></div>
      <div><button class="primary" type="submit" ${sending || !draft.text.trim() || draft.assign && !assignee ? "disabled" : ""}>${sending ? "Sending to Jira…" : "Add note to Jira"}</button>
      <p class="hint${failed ? " inline-error" : ""}" role="status" ${notice ? "" : "hidden"}>${esc(notice || "")}</p></div>
    </form>
  </details>`;
}

export function jiraNoteHistory(event) {
  return `<details class="adv"><summary>${esc(audience(!event.data.internal))}</summary><p class="source-text">${esc(event.data.note)}</p></details>`;
}

export function bindTaskJira(root, changes, task, state, { bind, paint, active, saved, refresh }) {
  for (const area of changes ? [root, changes] : [root]) {
    const keep = area.querySelector("[data-jira-keep-open]");
    if (state.saving !== undefined) area.querySelectorAll('[data-act="accept"], [data-act="accept-anyway"], [data-act="use-resolution"]').forEach(button => { button.disabled = true; });
    bind(keep, "change", async () => {
      if (state.saving !== undefined) return;
      state.saving = keep.checked;
      state.saveError = "";
      keep.disabled = true;
      paint();
      try {
        const { task: updated } = await api(`/api/tasks/${encodeURIComponent(task.id)}/jira/keep-open`, {
          method: "PUT", body: { keep_open: state.saving }, action: { control: null },
        });
        if (active()) saved(updated.jira_keep_open);
      } catch (error) {
        keep.checked = Boolean(task.jira_keep_open);
        state.saveError = error.message;
      } finally {
        state.saving = undefined;
        keep.disabled = false;
        if (active()) paint();
      }
    });
  }
  const form = root.querySelector("#jira-note form");
  if (!form) return;
  const text = form.querySelector("#jira-note-text"), visibility = form.querySelector("#jira-note-visibility");
  const assign = form.querySelector("#jira-note-assign"), button = form.querySelector('[type="submit"]');
  const assignment = assign && { accountId: assign.dataset.accountId, name: assign.dataset.assigneeName };
  const assignee = assignment?.name;
  const update = () => {
    state.draft = { text: text.value, public: visibility.value === "public", assign: assign?.checked ?? state.draft.assign };
    const storedDraft = saveDraft(state);
    form.querySelector("#jira-note-audience").textContent = preview(task, state.draft, assignee);
    form.querySelector("#jira-note-preview").textContent = text.value;
    form.querySelector("#jira-note-empty").hidden = Boolean(text.value.trim());
    button.disabled = state.sending || !text.value.trim() || state.draft.assign && !assignee;
    return storedDraft;
  };
  bind(text, "input", update);
  bind(visibility, "change", update);
  bind(assign, "change", update);
  bind(form.querySelector("#jira-note-clear-assignee"), "click", () => { state.draft.assign = false; update(); paint(); });
  bind(form, "submit", async event => {
    event.preventDefault();
    if (state.sending) return;
    const storedDraft = update();
    if (button.disabled) return;
    const body = { ...state.draft, assign: state.draft.assign ? assignment : undefined };
    state.sending = true;
    state.notice = "";
    state.failed = false;
    paint();
    try {
      const result = await api(`/api/tasks/${encodeURIComponent(task.id)}/jira/note`, {
        method: "POST", body, action: { control: null },
      });
      if (!result.text) throw new Error("Foreman did not confirm the send.");
      state.notice = result.text;
      state.draft = emptyNote();
      try {
        if (storedDraft && sessionStorage.getItem(state.key) === storedDraft) sessionStorage.removeItem(state.key);
      } catch {}
      text.value = "";
      visibility.value = "internal";
      if (assign) assign.checked = false;
    } catch (error) {
      state.notice = !error.status || error.status === 500
        ? `${error.message} The note may have arrived. Check ${task.jira_key} in Jira before sending again.` : error.message;
      state.failed = true;
    } finally {
      state.sending = false;
      if (active()) { paint(); void refresh(); }
    }
  });
}
