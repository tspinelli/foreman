import { reviewRounds, formatFindings, suggestSplit } from '../core/review-rounds.ts';
import type { RunReceipt, Task, TaskEvent } from '../core/types.ts';
import { featureMoveProblem } from '../core/features.ts';

// Board and project rows use these fields for status, dependencies and actions.
export function taskSummary(t: Readonly<Task>) {
  const { id, project, title, state, kind, needs_you, declined, created, updated, unlanded } = t;
  const row = { id, project, feature: t.feature, feature_work: t.feature_work?.action, title, state, kind, needs_you, declined, created, updated, unlanded,
    ...(t.deep_review && { deep_review: t.deep_review, budget: t.budget }), ...(t.second_opinion && { second_opinion: t.second_opinion }) };
  if (!needs_you && (state === 'done' || state === 'cancelled')) {
    return { ...row, build: t.build, undone: Boolean(t.undone), reverts: Boolean(t.reverts) };
  }
  const { after, backlog, rank, lane, started_at, overlap, worker, trying, batch } = t;
  const active = {
    ...row, ...(t.stop_advice && { stop_advice: t.stop_advice }), after, backlog, rank, lane, started_at, overlap,
    ...(backlog ? { backlog_ordered: t.backlog_ordered, size: t.size, from_research: t.from_research, jira_key: t.jira_key,
      follow_up: Boolean(t.suggested_from || t.links?.some(link => /^[a-z0-9]+-\d{4}$/.test(link)) || t.title.startsWith('Review follow-up for ')) } : {}),
    can_move_to_feature: !featureMoveProblem(t),
    has_plan: Boolean(t.plan?.trim()), replan: Boolean(t.replan),
    trying: trying && { running: trying.running },
    worker: worker?.pause && { pause: { reason: worker.pause.reason, until: worker.pause.until } },
    batch: batch && { items: batch.items },
  };
  if (!needs_you) return active;
  const { branch, worktree, jira_key, needs_you_reason, questions, plan_stale, plan_problem, research,
    circling_warning, report_finding, decision, gates, outcome, landing, mismatch, merge_review } = t;
  return {
    ...active, snooze: t.snooze, proposal_id: t.proposal_id, branch, worktree, jira_key, needs_you_reason, questions, plan_stale, circling_warning,
    plan_problem: plan_problem && { reason: plan_problem.reason },
    research: research?.note && { note: research.note }, report_finding,
    agent_note: state === 'stuck' && (needs_you_reason === 'The agent finished without changing anything.' || needs_you_reason.startsWith('The plan asked for a report')) ? t.agent_note : undefined,
    decision: decision && { ...(decision.multi ? { multi: true } : {}), gate: decision.gate, headline: decision.headline, report: decision.report, choices: decision.choices.map(({ label, effect }) => ({ label, effect })) },
    gates: gates?.map(({ key, name, status, rounds, detail, tests_result, load_related }) => ({
      key, name, status, rounds,
      ...(state === 'stuck' && { load_related, tests_result: tests_result && { busy: tests_result.busy } }),
      detail: state === 'stuck' && status === 'failed' ? detail?.slice(0, 1600) : detail?.startsWith("The check itself couldn't run:") && detail === needs_you_reason ? detail : undefined,
    })),
    outcome, landing: Boolean(landing), mismatch: mismatch && { project: mismatch.project, handoff: Boolean(mismatch.handoff), data_file: mismatch.data_file },
    worker: state === 'stuck' && worker?.environment ? { ...active.worker, landing_fix: worker.landing_fix, environment: { message: worker.environment.message } } : worker?.landing_fix ? { ...active.worker, landing_fix: { gate: worker.landing_fix.gate } } : active.worker,
    merge_review, secrets: t.secrets?.found && { found: t.secrets.found }, has_result: Boolean(t.result?.trim()),
  };
}

export function reviewView(events: TaskEvent[], runs: RunReceipt[]) {
  return Object.fromEntries(['review', 'security'].map(key => [key, reviewRounds(events, key).map(round => {
    const receipt = round.model === 'Model unrecorded' && runs.findLast(run => run.step === key && run.ended && run.ended <= round.at);
    const display = (f: typeof round.findings[number]) => ({ ...f, line: formatFindings([f]) });
    return { ...round, model: receipt ? receipt.model || receipt.agent + ' default' : round.model,
      split: suggestSplit(round), findings: round.findings.map(display), notes: round.notes.map(display) };
  })]));
}
