import { figure } from "./number-format.js";
import { cacheUsage } from "./view-helpers.js";

export function savings(cache) {
  return cacheUsage((cache || []).filter(row => row.tokens.cached || row.tokens.written)).dollars;
}

const tiles = [
  ["accepted", "Accepted first time", "percent", "Share of code and research tasks you accepted without requesting changes or asking a follow-up."],
  ["waiting", "Waiting for me", "time", "Median wait from Ready to your decision, counting only 7:00 am to midnight on the Mac."],
  ["fixed", "Fixed again", "percent", "Looks back 14 extra days. Counts landings named by another task in the same project within 14 days."],
  ["tokens_per_landed", "New tokens per landed task", "count", "Average across landed tasks, including earlier runs and excluding cached input."],
];

function comparison(key, kind, current, previous) {
  if (current.tasks < 10 || previous.tasks < 10) return "Too few to compare";
  const change = current.value - previous.value;
  const threshold = kind === "percent" ? 0.1 : previous.value / 10;
  if (!change || Math.abs(change) + Number.EPSILON < threshold) return "About the same";
  return (key === "accepted" ? change > 0 : change < 0) ? "Better" : "Worse";
}

const sample = n => n.toLocaleString("en-US") + (n === 1 ? " task" : " tasks");

export function usageFigures(groups, days) {
  return groups.map(({ foreman, current, previous }) => {
    const cards = tiles.map(([key, label, kind, hint]) => {
      const now = current[key], before = previous[key];
      const verdict = days ? comparison(key, kind, now, before) : "No previous period";
      const prior = days ? `<dd>${figure(before.value, kind)} in the previous ${days} days (${sample(before.tasks)})</dd>` : "";
      return `<div class="card"><dt>${label}</dt><dd>${figure(now.value, kind)}</dd>
        <dd><strong>${verdict}</strong> (${sample(now.tasks)})</dd>${prior}
        <dd class="hint">${hint}${now.tasks || !days ? "" : " Try a longer period."}</dd></div>`;
    });
    return `<section data-key="usage-${foreman ? "foreman" : "apps"}"><div class="sec-head"><h2>${foreman ? "Foreman" : "Your apps"}</h2></div>
      <dl class="totals usage-figures" data-period="${days}">${cards.join("")}</dl></section>`;
  }).join("");
}
