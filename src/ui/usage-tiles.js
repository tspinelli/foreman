import { figure, short } from "./number-format.js";
import { cacheUsage } from "./view-helpers.js";

export function savings(cache) {
  return cacheUsage((cache || []).filter(row => row.tokens.cached || row.tokens.written)).dollars;
}

const tiles = [
  ["New tokens", "count", row => row.new_tokens, "New input plus output. Cached input is excluded."],
  ["Tokens per landed task", "count", row => row.tokens_per_landed, "Tokens used this period by tasks that landed this period, divided by the number of those tasks."],
  ["Rework share", "percent", row => row.rework_share, "Share of new tokens spent on fix rounds and changes you requested."],
  ["Working time per landed task", "time", row => row.median_time?.working_ms, "Median recorded working time for tasks that landed. The median waiting time is shown separately and excludes time parked in the backlog."],
  ["Cached input tokens", "count", row => row.cache ? cacheUsage(row.cache).read : null, "These tokens were reused from cache."],
];

function sparkline(values) {
  const known = values.filter(Number.isFinite);
  if (known.length < 2) return "";
  const low = Math.min(...known), range = Math.max(...known) - low;
  let path = "", connected = false;
  const dots = [];
  values.forEach((v, i) => {
    if (!Number.isFinite(v)) { connected = false; return; }
    const x = 2 + 96 * i / Math.max(1, values.length - 1), y = range ? 20 - 18 * (v - low) / range : 11;
    path += `${connected ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)} `;
    connected = true;
    dots.push(`<circle cx="${x}" cy="${y}" r="1"/>`);
  });
  return `<svg width="100%" height="24" viewBox="0 0 100 24" aria-hidden="true" preserveAspectRatio="none" fill="var(--chart-1)">
    <path d="${path}" pathLength="1" fill="none" stroke="var(--chart-1)" vector-effect="non-scaling-stroke"/>${dots.join("")}</svg>`;
}

export function usageFigures(current, days) {
  const effects = [
    "Total new tokens depend on how much work ran, so either direction can be fine.",
    "This measures new tokens used per completed task.",
    "This is the share of new tokens spent redoing work in fix rounds and after owner requests.",
    "This measures active working time per completed task.",
    "Cached input can reduce API charges, but the total also depends on how much work ran.",
  ];
  const changes = [
    null, "new tokens went to each completed task",
    "of the new tokens went to redoing work",
    "working time went into each completed task",
  ];
  const metrics = tiles.map(([label, kind, read], index) => {
    const value = read(current), previous = current.previous && read(current.previous);
    let verdict = "", explanation = effects[index];
    let delta = days ? "No earlier value to compare" : "No earlier period to compare";
    if (days && Number.isFinite(value) && Number.isFinite(previous)) {
      if (changes[index]) {
        if (value === previous) verdict = "Unchanged. ";
        else {
          const down = value < previous;
          verdict = down ? "Better. " : "Worse. ";
          const direction = down ? index === 1 ? "Fewer" : "Less" : "More";
          explanation = `${direction} ${changes[index]}.${index === 2 ? " " + effects[index] : ""}`;
        }
      }
      const period = "the previous " + days + " days";
      if (value === previous) delta = "Same as " + period;
      else if (previous !== 0) delta = `${figure(Math.abs((value - previous) / previous), "percent")} ${value > previous ? "higher" : "lower"} than ${period}`;
      else delta = `${value > 0 ? "Up" : "Down"} from ${figure(previous, kind)}${kind === "count" ? " tokens" : ""} in ${period}`;
    }
    const series = (current.series || []).map(read);
    const known = series.filter(Number.isFinite);
    const spark = sparkline(series);
    const trend = spark ? `Daily values range from ${short(Math.min(...known), kind)} to ${short(Math.max(...known), kind)}.` : "";
    const missing = Number.isFinite(value) ? "" : kind === "money" ? "Requires cache activity with a known price."
      : kind === "percent" ? "No new tokens this period." : "Land a task to see this measure.";
    const split = kind === "time" && current.median_time
      ? `<p class="hint">Median waiting time: ${figure(current.median_time.waiting_ms, "time")}</p>` : "";
    return `<div class="card"><dt>${label}</dt><dd>${figure(value, kind)}</dd>${split}<p class="hint">${missing ? missing + " " : ""}${verdict}${delta}. ${explanation}</p>
      ${spark ? `<div role="img" aria-label="${trend}" title="${trend}">${spark}</div>` : ""}</div>`;
  });
  return `<dl class="totals usage-figures" data-period="${days}">${metrics.join("")}</dl><div><button class="quiet" popovertarget="usage-definitions">What these mean</button>
    <div class="card prose" id="usage-definitions" popover><dl>${tiles.map(([label,,, definition]) => `<dt><strong>${label}</strong></dt><dd>${definition}</dd>`).join("")}</dl>
      <button class="quiet" popovertarget="usage-definitions" popovertargetaction="hide">Close</button></div></div>`;
}
