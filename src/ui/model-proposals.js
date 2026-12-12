import { esc } from "./view-helpers.js";

export function proposalsHtml(rows, { project, steps, ruleText, evidence, actions, feedback }) {
  const id = row => `proposal:${row.category}:${row.step}`;
  const proposals = rows.filter(row => row.key || feedback === id(row));
  const scope = project ? "This project" : "All projects without their own rule";
  return `<div>
    <h3>Waiting for your approval</h3>
    ${rows.some(row => row.key) ? '<p class="hint">Model settings change only when you choose Apply. Choose Dismiss to hide a proposal.</p>' : ""}
    ${proposals.length ? `
    <ul class="rows">${proposals.map(row => {
      const title = `<strong>${esc(row.label)}, ${esc(steps[row.step])}</strong>`;
      if (!row.key) return `<li data-key="${id(row)}"><div>${title}${actions(null, id(row))}</div></li>`;
      const current = ruleText(row.current);
      const small = row.smallCurrent && ruleText(row.smallCurrent);
      const proposed = ruleText(row.recommended);
      const change = small && small !== current
        ? `Current: ${esc(current)}, or ${esc(small)} for small tasks. Proposed: ${esc(proposed)}.`
        : `${esc(current)} would change to ${esc(proposed)}.`;
      return `<li data-key="${id(row)}"><div>${title}
        <p class="hint">${scope}</p>
        <p>${change}</p>
        <p class="hint">${esc(row.reason)}</p>
        <details class="adv"><summary>Local evidence</summary>${evidence(row)}</details>
        ${actions(row.key, id(row))}</div></li>`;
    }).join("")}</ul>` : '<p class="empty">Suggestions appear here after enough tasks of one kind finish.</p>'}
  </div>`;
}
