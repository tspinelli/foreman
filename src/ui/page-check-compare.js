import { esc } from "./view-helpers.js";
import { imagePreview } from "./ui-helpers.js";

function pair(task, images, regions = []) {
  if (!images?.length) return "";
  const marks = regions.map(({ x, y, width, height }) =>
    `<span class="change-mark" aria-hidden="true" style="left:${Number(x)}%;top:${Number(y)}%;width:${Number(width)}%;height:${Number(height)}%"></span>`).join("");
  return `<div class="snapshot-pair">${images.map(s => {
    const label = [(s.side === "before" ? "Before" : "After") + " " + s.path, s.width && s.width + " wide", s.theme].filter(Boolean).join(", ");
    const image = imagePreview(`/api/tasks/${encodeURIComponent(task)}/attachments/${encodeURIComponent(s.name)}`, label);
    return `<figure><figcaption>${esc(label)}</figcaption>${marks ? `<div style="position:relative;width:fit-content;max-width:100%">${image}${marks}</div>` : image}</figure>`;
  }).join("")}</div>`;
}

function layoutLists(layout) {
  return [
    ["added", "New in this change", "These problems stop the task when the page check finishes. The finding names what to look at."],
    ["existing", "Already there before this change", "These problems also appeared on the base copy. They do not stop this task."],
    ["uncompared", "Could not be compared with the base", "The base check did not have layout results for these views, so these problems do not stop the task."],
  ].map(([key, title, hint]) => {
    const items = layout?.[key];
    if (!items?.length) return "";
    return `<details class="adv" id="page-layout-${key}"${key === "added" ? " open" : ""}><summary>${title} (${items.length})</summary>
      <p class="hint">${hint}</p><ul class="rows">${items.map(({ page, width, theme, message, element }) =>
        `<li><span>${esc(`${page} at ${width} wide, ${theme}: ${message}: ${element}`)}</span></li>`).join("")}</ul></details>`;
  }).join("");
}

export function pageCheckComparison({ id, page_check: check }) {
  const key = ({ page, width, theme }) => JSON.stringify([page, width, theme]);
  const images = Map.groupBy(check.screenshots, key);
  const unchanged = check.views?.filter(view => !view.changed).map(view => {
    const path = images.get(key(view))?.find(s => s.side === "after")?.path ?? view.page;
    return `${path} at ${view.width} wide, ${view.theme}`;
  });
  const pairs = check.views ? check.views.filter(view => view.changed).map(view => pair(id, images.get(key(view)), view.regions))
    : [...images.values()].map(shots => pair(id, shots));
  return `<p class="hint">${check.layout
    ? "New layout problems stop the task. Problems already on the base are listed below. Speed, error and action findings are on trial."
    : "Speed, error and action findings are on trial. They do not stop the task."}${pairs.length ? " Open an image to see it at its original size." : ""}</p>
    ${pairs.join("")}
    ${unchanged?.length ? `<p class="hint">Unchanged views: ${esc(unchanged.join("; "))}.</p>` : ""}
    ${layoutLists(check.layout)}`;
}
