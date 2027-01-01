import { bindModelCards, modelCards } from "./model-recommendation.js";
import { confirmAction } from "./confirm-dialog.js";
import { view, current, projectName, setupModule, loadOverview, cliUpdatesCard, selfUpdateCard, theme, setTheme, alertsOn, setReplyAlerts, notificationStatus, MODELS, modelLabel, routingRows } from "./app.js";
import { api, esc, folderPath, when, numberOptions, testFileLimits, timeOptions } from "./view-helpers.js";
import { settingRow, layoutSettingRows, panelSaves, saveFeedback, bindSetting, confirmLoginOff, confirmRegenerate, mountSettingsSections, settingsNav } from "./settings-controls.js";
import { mountModelTable } from "./model-table.js";

function healthCard(health) {
  const buttons = { secrets: "Check secret files", remote: "Check remotes", cli: "Check agent CLIs", disk: "Check disk space" };
  const hints = { secrets: "Lists secret files allowed in agent copies. Open Agent file access in Project settings to withhold one.", remote: "Checks whether each project can fetch and make a trial push to its remote.",
    cli: "Asks each signed-in agent for a short reply using its lightest model (Claude Haiku, Codex Luna), only when no tasks are running.", disk: "Measures free space and the space used by project copies and builds." };
  const items = health?.items || [], labels = { info: "Info", pass: "Pass", warn: "Warning", fail: "Fail" };
  const badge = status => `<span class="state ${{ info: "info", pass: "good", warn: "", fail: "bad" }[status] ?? ""}">${labels[status] || "No results"}</span>`;
  const canClean = items.some(i => i.group === "disk" && i.storage?.total_removable >= 10_000_000);
  const row = i => `<li${i.storage ? ' class="health-storage"' : ""}><div class="health-line"><span class="t">${i.group === "waiting" ? esc(projectName(i.project)) + " — " : ""}${esc(i.title)}</span>${badge(i.status)}</div>
    ${i.storage ? setupModule.buildStorageHtml(i.project, i.storage, folderPath, { compact: true }) : ""}
    ${!i.storage || i.status === "warn" && i.storage.warnings?.length ? `<p>${esc(i.message)}</p>` : ""}
    ${i.id === "space" && (i.status === "fail" || i.status === "warn") && canClean
      ? '<p class="hint">To free space, look for Clean up all in the project storage rows. Open the passing checks below if your project is listed there.</p>' : ""}
    ${i.href ? `<a class="btn quiet" href="${esc(i.href)}">${i.group === "secrets" ? "Open project settings" : i.href === "/machine" ? "Open Machine" : "Review it"}</a>` : ""}
    ${i.detail ? `<details class="adv"><summary>Details</summary><pre class="log"><code>${esc(i.detail)}</code></pre></details>` : ""}
    ${i.fix ? `<details class="adv"><summary>Command to try</summary><p class="hint">Replace any text in angle brackets before running the command.</p><pre class="log"><code>${esc(i.fix)}</code></pre></details><button type="button" data-copy="${esc(i.fix)}">Copy command</button>` : ""}

    ${i.group === "disk" && i.project ? `<a class="btn quiet" href="/p/${encodeURIComponent(i.project)}/settings#pf-setup-review">Open project settings for cleanup</a>` : ""}</li>`;
  const names = { waiting: "Waiting on you", performance: "Server performance", remote: "Remotes", cli: "Agent CLIs", disk: "Disk space", secrets: "Secret files" };
  const groups = Object.entries(names).map(([key, name]) => {
    const group = items.filter(i => i.group === key);
    const worst = ["fail", "warn", "pass", "info"].find(status => group.some(i => i.status === status));
    return { key, name, group, worst, problem: worst === "fail" || worst === "warn" };
  }).sort((a, b) => Number(b.problem) - Number(a.problem));
  return `<section class="card form" id="health"><h2>Health check</h2><p class="hint">Foreman checks project remotes, agent subscriptions and disk space on startup and daily. Open a group to see its checks, or choose Check everything to refresh them all.</p>
    ${health?.checked_at ? `<p class="hint">Last full check ${esc(when(health.checked_at))}</p>` : '<p class="empty">No full check has run yet. Choose Check everything to run one.</p>'}
    ${groups.map(({ key, name, group, worst, problem }) => {
      const passing = group.filter(i => i.status === "pass");
      const other = ["fail", "warn", "info"].flatMap(status => group.filter(i => i.status === status));
      const fine = `${passing.length} ${passing.length === 1 ? "check is" : "checks are"} fine`;
      const checked = buttons[key] && (health?.checked?.[key] ?? health?.checked_at);
      const rows = list => `<ul class="rows">${list.map(row).join("")}</ul>`;
      const empty = key === "waiting" ? "Nothing is waiting on you." : key === "performance" ? "Open the board to record its response time. CPU results appear after Foreman has been idle for a minute." : "No results yet. Use the button below to check.";
      return `<details class="adv health-group" id="health-${key}"${problem ? " open" : ""}><summary><span class="health-line"><span>${name}${worst === "pass" ? ": " + fine : ""}</span><span class="health-meta">${checked ? `<span class="hint">checked ${esc(when(checked))}</span>` : ""}${badge(worst)}</span></span></summary>
        ${other.length ? rows(other) : ""}
        ${passing.length ? problem ? `<details class="adv"><summary>${fine}</summary>${rows(passing)}</details>` : rows(passing) : ""}
        ${group.length ? "" : `<p class="empty">${empty}</p>`}
        ${buttons[key] ? `<button type="button" data-health-check="${key}">${buttons[key]}</button><p class="hint">${hints[key]}</p>` : ""}</details>`;
    }).join("")}<button type="button" data-health-check="">Check everything</button><p class="hint" role="status"></p></section>`;
}
document.addEventListener("click", async e => {
  const button = e.target.closest("[data-health-check]");
  if (!button) return;
  const section = button.closest("section"), status = section.querySelector(':scope > [role="status"]');
  const group = button.dataset.healthCheck;
  const buttons = section.querySelectorAll("[data-health-check]");
  buttons.forEach(b => { b.disabled = true; }); status.textContent = "Checking… this can take a minute.";
  try {
    const health = await api("/api/health/check" + (group ? "?group=" + encodeURIComponent(group) : ""), { method: "POST" });
    if (section.isConnected) {
      current.data.health = health;
      section.outerHTML = healthCard(health);
      document.querySelector(group ? `#health-${group} > summary` : '[data-health-check=""]')?.focus();
    }
    await loadOverview();
  } catch (error) { status.textContent = "Check could not finish. Try again. " + error.message; }
  finally { buttons.forEach(b => { b.disabled = false; }); }
});

document.addEventListener("click", async (e) => {
  if (!e.target.closest("#chat-notifications") || !("Notification" in window)) return;
  try { await Notification.requestPermission(); } catch {}
  const button = document.getElementById("chat-notifications");
  if (!button) return;
  const { label, tone, hint, canRequest } = notificationStatus();
  button.hidden = !canRequest;
  const status = document.getElementById("chat-notification-status");
  status.className = "state" + tone;
  status.textContent = label;
  const message = document.getElementById("chat-notification-hint");
  message.textContent = hint;
  message.hidden = !hint;
});

const sections = {
  appearance: "Appearance and alerts",
  mac: "This Mac and limits",
  agents: "Agents and models",
  remote: "Remote access",
  updates: "Updates",
  data: "Health",
};

const checked = on => on ? "checked" : "";
const toggle = (id, on) => `<input type="checkbox" id="${id}" role="switch" aria-describedby="${id}-help" ${checked(on)}>`;
const select = (id, options) => `<select id="${id}" aria-describedby="${id}-help">${options}</select>`;
const remoteInput = (id, mode, value) => `<input id="${id}" aria-describedby="${id}-help" inputmode="${mode}" autocapitalize="none" spellcheck="false" value="${esc(value)}">`;
const limit = (id, name, help, choices, value) => settingRow(id, name, help,
  select(id, numberOptions(choices, value)));

const proxyStatus = status => status?.listening ? `Listening for ${status.proxy_address}` : `Off. ${status?.reason || "Enter the proxy’s LAN address."}`;
const proxySecretLabel = settings => settings.proxy_secret_set ? "Regenerate secret" : "Create secret";
function traefikBlock(settings, secret = "PASTE-THE-SECRET-HERE") {
  const host = settings.board_address ? new URL(settings.board_address).hostname : "YOUR-BOARD-HOST";
  const { lan_address = "MAC-LAN-IP", port = "FOREMAN-PORT" } = settings.proxy_status || {};
  return `http:
  routers:
    foreman:
      rule: ${JSON.stringify(`Host(${JSON.stringify(host)})`)}
      middlewares:
        - YOUR-GOOGLE-SIGN-IN-MIDDLEWARE
        - foreman-secret
      service: foreman
  middlewares:
    foreman-secret:
      headers:
        customRequestHeaders:
          X-Foreman-Proxy-Secret: ${secret}
  services:
    foreman:
      loadBalancer:
        passHostHeader: true
        servers:
          - url: "http://${lan_address}:${port}"`;
}

function machineReading(report) {
  const r = report?.reading;
  if (!r) return '<p class="empty">Mac readings are unavailable. Refresh the readings to try again.</p>';
  const gib = n => (n / 1024 ** 3).toFixed(1) + " GB";
  const list = (items, state) => items.length ? `<ul class="rows">${items.map(item => `<li>${esc(item)}</li>`).join("")}</ul>` : `<p class="hint">No jobs ${state}.</p>`;
  const [one, five, fifteen] = r.load.map(n => n.toFixed(1));
  return `<dl class="totals"><div><dt>Cores</dt><dd>${r.cores}</dd></div><div><dt>Memory</dt><dd>${gib(r.memory)}</dd></div>
    <div><dt>Load (1 min)</dt><dd>${one}</dd><dd>5 min: ${five}, 15 min: ${fifteen}</dd></div>
    <div><dt>Running</dt><dd>${report.heavy.running.length + report.light.running.length}</dd></div>
    <div><dt>Waiting</dt><dd>${report.heavy.waiting.length + report.light.waiting.length}</dd></div></dl>
    <details class="adv"><summary>Memory and work details</summary>
      <p>Swap ${r.swapUsed != null && r.swapTotal != null ? gib(r.swapUsed) + " of " + gib(r.swapTotal) + " used" : "unavailable"}. Memory pressure ${esc(r.pressure ?? "unavailable")}.</p>
      ${["heavy", "light"].map(key => `<h3>${key === "heavy" ? "Heavy" : "Light"} work</h3><p>Running</p>${list(report[key].running, "running")}<p>Waiting</p>${list(report[key].waiting, "waiting")}`).join("")}
    </details>`;
}

function providerRows(info, ceilings) {
  const rows = Object.entries(info.providers);
  return rows.map(([agent, row]) => {
    const name = agent === "codex" ? "Codex" : "Claude";
    const details = [row.installed === false ? "CLI missing" : row.version && "CLI " + row.version,
      row.signed_in === true ? "Signed in" : row.signed_in === false ? "Signed out" : "",
      row.model_count + " listed models", row.allowance?.percent != null && row.allowance.percent + "% of allowance used"].filter(Boolean);
    const id = "provider-" + agent, ceiling = "ceiling-" + agent;
    return `${settingRow(id, "Use " + name, "Allow Foreman to use this provider for new steps. Keep at least one provider on.", toggle(id, row.on))}
      ${settingRow(ceiling, name + " allowance limit (%)", "At this limit, new steps for this provider wait until its allowance resets. Leave blank to turn the limit off.",
        `<input id="${ceiling}" type="number" min="1" max="100" step="1" value="${esc(ceilings?.[agent] ?? "")}" aria-describedby="${ceiling}-help">`)}
      <details class="adv"><summary>${name} provider status</summary><p>${esc(row.why)} ${esc(details.join(", "))}</p>
      <button type="button" data-provider-test="${agent}">Test ${name} now</button>
      <p class="hint" role="status" data-provider-status="${agent}">${row.last_test ? esc(when(row.last_test.at) + ", " + row.last_test.message) : "No test yet."}</p></details>`;
  }).join("");
}

function panel(id, body) {
  return `<section class="stack settings-panel" id="settings-${id}" aria-labelledby="settings-title-${id}" hidden>
    <h2 id="settings-title-${id}">${sections[id]}</h2>${saveFeedback}${body}</section>`;
}

export const settings = {
  async load() {
    this.refreshModelCards = null;
    document.title = "Settings — Foreman";
    view.innerHTML = '<div class="page-head"><h1>Settings</h1></div><p class="empty">Loading…</p>';
    const [d, providers, machine, models] = await Promise.all([
      api("/api/settings"), api("/api/providers"), api("/api/machine").catch(() => null), api("/api/models").catch(() => null),
    ]);
    if (current !== this) return;
    this.data = d;
    this.machine = machine;
    this.providers = providers;
    this.models = models;
    for (const agent of ["claude", "codex"]) if (models?.agents?.[agent]?.some(m => m.id)) MODELS[agent] = models.agents[agent];
    await settings.mount.call(this);
    if (current !== this) return;
    // Update buttons also call fetch from the shell. Keep the current controls and their Undo.
    this.fetch = async () => {
      const updates = await api("/api/settings");
      if (current !== this) return;
      this.data.self_update = updates.self_update;
      this.data.cli_updates = updates.cli_updates;
      this.root.querySelector("#settings-update-state").innerHTML = selfUpdateCard(updates.self_update);
      const cli = this.root.querySelector("#settings-cli");
      cli.innerHTML = cliUpdatesCard(updates.cli_updates, cli.querySelector("details")?.open);
    };
  },

  async mount() {
    const d = this.data, notification = notificationStatus();
    view.innerHTML = `<div class="page-head"><h1>Settings</h1></div>
      <div class="settings-layout" id="settings-layout">
      ${settingsNav(sections, "Settings sections")}
      <div class="stack">
        ${panel("appearance", `<div class="card form">
          ${settingRow("settings-theme", "Theme", "System follows your Mac’s appearance.", select("settings-theme", ["System", "Light", "Dark"].map(label => `<option value="${label.toLowerCase()}" ${theme() === label.toLowerCase() ? "selected" : ""}>${label}</option>`).join("")))}
          ${settingRow("settings-replies", "Reply alerts", "Show reply pop-ups and any system notifications you have allowed.", toggle("settings-replies", alertsOn()))}
          <div class="setting-row"><div><strong>System notifications</strong></div>
            <div class="setting-control"><span class="state${notification.tone}" id="chat-notification-status" role="status">${notification.label}</span><button type="button" id="chat-notifications" ${notification.canRequest ? "" : "hidden"}>Turn on notifications</button>
              <p class="hint" id="chat-notification-hint" ${notification.hint ? "" : "hidden"}>${notification.hint}</p></div></div>
          <div><div class="setting-row"><div><label for="morning-time">Morning summary</label></div><div class="setting-control">
            <div class="actions flush">${select("morning-time", timeOptions(d.morning_summary ?? "08:00"))}<button type="button" id="morning-send">Send summary now</button><span role="status" class="hint" id="morning-status"></span></div>
            <p class="hint" id="morning-time-help">Send finished work and decisions to paired Telegram chats at this Mac’s local time.</p></div></div>
          <details class="adv"><summary>About the morning summary</summary><p class="hint">The summary includes finished tasks, decisions waiting for you, stuck tasks, builds cut and tokens used. Set up Telegram in each project’s settings.</p></details></div>
        </div>`)}
        ${panel("mac", `<div class="card form"><div id="machine-reading">${machineReading(this.machine)}</div>
          <div class="actions"><button type="button" id="machine-refresh">Refresh readings</button></div>
          ${limit("landing-batch-size", "Tasks per landing batch", "Waiting tasks from one project are tested together once and land with one restart. Four keeps finding a broken task to at most two extra test runs. Choose 1 to land each task on its own.", Array.from({ length: 10 }, (_, i) => i + 1), d.landing_batch_size ?? 4)}
          ${limit("test-files-at-once", "Test files at once", "Limit parallel test files in supported runners. Projects can override it.", testFileLimits, d.test_files_at_once ?? 4)}
          ${settingRow("terminal-app", "Terminal app", "Open in Terminal uses this app in the task’s folder.", select("terminal-app", (d.terminal_apps ?? ["Terminal"]).map(app => `<option ${app === d.terminal_app ? "selected" : ""}>${esc(app)}</option>`).join("")))}
          <div id="settings-login"></div>
        </div>`)}
        ${panel("agents", `<p class="hint" id="model-list-status" role="status"></p><div id="model-recommendations"></div>
          <section class="card form" id="providers"><h3>AI providers</h3><div id="provider-rows" class="form">${providerRows(this.providers, d.ceilings)}</div>
          <div class="actions"><button type="button" id="models-refresh">Check for new models</button></div></section>
          <section class="card form" id="global-model-table"></section>
          <section class="card form"><h3>Deep review limits</h3>
            <p class="hint">These limits apply to research tasks started with Deep review in every project.</p>
            ${settingRow("deep-review-minutes", "Time limit (minutes)", "Enter the maximum time for one review.",
              `<input id="deep-review-minutes" type="number" required min="1" step="1" value="${esc(d.deep_review_budget.minutes)}" aria-describedby="deep-review-minutes-help">`)}
            ${settingRow("deep-review-tokens", "Token limit", "Enter the maximum number of tokens one review can use.",
              `<input id="deep-review-tokens" type="number" required min="1" step="1" value="${esc(d.deep_review_budget.tokens)}" aria-describedby="deep-review-tokens-help">`)}
          </section>
          <section class="card form" id="work"><div id="global-routing">${routingRows(this.providers)}</div>
            <details class="adv"><summary>When a task keeps failing</summary><div class="form">
              ${settingRow("retry-on", "Raise coding effort or switch models", "Move up one setting when a fix fails again or a task gets stuck twice for the same reason.", toggle("retry-on", !d.escalation?.off))}
              ${["codex", "claude"].map(agent => settingRow("retry-limit-" + agent, "Strongest retry model for " + (agent === "codex" ? "Codex" : "Claude"), "Foreman can retry with models up to this one.", select("retry-limit-" + agent, `<option value="">Default (${esc(d.default_escalation_ceiling?.[agent] || "")})</option>${d.escalation?.ceiling?.[agent] && !d.retry_models?.[agent]?.includes(d.escalation.ceiling[agent]) ? `<option selected disabled value="${esc(d.escalation.ceiling[agent])}">Saved limit unavailable. Choose another</option>` : ""}${(this.models?.agents?.[agent] || []).filter(m => d.retry_models?.[agent]?.includes(m.id)).map(m => `<option value="${esc(m.id)}" ${m.id === d.escalation?.ceiling?.[agent] ? "selected" : ""}>${esc(m.name)}</option>`).join("")}`))).join("")}
              <div id="coding-ladder"></div>
            </div></details><div id="model-warnings"></div>
          </section><section id="kind-models" class="card form"></section>`)}
        ${panel("remote", `<div class="card form">
          <p><strong>Anyone who can open the board at these addresses can start agents and land code.</strong></p>
          ${settingRow("board-address", "Board address for links", "Telegram links use this address. Enter an HTTPS address with just a host and optional port, or leave it blank.", remoteInput("board-address", "url", d.board_address))}
          ${settingRow("other-address", "Other address the board is also reached at", "Enter a second HTTPS address with just a host and optional port, or leave it blank.", remoteInput("other-address", "url", d.other_address))}
          <h3>Tailscale</h3>
          ${settingRow("tailscale-login", "Allowed Tailscale login", "Enter your Tailscale login to allow only that login. Leave it blank to allow every login on your tailnet. Never use Tailscale Funnel for this address. Funnel makes the board public.", remoteInput("tailscale-login", "email", d.tailscale_login))}
          <details class="adv"><summary>Set up Tailscale on this Mac</summary>
            <p class="hint">Run <code>tailscale serve --bg 4317</code> in Terminal on this Mac.</p>
            <p class="hint">Run <code>tailscale serve status</code> to find the HTTPS address, then enter it in one of the address fields above.</p>
            <p class="hint">Foreman never starts or changes Tailscale.</p>
          </details>
          <h3>Traefik</h3>
          ${settingRow("proxy-address", "Proxy address", "Enter the NAS’s LAN IPv4 address. Clear it to turn off this route. This route is reachable from the internet behind your Google sign-in.", remoteInput("proxy-address", "decimal", d.proxy_address))}
          ${settingRow("allowed-sign-in", "Allowed sign-in", "Enter the Google email address allowed to open the board through Traefik. Leave it blank to refuse all Traefik sign-ins.", remoteInput("allowed-sign-in", "email", d.allowed_sign_in))}
          ${settingRow("proxy-secret", "Proxy secret", "Traefik sends this secret to Foreman. Regenerating it requires updating Traefik with the new value.", `<button type="button" id="proxy-secret" aria-labelledby="proxy-secret-label" aria-describedby="proxy-secret-help"><span id="proxy-secret-label">${proxySecretLabel(d)}</span></button>`)}
          <p class="hint" id="proxy-secret-error" role="status"></p>
          <div id="proxy-secret-once" hidden></div>
          <p class="hint" id="proxy-status" role="status">${esc(proxyStatus(d.proxy_status))}</p>
          <details class="adv"><summary>Traefik setup block</summary>
            <p class="hint">Set Board address to the Traefik HTTPS address. Reserve a fixed address for this Mac on your router.</p>
            <p class="hint">Paste this block into Traefik’s file provider. Replace the Google sign-in middleware placeholder with your existing middleware, including its provider suffix if needed. Under its <code>forwardAuth</code>, list <code>X-Forwarded-User</code> in <code>authResponseHeaders</code> so Traefik replaces the header clients send with the signed-in email.</p>
            <p class="hint">Replace any address, port or secret placeholders before using the block. If macOS asks once to accept incoming connections for Node, only you can answer.</p>
            <pre class="setup-value" id="traefik-block">${esc(traefikBlock(d))}</pre>
            <button type="button" id="traefik-copy" data-copy="${esc(traefikBlock(d))}">Copy Traefik block</button>
          </details>
        </div>`)}
        ${panel("updates", `<div class="card form"><h3>Foreman updates</h3>
          ${settingRow("self-update-auto", "Update Foreman automatically", "Update after this project’s tasks land.", toggle("self-update-auto", d.self_update_auto !== false))}
          ${settingRow("check-update", "Foreman version", "See whether a newer Foreman is available.", '<button type="button" id="check-update" aria-describedby="check-update-help" data-self-update="check">Check now</button>')}
          <div id="settings-cli">${cliUpdatesCard(d.cli_updates)}</div></div><div id="settings-update-state">${selfUpdateCard(d.self_update)}</div>`)}
        ${panel("data", healthCard(d.health) + (d.removed_projects?.length ? `<section class="card" id="removed-projects" aria-labelledby="removed-title">
          <div class="sec-head"><h3 id="removed-title">Removed projects</h3></div><p class="hint">Put a project back on the board with its tasks and notes.</p>
          <ul class="rows">${d.removed_projects.map(({ name, date, folder }) => `<li><div><strong class="file">${esc(name)}</strong><div class="meta"><time>${esc(date)}</time></div></div>
            <button type="button" class="quiet" aria-label="Put it back (${esc(name)})" id="restore-${esc(folder)}">Put it back</button>
            <p class="sub hint" role="status"></p></li>`).join("")}</ul></section>` : ""))}
      </div></div>`;
    this.root = view.querySelector("#settings-layout");
    const root = this.root;
    mountSettingsSections(root, location, history, sections, "/settings", { "#health": "data", "#providers": "agents" });
    void api("/api/setup").then(setup => {
      if (setup.ready === false && root.isConnected) root.querySelector(".settings-nav").insertAdjacentHTML("beforeend", '<a href="/setup">Set up Foreman</a>');
    }).catch(() => {});
    layoutSettingRows(root.querySelector("#work"));
    const refreshModelInfo = settings.bindInputs.call(this);
    const { mountKindModels } = await import("./page-models.js");
    if (!root.isConnected) return;
    this.refreshKinds = await mountKindModels(root.querySelector("#kind-models"), null, null, refreshModelInfo);
    if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
  },

  bindInputs() {
    const root = this.root, el = id => root.querySelector("#" + id);
    const save = Object.fromEntries(Object.keys(sections).map(id => [id, panelSaves(el("settings-" + id))]));
    const put = async body => {
      const saved = await api("/api/settings", { method: "PUT", body });
      Object.assign(this.data, saved);
      return saved;
    };
    const action = (id, run, status = saveStatus(id)) => {
      const button = el(id);
      button.onclick = async () => {
        const hadFocus = document.activeElement === button;
        button.disabled = true;
        try { await run(); }
        catch (error) { status.classList.remove("saved"); status.textContent = error.message + " Try again."; }
        finally {
          button.disabled = false;
          if (hadFocus && document.activeElement === document.body && button.isConnected) button.focus();
        }
      };
    };
    function saveStatus(id) { return el(id).closest(".settings-panel").querySelector("[data-save-status]"); }
    for (const { folder } of this.data.removed_projects ?? []) {
      const control = el("restore-" + folder), row = control.closest("li"), error = row.querySelector("[role=status]");
      action(control.id, async () => {
        await api("/api/settings/restore-project", { method: "POST", body: { folder }, action: { control, busy: "Restoring…", error } });
        row.remove(); void loadOverview(true);
        const next = el("removed-projects").querySelector("button");
        if (next) next.focus(); else { el("removed-projects").remove(); root.querySelector("[data-section=data]").focus(); }
      }, error);
    }
    const atRow = (panel, input) => {
      const feedback = el("settings-" + panel).querySelector(".setting-feedback");
      const row = input?.closest(".setting-row");
      if (row) row.after(feedback);
      return save[panel];
    };
    const field = (id, panel, write, read) => {
      const input = el(id);
      bindSetting(input, (...args) => atRow(panel, input)(...args), write, read);
    };
    const value = (id, panel, key, read) => field(id, panel, next => put({ [key]: next }), read);
    const number = input => Number(input.value);
    field("settings-theme", "appearance", setTheme);
    field("settings-replies", "appearance", setReplyAlerts);
    value("morning-time", "appearance", "morning_summary");
    let newProxySecret, remoteUpdates = Promise.resolve();
    const updateRemote = write => {
      const update = remoteUpdates.then(write);
      remoteUpdates = update.catch(() => {});
      return update;
    };
    const refreshProxy = () => {
      el("proxy-status").textContent = proxyStatus(this.data.proxy_status);
      el("proxy-secret-label").textContent = proxySecretLabel(this.data);
      const block = traefikBlock(this.data, newProxySecret);
      el("traefik-block").textContent = block;
      if (el("traefik-copy").dataset.copy !== block) el("traefik-copy").textContent = "Copy Traefik block";
      el("traefik-copy").dataset.copy = block;
    };
    for (const id of ["board-address", "other-address", "tailscale-login", "proxy-address", "allowed-sign-in"]) {
      field(id, "remote", next => updateRemote(async () => {
        await put({ [id.replaceAll("-", "_")]: next });
        refreshProxy();
      }));
    }
    action("proxy-secret", () => updateRemote(async () => {
      el("proxy-secret-error").textContent = "";
      if (!await confirmRegenerate(this.data.proxy_secret_set, () => confirmAction({
        action: "Regenerate secret", message: "Traefik will be refused until you paste the new secret into its settings.",
      }, el("proxy-secret")))) return;
      const { proxy_secret, ...saved } = await api("/api/settings/proxy-secret", { method: "POST", action: { control: el("proxy-secret"), busy: "Generating…", error: el("proxy-secret-error") } });
      Object.assign(this.data, saved);
      newProxySecret = proxy_secret;
      el("proxy-secret-once").innerHTML = `<div class="form"><p class="hint">Copy it now. Foreman will not show it again.</p>
        <pre class="setup-value">${esc(proxy_secret)}</pre>
        <button type="button" data-copy="${esc(proxy_secret)}">Copy secret</button></div>`;
      el("proxy-secret-once").hidden = false;
      refreshProxy();
    }), el("proxy-secret-error"));
    action("morning-send", async () => {
      el("morning-status").textContent = "Sending…";
      const { sent, failed } = await api("/api/summary/send", { method: "POST" });
      el("morning-status").textContent = failed ? `${sent} sent. ${failed} could not be sent.` : sent ? `${sent} sent.` : "Nothing new to send to paired projects.";
    }, el("morning-status"));
    let reading = false;
    const refreshMachine = async () => {
      if (reading) return;
      reading = true;
      this.machine = await api("/api/machine").catch(() => null);
      reading = false;
      if (!root.isConnected) return;
      const open = el("machine-reading").querySelector("details")?.open;
      el("machine-reading").innerHTML = machineReading(this.machine);
      if (open && this.machine?.reading) el("machine-reading").querySelector("details").open = true;
    };
    action("machine-refresh", refreshMachine);
    const timer = setInterval(() => {
      if (root.isConnected && !document.hidden && !el("settings-mac").hidden && !el("machine-reading").contains(document.activeElement)) void refreshMachine();
    }, 15_000);
    this.unmount = () => clearInterval(timer);
    value("landing-batch-size", "mac", "landing_batch_size", number);
    value("test-files-at-once", "mac", "test_files_at_once", number);
    for (const key of ["minutes", "tokens"]) {
      field("deep-review-" + key, "agents", next => put({ deep_review_budget: { ...this.data.deep_review_budget, [key]: next } }), number);
    }
    value("terminal-app", "mac", "terminal_app");
    value("self-update-auto", "updates", "self_update_auto");

    const login = this.data.login_item;
    if (login) {
      el("settings-login").innerHTML = settingRow("login-toggle", "Start Foreman when you log in",
        "Turning it on restarts Foreman. Turning it off stops Foreman. Start it again from Terminal with npm start.", toggle("login-toggle", login.active));
      if (login.installed && !login.active) el("settings-login").insertAdjacentHTML("beforeend", '<p class="hint">The login item is installed. Turn this on to restart Foreman under it.</p>');
      field("login-toggle", "mac", enabled => confirmLoginOff(enabled, () => confirmAction({
        action: "Turn off", message: "Foreman will not start when you log in. If it is running under the login item now, it stops. Start it again from Terminal with npm start.",
      }), next => api("/api/settings/login-item", { method: "POST", body: { enabled: next }, action: { control: el("login-toggle"), managed: true } })));
    } else el("settings-login").innerHTML = '<p class="hint">Starting Foreman at login is unavailable in this copy.</p>';

    const providerState = Object.fromEntries(Object.entries(this.providers.providers).map(([agent, row]) => [agent, row.on]));
    const updateRoutes = async () => {
      const info = await api("/api/providers").catch(() => null);
      if (info && root.isConnected) {
        this.providers = info;
        el("global-routing").innerHTML = routingRows(info);
      }
    };
    for (const agent of Object.keys(providerState)) {
      field("provider-" + agent, "agents", async on => {
        if (!on && !Object.keys(providerState).some(other => other !== agent && providerState[other])) throw new Error("Keep one provider on. Turn on the other provider first.");
        await put({ providers: { [agent]: { off: !on } } });
        providerState[agent] = on;
        void updateRoutes();
      });
      field("ceiling-" + agent, "agents", async next => {
        await put({ ceilings: { [agent]: next } });
        void updateRoutes();
      }, input => input.value === "" ? null : input.valueAsNumber);
      const button = root.querySelector(`[data-provider-test="${agent}"]`);
      const status = root.querySelector(`[data-provider-status="${agent}"]`);
      button.onclick = async () => {
        button.disabled = true;
        status.textContent = "Testing…";
        try {
          await api("/api/providers/test", { method: "POST", body: { agent } });
          await updateRoutes();
          status.textContent = this.providers.providers[agent].last_test?.message || "Test complete.";
        } catch (error) { status.textContent = error.message + " Try again."; }
        finally { button.disabled = false; }
      };
    }
    const showModelInfo = data => {
      el("coding-ladder").innerHTML = `<h3>Default coding ladder</h3><p class="hint">These settings use the default coding rule for a medium task. Project rules and task effort can change the starting point.</p>
        ${data.coding_ladder?.length ? `<ol>${data.coding_ladder.map(rule => `<li>${esc(modelLabel(rule))}, ${esc(rule.effort)} effort</li>`).join("")}</ol>` : '<p class="empty">No retry models are available. Check for new models and choose a reported coding model.</p>'}`;
      el("model-warnings").innerHTML = (data.model_warnings || []).map(w => `<p class="inline-error">${esc(w)}</p>`).join("");
    };
    showModelInfo(this.data);
    const refreshModelInfo = async () => {
      const revision = table.revision;
      const data = await api("/api/settings").catch(() => null);
      if (!data || !root.isConnected || revision !== table.revision || table.busy) return;
      table.render({ global: data });
      showModelInfo(data);
    };
    const retry = async change => {
      const before = this.data.escalation;
      await put({ escalation: { off: before?.off ?? false, ceiling: { codex: "", claude: "", ...before?.ceiling, ...change.ceiling }, ...("off" in change ? { off: change.off } : {}) } });
      void refreshModelInfo();
    };
    field("retry-on", "agents", on => retry({ off: !on }));
    for (const agent of ["codex", "claude"]) field("retry-limit-" + agent, "agents", next => retry({ ceiling: { [agent]: next } }));

    const host = el("global-model-table");
    const table = mountModelTable(host, {
      catalog: this.models?.agents || {}, global: this.data, write: put,
      save: save.agents, feedback: el("settings-agents").querySelector(".setting-feedback"),
      changed: () => {
        void api("/api/models/seen", { method: "POST", action: { control: null } }).catch(() => {});
        void updateRoutes();
        void refreshModelInfo();
        void this.refreshKinds?.();
      },
    });
    const listStatus = models => models ? `Checked ${when(models.checked)}${models.stale ? ". The CLI is unavailable, so Foreman is showing its last list." : "."}` : "No model list is available. Check again to refresh it.";
    const renderModelCards = () => {
      const root = el("model-recommendations");
      root.innerHTML = modelCards(this.models?.recommendations);
      bindModelCards(root, api, this.refreshModelCards);
    };
    this.refreshModelCards = async () => {
      const models = await api("/api/models").catch(() => null);
      if (!models || !el("model-recommendations")) return;
      const changed = JSON.stringify(models.recommendations) !== JSON.stringify(this.models?.recommendations);
      this.models = models;
      el("model-list-status").textContent = listStatus(models);
      if (changed) renderModelCards();
    };
    renderModelCards();
    el("model-list-status").textContent = listStatus(this.models);
    action("models-refresh", async () => {
      const models = await api("/api/models?refresh=1", { method: "GET", action: { control: el("models-refresh"), busy: "Refreshing models…", error: saveStatus("models-refresh") } });
      for (const agent of ["claude", "codex"]) if (models.agents?.[agent]?.some(m => m.id)) MODELS[agent] = models.agents[agent];
      this.models = models;
      renderModelCards();
      table.render({ catalog: models.agents });
      const data = await api("/api/settings");
      for (const agent of ["codex", "claude"]) {
        const input = el("retry-limit-" + agent), active = input.value;
        const choices = (models.agents?.[agent] || []).filter(m => data.retry_models?.[agent]?.includes(m.id));
        input.replaceChildren(new Option(`Default (${data.default_escalation_ceiling?.[agent] || ""})`, ""));
        if (active && !choices.some(m => m.id === active)) {
          const unavailable = new Option("Saved limit unavailable. Choose another", active);
          unavailable.disabled = true;
          input.add(unavailable);
        }
        for (const model of choices) input.add(new Option(model.name, model.id));
        input.value = active;
      }
      showModelInfo(data);
      el("model-list-status").textContent = listStatus(models);
      await this.refreshKinds?.();
    }, el("model-list-status"));
    return refreshModelInfo;
  },
};
