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
        <p class="hint">Move a task before it lands. If it has started, this feature must already contain its starting commit.</p>
        <div><button type="submit" class="quiet">Move task</button></div>
        <p class="hint" role="status"></p>
      </form>` : ""}
    </details></li>`;
  }).join("")}</ul>`
    : '<p class="empty">No features yet. Choose New feature to create one.</p>');
  const feature = document.getElementById("c-feature"), selectedFeature = feature.value;
  patch(feature, '<option value="">Project base</option>' + features.filter(item => ["open", "updating"].includes(item.state)).map(item => `<option value="${esc(item.branch)}">${esc(item.name)}</option>`).join(""));
  if ([...feature.options].some(option => option.value === selectedFeature)) feature.value = selectedFeature;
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

export function bindProjectFeatures(p, api, go, refresh) {
  bindFeatureForm(name => api(`/api/projects/${encodeURIComponent(p)}/features`, { method: "POST", body: { name } }), refresh,
    (id, feature) => api(`/api/tasks/${encodeURIComponent(id)}`, { method: "PUT", body: { feature } }),
    async (branch, action) => {
      const { task } = await api(`/api/projects/${encodeURIComponent(p)}/features/${action}`, { method: "POST", body: { branch } });
      if (task) go(`/t/${encodeURIComponent(task.id)}`);
    });
}

export function taskBranchFields(feature) {
  const from = document.getElementById("c-from");
  return { feature: feature.value || undefined, ...(from.value && !feature.value ? { from_branch: from.value } : {}) };
}

export function resetTaskBranches(feature) {
  feature.value = ""; document.getElementById("c-from").value = "";
}

export function featureAwareReleaseCount(tasks, features) {
  return tasks.filter((t) => !t.kind && !t.feature_work && (!t.feature || features.some(f => f.branch === t.feature && f.state === "finished")) && t.state === "done" && !t.build && !t.undone && !t.reverts).length;
}

export function featureFinishHint(t, md) {
  if (t.feature_work?.action !== "finish" || t.state !== "ready") return "";
  return `<details class="adv"><summary>Stories in this feature</summary><div class="prose">${md(t.request)}</div></details><p class="hint">Open Changes to review the complete feature diff before you accept.</p>`;
}

export function taskFeatureName({ task, task_features = [] }) {
  return task.feature && (task_features.find(feature => feature.branch === task.feature)?.name || task.feature);
}

export function taskFeatureStatus(task, move, esc) {
  const message = move && move.id === task.id && move.branch === (task.feature || "") ? `Moved to ${esc(move.name)}` : "";
  return `<p class="hint" role="status">${message}</p>`;
}

export function taskFeatureControls({ task, task_features = [], can_move_to_feature }, esc) {
  const destinations = task_features.filter(feature => feature.open && feature.branch !== task.feature);
  if (task.feature) destinations.unshift({ name: "Project base", branch: "" });
  if (!can_move_to_feature || !destinations.length) return "";
  return `<details class="adv card" id="task-feature">
    <summary>${task.feature ? "Move to another feature" : "Add to a feature"}</summary>
    <form class="stack" id="task-feature-move">
      <div><label for="task-feature-destination">Destination branch</label>
      <select id="task-feature-destination" name="feature" aria-describedby="task-feature-hint">
        ${destinations.map(({ name, branch }) => `<option value="${esc(branch)}">${esc(name)}</option>`).join("")}
      </select>
      <p class="hint" id="task-feature-hint">Choose where this task will land. The destination must already contain the task’s starting commit if work has begun.</p></div>
      <div><button class="quiet" type="submit">Move task</button></div>
      <p class="inline-error" role="alert"></p>
    </form>
  </details>`;
}

export function bindTaskFeature(root, bind, api, id, refresh) {
  bind(root.querySelector("#task-feature-move"), "submit", async event => {
    event.preventDefault();
    const form = event.currentTarget, button = event.submitter;
    if (!button || button.disabled) return;
    button.disabled = true;
    try {
      const destination = form.elements.namedItem("feature").selectedOptions[0];
      const { value: branch, label: name } = destination;
      await api(`/api/tasks/${encodeURIComponent(id)}`, { method: "PUT", body: { feature: branch } });
      await refresh({ id, branch, name });
    } catch (error) {
      form.querySelector('[role="alert"]').textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
}

export function featureReleaseSection(data, { busy, checking, checks }, failed, warned, esc) {
  const fs = data.feature_state, features = data.features || [], s = data.state;
  return features.length || fs ? `<details class="adv"><summary>Feature builds</summary>
    ${fs ? `<p role="status">${esc(fs.result || "Cutting a build from " + fs.feature + " (" + fs.branch + ").")}</p>${fs.running ? '<button data-release-stop>Stop feature build</button>' : ""}${fs.output ? `<details class="adv"><summary>Build output</summary><pre class="log">${esc(fs.output)}</pre></details>` : ""}` : ""}
    ${features.length ? `<form id="feature-release" class="stack">
      <label>Feature branch <select name="branch" required><option value="">Choose a feature</option>${features.map(f => `<option value="${esc(f.branch)}">${esc(f.name)}</option>`).join("")}</select></label>
      <label>Notes for testers <textarea id="feature-release-notes" data-keep="feature-release-notes" rows="3"></textarea></label>
      <p class="hint">Runs the release command on the chosen branch. The base release list and Jira tickets stay as they are.</p>
      <div><button type="submit" ${busy || checking || !checks || failed || fs?.running || s?.running || data.made?.running ? "disabled" : ""}>${warned ? "Cut feature build anyway" : "Cut feature build"}</button></div></form>` : '<p class="empty">Create a feature on the project page to cut another feature build.</p>'}</details>` : "";
}

export function bindFeatureRelease(el, bind, cut) {
  bind(el.querySelector("#feature-release"), "submit", event => {
    event.preventDefault();
    void cut(event.currentTarget.elements.namedItem("branch").value);
  });
}

export function taskBranchOptions() {
  return `<details class="adv" id="c-options">
            <summary>Starts after, branch and links</summary>
            <p class="hint">Optional. Wait for other tasks, copy work from a branch, or add websites the agent should look at.</p>
            <div><label id="c-after-label">Starts after</label>
              <details class="multi" id="c-after">
                <summary aria-labelledby="c-after-label c-after-sum" aria-describedby="c-after-hint"><span id="c-after-sum">None</span></summary>
                <div class="multi-list" id="c-after-list" role="group" aria-labelledby="c-after-label"><p class="empty">Loading…</p></div>
              </details>
              <p class="hint" id="c-after-hint">This task waits until the chosen tasks land.</p></div>
            <div><label for="c-feature">Feature</label>
              <select id="c-feature" aria-describedby="c-feature-hint"><option value="">Project base</option></select>
              <p class="hint" id="c-feature-hint">Choose a feature to start and land this task on its branch.</p></div>
            <div><label for="c-from">Start from the work on a branch</label>
              <select id="c-from" aria-describedby="c-from-hint" disabled><option value="">None</option></select>
              <p class="hint" id="c-from-hint">Foreman copies that branch's commits into this task before the agent starts. If they clash, or the branch has merge commits, the task stops and says why.</p>
              <p class="empty" id="c-from-empty" hidden>No other branches in this project.</p></div>
            <div><label for="c-links">Links</label><textarea id="c-links" rows="2"></textarea><p class="hint">One website link or task ID per line, up to 20.</p></div>
          </details>`;
}

export function releaseFields(anyway, feature) {
  return { anyway, feature, notes: document.getElementById(feature ? "feature-release-notes" : "rel-notes")?.value || "" };
}
