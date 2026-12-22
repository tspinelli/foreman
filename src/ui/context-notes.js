import { ago } from "./number-format.js";

export function contextNotes(data, busy, esc) {
  const notes = data.note_activity || [];
  const active = notes.filter(note => !note.retired);
  const retired = notes.filter(note => note.retired);
  const disabled = busy ? "disabled" : "";
  const rows = (items) => items.map(note => `<li data-key="${esc(note.file)}"><strong>${esc(note.file)}</strong>
    ${note.retiring_soon ? `<button class="context-row-action" data-context-action="keep-note" data-id="${esc(note.file)}" aria-label="Keep ${esc(note.file)}" ${disabled}>${busy === "keep-note" + note.file ? "Saving…" : "Keep"}</button>` : ""}
    ${note.retired ? `<div class="actions context-row-action"><button class="quiet" data-context-action="restore-note" data-id="${esc(note.file)}" ${disabled}>${busy === "restore-note" + note.file ? "Restoring…" : "Bring back"}</button><button class="quiet context-delete"
      data-context-action="delete-note" data-id="${esc(note.file)}" ${disabled}>${busy === "delete-note" + note.file ? "Deleting…" : "Delete note"}</button></div>` : ""}
    <span class="sub">Opened in ${note.count} ${note.count === 1 ? "run" : "runs"}.${note.last ? ` Last opened ${esc(ago(note.last))}.` : ""}${note.retiring_soon ? " Retires within a week. Keep gives it another 30 days." : ""}</span></li>`).join("");
  const line = (metric) => metric?.runs
    ? `The notes list averaged ${metric.chars_per_prompt.toLocaleString()} characters per prompt and about ${metric.tokens_per_day.toLocaleString()} tokens per day. Agents opened a note in ${Math.round(100 * metric.opened_runs / metric.runs)}% of runs (${metric.opened_runs} of ${metric.runs}).`
    : "Waiting for measured runs.";
  return `<p class="hint">${esc(line(data.note_metrics?.after))}</p>
    ${active.length ? `<ul class="rows flat context-rows">${rows(active)}</ul>` : '<p class="empty">No active notes. New notes and notes you bring back will appear here.</p>'}
    ${data.note_history_pending ? '<p class="hint">Foreman is reading older run transcripts. Refresh Context for updated counts.</p>' : ""}
    ${data.note_metrics ? `<details class="adv" id="context-note-usage"><summary>Prompt usage before and after</summary><ul class="rows flat"><li><strong>Before</strong><span class="sub">${esc(line(data.note_metrics.before))}</span></li><li><strong>After</strong><span class="sub">${esc(line(data.note_metrics.after))}</span></li></ul><p class="hint">Estimates use four characters per token and include runs with a recorded transcript.</p></details>` : ""}
    <details class="adv" id="context-retired-notes" ${/^(restore|delete)-note/.test(busy || "") ? "data-loading" : ""}><summary>Retired notes (${retired.length})</summary>
    <p class="hint">Planning and coding get a short list based on the task. Search can still find retired notes. Bring one back to give it another 30 days, or delete it from the project.</p>
    ${retired.length ? `<ul class="rows flat context-rows">${rows(retired)}</ul>` : '<p class="empty">No retired notes. Notes appear here after 30 days without being opened, edited or kept.</p>'}</details>`;
}
