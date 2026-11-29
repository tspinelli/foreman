import { taskStop } from "./page-task-stop.js";
import { bindPlanApproval, planApproval } from "./page-plan-approval.js";
import { api } from "./view-helpers.js";
import { taskFeatureName, taskFeatureStatus } from "./features.js";

// The stage names and states come from the server, including the shorter research rail.
export function compactStageRail(stages, esc, failed = false) {
  if (!stages?.length) return "";
  const segments = stages.map(stage => ({
    ...stage, state: failed && stage.current ? "stuck" : stage.state,
  }));
  return `<span class="stage-rail" role="img" aria-label="${esc(segments.map(stage => stage.name + ", " + stage.state).join("; "))}">${segments.map(stage =>
    `<span aria-hidden="true" title="${esc(stage.name + ", " + stage.state)}" data-state="${esc(stage.state)}"></span>`).join("")}</span>`;
}

export function duration(ms = 0) {
  const minutes = Math.round(ms / 60000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h${minutes % 60 ? ` ${minutes % 60} min` : ""}`;
  const days = Math.floor(hours / 24);
  return `${days} ${days === 1 ? "day" : "days"}${hours % 24 ? ` ${hours % 24} h` : ""}`;
}
const measured = ({ working_ms, waiting_ms }) => `${duration(working_ms)} working, ${duration(waiting_ms)} waiting`;
const stageLabel = stage => stage.waiting_reason ? stage.label
  : stage.label.replace(/(^Done, took |, )(\d+) min( left)?$/, (_, prefix, minutes, suffix = "") =>
    prefix + duration(Number(minutes) * 60000) + suffix);
const statusWords = {
  passed: "Passed", running: "Running", next: "Next", failed: "Failed",
  "not needed": "Not needed", "not set": "Not set", yours: "Yours",
};
const stageWords = {
  done: "Done", "in progress": "In progress", "waiting on you": "Waiting on you",
  skipped: "Skipped", "not started": "Not started",
};
const stageKeys = {
  done: "done", "in progress": "progress", "waiting on you": "wait",
  skipped: "idle", "not started": "idle",
};

export function stageReceipt(task, label, esc) {
  const stage = task.backlog ? "idle" : {
    planning: "progress", running: "progress", checking: "progress", landing: "progress",
    questions: "wait", "plan-ready": "wait", ready: "wait", decision: "wait",
    stuck: "failed", done: "done",
  }[task.state] || "idle";
  return `<span class="stage-receipt" data-created-state data-stage-state="${stage}">${esc(label)}</span>`;
}

const stuckWord = "Stuck";

export function stageStatePill(state) {
  return state === "stuck" ? `<span class="state bad">${stuckWord}</span>`
    : `<span class="state good">${stageWords.done}</span>`;
}

function taskHeading(task, breadcrumb, { esc, clock, featureName }) {
  const { id, title, lane, started_at, stage_time } = task;
  return `<header class="page-head task-heading">${breadcrumb}<h1>${esc(title)}</h1>
    <div class="task-meta soft"><button type="button" class="quiet task-id" data-copy-id="${esc(id)}" aria-label="Copy task number ${esc(id)}" aria-live="polite">${esc(id)}</button>
      ${featureName ? `<span>${esc(featureName)}</span>` : ""}
      <span>${lane === "fast" ? "Quick change" : "Full process"}</span>
      ${task.state === "done" ? '<span class="state good">Finished</span>' : ""}
      ${started_at ? `<span>Started <time datetime="${esc(started_at)}">${esc(clock(started_at))}</time></span>` : "<span>Work has not started</span>"}
      <span>${measured(stage_time || {})} so far</span>
    </div></header>`;
}

function stageTime(stage) {
  const actual = measured(stage);
  if (stage.expected_ms == null || stage.state === "waiting on you") return `${actual}.`;
  const expected = `Usually takes ${duration(stage.expected_ms)}`;
  const left = stage.expected_ms - (stage.working_ms || 0);
  return stage.state === "in progress" && !stage.waiting_reason && left > 0
    ? `${actual}. About ${duration(left)} left.` : `${actual}. ${expected}.`;
}

function stageLine(stage, status) {
  const formatted = stageLabel(stage);
  const label = formatted.toLowerCase() === `${stage.name} ${status}`.toLowerCase() ? status : formatted;
  const line = label.toLowerCase().startsWith(status.toLowerCase()) ? label : `${status}. ${label}`;
  const left = stage.expected_ms - (stage.working_ms || 0);
  return stage.state === "in progress" && !stage.waiting_reason && left > 0 && !/\bleft\b/.test(label)
    ? `${status}. About ${duration(left)} left` : line;
}

function checkTime(check) {
  const elapsed = check.duration_ms == null ? "" : duration(check.duration_ms);
  const estimate = check.remaining_ms != null ? `about ${duration(check.remaining_ms)} left`
    : check.expected_ms != null && ["next", "running"].includes(check.status) ? `usually ${duration(check.expected_ms)}` : "";
  if (elapsed && check.status === "yours") return `waiting ${elapsed}`;
  if (elapsed && estimate) return `${elapsed} so far, ${estimate}`;
  return elapsed || (estimate ? estimate[0].toUpperCase() + estimate.slice(1) : "");
}

export function stageRail(task, selected, { esc, reason, controls = "", side = "", stop = task.kind === "research" && taskStop(task, undefined, reason || ""), subject = "Task", labelFor, showHolder = true, showExplanation = true, compact = false }) {
  const stages = task.stages || [];
  if (!stages.length) return "";
  const current = task.current_stage;
  const active = stages.some(stage => stage.name === selected) ? selected : compact ? null : current || stages[0].name;
  const stuck = task.state === "stuck";
  const present = stage => stage.name === current;
  const failed = stage => stage.state === "failed" || stuck && present(stage);
  const id = stage => subject.toLowerCase() + "-stage-" + stage.name.toLowerCase().replaceAll(" ", "-");
  return `<section class="task-stages stack" aria-label="${esc(subject)} progress" data-stage-rail${compact ? " data-plan-rail" : ""}>
    <div class="stage-track" role="group" aria-label="${esc(subject)} stages">
      ${stages.map(stage => {
        const status = failed(stage) ? (stuck ? stuckWord : statusWords.failed) : present(stage) && stop ? "Needs your decision" : stageWords[stage.state];
        const line = present(stage) && stop ? `${status}. ${stop.reason}`
          : labelFor ? labelFor(stage, status) : compact && present(stage) ? "Waiting for your approval"
          : compact && stage.state === "not started" && stage.expected_ms != null ? `About ${duration(stage.expected_ms)}` : stageLine(stage, status);
        return `<button type="button" id="${id(stage)}" class="stage-button" data-task-stage="${esc(stage.name)}"
          data-stage-state="${failed(stage) ? "failed" : present(stage) && stop ? "wait" : stageKeys[stage.state]}" aria-pressed="${stage.name === active}"
          aria-controls="${id(stage)}-panel"${present(stage) && stop ? " data-stage-stop" : ""}${present(stage) ? ' aria-current="step"' : ""}
          title="${esc(labelFor ? line : `${line.replace(/\.$/, "")}. ${/\bleft\b/.test(line) ? measured(stage) + "." : stageTime(stage)}`)}">
          <strong>${esc(stage.name)}</strong>
          <span class="stage-label">${esc(line)}</span>
        </button>`;
      }).join("")}
    </div>
    <div class="card stage-detail"${active ? "" : " hidden"}>
      <div>${stages.map(stage => {
        const selected = stage.name === active;
        const holder = stage.holder === "you" ? "you" : stage.holder === "foreman" ? "Foreman"
          : [stage.holder?.agent, stage.holder?.model].filter(Boolean).join(", ") || "Foreman";
        const activeStop = present(stage) && stop;
        const explanation = activeStop ? stop.reason : present(stage) && reason ? reason : stageLabel(stage).replace(/^Done, took /, "Took ");
        const step = {
          key: "step", name: stage.name === "You" ? "Review the result" : stage.name,
          status: failed(stage) ? "failed" : ({
            done: "passed", "in progress": "running", "waiting on you": "yours", skipped: "not needed", "not started": "next",
          })[stage.state],
          duration_ms: (stage.state === "waiting on you" ? stage.waiting_ms : stage.working_ms) || undefined,
          expected_ms: stage.expected_ms,
        };
        const checks = stage.checks?.length ? [...stage.checks] : [step];
        if (activeStop && stage.name !== "Verify") checks.push(...(task.stages.find(item => item.name === "Verify")?.checks || []).filter(check => !checks.some(item => item.key === check.key)));
        if (stage.checks?.length && present(stage) && stage.state === "waiting on you") {
          checks.push({ ...step, name: "Choose what happens next", duration_ms: stage.waiting_ms });
        }
        return `<section class="stack" id="${id(stage)}-panel" aria-labelledby="${id(stage)}"${selected ? "" : " hidden"}>
          <h2${failed(stage) ? ' class="stage-failure"' : activeStop ? ' class="stage-decision"' : ""}>${esc(stage.name)}</h2>
          ${showHolder && !activeStop ? `<p class="hint">Held by ${esc(holder)}. ${esc(stageTime(stage))}</p>` : ""}
          ${showExplanation || activeStop || (present(stage) && reason) ? `<p${failed(stage) ? ' class="stage-failure"' : activeStop ? ' class="stage-decision"' : ""}>${esc(explanation)}${/[.!?…]$/.test(explanation) ? "" : "."}</p>` : ""}
          ${activeStop ? `<p>${esc(stop.explanation)}</p>${stop.fullReason ? `<details class="adv"><summary>Read the full reason</summary><p class="stage-stop-detail">${esc(stop.fullReason)}</p></details>` : ""}<p class="hint">Held by ${esc(holder)}. ${esc(stageTime(stage))}</p>` : ""}
          <ul class="rows stage-checks">${checks.map(check => `<li data-key="${esc(check.key)}">
            <span class="state stage-check-status" data-check-status="${esc(check.status)}">${esc(statusWords[check.status] || "Next")}</span>
            <span>${esc(check.name)}${check.label ? ` <span class="hint">${esc(check.label)}</span>` : ""}</span>
            <span class="hint">${esc(checkTime(check))}</span>
          </li>`).join("")}</ul>
          ${present(stage) ? controls : ""}
        </section>`;
      }).join("")}</div>
      ${side ? `<div class="stage-side">${side}</div>` : ""}
    </div>
  </section>`;
}

export function releaseRail(progress, selected, reason, side, esc) {
  if (!progress) return "";
  const stages = progress.stages.map(stage => ({
    ...stage,
    label: stage.step,
    checks: [{
      key: stage.name, name: stage.step, status: ({
        done: "passed", failed: "failed", "in progress": "running", "not started": "next",
      })[stage.state],
    }],
  }));
  return stageRail({ stages, current_stage: progress.current_stage }, selected, {
    esc, reason, side, subject: "Release", showHolder: false, showExplanation: false,
    labelFor: (stage, status) => `${progress.estimated && stage.name === progress.current_stage ? "About here · " : ""}${status} · Usually about ${duration(stage.expected_ms)}`,
  });
}

function taskBrief(request, events, id, { esc, clock }) {
  return `<div class="task-brief">
    <section class="card stack"><h2>What you asked for</h2>${request}</section>
    <section class="card stack"><h2>Latest</h2>
      ${events.length ? `<ol class="log">${events.slice(-4).reverse().map(event => `<li><time datetime="${esc(event.t)}">${esc(clock(event.t))}</time><span>${esc(event.text)}</span></li>`).join("")}</ol>`
        : '<p class="empty">Task activity will appear here as work begins.</p>'}
      <p><a href="/t/${esc(id)}#task-rest" data-task-history>View full history</a></p>
    </section>
  </div>`;
}

export function bindStageRail(root, page, currentStage = page.data.task?.current_stage) {
  bindPlanApproval(root, page, api);
  root.querySelectorAll("[data-task-stage]").forEach(button => {
    button.onclick = () => {
      const stage = button.dataset.taskStage;
      page.selectedStage = page.data.task?.state === "plan-ready"
        ? page.selectedStage === stage ? null : stage
        : stage === currentStage ? null : stage;
      page.paint();
    };
  });
  const fullHistory = root.querySelector("[data-task-history]");
  if (fullHistory) fullHistory.onclick = event => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const button = root.querySelector('.tabs [data-tab="history"]');
    if (!button) return;
    event.preventDefault();
    event.stopPropagation();
    button.click();
    button.focus();
  };
  root.querySelectorAll("[data-task-open]").forEach(button => {
    button.onclick = () => {
      const disclosure = document.getElementById(button.dataset.taskOpen);
      if (!disclosure) return;
      disclosure.open = true;
      disclosure.querySelector("summary")?.focus();
    };
  });
}

export function taskTop(page, {
  esc, clock, md, breadcrumb, categoryControls, trialBadge, featureControls, latestRetry, reviewGate, activeRounds,
  updateHint, live, statusSentence, folderPath, reviewFindings, agentNote, actionsHtml, backlogControls,
  taskLinks, taskEditor, imagePreview, tnum, mergeReview = "",
}) {
  const { data, buildDetails, jira, jiraError } = page;
  const { task: t, events } = data;
  if (page.railTaskId === t.id && page.railState !== t.state && ["stuck", "decision"].includes(t.state)) page.selectedStage = null;
  page.railTaskId = t.id;
  page.railState = t.state;
  const approving = t.state === "plan-ready";
  const manualMerge = t.state === "stuck" && t.resolve_files?.length;
  const stageReason = t.state === "stuck" ? (buildDetails?.may_be_fixed?.reason || (manualMerge ? statusSentence(t) : t.needs_you_reason) || statusSentence(t)).replace("Review it below, then choose Use this resolution or I'll resolve it myself", "Open Merge review below to choose what happens next")
    : t.state === "decision" ? statusSentence(t) : "";
  const stop = taskStop(t, data.recommendation, stageReason);
  if (t.merge_review && data.recommendation?.key === "use-resolution") delete stop.hint;
  const acts = approving ? "" : actionsHtml(t, { mayBeFixed: buildDetails?.may_be_fixed, stagePart: "main", stop });
  const stageControls = `
      ${t.state === "stuck" && t.worktree && !manualMerge ? folderPath(t.worktree) : ""}
      ${activeRounds?.length ? reviewFindings(activeRounds, reviewGate, t.id, true) : ""}${t.state === "decision" && t.decision?.report ? `<details class="adv"><summary>Read about the decision</summary>${agentNote(t, data.reviews)}</details>` : agentNote(t, data.reviews)}${t.state === "plan-ready" && t.after_hint?.length ? `<p class="hint">The request mentions waiting for ${esc(t.after_hint.join(", "))}. Set it as "Starts after"?</p><button type="button" class="quiet" id="wait-for-task">Wait for ${esc(t.after_hint.join(", "))}</button><p id="wait-error" class="inline-error" role="alert"></p>` : ""}${t.mismatch?.handoff ? `<p class="hint">Handed off to ${esc(t.mismatch.project)} as <a href="/t/${esc(t.mismatch.handoff)}">${esc(t.mismatch.handoff)}</a>.</p>` : ""}${updateHint}${acts}${t.state === "queued" && t.overlap ? `<button class="quiet" data-start-anyway aria-describedby="overlap-hint">Start anyway</button><p class="hint" id="overlap-hint">Starting now may cause a merge conflict when both tasks land.</p>` : ""}`;
  const stageSide = `${backlogControls(t)}${approving ? "" : actionsHtml(t, { stagePart: "side", stop })}
    ${["done", "cancelled"].includes(t.state) ? "" : '<button type="button" class="quiet" data-task-open="conversation">Add a note</button>'}
    ${featureControls}
    ${live ? '<button type="button" class="quiet" data-task-open="console-detail">Watch the agent</button>' : ""}`;
  const details = `<details class="adv card stack" id="task-details"><summary>Details</summary>
      ${t.from_research ? `<p>From research <a href="/t/${esc(t.from_research)}">${tnum(t.from_research)}${esc(data.research_title || "Research")}</a></p>` : ""}
      ${t.jira_key ? `<p class="soft" aria-live="polite">${esc(t.jira_key)}${jira ? ", in Jira: " + esc(jira.status) : jiraError ? "" : ", checking Jira…"}</p>` : ""}
      ${t.lane_exit ? `<p class="hint">Left the quick lane: ${esc(t.lane_exit)}.</p>` : ""}
      ${t.screenshots_missing ? `<p class="hint">This older screenshot stop no longer blocks. Choose either option to mark the task Ready.</p>` : ""}
      ${categoryControls}${trialBadge}
      ${latestRetry ? `<p class="hint">${esc(latestRetry.text)}</p>` : ""}
      ${t.jira_key ? jiraError ? `<p class="inline-error" role="alert">Couldn't read the ticket's status from Jira: ${esc(jiraError)} Check the Jira connection in Project settings, then reload this page.</p>` : `<p class="hint">This is the ticket's current status in Jira. Foreman reuses it for up to 30 seconds.</p>` : ""}
      ${t.jira_key && t.state === "done" && !t.undone && !t.reverts && !t.jira_pending && jira?.done_status && jira.status !== jira.done_status && events.some(e => e.type === "jira-updated") ? `<p class="hint" role="status">Foreman's configured done status is “${esc(jira.done_status)}”, but Jira now shows “${esc(jira.status)}”. Open the ticket in Jira to check what changed.</p>` : ""}
    ${taskLinks(t)}${taskEditor(t)}
    ${t.attachments?.length ? `<div class="attachments">${t.attachments.map((a) => /\.(png|jpe?g|gif|webp|avif|svg|ico)$/i.test(a.name) ? imagePreview(a.url, a.name) : `<a href="${esc(a.url)}" target="_blank">${esc(a.name)}</a>`).join("")}</div>` : ""}
    </details>`;
  const request = `<div class="prose">${md(t.request) || '<p class="empty">No details were given.</p>'}</div>`;
  return `
    ${taskHeading(t, breadcrumb, { esc, clock, featureName: taskFeatureName(data) })}
    ${taskFeatureStatus(t, page.featureMove, esc)}
    ${stageRail(t, page.selectedStage, { esc, reason: stageReason, stop, controls: approving ? "" : stageControls, side: approving ? "" : stageSide, compact: approving })}
    ${mergeReview}
    ${approving ? planApproval(t, data.plan_approval, { esc, md, duration, actions: actionsHtml(t), controls: stageControls + `<div class="stage-side">${stageSide}</div>` }) : ""}
    ${taskBrief(approving ? `<details class="adv" id="task-request"><summary>Read the full request</summary>${request}</details>` : t.request?.length > 600 ? `<details class="adv"><summary>Read the full request</summary>${request}</details>` : request,
      data.latest_events || [], t.id, { esc, clock })}
    ${details}`;
}


export function stageTimeBar(stage, max, esc, timeSplit) {
  const { name, working_ms: work, waiting_ms: wait } = stage;
  const bar = work + wait > 0 ? `<div class="ins-track stage-time-track" aria-hidden="true">
    ${work > 0 ? `<span style="width:${100 * work / max}%"></span>` : ""}
    ${wait > 0 ? `<span data-stage-state="wait" style="width:${100 * wait / max}%"></span>` : ""}
    </div>` : "";
  return `<li><div><strong>${esc(name)}</strong><span class="hint">${timeSplit(work, wait)}</span></div>${bar}</li>`;
}
