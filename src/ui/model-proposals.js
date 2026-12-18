import { esc } from "./view-helpers.js";

export function comparisonHtml(row, ruleText) {
  const line = (label, rule) => {
    const g = row.groups.find(group => ruleText(group.rule) === ruleText(rule));
    return `<p>${label}: ${esc(ruleText(rule))}, ${g.tasks} tasks, ${Math.round(g.accepted * g.tasks)} accepted unchanged (${Math.round(g.accepted * 100)}%), ${Math.round(g.stuck * g.tasks)} stuck, ${g.fixes.toFixed(2)} fix rounds per task.</p>`;
  };
  const small = row.smallCurrent && ruleText(row.smallCurrent) !== ruleText(row.current);
  const { guessed, environment, provider } = row.excluded;
  return `${line("Current", row.current)}${small ? line("Current for small tasks", row.smallCurrent) : ""}${line("Proposed", row.recommended)}
    <p class="hint">Excluded: ${guessed} guessed, ${environment} environment, ${provider} provider pauses or fallbacks.</p>`;
}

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
      return `<li data-key="${id(row)}"><div>${title}
        <p class="hint">${scope}</p>
        ${comparisonHtml(row, ruleText)}
        <p class="hint">${esc(row.reason)}</p>
        <details class="adv"><summary>Local evidence</summary>${evidence(row)}</details>
        ${actions(row.key, id(row))}</div></li>`;
    }).join("")}</ul>` : '<p class="empty">Suggestions appear here after enough tasks of one kind finish.</p>'}
  </div>`;
}
