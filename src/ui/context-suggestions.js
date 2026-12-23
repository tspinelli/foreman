import { esc } from "./view-helpers.js";

const count = n => Number(n).toLocaleString();

export function suggestionEvidence(p) {
  const tasks = p.evidence_tasks;
  if (!tasks?.length) return "";
  const times = tasks.reduce((sum, task) => sum + task.count, 0), cost = p.prompt_tokens;
  const whenUsed = p.kind === "skill-new" ? "opened" : "used";
  return `<div class="sub context-row-detail">
    <p><strong>Expected</strong> ${esc(p.expected)}</p>
    ${cost ? `<p><strong>Prompt cost</strong> About ${count(cost.listed)} tokens per prompt${cost.opened == null ? "" : `, plus about ${count(cost.opened)} when ${whenUsed}`}</p>` : ""}
  </div>
  <details class="adv context-row-detail" id="context-evidence-${esc(p.id)}">
    <summary>Evidence from ${count(tasks.length)} tasks (${count(times)} times)</summary>
    <ul>${tasks.map(task => `<li><a href="/t/${encodeURIComponent(task.id)}">${esc(task.title)}</a> <span class="soft">(${count(task.count)} ${task.count === 1 ? "time" : "times"}, ${esc(task.signals.join(", "))})</span></li>`).join("")}</ul>
  </details>`;
}

function impactLine(p, item) {
  if (!item) return "";
  if (item.state === "applying") return '<p class="sub context-row-detail">Waiting to be applied</p>';
  if (item.state === "unknown") return '<p class="sub context-row-detail">Adoption time unknown</p>';
  if (!item.after) return '<p class="sub context-row-detail">Waiting for the next project review to measure matching tasks.</p>';
  const format = n => Number(n).toLocaleString(undefined, { maximumFractionDigits: 2 });
  const pair = (label, key) => `${label} ${format(item.before[key])} → ${format(item.after[key])}`;
  const canCompare = item.before.tasks > 0 && item.after.tasks > 0;
  const skill = p.kind === "skill-new";
  const agent = p.kind === "agent-new";
  const stats = canCompare ? `<p class="sub">Before → after, per task (${count(item.before.tasks)} before, ${count(item.after.tasks)} after). ${pair("Fix rounds", "fix_rounds")}, ${pair("send-backs", "send_backs")}, ${pair("reopened", "reopened")}.</p>` : "";
  const rule = p.kind === "rule-add";
  const progress = rule ? item.waiting ? `<p class="sub">Waiting for 8 matching tasks before adoption and 20 after, or 8 after once 30 days have passed. Recorded ${count(item.before.tasks)} before and ${count(item.after.tasks)} after.</p>` : ""
    : item.after.tasks < 8 ? `<p class="sub">Measuring: ${count(item.after.tasks)} of 8 tasks.</p>` : "";
  const baseline = rule || item.before.tasks ? "" : '<p class="sub">There are no matching tasks from before adoption to compare.</p>';
  const usage = item.used == null ? "" : `<p class="sub">Opened in ${count(item.used)} ${item.used === 1 ? "run" : "runs"} since adoption.</p>`;
  const unused = agent ? "Claude and Codex did not open this reviewer file on matching tasks." : "Agents did not open this skill on matching tasks.";
  const flags = [item.no_benefit && "This suggestion showed no benefit on matching tasks.", item.unused && unused].filter(Boolean).join(" ");
  const help = skill ? " Use the switch under Skills to turn it off, or approve a removal proposal under Waiting for you." : " Approve a removal proposal under Waiting for you when it appears.";
  return `<div class="context-row-detail">${stats}${progress}${baseline}${usage}${flags ? `<p class="hint">${flags}${help}</p>` : ""}</div>`;
}

export function adoptedSuggestions(proposals, impact = []) {
  const rows = proposals.flatMap(p => {
    const item = impact.find(row => row.id === p.id);
    return item && item.state !== "applying" ? [`<li><strong>${esc(p.title)}</strong>${impactLine(p, item)}</li>`] : [];
  });
  return rows.length ? `<details class="adv" id="context-adopted-suggestions"><summary>Adopted suggestions</summary>
    <ul class="rows flat context-rows">${rows.join("")}</ul></details>` : "";
}

export function suggestionForFile(proposals, impact = [], kind, name) {
  for (const item of impact) {
    const p = proposals.find(p => p.id === item.id && p.kind === kind);
    if (!p) continue;
    const parts = p.path.split("/");
    const id = kind === "skill-new" ? parts.at(-2) : parts.at(-1).replace(/\.md$/, "");
    if (id === name) return impactLine(p, item);
  }
  return "";
}
