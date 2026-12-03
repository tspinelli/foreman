const state = new Map();
const statusWords = {
  ready: ["Ready, a few seconds", "good"],
  build: ["Needs a full build", "wait"],
  blocked: ["Cannot show this task", "bad"],
  test: ["Test copy", "quiet"],
};
const visible = task => task && !task.kind && !["done", "cancelled"].includes(task.state) && (["ready", "stuck"].includes(task.state) || task.trying?.running);

function session(id) {
  if (!state.has(id)) state.set(id, { checked: new Set(), devices: new Set() });
  return state.get(id);
}

const deviceTarget = project => project?.try?.find(t => t.full?.includes("{device}"));
const retryStatuses = new Set(["locked", "not reachable", "not trusted", "could not check"]);

export function loadTryTargets(task, project, { api, paint }, reload) {
  if (!visible(task) || !project?.try?.length || (task.trying?.running && task.feature_work?.action !== "try" && !deviceTarget(project))) return;
  const local = session(task.id);
  const key = JSON.stringify([task.worktree, task.base, task.trying?.since, project.try]);
  if (!reload && local.key === key) return;
  const previous = JSON.stringify([local.targets, local.copy, local.statusError]);
  clearTimeout(local.deviceRefresh);
  const request = { recheck: Boolean(reload) };
  local.key = key;
  local.loading = request;
  void api(`/api/tasks/${encodeURIComponent(task.id)}/try${reload ? "?recheck=1" : ""}`).then(({ targets, copy }) => {
    if (local.loading === request) {
      local.targets = targets;
      local.copy = copy;
      delete local.statusError;
      for (const id of local.devices) if (!targets.some(d => d.device && d.pickable && d.id === id)) local.devices.delete(id);
    }
  }, () => {
    if (local.loading === request) local.statusError = "Could not check the targets. Use Check again if shown, or reload the page.";
  }).finally(() => {
    if (local.loading !== request) return;
    delete local.loading;
    const devices = deviceTarget(project);
    if (devices || task.feature_work?.action === "try") {
      const retry = devices && (local.statusError || local.targets?.some(t => t.deviceError || t.device && retryStatuses.has(t.status)));
      const delay = retry ? 5000 : 15000;
      const refresh = () => {
        const section = document.getElementById("try-it");
        if (section?.dataset.tryTask !== task.id) {
          delete local.key;
          return;
        }
        const bounds = devices && section.querySelector("#try-devices")?.getBoundingClientRect();
        if (bounds && (document.hidden || bounds.bottom <= 0 || bounds.top >= window.innerHeight)) {
          local.deviceRefresh = setTimeout(refresh, delay);
          return;
        }
        delete local.key;
        loadTryTargets(task, project, { api, paint });
      };
      local.deviceRefresh = setTimeout(refresh, delay);
    }
    if (reload || previous !== JSON.stringify([local.targets, local.copy, local.statusError])) paint();
  });
  if (reload) paint();
}

const duration = ms => ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`;

let elapsedTimer;
function elapsed(since) {
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(since)) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function elapsedSpan(since, esc) {
  if (!since) return "";
  if (!elapsedTimer && typeof document !== "undefined") {
    elapsedTimer = setInterval(() => {
      const span = document.querySelector("#try-it [data-elapsed]");
      if (span) span.textContent = elapsed(span.dataset.elapsed);
      else { clearInterval(elapsedTimer); elapsedTimer = undefined; }
    }, 1000);
  }
  return `<span aria-live="off" data-elapsed="${esc(since)}">${elapsed(since)}</span> elapsed.`;
}

function buildLog(local, run, id, esc, webLinks) {
  if (!run?.running && !run?.log && !run?.output) return "";
  const output = run.output || "Waiting for output…";
  if (local.logText !== output) {
    const lines = output.split("\n");
    local.logText = output;
    local.logLimited = lines.length > 120;
    local.logHtml = webLinks(esc(lines.slice(-120).join("\n")));
  }
  return `<details class="adv" id="try-build-log" data-live><summary>Watch the build</summary>
    <p class="hint">${local.logLimited ? "Showing the last 120 lines. The full output is in the run's log file." : "Shows output from the current or last run."}
    ${run.log ? `<code>${esc(run.log)}</code>` : ""}</p><pre class="log" data-log="try-${id}"><code>${local.logHtml}</code></pre></details>`;
}

export function sendBackNote(note, steps, checked) {
  const remaining = steps.filter(step => !checked.has(step));
  return [note.trim(), remaining.length ? "Checks still to do\n" + remaining.map(step => "- " + step).join("\n") : ""].filter(Boolean).join("\n\n");
}

function trySteps(target, run) {
  const fast = target.status === "ready";
  const full = !fast && target.status !== "test";
  if (!run) return [
    ["Build", full ? "Next" : "Not needed"],
    ["Install and launch", fast ? "Launch installed app" : "After the build"],
    ["Load this task’s code", full ? "Included in the build" : "After launch"],
    ["Confirm the app loaded it", fast ? "Wait for the bundle request" : "Check it yourself"],
  ];
  return [
    ["Build", run.mode === "fast" ? "Not needed" : run.queued ? "Waiting" : run.running ? "Running" : run.exit === 0 ? "Finished" : run.exit ? "Failed" : "Stopped"],
    ["Install and launch", run.launch_requested_at ? "Launch requested" : run.running ? "Waiting" : "See build output"],
    ["Load this task’s code", run.confirmed_at ? "Loaded" : run.verification === "failed" ? "Failed" : run.verification === "waiting" ? "Waiting" : "Check it yourself"],
    ["Confirm the app loaded it", run.confirmed_at ? "Confirmed" : run.verification === "failed" ? "Failed" : run.verification === "waiting" ? "Waiting for the bundle request" : "Check it yourself"],
  ];
}

function connectedDevices(local, run, project, projectId, esc, disabled) {
  const configured = deviceTarget(project);
  const canClean = Boolean(configured?.clean_flag?.trim());
  const buildFailure = !run?.running && run?.devices && !run.clean && run.build_failure;
  const retryClean = buildFailure && canClean;
  const times = configured && project.build_times?.[configured.name];
  const last = times?.last;
  const estimate = times?.[run?.clean ? "clean" : "incremental"] ?? project?.build_speed?.last;
  const targets = local.targets?.filter(t => t.device) || [];
  const failed = local.statusError || local.targets?.find(t => t.deviceError)?.deviceError;
  const count = local.devices.size;
  const checking = local.loading?.recheck;
  const hints = {
    locked: "You can try installing. If the device is locked, unlock it and try again.",
    "not reachable": "Reconnect this device by cable or Wi-Fi.",
    "not trusted": "Unlock this device and tap Trust on its screen.",
    "could not check": "Foreman could not check whether this device is unlocked. Unlock it. Try it will tell you if it cannot install.",
  };
  let picker;
  if (!configured) picker = '<p class="hint">Add one full Try it command with {device} in Project settings to install on connected devices.</p>';
  else if (failed) picker = `<p class="hint">${esc(failed)}</p>`;
  else if (!targets.length) picker = `<p class="empty">${local.targets ? "No connected devices. Connect an iPhone or iPad with a cable or on the same Wi-Fi, unlock it, then wait a moment." : "Checking for connected devices…"}</p>`;
  else picker = `<p class="hint">Pick one or more devices. Foreman builds once for the first device you pick and installs that build on each device in order.</p>
      <div class="try-targets">${targets.map(d => `<div class="card" data-key="device-${esc(d.id)}"><label class="pick">
        <input type="checkbox" data-keep="try-device-${esc(d.id)}" data-try-device="${esc(d.id)}" ${local.devices.has(d.id) ? "checked" : ""} ${!d.pickable || run?.running ? "disabled" : disabled}> ${esc(d.name)}</label>
        <p>${esc(d.model)} <span class="state tone-${d.status === "locked" ? "wait" : "quiet"}">${esc(d.status)}</span></p>
        ${hints[d.status] ? `<p class="hint">${hints[d.status]}</p>` : ""}</div>`).join("")}</div>`;
  return `<section id="try-devices" class="stack"><h3>Connected devices</h3>
    ${configured ? `<div class="actions"><button class="quiet" data-try-recheck${checking ? " disabled" : ""}>Check again</button> <span class="hint" role="status">${checking ? "Checking…" : ""}</span></div>` : ""}
    ${picker}
    ${configured ? `<div class="actions"><button class="${retryClean ? "quiet" : "primary"}" data-keep="try-install" data-try-install>${count
      ? `Install on ${count} ${count === 1 ? "device" : "devices"}` : "Install on selected devices"}</button>
      ${canClean ? `<button class="${retryClean ? "primary" : "quiet"}" data-keep="try-install-clean" data-try-install="clean">Clean build and install</button>` : ""}</div>
      ${canClean ? "" : `<p class="hint">To offer a clean build, set the device target’s clean build flag in <a href="/p/${esc(encodeURIComponent(projectId))}/settings?section=release">Project settings</a>.</p>`}
      ${last ? `<p class="hint">Last install ${duration(last.ms)} (${last.clean ? "clean build" : "incremental"})${!last.clean && times.clean ? `, last clean build ${duration(times.clean.ms)}` : ""}.</p>` : ""}` : ""}
    ${local.installError ? `<p class="inline-error" role="alert">${esc(local.installError)}</p>` : ""}
    ${buildFailure ? `<p class="inline-error prose" role="alert">${esc(buildFailure)}</p>` : ""}
    ${run?.devices ? `<div class="card" role="status"><h4>${run.running ? "Installation progress" : "Installation results"}</h4>
      <p><strong>${esc(run.step || (run.exit === 0 ? "Done" : run.reason))}</strong>
      ${run.running ? elapsedSpan(run.since, esc) : ""}</p>
      ${run.running && estimate ? `<p class="hint">This usually takes about ${duration(estimate.ms)}.</p>` : ""}
      ${run.commit ? `<p class="hint">Building commit <code>${esc(run.commit.slice(0, 8))}</code></p>` : ""}<ul class="rows">${run.devices.map(d =>
      `<li><strong>${esc(d.name)}</strong> <span class="state tone-${d.status === "failed" ? "bad" : d.status === "installed" ? "good" : "quiet"}">${esc(d.status)}</span>${d.message ? `<p class="hint">${esc(d.message)}</p>` : ""}</li>`).join("")}</ul></div>` : ""}
  </section>`;
}

export function tryHtml(task, project, { esc, webLinks, folderPath, pending }) {
  if (!visible(task)) return "";
  const local = session(task.id);
  const id = esc(task.id), run = local.install && task.trying?.since === local.install.previous ? local.install : task.trying;
  const targets = (project?.try || []).filter(t => !t.full?.includes("{device}"));
  const selected = run?.running && run.devices ? undefined : targets.find(t => t.name === (run?.running ? run.target : local.target || run?.target)) || targets[0];
  const statuses = new Map((local.targets || []).filter(t => !t.device).map(target => [target.name, target]));
  const info = selected && statuses.get(selected.name);
  const active = selected && run?.target === selected.name ? run : undefined;
  const web = active?.testCopy ?? info?.testCopy;
  const address = web && active?.output?.match(/https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/[^\s<>"']*)?(?=\s|$)/i)?.[0];
  const disabled = local.busy || pending ? "disabled" : "";
  const button = (target, label, mode, cls = "quiet") => `<button class="${cls}" data-try-start="${esc(target)}" data-mode="${mode}" ${disabled}>${label}</button>`;
  const steps = task.check_steps || [];
  return `<section id="try-it" data-try-task="${id}" class="stack">
    <h2>Try it</h2>
    ${task.feature_work?.action === "try" && task.base ? `<p class="hint">Branch commit <code>${esc(task.base.slice(0, 8))}</code></p>` : ""}
    ${local.copy?.behind ? `<div class="card"><strong>${esc(local.copy.branch)} has newer commits (${esc(local.copy.latest.slice(0, 8))}) than this Try it copy (${esc(local.copy.commit.slice(0, 8))}).</strong>
      <p class="hint">Refresh to open a Try it copy at the latest commit.</p><button class="quiet" data-try-refresh ${disabled}>Refresh the copy</button></div>` : ""}
    ${targets.length ? `<div class="try-targets">${targets.map(({ name }) => {
      const target = statuses.get(name);
      const [label, tone] = active?.running && active.target === name
        ? [active.queued ? "Waiting to start" : web ? "Test copy" : "Try it in progress", "quiet"]
        : statusWords[target?.status] || ["Checking availability", "quiet"];
      return `<div class="card"><button class="quiet" data-keep="try-target-${esc(name)}" aria-pressed="${selected?.name === name}" data-try-select="${esc(name)}" ${run?.running ? "disabled" : ""}>${esc(name)}</button>
        <p><span class="state tone-${tone}">${label}</span></p>
        ${active?.running && active.target === name ? "" : `<p class="hint">${esc(target ? target.installed + ". " + target.reason : local.statusError || "Checking what this target can run.")}</p>`}</div>`;
    }).join("")}</div>` : project?.try?.length ? "" : `<p class="empty">No targets are set up. <a href="/p/${esc(task.project)}/settings">Add a Try it command in Project settings</a>.</p>`}
    ${selected ? `<div class="card">
      <h3>${esc(selected.name)}</h3>
      ${local.busy ? '<p class="hint" role="status">Updating Try it…</p>' : ""}
      ${!web && !active?.queued && (info || active) ? `<ol>${trySteps(info || {}, active).map(([step, value]) => `<li>${step}. <strong>${value}.</strong></li>`).join("")}</ol>` : ""}
      ${run?.running ? `<p class="hint" role="status">${address && !active.queued ? "Open the test copy at " + webLinks(esc(address)) : esc(run.reason)}</p>` : `<p class="hint">${info?.status === "ready" ? "Usually a few seconds." : web ? "Start the test copy to check this task." : project?.build_speed?.last ? "Last full build took " + duration(project.build_speed.last.ms) + "." : "Foreman has no full-build time for this project yet."}
        ${project?.build_speed?.next && project.build_speed.next.why !== "nothing built yet" ? "Next full build: " + esc(project.build_speed.next.why) + "." : ""}</p>`}
      ${active?.verification === "failed" ? '<p class="inline-error" role="alert">The app did not load this task’s code. Build and try to install a fresh copy.</p>' : ""}
      ${active?.confirmed_at ? `<p role="status"><span class="state tone-good">Confirmed</span> The app loaded this task’s code at <time datetime="${esc(active.confirmed_at)}">${esc(new Date(active.confirmed_at).toLocaleString())}</time>.</p>` : ""}
      <div class="actions">${run?.running ? `<button class="quiet" data-try-stop ${disabled}>Stop</button>${run.mode === "fast" ? button(run.target, active?.verification === "failed" ? "Build and try" : "Do a full build instead", "full", active?.verification === "failed" ? "primary" : "quiet") : ""}`
        : !info && !local.statusError ? "" : info && ["ready", "test"].includes(info.status) && active?.verification !== "failed"
          ? button(selected.name, "Try it now", "", "primary") + (web && !selected.fast ? "" : button(selected.name, "Full build", "full"))
          : button(selected.name, "Build and try", "full", "primary")}</div>
    </div>` : run?.running ? `${run.queued ? `<p class="hint">${esc(run.reason)}</p>` : ""}<button class="quiet" data-try-stop ${disabled}>Stop</button>` : ""}
    ${connectedDevices(local, run, project, task.project, esc, disabled)}
    ${buildLog(local, run, id, esc, webLinks)}
    ${local.error ? `<p class="inline-error" role="alert">${esc(local.error)}</p>` : ""}
    ${steps.length || task.watch_for?.length ? `<div class="card"><h3>What to check</h3><p class="hint">Tick each item after checking it on the target.</p>
      ${steps.map((step, i) => `<p><label class="pick"><input type="checkbox" data-try-check="${i}" data-keep="try-check-${id}-${i}" ${local.checked.has(step) ? "checked" : ""}> ${esc(step)}</label></p>`).join("")}
      ${task.watch_for?.length ? `<details class="adv" id="try-watch-for"><summary>Also watch for</summary><ul>${task.watch_for.map(item => `<li>${esc(item)}</li>`).join("")}</ul></details>` : ""}</div>` : ""}
    ${task.state === "ready" && !task.feature_work ? `<div class="card form"><h3>Then</h3><div><label for="try-note-${id}">Note for changes</label><textarea id="try-note-${id}" data-keep="try-note-${id}" rows="3"></textarea><p class="hint">Accept when you’re happy with the result, or send back the note and any unticked checks.</p></div>
      <div class="actions"><button class="quiet" data-act="accept" data-task="${id}" ${disabled}>Accept and land</button><button class="quiet" data-try-send ${disabled}>Send back with this note</button></div></div>` : ""}
    ${task.worktree ? `<details class="adv" id="try-command"><summary>Run a command in this task’s copy</summary><div class="form">
      <div><label for="try-cmd-${id}">Command</label><div class="field-row"><input id="try-cmd-${id}" class="path" data-keep="try-cmd-${id}" placeholder="for example: just sim-package" ${run?.running ? "disabled" : ""}><button class="quiet" data-try-run ${run?.running ? "disabled" : disabled}>Run it</button></div>
      <p class="hint">Runs in this working folder. Open Watch the build to see the output.</p>${folderPath(task.worktree)}</div></div></details>` : ""}
  </section>`;
}

export function handleTryClick(event, { api, current, refreshAll, act, go }) {
  const button = event.target.closest("[data-try-device], [data-try-install], [data-try-recheck], [data-try-refresh], [data-try-select], [data-try-check], [data-try-start], [data-try-stop], [data-try-run], [data-try-send]");
  if (!button) return false;
  const id = button.closest("[data-try-task]").dataset.tryTask;
  const local = session(id), task = current.data.task;
  if (button.hasAttribute("data-try-recheck")) {
    loadTryTargets(task, current.project, { api, paint: () => { if (current.data?.task?.id === id) current.paint(); } }, true);
  } else if (button.hasAttribute("data-try-device")) {
    delete local.installError;
    if (button.checked) local.devices.add(button.dataset.tryDevice);
    else local.devices.delete(button.dataset.tryDevice);
    current.paint();
  } else if (button.hasAttribute("data-try-check")) {
    const step = task.check_steps[button.dataset.tryCheck];
    if (button.checked) local.checked.add(step);
    else local.checked.delete(step);
  } else if (button.hasAttribute("data-try-select")) {
    local.target = button.dataset.trySelect;
    current.paint();
  } else if (button.hasAttribute("data-try-send")) {
    const note = document.getElementById("try-note-" + id).value;
    delete local.error;
    const message = sendBackNote(note, task.check_steps || [], local.checked);
    if (message) void act(id, "request-changes", message);
    else { local.error = "Write a short note about what should change."; current.paint(); }
  } else {
    const stop = button.hasAttribute("data-try-stop");
    const custom = button.hasAttribute("data-try-run");
    const command = custom && document.getElementById("try-cmd-" + id).value.trim();
    if (custom && !command) { local.error = "Enter a command to run in this task’s copy."; current.paint(); return true; }
    const install = button.hasAttribute("data-try-install");
    if (install) {
      local.installError = local.busy || task.trying?.running ? "Wait for the current Try it action to finish before installing."
        : !local.devices.size ? "Pick at least one connected device before installing." : "";
      if (local.installError) { current.paint(); return true; }
    }
    const clean = button.dataset.tryInstall === "clean";
    const body = install ? { devices: [...local.devices], ...(clean ? { clean } : {}) } : stop ? {} : custom ? { command } : { target: button.dataset.tryStart, ...(button.dataset.mode ? { mode: button.dataset.mode } : {}) };
    if (body.devices) local.install = {
      previous: task.trying?.since, since: new Date().toISOString(), running: true, step: "Waiting to start", commit: task.base, clean,
      devices: body.devices.map(id => ({ name: local.targets?.find(d => d.id === id)?.name || id, status: "waiting" })),
    };
    const refresh = button.hasAttribute("data-try-refresh");
    local.busy = true;
    delete local.error;
    current.paint();
    void api(`/api/tasks/${encodeURIComponent(id)}/try${stop ? "/stop" : refresh ? "/refresh" : ""}`, { method: "POST", body })
      .then(({ task: updated }) => {
        if (refresh) go("/t/" + encodeURIComponent(updated.id));
        else if (body.devices && current.data?.task === task) task.trying = updated.trying;
      })
      .catch(error => {
        local[install ? "installError" : "error"] = error.message || "Try it could not start. Try again.";
      })
      .finally(() => { local.busy = false; delete local.install; current.paint(); void refreshAll(); });
  }
  return true;
}
