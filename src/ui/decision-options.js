import { md } from "./view-helpers.js";

export function decisionRows(choices, { taskId, recommendation, busy, esc }) {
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
