import { esc, md } from "./view-helpers.js";

export function taskRequirements(requirements = []) {
  const labels = { met: "Met", "not met": "Not met", "cannot tell": "Not checked", "other task": "Other task", replaced: "Replaced" };
  const groups = new Map([["not met", []], ["met", []], ["cannot tell", []], ["other task", []], ["replaced", []]]);
  for (const item of requirements) {
    if (item.review?.verdict === "context") continue;
    const key = item.replacedBy ? "replaced" : item.review?.verdict;
    (groups.get(key) ?? groups.get("cannot tell")).push(item);
  }
  const counts = [...groups].filter(([, items]) => items.length).map(([key, items]) => `${items.length} ${labels[key].toLowerCase()}${key === "other task" && items.length !== 1 ? "s" : ""}`);
  if (!counts.length) return "";
  const rows = ([key, items]) => `<ul class="rows">${items.map(({ text, review, replacedBy }) => {
    const evidence = key === "replaced" ? `Replaced by ${replacedBy === "plan" ? "the revised plan" : "#" + esc(replacedBy)}`
      : key === "other task" ? `Belongs to <a href="/t/${encodeURIComponent(review.task)}">${esc(review.task)}</a>`
      : md(review?.evidence || "") + (review?.test ? `<p>Test <code>${esc(review.test)}</code></p>` : "");
    return `<li><div><strong${key === "not met" ? ' class="stage-failure"' : ""}>${labels[key]}</strong> ${esc(text)}
      ${evidence ? `<details class="adv"><summary>${key === "replaced" || key === "other task" ? "See details" : "See evidence"}</summary><div class="prose">${evidence}</div></details>` : ""}</div></li>`;
  }).join("")}</ul>`;
  const unmet = groups.get("not met");
  const rest = [...groups].slice(1).filter(([, items]) => items.length);
  return `<section class="card stack"><div class="sec-head"><h2>Requirements</h2><span class="hint">${counts.join(", ")}</span></div>
    ${unmet.length ? rows(["not met", unmet]) : ""}
    ${rest.length ? `<details class="adv"><summary>${unmet.length ? "Other requirements" : "See requirements"}</summary>${rest.map(rows).join("")}</details>` : ""}</section>`;
}
