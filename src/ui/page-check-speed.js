import { esc } from "./view-helpers.js";

export function speedHtml(t) {
  const check = t.page_check;
  if (!check.speed?.length) return "";
  const rows = check.pages.map(page => {
    const samples = check.speed.filter(s => s.page === page);
    if (!samples.length) return "";
    const path = check.screenshots.find(s => s.page === page && s.side === "after")?.path ?? page;
    return `<li><strong class="t">${esc(path)}</strong>${samples.map(s => `<span class="sub">${s.side === "before" ? "Before" : "After"}: ${s.frames} frames in 3 seconds, longest gap ${s.longest_ms} ms, long tasks: ${s.long_tasks}.</span>`).join("")}</li>`;
  }).join("");
  return `<details class="adv"><summary>Speed at rest</summary><p class="hint">More frames and shorter gaps mean the page drew more regularly. Long tasks kept the page busy for at least 50 milliseconds.</p><ul class="rows">${rows}</ul><p class="hint">Measured in a headless browser, so it cannot show how the page feels on your display. Check drawing-heavy pages in Try it on your own screen.</p></details>`;
}
