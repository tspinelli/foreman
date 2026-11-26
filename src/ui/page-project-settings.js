import { view, store, api, esc, patch, bind, trail, folderPath, projectName, when, md, loadOverview, mountDiff, setupModule, insightsModule, projectFields, readProjectFields, paintJiraOptions, paintJiraPicker, wireRuleHelp, paintProjectConnections, MODELS, MODEL_STEPS, modelRuleFields, readModelRule, wireModelRule, setModelFields, refreshModelInheritance, routingRows } from "./app.js";
import { layoutSettingRows, panelSaves, saveFeedback } from "./settings-controls.js";

export const projectSettings = {
    async load({ p }) {
      this.p = p; document.title = "Project settings — Foreman";
      view.innerHTML = `<div class="page-head">${trail([`/p/${p}`, projectName(p)])}<h1>Project settings</h1></div><div id="pe" class="stack"><p class="empty">Loading…</p></div>`;
      const root = document.getElementById("pe");
      const url = `/api/projects/${encodeURIComponent(p)}`;
      const [data, branchInfo] = await Promise.all([
        api(url + "?view=settings"), api(url + "?view=branches").catch(() => null),
      ]);
      if (!root.isConnected) return;
      const project = { ...data.project, share_access: data.share_access, shared_rules_default: data.shared_rules_default };
      const branches = branchInfo?.branches?.length ? [...new Set([project.base, ...branchInfo.branches])] : undefined;
      root.innerHTML = `${saveFeedback}<form class="form project-form" id="pf" autocomplete="off">
        <div class="card form"><h2>Project folder</h2><div class="prose actions flush">${folderPath(project.repo + (project.subdir ? "/" + project.subdir : ""))}<button type="button" class="quiet" data-open-folder="${esc(p)}" data-folder="project">Open in Finder</button></div><p class="hint">Open in Finder shows this folder on this Mac.</p></div>
        <section class="card form" id="pf-setup-review"></section>
        ${projectFields(project, branches)}
        <section class="card form"><h2>Project map</h2><label><input id="pf-map" type="checkbox" ${(project.project_map ?? ["ibird-react", "db"].includes(p)) ? "checked" : ""}> Keep a project map</label><p class="hint">Let agents use a guide to the project’s structure after you review it.</p><div id="project-map"></div></section>
        </form><section id="project-tuning" class="stack"><p class="empty">Loading models…</p></section><section id="kind-models" class="card form"></section>`;
      const form = root.querySelector("#pf");
      layoutSettingRows(form);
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
              : "Map this project has an agent describe the project's layout, assets, database and how to work in it. It runs in the background, so you can leave this page and come back."}</p>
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
      setupModule.mountSetup(document.getElementById("pf-setup-review"), { api, mountDiff, folder: project.repo + (project.subdir ? "/" + project.subdir : ""), project: p });
      if (["#pf-setup-review", "#project-map"].includes(location.hash)) document.getElementById(location.hash.slice(1)).scrollIntoView();
      const tuning = mountProjectTuning(project);
      this.refreshSettings = async () => {
        await Promise.all([paintProjectConnections(p), this.mapRefresh(), (await tuning)?.()]);
      };
      const workflow = async jira => {
        await paintJiraOptions(p, jira);
        if (root.isConnected) layoutSettingRows(form);
      };
      const read = () => {
        const fields = readProjectFields(project.prepare);
        return { ...fields, jira: fields.jira ?? null, share_agents: fields.share_agents ?? {}, project_map: form.querySelector("#pf-map").checked };
      };
      let savedJira = project.jira;
      const write = async (body, undo = false) => {
        const { project: updated } = await api(url, { method: "PUT", body });
        if (!root.isConnected) return;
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
      bindProjectForm(form, read, write, root.querySelector(".setting-feedback"), project);
      void workflow(project.jira);
      void paintJiraPicker(p);
      wireRuleHelp(p);
      await paintProjectConnections(p);
    },
};

async function mountProjectTuning(project) {
  const p = project.id, host = document.getElementById("project-tuning");
  const routingUrl = "/api/providers?project=" + encodeURIComponent(p);
  let data, providerInfo, error = "";
  host.insertAdjacentHTML("beforebegin", saveFeedback);
  const feedback = host.previousElementSibling;
  const save = panelSaves(feedback);
  let pending = 0;
  try {
    const catalog = await api("/api/models").catch(() => null);
    for (const agent of ["claude", "codex"]) if (catalog?.agents?.[agent]?.some(model => model.id)) MODELS[agent] = catalog.agents[agent];
    [data, providerInfo] = await Promise.all([api(`/api/projects/${encodeURIComponent(p)}/tuning`), api(routingUrl)]);
  } catch (e) { host.innerHTML = `<p class="inline-error" role="alert">${esc(e.message)}</p>`; return; }
  if (!host.isConnected) return;
  const { mountKindModels } = await import("./page-models.js");
  if (!host.isConnected) return;
  const refreshKinds = await mountKindModels(document.getElementById("kind-models"), p, data, state => {
    data = state;
    paint();
  });
  const globalRule = (step) => data.global?.general?.[step] || data.current.general[step];
  const overrides = () => data.overrides || { general: project.model_rules || {}, small: project.model_rules_small || {} };
  const smallFallback = (step) => readModelRule(`pg-${step}`) || data.global?.small?.[step] || globalRule(step);
  function paint() {
    if (!host.isConnected || pending) return;
    void refreshKinds?.(data);
    const trialStep = host.querySelector("#trial-step")?.value || "plan";
    const trialEffort = host.querySelector("#trial-effort")?.value || "low";
    const own = overrides();
    patch(host, `<form class="card form" id="project-models"><h2>Models for this project</h2><p class="hint">These choices override the global ones in Settings for this project only. Changes apply to runs that start afterwards.</p>
      ${MODEL_STEPS.map((step) => modelRuleFields(`pg-${step}`, step, own.general[step], globalRule(step), "Same as global")).join("")}
      <div id="project-routing">${routingRows(providerInfo)}</div>
      <details class="adv" id="project-small-models"><summary>Small tasks</summary><div class="form">${MODEL_STEPS.map((step) => modelRuleFields(`ps-${step}`, step, own.small[step], own.general[step] || data.global?.small?.[step] || globalRule(step))).join("")}</div></details>
      </form>
      ${data.trial?.category ? "" : `<section class="card form"><h3>Effort trial for small tasks</h3><p class="hint">Choose one step and effort for new small tasks. Planning trials apply when a task is already sized small before its first plan, such as a small follow-up created from research or a small option chosen from a plan. Foreman checks hourly and stops the trial if acceptance falls or fix rounds rise beyond the allowed margin.</p>
      ${data.trial ? `<strong>${esc(data.trial.step)}, ${esc(data.trial.effort)} effort</strong>
        <ul class="rows"><li>Trial: ${insightsModule.outcomeText(data.trial.evaluation.trial)}</li><li>Normal: ${insightsModule.outcomeText(data.trial.evaluation.normal)}</li></ul>
        <p class="hint">Normal counts comparable small tasks whose first run for this step used the regular setting during the trial.</p>
        <p class="hint">${data.trial.evaluation.verdict === "not-enough" ? "Not enough evidence yet (needs 5 finished tasks each); the current setting stays." : data.trial.evaluation.verdict === "worse" ? "Quality fell outside the margin. Foreman will stop this trial at its next check." : "Quality is within the margin. Keep this effort to use it for small tasks."} Stop trial returns new runs to the normal setting.</p>
        <div class="actions"><button type="button" data-trial="stop">Stop trial</button>${data.trial.evaluation.verdict === "ok" ? '<button type="button" data-trial="keep">Keep this effort</button>' : ""}</div>` :
        `<label for="trial-step">Step to try</label><select id="trial-step"><option value="plan">Planning</option><option value="code">Coding</option><option value="review">Review</option></select>
        <label for="trial-effort">Effort to try</label><select id="trial-effort"><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option></select><button type="button" data-trial="start">Start trial</button>`}</section>`}
      ${error ? `<p class="inline-error" role="alert">${esc(error)}</p>` : ""}`);
    for (const step of MODEL_STEPS) {
      wireModelRule(`pg-${step}`, step, () => globalRule(step), "Same as global");
      wireModelRule(`ps-${step}`, step, () => smallFallback(step));
      const update = () => refreshModelInheritance(`ps-${step}`, step, smallFallback(step));
      bind(document.getElementById(`mr-pg-${step}-a`), "change", update, "inheritance");
      bind(document.getElementById(`mr-pg-${step}-slot`), "change", update, "inheritance");
    }
    const form = host.querySelector("#project-models");
    layoutSettingRows(host);
    bind(form, "submit", e => e.preventDefault());
    for (const step of MODEL_STEPS) {
      for (const [prefix, scope, key] of [[`pg-${step}`, "general", "model_rules"], [`ps-${step}`, "small", "model_rules_small"]]) {
        const inherited = () => scope === "general" ? globalRule(step) : smallFallback(step);
        const label = scope === "general" ? "Same as global" : "Same as above";
        const restore = rule => {
          setModelFields(prefix, step, rule, inherited(), label);
          if (scope === "general") refreshModelInheritance(`ps-${step}`, step, smallFallback(step));
        };
        const write = async rule => {
          const { project: updated } = await api(`/api/projects/${encodeURIComponent(p)}`, { method: "PUT", body: { [key]: { [step]: rule } } });
          data.overrides = { ...overrides(), [scope]: updated[key] || {} };
          const info = await api(routingUrl).catch(() => null);
          if (info && host.isConnected) {
            providerInfo = info;
            host.querySelector("#project-routing").innerHTML = routingRows(info);
            void refreshKinds?.();
          }
        };
        const changed = () => {
          const rule = readModelRule(prefix);
          pending++;
          return save(async () => {
            const before = overrides()[scope][step] ?? null;
            await write(rule);
            return async () => {
              pending++;
              try {
                await write(before);
                if (host.isConnected && same(readModelRule(prefix), rule)) {
                  restore(before);
                  document.getElementById(`mr-${prefix}-a`).focus();
                }
              }
              finally { pending--; }
            };
          }, () => {
            if (host.isConnected && same(readModelRule(prefix), rule)) restore(overrides()[scope][step]);
          }).finally(() => { pending--; });
        };
        for (const part of ["a", "slot", "e"]) bind(document.getElementById(`mr-${prefix}-${part}`), "change", changed, "autosave");
      }
    }
    if (!data.trial) {
      host.querySelector("#trial-step").value = trialStep;
      host.querySelector("#trial-effort").value = trialEffort;
    }
    host.querySelectorAll("[data-trial]").forEach(button => bind(button, "click", async () => {
      button.disabled = true; error = "";
      const action = button.dataset.trial;
      try {
        data = await api(`/api/projects/${encodeURIComponent(p)}/tuning/trial`, { method: "POST", body: { action, step: host.querySelector("#trial-step")?.value, effort: host.querySelector("#trial-effort")?.value } });
      } catch (e) { error = e.message; }
      paint();
    }));

  }
  paint();
  return async () => {
    if (pending || !host.isConnected) return;
    try {
      const next = await api(`/api/projects/${encodeURIComponent(p)}/tuning`);
      if (pending || JSON.stringify(next) === JSON.stringify(data)) return;
      data = next;
    }
    catch (e) { error = e.message; }
    paint();
  };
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

function bindProjectForm(form, read, write, feedback, project) {
  const save = panelSaves(feedback);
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
    if (focus && model.test(focus)) form.querySelector("#mr-research-a").focus();
  };
  form.addEventListener("submit", e => e.preventDefault());
  form.addEventListener("keydown", e => {
    if (e.key === "Enter" && e.target.matches('input[type="text"], input[type="number"], input:not([type])') && !e.target.closest("#pf-jira-connection, #pf-tg-connection, .rule-help")) {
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
      if (row && !jiraChoice.test(input.id)) row.after(feedback);
      else if (jiraChoice.test(input.id)) form.querySelector("#pf-jira").closest(".setting-row").after(feedback);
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
      }, () => restore(confirmed, committedControls));
    };
    queueMicrotask(changed);
  });
}
