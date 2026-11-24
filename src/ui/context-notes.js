export function contextNotes(data, proposal, busy, esc) {
  const notes = data.note_activity || [];
  const active = notes.filter(note => !note.retired);
  const retired = notes.filter(note => note.retired);
  const enabled = busy ? "disabled" : "";
  const rows = (items) => items.map(note => `<li><strong class="source-text">${esc(note.file)}</strong>
    <span class="sub">Opened in ${note.count} runs. ${note.last ? `Last opened ${esc(new Date(note.last).toLocaleString())}.` : "No recorded opens."}</span>
    ${note.retired ? `<div class="actions"><button class="quiet" data-context-action="restore-note" data-id="${esc(note.file)}" ${enabled}>Bring back</button><button data-context-action="delete-note" data-id="${esc(note.file)}" ${enabled}>Delete note</button></div>` : ""}</li>`).join("");
  const line = (label, metric) => metric.runs
    ? `${label} · ${metric.chars_per_prompt.toLocaleString()} characters per prompt on average. ${Math.round(100 * metric.opened_runs / metric.runs)}% opened a note (${metric.opened_runs} of ${metric.runs}). About ${metric.tokens_per_day.toLocaleString()} index tokens per day.`
    : `${label} · Waiting for measured runs.`;
  const fold = proposal ? `<p class="hint">Approve to copy these facts into topic notes. The originals stay searchable and move to Retired notes.</p>
    ${proposal.changes.map(change => `<details class="adv"><summary>${esc(change.file)}</summary><div class="source-text">${esc(change.addition)}</div></details>`).join("")}
    <button class="primary" data-context-action="approve-topic-notes" ${enabled}>Approve topic notes</button>`
    : data.can_fold_notes ? `<button data-context-action="preview-topic-notes" ${enabled}>Preview topic notes</button>` : "";
  return `<div class="card prose">
    <p class="hint">Planning and coding get a short list based on the task and past reads. Search can still find notes that are left out.</p>
    ${data.note_history_pending ? '<p class="hint">Foreman is reading older run transcripts. Refresh Context for updated counts.</p>' : ""}
    ${data.note_metrics ? `<ul class="rows"><li>${esc(line("Before", data.note_metrics.before))}</li><li>${esc(line("After", data.note_metrics.after))}</li></ul><p class="hint">Estimates use four characters per token and include runs with a recorded transcript.</p>` : ""}
    <details class="adv" id="context-note-activity"><summary>Note activity</summary>${active.length ? `<ul class="rows">${rows(active)}</ul>` : '<p class="empty">No active notes. New notes and notes you bring back will appear here.</p>'}</details>
    <details class="adv" id="context-retired-notes"><summary>Retired notes (${retired.length})</summary>
    <p class="hint">Notes retire after 30 days without an open. Bring one back to give it another 30 days, or delete it from the project.</p>
    ${retired.length ? `<ul class="rows">${rows(retired)}</ul>` : '<p class="empty">No retired notes at the moment.</p>'}</details>
    ${fold ? `<details class="adv" id="context-topic-notes" ${proposal ? "open" : ""}><summary>Group old task facts by topic</summary><p class="hint">Review a one-time proposal to group individual task notes.</p>${fold}</details>` : ""}
  </div>`;
}
