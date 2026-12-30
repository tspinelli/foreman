import { view, store, patch, trail, projectNav, projectName, loadOverview, mountDiff, setupModule, readProjectFields, paintJiraOptions, paintJiraPicker, wireRuleHelp, paintProjectConnections, MODELS, setModelFields, routingRows } from "./app.js";
import { api, esc, folderPath, when, md } from "./view-helpers.js";
import { layoutSettingRows, panelSaves, saveFeedback, mountSettingsSections, settingsNav } from "./settings-controls.js";
import { mountModelTable } from "./model-table.js";
import { projectFieldGroups, syncReleaseTargets } from "./project-fields.js";
import { fullSuite } from "./ui-helpers.js";
import { mountAndroidSigning } from "./page-release-android.js";
import { lowRiskSettingsHost, mountLowRiskSettings } from "./low-risk.js";

const sections = {
  basics: "Basics",
  checks: "Checks",
  release: "Try it and release",
  connections: "Jira and Telegram",
  agents: "Agents and lanes",
  preparation: "Preparation and shared files",
};

const anchors = { "#pf-setup-review": "preparation", "#pf-adv": "preparation", "#project-map": "preparation", "#release-launch": "checks" };

function panel(id, body) {
  return `<section class="stack settings-panel" id="settings-${id}" aria-labelledby="settings-title-${id}" hidden>
    <h2 id="settings-title-${id}">${sections[id]}</h2>${body}</section>`;
}

function projectPanels(project, branches, path, lfs) {
  const fields = projectFieldGroups(project, branches);
  const card = body => `<div class="card form">${body}</div>`;
  return [
    panel("basics", card(`<div class="setting-row"><div><strong>Repository</strong></div><div class="setting-control prose actions flush project-folder">${folderPath(path)}<button type="button" class="quiet" data-open-folder="${esc(project.id)}" data-folder="project">Open in Finder</button><p class="hint">Open this project’s folder on this Mac.</p></div></div>
      ${lfs ? `<div class="setting-row"><div><strong>Large files (Git LFS)</strong></div><div class="setting-control prose">
        <p class="hint">${esc(lfs.message)}</p><code>${esc(lfs.fix)}</code>
        <p class="hint">After changing .gitattributes, open Settings, expand Remotes under Health check and choose Check remotes.</p></div></div>` : ""}
      ${fields.basics}`)),
    panel("checks", card(`${fields.tests}<div class="setting-row"><div><label for="pf-landing-limit">Tasks on their way to landing</label></div><div class="setting-control">
      <select id="pf-landing-limit" class="short-field" aria-describedby="pf-landing-limit-hint">${Array.from({ length: 11 }, (_, n) => `<option value="${n}" ${n === (project.gates?.landing_limit ?? 0) ? "selected" : ""}>${n || "No limit"}</option>`).join("")}</select>
      <p class="hint" id="pf-landing-limit-hint">When this many tasks are in checks, ready for review or landing, approved tasks wait before they start building. Planning goes on.</p></div></div>
      <details class="adv" id="learned-isolation"><summary>Learned tests that run alone</summary>
      <p class="hint">Foreman learns a file after it fails in parallel and passes alone on two calm runs. Undo returns the file to the normal schedule unless it is also on a permanent list.</p>
      <div class="stack" data-isolation-list><p class="empty">Loading learned tests…</p></div><p class="hint" data-isolation-status role="status"></p></details>
      <details class="adv"><summary>Tests that failed under load</summary>
      <p class="hint">These tests failed during landing checks or before a release and passed when the failed files ran again.</p>
      ${project.load_flaky?.length ? `<ul class="rows flat cols">${project.load_flaky.map(entry => `<li>
        <strong class="t">${esc(entry.test)}</strong>
        <span>Passed on repeat ${entry.count} ${entry.count === 1 ? "time" : "times"}</span>
        <span>Last seen on ${esc(new Date(entry.last).toLocaleDateString())} ${entry.task ? `in <a href="/t/${encodeURIComponent(entry.task)}">${esc(entry.task)}</a>` : "before a release"}.</span>
      </li>`).join("")}</ul>` : '<p class="empty">No tests have failed during landing or before a release and then passed on repeat yet.</p>'}</details>${fields.build}
      <details class="adv"><summary>Advanced</summary><div class="form">${fields.extraChecks}${fields.security}</div></details>`)),
    panel("release", card(`${fields.targets}${fields.releaseCommand}
      <div class="setting-row"><div><strong>Build number source</strong></div><div class="setting-control">Xcode project version, then the BUILD file<p class="hint">Foreman reads the number from the project’s base branch.</p></div></div>
      <details class="adv"><summary>Release checks, notes and exports</summary><div class="form">${fields.releaseOptions}</div></details><div id="android-release-settings"></div>`)),
    panel("connections", fields.connections),
    panel("agents", card(`${fields.coder}
      <details class="adv"><summary>Advanced</summary><div class="form">${fields.quick}${fields.critic}
      <div><label><input type="checkbox" role="switch" id="pf-standing-spec" aria-describedby="pf-spec-hint" ${project.standing_spec ? "checked" : ""}> Keep a standing spec</label><p class="hint" id="pf-spec-hint">Save approved behaviour when tasks land. Future plans can add, change or remove spec lines. Quick changes need a review to add to the spec.</p></div><h3>Research</h3>${fields.research}</div></details>`)
      + lowRiskSettingsHost
      + '<section class="card form" id="project-model-table"><p class="empty">Loading model overrides…</p></section><section id="project-tuning" class="stack"><p class="empty">Loading models…</p></section><section id="kind-models" class="card form"></section>'),
    panel("preparation", `<div class="card"><details class="adv" id="pf-setup-review"><summary>Check this project’s setup</summary><div class="form" id="project-setup"></div></details></div>
      <div class="card form"><details class="adv" id="pf-adv"><summary><h3>Prepare a task copy</h3></summary><div class="form">${fields.preparation}
        <div class="setting-row"><div><label for="pf-reference">Reference folders and files</label></div><div class="setting-control">
          <textarea id="pf-reference" class="code" rows="3" aria-describedby="pf-reference-hint">${esc((project.reference || []).join("\n"))}</textarea>
          <p id="pf-reference-hint" class="hint">List one read-only reference folder or file per line.</p>
          <details class="adv"><summary>More about reference folders</summary><p class="hint">Use large folders or files git ignores, such as databases, sounds and images. Foreman links them read-only into every task copy at the same place and never copies them.
            Foreman stops a step that changes a file's size or modified time. A task that needs to change them stops and says so. Folders can't contain links or secret files.</p></details></div></div>
        ${setupModule.retentionField(project)}</div></details>
      <details class="adv"><summary><h3>Rules and shared instructions</h3></summary><div class="form">${fields.rules}</div></details>
      <details class="adv"><summary><h3>Project map</h3></summary><div class="form"><label><input id="pf-map" role="switch" type="checkbox" ${(project.project_map ?? ["ibird-react", "db-manager"].includes(project.id)) ? "checked" : ""}> Keep a project map</label><p class="hint">Let agents use a guide to the project’s structure after you review it.</p><div id="project-map"></div></div></details></div>`),
  ].join("");
}

export const projectSettings = {
    async load({ p }) {
      this.p = p; document.title = "Project settings — Foreman";
      view.innerHTML = `<div class="page-head">${trail([`/p/${p}`, projectName(p)])}<h1>Project settings</h1>${projectNav(p, "settings")}</div><div id="pe" class="stack"><p class="empty">Loading…</p></div>`;
      const root = document.getElementById("pe");
      const url = `/api/projects/${encodeURIComponent(p)}`;
      const [data, branchInfo, health] = await Promise.all([
        api(url + "?view=settings"), api(url + "?view=branches").catch(() => null), api("/api/health").catch(() => null),
      ]);
      if (!root.isConnected) return;
      const project = { ...data.project, share_access: data.share_access, shared_rules_default: data.shared_rules_default };
      const branches = branchInfo?.branches?.length ? [...new Set([project.base, ...branchInfo.branches].filter(Boolean))] : undefined;
      const path = project.repo + (project.subdir ? "/" + project.subdir : "");
      const lfs = health?.items?.find(item => item.id === `lfs-${p}`);
      root.className = "settings-layout";
      root.innerHTML = `${settingsNav(sections, "Project settings sections")}
        <form class="stack form project-form" id="pf" autocomplete="off">${saveFeedback}${projectPanels(project, branches, path, lfs)}</form>`;
      mountSettingsSections(root, location, history, sections, `/p/${encodeURIComponent(p)}/settings`, anchors);
      void mountLowRiskSettings(root.querySelector("#low-risk-settings"), p);
      const form = root.querySelector("#pf");
      const commands = form.querySelector("#pf-checks"), patterns = form.querySelector("#check-patterns");
      const renderPatterns = (saved) => {
        const suite = fullSuite({ gates: { tests: form.querySelector("#pf-g-tests").value, tests_full: form.querySelector("#pf-g-tests_full").value } });
        const previous = new Map([...patterns.querySelectorAll("textarea")].map(input => [input.dataset.command, input.value]));
        const checks = new Set(commands.value.split("\n").map(line => line.trim()).filter(Boolean));
        patterns.innerHTML = [...checks].map((command, i) => {
          if (command === suite) return `<p class="hint">The Tests setting handles the full test suite <code>${esc(command)}</code>.</p>`;
          const value = (saved ? undefined : previous.get(command)) ?? (saved ?? project.check_files)?.find(row => row.command.trim() === command)?.files.join("\n") ?? "";
          return `<label for="pf-patterns-${i}">Run while working only when these files change</label>
            <textarea id="pf-patterns-${i}" data-command="${esc(command)}" class="code" rows="2">${esc(value)}</textarea>
            <p class="hint">For <code>${esc(command)}</code>, enter one pattern per line, like client/ or *.css. Leave blank to run every round. This check always runs before landing.</p>`;
        }).join("");
        layoutSettingRows(patterns);
      };
      renderPatterns();
      layoutSettingRows(form);
      mountTestIsolation(form.querySelector("#learned-isolation"), url + "/test-isolation");
      const mapPanel = document.getElementById("project-map"), mapUrl = `/api/projects/${encodeURIComponent(p)}/map`;
      let enabled = document.getElementById("pf-map").checked;
      this.mapRefresh = async () => {
        try {
          const state = await api(mapUrl);
          const titles = { layout: "Layout", assets: "Assets", database: "Database", "how-to-work": "How to work here", native: "Native dependencies" };
          const draft = state.status === "review" && state.finished ? `data-finished="${esc(state.finished)}"` : "";
          patch(mapPanel, `<button type="button" data-map="" ${draft} ${!enabled || state.status === "running" ? "disabled" : ""}>${state.status === "running" ? "Mapping…" : "Map this project"}</button>
            <p class="hint">${!enabled ? "Turn on Keep a project map to enable mapping."
              : state.status === "running" ? "Mapping is running in the background. You can leave this page. Come back here to review the map when it finishes."
              : state.status === "review" ? "Open each section below to read it, then choose Use this map so agents can use it."
              : "The first map needs your approval. After that, Foreman refreshes it in the background when the base branch changes."}</p>
            ${state.error ? `<p class="inline-error" role="alert">${esc(state.error)}</p>` : ""}
            ${Object.entries(state.notes || {}).map(([key, note]) => `<p>${esc(titles[key])}${note.refreshed ? `, ${esc(when(note.refreshed))}, <code>${esc(note.commit.slice(0, 9))}</code>` : ""}${note.error ? ` <span class="inline-error">${esc(note.error)}</span>` : ""}</p>`).join("")}
            ${Object.entries(state.drafts || {}).map(([key, body]) => `<details class="adv" id="map-draft-${esc(key)}"><summary>${esc(titles[key])}</summary><div class="prose">${md(body)}</div></details>`).join("")}
            ${state.status === "review" && enabled ? `<button type="button" class="primary" data-map="/approve" ${draft}>Use this map</button>` : ""}`);
        } catch (e) { patch(mapPanel, `<p class="inline-error" role="alert">${esc(e.message)} Reload the page to try again.</p>`); }
      };
      mapPanel.onclick = async e => {
        const button = e.target.closest("button[data-map]"); if (!button) return;
        button.disabled = true;
        try { await api(mapUrl + button.dataset.map, { method: "POST", body: { draft_finished: button.dataset.finished } }); await this.mapRefresh(); }
        catch (err) { button.disabled = false; mapPanel.append(err.message); }
      };
      void this.mapRefresh();
      setupModule.mountSetup(document.getElementById("project-setup"), { api, mountDiff, folder: path, project: p });
      if (Object.hasOwn(anchors, location.hash)) {
        const anchor = document.getElementById(location.hash.slice(1));
        anchor.closest("details").open = true;
        anchor.scrollIntoView();
      }
      const tuning = mountProjectTuning(project);
      this.refreshSettings = async () => {
        await Promise.all([paintProjectConnections(p, layoutSettingRows), this.mapRefresh(), (await tuning)?.()]);
      };
      const workflow = async jira => {
        await paintJiraOptions(p, jira);
        if (root.isConnected) layoutSettingRows(form.querySelector("#pf-jira-opts"));
      };
      const read = () => {
        const fields = readProjectFields(project.prepare);
        fields.check_files = [...patterns.querySelectorAll("textarea")].map(input => ({
          command: input.dataset.command, files: input.value.split("\n").map(line => line.trim()).filter(Boolean),
        })).filter(row => row.files.length);
        fields.gates.landing_limit = Number(form.querySelector("#pf-landing-limit").value);
        const reference = form.querySelector("#pf-reference").value.split("\n").map(path => path.trim()).filter(Boolean);
        return { ...fields, reference, jira: fields.jira ?? null, share_agents: fields.share_agents ?? {}, standing_spec: form.querySelector("#pf-standing-spec").checked, project_map: form.querySelector("#pf-map").checked };
      };
      let savedJira = project.jira;
      const write = async (body, undo = false) => {
        const result = await api(url, { method: "PUT", body });
        const updated = result.project;
        project.check_files = updated.check_files;
        if (!root.isConnected) return;
        setupModule.showTrySuggestion(form, result);
        if (Object.hasOwn(body, "project_map")) {
          enabled = updated.project_map;
          void this.mapRefresh();
        }
        if (Object.hasOwn(body, "jira")) {
          const keys = jira => [jira?.project, ...(jira?.also || []).map(flow => flow.project)].filter(Boolean).join(",");
          if (undo || keys(savedJira) !== keys(updated.jira)) void workflow(updated.jira);
          savedJira = updated.jira;
        }
        void loadOverview().catch(() => {});
      };
      void mountAndroidSigning(form.querySelector("#android-release-settings"), p);
      bindProjectForm(form, read, write, form.firstElementChild, project, renderPatterns);
      wireRuleHelp(p);
      await paintProjectConnections(p, layoutSettingRows);
      if (!root.isConnected) return;
      void workflow(project.jira);
      void paintJiraPicker(p);
    },
};

function mountTestIsolation(section, url) {
  const list = section.querySelector("[data-isolation-list]");
  const status = section.querySelector("[data-isolation-status]");
  const date = time => esc(new Date(time).toLocaleString());
  const paint = ({ learned }) => {
    list.innerHTML = learned.length ? learned.map(entry => `<div class="card prose">
      <strong>${esc(entry.file)}</strong>
      <p>Learned ${date(entry.at)} on task ${esc(entry.task)}. Expires ${date(entry.expires)}.</p>
      <p>${esc(entry.test)}, ${esc(entry.failure)}</p>
      <button type="button" class="quiet" data-undo-isolation="${esc(entry.file)}" aria-label="Undo isolation for ${esc(entry.file)}">Undo</button>
    </div>`).join("") : '<p class="empty">No learned tests are running alone. Foreman will show them here if it learns any.</p>';
  };
  section.addEventListener("toggle", async () => {
    if (!section.open) return;
    status.textContent = "";
    try { paint(await api(url)); }
    catch (error) { status.textContent = `${error.message} Close and reopen this section to try again.`; }
  });
  list.onclick = async event => {
    const button = event.target.closest("[data-undo-isolation]");
    if (!button) return;
    if (list.getAttribute("aria-busy") === "true") { status.textContent = "Wait for the current undo to finish."; return; }
    list.setAttribute("aria-busy", "true");
    const file = button.dataset.undoIsolation;
    status.textContent = "Undoing learned isolation…";
    try {
      paint(await api(url, { method: "POST", body: { file }, action: { control: button, managed: true } }));
      status.textContent = `Undid learned isolation for ${file}.`;
      section.querySelector("summary").focus();
    } catch (error) { status.textContent = `${error.message} Choose Undo to try again.`; }
    finally { list.removeAttribute("aria-busy"); }
  };
}

async function mountProjectTuning(project) {
  const p = project.id, host = document.getElementById("project-tuning");
  const tableHost = document.getElementById("project-model-table");
  const routingUrl = "/api/providers?project=" + encodeURIComponent(p);
  let data, providerInfo, global, catalog, error = "";
  host.insertAdjacentHTML("beforebegin", saveFeedback);
  const save = panelSaves(host.previousElementSibling);
  try {
    catalog = await api("/api/models").catch(() => null);
    for (const agent of ["claude", "codex"]) if (catalog?.agents?.[agent]?.some(model => model.id)) MODELS[agent] = catalog.agents[agent];
    [data, providerInfo, global] = await Promise.all([api(`/api/projects/${encodeURIComponent(p)}/tuning`), api(routingUrl), api("/api/settings")]);
  } catch (e) {
    const message = `<p class="inline-error" role="alert">${esc(e.message)} Reopen Project settings to try again.</p>`;
    tableHost.innerHTML = message;
    host.textContent = "";
    return;
  }
  if (!host.isConnected) return;
  const { mountKindModels } = await import("./page-models.js");
  if (!host.isConnected) return;
  const table = mountModelTable(tableHost, {
    catalog: catalog?.agents || data.catalog, global, own: project, save, feedback: host.previousElementSibling,
    write: async body => (await api(`/api/projects/${encodeURIComponent(p)}`, { method: "PUT", body })).project,
    changed: () => {
      void api(routingUrl).then(info => {
        if (!host.isConnected) return;
        providerInfo = info;
        host.querySelector("#project-routing").innerHTML = routingRows(info);
      }).catch(() => {});
      void refreshKinds?.();
    },
  });
  let refreshId = 0;
  const refreshKinds = await mountKindModels(document.getElementById("kind-models"), p, data, refresh);
  function paint() {
    if (!host.isConnected) return;
    void refreshKinds?.(data);
    patch(host, `<div class="card form" id="project-routing">${routingRows(providerInfo)}</div>
      ${error ? `<p class="inline-error" role="alert">${esc(error)}</p>` : ""}`);
    layoutSettingRows(host);
  }
  paint();
  async function refresh(state) {
    const id = ++refreshId;
    if (state) { data = state; paint(); }
    if (table.busy || !host.isConnected) return;
    const revision = table.revision;
    try {
      const [next, settings, updated] = await Promise.all([
        state || api(`/api/projects/${encodeURIComponent(p)}/tuning`), api("/api/settings"), api(`/api/projects/${encodeURIComponent(p)}?view=settings`),
      ]);
      if (id !== refreshId || table.busy || table.revision !== revision || !host.isConnected) return;
      table.render({ global: settings, own: updated.project });
      if (same(next, data) && !error) return;
      data = next;
      error = "";
    }
    catch (e) { error = e.message; }
    paint();
  }
  return refresh;
}

// Keep composite settings (such as build gates) intact when two of their rows change in quick succession.
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function projectChanges(before, after) {
  return Object.fromEntries(Object.entries(after).filter(([key, value]) => !same(before[key], value)));
}

function mergeRows(current, before, after) {
  if (!before || !after || typeof after !== "object" || Array.isArray(after)) return after;
  const result = { ...current };
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (same(before[key], after[key])) continue;
    if (Object.hasOwn(after, key)) result[key] = after[key];
    else delete result[key];
  }
  return result;
}

function bindProjectForm(form, read, write, feedback, project, renderCheckPatterns) {
  const save = panelSaves(feedback);
  const checkSources = ["pf-checks", "pf-g-tests", "pf-g-tests_full"];
  const model = /^mr-research-(a|m|e)$/;
  const jiraChoice = /^pf-j(start|done)-/;
  const keyOf = input => input.dataset.agentPath ? "file:" + input.dataset.agentPath : input.name === "pf-color" ? "colour" : input.id;
  const inputs = () => [...form.querySelectorAll('input[id], select[id], textarea[id], input[name="pf-color"], [data-agent-path]')]
    .filter(input => input.id.startsWith("pf-") && !input.closest("#pf-setup-review, #pf-rule-out") && input.id !== "pf-rule-ask"
      || input.name === "pf-color" || input.dataset.agentPath || model.test(input.id));
  const readControl = input => input.type === "checkbox" ? input.checked : input.value;
  const controls = () => new Map(inputs().filter(input => input.type !== "radio" || input.checked)
    .map(input => [keyOf(input), readControl(input)]));
  let observed = { ...read(), jira: project.jira ?? null }, confirmed = observed;
  const committedControls = controls();
  let observedControls = controls();
  const inheritedResearch = project.model_rules?.plan || store.overview.settings?.model_rules?.plan || { agent: project.agent || "claude", model: "" };
  const show = (keys, values, fields, focus) => {
    if (!form.isConnected) return;
    if (Object.hasOwn(fields, "model_rules")) {
      setModelFields("research", "research", fields.model_rules.research, inheritedResearch, "Same as planning");
    }
    for (const input of inputs()) {
      const key = keyOf(input);
      if (!keys.includes(key) || !values.has(key) || model.test(key)) continue;
      const value = values.get(key);
      if (input.type === "checkbox") input.checked = value;
      else if (input.type === "radio") input.checked = input.value === value;
      else input.value = value;
      if (focus && key === focus && (input.type !== "radio" || input.checked)) input.focus();
    }
    if (keys.some(key => checkSources.includes(key))) renderCheckPatterns(fields.check_files);
    if (keys.includes("pf-try")) syncReleaseTargets(form, keys.includes("pf-release-target") ? values.get("pf-release-target") : undefined);
    if (focus && model.test(focus)) form.querySelector("#mr-research-a").focus();
  };
  form.addEventListener("submit", e => e.preventDefault());
  form.addEventListener("keydown", e => {
    if (e.key === "Enter" && e.target.matches('input[type="text"], input[type="number"], input:not([type])') && !e.target.closest("#pf-jira-connection, #pf-tg-connection, #android-release-settings, .rule-help")) {
      e.preventDefault();
      e.target.blur();
      e.target.focus();
    }
  });
  form.addEventListener("change", e => {
    const input = e.target;
    if (!inputs().includes(input) && !model.test(input.id)) return;
    if (!input.reportValidity()) {
      show([keyOf(input)], committedControls, {}, null);
      return;
    }
    if (input.id === "pf-shared-mode" && input.value === "file" && !form.querySelector("#pf-shared-rules").value.trim()) {
      form.querySelector("#pf-shared-rules").focus();
      return;
    }
    // The research picker also updates its companion controls on the document's change handler.
    const changed = () => {
      if (!form.isConnected) return;
      if (checkSources.includes(input.id)) renderCheckPatterns();
      if (input.id === "pf-try") syncReleaseTargets(form);
      const currentValues = controls(), next = read();
      const changes = projectChanges(observed, next);
      // Jira choices load independently. A change elsewhere must never write the workflow form.
      if (input.id !== "pf-jira" && !jiraChoice.test(input.id)) delete changes.jira;
      if (!Object.keys(changes).length) return;
      const before = observed;
      observed = { ...observed, ...changes };
      const keys = [...currentValues.keys()].filter(key => !same(currentValues.get(key), observedControls.get(key)));
      if (!keys.includes(keyOf(input))) keys.push(keyOf(input));
      const row = inputs().find(control => keyOf(control) === keyOf(input))?.closest(".setting-row");
      if (jiraChoice.test(input.id)) {
        form.querySelector("#pf-jira").closest(".setting-row").after(feedback);
      } else if (row?.closest(".settings-panel")?.hidden) {
        form.querySelector("#project-setup").prepend(feedback);
      } else if (row) {
        (row.closest("details:not([open])") || row).after(feedback);
      }
      observedControls = currentValues;
      const remember = values => keys.forEach(key => {
        if (values.has(key)) committedControls.set(key, values.get(key));
      });
      const restore = (previous, values, focus) => {
        const live = controls();
        const unchanged = keys.filter(key => same(live.get(key), currentValues.get(key)));
        const fields = Object.fromEntries(Object.keys(changes).filter(key => same(observed[key], next[key])).map(key => [key, previous[key]]));
        if (!unchanged.some(key => model.test(key))) delete fields.model_rules;
        observed = { ...observed, ...fields };
        show(unchanged, values, fields, focus);
        observedControls = controls();
        if (unchanged.includes("pf-jira")) form.querySelector("#pf-jira").dispatchEvent(new Event("input"));
      };
      return save(async () => {
        const old = Object.fromEntries(Object.keys(changes).map(key => [key, confirmed[key]]));
        const body = Object.fromEntries(Object.entries(changes).map(([key, value]) => [key, mergeRows(confirmed[key], before[key], value)]));
        const oldControls = new Map(committedControls);
        await write(body);
        confirmed = { ...confirmed, ...body };
        remember(currentValues);
        return async () => {
          await write(old, true);
          confirmed = { ...confirmed, ...old };
          remember(oldControls);
          restore(old, oldControls, keyOf(input));
        };
      }, () => restore(confirmed, committedControls), input);
    };
    queueMicrotask(changed);
  });
}
