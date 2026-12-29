import { supportsPackagePlanning } from './package-requests.ts';
import { hiccup, landingCheckStop, retryLandingCheck } from './task-stop.ts';
import { featureReviewDefault } from './owner-asks.ts';
import { checkSetupStop, pageLayoutStop, secretsStop, stuckReason, testsBudgetMinutes, testsBudgetStop } from './stuck-reasons.ts';
import { arbitrationChoice } from './arbitration.ts';
import type { Task, Action, TransitionResult, State, TaskEvent } from './types.ts';
import { isCodeTask } from './decision.ts';
import { randomUUID } from 'node:crypto';

export function hasWrittenPlan(task: Task): boolean {
  return Boolean(task.plan?.trim() && !task.plan.startsWith('Quick change:'));
}

const table: Partial<Record<Action, Partial<Record<State, State>>>> = {
  'package-replan': { running: 'planning', checking: 'planning', landing: 'planning' },
  quick: { inbox: 'queued' },
  'wait-for': { planning: 'inbox', running: 'queued' },
  'plan-stale': { queued: 'plan-ready' }, replan: { checking: 'planning' }, 'plan-wrong': { checking: 'plan-ready' },
  decide: { running: 'decision', checking: 'decision' }, choose: { decision: 'queued' }, 'stop-here': { decision: 'done' },
  'finish-unlanded': { decision: 'done' }, land: { done: 'queued' }, 'nothing-to-land': { running: 'done' },
  research: { inbox: 'running', queued: 'running' }, 'report-ready': { running: 'ready' }, 'follow-up': { ready: 'running' }, finish: { ready: 'done' },
  'start-planning': { inbox: 'planning', queued: 'planning' }, 'plan-ready': { planning: 'plan-ready' },
  ask: { planning: 'questions' }, answer: { questions: 'planning' },
  approve: { 'plan-ready': 'queued' }, 'approve-later': { 'plan-ready': 'queued' }, 'change-plan': { 'plan-ready': 'planning', questions: 'planning', queued: 'planning', running: 'planning' },
  start: { queued: 'running' }, check: { running: 'checking' }, ready: { checking: 'ready' },
  'accept-anyway': { stuck: 'landing', decision: 'landing' }, accept: { ready: 'landing' }, landed: { landing: 'done' }, 'request-changes': { ready: 'queued' }, retry: { stuck: 'queued' },
  'use-resolution': { stuck: 'landing' }, 'resolve-myself': { stuck: 'stuck' },
  'more-budget': { stuck: 'queued' },
};
const eventTypes: Record<Action, string> = {
  'package-replan': 'package-replan', quick: 'queued', 'wait-for': 'waiting', 'plan-stale': 'plan-stale', replan: 'replan', 'plan-wrong': 'plan-wrong',
  decide: 'decision-needed', choose: 'decided', 'stop-here': 'done',
  'finish-unlanded': 'done', land: 'queued', 'nothing-to-land': 'done',
  research: 'research-started', 'report-ready': 'report-ready', 'follow-up': 'research-started', finish: 'done',
  ask: 'questions', answer: 'plan-started', 'start-planning': 'plan-started', 'plan-ready': 'plan-ready', queue: 'queued', approve: 'approved', 'approve-later': 'approved',
  'change-plan': 'plan-started', start: 'run-started', check: 'check-started', ready: 'ready',
  'use-resolution': 'landing', 'resolve-myself': 'manual-resolution', landed: 'done', 'accept-anyway': 'landing', accept: 'landing', 'request-changes': 'queued', retry: 'retried', 'more-budget': 'retried', stuck: 'stuck', cancel: 'cancelled',
};
export const actions = Object.keys(eventTypes) as Action[];
export const readyReason = 'Finished. Review the result, then choose Accept and land or Ask for changes.';
export const acceptanceKept = "Kept your acceptance: this task's own change is the same as when you accepted it. Only newer work from main moved around it, and the checks passed. Landing without asking again.";
export const canCarryAcceptance = (task: Task) => !task.kind && !task.feature_work && !task.secrets?.found?.length &&
  !task.test_weakening?.some(f => f.blocking && !f.waived) && (task.gates ?? []).every(g => ['passed', 'skipped'].includes(g.status));
const copy: Record<Action, string> = {
  'package-replan': 'Planning again to find published package information.',
  quick: 'Quick change: skipping the separate plan step.',
  'wait-for': 'Waiting for the tasks it depends on to land.',
  'plan-stale': 'Foreman changed how tasks run after this plan was approved.', replan: 'Planning again to correct an impossible plan.', 'plan-wrong': 'The corrected plan needs your approval.',
  decide: 'Needs your decision.', choose: 'Queued the task with your decision.', 'stop-here': 'Finished with the report as the result.',
  'finish-unlanded': "Finished without landing the code. The changed files stay on the task's branch.",
  land: 'Checking the code that was never landed. It comes back ready for you to accept, and accepting lands it.',
  'nothing-to-land': 'Nothing was left to land, so the task finished with the report as the result.',
  research: 'Started researching the question.', 'report-ready': 'The research report is ready.', 'follow-up': 'Researching your follow-up.', finish: 'Marked the research done.',
  ask: 'Foreman has questions before it can plan this.', answer: 'Saved your answers and resumed planning.',
  'start-planning': 'Started planning the task.', 'plan-ready': 'The plan is ready for you to approve.',
  queue: 'Queued the task for work.', approve: 'Approved the plan and queued the task.',
  'approve-later': 'Approved the plan and saved the task to the backlog. It starts when you start it.',
  'change-plan': 'Sent your feedback back for a new plan.', start: 'Started working on the task.',
  check: 'Started checking the work.', ready: readyReason,
  'use-resolution': 'Approved the proposed resolution.',
  'resolve-myself': 'You chose to resolve the conflict yourself.',
  landed: 'Landed the accepted work and marked the task done.',
  'accept-anyway': 'Accepted the work with failing gates; landing it now.',
  accept: 'Accepted the work; landing it now.', 'request-changes': 'Queued the task with your requested changes.',
  retry: 'Queued the task for another try.', 'more-budget': 'Added more time and tokens and queued another try.',
  stuck: 'The task stopped; retry to continue or cancel it.', cancel: 'Cancelled the task. Stopping its work, then removing its working folder and unaccepted code; history and usage are kept.',
};

/** Pure transition: the store persists both returned objects under the task lock. No history gates retries. */
export function transition(task: Task, action: Action, note?: string, input: { waive?: string[]; block_only?: string; auto?: boolean; requirePlanApproval?: boolean; planEstimate?: Task['plan_risk']; autoPlanRisk?: Task['plan_risk'] } = {}): TransitionResult {
  let state: State | undefined = action === 'cancel' ? 'cancelled' : action === 'stuck' ? 'stuck' : table[action]?.[task.state];
  if (action === 'package-replan' && (!note?.trim() || task.package_fact || task.package_plan_done || !supportsPackagePlanning(task))) state = undefined;
  const retryPackageFact = action === 'retry' && state && stuckReason(task.needs_you_reason).key === 'package-fact';
  if (retryPackageFact) state = supportsPackagePlanning(task) ? 'planning' : 'landing';
  const secretsFound = task.state === 'stuck' && task.needs_you_reason.startsWith(secretsStop) ? task.secrets?.found ?? [] : [];
  const secretsStopped = secretsFound.length > 0;
  if (task.kind && ['decide', 'choose', 'stop-here', 'finish-unlanded', 'land', 'nothing-to-land', 'accept', 'accept-anyway', 'request-changes', 'approve', 'approve-later', 'start-planning', 'start', 'check', 'ready', 'queue', 'landed'].includes(action) || !task.kind && ['research', 'report-ready', 'follow-up', 'finish'].includes(action) || action === 'follow-up' && !note?.trim()) state = undefined;
  if (task.kind === 'batch' && (action === 'follow-up' || action === 'finish' && !task.batch?.approved?.length)) state = undefined;
  if (action === 'quick' && (task.kind || task.lane !== 'fast' || task.after?.length)) state = undefined;
  if (task.state === 'decision' && action === 'choose' && task.screenshots_missing && task.decision?.choices.some(c =>
    ['Use attached screenshots', 'Approve without screenshots'].includes(c.label) && (note === c.label || note === c.label + ' — ' + c.effect))) state = 'ready';
  if (action === 'choose' && !note?.trim() || action === 'decide' && !task.decision) state = undefined;
  const matchingChoices = action === 'choose' ? task.decision?.choices.filter(c => note?.trim() === c.label || note?.trim() === c.label + ' — ' + c.effect) : undefined;
  const listedChoice = matchingChoices?.[0];
  const closeReport = state === 'queued' && listedChoice?.action === 'none';
  if (closeReport) state = 'done';
  const checkBeforeStopping = (action === 'stop-here' || closeReport) && state === 'done' && isCodeTask(task) && (task.branch || task.worktree);
  if (checkBeforeStopping) state = 'queued';
  if (action === 'finish-unlanded' && !(isCodeTask(task) && task.branch) || action === 'land' && (!task.unlanded || task.reverts) || action === 'nothing-to-land' && !task.stopping) state = undefined;
  if (action === 'wait-for' && !task.after?.length) state = undefined;
  if (state === 'planning' && task.after?.length && ['answer', 'change-plan', 'start-planning'].includes(action)) state = 'inbox';
  if ((action === 'start' || action === 'research') && task.after?.length) state = undefined;
  if (action === 'queue' && task.state === 'planning' && task.size === 'small' && !task.jira_key) state = 'queued';
  if (action === 'accept' && task.state === 'stuck' && !task.kind && task.needs_you_reason === 'The agent finished without changing anything.' && !task.mismatch && !task.landing && (task.gates || []).every(g => ['passed', 'skipped'].includes(g.status))) state = 'landing';
  const stopAutoPlan = action === 'change-plan' && ['queued', 'running'].includes(task.state);
  if (stopAutoPlan && !task.plan_auto_approved) state = undefined;
  const approveRisk = action === 'retry' && task.state === 'stuck' && task.plan_risk_pending;
  if (task.plan_risk_pending && (approveRisk && input.auto || action === 'more-budget' || action === 'accept-anyway' || action === 'accept')) state = undefined;
  const ownerFullLane = task.lane === 'full' && task.lane_source === 'owner';
  const packagePlan = task.package_fact && !task.package_plan_done;
  const highRiskPackagePlan = packagePlan && (input.planEstimate ?? task.plan_risk ?? 'high') === 'high';
  const autoPackagePlan = packagePlan && !ownerFullLane && !task.replan;
  if (action === 'plan-ready' && task.state === 'planning' && !input.requirePlanApproval && !highRiskPackagePlan && !task.after_hint?.length && !task.plan_findings?.length &&
      (autoPackagePlan || (task.replan ? task.replan.same_scope : task.plan_auto_approved || task.auto_plan ||
        task.size === 'small' &&
        !ownerFullLane && !task.jira_key && !task.from_research && !task.suggested_from))) state = 'queued';
  if (action === 'accept-anyway' && !secretsStopped &&
    !task.gates?.some(g => g.status === 'failed' && (task.state === 'decision' ? task.decision?.gate === g.key :
      g.key === 'layout' && task.needs_you_reason.startsWith(pageLayoutStop) ||
      (g.key === 'launch' ? g.rounds >= 1 && task.needs_you_reason.startsWith(`${g.name} still fails after one fix attempt:`) : g.rounds === 2 && task.needs_you_reason.startsWith(`${g.name} still fails after two fix attempts:`)) || task.needs_you_reason.startsWith(`${g.name} still fails, and the fix attempt changed nothing,`) || g.detail.startsWith("The check itself couldn't run:") && task.needs_you_reason === g.detail || (task.landing || task.worker?.landing_fix?.gate === g.key) && task.needs_you_reason.startsWith(landingCheckStop)))) state = undefined;
  if (task.feature_work) {
    const allowed = task.feature_work.action === 'try' ? ['cancel'] :
      ['stuck', 'landed', 'retry', 'more-budget', 'use-resolution', 'resolve-myself', 'cancel',
        ...(secretsStopped ? ['accept-anyway'] : []),
        ...(task.feature_work.action === 'finish' ? ['accept', 'ready'] : [])];
    if (!allowed.includes(action) || task.state === 'done' || action === 'accept' && task.state !== 'ready') state = undefined;
    if (task.feature_work.action === 'finish' && action === 'ready' && task.state === 'landing') state = 'ready';
  }
  const resolvedFiles = action === 'ready' && task.state === 'landing' && !task.kind && !task.feature_work &&
    task.landing?.checks_pending === false ? task.landing.resolved_files : undefined;
  const resolvedLanding = Boolean(resolvedFiles?.length);
  if (resolvedLanding) state = 'ready';
  if (state === 'ready' && !task.kind && task.gates?.some(g => !['passed', 'skipped'].includes(g.status) && !(resolvedLanding && g.status === 'overridden'))) state = undefined;
  if (['resolve-myself', 'use-resolution'].includes(action) && (!task.merge_review || action === 'use-resolution' && task.merge_review.approved)) state = undefined;
  if (!state) return { ok: false, error: { code: 'INVALID_ACTION', message: `That action is not available while the task is ${task.state}.` } };
  const carried = action === 'ready' && task.state === 'checking' && task.carry_acceptance && task.accepted_change && canCarryAcceptance(task);
  if (carried) state = 'landing';
  const changedAfterReview = action === 'retry' && stuckReason(task.needs_you_reason).key === 'changed-after-review';
  const recheckCopy = changedAfterReview && !task.feature_work;
  const landingFix = action === 'retry' && task.needs_you_reason.startsWith(landingCheckStop) ? task.landing?.failed_check ?? task.worker?.landing_fix : undefined;
  if (['retry', 'more-budget'].includes(action) && task.state === 'stuck' && task.landing && !recheckCopy && !landingFix && !retryPackageFact) state = 'landing';
  const retryTests = ['retry', 'more-budget'].includes(action) && task.needs_you_reason.startsWith(testsBudgetStop);
  const resumeCheckMerge = task.check_merge && ['use-resolution', 'retry', 'more-budget'].includes(action);
  const resumeHiccupCheck = ['retry', 'more-budget'].includes(action) && state === 'queued' &&
    task.worker?.result && (hiccup(task.needs_you_reason) === 'base-moved' || task.needs_you_reason.startsWith('The Mac stayed busy for ') ||
      task.needs_you_reason.includes('This happened again after Foreman tried once on its own.') && hiccup(task.needs_you_reason));
  if (resumeCheckMerge) state = task.pending_base_dependencies?.length ? 'queued' : 'checking';
  if (secretsStopped && action === 'retry') state = task.feature_work ? 'landing' : 'queued';
  const now = new Date().toISOString();
  const needs_you = ['questions', 'plan-ready', 'ready', 'stuck', 'decision'].includes(state);
  const resolution = action === 'resolve-myself' ? `${copy[action]}\n1. Open the working folder shown below using Copy path or Open in Terminal.\n2. Fix the conflicts in: ${task.merge_review!.files.join(', ')}.\n3. Press Mark resolved and try again, or stage them with git add and press Try again.` : '';
  const reason = resolvedFiles?.length
    ? `The latest base also changed ${resolvedFiles.join(', ')}, which this task changed too. Both changes were merged and the checks passed. Review the merged ${resolvedFiles.length === 1 ? 'file' : 'files'} and choose Accept and land again.`
    : state === 'decision' ? (task.decision?.headline ? `Needs your decision: ${task.decision.headline}` : copy.decide) : state === 'questions' ? copy.ask : state === 'plan-ready' ? copy['plan-ready'] : state === 'ready' ? (task.feature_work?.action === 'finish' ? featureReviewDefault : task.kind === 'batch' ? 'Review the batch plan.' : task.kind === 'research' ? copy['report-ready'] : copy.ready) : state === 'stuck' ? (resolution || note?.trim() || copy.stuck) : '';
  const reviewGate = action === 'choose' ? task.decision?.gate : undefined;
  const reviewDecision = reviewGate === 'review' || reviewGate === 'security';
  const useChoice = reviewDecision && input.waive === undefined && input.block_only === undefined;
  if (useChoice && (matchingChoices?.length ?? 0) > 1 && listedChoice?.waive)
    return { ok: false, error: { code: 'INVALID_ACTION', message: 'Several findings have that label. Choose the finding on the task page or send the label and its full effect.' } };
  const waiveInput = useChoice ? listedChoice?.waive : input.waive;
  const waive = Array.isArray(waiveInput) && waiveInput.every(id => typeof id === 'string') ? waiveInput : [];
  const blockOnly = useChoice ? listedChoice?.block_only ?? (listedChoice?.label === 'Fix only the P1s' ? 'P1' : undefined) : input.block_only;
  if (reviewDecision && listedChoice?.label === 'Split this task' && !waive.length)
    return { ok: false, error: { code: 'INVALID_ACTION', message: 'Split this task needs the findings to move. Open the task page, untick them and press Split this task there.' } };
  if (reviewDecision && listedChoice?.label === 'Accept and put the rest in a follow-up task')
    return { ok: false, error: { code: 'INVALID_ACTION', message: 'Accept and put the rest in a follow-up task files a follow-up and then accepts. Press it on the task page, or file the follow-up and send accept-anyway.' } };
  const scopedChoice = reviewDecision && (blockOnly === 'P1' || waive.length > 0);
  const resumeWaiver = state === 'queued' && reviewDecision && !blockOnly && matchingChoices?.length === 1 &&
    !!listedChoice?.waive?.length && waive.length === listedChoice.waive.length && listedChoice.waive.every(id => waive.includes(id)) &&
    task.gates?.some(g => g.key === reviewGate && g.status === 'failed' && g.commit);
  const reuseWaiverResult = resumeWaiver && task.worker?.result;
  if (scopedChoice) note = `For the ${reviewGate === 'review' ? 'adversarial' : 'security'} review only: ${note!.trim()}`;
  const ownerNote = note?.trim() && !['stuck', 'package-replan', 'start-planning', 'plan-ready', 'queue', 'start', 'check', 'ready', 'landed', 'ask'].includes(action) ? note.trim() : '';
  const retryRange = action === 'retry' && ['absorbed-work', 'fork-point'].includes(stuckReason(task.needs_you_reason).key);
  const retryReview = action === 'retry' && task.gates?.some(g => (g.key === 'review' || g.key === 'security') && g.commit && (
    ['failed', 'pending'].includes(g.status) && task.needs_you_reason.startsWith(g.name + ' still fails, and the fix attempt changed nothing,') ||
    g.status === 'pending' && task.needs_you_reason.startsWith(g.name + ' still fails after two fix attempts:')
  ));
  const report = [task.decision?.headline, task.decision?.report].filter(Boolean).join('\n\n');
  const choice = action === 'choose' ? note!.trim() : action === 'retry' && !ownerNote ? task.retry_choice : undefined;
  const resumeArbitration = action === 'choose' && Object.values(task.arbitration ?? {}).some(entry => entry.phase === 'decision') && arbitrationChoice(choice) >= 0;
  const retryPackagePlan = retryPackageFact && state === 'planning';
  const updated: Task = { ...task, state, needs_you, needs_you_reason: reason, updated: now,
    ...(resolvedFiles?.length ? { landing: undefined, result: [`An agent merged newer work into ${resolvedFiles.join(', ')}. Review the change in Changes, then choose Accept and land.`, task.result].filter(Boolean).join('\n\n') } : {}),
    ...(action === 'package-replan' ? { package_fact: note!.trim(), lane: 'full', lane_source: task.lane === 'fast' ? 'auto' : task.lane_source ?? 'auto', package_plan_done: undefined,
      worker: undefined, gates: undefined, landing: undefined, decision: undefined, plan_auto_approved: undefined } : {}),
    ...(retryPackagePlan ? { landing: undefined } : {}),
    ...((action === 'request-changes' || action === 'package-replan' && task.lane !== 'fast') && hasWrittenPlan(task) ? { replan: { outcome: task.outcome, size: task.size, files: task.files, plan: task.plan } } : {}),
    ...(['request-changes', 'start-planning'].includes(action) && task.lane === 'fast' ? { lane: 'full' as const, size: 'medium' as const, steps: ['plan', 'code', 'check'] as Task['steps'] } : {}),
    ...(action === 'wait-for' && task.state === 'planning' ? { plan: '' } : {}),
    ...(['request-changes', 'change-plan', 'choose'].includes(action) ? { package_fact: undefined, package_plan_done: undefined } : {}),
    ...(action === 'plan-ready' && task.package_fact ? { package_plan_done: true } : {}),
    ...(['replan', 'plan-wrong'].includes(action) && task.package_fact ? { package_fact: undefined, package_plan_done: true } : {}),
    ...(action === 'retry' && state === 'planning' && task.package_fact ? { package_plan_done: undefined } : {}),
    ...(action === 'plan-ready' ? { replan: undefined, plan_auto_approved: state === 'queued' && task.plan_auto_approved } : {}),
    ...(state === 'queued' && (action === 'plan-ready' || task.state === 'plan-ready') ? { plan_risk_approved: action === 'plan-ready' ? input.autoPlanRisk ?? task.plan_risk : task.plan_risk } : {}),
    ...(approveRisk ? { plan_risk: approveRisk, plan_risk_approved: approveRisk, plan_risk_pending: undefined } : {}),
    ...(stopAutoPlan ? { plan_auto_approved: undefined, plan_risk: task.started_at ? task.plan_risk : undefined, gates: undefined } : {}),
    ...(action === 'plan-stale' ? { plan_stale: true } : {}),
    ...(action === 'change-plan' ? { plan_stale: undefined } : {}),
    ...(['replan', 'plan-wrong'].includes(action) ? { gates: undefined, worker: undefined, auto_plan: action === 'replan' } : {}),
    ...(action === 'plan-ready' && task.plan_problem ? { auto_plan: undefined } : {}),
    ...(scopedChoice ? {
      review_scope: { ...task.review_scope, [reviewGate]: {
        ...task.review_scope?.[reviewGate],
        ...(blockOnly === 'P1' ? { block_only: 'P1' as const } : {}),
        ...(waive.length ? { waived: [...new Set([...(task.review_scope?.[reviewGate]?.waived ?? []), ...waive])] } : {}),
      } },
    } : {}),
    ...(action === 'choose' && state === 'ready' ? { decision: undefined, screenshots_missing: undefined, unlanded: undefined, stopping: undefined, reviewed_change: undefined, since_accepted: undefined } : {}),
    ...(choice && state !== 'ready' && !closeReport ? { screenshots_missing: undefined, unlanded: undefined, stopping: undefined, outcome: 'code' as const, stages: undefined, request: `${task.request}\n\nOwner's decision: ${choice}`, worker: (resumeArbitration || reuseWaiverResult) && task.worker?.result ? { epoch: randomUUID(), spent_ms: 0, tokens: 0, result: task.worker.result } : undefined, decision: undefined } : {}),
    ...(reuseWaiverResult ? { gates: task.gates?.map(g => g.key === reviewGate ? { ...g, rounds: Math.min(g.rounds, 1) } : g) } : {}),
    ...(task.retry_choice && state !== 'stuck' ? { retry_choice: undefined } : {}),
    ...(action === 'stop-here' || closeReport ? { result: report } : {}),
    ...(action === 'finish-unlanded' ? { result: report + `\n\nThe code was not landed: the changed files stay on branch \`${task.branch}\`.` } : {}),
    ...(action === 'nothing-to-land' ? { stopping: undefined, unlanded: undefined } : {}),
    ...(checkBeforeStopping || recheckCopy || action === 'land' ? {
      decision: undefined, gates: undefined, landing: undefined, stopping: checkBeforeStopping ? true : undefined,
      base: action === 'land' && task.landed_commit ? task.landed_commit : task.base,
      worker: { epoch: randomUUID(), spent_ms: 0, tokens: 0, result: {
        summary: checkBeforeStopping ? report : report || task.result || 'Checking the remaining changes.',
        how_to_test: 'Needs a device check. Use Try it.', learned: [],
        check_steps: task.check_steps?.length ? task.check_steps : ['Use Try it and check the requested behaviour.'], watch_for: task.watch_for ?? [],
      } },
    } : {}),
    ...(action === 'use-resolution' ? { merge_review: { ...task.merge_review!, approved: true }, worker: undefined } : {}),
    ...(['retry', 'more-budget'].includes(action) && task.merge_review ? { merge_review: { ...task.merge_review, approved: false } } : {}),
    ...(action === 'resolve-myself' ? { resolve_files: task.merge_review!.files, merge_review: undefined } : {}),
    ...(['retry', 'more-budget', 'cancel'].includes(action) ? { resolve_files: undefined } : {}),
    ...(action === 'start' ? { started_at: task.started_at ?? now, overlap: undefined, overlap_ok: undefined } : {}),
    ...(action === 'follow-up' ? { research: { ...task.research, follow_up: note!.trim(), seen: false }, worker: undefined } : {}),
    ...(action === 'approve-later' ? { backlog: true } : {}),
    owner_notes: ownerNote ? [task.owner_notes, ownerNote].filter(Boolean).join('\n\n') : task.owner_notes,
    ...(['request-changes', 'change-plan', 'answer', 'replan', 'plan-wrong'].includes(action) ? { tests_spent_ms: undefined, tests_budget_minutes: undefined } : {}),
    ...(retryTests && action === 'more-budget' ? { tests_budget_minutes: (task.tests_budget_minutes ?? testsBudgetMinutes) + testsBudgetMinutes } : {}),
    budget: action === 'more-budget' && !retryTests ? { minutes: task.budget.minutes + 45, tokens: task.budget.tokens + 2000000 } : { ...task.budget },
    ...(['answer', 'change-plan'].includes(action) ? { questions: undefined, question_reasons: undefined } : {}),
    ...(['retry', 'request-changes', 'cancel'].includes(action) ? { base_check_priority: undefined } : {}),
    ...(state === 'landing' ? { landing_queued_at: now } : {}),
    ...(action === 'accept' || carried || action === 'accept-anyway' ? {
      landing: {
        verify_head: action === 'accept-anyway' ? undefined : task.reviewed_change?.head || null,
        ...(action !== 'accept-anyway' && task.worker?.landing_fix ? { checks_pending: true, isolate: true } : { checks_pending: false }),
      },
    } : {}),
    ...(action === 'ready' ? { carry_acceptance: undefined } : {}),
    ...(task.low_risk && action === 'landed' ? { low_risk: { ...task.low_risk, at: now } } : {}),
    ...(task.low_risk && action === 'ready' && !carried ? { low_risk: undefined, accepted_change: undefined } : {}),
    ...(action === 'accept' ? { accepted_change: task.reviewed_change, since_accepted: undefined, low_risk: undefined } : {}),
    ...(changedAfterReview && task.feature_work ? {
      landing: { checks_pending: true },
      feature_work: { ...task.feature_work, reviewed_base: undefined, reviewed_tree: undefined, checks: undefined, checked_at: undefined },
    } : {}),
    ...(closeReport || changedAfterReview || retryPackagePlan || (secretsStopped && action === 'retry') ||
      ['request-changes', 'replan', 'package-replan', 'plan-wrong', 'accept-anyway', 'stop-here', 'finish-unlanded', 'land'].includes(action) ? {
      reviewed_change: undefined, accepted_change: undefined, carry_acceptance: undefined, since_accepted: undefined, low_risk: undefined,
    } : {}),
    ...(action === 'accept-anyway' && task.decision?.gate ? { decision: undefined } : {}),
    ...(action === 'accept-anyway' ? { gates: task.gates?.map(g => g.status === 'failed' ? { ...g, status: 'overridden' as const } : g) } : {}),
    ...(!recheckCopy && (carried || ['answer', 'accept', 'accept-anyway', 'approve', 'approve-later', 'change-plan', 'request-changes', 'retry', 'more-budget', 'cancel'].includes(action)) ? { worker: undefined } : {}),
    ...(retryTests && task.worker ? { worker: { ...task.worker, epoch: randomUUID() } } : {}),
    ...((resumeCheckMerge || resumeHiccupCheck) && task.worker ? { worker: { ...task.worker, epoch: randomUUID(), spent_ms: 0, tokens: 0 } } : {}),
    ...(landingFix ? retryLandingCheck(landingFix) : {}),
    // These stops need another check run on the existing work.
    ...(action === 'retry' && !ownerNote && (task.needs_you_reason.startsWith(checkSetupStop) || task.needs_you_reason.startsWith("The check itself couldn't run:")
      || task.needs_you_reason.startsWith("Screenshot update stopped:") || retryReview || retryRange || approveRisk
      || task.needs_you_reason.includes("Some failures here also fail without this change or passed when re-run; Try again re-runs the checks.")) && task.worker?.result
      ? { worker: { epoch: randomUUID(), spent_ms: 0, tokens: 0, result: task.worker.result } } : {}),
  };
  if (secretsStopped && action === 'accept-anyway') {
    const allowed = [...(task.secrets?.allowed ?? [])];
    for (const { rule, file } of secretsFound) {
      if (!allowed.some(entry => entry.rule === rule && entry.file === file)) allowed.push({ rule, file });
    }
    updated.secrets = task.secrets?.sent_back ? { allowed, sent_back: true } : { allowed };
    const detail = 'Allowed once by you as not a secret: ' + allowed.map(({ file, rule }) => `${file} (${rule})`).join(', ');
    updated.gates = updated.gates?.map(g => g.key === 'secrets' ? { ...g, status: 'passed', detail } : g);
  }
  if (secretsStopped && action === 'retry') {
    updated.landing = undefined;
    const allowed = task.secrets?.allowed;
    updated.secrets = task.feature_work ? allowed && { allowed } : { allowed, sent_back: true };
    updated.gates = updated.gates?.filter(g => g.key !== 'secrets');
  }
  const accepted = action === 'accept-anyway' && !secretsStopped
    ? `Accepted with ${task.gates!.filter(g => g.status === 'failed').map(g => g.name).join(', ')} failing.`
    : copy['accept-anyway'];
  if (carried) return { ok: true, task: updated, event: { t: now, type: task.low_risk ? 'low-risk-landing' : 'acceptance-kept',
    text: task.low_risk ? 'Landing without waiting for you: low risk.' : acceptanceKept, data: { action, from: task.state, to: state, carried: true } } };
  const eventType = checkBeforeStopping || action === 'plan-ready' && state === 'queued' ? 'queued' : eventTypes[action];
  const queuedPlan = action === 'plan-ready' && state === 'queued' && task.plan_auto_approved
    ? 'Plan approved automatically: ' + (input.planEstimate ?? task.plan_risk) + ' risk'
    : action === 'plan-ready' && state === 'queued' && autoPackagePlan ? 'Queued the plan for checking published package information.' : '';
  const text = queuedPlan || (approveRisk ? 'Approved the higher-risk change. Queued to continue checks.' : action === 'choose' && state === 'ready' ? 'Screenshots decision saved. The task is ready.' : checkBeforeStopping ? 'Stopping here. Foreman checks the branch and copy: anything not landed goes through the checks and comes back ready to accept; if nothing is left, the task finishes with the report.' : task.kind === 'batch' && action === 'research' ? 'Started planning the batch.' : task.kind === 'batch' && action === 'report-ready' ? 'The batch plan is ready to review.' : action === 'accept-anyway' ? accepted : action === 'stuck' || action === 'resolve-myself' ? reason : action === 'plan-ready' && state === 'queued' ? (task.replan ? 'The new plan keeps the approved scope. Queued for work.' : task.auto_plan ? 'Planned and queued without waiting for your approval, as you asked.' : 'Small plan queued for work.')  : retryTests && action === 'more-budget' ? 'Gave the Tests gate 45 more minutes and queued another try.' : copy[action]);
  const eventText = reuseWaiverResult ? 'Saved your waiver and queued the remaining checks.'
    : closeReport && !checkBeforeStopping ? copy['stop-here'] : text;
  return { ok: true, task: updated, event: { t: now, type: eventType, text: eventText, data: { action, from: task.state, to: state, ...(reuseWaiverResult ? { waiver_recheck: true } : {}), ...(action === 'stuck' && task.landing?.failed_check && reason.startsWith(landingCheckStop) ? { gate: task.landing.failed_check.gate, failure: task.landing.failed_check.failure } : {}), ...(action === 'choose' && task.decision?.gate && note?.startsWith('Try again with a different approach') ? { review_approach: true } : {}), ...(note?.trim() ? { note: note.trim() } : {}) } } };
}

/** Identifies the last saved state change, independent of worker checkpoint/activity writes. */
export function transitionStamp(events: TaskEvent[]): string {
  for (let i = events.length - 1; i >= 0; i--) if (typeof events[i].data.to === 'string') return `${events[i].t}:${i}`;
  return 'created';
}
