import { api, esc } from "./view-helpers.js";

function stepMarker(complete, current) {
  const color = complete ? "--done" : current ? "--accent" : "--line";
  const icon = complete ? '<path d="m6 12 4 4 8-9" fill="none" stroke="var(--accent-ink)" stroke-width="2" pathLength="1" stroke-dasharray="1"/>'
    : current ? '<circle cx="12" cy="12" r="4" fill="var(--accent)"/>' : "";
  return `<svg${complete ? ' class="setup-check"' : ""} width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
    <circle cx="12" cy="12" r="11" stroke="var(${color})" stroke-width="2" fill="${complete ? "var(--done)" : "none"}"/>${icon}</svg>`;
}
const settingsLink = '<a href="/settings?section=agents">Review in Settings</a>';
const details = (summary, html) => `<details class="adv"><summary>${summary}</summary>${html}</details>`;

const localHint = '<p class="hint">Open setup on the Mac running Foreman to make this change.</p>';
const actionButton = (action, label, style = "primary") => `<button type="button" class="${style}" data-setup-action="${action}">${label}</button>`;

function providerLine(name, row, local, job, style) {
  const state = !row.on ? "Turned off" : row.installed === false ? "Missing" : row.problem === "auth" ? "Installed, sign-in needed"
    : row.signed_in ? "Installed and signed in" : "Sign-in unknown";
  const step = name.toLowerCase(), active = job?.step === step ? job : null;
  let action = "";
  if (local && row.on) {
    if (row.installed === false || active?.state === "running" || !row.usable && ["failed", "needs you"].includes(active?.state)) {
      action = fixAction(step, { label: "Install " + name }, active, style);
      if (!active) action += `<p class="hint">Install ${name} on this Mac, then sign in with your subscription.</p>`;
    } else if (row.problem === "auth") {
      action = actionButton(step, "Sign in to " + name, style) + '<p class="hint">Terminal opens with the sign-in command. Choose your subscription, finish there, then come back here.</p>';
      if (active?.state === "done") action = `<p role="status">${esc(active.message)}</p>` + action;
    }
  }
  return `<li><strong>${name}</strong>: ${state}${row.on && row.problem && !["auth", "missing"].includes(row.problem) ? ". " + esc(row.why) : ""}${action ? `<div>${action}</div>` : ""}</li>`;
}

function recommendedBody(rec, result) {
  const { fields, quickChangeLimits, customLimits, quickChangesOff } = rec;
  const missing = fields.some(row => row.state === "missing"), changed = fields.filter(row => row.state === "different");
  const status = missing ? "Some settings still need a value." : changed.length ? "In place, with your own choices." : "The recommended settings are already in place.";
  const kept = result?.kept ?? [];
  const choices = kept.map(line => `<li>Kept your choice: ${esc(line)}. ${settingsLink}</li>`).join("");
  const limits = `Quick changes can touch up to ${esc(quickChangeLimits.lines)} lines across ${esc(quickChangeLimits.files)} files.
    These limits apply to projects without their own limits.`;
  return `<p>${status}</p>${details("See what this sets", `<ul>${fields.map(row => `<li>${esc(row.label)}: ${esc(row.recommended)}</li>`).join("")}</ul>
    <p>Tokens measure the text an agent reads and writes.</p><p>${limits}</p>${customLimits.length ? `<p>Projects with their own limits: ${esc(customLimits.join(", "))}.</p>` : ""}
    ${quickChangesOff.length ? `<p>Quick changes are off for ${esc(quickChangesOff.join(", "))}.</p>` : ""}`)}
    ${missing || changed.length ? '<button type="button" class="primary" id="setup-defaults">Use the recommended settings</button><p class="hint">Fill in missing values and keep your own choices.</p>' : ""}
    <div role="status">${result ? (result.applied.length ? `<p>Filled in:</p><ul>${result.applied.map(value => `<li>${esc(value)}</li>`).join("")}</ul>` : "<p>Nothing needed filling in.</p>") : ""}
    ${choices ? `<ul>${choices}</ul>` : ""}</div>`;
}

function fixAction(step, fix, active, style = "primary") {
  const command = active?.command || fix?.command;
  const copy = `<button type="button" class="quiet" data-copy="${esc(command)}">Copy command</button>`;
  const output = active?.output ? `<pre class="log" data-log="setup" tabindex="0" aria-label="Command output"><code>${esc(active.output)}</code></pre>` : "";
  const message = active?.message || fix?.next;
  const failed = active?.state === "failed";
  const note = message ? `<p class="${failed ? "inline-error" : "hint"} setup-message" role="${failed ? "alert" : "status"}">${esc(message)}</p>` : "";
  const showCommand = command ? `<pre class="setup-message"><code>${esc(command)}</code></pre>` : "";
  if (active?.state === "done" && active.verified) return note;
  if (active?.state === "running") return `${showCommand}<p role="status">Running…</p>${output}`;
  const commandHtml = showCommand && !failed && ["git", "node"].includes(step) ? details("Details", showCommand) : showCommand;
  if (active?.state === "needs you") return commandHtml + note + copy;
  return `${commandHtml}${note}${failed ? output : ""}
    ${failed && fix?.next ? `<p class="hint">${esc(fix.next)}</p>` : ""}
    ${fix?.label || failed ? `<button type="button" class="${style}" data-setup-fix="${step}">${failed ? "Try again" : esc(fix?.label)}</button>` : ""}
    ${fix?.installs === false ? copy : ""}`;
}

function macBody(mac, local, job, error, restart, login) {
  const status = `<p>Node ${esc(mac.node)} ${mac.nodeReady ? "is ready" : "needs an update to version 26 or newer"}. ${mac.git ? "Git is installed." : "Git is missing."}</p>`;
  if (!local) return status + localHint;
  const paths = mac.path ? details("Node paths", `<p>Foreman runs <code class="file">${esc(mac.path)}</code>.</p>` +
    (login?.node ? `<p>The login item uses <code class="file">${esc(login.node)}</code>.</p>` : "")) : "";
  const step = job?.state === "running" && ["node", "git"].includes(job.step) ? job.step : mac.fix?.git ? "git" : mac.fix?.node && !restart ? "node" : "";
  const action = step ? fixAction(step, mac.fix?.[step], job?.step === step ? job : null) : "";
  const order = mac.fix?.git && mac.fix?.node ? '<p class="hint">Install Git first. When it is ready, you can update Node here.</p>' : "";
  let change = "";
  if (restart) {
    const repair = restart.login === "old";
    const hint = mac.nodeReady ? "Update your login item to use the same Node as Foreman."
      : repair ? "Your login item uses the old Node. Update it and restart Foreman in one step." : "The new Node is installed. Restart Foreman to use it.";
    change = `<p class="hint">${hint}</p>` +
      actionButton(repair ? "repair" : "restart", repair ? "Start at login with the new Node" : "Restart Foreman", step ? "quiet" : "primary");
  }
  return status + order + action + change + paths + (error ? `<p class="inline-error" role="alert">${esc(error)}</p>` : "");
}

export function setupHtml(status, result, job, error) {
  const { mac, providers, projects, firstProject, copies, login, extras, recommended, ready } = status;
  const available = ["Claude", "Codex"].filter(name => providers[name.toLowerCase()].usable);
  const agents = available.length;
  const projectUrl = id => id ? "/p/" + encodeURIComponent(id) + "/settings?section=connections" : "/projects/new";
  const extraLink = (name, project) => `<a href="${projectUrl(project || firstProject)}">${firstProject ? name + " settings" : "Add a project for " + name}</a>`;
  const defaultsReady = !recommended.fields.some(row => row.state === "missing");
  const macState = !mac.git ? "Git is missing" : status.local && status.restart ? (mac.nodeReady ? "Update start at login" : "Restart Foreman to use the new Node")
    : !mac.nodeReady ? "Node needs an update" : `Node ${esc(mac.node.split(".")[0])} and Git are ready`;
  const claudeLine = providerLine("Claude", providers.claude, status.local, job, "primary");
  const codexLine = providerLine("Codex", providers.codex, status.local, job, claudeLine.includes('class="primary"') ? "quiet" : "primary");
  const agentSettingsStyle = (claudeLine + codexLine).includes('class="primary"') ? "quiet" : "board-primary";
  const steps = [
    ["mac", "This Mac", macState, mac.nodeReady && mac.git, "Node runs the board on this Mac. Git gives each task a separate copy of your code.",
      macBody(mac, status.local, job, error, status.restart, login)],
    ["agents", "Agents", agents ? available.join(" and ") + " available" : "No agent available yet", agents > 0, "Claude and Codex use your subscriptions, never API keys. One signed-in agent can take your first task.",
      `<ul>${claudeLine}${codexLine}</ul>
      ${agents === 1 ? "<p>Foreman still works with one agent. Reviews use another model or a fresh session with that agent. When it hits a limit, work waits.</p>" : ""}
      <a class="btn ${agentSettingsStyle}" href="/settings?section=agents">Check agents in Settings</a>${!status.local ? localHint : ""}`],
    ["project", "First project", projects ? `${projects} ${projects === 1 ? "project" : "projects"} connected` : "No projects yet", projects > 0, "A project connects a local Git folder to the board. It gives your first task a place to run.",
      `<a class="btn board-primary" href="/projects/new">Add a project</a><p class="hint">Choose a folder or paste a git link to download the project. Review what Foreman finds, then save it. Return to this checklist from Settings.</p>`],
    ["defaults", "Recommended settings", defaultsReady ? "Settings in place" : "Some values are missing", defaultsReady,
      "These settings choose who plans, codes and reviews. Limits keep a task from using too much time or too much of your subscription.", recommendedBody(recommended, result)],
    ["copies", "Working copies", ({ excluded: "Excluded from Time Machine", included: "Time Machine backs up this folder", unknown: "Backup status unknown" })[copies.backup], copies.backup === "excluded", "Agents work in disposable copies so your own checkout stays untouched. Excluding these folders keeps them out of your backups.",
      `<p><code class="file">${esc(copies.folder)}</code></p>
      ${details("Check the backup setting", `<p>${esc(copies.advice)}.</p>`)}
      <button class="primary" data-copy="${esc(copies.folder)}">Copy folder path</button>`],
    ["login", "Start at login", login === null ? "Start-at-login status is unavailable" : login.active ? "Start at login is on" : login.installed ? "Installed, but the login item is inactive" : "Start at login is off", login?.active === true, "Foreman can open when you sign in to your Mac. Your board will be available without starting it in Terminal.",
      login?.active ? "" : !status.local ? localHint : actionButton("login", "Turn on start at login") +
        '<p class="hint">Foreman will open automatically each time you log in to this Mac.</p>'],
    ["extras", "Optional extras", `${Object.values(extras).filter(Boolean).length} of 3 set up`, Boolean(extras.jira && extras.telegram && extras.gitleaks),
      "These tools connect tickets, send updates and check code for secrets. You can add any of them when you need it.",
      details("Check optional connections", `<ul><li><strong>Jira</strong>: ${extras.jira ? "Set up" : "Not set up"}. Bring tickets onto your board. ${extraLink("Jira", extras.jira)}</li>
      <li><strong>Telegram</strong>: ${extras.telegram ? "Set up" : "Not set up"}. Get a message when a task needs you. ${extraLink("Telegram", extras.telegram)}</li>
      <li><strong>Secrets scan</strong>: ${extras.gitleaks ? "Set up" : "Not set up"}. Gitleaks checks changes for accidentally included secrets. <a href="https://github.com/gitleaks/gitleaks#installing">Gitleaks installation guide</a></li></ul>`) + `<a class="btn board-primary" href="${projectUrl(firstProject)}">${firstProject ? "Open connection settings" : "Add a project"}</a>`],
  ];
  const required = steps.slice(0, 3);
  const next = result ? "defaults" : steps.find(step => !step[3])?.[0];
  const row = ([id, title, state, complete, description, body]) => `<details class="adv setup-step" id="setup-step-${id}" name="setup-steps"${id === next ? " open" : ""}>
    <summary${id === next ? ' class="is-current"' : ""}>${stepMarker(complete, id === next)} <strong>${title}</strong> <span class="setup-state">${state}</span></summary>
    <div class="prose"><p>${description}</p>${body}</div></details>`;
  const groups = `<div class="card"><h2>To get started</h2>${required.map(row).join("")}
    <details class="adv" id="setup-later"${ready || result ? " open" : ""}><summary><h2>Later</h2></summary>${steps.slice(3).map(row).join("")}</details></div>`;
  const done = required.filter(step => step[3]).length;
  const progress = `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke-width="3" aria-hidden="true">
    <circle cx="12" cy="12" r="9" stroke="var(--line)"/>
    <circle class="setup-ring" cx="12" cy="12" r="9" stroke="var(--accent)" pathLength="3" stroke-dasharray="3" stroke-dashoffset="${3 - done}" transform="rotate(-90 12 12)"/></svg>`;
  return `<div class="setup-list"><header class="setup-header"><svg class="setup-mark" width="24" height="24" aria-hidden="true"><rect width="100%" height="100%" rx="5" fill="var(--accent)"/></svg>
    <h1>${ready ? "You're set up." : "Set up Foreman"}</h1>
    ${ready ? "" : '<p class="lede">Welcome! Foreman is a local board that hands coding tasks to Claude and Codex on your subscriptions, checks their work and waits for you to accept it.</p>'}
    ${ready ? "" : `<div class="setup-progress actions flush">${progress}<span>${done} of 3 done</span></div>`}
    ${ready ? '<a class="btn board-primary" href="/">Go to the board</a>' : ""}
    </header>${ready ? `<details class="adv"${result ? " open" : ""}><summary>Setup checklist</summary>${groups}</details>` : groups}</div>`;
}

export function setupActionReady(action, target, status, stable = target) {
  if (action === "login") return status.login?.active;
  if (status.mac.path !== target || !status.mac.nodeReady) return false;
  return action === "restart" || status.login?.active && status.login.node === stable;
}

export async function waitForSetup({ call, wait, current, ready, tries = 60 }) {
  for (let i = 0; i < tries && current(); i++) {
    await wait(2000);
    if (!current()) return {};
    try {
      const status = await call("/api/setup");
      if (ready(status)) return { status };
    } catch { /* The old process can stop before the new one answers. */ }
  }
  return { message: "Foreman hasn't confirmed the change yet. Reopen setup to check its status." };
}

export const setup = {
  async load() {
    const ui = await import("./app.js");
    if (ui.current !== this) return;
    const { view, patch } = ui;
    document.title = "Set up Foreman — Foreman";
    let status, result, job, error, timer, revision = 0, starting = false, refreshAgents = "";
    let lastReady, celebrated = false;
    const paint = () => {
      const previous = new Set([...view.querySelectorAll(".setup-step:has(.setup-check)")].map(step => step.id));
      const hadSteps = Boolean(view.querySelector(".setup-step"));
      const macFinished = view.querySelector("#setup-step-mac[open]") && !previous.has("setup-step-mac") && status.mac.nodeReady && status.mac.git;
      patch(view, setupHtml(status, result, job, error), undefined, true);
      if (macFinished && !status.ready) {
        const next = view.querySelector(".setup-step:not(:has(.setup-check))");
        if (next) next.open = true;
      }
      for (const fix of view.querySelectorAll("[data-setup-fix]")) {
        fix.disabled = job?.state === "running";
        fix.onclick = () => start(fix);
      }
      for (const button of view.querySelectorAll("[data-setup-action]")) button.onclick = () => perform(button);
      const defaults = view.querySelector("#setup-defaults");
      if (defaults) defaults.onclick = apply;
      if (hadSteps && window.matchMedia?.("(prefers-reduced-motion: no-preference)").matches) {
        if (lastReady === false && status.ready && !celebrated) {
          view.querySelector(".setup-mark")?.animate?.([{ transform: "scale(.9)" }, { transform: "scale(1)" }], 320);
        }
        for (const mark of view.querySelectorAll(".setup-check")) {
          if (!previous.has(mark.closest(".setup-step").id)) mark.lastElementChild.animate?.([{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }], 240);
        }
      }
      if (lastReady === false && status.ready) celebrated = true;
      lastReady = status.ready;
    };
    const refresh = async (full = true) => {
      if (starting || ui.current !== this) return;
      clearTimeout(timer);
      const request = ++revision;
      try {
        const latest = await api("/api/setup/fix");
        const agentDone = latest?.state === "done" && ["claude", "codex"].includes(latest.step) && (job?.state !== "done" || job.step !== latest.step);
        const probe = refreshAgents || agentDone;
        const next = full || latest?.state !== "running" ? await api(`/api/setup${probe ? "?agents=1" : ""}`) : status;
        if (ui.current !== this || request !== revision) return;
        if (probe && latest?.state !== "running" && next.providers[refreshAgents]?.problem !== "auth") refreshAgents = "";
        status = next;
        job = latest;
        error = "";
        paint();
      } catch (ex) {
        if (ui.current !== this || request !== revision) return;
        if (!status) throw ex;
        error = ex.message;
        paint();
      }
      if (job?.state === "running") timer = setTimeout(() => refresh(false), 1000);
    };
    const start = async button => {
      if (starting) return;
      starting = button.disabled = true;
      ++revision;
      clearTimeout(timer);
      const step = button.dataset.setupFix;
      try {
        job = await api("/api/setup/fix", { method: "POST", body: { step } });
        if (["claude", "codex"].includes(step)) refreshAgents = step;
      } catch (ex) {
        if (ui.current !== this) return;
        if (ex.status !== 409) {
          job = { step, state: "failed", message: ex.message };
          paint();
          return;
        }
      } finally { starting = false; }
      if (ui.current !== this) return;
      paint();
      await refresh(job?.state !== "running");
    };
    const perform = async button => {
      if (starting) return;
      const action = button.dataset.setupAction, target = status.restart?.target, stable = status.restart?.node;
      const signIn = action === "claude" || action === "codex";
      const feedback = document.createElement("p");
      feedback.className = "hint";
      feedback.setAttribute("role", "status");
      button.parentNode.querySelector("[data-setup-feedback]")?.remove();
      feedback.dataset.setupFeedback = "";
      button.after(feedback);
      starting = button.disabled = true;
      ++revision;
      clearTimeout(timer);
      try {
        if (signIn) {
          await api("/api/setup/sign-in", { method: "POST", body: { agent: action } });
          refreshAgents = action;
          feedback.textContent = "Finish signing in through Terminal, then return here.";
        } else {
          const restart = action === "restart", repair = action === "repair";
          await api(`/api/${restart ? "setup/restart" : "settings/login-item"}`, { method: "POST",
            body: restart ? {} : { setup: true, enabled: true, node: repair ? target : undefined } });
          feedback.textContent = action === "login" ? "Checking start at login…" : "Foreman is restarting…";
          const result = await waitForSetup({ call: api, wait: ms => new Promise(done => setTimeout(done, ms)), current: () => ui.current === this,
            ready: s => setupActionReady(action, target, s, stable) });
          if (ui.current !== this) return;
          if (result.status) { status = result.status; job = null; paint(); }
          else feedback.textContent = result.message;
        }
      } catch (ex) {
        feedback.className = "inline-error";
        feedback.setAttribute("role", "alert");
        feedback.textContent = ex.message + " Try again.";
      } finally {
        starting = button.disabled = false;
        if (signIn && !document.hidden && document.hasFocus() && feedback.className === "hint") void refresh();
        else if (ui.current === this && job?.state === "running") timer = setTimeout(() => refresh(false), 1000);
      }
    };
    const apply = async () => {
      const button = view.querySelector("#setup-defaults");
      button.disabled = true;
      try {
        result = await api("/api/setup/defaults", { method: "POST" });
        const latest = await api("/api/setup");
        if (ui.current !== this) return;
        status = latest;
        paint();
        const step = view.querySelector("#setup-step-defaults");
        for (let group = step; group; group = group.parentElement.closest("details")) group.open = true;
        const next = view.querySelector("#setup-defaults");
        (next || step?.querySelector("summary"))?.focus();
      } catch (error) {
        if (ui.current === this) view.querySelector("#setup-step-defaults [role=status]").textContent = error.message + " Try the button again.";
      } finally { button.disabled = false; }
    };
    await refresh();
    if (ui.current !== this) return;
    const focus = () => { if (!document.hidden) void refresh(); };
    window.addEventListener("focus", focus);
    document.addEventListener("visibilitychange", focus);
    this.cleanup = () => {
      clearTimeout(timer);
      window.removeEventListener("focus", focus);
      document.removeEventListener("visibilitychange", focus);
    };
  },
  unmount() { this.cleanup?.(); },
};
