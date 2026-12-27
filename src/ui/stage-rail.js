import { actionArea, ownerTurn, sizeActionBar, skippedLocalUpdate, turnCopy } from "./action-area.js";
import { picturesStep, picturesTask, taskStop } from "./page-task-stop.js";
import { bindPlanApproval, planApproval } from "./page-plan-approval.js";
import { api, md, friendlyTime, tryWaitLink } from "./view-helpers.js";
import { taskFeatureName, taskFeatureStatus } from "./features.js";

import { hasTryTarget } from "./page-try.js";

export const mergeReadyHeadline = "Merge ready for your review";
export const mergeReady = task => task?.state === "stuck" && Boolean(task.merge_review?.checks?.passed) && !task.merge_review.checks.failed?.length;

export function unverifiedNote(t, esc) {
  const label = "Not verified on a device or simulator";
  if (t.state !== "ready" || !t.result?.startsWith(label)) return "";
  const proof = t.screen_proof;
  if (proof?.before && proof.after && !proof.reason) {
    const attachment = file => `/api/tasks/${encodeURIComponent(t.id)}/attachments/${encodeURIComponent(file)}?at=${encodeURIComponent(proof.at)}`;
    return `<section class="stack"><h3>Simulator screens before and after this change</h3>
      <div class="snapshot-pair">${[["Before", proof.before], ["After", proof.after]].map(([caption, file]) =>
        `<figure><img loading="lazy" src="${esc(attachment(file))}" alt="Simulator screen ${caption.toLowerCase()} the change"><figcaption>${caption}</figcaption></figure>`).join("")}</div>
      <p class="hint">Captured on ${esc(proof.device || proof.target)}. Compare the two screens before accepting.</p></section>`;
  }
  const reason = proof?.reason ? `<p class="hint">Foreman could not take simulator screenshots: ${esc(proof.reason)}</p>` : "";
  return `<span class="state">${esc(label)}</span>${reason}<p class="hint">Foreman has no before-and-after proof that this is fixed on a device or simulator. Use Try it and check it yourself before you accept.</p>`;
}

export function stageText(stages) {
  const index = stages?.findIndex(stage => stage.current) ?? -1;
  return index < 0 ? "" : `${stages[index].name}, ${index + 1} of ${stages.length}`;
}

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
const ownerWait = stage => stage.waiting_ms == null ? "Waiting on you." : `Waiting on you for ${duration(stage.waiting_ms)}.`;
const landedShip = stage => stage.state === "done" && stage.landed_at;
const stageLabel = stage => landedShip(stage) ? "Done" : stage.waiting_reason ? stage.label
  : stage.label.replace(/(^Done, took |, )(\d+) min( left)?$/, (_, prefix, minutes, suffix = "") =>
    prefix + duration(Number(minutes) * 60000) + suffix);
const statusWords = {
  passed: "Passed", running: "Running", waiting: "Waiting", next: "Next", failed: "Failed",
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

export function taskHeading(task, breadcrumb, { esc, featureName, projectName, stateWord, stateClass }, extras = "") {
  const { id, title, lane, stage_time = {} } = task;
  const tone = stateClass(task);
  const total = (stage_time.working_ms || 0) + (stage_time.waiting_ms || 0);
  return `<header class="page-head task-heading">${breadcrumb}<h1${task.kind === "research" && title?.length > 90 ? ' class="long"' : ""}>${esc(title)}</h1>
    <div class="task-meta soft"><button type="button" class="quiet task-id" data-copy-id="${esc(id)}" aria-label="Copy task number ${esc(id)}" aria-live="polite">${esc(id)}</button>
      <span>${esc(projectName(task.project))}</span>
      <span>${task.kind === "research" ? "Research" : lane === "fast" ? "Quick change" : "Full process"}</span>
      <span class="state ${ownerTurn(task) && tone.includes("wait") ? "tone-quiet" : tone}">${esc(stateWord(task))}</span>
      <span title="${measured(stage_time)}">${duration(total)} in total</span>
      ${featureName ? `<span>${esc(featureName)}</span>` : ""}
      ${extras}
      ${task.also_read?.length ? `<span>Can also read: ${esc(task.also_read.map(projectName).join(", "))}</span>` : ""}
    </div></header>`;
}

function stageTime(stage, actual = measured(stage)) {
  if (landedShip(stage)) return "";
  if (stage.expected_ms == null || stage.state === "waiting on you") return `${actual}.`;
  const expected = `Usually takes ${estimateDuration(stage.expected_ms)}`;
  const left = stage.expected_ms - (stage.working_ms || 0);
  return stage.state === "in progress" && !stage.waiting_reason && left > 0
    ? `${actual}. ${left < 60000 ? "Under a minute" : "About " + duration(left)} left.` : `${actual}. ${expected}.`;
}

function stageLine(stage, status) {
  const formatted = stageLabel(stage);
  const label = formatted.toLowerCase() === `${stage.name} ${status}`.toLowerCase() ? status : formatted;
  const line = label.toLowerCase().startsWith(status.toLowerCase()) ? label : `${status}. ${label}`;
  const left = stage.expected_ms - (stage.working_ms || 0);
  return stage.state === "in progress" && !stage.waiting_reason && left > 0 && !/\bleft\b/.test(label)
    ? `${status}. About ${duration(left)} left` : line;
}

export function checkList(checks, row, classes = "rows", taskChecks = true) {
  const priority = status => status === "failed" ? 0 : ["running", "pending", "next", "yours"].includes(status) ? 1 : 2;
  const ordered = taskChecks ? [...checks].sort((a, b) => priority(a.status) - priority(b.status)) : checks;
  const list = `<ul class="${classes}">${ordered.map(row).join("")}</ul>`;
  return taskChecks && checks.length && checks.every(c =>
    ["passed", "skipped", "not needed"].includes(c.status) && !(c.key === "layout" && c.status === "skipped"))
    ? `<details class="adv"><summary>All ${checks.length} ${checks.length === 1 ? "check" : "checks"} passed</summary>${list}</details>` : list;
}

function checkRow(check, esc, live = false) {
  const tick = live && check.status === "running" && Number.isFinite(check.duration_ms)
    ? ` data-tick="${check.duration_ms}" data-tick-check data-tick-left="${esc(check.remaining_ms ?? "")}" data-tick-of="${esc(check.expected_ms ?? "")}"` : "";
  return `<li data-key="${esc(check.key)}">
    <span class="state stage-check-status" data-check-status="${esc(check.status)}">${esc(statusWords[check.status] || "Next")}</span>
    <span>${esc(check.name)}${check.label ? ` <span class="hint">${esc(check.label)}</span>` : ""}</span>
    <span class="hint"${tick}>${esc(checkTime(check))}</span>
  </li>`;
}

const estimateDuration = ms => ms < 60000 ? "under a minute" : duration(ms);

export function checkTime(check) {
  const elapsed = check.duration_ms == null ? "" : duration(check.duration_ms);
  const estimate = check.remaining_ms != null ? `${check.remaining_ms < 60000 ? "under a minute" : "about " + duration(check.remaining_ms)} left`
    : check.expected_ms != null && ["next", "running"].includes(check.status) ? `usually ${estimateDuration(check.expected_ms)}` : "";
  if (elapsed && check.status === "yours") return `waiting ${elapsed}`;
  if (elapsed && estimate) return `${elapsed} so far, ${estimate}`;
  return elapsed || (estimate ? estimate[0].toUpperCase() + estimate.slice(1) : "");
}

export function stageRemaining(expected, elapsed) {
  if (!(expected > 0)) return "Foreman hasn’t estimated the remaining time.";
  if (elapsed >= expected) return "This stage is taking longer than usual.";
  const remaining = expected - elapsed;
  return remaining < 60000 ? "Less than a minute left in this stage." : `About ${duration(remaining)} left in this stage.`;
}

function runningHeader(task, stage, activity, live, controls, esc) {
  const reviewing = stage.checks?.some(check => ["review", "security"].includes(check.key) && check.status === "running");
  const heading = { Plan: "Planning", Build: "Building", Verify: reviewing ? "Reviewing" : "Checking", Ship: "Landing", Research: "Researching" }[stage.name];
  const agent = stage.holder?.agent;
  const who = agent ? agent[0].toUpperCase() + agent.slice(1) + (stage.holder.model ? ` (${stage.holder.model})` : "")
    : stage.holder === "you" ? "You" : "Foreman";
  const work = stage.working_ms || 0;
  const elapsed = duration(work), usual = estimateDuration(stage.expected_ms);
  const tick = stage.waiting_reason || !live || stage.timing_live === false ? "" : ` data-tick="${esc(work)}" data-tick-of="${esc(stage.expected_ms || 0)}"`;
  const timing = stage.expected_ms > 0
    ? `<span class="stage-bar ins-track" aria-hidden="true"><span style="width:${Math.min(100, work / stage.expected_ms * 100)}%"></span></span>
       ${elapsed} working. Typical working time: ${usual}.`
    : `${elapsed} working so far`;
  const fallback = stage.waiting_reason || "Getting started.";
  const batch = stage.name === "Ship" && task.batch_activity;
  const watchStyle = /<(?:button|a)\b[^>]* class="(?:primary|btn board-primary)"/.test(controls) ? "quiet" : "primary";
  return `<div class="head-row"><h2>${heading}</h2>${live ? `<button type="button" class="${watchStyle}" data-task-open="console-detail">Watch the agent</button>` : ""}</div>
    <p class="stage-live" role="status"><span${batch ? "" : ` data-activity="${esc(task.id)}" data-fallback="${esc(fallback)}"`}>${esc(batch || activity || fallback)}${tryWaitLink(batch || activity || fallback)}</span></p>
    ${!stage.waiting_reason ? `<p class="hint"><span data-stage-remaining>${stageRemaining(stage.expected_ms, work)}</span> You can leave this running.</p>` : ""}
    <div class="stage-timing sec-head hint"${tick} data-key="stage-timing-${esc(task.id)}">${timing}</div>
    <p class="hint">${esc(who)}.${stage.queue_ms > 0 ? ` Queue time: ${estimateDuration(stage.queue_ms)}.` : ""}</p>`;
}

export function stopDetails(task, stop, esc) {
  const full = stop?.fullReason ? `<details class="adv"><summary>Read the full reason</summary><div class="stage-stop-detail prose">${md(stop.fullReason)}</div></details>` : "";
  const setup = stop?.setup ? `<p class="hint">The check needs something this Mac is not running. <a href="/p/${encodeURIComponent(task.project)}/settings?section=checks">Open Project settings, Checks</a> to fix the check command.</p>` : "";
  return full + setup;
}

/** @param {object} task
 * @param {string | null} selected
 * @param {{esc: Function, reason?: string, controls?: string, side?: string, activity?: string, live?: boolean, runningActions?: () => string, stop?: object | false | null, subject?: string, labelFor?: Function, showHolder?: boolean, showExplanation?: boolean, compact?: boolean}} options */
export function stageRail(task, selected, { esc, reason, controls = "", side = "", activity, live, runningActions, stop = task.kind === "research" && taskStop(task, undefined, reason || ""), subject = "Task", labelFor, showHolder = true, showExplanation = true, compact = false }) {
  const stages = task.stages || [];
  if (!stages.length) return "";
  const current = task.current_stage;
  const active = stages.some(stage => stage.name === selected) ? selected : compact ? null : current || stages[0].name;
  const reviewingMerge = mergeReady(task);
  const stuck = task.state === "stuck" && !reviewingMerge;
  const present = stage => stage.name === current;
  const mergeWait = stage => reviewingMerge && present(stage);
  const failed = stage => !mergeWait(stage) && (stage.state === "failed" || stuck && present(stage));
  const id = stage => subject.toLowerCase() + "-stage-" + stage.name.toLowerCase().replaceAll(" ", "-");
  const queued = stage => task.state === "queued" && present(stage) && stage.state === "in progress";
  const running = live && stages.find(stage => subject === "Task" && present(stage) && stage.state === "in progress" && !queued(stage) && !failed(stage) && !stop);
  const showActions = live && running?.name === active && runningActions;
  const decisionTurn = compact && task.state === "decision";
  const slim = subject === "Task" && task.kind !== "batch";
  let currentLine = "";
  return `<section class="task-stages stack" aria-label="${esc(subject)} progress" data-stage-rail${compact ? " data-plan-rail" : ""}>
    <div class="stage-track${slim ? " stage-steps" : ""}" role="group" aria-label="${esc(subject)} stages">
      ${stages.map(stage => {
        const status = failed(stage) ? (stuck ? stuckWord : statusWords.failed) : present(stage) && stop ? "Needs your decision" : queued(stage) ? statusWords.waiting : stageWords[stage.state];
        const line = mergeWait(stage) ? mergeReadyHeadline : decisionTurn && present(stage) ? ownerWait(stage)
          : present(stage) && stop ? `${status}. ${stop.reason}`
          : labelFor ? labelFor(stage, status) : compact && task.state === "plan-ready" && present(stage) ? "Waiting for your approval"
          : compact && stage.state === "not started" && stage.expected_ms != null ? `About ${duration(stage.expected_ms)}` : stageLine(stage, status);
        if (slim && present(stage)) {
          currentLine = compact && task.state !== "plan-ready" && stage.state === "waiting on you" ? ownerWait(stage)
            : line.startsWith(status + ". ") ? line.slice(status.length + 2) : line;
        }
        return `<button type="button" id="${id(stage)}" class="stage-button" data-task-stage="${esc(stage.name)}"
          data-stage-state="${failed(stage) ? "failed" : mergeWait(stage) || queued(stage) || present(stage) && stop ? "wait" : stageKeys[stage.state]}" aria-pressed="${stage.name === active}"
          aria-controls="${id(stage)}-panel"${present(stage) && stop ? " data-stage-stop" : ""}${present(stage) ? ' aria-current="step"' : ""}
          ${slim ? `aria-label="${esc(stage.name + ", " + line)}"${stage.state === "skipped" ? " data-skipped" : ""}` : ""}
          title="${esc(labelFor ? line : `${line.replace(/\.$/, "")}. ${/\bleft\b/.test(line) ? measured(stage) + "." : stageTime(stage)}`)}">
          <strong>${esc(stage.name)}</strong>
          ${slim ? "" : `<span class="stage-label">${esc(line)}</span>`}
        </button>`;
      }).join("")}
    </div>
    ${currentLine ? `<p class="stage-current hint">${esc(currentLine)}</p>` : ""}
    <div class="card stage-detail${running && running.name === active ? " running-card" : ""}"${active ? "" : " hidden"}>
      <div>${stages.map(stage => {
        const selected = stage.name === active;
        const holder = stage.holder === "you" ? "you" : stage.holder === "foreman" ? "Foreman"
          : [stage.holder?.agent, stage.holder?.model].filter(Boolean).join(", ") || "Foreman";
        const holderLine = slim && stage.state === "waiting on you" ? ownerWait(stage)
          : `Held by ${holder}. ${stageTime(stage, slim && !stage.working_ms ? duration(stage.waiting_ms) + " waiting" : measured(stage))}`;
        const activeStop = present(stage) && stop;
        const landing = landedShip(stage)
          ? `Landed ${friendlyTime(stage.landed_at)}${stage.landing_attempts > 1 ? ` in ${stage.landing_attempts} attempts` : ""}` : "";
        const explanation = landing || (activeStop ? stop.reason : present(stage) && reason ? reason : stageLabel(stage).replace(/^Done, took /, "Took "));
        const step = {
          key: "step", name: stage.name === "You" ? "Review the result" : stage.name,
          status: mergeWait(stage) ? "yours" : failed(stage) ? "failed" : queued(stage) ? "waiting" : ({
            done: "passed", "in progress": "running", "waiting on you": "yours", skipped: "not needed", "not started": "next",
          })[stage.state],
          duration_ms: (stage.state === "waiting on you" ? stage.waiting_ms : stage.working_ms) || undefined,
          expected_ms: stage.expected_ms,
        };
        const checks = stage.checks?.length ? stage.checks.filter(check => subject !== "Task" || check.status !== "not set") : [step];
        if (activeStop && stage.name !== "Verify") checks.push(...(task.stages.find(item => item.name === "Verify")?.checks || []).filter(check => check.status !== "not set" && !checks.some(item => item.key === check.key)));
        if (stage.checks?.length && present(stage) && stage.state === "waiting on you") {
          checks.push({ ...step, name: "Choose what happens next", duration_ms: stage.waiting_ms });
        }
        return `<section class="stack" id="${id(stage)}-panel" aria-labelledby="${id(stage)}"${selected ? "" : " hidden"}>
          ${stage === running ? `<div class="stage-running stack">${runningHeader(task, stage, activity, live && selected, controls, esc)}` : `<h2${failed(stage) ? ' class="stage-failure"' : activeStop && !compact ? ' class="stage-decision"' : ""}>${esc(stage.name)}</h2>
          ${showHolder && !activeStop && !landing ? `<p class="hint">${esc(holderLine)}</p>` : ""}
          ${!(decisionTurn && activeStop) && (landing || showExplanation || activeStop || (present(stage) && reason)) ? `<p${failed(stage) ? ' class="stage-failure"' : activeStop && !compact ? ' class="stage-decision"' : ""}>${esc(explanation)}${/[.!?…]$/.test(explanation) ? "" : "."}${tryWaitLink(explanation)}</p>` : ""}
          ${present(stage) && task.landing_wait_tasks?.length ? `<details class="adv" open><summary>Tasks still to land</summary><ul class="rows">${task.landing_wait_tasks.map(({ id, title }) =>
            `<li><a href="/t/${encodeURIComponent(id)}">${esc(title)}</a></li>`).join("")}</ul></details>` : ""}
          ${activeStop ? `<p>${esc(stop.explanation)}</p>${decisionTurn ? "" : stopDetails(task, stop, esc)}<p class="hint">${esc(holderLine)}</p>` : ""}`}
          ${!checks.length || stage === running && !stage.checks?.length ? "" : checkList(checks, check => checkRow(check, esc, stage === running && !stage.waiting_reason && stage.timing_live !== false), "rows stage-checks", subject === "Task" && !!stage.checks?.length)}
          ${present(stage) ? controls : ""}
          ${stage === running ? (showActions ? runningActions() : "") + "</div>" : ""}
        </section>`;
      }).join("")}</div>
      ${side && !showActions ? `<div class="stage-side">${side}</div>` : ""}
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
    labelFor: (stage, status) => `${progress.estimated && stage.name === progress.current_stage ? "About here, " : ""}${status}, usually ${estimateDuration(stage.expected_ms)}`,
  });
}

function taskBrief(request, events, id, { esc, clock }) {
  const groups = new Map();
  for (const event of events.slice(-3).reverse()) {
    const text = event.type === "left-out" ? event.text.split("\n", 1)[0] : event.text;
    const group = groups.get(text);
    if (group) group.count++;
    else groups.set(text, { time: event.t, count: 1 });
  }
  return `<div class="task-brief stack">
    <details class="adv" id="task-request"><summary>Read the full request</summary>${request}</details>
    <details class="adv" id="task-latest"><summary>Latest activity</summary>
      ${groups.size ? `<ol class="log">${[...groups].map(([text, { time, count }]) => {
        const repeats = count === 1 ? "" : count === 2 ? " (twice)" : ` (${count} times)`;
        return `<li><time datetime="${esc(time)}">${esc(friendlyTime(time))}</time><div class="prose">${md(text + repeats)}</div></li>`;
      }).join("")}</ol>`
        : '<p class="empty">Task activity will appear here as work begins.</p>'}
      <p><a href="/t/${esc(id)}#task-rest" data-task-history>View full history</a></p>
    </details>
  </div>`;
}

export function bindStageRail(root, page, currentStage = page.data.task?.current_stage) {
  sizeActionBar(root);
  bindPlanApproval(root, page, api);
  root.querySelectorAll("[data-task-stage]").forEach(button => {
    button.onclick = () => {
      const stage = button.dataset.taskStage;
      page.selectedStage = button.closest("[data-plan-rail]")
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
      for (let panel = disclosure; panel; panel = panel.parentElement?.closest("details")) panel.open = true;
      disclosure.querySelector("summary")?.focus();
    };
  });
}

export function runningActionRow(t, backlogControls, sideActions, featureControls = "") {
  const cancel = sideActions.replace('data-act="cancel"', 'data-act="cancel" title="Stops all work and deletes the working folder and branch. History and usage are kept."');
  return `<div class="stage-side"><button type="button" class="quiet" data-task-open="conversation">Add a note</button>
    ${backlogControls(t, { card: true })}${cancel}${featureControls}</div>`;
}

export function taskTop(page, {
  esc, clock, md, breadcrumb, projectName, stateWord, stateClass, categoryControls, trialBadge, featureControls, latestRetry, reviewGate, activeRounds,
  updateHint, live, activity = page.data.latest_activity, statusSentence, folderPath, reviewFindings, agentNote, actionsHtml, backlogControls,
  taskLinks, taskEditor, imagePreview, tnum, mergeReview = "", afterStatus = "", finishedStatus = "", detailSections = "", tryArea = "", missingShareEvents = [],
}) {
  const { data, buildDetails, jira, jiraError } = page;
  const { task: t } = data;
  if (page.railTaskId === t.id && page.railState !== t.state && ["stuck", "decision"].includes(t.state)) page.selectedStage = null;
  page.railTaskId = t.id;
  page.railState = t.state;
  const approving = t.state === "plan-ready";
  const manualMerge = t.state === "stuck" && t.resolve_files?.length;
  const reviewingMerge = mergeReady(t);
  const stageReason = t.state === "stuck" ? ((!reviewingMerge && buildDetails?.may_be_fixed?.reason) || (manualMerge ? statusSentence(t) : t.needs_you_reason) || statusSentence(t)).replace("Review it below, then choose Use this resolution or I'll resolve it myself", "Open Merge review below to choose what happens next")
    : t.state === "decision" ? statusSentence(t) : "";
  const stop = taskStop(t, data.recommendation, reviewingMerge ? mergeReadyHeadline : stageReason);
  const pictureStop = stop && t.kind !== "research" && !t.gates?.some(check => check.status === "failed") && picturesTask(t.title + " " + t.request);
  if (pictureStop) stop.explanation = picturesStep(data.picture_update) + " Then close this task.";
  if (reviewingMerge) {
    stop.explanation = stageReason;
    stop.recommendation = undefined;
  }
  const areaNotes = ownerTurn(t) && !data.feature_review ? [] : null;
  const optionRows = areaNotes && t.state === "decision" ? [] : null;
  const acts = actionsHtml(t, { areaNotes, optionRows, mayBeFixed: buildDetails?.may_be_fixed, stagePart: "main", stop,
    label: stop?.setup ? action => action.key === "retry" ? "Run checks again" : action.label : undefined });
  const checks = optionRows && t.stages?.find(stage => stage.name === "Verify")?.checks?.filter(check => check.status !== "not set");
  const decisionChecks = checks?.length ? `<details class="adv" id="decision-checks"><summary>Checks so far</summary>
    ${checkList(checks, check => checkRow(check, esc), "rows stage-checks", false)}</details>` : "";
  const sideActions = actionsHtml(t, { areaNotes, stagePart: "side", stop });
  const turn = Boolean(areaNotes && (approving || acts || sideActions || stop));
  const stageControls = `
      ${t.state === "stuck" && t.worktree && !manualMerge ? folderPath(t.worktree) : ""}
      ${activeRounds?.length ? reviewFindings(activeRounds, reviewGate, t.id, true) : ""}${t.state === "decision" && t.decision?.report ? `<details class="adv"><summary>Read about the decision</summary>${agentNote(t, data.reviews)}</details>` : agentNote(t, data.reviews)}${t.state === "plan-ready" && t.after_hint?.length ? `<p class="hint">The request mentions waiting for ${esc(t.after_hint.join(", "))}. Set it as "Starts after"?</p><button type="button" class="quiet" id="wait-for-task">Wait for ${esc(t.after_hint.join(", "))}</button><p id="wait-error" class="inline-error" role="alert"></p>` : ""}${t.mismatch?.handoff ? `<p class="hint">Handed off to ${esc(t.mismatch.project)} as <a href="/t/${esc(t.mismatch.handoff)}">${esc(t.mismatch.handoff)}</a>.</p>` : ""}${updateHint}
      ${acts && unverifiedNote(t, esc)}${turn ? "" : acts}${t.state === "queued" && t.overlap ? `<button class="quiet" data-start-anyway aria-describedby="overlap-hint">Start anyway</button><p class="hint" id="overlap-hint">Starting now may cause a merge conflict when both tasks land.</p>` : ""}`;
  const more = turn ? backlogControls(t) + featureControls + sideActions : "";
  const stageSide = `${turn ? "" : backlogControls(t) + sideActions}
    ${["done", "cancelled"].includes(t.state) ? "" : '<button type="button" class="quiet" data-task-open="conversation">Add a note</button>'}
    ${turn ? "" : featureControls}
    ${live ? '<button type="button" class="quiet" data-task-open="console-detail">Watch the agent</button>' : ""}`;
  const details = `<details class="adv card stack" id="task-details"><summary>Details</summary>
      ${t.from_research ? `<p>From research <a href="/t/${esc(t.from_research)}">${tnum(t.from_research)}${esc(data.research_title || "Research")}</a></p>` : ""}
      ${t.jira_key ? `<p class="soft" aria-live="polite">${esc(t.jira_key)}${jira ? ", in Jira: " + esc(jira.status) : jiraError ? "" : ", checking Jira…"}</p>` : ""}
      ${t.lane_exit ? `<p class="hint">Left the quick lane: ${esc(t.lane_exit)}.</p>` : ""}
      ${t.screenshots_missing ? `<p class="hint">This older screenshot stop no longer blocks. Choose either option to mark the task Ready.</p>` : ""}
      ${categoryControls}${trialBadge}
      ${latestRetry ? `<p class="hint">${esc(latestRetry.text)}</p>` : ""}
      ${t.jira_key ? jiraError ? `<p class="inline-error" role="alert">Couldn't read the ticket's status from Jira: ${esc(jiraError)} Check the Jira connection in Project settings, then reload this page.</p>` : `<p class="hint">This is the ticket's current status in Jira. Foreman reuses it for up to 30 seconds.</p>` : ""}
    ${taskLinks(t)}${taskEditor(t)}
    ${t.attachments?.length ? `<div class="attachments">${t.attachments.map((a) => /\.(png|jpe?g|gif|webp|avif|svg|ico)$/i.test(a.name) ? imagePreview(a.url, a.name) : `<a href="${esc(a.url)}" target="_blank">${esc(a.name)}</a>`).join("")}</div>` : ""}
    </details>`;
  const request = `<div class="prose">${md(t.request) || '<p class="empty">No details were given.</p>'}</div>`;
  const events = data.latest_events || [];
  const skipped = skippedLocalUpdate(page);
  const latest = events.filter(event => !(skipped && event.type === "landing-local" && event.text === skipped.text)
    && !(turn && event.type === "share" && missingShareEvents.some(share => share.text === event.text && share.t === event.t))
    && !(reviewingMerge && event.type === "operator-repair" && event.data?.action === "may-be-fixed"));
  const controls = stageControls + (areaNotes?.join("") || "") + `<div class="stage-side">${stageSide}</div>`;
  const hasTarget = hasTryTarget(t, page.project);
  const tryLink = !tryArea ? "" : hasTarget ? '<a class="btn board-primary" href="#try-it">Choose a target</a>'
    : `<a class="btn board-primary" href="/p/${encodeURIComponent(t.project)}/settings?section=release">Set up a Try it target</a>`;
  const mergeLink = reviewingMerge ? '<a class="btn board-primary" href="#merge-review">Merge review</a>' : "";
  const progress = stageRail(t, page.selectedStage, { esc, reason: stageReason, stop, live, activity, runningActions: () => runningActionRow(t, backlogControls, sideActions, featureControls),
      controls: turn || finishedStatus ? "" : stageControls, side: turn || finishedStatus ? "" : stageSide, compact: turn });
  return `
    ${taskHeading(t, breadcrumb, { esc, featureName: taskFeatureName(data), projectName, stateWord, stateClass })}
    ${taskFeatureStatus(t, page.featureMove, esc)}
    ${finishedStatus}
    ${finishedStatus && !turn && (t.unlanded || stageControls.trim() || stageSide.trim()) ? `<section class="card stack" id="finished-actions">
      ${t.unlanded ? `<p class="hint">${esc(statusSentence(t))}</p>` : ""}
      ${stageControls}<div class="stage-side">${stageSide}</div></section>` : ""}
    ${finishedStatus ? "" : progress}
    ${data.chosen ? `<p role="status">You chose "${esc(data.chosen)}". Foreman is working on it. <a href="#task-stage-${esc(t.current_stage.toLowerCase().replaceAll(" ", "-"))}">Current stage</a></p>` : ""}
    ${data.chosen && t.state === "decision" ? "" : approving ? planApproval(t, data.plan_approval, { esc, md, duration, actions: acts, more, controls }) : turn ? actionArea({
      ...turnCopy(t, { stop, reason: stageReason, mergeTitle: reviewingMerge && mergeReadyHeadline, hasTarget, pictureStop }), turn: true,
      lead: (optionRows?.join("") || "") + decisionChecks,
      body: tryArea + controls + stopDetails(t, stop, esc),
      actions: tryLink + mergeLink + acts, more,
    }) : skipped ? actionArea({ title: "Your local branch was not updated",
      why: skipped.text.replace(/ Pull when ready\.$/, " Pull it in your own folder when you are ready.") }) : ""}
    ${afterStatus}
    ${turn ? "" : tryArea}
    ${mergeReview}
    <div class="card stack">${finishedStatus && progress ? `<details class="adv" id="finished-progress"><summary>Task progress and timing</summary>${progress}</details>` : ""}
    ${taskBrief(request, latest, t.id, { esc, clock })}
    ${detailSections}</div>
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
