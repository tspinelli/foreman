import { compactStageRail, duration, mergeReady, stageText } from "./stage-rail.js";
import { retryNote } from "./stop-actions.js";
import { deepReviewLabel, esc } from "./view-helpers.js";

export function needsRow(item, { now = Date.now(), showProject = false, pdot, projectName }) {
  const merge = mergeReady(item), stuck = item.state === "stuck" && !merge;
  const href = esc(item.href || "/t/" + encodeURIComponent(item.id) + (merge ? "#merge-review" : ""));
  const reason = item.blocked || item.needs_you_reason || item.stages?.find(stage => stage.current)?.waiting_reason;
  const [line, action] = item.href ? [item.blocked, "Open for review"]
    : merge ? ["Merge ready: review the merge", "Merge review"]
    : ({
      "plan-ready": ["Plan ready: approve it or ask for changes", "Review plan"],
      questions: ["Questions: answer them so work can continue", "Answer questions"],
      decision: ["Decision needed: " + (item.decision?.headline || "choose what happens next"), "Review decision"],
      stuck: ["Stuck: read why, then try again or change the plan", "Review issue"],
      ready: item.kind === "research" ? ["Report ready: read it and finish", "Read report"]
        : ["Result ready: check it, then accept or ask for changes", "Review result"],
    })[item.state] || [reason || "Waiting for you: open the task to continue", "Open task"];
  const retry = stuck && retryNote(item);
  const since = Date.parse(item.since || item.stage_since || item.updated || item.created);
  const stages = merge ? item.stages?.map(stage => stage.current ? { ...stage, state: "waiting on you" } : stage) : item.stages;
  return `<li class="needs-row" data-key="${esc(item.id)}"><div><a class="t" href="${href}">${esc(item.title)}</a>
    <p class="stage-decision">${esc(line)}</p>
    ${stages?.length ? `<span class="stage-text">${compactStageRail(stages, esc, stuck)}${esc(stageText(stages))}</span>` : ""}
    ${item.deep_review ? `<p class="hint">${esc(deepReviewLabel(item))}</p>` : ""}
    ${stuck ? `<details class="adv board-stuck"><summary>Why it is stuck</summary><p>${esc(reason || "Open the task to see what happened.")}</p>${retry ? `<p><strong>Try again</strong> — ${esc(retry)}</p>` : ""}</details>` : ""}</div>
    <div class="meta">${showProject ? `<span>${pdot(item.project)}${esc(projectName(item.project))}</span>` : ""}
      ${item.href ? "" : `<span>${esc(item.id)}</span>`}<span>Waiting ${Number.isFinite(since) ? duration(Math.max(0, now - since)) : "an unknown time"}</span></div>
    <a class="btn" href="${href}" aria-label="${esc(action + " for " + item.title)}">${esc(action)}</a></li>`;
}
