import { view, current, healthCard, cliUpdatesCard, selfUpdateCard, theme, setTheme, alertsOn, setReplyAlerts, notificationStatus, MODELS, modelLabel, routingRows } from "./app.js";
import { api, esc, when, numberOptions, testFileLimits, timeOptions } from "./view-helpers.js";
import { settingRow, layoutSettingRows, panelSaves, saveFeedback, bindSetting, mountSettingsSections, settingsNav } from "./settings-controls.js";
import { mountModelTable } from "./model-table.js";

const sections = {
  appearance: "Appearance and alerts",
  mac: "This Mac and limits",
  agents: "Agents and models",
  remote: "Remote access",
  updates: "Updates",
  data: "Data and clean-up",
};

const checked = on => on ? "checked" : "";
const toggle = (id, on) => `<input type="checkbox" id="${id}" aria-describedby="${id}-help" ${checked(on)}>`;
const select = (id, options) => `<select id="${id}" aria-describedby="${id}-help">${options}</select>`;
const remoteInput = (id, mode, value) => `<input id="${id}" aria-describedby="${id}-help" inputmode="${mode}" autocapitalize="none" spellcheck="false" value="${esc(value)}">`;
const limit = (id, name, help, choices, value, suggested) => settingRow(id, name, help,
  select(id, numberOptions(choices, value, suggested)));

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
  return `<p>${r.cores} cores, ${gib(r.memory)} memory, load ${r.load.map(n => n.toFixed(1)).join(", ")} over 1, 5 and 15 minutes, ${report.heavy.running.length + report.light.running.length} running and ${report.heavy.waiting.length + report.light.waiting.length} waiting.</p>
    <details class="adv"><summary>Memory and work details</summary>
      <p>Swap ${r.swapUsed != null && r.swapTotal != null ? gib(r.swapUsed) + " of " + gib(r.swapTotal) + " used" : "unavailable"}. Memory pressure ${esc(r.pressure ?? "unavailable")}.</p>
      ${["heavy", "light"].map(key => `<h3>${key === "heavy" ? "Heavy" : "Light"} work</h3><p>Running</p>${list(report[key].running, "running")}<p>Waiting</p>${list(report[key].waiting, "waiting")}`).join("")}
      <p class="hint">${report.samples ? "Suggestions use this week’s measurements." : "Starting suggestions apply until Foreman records measurements."}</p>
    </details>`;
}

function bindMachineLimits(el, saveAt, put) {
  const number = input => Number(input.value);
  let concurrency = number(el("conc")), heavy = number(el("heavy-jobs"));
  const changeLimits = changes => saveAt(el(Object.hasOwn(changes, "concurrency") ? "conc" : "heavy-jobs"))(async () => {
    const before = { concurrency, heavy_at_once: heavy };
    const apply = async body => {
      const saved = await put(body);
      concurrency = saved.concurrency ?? 3;
      heavy = saved.heavy_at_once ?? 1;
    };
    await apply(changes);
    return async () => {
      await apply(Object.fromEntries(Object.keys(changes).map(key => [key, before[key]])));
      if (number(el("conc")) === changes.concurrency) el("conc").value = concurrency;
      if (number(el("heavy-jobs")) === changes.heavy_at_once) el("heavy-jobs").value = heavy;
      el(Object.hasOwn(changes, "concurrency") ? "conc" : "heavy-jobs").focus();
    };
  }, () => {
    if (number(el("conc")) === changes.concurrency) el("conc").value = concurrency;
    if (number(el("heavy-jobs")) === changes.heavy_at_once) el("heavy-jobs").value = heavy;
  });
  el("conc").onchange = () => changeLimits({ concurrency: number(el("conc")) });
  el("heavy-jobs").onchange = () => changeLimits({ heavy_at_once: number(el("heavy-jobs")) });
  return changeLimits;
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
      ${settingRow(ceiling, name + " allowance limit (%)", "Switch providers for eligible steps at this limit. Leave blank to turn the limit off.",
        `<input id="${ceiling}" type="number" min="1" max="100" step="1" value="${esc(ceilings?.[agent] ?? "")}" aria-describedby="${ceiling}-help">`)}
      <details class="adv"><summary>${name} provider status</summary><p>${esc(row.why)} ${esc(details.join(", "))}</p>
      <button type="button" class="quiet" data-provider-test="${agent}">Test ${name} now</button>
      <p class="hint" role="status" data-provider-status="${agent}">${row.last_test ? esc(when(row.last_test.at) + ", " + row.last_test.message) : "No test yet."}</p></details>`;
  }).join("");
}

function panel(id, body) {
  return `<section class="stack settings-panel" id="settings-${id}" aria-labelledby="settings-title-${id}" hidden>
    <h2 id="settings-title-${id}">${sections[id]}</h2>${saveFeedback}${body}</section>`;
}

export const settings = {
  async load() {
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
    const suggestion = this.machine?.suggestion;
    view.innerHTML = `<div class="page-head"><h1>Settings</h1></div><div class="settings-layout" id="settings-layout">
      ${settingsNav(sections, "Settings sections")}
      <div class="stack">
        ${panel("appearance", `<div class="card form">
          ${settingRow("settings-theme", "Theme", "System follows your Mac’s appearance.", select("settings-theme", ["System", "Light", "Dark"].map(label => `<option value="${label.toLowerCase()}" ${theme() === label.toLowerCase() ? "selected" : ""}>${label}</option>`).join("")))}
          ${settingRow("settings-replies", "Reply alerts", "Show reply pop-ups and any system notifications you have allowed.", toggle("settings-replies", alertsOn()))}
          <div class="setting-row"><div><strong>System notifications</strong><p class="hint" id="chat-notification-hint" ${notification.hint ? "" : "hidden"}>${notification.hint}</p></div>
            <div class="setting-control"><span class="state${notification.tone}" id="chat-notification-status" role="status">${notification.label}</span><button type="button" class="quiet" id="chat-notifications" ${notification.canRequest ? "" : "hidden"}>Turn on notifications</button></div></div>
          ${settingRow("morning-time", "Morning summary", "Send finished work and decisions to paired Telegram chats at this Mac’s local time.", select("morning-time", timeOptions(d.morning_summary ?? "08:00")))}
          <details class="adv"><summary>About the morning summary</summary><p class="hint">The summary includes finished tasks, decisions waiting for you, stuck tasks, builds cut and tokens used. Set up Telegram in each project’s settings.</p></details>
          <div class="actions"><button type="button" class="quiet" id="morning-send">Send summary now</button><span role="status" class="hint" id="morning-status"></span></div>
        </div>`)}
        ${panel("mac", `<div class="card form"><div id="machine-reading">${machineReading(this.machine)}</div>
          <div class="actions"><button type="button" class="quiet" id="machine-refresh">Refresh readings</button><button type="button" class="quiet" id="machine-apply" ${suggestion ? "" : "hidden"}>Apply both suggested limits</button></div>
          ${settingRow("scheduler", "Scheduler", "The old scheduler uses the limits below. The new scheduler uses available cores and memory. Switch after one clean day of shadow comparison. A change applies to the next job.", select("scheduler", `<option value="old" ${d.scheduler !== "new" ? "selected" : ""}>Old scheduler</option><option value="new" ${d.scheduler === "new" ? "selected" : ""}>New scheduler</option>`))}
          <div id="machine-limits" class="form">
            ${limit("conc", "Tasks at once", "Choose how many tasks run together. Chat can still reply while tasks wait.", [1, 2, 3, 4, 5, 6], d.concurrency ?? 3, suggestion?.concurrency)}
            ${limit("heavy-jobs", "Heavy jobs at once", "Builds, installs and checks share these slots. A release uses them exclusively.", [1, 2, 3], d.heavy_at_once ?? 1, suggestion?.heavy_at_once)}
          </div>
          ${limit("landing-batch-size", "Tasks per landing batch", "Waiting tasks from one project can share checks. Choose 1 to check each task separately.", Array.from({ length: 10 }, (_, i) => i + 1), d.landing_batch_size ?? 5)}
          ${limit("test-files-at-once", "Test files at once", "Limit parallel test files in supported runners. Projects can override it.", testFileLimits, d.test_files_at_once ?? 4)}
          ${settingRow("terminal-app", "Terminal app", "Open in Terminal uses this app in the task’s folder.", select("terminal-app", (d.terminal_apps ?? ["Terminal"]).map(app => `<option ${app === d.terminal_app ? "selected" : ""}>${esc(app)}</option>`).join("")))}
          <div id="settings-login"></div>
        </div>`)}
        ${panel("agents", `<section class="card form" id="providers"><h3>AI providers</h3><div id="provider-rows" class="form">${providerRows(this.providers, d.ceilings)}</div>
          <div class="actions"><button type="button" class="quiet" id="models-refresh">Check for new models</button><span class="hint" id="model-list-status" role="status"></span></div></section>
          <section class="card form" id="global-model-table"></section>
          <section class="card form" id="work"><div id="global-routing">${routingRows(this.providers)}</div>
            <details class="adv"><summary>When a task keeps failing</summary><div class="form">
              ${settingRow("retry-on", "Raise coding effort or switch models", "Move up one setting when a fix fails again or a task gets stuck twice for the same reason.", toggle("retry-on", !d.escalation?.off))}
              ${["codex", "claude"].map(agent => settingRow("retry-limit-" + agent, "Strongest retry model for " + (agent === "codex" ? "Codex" : "Claude"), "Foreman can retry with models up to this one.", select("retry-limit-" + agent, `<option value="">Default (${esc(d.default_escalation_ceiling?.[agent] || "")})</option>${d.escalation?.ceiling?.[agent] && !d.retry_models?.[agent]?.includes(d.escalation.ceiling[agent]) ? `<option selected disabled value="${esc(d.escalation.ceiling[agent])}">Saved limit unavailable — choose another</option>` : ""}${(this.models?.agents?.[agent] || []).filter(m => d.retry_models?.[agent]?.includes(m.id)).map(m => `<option value="${esc(m.id)}" ${m.id === d.escalation?.ceiling?.[agent] ? "selected" : ""}>${esc(m.name)}</option>`).join("")}`))).join("")}
              <div id="coding-ladder"></div>
            </div></details><div id="model-warnings"></div>
          </section><section id="kind-models" class="card form"></section>`)}
        ${panel("remote", `<div class="card form">
          <p class="hint">Anyone who can open the board at these addresses can start agents and land code.</p>
          ${settingRow("board-address", "Board address for links", "Telegram links use this address. Enter an HTTPS address with just a host and optional port, or leave it blank.", remoteInput("board-address", "url", d.board_address))}
          ${settingRow("other-address", "Other address the board is also reached at", "Enter a second HTTPS address with just a host and optional port, or leave it blank.", remoteInput("other-address", "url", d.other_address))}
          <h3>Tailscale</h3>
          ${settingRow("tailscale-login", "Allowed Tailscale login", "Enter your Tailscale login to allow only that login. Leave it blank to allow every login on your tailnet.", remoteInput("tailscale-login", "email", d.tailscale_login))}
          <p class="hint">Never use Tailscale Funnel for this address. Funnel makes the board public.</p>
          <details class="adv"><summary>Set up Tailscale on this Mac</summary>
            <p class="hint">Run <code>tailscale serve --bg 4317</code> in Terminal on this Mac.</p>
            <p class="hint">Run <code>tailscale serve status</code> to find the HTTPS address, then enter it in one of the address fields above.</p>
            <p class="hint">Foreman never starts or changes Tailscale.</p>
          </details>
          <h3>Traefik</h3>
          <p class="hint">This route is reachable from the internet behind your Google sign-in.</p>
          ${settingRow("proxy-address", "Proxy address", "Enter the NAS’s LAN IPv4 address. Clear it to turn off this route.", remoteInput("proxy-address", "decimal", d.proxy_address))}
          ${settingRow("allowed-sign-in", "Allowed sign-in", "Enter the Google email address allowed to open the board through Traefik. Leave it blank to refuse all Traefik sign-ins.", remoteInput("allowed-sign-in", "email", d.allowed_sign_in))}
          ${settingRow("proxy-secret", "Proxy secret", "Traefik sends this secret to Foreman. Regenerating it requires updating Traefik with the new value.", `<button class="quiet" type="button" id="proxy-secret" aria-labelledby="proxy-secret-label" aria-describedby="proxy-secret-help"><span id="proxy-secret-label">${proxySecretLabel(d)}</span></button>`)}
          <p class="hint" id="proxy-secret-error" role="status"></p>
          <div id="proxy-secret-once" hidden></div>
          <p class="hint" id="proxy-status" role="status">${esc(proxyStatus(d.proxy_status))}</p>
          <details class="adv"><summary>Traefik setup block</summary>
            <p class="hint">Set Board address to the Traefik HTTPS address. Reserve a fixed address for this Mac on your router.</p>
            <p class="hint">Paste this block into Traefik’s file provider. Replace the Google sign-in middleware placeholder with your existing middleware, including its provider suffix if needed. Under its <code>forwardAuth</code>, list <code>X-Forwarded-User</code> in <code>authResponseHeaders</code> so Traefik replaces the header clients send with the signed-in email.</p>
            <p class="hint">Replace any address, port or secret placeholders before using the block. If macOS asks once to accept incoming connections for Node, only you can answer.</p>
            <pre class="setup-value" id="traefik-block">${esc(traefikBlock(d))}</pre>
            <button class="quiet" type="button" id="traefik-copy" data-copy="${esc(traefikBlock(d))}">Copy Traefik block</button>
          </details>
        </div>`)}
        ${panel("updates", `<div class="card form"><h3>Foreman updates</h3>
          ${settingRow("self-update-auto", "Update Foreman automatically", "Update after this project’s tasks land.", toggle("self-update-auto", d.self_update_auto !== false))}
          <button type="button" class="quiet" data-self-update="check">Check for Foreman updates now</button>
          <div id="settings-cli">${cliUpdatesCard(d.cli_updates)}</div></div><div id="settings-update-state">${selfUpdateCard(d.self_update)}</div>`)}
        ${panel("data", `${healthCard(d.health)}
          <section class="card form"><h3>Project map drafts</h3>
            ${limit("map-stale-commits", "Commits behind the base", "Offer to refresh a map draft after this many new commits.", [20, 50, 100, 200], d.map_stale_commits ?? 50)}
            ${limit("map-stale-days", "Days behind the base", "Offer to refresh a map draft when the base has moved and this many days have passed.", [7, 14, 30], d.map_stale_days ?? 14)}
          </section>`)}
      </div></div>`;
    this.root = view.querySelector("#settings-layout");
    const root = this.root;
    mountSettingsSections(root, location, history, sections, "/settings", { "#health": "data", "#providers": "agents" });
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
        button.disabled = true;
        try { await run(); }
        catch (error) { status.textContent = error.message + " Try again."; }
        finally { button.disabled = false; }
      };
    };
    function saveStatus(id) { return el(id).closest(".settings-panel").querySelector("[data-save-status]"); }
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
      const { proxy_secret, ...saved } = await api("/api/settings/proxy-secret", { method: "POST" });
      Object.assign(this.data, saved);
      newProxySecret = proxy_secret;
      el("proxy-secret-once").innerHTML = `<div class="form"><p class="hint">Copy it now. Foreman will not show it again.</p>
        <pre class="setup-value">${esc(proxy_secret)}</pre>
        <button class="quiet" type="button" data-copy="${esc(proxy_secret)}">Copy secret</button></div>`;
      el("proxy-secret-once").hidden = false;
      refreshProxy();
    }), el("proxy-secret-error"));
    action("morning-send", async () => {
      el("morning-status").textContent = "Sending…";
      const { sent, failed } = await api("/api/summary/send", { method: "POST" });
      el("morning-status").textContent = failed ? `${sent} sent. ${failed} could not be sent.` : sent ? `${sent} sent.` : "Nothing new to send to paired projects.";
    }, el("morning-status"));
    value("scheduler", "mac", "scheduler");
    const changeLimits = bindMachineLimits(el, input => atRow("mac", input), put);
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
      const { suggestion } = this.machine || {};
      el("machine-apply").hidden = !suggestion;
      for (const [id, key] of [["conc", "concurrency"], ["heavy-jobs", "heavy_at_once"]]) {
        const input = el(id), currentValue = number(input);
        const options = numberOptions([...input.options].map(option => Number(option.value)), currentValue, suggestion?.[key]);
        if (input.dataset.options !== options && document.activeElement !== input) {
          input.dataset.options = options;
          input.innerHTML = options;
        }
      }
    };
    action("machine-refresh", refreshMachine);
    const timer = setInterval(() => {
      if (root.isConnected && !document.hidden && !el("settings-mac").hidden && !el("machine-reading").contains(document.activeElement)) void refreshMachine();
    }, 15_000);
    this.unmount = () => clearInterval(timer);
    action("machine-apply", () => {
      const { concurrency, heavy_at_once } = this.machine.suggestion;
      el("conc").value = concurrency;
      el("heavy-jobs").value = heavy_at_once;
      return changeLimits({ concurrency, heavy_at_once });
    });
    value("landing-batch-size", "mac", "landing_batch_size", number);
    value("test-files-at-once", "mac", "test_files_at_once", number);
    value("terminal-app", "mac", "terminal_app");
    value("map-stale-commits", "data", "map_stale_commits", number);
    value("map-stale-days", "data", "map_stale_days", number);
    value("self-update-auto", "updates", "self_update_auto");

    const login = this.data.login_item;
    if (login) {
      el("settings-login").innerHTML = settingRow("login-toggle", "Start Foreman when you log in",
        "Turning it on restarts Foreman. Turning it off stops Foreman. Start it again from Terminal with npm start.", toggle("login-toggle", login.active));
      if (login.installed && !login.active) el("settings-login").insertAdjacentHTML("beforeend", '<p class="hint">The login item is installed. Turn this on to restart Foreman under it.</p>');
      field("login-toggle", "mac", enabled => api("/api/settings/login-item", { method: "POST", body: { enabled } }));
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
      save: (...args) => {
        host.after(el("settings-agents").querySelector(".setting-feedback"));
        return save.agents(...args);
      },
      changed: () => {
        void api("/api/models/seen", { method: "POST" }).catch(() => {});
        void updateRoutes();
        void refreshModelInfo();
        void this.refreshKinds?.();
      },
    });
    const listStatus = models => models ? `Checked ${when(models.checked)}${models.stale ? ". The CLI is unavailable, so Foreman is showing its last list." : "."}` : "No model list is available. Check again to refresh it.";
    el("model-list-status").textContent = listStatus(this.models);
    action("models-refresh", async () => {
      const models = await api("/api/models?refresh=1");
      for (const agent of ["claude", "codex"]) if (models.agents?.[agent]?.some(m => m.id)) MODELS[agent] = models.agents[agent];
      this.models = models;
      table.render({ catalog: models.agents });
      const data = await api("/api/settings");
      for (const agent of ["codex", "claude"]) {
        const input = el("retry-limit-" + agent), active = input.value;
        const choices = (models.agents?.[agent] || []).filter(m => data.retry_models?.[agent]?.includes(m.id));
        input.replaceChildren(new Option(`Default (${data.default_escalation_ceiling?.[agent] || ""})`, ""));
        if (active && !choices.some(m => m.id === active)) {
          const unavailable = new Option("Saved limit unavailable — choose another", active);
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
