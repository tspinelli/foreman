import { parseConflicts, mapResults, conflictSentence, markerLine } from "./conflicts.js";
import { textLines } from "./diff.js";

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export function mergeReviewHtml(task, actionsHtml, { folderPath, conflictPanel } = {}) {
  if (task.state !== "stuck") return "";
  if (task.resolve_files?.length) return `<section class="card stack" aria-labelledby="manual-merge-title">
    <h2 id="manual-merge-title">Resolve the merge yourself</h2>
    ${task.worktree ? folderPath(task.worktree) : '<p class="hint">The working folder is unavailable. Use Try again to prepare a new merge.</p>'}
    <div id="conflict-status"${conflictPanel ? "" : " data-loading"}>${conflictPanel || '<p class="hint">Checking the conflicted files…</p>'}</div>
  </section>`;
  if (!task.merge_review) return "";
  return `<section class="stack" id="merge-review" aria-labelledby="merge-review-title">
    <h2 id="merge-review-title">Merge review</h2>
    <div id="merge-diff-host" class="stack" data-diff-host></div>
    <div class="merge-review-actions">${actionsHtml(task, { stagePart: "merge" })}</div>
  </section>`;
}

function places(files) {
  return files.flatMap(file => {
    const segments = parseConflicts(file.conflict);
    for (const segment of segments) {
      if (segment.stable) segment.stable = segment.stable.filter(line => !markerLine.test(line));
    }
    const { cards, outside } = mapResults(segments, file.proposed);
    return cards.length ? cards.map(card => ({ ...card, outside, file })) : [{ file, outside, count: 1 }];
  });
}

function linesHtml(rows) {
  if (!rows.length) return '<p class="hint">No lines in this version.</p>';
  return `<div class="dv"><table class="wrap"><tbody>${rows.map(({ t, s }) =>
    `<tr class="${t === "+" ? "a" : t === "-" ? "d" : ""}"><td class="sign">${t}</td><td class="code">${esc(s) || " "}</td></tr>`).join("")}</tbody></table></div>`;
}

function reason(place) {
  if (!place.ours) return "Foreman prepared a proposal for this file.";
  const result = place.result.join("\n");
  if (result === place.ours.join("\n")) return "This result keeps this task’s version.";
  if (result === place.theirs.join("\n")) return "This result keeps the newer version from main.";
  const sentence = conflictSentence(place);
  return sentence === "Rewrote this part; compare the versions below."
    ? "The proposal changes this part of the file to resolve the conflict." : sentence;
}

function comparison(place, task, newer) {
  if (!place.ours) return '<p class="hint">Foreman could not separate the versions in this saved conflict. Open See the whole file to review the proposal.</p>';
  const join = lines => lines.length ? lines.join("\n") + "\n" : "";
  const rows = (lines, other) => {
    const diff = textLines(join(place.base ?? other), join(lines));
    return linesHtml(place.base === null ? diff.filter(row => row.t !== "-") : diff);
  };
  const proposed = linesHtml(textLines(join(place.base ?? place.ours), join(place.result)));
  return `<div class="mc-versions merge-versions">
    <section class="card"><h4>This task</h4><p class="hint">${esc(task.id)} · ${esc(task.title)}</p>${rows(place.ours, place.theirs)}</section>
    <section class="card"><h4>Newer work on main</h4><p class="hint">${newer}</p>${rows(place.theirs, place.ours)}</section>
    <section class="card merge-proposed"><h4>Proposed result</h4><p class="hint">${place.base === null ? "Changes from this task’s version." : "Changes from before either task."}</p>${proposed}</section>
  </div>
  ${place.sure ? "" : `<p class="hint">${place.count > 1 ? `These ${place.count} conflicts share one result. ` : ""}The comparison may include nearby lines because Foreman could not separate this result exactly.</p>`}
  <details class="adv"><summary>Before either change</summary>${place.base === null
    ? '<p class="hint">The saved conflict did not include the original version.</p>' : linesHtml(place.base.map(s => ({ t: " ", s })))}</details>`;
}

const stamped = new WeakMap();

export function syncMergeReview(host, task, api, mountDiff) {
  if (!host) return false;
  const key = JSON.stringify([task.id, task.merge_review]);
  if (stamped.get(host) === key) return true;
  if (stamped.has(host)) {
    const fresh = host.cloneNode(false);
    fresh.removeAttribute("data-approval-ready");
    host.replaceWith(fresh);
    host = fresh;
  }
  stamped.set(host, key);
  void mountMergeReview(host, { task, api, mountDiff });
  return true;
}

export async function mountMergeReview(host, { task, api, mountDiff }) {
  host.innerHTML = '<p class="hint" role="status">Loading the proposed merge…</p>';
  try {
    const data = await api(`/api/tasks/${encodeURIComponent(task.id)}/merge-diff`);
    const list = places(data.files);
    if (!list.length) throw new Error("There are no saved files to review.");
    const count = list.reduce((sum, place) => sum + place.count, 0);
    const source = [data.newer?.id, data.from].filter(Boolean).join(" · ");
    const landed = data.newer?.landed;
    const newer = (source ? esc(source) : "Task unknown") +
      (landed ? ` · Landed <time datetime="${esc(landed)}">${esc(new Date(landed).toLocaleString())}</time>` : " · Landing time unavailable");
    const checks = task.merge_review?.checks;
    const passed = checks?.passed.length ? `Passed checks include ${esc(checks.passed.join(", "))}.`
      : checks?.failed?.length ? "" : checks ? "No checks apply to these files." : "Check results are unavailable for this proposal.";
    let current = 0;
    const paint = () => {
      const place = list[current], file = place.file;
      host.toggleAttribute("data-approval-ready", current === list.length - 1);
      host.innerHTML = `<div class="card merge-wait">
        <strong>Waiting for your approval</strong>
        <p>${source ? esc(source) : "Newer work on main"} changed the same lines in ${count} ${count === 1 ? "place" : "places"} as this task. Nothing lands until you approve.</p>
      </div>
      <article class="mc-card">
        <h3 tabindex="-1">${current + 1} of ${list.length} · ${esc(file.name)}</h3>
        ${checks?.failed?.length ? `<div class="card merge-wait">
          <p role="alert">This resolution fails ${esc(checks.failed.map(check => check.name).join(", "))}. Approving it would land code that does not pass.</p>
          <details class="adv"><summary>See check failures</summary>
            ${checks.failed.map(check => `<h4>${esc(check.name)}</h4><pre>${esc(check.output)}</pre>`).join("")}
          </details>
        </div>` : ""}
        ${place.ours && place.base === null ? '<p class="hint">A plus marks a line that appears only in that version.</p>' : ""}
        ${comparison(place, task, newer)}
        <div><h4>Why this result</h4><p>${esc(reason(place))}</p>${passed ? `<p class="hint">${passed}</p>` : ""}</div>
        <details class="adv"><summary>See the whole file</summary>
          <h4>Proposed file</h4><pre><code>${esc(file.proposed)}</code></pre>
          <details class="adv" data-merge-clean><summary>Merged without conflict</summary><div></div></details>
          <details class="adv"><summary>Show the saved file before resolution</summary><pre><code>${esc(file.conflict.split("\n").filter(line => !markerLine.test(line)).join("\n"))}</code></pre></details>
        </details>
        ${list.length > 1 ? `<div class="actions">
          <button type="button" class="quiet" data-merge-step="-1" ${current === 0 ? "disabled" : ""}>Previous place</button>
          <button type="button" class="quiet" data-merge-step="1" ${current === list.length - 1 ? "disabled" : ""}>Next place</button>
        </div>${current < list.length - 1 ? '<p class="hint">Review the remaining places to approve the whole merge.</p>' : ""}` : ""}
      </article>`;
      const clean = host.querySelector("[data-merge-clean]");
      if (clean) clean.ontoggle = () => {
        if (!clean.open) return;
        clean.ontoggle = null;
        if (place.outside === file.proposed) clean.lastElementChild.innerHTML = '<p class="hint">Every other line merged on its own.</p>';
        else mountDiff(clean.lastElementChild, { name: file.name, before: place.outside, after: file.proposed });
      };
    };
    host.onclick = event => {
      const button = event.target.closest("[data-merge-step]");
      if (!button || button.disabled) return;
      const next = current + Number(button.dataset.mergeStep);
      if (next < 0 || next >= list.length) return;
      current = next;
      paint();
      host.querySelector("h3").focus();
    };
    paint();
  } catch (error) {
    host.innerHTML = `<p class="hint" role="alert">Could not load the merge review. ${esc(error.message)} Try again to prepare a fresh proposal, or resolve it yourself.</p>`;
  }
}
