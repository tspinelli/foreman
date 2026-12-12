import { figure, short } from "./number-format.js";
import { cacheUsage } from "./view-helpers.js";

export function savings(cache) {
  return cacheUsage((cache || []).filter(row => row.tokens.cached || row.tokens.written)).dollars;
}

const tiles = [
  ["New tokens", "count", row => row.new_tokens, "New input plus output. Cached input is excluded."],
  ["Tokens per landed task", "count", row => row.tokens_per_landed, "Tokens used this period by tasks that landed this period, divided by the number of those tasks."],
  ["Rework share", "percent", row => row.rework_share, "Share of new tokens spent on fix rounds and changes you requested."],
  ["Time per task", "time", row => row.average_time && row.average_time.working_ms + row.average_time.waiting_ms, "Average working and waiting time for tasks that landed."],
  ["Cache savings", "money", row => savings(row.cache), "Estimated savings from cache hits after write costs, using known model list prices."],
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
  const metrics = tiles.map(([label, kind, read]) => {
    const value = read(current), previous = current.previous && read(current.previous);
    let delta = days ? "No earlier value to compare" : "No earlier period to compare";
    if (days && Number.isFinite(value) && Number.isFinite(previous)) {
      const period = "the previous " + days + " days";
      if (value === previous) delta = "Same as " + period;
      else if (previous !== 0) delta = `${figure(Math.abs((value - previous) / previous), "percent")} ${value > previous ? "higher" : "lower"} than ${period}`;
      else delta = `${value > 0 ? "Up" : "Down"} from ${figure(previous, kind)} in ${period}`;
    }
    const series = (current.series || []).map(read);
    const known = series.filter(Number.isFinite);
    const spark = sparkline(series);
    const trend = spark ? `Daily values range from ${short(Math.min(...known), kind)} to ${short(Math.max(...known), kind)}.` : "";
    const missing = Number.isFinite(value) ? "" : kind === "money" ? "Requires cache activity with a known price."
      : kind === "percent" ? "No new tokens this period." : "Land a task to see this average.";
    const split = kind === "time" && current.average_time
      ? `<p class="hint">${figure(current.average_time.working_ms, "time")} working, ${figure(current.average_time.waiting_ms, "time")} waiting</p>` : "";
    return `<div class="card"><dt>${label}</dt><dd>${figure(value, kind)}</dd>${split}<p class="hint">${missing ? missing + " " : ""}${delta}.</p>
      ${spark ? `<div role="img" aria-label="${trend}" title="${trend}">${spark}</div>` : ""}</div>`;
  });
  return `<dl class="totals usage-figures" data-period="${days}">${metrics.join("")}</dl><div><button class="quiet" popovertarget="usage-definitions">What these mean</button>
    <div class="card prose" id="usage-definitions" popover><dl>${tiles.map(([label,,, definition]) => `<dt><strong>${label}</strong></dt><dd>${definition}</dd>`).join("")}</dl>
      <button class="quiet" popovertarget="usage-definitions" popovertargetaction="hide">Close</button></div></div>`;
}
