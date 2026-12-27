export function featureSection() {
  return `<details class="adv">
      <summary>New feature</summary>
      <form id="feature-create" class="stack">
        <div><label for="feature-name">Feature name</label>
        <input id="feature-name" name="name" required maxlength="100" aria-describedby="feature-hint">
        <p class="hint" id="feature-hint">Create a branch from the project's base on the remote.</p></div>
        <div><button class="quiet" type="submit">Create feature</button></div>
        <p class="hint" role="status" id="feature-message"></p>
      </form>
    </details>`;
}

export function showFeatures(features, tasks, esc, patch, progress, earlierStories = [], project) {
  const list = document.getElementById("feature-list");
  if (!list) return;
  const card = feature => {
    const stories = [...tasks, ...earlierStories].filter(task => task.feature === feature.branch && !task.feature_work && !task.declined);
    const movable = tasks.filter(task => task.can_move_to_feature && task.feature !== feature.branch);
    return `
    <section class="card project-summary" data-key="${esc(feature.branch)}"><h2>${esc(feature.name)}</h2>
    ${progress(stories)}
    <details class="adv"><summary>Branch status</summary><p class="hint">${esc(feature.branch)}. ${feature.state === "creating"
      ? "Creation pending. Submit the same name to retry."
      : feature.state !== "open" ? ({ abandoned: "Abandoned. Branch kept on the remote", finished: "Finished. Landed on the base", undone: "Undone on the base", finishing: "Finishing. Review and accept the feature", updating: "Merging newer base work and checking the result" })[feature.state] + (feature.ahead === undefined ? "" : `. ${feature.ahead} ahead, ${feature.behind} behind the base`)
        : feature.ahead === undefined ? "Open. Branch comparison unavailable."
        : `Open. ${feature.ahead} ahead, ${feature.behind} behind the base`}</p>
    ${feature.reason && feature.status === "stuck" ? `<p class="board-failed">${esc(feature.reason)} Open the linked task to continue.</p>` : ""}</details>
    <details class="adv">
      <summary>Stories (${stories.length})</summary>
      ${stories.length ? `<ul class="rows">${stories.map(task => `<li><a href="/t/${esc(task.id)}">${esc(task.title)}</a> <span class="hint">${task.state === "done" && !task.kind ? (feature.state === "finished" ? "Landed on base" : feature.state === "undone" ? "Reverted on base" : "Done on feature") : esc(task.state.replaceAll("-", " "))}</span></li>`).join("")}</ul>` : '<p class="empty">No stories yet. Choose this feature when adding a task, or move a task here.</p>'}
      ${feature.state === "open" && movable.length ? `<form class="stack" data-feature="${esc(feature.branch)}">
        <label>Task to move <select name="task" required><option value="">Choose a task</option>${movable.map(task => `<option value="${esc(task.id)}">${esc(task.id)} ${esc(task.title)}</option>`).join("")}</select></label>
        <p class="hint">Move a task before it lands. If it has started, this feature must already contain its starting commit.</p>
        <div><button type="submit" class="quiet">Move task</button></div>
        <p class="hint" role="status"></p>
      </form>` : ""}
    </details>
    ${feature.task ? `<a class="btn ${feature.state === "finishing" ? "board-primary" : "quiet"}" href="/t/${esc(feature.task)}">${feature.state === "updating" ? "Open feature update" : "Open feature review"}</a>` : ""}
    ${["open", "updating"].includes(feature.state) ? `<form class="stack" data-feature="${esc(feature.branch)}" data-feature-actions>
      ${(feature.state === "open" || feature.status === "stuck") ? '<details class="adv"><summary>Abandon this feature</summary><p class="hint">Closes unfinished stories and keeps the branch on the remote.</p><button class="quiet danger" type="submit" value="abandon">Abandon feature</button></details>' : ""}
      <p class="hint">Try the stories together before you finish or release the feature.</p>
      <p class="hint" role="status"></p>
      <div class="actions compact">${feature.state === "open" ? `
        <a class="btn quiet" href="/p/${encodeURIComponent(project)}/finish?branch=${encodeURIComponent(feature.branch)}">Finish feature</a>
        <a class="btn quiet" href="/p/${encodeURIComponent(project)}/release?feature=${encodeURIComponent(feature.branch)}">Release this feature</a>` : ""}
        <button class="primary" type="submit" value="try">Try the feature</button></div>
    </form>` : ""}</section>`;
  };
  const active = features.filter(feature => ["open", "updating", "finishing"].includes(feature.state));
  const other = features.filter(feature => !active.includes(feature));
  patch(list, active.map(card).join("") + (other.length ? `<details class="adv project-feature-history" data-key="feature-history"><summary>Other features</summary><div class="grid project-summaries">${other.map(card).join("")}</div></details>` : ""));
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

function baseTryMessage({ branch, remote, copy }, esc) {
  if (remote === undefined) return "Checking for newer commits…";
  if (!remote) return "Remote could not be reached. Try again.";
  if (!copy?.moved) return "&nbsp;";
  const branchName = esc(branch.charAt(0).toUpperCase() + branch.slice(1));
  const count = copy?.newer;
  return `${branchName} has ${count == null ? "" : esc(count) + " "}newer commit${count === 1 ? "" : "s"} since this copy was made.`;
}

const baseTryChecks = new Map();

export function baseTrySection(state, esc, primary = false) {
  if (!state.targets.length) return `<div class="project-summary"><p class="empty">No targets are set up. <a href="/p/${esc(state.project)}/settings">Add a Try it command in Project settings</a>.</p></div>`;
  const { branch, copy } = state;
  const space = baseTryMessage({ branch, remote: !!copy, copy: { moved: true, newer: "000000" } }, esc);
  const button = `<button class="${primary ? "primary" : "quiet"}" type="button" data-base-try>${copy?.moved ? "Refresh the copy" : `Try ${esc(branch)} as it is now`}</button>`;
  return `<section class="card project-summary">
    ${primary ? "<h2>Try the base branch</h2>" : button}
    <p class="hint">Fetch the branch and open Try it in a separate copy.</p>
    ${copy ? `<p>${copy.running ? "The copy is running. " : ""}<a href="/t/${esc(copy.id)}#try-it">Open the Try it copy</a></p>` : ""}
    <p class="hint base-try-note" data-space="${space}"><span data-base-message aria-live="polite">${baseTryMessage(state, esc)}</span></p>
    <p class="hint" role="status"></p>
    ${primary ? button : ""}
  </section>`;
}

export async function bindBaseTry(host, p, api, go, esc, primary, patch) {
  try {
    const state = await api(`/api/projects/${encodeURIComponent(p)}/base-try?local=1`);
    if (!host.isConnected) return;
    host.innerHTML = baseTrySection({ ...state, project: p }, esc, primary);
    const button = host.querySelector("[data-base-try]"), status = host.querySelector('[role="status"]');
    if (!button) return;
    button.onclick = async () => {
      button.disabled = true;
      const action = { control: button, managed: true };
      const prepare = commit => api(`/api/projects/${encodeURIComponent(p)}/base-try`, { method: "POST", action, body: { step: "prepare", commit } });
      status.textContent = `Fetching ${state.branch} from the remote…`;
      try {
        const { commit } = await api(`/api/projects/${encodeURIComponent(p)}/base-try`, { method: "POST", action, body: { step: "fetch" } });
        if (!host.isConnected) return;
        status.textContent = "Preparing the copy…";
        const { task } = await prepare(commit).catch(error => {
          if (!host.isConnected || error.status !== 409 || !error.commit) throw error;
          status.textContent = `${state.branch} changed while fetching. Preparing the latest copy.`;
          return prepare(error.commit);
        });
        if (host.isConnected) go(`/t/${encodeURIComponent(task.id)}#try-it`);
      } catch (error) {
        status.textContent = error.commit
          ? `${state.branch} changed again. Press the button to fetch it again.` : error.message;
      } finally {
        button.disabled = false;
      }
    };
    const key = JSON.stringify([state.branch, state.copy?.id, state.copy?.commit]);
    let check = baseTryChecks.get(p);
    if (check?.key !== key || check.until <= Date.now()) {
      check = { key, until: Infinity };
      check.answer = api(`/api/projects/${encodeURIComponent(p)}/base-try`).catch(() => ({ remote: false })).then(answer => {
        check.until = Date.now() + 60000;
        return answer;
      });
      baseTryChecks.set(p, check);
    }
    void check.answer.then(answer => {
      if (!host.isConnected || baseTryChecks.get(p) !== check) return;
      const moved = answer.copy?.id === state.copy?.id && answer.copy?.commit === state.copy?.commit && answer.copy?.moved;
      patch(host.querySelector("[data-base-message]"), baseTryMessage({ ...state, remote: !!answer.remote, copy: moved && answer.copy }, esc));
      if (moved) {
        button.style.minHeight = `${button.getBoundingClientRect().height}px`;
        patch(button, "Refresh the copy");
      }
    });
  } catch (error) {
    host.innerHTML = `<p class="hint project-summary" role="status">${esc(error.message)} Reload the page to check the branch again.</p>`;
  }
}

export function taskBranchFields(feature) {
  const from = document.getElementById("c-from");
  return { feature: feature.value || undefined, ...(from.value && !feature.value ? { from_branch: from.value } : {}) };
}

export function resetTaskBranches(feature) {
  feature.value = ""; document.getElementById("c-from").value = "";
}

export function taskFeatureName({ task, task_features = [] }) {
  return task.feature && (task_features.find(feature => feature.branch === task.feature)?.name || task.feature);
}

export function taskFeatureStatus(task, move, esc) {
  const message = move?.state === "done" && move.id === task.id && move.branch === (task.feature || "") ? `Moved to ${esc(move.name)}` : "";
  return `<p class="hint" role="status">${message}</p>`;
}

export function acceptMoveNote(task, move) {
  if (move?.state === "pending") return "Wait for the move to finish.";
  if (move?.state === "refused" || move?.state === "retry") return `Accept and land sends this task to ${task.feature || "the project base"}.`;
  return "";
}

/** @param {{task: {id: string, feature?: string}, can_move_to_feature: boolean, task_features?: {name: string, branch: string, open: boolean}[]}} data
 * @param {(text: string) => string} esc
 * @param {any} [move] */
export function taskFeatureControls({ task, task_features = [], can_move_to_feature }, esc, move) {
  const destinations = task_features.filter(feature => feature.open && feature.branch !== task.feature);
  if (task.feature) destinations.unshift({ name: "Project base", branch: "" });
  if (!can_move_to_feature || !destinations.length) return "";
  const active = move && move.state !== "done";
  const pending = move?.state === "pending", disabled = pending || move?.fixing ? "disabled" : "";
  const fix = active && move.fix;
  return `<details class="adv card" id="task-feature"${active ? " open" : ""}>
    <summary>${task.feature ? "Move to another feature" : "Add to a feature"}</summary>
    <form class="stack" id="task-feature-move">
      <div><label for="task-feature-destination">Destination branch</label>
      <select id="task-feature-destination" name="feature" aria-describedby="task-feature-hint task-feature-status" ${disabled}>
        ${destinations.map(({ name, branch }) => `<option value="${esc(branch)}"${active && move.branch === branch ? " selected" : ""}>${esc(name)}</option>`).join("")}
      </select>
      <p class="hint" id="task-feature-status" role="status">${active ? esc(move.reason || "") : ""}</p>
      ${fix ? `<button type="button" id="task-feature-fix" ${disabled}>Stop ${esc(fix.task)} waiting on ${esc(fix.waits_on)}</button>` : ""}
      <p class="hint" id="task-feature-hint">Choose where this task will land. The destination must already contain the task’s starting commit if work has begun.</p></div>
      <div><button class="quiet" type="submit" ${disabled}>${pending ? "Moving…" : "Move task"}</button></div>
    </form>
  </details>`;
}

export function bindTaskFeature(root, bind, api, id, setMove, move) {
  bind(root.querySelector("#task-feature-move"), "submit", async event => {
    event.preventDefault();
    if (!event.submitter || event.submitter.disabled || move?.state === "pending" || move?.fixing) return;
    const { value: branch, label: name } = event.currentTarget.elements.namedItem("feature").selectedOptions[0];
    const target = { id, branch, name };
    setMove({ ...target, state: "pending" });
    try {
      await api(`/api/tasks/${encodeURIComponent(id)}`, { method: "PUT", body: { feature: branch } });
    } catch (error) {
      setMove({ ...target, state: "refused", reason: error.message, fix: error.fix });
      return;
    }
    await setMove({ ...target, state: "done" });
  });
  bind(root.querySelector("#task-feature-destination"), "change", event => {
    if (move?.state !== "refused" && move?.state !== "retry") return;
    const { value: branch, label: name } = event.currentTarget.selectedOptions[0];
    setMove({ id, branch, name, state: "choosing" });
  });
  bind(root.querySelector("#task-feature-fix"), "click", async () => {
    if (!move?.fix || move.fixing) return;
    const { task, waits_on, after } = move.fix;
    setMove({ ...move, fixing: true });
    try {
      await api(`/api/tasks/${encodeURIComponent(task)}`, { method: "PUT", body: { after, stop_waiting_on: waits_on } });
      setMove({ id, branch: move.branch, name: move.name, state: "retry", reason: "Wait removed. Choose Move task again." });
    } catch (error) {
      setMove({ ...move, reason: error.message, fixing: false });
    }
  });
}

export function releaseOrder(lead, featureHtml, baseHtml, base) {
  return lead ? [`${featureHtml}<h2>Or cut a build from ${base}</h2>`, baseHtml] : ["", baseHtml + featureHtml];
}

export function baseCutButton(page, warned, disabled, esc) {
  const base = esc(page.data.base || "the base branch");
  const build = page.data.next_build ? "build " + esc(page.data.next_build) : "the next build";
  const confirming = page.lead && page.confirmBase;
  const label = confirming ? `Cut from ${base} anyway` : `Cut ${build} from ${base}${warned && !page.lead ? " anyway" : ""}`;
  return `<button class="${page.lead || page.data.waiting?.length === 0 ? "quiet" : "primary"}" data-release-start="${warned ? "anyway" : ""}" ${disabled ? "disabled" : ""}>${label}</button>
    ${confirming ? `<span class="hint" role="status">This cuts from ${base}, not from ${esc(page.lead.name)}.</span>` : ""}`;
}

export function confirmBaseCut(page) {
  if (!page.lead || page.confirmBase) return false;
  page.confirmBase = true;
  page.paint();
  return true;
}

export function featureReleaseSection(data, { busy, releaseAction, checking, checks, selectedFeature, featureNotes, lead }, failed, warned, esc, progress = "") {
  const fs = data.feature_state, features = data.features || [], s = data.state;
  const chosen = features.find(f => f.branch === selectedFeature);
  const base = data.base || "the base branch";
  const comparison = !chosen ? "Choose which feature to send to testers." : chosen.behind === undefined
    ? `Foreman could not compare ${chosen.branch} with ${base}. You can still release it.`
    : `${chosen.branch} is ${chosen.behind} ${chosen.behind === 1 ? "commit" : "commits"} behind ${base} and ${chosen.ahead} ahead.${chosen.behind ? ` This build will not include the newer ${base} work. You can still release it.` : ""}`;
  const build = data.next_build ? "build " + esc(data.next_build) : "the next build";
  const cut = chosen ? `Cut ${build} from ${esc(chosen.branch)}${warned ? " anyway" : ""}` : "Cut feature build";
  const expanded = lead || fs?.running || fs?.ok === false;
  const start = expanded ? `<section class="card stack" id="feature-builds"><h2 id="feature-release-status" tabindex="-1">${esc(lead?.name || fs?.feature || "Feature builds")}</h2>`
    : `<section class="card"><details class="adv" id="feature-builds" data-live ${chosen ? "open" : ""} ${busy || checking || !checks || fs?.running ? "data-loading" : ""}><summary id="feature-release-status">Feature builds</summary>`;
  return features.length || fs ? `${start}
    ${fs ? `<p class="prose" role="status">${esc(fs.result || `Cutting build ${fs.build || data.next_build || "(number unknown)"} from ${fs.branch}.`)}</p>
      ${fs.pods_retry ? `<p class="hint">${esc(fs.pods_retry)}</p>` : ""}
      ${fs.running ? '<span class="state tone-info">Building</span>' : fs.ok === false ? '<span class="state tone-bad">Build failed</span>' : ""}
      ${progress}
      ${fs.running ? `<button type="button" data-release-stop ${releaseAction ? "disabled" : ""}>Stop feature build</button>` : ""}
      ${fs.unpushed ? `<div class="actions"><button type="button" data-release-push="${esc(fs.branch)}" ${busy || fs.running || s?.running || data.made?.running ? "disabled" : ""}>Push it now</button></div><details class="adv"><summary>Push output</summary><pre class="log">${esc(fs.unpushed)}</pre></details>` : ""}
      ${fs.tip ? `<details class="adv"><summary>Build details</summary><p>Feature tip <code>${esc(fs.tip.slice(0, 8))}</code></p><p>${fs.tickets?.length ? `Jira tickets on this branch for reference only: ${esc(fs.tickets.join(", "))}.` : "No finished stories with Jira tickets were found on this branch."}</p></details>` : ""}
      ${fs.output ? `<details class="adv" id="${fs.running ? "release-log" : "feature-release-log"}" ${fs.ok === false ? "open" : ""}><summary>Build output</summary><pre class="log" data-log="feature-output">${esc(fs.output)}</pre></details>` : ""}
      ${fs.ok === false ? '<div><button data-release-ask="feature">Ask an agent what went wrong</button></div>' : ""}` : ""}
    ${features.length ? `<form id="feature-release" class="stack">
      <div>${lead ? `<input type="hidden" id="feature-release-branch" name="branch" value="${esc(lead.branch)}">`
        : `<label for="feature-release-branch">Feature branch</label><select id="feature-release-branch" name="branch" aria-describedby="feature-release-comparison" required><option value="">Choose a feature</option>${features.map(f => `<option value="${esc(f.branch)}" ${f === chosen ? "selected" : ""}>${esc(f.name)}</option>`).join("")}</select>`}
      <p class="hint prose" id="feature-release-comparison" role="status">${esc(comparison)}</p></div>
      <label>Notes for testers <textarea id="feature-release-notes" data-keep="feature-release-notes" rows="3">${esc(featureNotes.text)}</textarea></label>
      <div><button type="button" class="quiet" id="feature-notes-refill" aria-describedby="feature-notes-hint" ${!chosen || featureNotes.loading ? "disabled" : ""}>Refill from stories</button>
      <p class="hint" id="feature-notes-hint">Replaces the text in the box with notes from the chosen feature’s done stories.</p>
      <p class="hint" role="status">${featureNotes.loading ? "Writing notes for testers from this feature’s done stories… You can type meanwhile. Your text is kept."
        : featureNotes.error ? `${esc(featureNotes.error)} Type your notes or press Refill from stories to try again.`
        : chosen && featureNotes.prefill === "" ? "No stories to list. You can type notes for testers here." : ""}</p></div>
      <p class="hint">Runs the release command on the chosen branch. The base release list and Jira tickets stay as they are.</p>
      <div><button type="submit" ${lead ? 'class="primary"' : ""} ${busy || checking || !checks || failed || fs?.running || fs?.unpushed || s?.running || data.made?.running ? "disabled" : ""}>${cut}</button></div></form>`
      : '<p class="empty">Create a feature on the project page to cut another feature build.</p>'}${expanded ? "" : "</details>"}</section>` : "";
}

export async function loadFeatureNotes(page, api, refill = false, control = null) {
  const branch = page.selectedFeature, previous = page.featureNotes;
  if (!branch || (previous.branch === branch && previous.loading)) return;
  const state = page.featureNotes = { ...previous, branch, loading: true, error: "" };
  if (branch !== previous.branch && state.text === state.prefill) state.text = "";
  const original = state.text;
  page.paint();
  try {
    const { notes } = await api(`/api/projects/${encodeURIComponent(page.p)}/release/notes`, { method: "POST", body: { feature: branch }, action: { control, managed: true } });
    if (page.featureNotes !== state || page.selectedFeature !== branch) return;
    if (!state.text || (state.text === original && (refill || original === state.prefill))) state.text = notes;
    state.prefill = notes;
  } catch (error) {
    state.error = error.message;
  } finally {
    state.loading = false;
    if (page.featureNotes === state && page.selectedFeature === branch) page.paint();
  }
}

export function bindFeatureNotes(el, page, api) {
  const section = el.querySelector("#feature-builds"), box = el.querySelector("#feature-release-notes");
  if (!box) return;
  if (box.value !== page.featureNotes.text) box.value = page.featureNotes.text;
  box.oninput = () => { page.featureNotes.text = box.value; };
  const load = () => {
    if ((section.localName !== "details" || section.open) && el.querySelector("#feature-release-branch").value) void loadFeatureNotes(page, api);
  };
  section.ontoggle = load;
  el.querySelector("#feature-notes-refill").onclick = event => loadFeatureNotes(page, api, true, event.currentTarget);
  if (page.featureNotes.branch !== page.selectedFeature) load();
}

export function bindFeatureRelease(el, bind, cut) {
  bind(el.querySelector("#feature-release"), "submit", event => {
    event.preventDefault();
    void cut(event.currentTarget.elements.namedItem("branch").value, event.submitter);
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
