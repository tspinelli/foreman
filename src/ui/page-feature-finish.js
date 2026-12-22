import { confirmAction } from "./confirm-dialog.js";
import { api, esc } from "./view-helpers.js";
import { landingPriorityControl } from "./page-task-changes.js";
import { compactStageRail, duration } from "./stage-rail.js";

const taskLink = id => "/t/" + encodeURIComponent(id);
const projectLink = id => "/p/" + encodeURIComponent(id);
const pendingFinishes = new Map();
const finishKey = (project, review, task) => task?.id ?? project + "/" + review.branch;

/** @param {object} review
 * @param {{project: string, projectName: string, dot: string, task?: object, nextBuild?: string, stoppedActions?: string}} options */
export function featureFinishHtml(review, { project, projectName, dot, task, nextBuild, stoppedActions = "" }) {
  const { name, stories, base, current, featureMoved, size } = review;
  const counted = stories.filter(story => story.kind !== "research" && story.state !== "cancelled");
  const excluded = stories.length - counted.length;
  const accepted = counted.filter(story => story.accepted).length;
  const pending = stories.find(story => !story.accepted && !["done", "cancelled"].includes(story.state));
  const work = task?.feature_work;
  const checks = work?.checks;
  const passed = checks?.filter(check => check.passed).length;
  const done = task?.state === "done", undone = task?.undone;
  const stopped = task?.state === "stuck" || review.syncState === "stuck";
  const running = task?.state === "landing" || review.syncState === "landing";
  const eligible = accepted > 0 && !pending;
  const ready = task?.state === "ready" && eligible && current !== false && !featureMoved && Boolean(work?.reviewed_base);
  const cancelled = task?.state === "cancelled";
  const closed = review.state !== "open" || cancelled;
  const reason = done || cancelled ? "" : stopped ? task?.needs_you_reason || review.syncReason || "The feature checks stopped."
    : closed ? "This feature is closed. Open the project to choose another feature."
    : pending ? pending.title + " still needs to be accepted or closed."
    : !accepted ? "Accept a story before checking the whole feature."
    : featureMoved ? "The feature branch changed. Cancel this review and open Finish feature again."
    : current === false && !running ? `The base, ${base}, moved. Update the feature and run the checks again.`
    : task?.state === "ready" && !work?.reviewed_base ? "Check the combined result before landing."
    : "";
  const landing = task?.state === "landing" && work?.reviewed_base && !task.landing?.checks_pending;
  const heading = done ? undone ? name + " was undone" : `${name} landed as one commit on ${base || "the base"}`
    : ready ? name + " is ready to land as one commit"
    : landing ? "Foreman is landing " + name : running ? "Preparing " + name + " to land" : "Finish " + name;
  const stages = [
    ["Stories", eligible || done ? "done" : "waiting on you"],
    ["Update", done || current === true ? "done" : current === false ? "waiting on you" : "not started"],
    ["Checks", stopped ? "stuck" : running && !landing ? "in progress" : work?.reviewed_base || done ? "done" : "not started"],
    ["Review", done ? "done" : ready ? "waiting on you" : "not started"],
    ["Land", done ? "done" : landing ? "in progress" : "not started"],
  ].map(([name, state]) => ({ name, state }));
  const checkedAt = work?.checked_at && new Date(work.checked_at).toLocaleString();
  const checkSummary = checks?.length ? `${passed} of ${checks.length} checks passed${checkedAt ? " on " + checkedAt : ""}`
    : checks ? "No checks were configured for the combined result" : work?.reviewed_base ? "Combined checks passed" : "Combined checks pending";
  const saved = work?.commit_message, oversized = saved?.length > 4000;
  const suggestion = work?.suggested_message;
  const fallback = `${name}: One commit for the ${name} feature with ${accepted} accepted ${accepted === 1 ? "story" : "stories"}. The separate story commits stay on ${review.branch}.`;
  const message = (!oversized && saved) || (suggestion?.length <= 600 && suggestion) || fallback.slice(0, 4000);
  const hint = !oversized && saved ? "Your saved message. Edit it as you like." : message === suggestion
    ? "Suggested from the accepted stories. Edit it as you like." : "No suggestion was ready, so the box starts with a short message. Edit it as you like.";
  const back = projectLink(project);
  const progress = pendingFinishes.get(finishKey(project, review, task))?.message;
  let action = "";
  if (ready) action = `<button class="primary" type="submit" value="land">Land on ${esc(base)}</button>`;
  else if (task?.state === "ready") {
    action = featureMoved ? '<button class="quiet board-failed" type="button" data-feature-cancel>Cancel review</button>'
      : eligible ? '<button class="primary" type="submit" value="recheck">Update and check again</button>'
      : pending ? '<button class="primary" type="submit" value="story">Open story</button>' : "";
  } else if (!task && !closed) {
    if (review.sync) action = '<button class="primary" type="submit" value="sync">Open feature update</button>';
    else if (eligible) action = `<button class="primary" type="submit" value="finish">${current === false ? "Update and check feature" : "Check the whole feature"}</button>`;
    else if (pending) action = '<button class="primary" type="submit" value="story">Open story</button>';
    else action = '<button class="primary" type="submit" value="project">Open project</button>';
  }
  return `<section class="card stack feature-finish">
    <p class="meta-line"><span>${dot} <a href="${back}">${esc(projectName)}</a></span>
      ${review.age ? `<span class="hint">Kept apart for ${esc(duration(Math.max(0, Date.now() - Date.parse(review.age))))}</span>` : ""}</p>
    <h1>${esc(heading)}</h1>
    ${compactStageRail(stages, esc)}
    <p>${accepted} of ${counted.length} stories accepted. ${esc(checkSummary)}.${current === true && !done ? ` Up to date with ${esc(base)}.` : ""}</p>
    ${excluded ? `<p class="hint">${excluded} research reports and cancelled tasks are not counted.</p>` : ""}
    ${task?.state === "landing" && !landing ? `<p role="status">Nothing to do. Foreman is checking the combined result and will then ask you to land it on ${esc(base)}.</p>` : ""}
    ${reason ? `<p class="${stopped ? "stage-failure" : "stage-decision"}" role="status">${esc(reason)}</p>` : ""}
    <form id="feature-finish-form" class="stack">
      ${ready ? `<p>${esc(name)} lands as ONE commit on ${esc(base)}. The separate story commits stay on the feature branch.</p>` : ""}
      ${task?.state === "ready" && eligible && !featureMoved ? `<label for="feature-message">Message for the one commit</label>
        <textarea id="feature-message" name="message" data-keep="feature-message" aria-describedby="feature-message-hint feature-message-count" rows="4">${esc(message)}</textarea>
        <p class="hint" id="feature-message-hint">${hint}</p><p class="hint" id="feature-message-count">${message.length} of 4000 characters</p>` : ""}
      <div class="actions">${action}${ready ? landingPriorityControl(task) : ""}
        ${!task && !closed ? '<button class="quiet" type="submit" value="try">Try the whole feature</button>'
          : ["ready", "stuck"].includes(task?.state) ? '<button class="quiet" type="button" data-feature-try>Try the whole feature</button>' : ""}
        ${done || cancelled ? "" : `<a href="${back}">Not yet</a><span class="hint">Return to the project.${running && !landing ? " The checks keep running." : ""}</span>`}
        ${task?.state === "ready" && !featureMoved ? '<button class="quiet board-failed" type="button" data-feature-cancel>Cancel review</button>' : ""}
      </div>
      <p class="hint" role="status"${progress ? "" : " hidden"}>${esc(progress)}</p>
      <p class="inline-error" role="alert"></p>
    </form>
    ${stoppedActions}
  </section>
  <dl class="grid project-summaries feature-figures">
    <div class="card project-summary"><dt>Stories accepted</dt><dd>${accepted} of ${counted.length}</dd></div>
    <div class="card project-summary"><dt>Size</dt><dd>${size ? `${size.files} files, +${size.added} lines, −${size.removed} lines` : "Size unavailable"}</dd></div>
    <div class="card project-summary"><dt>Checks on the whole</dt><dd>${checks?.length ? `${passed} of ${checks.length}` : esc(checkSummary)}
      ${checks?.length ? `<details class="adv"><summary>Check names and results</summary><ul class="rows">${checks.map(check => `<li>${esc(check.name)}: ${check.passed ? "Passed" : "Failed"}</li>`).join("")}</ul></details>` : ""}</dd></div>
    <div class="card project-summary"><dt>Build</dt><dd>${review.build ? `Build ${esc(review.build)}` : nextBuild ? `Expected in build ${esc(nextBuild)}` : "No build number assigned"}</dd></div>
  </dl>
  <details class="adv card" open id="feature-stories"><summary>What is in it</summary>
    ${stories.length ? `<ul class="rows">${stories.map(story => `<li><a href="${taskLink(story.id)}">${esc(story.id)} ${esc(story.title)}</a> <span class="hint">${story.accepted ? "Accepted" : esc(story.state.replaceAll("-", " "))}</span></li>`).join("")}</ul>`
      : '<p class="empty">No stories yet. Add a story from the project page.</p>'}
    ${task ? '<button class="quiet" type="button" data-tab="changes">View combined changes</button>' : '<p class="hint">The combined changes appear after Foreman prepares the feature review.</p>'}
  </details>
  ${oversized || (saved && task.state !== "ready") ? `<details class="adv card" id="feature-commit"><summary>${oversized ? "Saved message, " + saved.length + " characters" : "Commit message"}</summary>
    ${oversized ? '<p class="hint">The saved message is longer than 4,000 characters, so the box starts with a shorter one. Copy from the saved message if you want parts of it.</p>' : ""}
    <p class="stage-stop-detail">${esc(saved)}</p></details>` : ""}
  <details class="adv card"><summary>If it goes wrong</summary>
    <p>Undo the feature reverses all its changes together. Foreman keeps the feature branch on the remote for at least 30 days.</p>
    ${done && !undone ? '<button class="quiet" type="button" data-feature-undo>Show Undo the feature</button>' : ""}
  </details>`;
}

export function bindFeatureFinish(root, { project, review, task, go, refresh }) {
  const form = root.querySelector("#feature-finish-form");
  if (!form) return;
  const key = finishKey(project, review, task);
  const status = form.querySelector('[role="status"]');
  const alert = form.querySelector('[role="alert"]');
  const cancel = root.querySelector("[data-feature-cancel]");
  // A live repaint can replace the form before the request settles.
  const showPending = (pending, button) => {
    Object.assign(pending, { status, alert, button });
    if (button) button.disabled = true;
    status.hidden = false;
    status.textContent = pending.message;
  };
  const active = pendingFinishes.get(key);
  if (active) showPending(active, active.action === "cancel" ? cancel : form.querySelector(`button[value="${active.action}"]`));
  const field = root.querySelector("#feature-message"), counter = root.querySelector("#feature-message-count");
  const tooLong = length => `The message is too long (${length} of 4000 characters).`;
  if (field && counter) {
    const count = () => {
      const n = field.value.length;
      counter.textContent = n > 4000 ? tooLong(n) : n + " of 4000 characters";
    };
    field.oninput = () => { count(); alert.textContent = ""; };
    count();
  }
  const waiting = () => {
    const pending = pendingFinishes.get(key);
    if (!pending) return false;
    pending.status.textContent = pending.message = pending.progress + " Wait for it to finish, then try again.";
    return true;
  };
  const submit = async (action, button) => {
    if (waiting()) return;
    const story = review.stories.find(item => !item.accepted && !["done", "cancelled"].includes(item.state));
    if (action === "story" && story) return go(taskLink(story.id));
    if (action === "sync") return go(taskLink(review.sync));
    if (action === "project") return go(projectLink(project));
    const progress = ({ cancel: "Cancelling the review…", land: "Starting to land…", recheck: "Queuing checks…", try: "Preparing Try it…", finish: "Starting the review…" })[action] || "Starting…";
    const pending = { action, progress, message: progress, status, alert, button };
    pendingFinishes.set(key, pending);
    alert.textContent = "";
    showPending(pending, button);
    try {
      if (task) {
        const message = root.querySelector("#feature-message")?.value;
        if ((action === "land" || action === "recheck") && message?.length > 4000) {
          root.querySelector("#feature-message")?.focus();
          throw new Error(tooLong(message.length));
        }
        if (action === "land" && !message?.trim()) {
          root.querySelector("#feature-message")?.focus();
          throw new Error("Enter a commit message before landing.");
        }
        await api(`/api/tasks/${encodeURIComponent(task.id)}/actions/${action === "cancel" ? "cancel" : "accept"}`, {
          method: "POST", action: { control: button, managed: true }, body: action === "recheck" ? { feature_recheck: true, feature_message: message?.trim() ? message : undefined }
            : action === "land" ? { feature_message: message, land_first: form.elements.namedItem("land_first").checked } : {},
        });
        await refresh();
      } else {
        const { task: next } = await api(`/api/projects/${encodeURIComponent(project)}/features/${action}`, { method: "POST", action: { control: button, managed: true }, body: { branch: review.branch } });
        go(taskLink(next.id) + (action === "try" ? "#try-it" : ""));
      }
    } catch (error) { pending.alert.textContent = error.message; }
    finally {
      pendingFinishes.delete(key);
      pending.status.hidden = true;
      if (pending.button) pending.button.disabled = false;
    }
  };
  form.onsubmit = event => {
    event.preventDefault();
    if (event.submitter) void submit(event.submitter.value, event.submitter);
  };
  if (cancel) cancel.onclick = async () => {
    if (waiting()) return;
    if (await confirmAction({ action: "Cancel this review", message: "Foreman removes this review's working copy, which cannot be undone." }, cancel)) void submit("cancel", cancel);
  };
  const focus = (selector, target) => {
    const button = root.querySelector(selector);
    if (button) button.onclick = () => {
      const element = document.querySelector(target);
      if (!element) return;
      if (element.matches("details")) element.open = true;
      element.scrollIntoView();
      (element.querySelector("summary") || element.querySelector("button, a"))?.focus();
    };
  };
  focus("[data-feature-try]", "#feature-try-panel");
  focus("[data-feature-undo]", "#undo-host details");
}

export const featureFinish = {
  async load({ p }) {
    this.p = p;
    const branch = new URLSearchParams(location.search).get("branch") || "";
    const ui = await import("./app.js");
    if (ui.current !== this) return;
    const { go, pdot, projectName, view } = ui;
    view.innerHTML = '<p class="empty" role="status">Loading the feature…</p>';
    const request = this.request = api(`/api/projects/${encodeURIComponent(p)}/features/review?branch=${encodeURIComponent(branch)}`);
    const { review, next_build: nextBuild } = await request;
    if (ui.current !== this || request !== this.request) return;
    if (review.finish) return go(taskLink(review.finish));
    view.innerHTML = `<div class="stack">${featureFinishHtml(review, { project: p, projectName: projectName(p), dot: pdot(p), nextBuild })}</div>`;
    bindFeatureFinish(view, { project: p, review, go });
  },
};
