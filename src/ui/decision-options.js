import { md } from "./view-helpers.js";

const selections = new Map();

export function toggleDecision(box) {
  const selected = selections.get(box.dataset.decision);
  if (box.checked) selected.add(box.value);
  else selected.delete(box.value);
  const button = box.closest("[data-options]").querySelector("button[data-act]");
  button.disabled = !selected.size;
  button.dataset.act = selected.values().next().value || "";
}

export function selectedAnswers(taskId, actions) {
  return [...selections.get(taskId)].map(key => actions.find(a => a.key === key).answer);
}

export function decisionRows(choices, { taskId, recommendation, busy, esc, multi = false }) {
  if (multi) {
    const signature = JSON.stringify(choices.map(c => c.answer));
    let selected = selections.get(taskId);
    if (selected?.signature !== signature) {
      selected = new Set();
      selected.signature = signature;
      selections.set(taskId, selected);
    }
    return `<div data-options><p class="hint">Tick one or more improvements. The first you tick stays here. Each other choice starts as a linked task after this one.</p>
      <ul class="rows decision-options">${choices.map(c => `<li>
        <label class="pick"><input type="checkbox" data-decision="${esc(taskId)}" value="${esc(c.key)}"${selected.has(c.key) ? " checked" : ""}${busy ? " disabled" : ""}><strong>${esc(c.label)}</strong></label>
        <div class="prose hint">${md(c.effect)}</div></li>`).join("")}</ul>
      <button type="button" class="primary" data-act="${esc(selected.values().next().value || "")}" data-task="${esc(taskId)}"${busy || !selected.size ? " disabled" : ""}>${esc(busy || "Do the selected")}</button></div>`;
  }
  const preferred = choices.find(choice => choice.key === recommendation?.key);
  const ordered = preferred ? [preferred, ...choices.filter(choice => choice !== preferred)] : choices;
  return `<ul class="rows decision-options">${ordered.map(choice => {
    const marked = choice === preferred;
    const history = marked ? `<p class="hint">Foreman finished well after this choice in ${esc(recommendation.recovered)} of the last ${esc(recommendation.total)} similar stops.</p>` : "";
    return `<li><div><strong>${esc(choice.label)}</strong>${marked ? ' <span class="hint">Recommended</span>' : ""}</div>
      <div class="prose hint">${md(choice.effect)}${history}</div>
      <button type="button" class="${marked ? "primary" : "quiet"}" data-act="${esc(choice.key)}" data-task="${esc(taskId)}" aria-label="Choose: ${esc(choice.label)}"${busy ? " disabled" : ""}>Choose this</button></li>`;
  }).join("")}</ul>${busy ? `<p class="hint" role="status">${esc(busy)}</p>` : ""}`;
}
