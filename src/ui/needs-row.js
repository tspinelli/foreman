import { compactStageRail, duration, mergeReady, stageText } from "./stage-rail.js";
import { displayStopReason, retryNote } from "./stop-actions.js";
import { deepReviewLabel, esc, md } from "./view-helpers.js";

export function snoozed(item, now = Date.now()) {
  return Boolean(item.snooze && (!item.snooze.until || Date.parse(item.snooze.until) > now));
}

export function snoozeControls(asleep, hint) {
  return asleep ? '<button class="quiet" type="button" data-snooze="wake">Wake</button>'
    : `<details class="adv snooze-control"><summary>Snooze</summary><div class="snooze-options">
      <p class="hint">${esc(hint)}</p>
      <button class="quiet" type="button" data-snooze="day">For 1 day</button>
      <button class="quiet" type="button" data-snooze="week">For 1 week</button>
      <button class="quiet" type="button" data-snooze="reopen">Until I reopen it</button>
    </div></details>`;
}

export const waitingSince = item => Date.parse(item.since || item.stage_since || item.updated || item.created);

function snoozeDeadline(item) {
  return item.snooze.until
    ? new Date(item.snooze.until).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
    : "you reopen it";
}

function waitingLine(item, merge, now) {
  const since = waitingSince(item);
  const elapsed = Number.isFinite(since) ? duration(Math.max(0, now - since)) : "";
  const age = elapsed ? "waiting " + elapsed : "waiting for you";
  const sleeping = snoozed(item, now) ? ", snoozed until " + esc(snoozeDeadline(item)) : "";
  if (item.start_blocker) return "Waiting on another task" + (elapsed ? " for " + elapsed : "");
  if (item.state === "stuck" && !merge) {
    const failed = item.gates?.find(gate => gate.status === "failed");
    const reason = item.blocked || item.needs_you_reason || item.stages?.find(stage => stage.current)?.waiting_reason;
    const line = failed ? failed.name + " failed" : displayStopReason(reason)?.split(/\r?\n/, 1)[0].replace(/^Stuck:\s*/i, "") || "Open for details";
    return `<strong class="board-failed">Stuck</strong>, ${age}: ${esc(line.length > 80 ? line.slice(0, 79) + "…" : line)}${sleeping}`;
  }
  const label = item.href ? "Ready for review" : merge ? "Merge ready" : ({
    "plan-ready": "Plan ready", questions: "Questions", decision: "Decision needed",
    ready: item.kind === "research" ? "Report ready" : "Result ready",
  })[item.state] || "Ready for review";
  return `${label}, ${age}${sleeping}`;
}

export function boardRow(item, { pdot, projectName, active = false, step = "", landed = false }, now, motion) {
  const name = esc(projectName(item.project));
  const title = `${pdot(item.project)}<span class="sr">${name}: </span><strong>${esc(item.title)}</strong>`;
  if (landed) return `<li data-key="${esc(item.id)}" class="board-landed"><div class="board-row">${title}
    <span class="soft"><span aria-hidden="true">✓</span> Landed</span></div></li>`;
  const merge = mergeReady(item);
  const href = item.href || "/t/" + encodeURIComponent(item.id) + (merge ? "#merge-review" : "");
  return `<li data-key="${esc(item.id)}"><a class="board-row${active ? " board-active" : ""}" href="${esc(href)}" title="${name}: ${esc(item.title)}">
    ${title}
    <span class="soft"${step ? ` data-step="${esc(step)}"` : ""}>${motion || waitingLine(item, merge, now)}</span></a></li>`;
}

export function needsRow(item, { advice, now = Date.now(), snooze = false }) {
  const merge = mergeReady(item), stuck = item.state === "stuck" && !merge;
  const href = esc(item.href || "/t/" + encodeURIComponent(item.id) + (merge ? "#merge-review" : ""));
  const reason = displayStopReason(item.blocked || item.needs_you_reason || item.stages?.find(stage => stage.current)?.waiting_reason, advice);
  const [line, action] = item.href ? [item.blocked, "Open for review"]
    : merge ? ["Merge ready: review the merge", "Merge review"]
    : ({
      "plan-ready": ["Plan ready: approve it or ask for changes", "Review plan"],
      questions: ["Questions: answer them so work can continue", "Answer questions"],
      decision: ["Decision needed: " + (item.decision?.headline || "choose what happens next"), "Review decision"],
      stuck: ["Stuck: open the task to review the issue", "Review issue"],
      ready: item.kind === "research" ? ["Report ready: read it and finish", "Read report"]
        : ["Result ready: check it, then accept and land or ask for changes", "Review result"],
    })[item.state] || [reason || "Waiting for you: open the task to continue", "Open task"];
  const nextStep = !stuck && (advice || (!item.href && (merge || item.state === "decision" && !item.decision?.choices?.length) ? "" : line));
  const failedCheck = item.gates?.find(gate => gate.status === "failed");
  const stuckStatus = failedCheck ? `${failedCheck.name} failed` : reason?.split(/\r?\n/, 1)[0] || "open the task to review the issue";
  const retry = stuck && retryNote(item);
  const since = waitingSince(item);
  const stages = merge ? item.stages?.map(stage => stage.current ? { ...stage, state: "waiting on you" } : stage) : item.stages;
  const asleep = snooze && snoozed(item, now);
  const controls = !snooze || !item.needs_you ? "" : snoozeControls(asleep,
    "Hides it from Needs you. It returns when the time is up, the task changes, or you press Wake.");
  const age = `<span>Waiting ${Number.isFinite(since) ? duration(Math.max(0, now - since)) : "an unknown time"}</span>`;
  const timing = asleep ? `${age}<span>Snoozed until ${esc(snoozeDeadline(item))}</span>${controls}`
    : controls ? `<div class="snooze-meta">${age}${controls}</div>` : age;
  return `<li class="needs-row" data-key="${esc(item.id)}"><div><a class="t" href="${href}">${esc(item.title)}</a>
    ${nextStep ? `<p class="stage-decision">${esc(nextStep)}</p>` : ""}
    ${stages?.length ? `<span class="stage-text">${compactStageRail(stages, esc, stuck)}${esc(stageText(stages))}</span>` : ""}
    ${stuck ? `<p class="stage-failure">Stuck: ${esc(stuckStatus.replace(/^Stuck:\s*/i, ""))}</p>` : ""}
    ${item.deep_review ? `<p class="hint">${esc(deepReviewLabel(item))}</p>` : ""}
    ${stuck && advice ? `<p class="hint">${esc(advice)}</p>` : ""}
    ${stuck ? `<details class="adv board-stuck"><summary>Why it is stuck</summary><div class="prose">${md(reason || "Open the task to see what happened.")}</div>${retry ? `<p><strong>Try again</strong>: ${esc(retry)}</p>` : ""}</details>` : ""}
    ${controls ? '<p class="hint" role="alert"></p>' : ""}</div>
    <div class="meta">${item.href ? "" : `<span>${esc(item.id)}</span>`}${timing}</div>
    <a class="btn" href="${href}" aria-label="${esc(action + " for " + item.title)}">${esc(action)}</a></li>`;
}

export function boardWaiting(o) {
  const items = [...new Map([...o.needs_you, ...(o.waiting || [])].map(t => [t.id, t])).values()];
  const ids = new Set(items.map(t => t.id));
  return items.concat(o.running.filter(t => !ids.has(t.id) && (t.start_blocker || t.needs_you || t.stages?.some(stage => stage.current && stage.state === "waiting on you"))));
}
