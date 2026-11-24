export function featureSection() {
  return `<section class="card">
    <h2>Features</h2>
    <details class="adv">
      <summary>New feature</summary>
      <form id="feature-create" class="stack">
        <div><label for="feature-name">Feature name</label>
        <input id="feature-name" name="name" required maxlength="100" aria-describedby="feature-hint">
        <p class="hint" id="feature-hint">Create a branch from the project's base on the remote.</p></div>
        <div><button class="primary" type="submit">Create feature</button></div>
        <p class="hint" role="status" id="feature-message"></p>
      </form>
    </details>
    <div id="feature-list"></div>
  </section>`;
}

export function showFeatures(features, tasks, esc, patch) {
  const list = document.getElementById("feature-list");
  if (!list) return;
  patch(list, features.length ? `<ul class="rows">${features.map(feature => {
    const stories = tasks.filter(task => task.feature === feature.branch);
    const movable = tasks.filter(task => task.can_move_to_feature && task.feature !== feature.branch);
    return `
    <li data-key="${esc(feature.branch)}"><strong>${esc(feature.name)}</strong>
    <p class="hint">${esc(feature.branch)} · ${feature.state === "creating"
      ? "Creation pending. Submit the same name to retry."
      : feature.state !== "open" ? ({ abandoned: "Abandoned · Branch kept on the remote", finished: "Finished · Landed on the base", undone: "Undone on the base", finishing: "Finishing · Review and accept the feature", updating: "Merging newer base work and checking the result" })[feature.state] + (feature.ahead === undefined ? "" : ` · ${feature.ahead} ahead, ${feature.behind} behind the base`)
        : feature.ahead === undefined ? "Open · Branch comparison unavailable."
        : `Open · ${feature.ahead} ahead, ${feature.behind} behind the base`}</p>
    ${feature.task ? `<p><a href="/t/${esc(feature.task)}">${feature.state === "updating" ? "Open feature update" : "Open feature review"}</a></p>` : ""}
    ${feature.reason && feature.status === "stuck" ? `<p class="hint">${esc(feature.reason)} Open the linked task to continue.</p>` : ""}
    ${["open", "updating"].includes(feature.state) ? `<form class="stack" data-feature="${esc(feature.branch)}" data-feature-actions>
      <div class="actions"><button class="quiet" type="submit" value="try">Try the feature</button>${feature.state === "open" ? '<button class="quiet" type="submit" value="finish">Finish feature</button>' : ""}</div>
      <p class="hint">Try the complete branch, or check it and review the combined changes before landing.</p>
      ${(feature.state === "open" || feature.status === "stuck") ? '<details class="adv"><summary>Abandon this feature</summary><p class="hint">Closes unfinished stories and keeps the branch on the remote.</p><button class="quiet" type="submit" value="abandon">Abandon feature</button></details>' : ""}
      <p class="hint" role="status"></p>
    </form>` : ""}
    <details class="adv">
      <summary>Stories (${stories.length})</summary>
      ${stories.length ? `<ul class="rows">${stories.map(task => `<li><a href="/t/${esc(task.id)}">${esc(task.title)}</a> <span class="hint">${task.state === "done" && !task.kind ? (feature.state === "finished" ? "Landed on base" : feature.state === "undone" ? "Reverted on base" : "Done on feature") : esc(task.state.replaceAll("-", " "))}</span></li>`).join("")}</ul>` : '<p class="empty">No stories yet. Choose this feature when adding a task, or move a task here.</p>'}
      ${feature.state === "open" && movable.length ? `<form class="stack" data-feature="${esc(feature.branch)}">
        <label>Task to move <select name="task" required><option value="">Choose a task</option>${movable.map(task => `<option value="${esc(task.id)}">${esc(task.id)} · ${esc(task.title)}</option>`).join("")}</select></label>
        <p class="hint">Move a task that has no working copy. It will start and land on this branch.</p>
        <div><button type="submit" class="quiet">Move task</button></div>
        <p class="hint" role="status"></p>
      </form>` : ""}
    </details></li>`;
  }).join("")}</ul>`
    : '<p class="empty">No features yet. Choose New feature to create one.</p>');
}

export function bindFeatureForm(create, refresh, move, act) {
  document.getElementById("feature-list").addEventListener("submit", async event => {
    event.preventDefault();
    const form = event.target, status = form.querySelector('[role="status"]'), button = event.submitter;
    if (!button || !form.dataset.feature) return;
    button.disabled = true;
    try {
      if (form.hasAttribute("data-feature-actions")) await act(form.dataset.feature, button.value);
      else await move(form.elements.namedItem("task").value, form.dataset.feature);
      await refresh();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
  const form = document.getElementById("feature-create");
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const button = form.querySelector("button"), status = form.querySelector('[role="status"]');
    const { value } = form.elements.namedItem("name");
    button.disabled = true;
    status.textContent = "Creating the feature branch…";
    try {
      const { feature } = await create(value);
      form.reset();
      status.textContent = `Created ${feature.branch}.`;
    } catch (error) {
      status.textContent = error.message;
    } finally {
      await refresh();
      button.disabled = false;
    }
  });
}
