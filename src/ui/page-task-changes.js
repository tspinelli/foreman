// Task-specific presentation for the shared diff viewer.
import { clock, md } from "./view-helpers.js";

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

export function sinceAcceptedCard(task, esc) {
  const finished = task.state === "done" && task.landing?.docs_resolved?.length && task.since_accepted?.length;
  if (!finished && (task.state !== "ready" || !task.since_accepted)) return "";
  const files = task.since_accepted;
  return `<details class="adv card" id="since-accepted"${finished ? "" : " open"}><summary>${finished ? "How the documentation conflict was resolved" : "What changed since you accepted"}</summary>
    <p class="hint">${finished ? "Compare each file as you accepted it with the version that landed." : "After merging newer work, Foreman found differences in this task's changes. Review them below, then accept again if they look right or send the task back."}</p>
    ${files.length ? `<div class="stack">${files.map(({ file, notes, added, removed, resolved }, i) => `
      <details class="adv" data-key="${esc(task.reviewed_change?.id)}:${esc(file)}" ${i < 3 ? "open" : ""}>
        <summary class="prose"><code>${esc(file)}</code></summary>
        ${(notes ?? []).map(note => `<p class="hint prose">${esc(note)}</p>`).join("")}
        ${(finished && resolved) || added.length || removed.length ? `<div data-diff-host data-since-diff="${i}"></div>` : ""}
      </details>`).join("")}</div>` :
      '<p class="hint">Foreman found a difference it cannot show line by line. Review the whole change below before you accept.</p>'}
    </details>`;
}

export function mountSinceAccepted(root, task, mountDiff) {
  const card = root.querySelector("#since-accepted");
  if (!card) return;
  const openFiles = [];
  for (const slot of card.querySelectorAll("[data-since-diff]")) {
    const panel = slot.parentElement;
    const mount = () => {
      if (!card.open || !panel.open || slot.hasAttribute("data-mounted")) return;
      const { file, removed, added, resolved } = task.since_accepted[slot.dataset.sinceDiff];
      slot.setAttribute("data-mounted", "");
      const versions = (task.state === "done" && resolved) || { before: removed.join("\n"), after: added.join("\n") };
      mountDiff(slot, { name: file, ...versions });
    };
    panel.ontoggle = mount;
    openFiles.push(mount);
  }
  card.ontoggle = () => openFiles.forEach(mount => mount());
  card.ontoggle();
}

export function launchWaitingCard(waiting, esc) {
  if (!waiting?.length) return "";
  return `<section class="card stack"><h2>Stories that change app code, not installed yet</h2>
    <p class="hint">Installing is optional.</p>
    <ul class="rows">${waiting.map(story => `<li><a href="/t/${encodeURIComponent(story.id)}">${esc(story.title)}</a></li>`).join("")}</ul></section>`;
}

export function launchCheckCard(task, view, esc, project) {
  const gate = project?.release_launch_check === true ? task.gates?.find(g => g.key === "launch") : undefined;
  const detail = gate?.detail || "";
  const remainingDetail = detail.slice(220);
  const result = gate && ["passed", "skipped", "failed"].includes(gate.status)
    ? `<div class="${gate.status === "failed" ? "inline-error" : "hint"} prose">Release build launch check ${gate.status}.${md(detail.slice(0, 220) + (remainingDetail ? "…" : ""))}
      ${gate.status === "failed" && gate.log ? '<button type="button" class="quiet" data-tab="checks">See log in Checks</button>' : ""}</div>
      ${remainingDetail ? `<details class="more" id="launch-check-detail"><summary>Show the rest</summary><div class="prose">${md(remainingDetail)}</div></details>` : ""}` : "";
  const android = task.android_launch_check?.status === "crashed"
    ? `<p class="hint prose">The Android release app crashed. You can still accept this task. <button type="button" class="quiet" data-tab="checks">See Android crash in Checks</button></p>` : "";
  if (!view && gate?.status !== "failed" && !android) return "";
  const heading = `<section class="card stack"><h2>${view ? "Optional: release build on your device" : "Release build launch check"}</h2>`;
  if (!view) return `${heading}${result}${android}</section>`;
  const { target, files } = task.launch_check;
  const device = project?.try?.some(t => t.name === target && t.full?.includes("{device}"));
  const installedOn = view.installed_on?.join(", ") || target;
  const choose = view.targets.length ? `<div class="form"><label for="launch-target">Release build target</label>
    <p class="hint" id="launch-target-help">Choose the Try it target that installs a release build. Foreman remembers the first choice for this project. You can change it in Project settings.</p>
    <select id="launch-target" aria-describedby="launch-target-help">${view.targets.map(name => `<option value="${esc(name)}">${esc(name)}</option>`).join("")}</select>
    <div class="actions"><button type="button" id="launch-check-action" class="primary">Use this as the release build</button></div></div>`
    : '<p class="empty">No device or simulator targets are available. Check the Try it targets in Project settings.</p>';
  return `${heading}
    ${result}${android}
    <p class="hint">This task changes app code. You can install a release build on your device first${device ? ": under Connected devices, tick your phone and press Install on selected devices." : "."}</p>
    <details class="adv" id="launch-check-files"><summary>Changed app files</summary><ul class="rows">${files.map(file => `<li><span class="sub"><code>${esc(file)}</code></span></li>`).join("")}</ul></details>
    ${view.other_installs?.map(install => `<p class="hint">The last install on ${esc(install.device)} was from <a href="/t/${encodeURIComponent(install.task)}">${esc(install.title)}</a>.</p>`).join("") || ""}
    ${view.outdated ? '<p class="hint">The last install from this page was older code. Install again.</p>' : ""}
    ${view.confirmed ? `<p class="hint">Installed${installedOn ? " on " + esc(installedOn) : ""}${view.installed_at ? " at " + esc(clock(view.installed_at)) : ""}, confirmed.</p>`
      : view.installed ? `<p class="hint">Open the installed app and wait for it to get past the splash screen before confirming.</p>
      <div class="actions"><button type="button" class="quiet" id="launch-check-action">Release build opened past the splash screen</button></div>`
      : device ? `<p class="hint">When it shows installed, open the app. The confirm button then appears on this card.</p>
        <a href="#try-devices">Go to Connected devices</a>`
      : target ? `<p class="hint">In <a href="#try-it">Try it</a>, start the build in the <strong>${esc(target)}</strong> row. Foreman will do a full release build and install.</p>
        ${view.unknown ? `<p class="hint">Foreman could not verify the install, so the confirmation button is hidden.
          Foreman may be unable to find the app’s bundle identifier, find a matching simulator, or read the installed app.
          Check the bundle identifier and use the simulator’s exact name as the Try it target name or pass it with <code>--device &quot;Simulator name&quot;</code>. You can also use a connected device.</p>`
          : '<p class="hint">The launch confirmation appears after Foreman verifies the install.</p>'}` : choose}
    <p id="launch-check-error" class="hint inline-error" role="alert" hidden></p></section>`;
}

export function acceptRows(t, actionsHtml, { finishStop, mayBeFixed, move }) {
  return {
    get stopped() {
      return finishStop ? actionsHtml(t, { singlePrimary: true, label: action => action.key === "retry" && /^The checks failed/.test(t.needs_you_reason) && !t.needs_you_reason.includes("Choose Try again") ? "Run checks again" : action.label }) : "";
    },
    rail(task, options) { return actionsHtml(task, { ...options, move }); },
    get changes() { return actionsHtml(t, { stagePart: "main", mayBeFixed, label: changeActionLabel, move }); },
  };
}
