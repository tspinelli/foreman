import { esc } from "./view-helpers.js";

const rows = { plan: "Plan", code: "Code", review: "Review" };
const sizes = { small: "Small", large: "Medium or large" };
const kinds = { deps: "Deps tasks", logic: "Logic tasks" };
const notes = { plan: "Also used for the plan check and for research when it follows planning.", code: "Also used for checks.", review: "Also used for security review." };
const agents = { claude: "Claude", codex: "Codex" };
const efforts = { "": "Agent default", auto: "Auto", low: "Low", medium: "Medium", high: "High" };
const keyFor = row => row === "code" ? "execute" : row;
const fieldFor = (column, kind) => kind ? "model_rules_by_category" : column === "small" ? "model_rules_small" : "model_rules";
const stored = (source, row, column, kind) => {
  const field = source?.[fieldFor(column, kind)];
  return (kind ? field?.[kind] : field)?.[keyFor(row)];
};

// Follow the routing order with only the edited cell cleared.
export function clearedRule(global, own, row, column, kind) {
  const fallback = row === "code" ? { agent: "codex", model: "gpt-6.1-sol" } : { agent: "claude", model: "opus" };
  const small = column === "small";
  const globalLarge = stored(global, row, "large") || fallback;
  const general = (small && stored(global, row, "small")) || globalLarge;
  if (kind) {
    const globalKind = own && stored(global, row, column, kind);
    if (globalKind) return { rule: globalKind, label: "Same as global" };
    const projectRule = (small && stored(own, row, "small")) || stored(own, row, "large");
    return { rule: projectRule || general, label: own && !projectRule ? "Same as global" : `Same as ${rows[row]} by size` };
  }
  if (!own) return { rule: small ? globalLarge : fallback, label: "Same as medium or large" };
  const projectLarge = small && stored(own, row, "large");
  return { rule: projectLarge || general, label: projectLarge ? "Same as this project's medium or large" : "Same as global" };
}

export function describe(rule) {
  return `${agents[rule.agent]} ${rule.model || "default"}, ${efforts[rule.effort || ""].toLowerCase()}`;
}

function cell({ catalog, global, own, open }, row, column, kind) {
  const inherited = clearedRule(global, own, row, column, kind);
  const smallCell = kind && clearedRule(global, own, row, "small", kind);
  const small = smallCell?.rule;
  const varies = small && describe(small) !== describe(inherited.rule);
  const current = varies ? `${describe(small)} for small, ${describe(inherited.rule)} for medium or large` : describe(inherited.rule);
  const label = smallCell && smallCell.label !== inherited.label ? `Same as ${rows[row]} by size` : inherited.label;
  const inherit = `${label} (currently ${current})`;
  const saved = stored(own || global, row, column, kind);
  const canClear = own || kind || column === "small";
  const selected = saved || (!canClear && inherited.rule);
  const id = `model-${kind || column}-${row}`;
  const heading = kind ? rows[row] : sizes[column];
  const context = kind ? `${kinds[kind]}, ${heading}, all sizes` : `${rows[row]}, ${heading}`;
  const start = `<div class="model-cell" id="${id}-cell" data-row="${row}" data-column="${column}" data-kind="${kind || ""}">
    <span class="model-heading-mobile hint">${kind ? kinds[kind] : heading}</span>`;
  if (open !== id) return `${start}<div>
    ${!selected && varies ? `<div>${esc(describe(small))} <span class="hint">(small)</span></div>` : ""}
    <div>${esc(describe(selected || inherited.rule))}${!selected && varies ? ' <span class="hint">(medium or large)</span>' : ""}</div>
    ${selected ? "" : `<div class="hint">${esc(label)}</div>`}</div>
    <button type="button" class="quiet" id="${id}-change" data-change-cell="${id}" aria-label="Change ${context}">Change</button></div>`;
  const option = (value, label, selected, disabled = false) =>
    `<option value="${esc(value)}"${selected ? " selected" : ""}${disabled ? " disabled" : ""}>${esc(label)}</option>`;
  const models = Object.entries(agents).map(([agent, name]) => {
    const list = (catalog[agent] || []).filter(model => !kind || model.id);
    const unknown = selected?.agent === agent && !list.some(m => m.id === selected.model);
    return `<optgroup label="${name}">${unknown ? option(agent + "/" + selected.model, `${name} ${selected.model || "default"} (not in the current list)`, true) : ""}
      ${list.map(m => option(agent + "/" + m.id, m.name || m.id, selected?.agent === agent && selected.model === m.id)).join("")}</optgroup>`;
  }).join("");
  const rule = selected || inherited.rule;
  const model = catalog[rule.agent]?.find(m => m.id === rule.model);
  const mixedEffort = !selected && varies && small.effort !== rule.effort;
  return `${start}
    <select id="${id}" aria-label="${context}, model" data-model${selected ? "" : ` title="${esc(inherit)}"`}>
      ${canClear ? option("", inherit, !selected) : ""}${models}</select>
    <select id="${id}-effort" aria-label="${context}, effort"${selected ? "" : " disabled"}>
      ${mixedEffort ? option("", "Varies by size", true) : ""}${Object.entries(efforts).map(([value, name]) =>
        option(value, name, !mixedEffort && value === (rule.effort || ""), kind && value && value !== "auto" && !model?.efforts?.includes(value))).join("")}</select>
    <button type="button" data-done-cell="${id}" aria-label="Done editing ${context}">Done</button></div>`;
}

export function modelTableHtml(options) {
  return `<h3>${options.own ? "Project model overrides" : "Model defaults"}</h3>
    <p class="hint">${options.own ? "Choose a model to override the default for this project." : "Choose the defaults for new runs. Each project can override them."}
    Choose “Same as” to inherit both model and effort. Agent default lets the agent choose effort. Auto lets Foreman choose for the task.</p>
    <div class="model-grid"><strong class="model-heading">Step</strong>
      ${Object.values(sizes).map(name => `<strong class="model-heading">${name}</strong>`).join("")}
      ${Object.entries(rows).map(([row, name]) => `<strong>${name}</strong>
        ${Object.keys(sizes).map(column => cell(options, row, column)).join("")}
        <p class="model-note hint">${notes[row]}</p>`).join("")}</div>
    ${Object.keys(agents).some(agent => options.catalog[agent]?.some(model => model.id)) ? "" : '<p class="empty">No models have been reported for task kinds. Open Settings and choose Check for new models.</p>'}
    <div class="model-grid model-kinds"><strong>All sizes</strong>
      ${Object.values(kinds).map(name => `<strong class="model-heading">${name}</strong>`).join("")}
      ${Object.entries(rows).map(([row, name]) => `<strong>${name}</strong>
        ${Object.keys(kinds).map(kind => cell(options, row, "large", kind)).join("")}`).join("")}</div>`;
}

export function mountModelTable(host, options) {
  let busy = false, revision = 0, lastHtml;
  const render = (updates, focus) => {
    Object.assign(options, updates);
    if (busy || !host.isConnected) return;
    const html = modelTableHtml(options);
    if (html !== lastHtml || focus) {
      const id = focus || (host.contains(document.activeElement) && document.activeElement.id);
      const feedbackCell = host.contains(options.feedback) && options.feedback.parentElement.id;
      host.innerHTML = lastHtml = html;
      if (feedbackCell) host.querySelector("#" + feedbackCell).append(options.feedback);
      if (id) host.querySelector("#" + id)?.focus();
    }
  };
  host.onclick = event => {
    if (busy) return;
    const { changeCell, doneCell } = event.target.dataset;
    if (changeCell) render({ open: changeCell }, changeCell);
    if (doneCell) render({ open: null }, doneCell + "-change");
  };
  host.onchange = event => {
    const input = event.target, group = input.closest("[data-row]");
    if (!group || busy) return;
    const { row, column, kind } = group.dataset;
    const field = fieldFor(column, kind), key = keyFor(row);
    const modelValue = group.querySelector("[data-model]").value;
    const effortInput = group.querySelector('[id$="-effort"]');
    const effort = effortInput.value;
    const split = modelValue.indexOf("/");
    const agent = modelValue.slice(0, split), model = modelValue.slice(split + 1);
    const supportsEffort = !kind || effort === "auto" || options.catalog[agent]?.find(m => m.id === model)?.efforts?.includes(effort);
    const next = modelValue ? { agent, model, ...(effort && supportsEffort && { effort }) } : null;
    const before = stored(options.own || options.global, row, column, kind) ?? null;
    const lock = () => {
      busy = true;
      revision++;
      for (const control of host.querySelectorAll("select, [data-change-cell], [data-done-cell]")) control.disabled = true;
    };
    const apply = async rule => {
      try {
        const patch = { [key]: rule };
        const saved = await options.write({ [field]: kind ? { [kind]: patch } : patch });
        options[options.own ? "own" : "global"] = saved;
        options.changed?.();
      } finally {
        busy = false;
        const focus = document.activeElement === document.body || host.contains(document.activeElement) || document.activeElement?.matches("[data-undo-setting]");
        lastHtml = undefined;
        const modelId = group.querySelector("[data-model]").id;
        render({}, focus ? (options.open === modelId ? input.id : modelId + "-change") : undefined);
      }
    };
    if (options.feedback) group.append(options.feedback);
    lock();
    return options.save(async () => {
      await apply(next);
      return async () => { lock(); await apply(before); };
    });
  };
  render();
  return { render, get revision() { return revision; }, get busy() { return busy; } };
}
