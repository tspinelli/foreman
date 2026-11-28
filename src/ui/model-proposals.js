import { esc } from "./view-helpers.js";

export function proposalsHtml(rows, { project, steps, ruleText, evidence, actions }) {
  const proposals = rows.filter(row => row.key);
  const scope = project ? "This project" : "All projects without their own rule";
  return `<div>
    <h3>Waiting for your approval</h3>
    ${proposals.length ? `<p class="hint">Model settings change only when you choose Apply. Choose Dismiss to hide a proposal.</p>
    <ul class="rows">${proposals.map(row => {
      const current = ruleText(row.current);
      const small = row.smallCurrent && ruleText(row.smallCurrent);
      const proposed = ruleText(row.recommended);
      const change = small && small !== current
        ? `Current: ${esc(current)}, or ${esc(small)} for small tasks. Proposed: ${esc(proposed)}.`
        : `${esc(current)} would change to ${esc(proposed)}.`;
      return `<li data-key="${esc(row.key)}"><div><strong>${esc(row.label)}, ${esc(steps[row.step])}</strong>
        <p class="hint">${scope}</p>
        <p>${change}</p>
        <p class="hint">${esc(row.reason)}</p>
        <details class="adv"><summary>Local evidence</summary>${evidence(row)}</details>
        ${actions(row.key)}</div></li>`;
    }).join("")}</ul>` : '<p class="empty">Suggestions appear here after enough tasks of one kind finish.</p>'}
  </div>`;
}
