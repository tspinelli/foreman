// Task-specific presentation for the shared diff viewer.
export const changeViews = [
  ["unified", "Only what changed"],
  ["whole", "Whole file"],
  ["split", "Side by side"],
];

export function changeSummary(report, files, esc) {
  const added = files?.reduce((total, file) => total + file.add, 0);
  const removed = files?.reduce((total, file) => total + file.del, 0);
  const tests = report?.tests_added;
  const scope = report?.outside_request;
  const totals = files ? `${files.length} ${files.length === 1 ? "file" : "files"}, ${added} lines added, ${removed} removed. ` : "";
  return `<section class="card change-summary"><h2>In plain words</h2>
    <p>${esc(report?.plain_words || (files?.length ? "This task has no saved plain-words summary. Select a file below to see what changed." : "This task has no saved plain-words summary."))}</p>
    <p>${totals}${tests === undefined ? "No count of tests added was recorded." : `${tests} ${tests === 1 ? "test" : "tests"} added.`}</p>
    <p>${scope === undefined ? "Changes outside the request were not recorded." : scope ? `Outside the request: ${esc(scope)}` : "Nothing outside the request."}</p></section>`;
}

export function changeDiffStatus(report, error, esc) {
  return `<section class="dv task-changes">${changeSummary(report, null, esc)}
    ${error ? `<p class="inline-error" role="alert">${esc(error)} Reload the task to try again.</p>` : '<p class="hint" role="status">Loading the changed files and line counts…</p>'}</section>`;
}

export function changeFiles(files, selected, reasons, esc) {
  return `<ul class="rows change-files" aria-label="Changed files">${files.map((file, i) => {
    const reason = reasons?.find(entry => entry.file === file.name)?.reason;
    return `<li><button type="button" class="quiet" data-select-file="${i}" aria-pressed="${file.name === selected}">
      <code>${esc(file.name)}</code><span class="dv-stat">+${file.add} −${file.del}</span>
      ${reason ? `<span class="hint">${esc(reason)}</span>` : ""}</button></li>`;
  }).join("")}</ul>`;
}

export function changeActionLabel(action) {
  if (action.key === "accept") return "Accept and land";
  if (action.key === "request-changes") return "Send back with a note";
  return action.label;
}

export function landingPriorityControl(task, disabled = false) {
  return `<label class="pick" data-key="land-first-${task.id}"><input type="checkbox" name="land_first" id="land-first-${task.id}" aria-describedby="land-first-hint-${task.id}" ${task.land_first ? "checked" : ""} ${disabled ? "disabled" : ""}> Land this first <span class="hint" id="land-first-hint-${task.id}">Move this fix ahead of other changes waiting for this branch.</span></label>`;
}

export function changeActionsBelowDiff(tab, task) {
  return tab === "changes" && !["stuck", "decision"].includes(task.state);
}
