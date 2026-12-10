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
  const kept = result?.kept ?? changed.map(row => `${row.label}: ${row.current} (recommended ${row.recommended})`);
  const choices = kept.map(line => `<li>Kept your choice: ${esc(line)}. ${settingsLink}</li>`).join("");
  const limits = `Quick changes can touch up to ${esc(quickChangeLimits.lines)} lines across ${esc(quickChangeLimits.files)} files.
    These limits apply to projects without their own limits.`;
  return `<p>${status}</p>${details("See what this sets", `<ul>${fields.map(row => `<li>${esc(row.label)}: ${esc(row.recommended)}</li>`).join("")}</ul>
    <p>Tokens measure the text an agent reads and writes.</p><p>${limits}</p>${customLimits.length ? `<p>Projects with their own limits: ${esc(customLimits.join(", "))}.</p>` : ""}
    ${quickChangesOff.length ? `<p>Quick changes are off for ${esc(quickChangesOff.join(", "))}.</p>` : ""}`)}
    ${missing || changed.length ? '<button type="button" class="quiet" id="setup-defaults">Use the recommended settings</button><p class="hint">Fill in missing values and keep your own choices.</p>' : ""}
    <div role="status">${result ? (result.applied.length ? `<p>Filled in:</p><ul>${result.applied.map(value => `<li>${esc(value)}</li>`).join("")}</ul>` : "<p>Nothing needed filling in.</p>") : ""}
    ${choices ? `<ul>${choices}</ul>` : ""}</div>`;
}

export function setupHtml(status, result) {
  const { mac, providers, projects, firstProject, copies, login, extras, recommended, ready } = status;
  const command = "npm run install-login-item";
  const agents = Object.values(providers).filter(row => row.usable).length;
  const projectUrl = id => id ? "/p/" + encodeURIComponent(id) + "/settings?section=connections" : "/projects/new";
  const extraLink = (name, project) => `<a href="${projectUrl(project || firstProject)}">${firstProject ? name + " settings" : "Add a project for " + name}</a>`;
  const cards = [
    ["mac", "This Mac", "Required", mac.nodeReady && mac.git, "Node runs the board on this Mac. Git gives each task a separate copy of your code.",
      `<p>Node ${esc(mac.node)} ${mac.nodeReady ? "is ready" : "needs an update to version 26 or newer"}. ${mac.git ? "Git is installed." : "Git is missing."}</p>
      ${details("Check this in Terminal", "<p>Run <code>node --version</code> and <code>git --version</code>. Look for Node 26 or newer and a Git version, then reload this page.</p>")}`],
    ["agents", "Agents", "Required", agents > 0, "Claude and Codex use your subscriptions, never API keys. One signed-in agent can take your first task.",
      `<ul>${providerLine("Claude", providers.claude)}${providerLine("Codex", providers.codex)}</ul>
      ${agents === 1 ? "<p>Foreman still works with one agent. Reviews use another model or a fresh session with that agent. When it hits a limit, work waits.</p>" : ""}
      <a href="/settings?section=agents">Check agents in Settings</a><p class="hint">Install and sign in to Claude Code or Codex in Terminal, then test its sign-in in Settings.</p>`],
    ["defaults", "Recommended settings", "Recommended", !recommended.fields.some(row => row.state === "missing"),
      "These settings choose who plans, codes and reviews. Limits keep a task from using too much time or too much of your subscription.", recommendedBody(recommended, result)],
    ["project", "First project", "Recommended", projects > 0, "A project connects a local Git folder to the board. It gives your first task a place to run.",
      `<p>${projects ? `${projects} ${projects === 1 ? "project connected" : "projects connected"}.` : "No projects yet."}</p>
      <a href="/projects/new">Add a project</a><p class="hint">Review what Foreman finds in your folder, then save it. Return to this checklist from Settings.</p>`],
    ["copies", "Working copies", "Recommended", copies.backup === "excluded", "Agents work in disposable copies so your own checkout stays untouched. Excluding these folders keeps them out of your backups.",
      `<p><code class="file">${esc(copies.folder)}</code></p><p>${({ excluded: "Time Machine excludes this folder.", included: "Time Machine backs up this folder.", unknown: "Foreman could not check the Time Machine exclusion." })[copies.backup]}</p>
      ${details("Check the backup setting", `<p>${esc(copies.advice)}.</p>`)}`],
    ["login", "Start at login", "Optional", login?.active === true, "Foreman can open when you sign in to your Mac. Your board will be available without starting it in Terminal.",
      `<p>${login === null ? "Start-at-login status is unavailable." : login.active ? "Start at login is on." : login.installed ? "Installed, but the login item is inactive." : "Start at login is off."}</p>
      <code>${command}</code><p class="hint">Run this in Terminal from the Foreman folder. Reload this page to check the result.</p>
      <button type="button" class="quiet" data-copy="${command}">Copy login command</button>`],
    ["extras", "Optional extras", "Optional", Boolean(extras.jira && extras.telegram && extras.gitleaks),
      "These tools connect tickets, send updates and check code for secrets. You can add any of them when you need it.",
      details(`Check optional connections (${Object.values(extras).filter(Boolean).length} of 3 set up)`, `<ul><li><strong>Jira</strong> — ${extras.jira ? "Set up" : "Not set up"}. Bring tickets onto your board. ${extraLink("Jira", extras.jira)}</li>
      <li><strong>Telegram</strong> — ${extras.telegram ? "Set up" : "Not set up"}. Get a message when a task needs you. ${extraLink("Telegram", extras.telegram)}</li>
      <li><strong>Secrets scan</strong> — ${extras.gitleaks ? "Set up" : "Not set up"}. Gitleaks checks changes for accidentally included secrets. <a href="https://github.com/gitleaks/gitleaks#installing">Gitleaks installation guide</a></li></ul>`)],
  ];
  const done = cards.filter(card => card[3]).length;
  return `<div class="page-head"><h1>Set up Foreman</h1></div>
    <p class="lede">Welcome! Foreman is a local board that hands coding tasks to Claude and Codex on your subscriptions, checks their work and waits for you to accept it.</p>
    <div><p id="setup-progress">Progress: ${done} of ${cards.length} done</p><div class="allowance-bar" role="progressbar" aria-labelledby="setup-progress" aria-valuemin="0" aria-valuemax="${cards.length}" aria-valuenow="${done}">
      <span class="bar" style="width:${100 * done / cards.length}%"></span></div>
      <p class="hint">You can start a task as soon as this Mac, one agent and your first project are ready.</p></div>
    <div class="setup-grid">${cards.map(([id, title, priority, complete, description, body]) => `<section id="setup-${id}-card" class="card prose">
      <h2>${complete ? check : ""} ${title}</h2><p class="hint">${priority}${complete ? ", done" : ""}</p><p>${description}</p>${body}</section>`).join("")}</div>
    ${ready ? '<section id="setup-finish" class="card prose"><h2>You’re ready.</h2><p>Your project and an agent are ready to work together.</p><a class="btn primary" href="/">Create your first task</a></section>' : ""}`;
}

export const setup = {
  async load() {
    const ui = await import("./app.js");
    if (ui.current !== this) return;
    const { view, patch } = ui;
    document.title = "Set up Foreman — Foreman";
    const paint = (status, result) => {
      const previous = new Set([...view.querySelectorAll(".setup-check")].map(el => el.closest("section").id));
      const width = view.querySelector('[role="progressbar"] .bar')?.style.width || "0%";
      const hadFinish = Boolean(view.querySelector("#setup-finish"));
      patch(view, setupHtml(status, result), undefined, true);
      if (window.matchMedia?.("(prefers-reduced-motion: no-preference)").matches) {
        const bar = view.querySelector('[role="progressbar"] .bar');
        bar?.animate?.([{ width }, { width: bar.style.width }], { duration: 260, easing: "ease-out" });
        for (const mark of view.querySelectorAll(".setup-check")) {
          if (!previous.has(mark.closest("section").id)) mark.firstElementChild.animate?.([{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }], 240);
        }
        if (!hadFinish) view.querySelector("#setup-finish")?.animate?.([{ opacity: 0, transform: "translateY(var(--s1))" }, { opacity: 1, transform: "none" }], 220);
      }
    };
    const status = await api("/api/setup");
    if (ui.current !== this) return;
    paint(status);
    const apply = async () => {
      const button = view.querySelector("#setup-defaults");
      button.disabled = true;
      try {
        const result = await api("/api/setup/defaults", { method: "POST" });
        const latest = await api("/api/setup");
        if (ui.current !== this) return;
        paint(latest, result);
        const next = view.querySelector("#setup-defaults");
        if (next) next.onclick = apply;
        (next || view.querySelector("#setup-defaults-card summary"))?.focus();
      } catch (error) {
        if (ui.current === this) view.querySelector("#setup-defaults-card [role=status]").textContent = error.message + " Try the button again.";
      } finally { button.disabled = false; }
    };
    const button = view.querySelector("#setup-defaults");
    if (button) button.onclick = apply;
  },
};
