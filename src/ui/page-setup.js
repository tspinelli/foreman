import { api, esc } from "./view-helpers.js";

const check = '<svg class="setup-check" width="18" height="18" viewBox="0 0 20 20" aria-hidden="true"><path d="m3 10 4 4 10-10" fill="none" stroke="currentColor" stroke-width="2" pathLength="1" stroke-dasharray="1"/></svg>';
const settingsLink = '<a href="/settings?section=agents">Review in Settings</a>';
const details = (summary, html) => `<details class="adv"><summary>${summary}</summary>${html}</details>`;

function providerLine(name, row) {
  const state = !row.on ? "Turned off" : row.installed === false ? "Missing" : row.problem === "auth" ? "Installed, sign-in needed"
    : row.signed_in ? "Installed and signed in" : "Sign-in unknown";
  return `<li><strong>${name}</strong> — ${state}${row.on && row.problem && !["auth", "missing"].includes(row.problem) ? ". " + esc(row.why) : ""}</li>`;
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

function macBody(mac, local, job, error) {
  const version = esc(mac.node);
  const node = local && job?.verified ? `Foreman is still running Node ${version}` : `Node ${version} ${mac.nodeReady ? "is ready" : "needs an update to version 26 or newer"}`;
  const status = `<p>${node}. ${mac.git ? "Git is installed." : "Git is missing."}</p>`;
  const pending = ["git", "node"].filter(step => mac.fix?.[step]);
  const steps = local ? [job?.state === "running" ? job.step : pending[0]].filter(Boolean) : pending;
  const actions = steps.map(step => {
    const fix = mac.fix[step], active = local && job?.step === step ? job : null;
    const command = active?.state === "running" || active?.state === "needs you" ? active.command : fix?.command;
    const copy = `<button type="button" class="quiet" data-copy="${esc(command)}">Copy command</button>`;
    const output = active?.output ? `<pre class="log" data-log="setup" tabindex="0" aria-label="Command output"><code>${esc(active.output)}</code></pre>` : "";
    const message = active?.message || fix?.next;
    const failed = active?.state === "failed";
    const note = message ? `<p class="${failed ? "inline-error" : "hint"} setup-message" role="${failed ? "alert" : "status"}">${esc(message)}</p>` : "";
    const showCommand = `<pre><code>${esc(command)}</code></pre>`;
    if (!local) return `${showCommand}<p class="hint">Run this command in Terminal on the Mac running Foreman.</p>${note}${copy}`;
    if (active?.state === "needs you") return showCommand + note + copy;
    if (active?.state === "done" && active.verified) return note;
    if (active?.state === "running") return `${showCommand}<p role="status">Running…</p>${output}`;
    return `${showCommand}${note}${failed ? output : ""}
      ${failed && fix?.next ? `<p class="hint">${esc(fix.next)}</p>` : ""}
      ${fix?.label || failed ? `<button type="button" class="primary" data-setup-fix="${step}">${failed ? "Try again" : esc(fix?.label)}</button>` : ""}
      ${fix?.installs === false ? copy : ""}`;
  });
  const order = local && pending.length === 2 ? '<p class="hint">Install Git first. When it is ready, you can update Node here.</p>' : "";
  return status + order + actions.join("") + (error ? `<p class="inline-error" role="alert">${esc(error)}</p>` : "");
}

export function setupHtml(status, result, job, error) {
  const { mac, providers, projects, firstProject, copies, login, extras, recommended, ready } = status;
  const command = "npm run install-login-item";
  const available = ["Claude", "Codex"].filter(name => providers[name.toLowerCase()].usable);
  const agents = available.length;
  const projectUrl = id => id ? "/p/" + encodeURIComponent(id) + "/settings?section=connections" : "/projects/new";
  const extraLink = (name, project) => `<a href="${projectUrl(project || firstProject)}">${firstProject ? name + " settings" : "Add a project for " + name}</a>`;
  const defaultsReady = !recommended.fields.some(row => row.state === "missing");
  const macState = !mac.git ? "Git is missing" : status.local && job?.state === "done" && job.verified ? "Restart Foreman to use the new Node"
    : !mac.nodeReady ? "Node needs an update" : `Node ${esc(mac.node.split(".")[0])} and Git are ready`;
  const steps = [
    ["mac", "This Mac", macState, mac.nodeReady && mac.git, "Node runs the board on this Mac. Git gives each task a separate copy of your code.",
      macBody(mac, status.local, job, error)],
    ["agents", "Agents", agents ? available.join(" and ") + " available" : "No agent available yet", agents > 0, "Claude and Codex use your subscriptions, never API keys. One signed-in agent can take your first task.",
      `<ul>${providerLine("Claude", providers.claude)}${providerLine("Codex", providers.codex)}</ul>
      ${agents === 1 ? "<p>Foreman still works with one agent. Reviews use another model or a fresh session with that agent. When it hits a limit, work waits.</p>" : ""}
      <a class="btn board-primary" href="/settings?section=agents">Check agents in Settings</a><p class="hint">Install and sign in to Claude Code or Codex in Terminal, then test its sign-in in Settings.</p>`],
    ["project", "First project", projects ? `${projects} ${projects === 1 ? "project" : "projects"} connected` : "No projects yet", projects > 0, "A project connects a local Git folder to the board. It gives your first task a place to run.",
      `<a class="btn board-primary" href="/projects/new">Add a project</a><p class="hint">Review what Foreman finds in your folder, then save it. Return to this checklist from Settings.</p>`],
    ["defaults", "Recommended settings", defaultsReady ? "Settings in place" : "Some values are missing", defaultsReady,
      "These settings choose who plans, codes and reviews. Limits keep a task from using too much time or too much of your subscription.", recommendedBody(recommended, result)],
    ["copies", "Working copies", ({ excluded: "Excluded from Time Machine", included: "Time Machine backs up this folder", unknown: "Backup status unknown" })[copies.backup], copies.backup === "excluded", "Agents work in disposable copies so your own checkout stays untouched. Excluding these folders keeps them out of your backups.",
      `<p><code class="file">${esc(copies.folder)}</code></p>
      ${details("Check the backup setting", `<p>${esc(copies.advice)}.</p>`)}
      <button class="primary" data-copy="${esc(copies.folder)}">Copy folder path</button>`],
    ["login", "Start at login", login === null ? "Start-at-login status is unavailable" : login.active ? "Start at login is on" : login.installed ? "Installed, but the login item is inactive" : "Start at login is off", login?.active === true, "Foreman can open when you sign in to your Mac. Your board will be available without starting it in Terminal.",
      `<code>${command}</code><p class="hint">Run this in Terminal from the Foreman folder. Reload this page to check the result.</p>
      <button type="button" class="primary" data-copy="${command}">Copy login command</button>`],
    ["extras", "Optional extras", `${Object.values(extras).filter(Boolean).length} of 3 set up`, Boolean(extras.jira && extras.telegram && extras.gitleaks),
      "These tools connect tickets, send updates and check code for secrets. You can add any of them when you need it.",
      details("Check optional connections", `<ul><li><strong>Jira</strong> — ${extras.jira ? "Set up" : "Not set up"}. Bring tickets onto your board. ${extraLink("Jira", extras.jira)}</li>
      <li><strong>Telegram</strong> — ${extras.telegram ? "Set up" : "Not set up"}. Get a message when a task needs you. ${extraLink("Telegram", extras.telegram)}</li>
      <li><strong>Secrets scan</strong> — ${extras.gitleaks ? "Set up" : "Not set up"}. Gitleaks checks changes for accidentally included secrets. <a href="https://github.com/gitleaks/gitleaks#installing">Gitleaks installation guide</a></li></ul>`) + `<a class="btn board-primary" href="${projectUrl(firstProject)}">${firstProject ? "Open connection settings" : "Add a project"}</a>`],
  ];
  const required = steps.slice(0, 3);
  const next = result ? "defaults" : steps.find(step => !step[3])?.[0];
  const row = ([id, title, state, complete, description, body]) => `<details class="adv setup-step" id="setup-step-${id}" name="setup-steps"${id === next ? " open" : ""}>
    <summary>${complete ? check : '<span class="setup-circle" aria-hidden="true"></span>'} <strong>${title}</strong> <span class="setup-state">${state}</span></summary>
    <div class="prose"><p>${description}</p>${body}</div></details>`;
  const groups = `<h2>To get started</h2>${required.map(row).join("")}
    <details class="adv" id="setup-later"${ready || result ? " open" : ""}><summary><h2>Later</h2></summary>${steps.slice(3).map(row).join("")}</details>`;
  return `<div class="setup-list">${ready
    ? `<div class="setup-ready"><h1>You're set up.</h1> <a href="/">Go to the board</a></div>
      <details class="adv"${result ? " open" : ""}><summary>Setup checklist</summary>${groups}</details>`
    : `<h1>Set up Foreman</h1><p class="lede">Welcome! Foreman is a local board that hands coding tasks to Claude and Codex on your subscriptions, checks their work and waits for you to accept it.</p>
      <p>${required.filter(step => step[3]).length} of 3 done</p>${groups}`}</div>`;
}

export const setup = {
  async load() {
    const ui = await import("./app.js");
    if (ui.current !== this) return;
    const { view, patch } = ui;
    document.title = "Set up Foreman — Foreman";
    let status, result, job, error, timer, revision = 0, starting = false;
    const paint = () => {
      const previous = new Set([...view.querySelectorAll(".setup-step:has(.setup-check)")].map(step => step.id));
      const hadSteps = Boolean(view.querySelector(".setup-step"));
      const macFinished = view.querySelector("#setup-step-mac[open]") && !previous.has("setup-step-mac") && status.mac.nodeReady && status.mac.git;
      patch(view, setupHtml(status, result, job, error), undefined, true);
      if (macFinished && !status.ready) {
        const next = view.querySelector(".setup-step:not(:has(.setup-check))");
        if (next) next.open = true;
      }
      const fix = view.querySelector("[data-setup-fix]");
      if (fix) fix.onclick = () => start(fix);
      const defaults = view.querySelector("#setup-defaults");
      if (defaults) defaults.onclick = apply;
      if (hadSteps && window.matchMedia?.("(prefers-reduced-motion: no-preference)").matches) {
        for (const mark of view.querySelectorAll(".setup-check")) {
          if (!previous.has(mark.closest(".setup-step").id)) mark.firstElementChild.animate?.([{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }], 240);
        }
      }
    };
    const refresh = async (full = true) => {
      if (starting || ui.current !== this) return;
      clearTimeout(timer);
      const request = ++revision;
      try {
        const latest = await api("/api/setup/fix");
        const next = full || latest?.state !== "running" ? await api("/api/setup") : status;
        if (ui.current !== this || request !== revision) return;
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
