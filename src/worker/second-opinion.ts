import type { Budget, ModelRule, ResearchReport, Task } from '../core/types.ts';
import { InvalidResearchReport, researchReport } from '../core/validation.ts';
import type { ProviderAvailability } from './providers.ts';

const question = 'Check the first Deep review against the code.';
// Owner follow-ups are trimmed before storage. Reserve this form for the automatic pass.
export const SECOND_OPINION_QUESTION = question + '\n';

export async function researchWithRetry(run: () => Promise<unknown>) {
  const result = await run();
  try { return researchReport(result); }
  catch (error) { if (!(error instanceof InvalidResearchReport)) throw error; }
  return researchReport(await run());
}

export function researchRule(task: Task) {
  return task.research?.follow_up === SECOND_OPINION_QUESTION ? task.second_opinion ?? task.deep_review : task.deep_review;
}

export function pairedResearch(task: Task) {
  return Boolean(task.second_opinion && (!task.research?.report || task.research.follow_up === SECOND_OPINION_QUESTION));
}

export function pairedResearchChoice(rule: ModelRule, provider: ProviderAvailability) {
  return provider.problem ? { none: true as const, why: provider.why } : { use: rule };
}

export function researchPatch(task: Task, report: ResearchReport, note: string, content: string, allowance?: Budget): Task {
  const extra = task.second_opinion && !task.research?.report ? allowance : undefined;
  const budget = extra ? { minutes: task.budget.minutes + extra.minutes, tokens: task.budget.tokens + extra.tokens } : task.budget;
  return { ...task, budget, result: content, research: { ...task.research, report, note, follow_up: extra ? SECOND_OPINION_QUESTION : undefined, seen: false } };
}

export function researchFollowUpBase(task: Task, existing?: string) {
  if (!task.second_opinion || task.research?.follow_up !== SECOND_OPINION_QUESTION) return existing;
  // If the note was written before the task checkpoint, replace the uncheckpointed append.
  return (existing ?? task.result).split(`\n## Follow-up: ${question} (`, 1)[0];
}

export function secondOpinionPrompt(task: Task) {
  if (!task.second_opinion || task.research?.follow_up !== SECOND_OPINION_QUESTION) return '';
  return '\nCheck every finding and proposal in the previous report against the code. Add a verdicts array with one {item, verdict, reason} per finding and proposal. '
    + 'Use Confirmed, Wrong or Unproven and give the evidence or explain what could not be verified. List missed issues in findings. '
    + 'Put proposals in final fix order and include the findings they address so each proposal can reference one.';
}
