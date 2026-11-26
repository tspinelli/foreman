export function contextNotes(data, proposal, busy, esc) {
  const notes = data.note_activity || [];
  const active = notes.filter(note => !note.retired);
  const retired = notes.filter(note => note.retired);
  const disabled = busy ? "disabled" : "";
  const rows = (items) => items.map(note => `<li data-key="${esc(note.file)}"><strong>${esc(note.file)}</strong>
    ${note.retiring_soon ? `<button class="context-row-action" data-context-action="keep-note" data-id="${esc(note.file)}" aria-label="Keep ${esc(note.file)}" ${disabled}>Keep</button>` : ""}
    ${note.retired ? `<div class="actions context-row-action"><button class="quiet" data-context-action="restore-note" data-id="${esc(note.file)}" ${disabled}>Bring back</button><button class="quiet context-delete" data-context-action="delete-note" data-id="${esc(note.file)}" ${disabled}>Delete note</button></div>` : ""}
    <span class="sub">Opened in ${note.count} ${note.count === 1 ? "run" : "runs"}.${note.last ? ` Last opened ${esc(new Date(note.last).toLocaleString())}.` : ""}${note.retiring_soon ? " Retires within a week. Keep gives it another 30 days." : ""}</span></li>`).join("");
  const line = (metric) => metric?.runs
    ? `The notes list averaged ${metric.chars_per_prompt.toLocaleString()} characters per prompt and about ${metric.tokens_per_day.toLocaleString()} tokens per day. Agents opened a note in ${Math.round(100 * metric.opened_runs / metric.runs)}% of runs (${metric.opened_runs} of ${metric.runs}).`
    : "Waiting for measured runs.";
  const fold = proposal ? `<p class="hint">Approve to copy these facts into topic notes. The originals stay searchable and move to Retired notes.</p>
    ${proposal.changes.map(change => `<details class="adv"><summary>${esc(change.file)}</summary><div class="source-text">${esc(change.addition)}</div></details>`).join("")}
    <button class="primary" data-context-action="approve-topic-notes" ${disabled}>Approve topic notes</button>`
    : data.can_fold_notes ? `<button data-context-action="preview-topic-notes" ${disabled}>Preview topic notes</button>` : "";
  return `<p class="hint">${esc(line(data.note_metrics?.after))}</p>
    ${active.length ? `<ul class="rows flat context-rows">${rows(active)}</ul>` : '<p class="empty">No active notes. New notes and notes you bring back will appear here.</p>'}
    ${data.note_history_pending ? '<p class="hint">Foreman is reading older run transcripts. Refresh Context for updated counts.</p>' : ""}
    ${data.note_metrics ? `<details class="adv" id="context-note-usage"><summary>Prompt usage before and after</summary><ul class="rows flat"><li><strong>Before</strong><span class="sub">${esc(line(data.note_metrics.before))}</span></li><li><strong>After</strong><span class="sub">${esc(line(data.note_metrics.after))}</span></li></ul><p class="hint">Estimates use four characters per token and include runs with a recorded transcript.</p></details>` : ""}
    <details class="adv" id="context-retired-notes" ${/^(restore|delete)-note/.test(busy || "") ? "data-loading" : ""}><summary>Retired notes (${retired.length})</summary>
    <p class="hint">Planning and coding get a short list based on the task. Search can still find retired notes. Bring one back to give it another 30 days, or delete it from the project.</p>
    ${retired.length ? `<ul class="rows flat context-rows">${rows(retired)}</ul>` : '<p class="empty">No retired notes. Notes appear here after 30 days without being opened, edited or kept.</p>'}</details>
    ${fold ? `<details class="adv" id="context-topic-notes" ${proposal ? "open" : ""} ${busy?.endsWith("-topic-notes") ? "data-loading" : ""}><summary>Group old task facts by topic</summary><p class="hint">Review a one-time proposal to group individual task notes.</p>${fold}</details>` : ""}`;
}
