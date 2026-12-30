import { actionMessage } from "./api-action.js";
import { launchWaitingCard } from "./page-task-changes.js";

const state = new Map();
const statusWords = {
  ready: ["Ready", "good"],
  build: ["Needs a full build", "quiet"],
  blocked: ["Cannot show this task", "bad"],
  test: ["Test copy", "quiet"],
};
const visible = task => task && !task.kind && !["done", "cancelled"].includes(task.state) && (["ready", "stuck"].includes(task.state) || task.trying?.running);

function session(id) {
  if (!state.has(id)) state.set(id, { checked: new Set(), devices: new Set(), phones: new Set() });
  return state.get(id);
}

const deviceTarget = project => project?.try?.find(t => t.full?.includes("{device}"));
const retryStatuses = new Set(["locked", "not reachable", "not trusted", "could not check"]);

export function hasTryTarget(task, project) {
  return Boolean(project?.try?.length || task.trying?.android || state.get(task.id)?.targets?.some(target => target.android));
}

export function loadTryTargets(task, project, { api, paint, control = null }, reload) {
  if (!visible(task) || (!project?.try?.length && !task.worktree && !task.trying?.android) || (task.trying?.running && task.feature_work?.action !== "try" && !deviceTarget(project) && !task.trying?.android)) return;
  const local = session(task.id);
  const key = JSON.stringify([task.worktree, task.base, task.trying?.since, project.try, task.trying?.android && task.trying.running]);
  if (!reload && local.key === key) return;
  const previous = JSON.stringify([local.targets, local.copy, local.run, local.statusError]);
  clearTimeout(local.deviceRefresh);
  const request = { recheck: Boolean(reload) };
  local.key = key;
  local.loading = request;
  void api(`/api/tasks/${encodeURIComponent(task.id)}/try${reload ? "?recheck=1" : ""}`, { method: "GET", action: control ? { control, managed: true } : undefined }).then(({ targets, copy, run }) => {
    if (local.loading === request) {
      local.targets = targets;
      local.copy = copy;
      local.run = run;
      delete local.statusError;
      const phones = targets.find(target => target.android && !target.phoneReason)?.phones || [];
      for (const serial of local.phones) if (!phones.some(phone => phone.serial === serial && phone.state === "device")) local.phones.delete(serial);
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
    if (reload || previous !== JSON.stringify([local.targets, local.copy, local.run, local.statusError])) paint();
  });
  if (reload) paint();
}

const duration = ms => ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`;

let elapsedTimer;
function elapsed(since) {
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(since)) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function elapsedSpan(run, esc) {
  if (run.confirmed_at || run.verification === "failed" || run.verification === "native-missing") return "";
  const since = run.running_since || run.since;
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
  const issues = run.issues;
  return `<details class="adv" id="try-build-log" data-live><summary>Watch the build</summary>
    ${issues ? `<p class="hint">${esc(issues.warnings)} warning${issues.warnings === 1 ? "" : "s"}, ${esc(issues.errors)} error${issues.errors === 1 ? "" : "s"}</p>` : ""}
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
    ["Build", run.mode === "fast" ? "Not needed" : run.confirmed_at ? "Finished" : run.queued ? "Waiting" : run.running ? "Running" : run.exit === 0 ? "Finished" : run.exit ? "Failed" : "Stopped"],
    ["Install and launch", run.confirmed_at ? "Launched" : run.launch_requested_at ? "Launch requested" : run.running ? "Waiting" : "See build output"],
    ["Load this task’s code", run.confirmed_at ? "Loaded" : ["failed", "native-missing"].includes(run.verification) ? "Failed" : run.verification === "waiting" ? "Waiting" : "Check it yourself"],
    ["Confirm the app loaded it", run.confirmed_at ? "Confirmed" : ["failed", "native-missing"].includes(run.verification) ? "Failed" : run.verification === "waiting" ? "Waiting for the bundle request" : "Check it yourself"],
  ];
}

function testCopyAddress(output = "") {
  const loopback = /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/[^\s<>"']*)?(?=\s|$)/i;
  for (const line of output.split("\n")) {
    const page = line.match(/\b(?:Local|Client(?: URL)?|Dev[- ]server(?: URL)?):[ \t]*(https?:\/\/\S+)/i);
    if (page && page[1].match(loopback)?.[0] === page[1]) return page[1];
  }
  return output.match(loopback)?.[0];
}

function targetRow(target, info, run, project, local, disabled, esc, startStyle, projectId) {
  const { name } = target;
  const targetRun = !run?.android && !run?.devices && run?.target === name ? run : undefined;
  const nativeMissing = targetRun?.verification === "native-missing" ||
    targetRun?.mode === "fast" && !targetRun.testCopy && /Cannot find native module/i.test(targetRun.output || "");
  const active = nativeMissing ? { ...targetRun, verification: "native-missing", confirmed_at: undefined }
    : info?.needsNativeBuild && targetRun?.confirmed_at && !targetRun.running ? { ...targetRun, confirmed_at: undefined } : targetRun;
  const web = active?.testCopy ?? info?.testCopy;
  const address = web && testCopyAddress(active?.output);
  const failed = nativeMissing || active?.verification === "failed" || (Boolean(active?.exit) && active.step?.startsWith("Failed:"));
  let [label, tone] = statusWords[info?.status] || ["Checking availability", "quiet"];
  if (failed) [label, tone] = [nativeMissing || active.verification === "failed" ? "Did not load" : "Failed", "bad"];
  else if (active?.confirmed_at) [label, tone] = ["Confirmed", "good"];
  else if (active?.running) [label, tone] = [active.queued ? "Waiting to start" : address || active.running_since || active.mode === "fast" ? "Running" : "Building…", "quiet"];

  const busy = run?.running && !active ? "disabled" : disabled;
  const button = (label, mode, preferred = false) => `<button class="${preferred && !busy ? startStyle() : "quiet"}" data-try-start="${esc(name)}" data-mode="${mode}" ${busy}>${label}</button>`;
  let actions = "";
  if (active?.running) {
    if (address && !active.queued) actions += `<a href="${esc(address)}" target="_blank" rel="noopener">Open</a>`;
    actions += `<button class="quiet" data-try-stop ${disabled}>Stop</button>`;
    if (active.mode === "fast") actions += button(nativeMissing ? "Full build" : failed ? "Build and try" : "Do a full build instead", "full", failed);
  } else if (!failed && ["ready", "test"].includes(info?.status)) {
    actions = button("Try it now", "", true) + (web && !target.fast ? "" : button("Full build", "full"));
  } else if (failed || info || local.statusError || run?.running) actions = button(nativeMissing || info?.needsNativeBuild ? "Full build" : "Build and try", "full", true);

  const rowBusy = local.busyTarget === name && local.busy;
  const speed = project?.build_speed;
  let detail = info?.status === "ready" ? "Usually a few seconds." : speed?.last ? "Last full build took " + duration(speed.last.ms) + "." : "";
  if (speed?.next && speed.next.why !== "nothing built yet") detail += " Next full build: " + esc(speed.next.why) + ".";
  if (active?.running) detail = local.busy ? "" : address && !active.queued ? "Running at " + esc(address)
    : [esc(active.step || active.reason || ""), elapsedSpan(active, esc)].filter(Boolean).join(" ");
  else if (active && !local.busy) detail = esc(active.step || active.reason || (active.exit === 0 ? "Done" : "")) || detail;
  if (rowBusy) detail = esc(rowBusy);
  const reason = local.statusError || info?.reason;
  const noBuild = web && failed && active.no_build;
  const details = `${nativeMissing ? '<p class="inline-error" role="alert">The installed app is too old for this code. Choose Full build to install a fresh copy.</p>' : ""}
    ${active?.verification === "failed" ? '<p class="inline-error" role="alert">The app did not load this task’s code. Build and try to install a fresh copy.</p>' : ""}
    ${noBuild ? `<p class="inline-error" role="alert">${esc(noBuild.message)}</p>
      <details class="adv"><summary>Suggested command</summary><code>${esc(noBuild.command)}</code>
      <p class="hint"><a href="/p/${encodeURIComponent(projectId)}/settings?section=release">Open Project settings to use this command</a></p></details>` : ""}
    ${active?.confirmed_at && !local.busy ? `<p>The app loaded this task’s code at <time datetime="${esc(active.confirmed_at)}">${esc(new Date(active.confirmed_at).toLocaleString())}</time>.</p>` : ""}
    ${!web && active && !active.queued ? `<details class="adv"><summary>Steps</summary><ol>${trySteps(info || {}, active).map(([step, value]) => `<li>${step}. <strong>${value}.</strong></li>`).join("")}</ol></details>` : ""}`.trim();
  return `<li data-key="target-${esc(name)}"><div><strong>${esc(name)}</strong>${reason && !active?.running ? `<p class="hint">${esc(reason)}</p>` : ""}</div>
    <div><span class="state tone-${tone}">${label}</span></div><div class="hint"${rowBusy || active && !local.busy ? ' role="status"' : ""}>${detail}</div>
    <div class="row-actions">${actions}</div>
    ${details ? `<div class="sub">${details}</div>` : ""}</li>`;
}

function androidRow(info, run, id, local, disabled, esc, startStyle) {
  const android = run?.android;
  if (!info && !android) return "";
  const active = android && run.running;
  const rowBusy = local.busyAndroid && local.busy;
  const emulators = info?.emulators || [];
  const reason = info?.reason || local.statusError || (!info && "Checking for Android emulators…");
  const phones = info?.phones || [];
  const blocked = disabled || run?.running || reason || (!emulators.length && !phones.some(phone => phone.state === "device" && !info.phoneReason));
  const deviceRows = phones.map(phone => {
    const help = phone.state === "unauthorized" ? "Unlock the phone and accept the USB debugging prompt." :
      phone.state === "offline" ? "Turn on Developer options and debugging on the phone, then reconnect it." : "";
    return `<label class="pick"><input type="checkbox" data-try-phone="${esc(phone.serial)}" ${local.phones.has(phone.serial) ? "checked" : ""} ${disabled || run?.running || reason || help || info.phoneReason ? "disabled" : ""}> ${esc(phone.name)} (${esc(phone.connection)}, ${esc(phone.serial)})</label>${help ? `<p class="hint">${help}</p>` : ""}`;
  }).join("");
  const results = [...(android?.phones || []), ...(android?.emulatorProgress ? [{ name: android.name, serial: android.serial, progress: android.emulatorProgress }] : [])];
  return `<li data-key="target-android"><div><label for="try-android-${id}"><strong>Android emulator and connected devices</strong></label>
    <select id="try-android-${id}" data-keep="try-android-${id}" ${blocked ? "disabled" : ""}>
      ${!active && emulators.length ? emulators.map(device => `<option value="${esc(device.name)}" ${device.name === android?.name ? "selected" : ""}>${esc(device.name)}${device.running ? " (open)" : ""}</option>`).join("")
        : ""}
      <option value="" ${active && !android.name || !emulators.length ? "selected" : ""}>No emulator</option>
      ${active && android.name ? `<option selected>${esc(android.name)}</option>` : ""}
    </select>
    ${deviceRows ? `<details class="adv" data-live open><summary>Connected phones and tablets</summary><div class="prose">${deviceRows}</div></details>` : ""}
    ${phones.length && info.phoneReason ? `<p class="hint">${esc(info.phoneReason)}</p>` : !phones.length && !active ? '<p class="hint">To add a phone, turn on Developer options and USB or wireless debugging, connect it, then press Check again.</p>' : ""}
    ${results.map(phone => `<p class="hint prose">${esc(phone.name)} (${esc(phone.serial)}): ${esc(phone.progress)}</p>`).join("")}</div>
    <div class="hint"${local.busy && !rowBusy ? "" : ' role="status"'}>${rowBusy ? esc(rowBusy) : local.busy ? "" : active ? `<strong>${esc(run.step || run.reason)}</strong> ${elapsedSpan(run, esc)}`
      : esc(reason || (android && run.step ? run.step : "Pick phones, an emulator, or both to build and open the app."))}</div>
    <div class="row-actions">${active ? `<button class="quiet" data-try-stop ${disabled}>Stop</button>`
      : `<button class="${blocked ? "quiet" : startStyle()}" data-try-android ${blocked ? "disabled" : ""}>Build and try</button>
         <button class="quiet" data-try-recheck ${disabled || local.loading ? "disabled" : ""}>Check again</button>`}</div></li>`;
}

function connectedDevices(local, run, project, projectId, esc, disabled, launchCheck, installStyle) {
  const configured = deviceTarget(project);
  if (!configured) return "";
  const active = run?.running || local.busy;
  const installDisabled = active || disabled ? " disabled" : "";
  const names = run?.running && run.devices?.map(device => device.name);
  const activity = names?.length ? "Building for " + new Intl.ListFormat("en").format(names) : "";
  const again = run?.running && run.devices?.some(device => device.status === "installed") ? " again" : "";
  const canClean = Boolean(configured.clean_flag?.trim());
  const buildFailure = !run?.running && run?.devices && !run.clean && run.build_failure;
  const retryClean = buildFailure && canClean;
  const times = project.build_times?.[configured.name];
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
  if (failed) picker = `<p class="hint">${esc(failed)}</p>`;
  else if (!targets.length) picker = `<p class="empty">${local.targets ? "No connected devices. Connect an iPhone or iPad with a cable or on the same Wi-Fi, unlock it, then wait a moment." : "Checking for connected devices…"}</p>`;
  else picker = `<p class="hint">Pick one or more devices. Foreman builds once for the first device you pick and installs that build on each device in order.</p>
      <ul class="rows flat cols">${targets.map(d => {
        const progress = run?.devices?.find(device => device.id === d.id);
        const busy = !d.pickable || active ? "disabled" : disabled;
        return `<li data-key="device-${esc(d.id)}"><div><label class="pick">
          <input type="checkbox" data-keep="try-device-${esc(d.id)}" data-try-device="${esc(d.id)}" ${local.devices.has(d.id) ? "checked" : ""} ${busy}> ${esc(d.name)}</label>
          <p class="hint">${esc([d.model, hints[d.status]].filter(Boolean).join(". "))}</p></div>
          <div><span class="state tone-${d.pickable ? "quiet" : "wait"}">${esc(d.status)}</span></div>
          <div>${progress ? installStatus(progress) : ""}</div>
          <div class="row-actions"><button class="quiet" data-try-install data-try-one="${esc(d.id)}" aria-label="Install on ${esc(d.name)}" ${busy}>Install</button></div></li>`;
      }).join("")}</ul>`;
  function installStatus(d) {
    const building = run.running && run.step === "Building" && d.status === "waiting";
    return `<span class="state tone-${d.status === "failed" ? "bad" : d.status === "installed" ? "good" : "quiet"}">${building ? "building" : esc(d.status)}</span>${d.message ? `<p class="hint">${esc(d.message)}</p>` : ""}`;
  }
  const latest = run?.running && run.devices && run.output?.trim().split(/[\r\n]/).at(-1)?.trim();
  const missing = run?.devices?.filter(device => failed || !targets.some(d => d.id === device.id));
  return `<section id="try-devices" class="stack"><h3>Connected devices</h3>
    <div class="actions"><button class="quiet" data-try-recheck${checking ? " disabled" : ""}>Check again</button> <span class="hint" role="status">${checking ? "Checking…" : ""}</span></div>
    ${picker}
    ${missing?.length ? `<ul class="rows flat">${missing.map(d => `<li><strong>${esc(d.name)}</strong> ${installStatus(d)}</li>`).join("")}</ul>` : ""}
    ${run?.devices && (!local.busy || local.install) && (!run.running || run.step) ? `<p class="hint" role="status"><strong>${esc(run.step || (run.exit === 0 ? "Done" : run.reason))}</strong>
      ${run.running ? elapsedSpan(run, esc) : ""}
      ${run.running && estimate ? `This usually takes about ${duration(estimate.ms)}.` : ""}
      ${run.commit ? `Building commit <code>${esc(run.commit.slice(0, 8))}</code>.` : ""}
      ${run.running ? `You can install${again} when it finishes.` : ""}</p>` : ""}
    ${latest ? `<p class="hint try-latest">${esc(latest)}</p>` : ""}
    <div class="actions"><button class="${retryClean ? "quiet" : installStyle}" data-keep="try-install" data-try-install${installDisabled}>${count && !launchCheck
      ? `Install on ${count} ${count === 1 ? "device" : "devices"}` : "Install on selected devices"}</button>
      ${canClean ? `<button class="${retryClean ? installStyle : "quiet"}" data-keep="try-install-clean" data-try-install="clean"${installDisabled}>Clean build and install</button>` : ""}</div>
      ${activity && (!local.busy || local.install) && !run.step ? `<p class="hint" role="status">${esc(activity)}. You can install${again} when it finishes.</p>` : ""}
      ${canClean ? "" : `<p class="hint">To offer a clean build, set the device target’s clean build flag in <a href="/p/${esc(encodeURIComponent(projectId))}/settings?section=release">Project settings</a>.</p>`}
      ${last ? `<p class="hint">Last install ${duration(last.ms)} (${last.clean ? "clean build" : "incremental"})${!last.clean && times.clean ? `, last clean build ${duration(times.clean.ms)}` : ""}.</p>` : ""}
    ${local.installError ? `<p class="inline-error" role="alert">${esc(local.installError)}</p>` : ""}
    ${buildFailure ? `<p class="inline-error prose" role="alert">${esc(buildFailure)}</p>` : ""}
  </section>`;
}

export function tryHtml(task, project, { esc, webLinks, folderPath, pending }) {
  if (!visible(task)) return "";
  const local = session(task.id);
  const id = esc(task.id), run = local.install && task.trying?.since === local.install.previous ? local.install : task.trying?.target ? task.trying : local.run ?? task.trying;
  const blockingTry = run?.running && run.queued && run.reason?.startsWith("Waiting for your open Try it of ") && run.waiting_for;
  const targets = (project?.try || []).filter(t => !t.full?.includes("{device}"));
  const statuses = new Map((local.targets || []).filter(t => !t.device && !t.android).map(target => [target.name, target]));
  const disabled = local.busy || pending ? "disabled" : "";
  const check = task.launch_check;
  const deviceFirst = task.state === "ready" && check?.target && check.target === deviceTarget(project)?.name;
  let primaryAvailable = !deviceFirst;
  const startStyle = () => {
    if (!primaryAvailable) return "quiet";
    primaryAvailable = false;
    return "primary";
  };
  const rows = targets.map(target => targetRow(target, statuses.get(target.name), run, project, local, disabled, esc, startStyle, task.project)).join("")
    + androidRow(local.targets?.find(target => target.android), run, id, local, disabled, esc, startStyle);
  const devices = connectedDevices(local, run, project, task.project, esc, disabled, deviceFirst, deviceFirst || primaryAvailable ? "primary" : "quiet");
  const otherRun = run && !run.android && !run.devices && !targets.some(t => t.name === run.target);
  const rowHasProgress = local.install || local.busyAndroid || targets.some(t => t.name === local.busyTarget);
  const progress = local.busy ? (rowHasProgress ? "" : local.busy)
    : otherRun && (run.step || run.reason || (run.running ? "Running the command…" : run.exit === 0 ? "Done" : ""));
  const steps = task.check_steps || [];
  const prefix = /^(On your screen:\s*)?(On a test copy \(Try it\)\s*[:,]\s*)?/;
  const first = steps[0]?.match(prefix)[0];
  const shared = first && steps.every(step => step.match(prefix)[0] === first) ? first : "";
  const hint = shared ? (shared.includes("(Try it)") ? "On a test copy" : "On your screen") + ": tick each item after you check it." : "Tick each item after checking it on the target.";
  return `<section id="try-it" data-try-task="${id}" class="stack">
    <h2>Try it</h2>
    ${launchWaitingCard(task.launch_waiting, esc)}
    ${blockingTry ? `<div class="card"><p class="hint" role="status">${esc(run.reason)}</p>
      <button class="quiet" type="button" data-try-stop="${esc(blockingTry)}" ${disabled}>Stop it and start this one</button></div>` : ""}
    ${task.feature_work?.action === "try" && task.base ? `<p class="hint">Branch commit <code>${esc(task.base.slice(0, 8))}</code></p>` : ""}
    ${local.copy?.behind ? `<div class="card"><strong>${esc(local.copy.branch)} has newer commits (${esc(local.copy.latest.slice(0, 8))}) than this Try it copy (${esc(local.copy.commit.slice(0, 8))}).</strong>
      <p class="hint">Refresh to open a Try it copy at the latest commit.</p><button class="quiet" data-try-refresh ${disabled}>Refresh the copy</button></div>` : ""}
    ${deviceFirst ? devices : ""}
    ${deviceFirst && targets.length ? '<p class="hint">Simulator builds here do not install the release build on your phone.</p>' : ""}
    ${progress ? `<p class="hint" role="status">${esc(progress)}</p>` : ""}
    ${rows ? `<div class="card"><ul class="rows flat cols">${rows}</ul></div>` : project?.try?.length ? "" : `<p class="empty">No targets are set up. <a href="/p/${esc(task.project)}/settings">Add a Try it command in Project settings</a>.</p>`}
    ${run?.running && !run.android && (run.devices || !targets.some(t => t.name === run.target)) ? `<button class="quiet" data-try-stop ${disabled}>Stop</button>` : ""}
    ${deviceFirst ? "" : devices}
    ${buildLog(local, run, id, esc, webLinks)}
    ${local.error ? `<p class="inline-error" role="alert">${esc(local.error)}</p>` : ""}
    ${steps.length || task.watch_for?.length ? `<div class="card"><h3>What to check</h3><p class="hint">${hint}</p>
      <ul class="rows flat try-checks">${steps.map((step, i) => `<li><label class="pick"><input type="checkbox" data-try-check="${i}" data-keep="try-check-${id}-${i}" ${local.checked.has(step) ? "checked" : ""}> <span>${esc(shared ? step.slice(shared.length).replace(/^./u, letter => letter.toUpperCase()) : step)}</span></label></li>`).join("")}</ul>
      ${task.watch_for?.length ? `<details class="adv" id="try-watch-for"><summary>Also watch for</summary><ul>${task.watch_for.map(item => `<li>${esc(item)}</li>`).join("")}</ul></details>` : ""}</div>` : ""}
    ${task.state === "ready" && !task.feature_work ? `<div class="card form"><h3>Then</h3><div><label for="try-note-${id}">Note for changes</label><textarea id="try-note-${id}" data-keep="try-note-${id}" rows="3"></textarea><p class="hint">Choose Accept and land when you’re happy with the result. Ask for changes sends your note and any unticked checks.</p></div>
      <div class="actions"><button class="quiet" data-act="accept" data-task="${id}" ${disabled}>Accept and land</button><button class="quiet" data-try-send ${disabled}>Ask for changes</button></div></div>` : ""}
    ${task.worktree ? `<details class="adv" id="try-command"><summary>Run a command in this task’s copy</summary><div class="form">
      <div><label for="try-cmd-${id}">Command</label><div class="field-row"><input id="try-cmd-${id}" class="path" data-keep="try-cmd-${id}" placeholder="for example: just sim-package" ${run?.running ? "disabled" : ""}><button class="quiet" data-try-run ${run?.running ? "disabled" : disabled}>Run it</button></div>
      <p class="hint">Runs in this working folder. Open Watch the build to see the output.</p>${folderPath(task.worktree)}</div></div></details>` : ""}
  </section>`;
}

export function handleTryClick(event, { api, current, refreshAll, act, go }) {
  const button = event.target.closest("[data-try-phone], [data-try-device], [data-try-install], [data-try-recheck], [data-try-refresh], [data-try-check], [data-try-start], [data-try-android], [data-try-stop], [data-try-run], [data-try-send]");
  if (!button) return false;
  const id = button.closest("[data-try-task]").dataset.tryTask;
  const local = session(id), task = current.data.task;
  if (button.hasAttribute("data-try-recheck")) {
    loadTryTargets(task, current.project, { api, control: button, paint: () => { if (current.data?.task?.id === id) current.paint(); } }, true);
  } else if (button.hasAttribute("data-try-phone")) {
    if (button.checked) local.phones.add(button.dataset.tryPhone);
    else local.phones.delete(button.dataset.tryPhone);
  } else if (button.hasAttribute("data-try-device")) {
    delete local.installError;
    if (button.checked) local.devices.add(button.dataset.tryDevice);
    else local.devices.delete(button.dataset.tryDevice);
    current.paint();
  } else if (button.hasAttribute("data-try-check")) {
    const step = task.check_steps[button.dataset.tryCheck];
    if (button.checked) local.checked.add(step);
    else local.checked.delete(step);
  } else if (button.hasAttribute("data-try-send")) {
    const note = document.getElementById("try-note-" + id).value;
    delete local.error;
    const message = sendBackNote(note, task.check_steps || [], local.checked);
    if (message) void act(id, "request-changes", message, button);
    else { local.error = "Write a short note about what should change."; current.paint(); }
  } else {
    if (local.busy) { actionMessage(button, "Wait for the current Try it action to finish."); return true; }
    const stop = button.hasAttribute("data-try-stop");
    const actionId = stop ? button.dataset.tryStop || id : id;
    const custom = button.hasAttribute("data-try-run");
    const command = custom && document.getElementById("try-cmd-" + id).value.trim();
    if (custom && !command) { local.error = "Enter a command to run in this task’s copy."; current.paint(); return true; }
    const install = button.hasAttribute("data-try-install");
    if (install) {
      if (task.trying?.running) { actionMessage(button, "Wait for Try it to finish before installing."); return true; }
      local.installError = !button.dataset.tryOne && !local.devices.size ? "Pick at least one connected device before installing." : "";
      if (local.installError) { current.paint(); return true; }
    }
    const android = button.hasAttribute("data-try-android");
    const emulator = android && document.getElementById("try-android-" + id).value;
    const phones = android ? (local.targets?.find(target => target.android && !target.phoneReason)?.phones || []).filter(phone => phone.state === "device" && local.phones.has(phone.serial)).map(phone => phone.serial) : [];
    if (android && !emulator && !phones.length) { local.error = "Pick a phone or an emulator before building."; current.paint(); return true; }
    const clean = button.dataset.tryInstall === "clean";
    const body = install ? { devices: button.dataset.tryOne ? [button.dataset.tryOne] : [...local.devices], ...(clean ? { clean } : {}) } : stop ? (actionId === id ? {} : { next: id }) : custom ? { command } : android ? { android: emulator, phones } : { target: button.dataset.tryStart, ...(button.dataset.mode ? { mode: button.dataset.mode } : {}) };
    if (body.devices) local.install = {
      previous: task.trying?.since, since: new Date().toISOString(), running: true, step: "Installing…", clean,
      devices: body.devices.map(id => ({ id, name: local.targets?.find(d => d.id === id)?.name || id, status: "waiting" })),
    };
    const refresh = button.hasAttribute("data-try-refresh");
    const run = task.trying ?? local.run;
    local.busyTarget = stop ? run?.target : button.dataset.tryStart;
    local.busyAndroid = android || (stop && Boolean(run?.android));
    local.busy = stop ? "Stopping Try it…" : refresh ? "Refreshing the copy…" : install ? "Installing…" : "Starting Try it…";
    delete local.error;
    current.paint();
    void api(`/api/tasks/${encodeURIComponent(actionId)}/try${stop ? "/stop" : refresh ? "/refresh" : ""}`, { method: "POST", body, action: { control: button, busy: local.busy, managed: true } })
      .then(({ task: updated }) => {
        if (refresh) go("/t/" + encodeURIComponent(updated.id));
        else if (actionId === id && updated && current.data?.task?.id === id) {
          current.data.task.trying = updated.trying;
          local.run = updated.trying;
        }
      })
      .catch(error => {
        local[install ? "installError" : "error"] = error.message || "Try it could not start. Try again.";
      })
      .finally(() => { local.busy = false; delete local.install; delete local.busyTarget; delete local.busyAndroid;
        if (current.data?.task?.id === id) current.paint();
        void refreshAll(); });
  }
  return true;
}
