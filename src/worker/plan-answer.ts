import { InvalidSpec } from '../core/standing-spec.ts';
import { isCategory } from '../core/task-kinds.ts';
import type { TaskEvent } from '../core/types.ts';
import { fileList, npmSpec, object, plannedAreas, podfileLockPaths } from '../core/validation.ts';

const invalidFiles = 'The planner returned invalid project-relative files.';

export function planQuestions(items: unknown) {
  const invalid = 'The agent did not return one to four questions.';
  if (!Array.isArray(items) || !items.length || items.length > 4) throw new Error(invalid);
  const reasons: string[] = [];
  const questions = items.map(item => {
    const { question, steps = [], reason = '' }: Record<string, unknown> = object(item) ? item : { question: item };
    if (typeof question !== 'string' || !question.trim() || typeof reason !== 'string' ||
        !Array.isArray(steps) || !steps.every(step => typeof step === 'string' && step.trim())) throw new Error(invalid);
    reasons.push(reason.trim());
    return [...steps.map((step, i) => `${i + 1}. ${step.trim()}`), question.trim()].join('\n');
  });
  return { questions, question_reasons: reasons.some(Boolean) ? reasons : undefined };
}

export function dependencyIds(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 10 && value.every(id => typeof id === 'string' && /^[a-z0-9]+-\d{4}$/.test(id));
}
export function validatePlan(value: any) {
  if (!['small', 'medium', 'large'].includes(value?.size) || !Array.isArray(value.steps) || !value.steps.every((s: string) => ['research', 'plan', 'code', 'check', 'review', 'security'].includes(s)) || typeof value.plan_markdown !== 'string' || typeof value.done_when !== 'string' || !value.done_when.trim()) throw new Error('The agent did not return the required plan JSON.');
  if (value.depends_on !== undefined && !dependencyIds(value.depends_on)) throw new Error('The planner returned invalid task dependencies.');
  if (value.category !== undefined && !isCategory(value.category)) throw new Error('The planner returned an unknown task category.');
  if (value.gates !== undefined && (!Array.isArray(value.gates) || !value.gates.every((key: string) => ['types', 'lint', 'tests', 'review', 'security'].includes(key)))) throw new Error('The planner returned an unknown gate.');
  if (value.lockfiles !== undefined && !podfileLockPaths(value.lockfiles)) throw new Error('The planner returned invalid CocoaPods lockfile paths.');
  if (value.npm !== undefined && !npmSpec(value.npm)) throw new Error('The planner returned invalid npm versions or tarball paths.');
  if (value.options !== undefined && (!Array.isArray(value.options) || !value.options.every((o: any) => object(o) && ['title', 'request'].every(key => typeof o[key] === 'string' && o[key].trim()) && ['small', 'medium', 'large'].includes(o.size) && o.task === undefined))) throw new Error('The planner returned invalid options.');
  if (value.approval_concerns !== undefined && (!Array.isArray(value.approval_concerns) || !value.approval_concerns.every((item: unknown) => typeof item === 'string' && item.trim()))) throw new Error('The planner returned invalid approval concerns.');
  if (value.sensitive_operations !== undefined && (!Array.isArray(value.sensitive_operations) || !value.sensitive_operations.every((item: unknown) => typeof item === 'string' && item.trim()))) throw new Error('The planner returned invalid sensitive operations.');
  if (value.files !== undefined && (!fileList(value.files) || value.files.length > 100)) throw new Error(invalidFiles);
  if (!plannedAreas(value.areas, value.files)) throw new Error('The planner returned invalid file areas.');
  if (!['code', 'decision', 'research', 'staged'].includes(value.outcome)) throw new Error('The planner must choose a task outcome.');
  // "staged" means only: a report and decision first, then code. A planner that splits code work into several steps means a code plan; its steps are already in the plan text.
  if (value.outcome === 'staged' && Array.isArray(value.stages) && value.stages.length && value.stages.every((stage: any) => object(stage) && typeof stage.what === 'string' && stage.what.trim())) {
    if (value.stages.every((stage: any) => stage.outcome === 'code')) { value.outcome = 'code'; delete value.stages; }
    else if (value.stages.length > 2 && value.stages[0].outcome === 'decision' && value.stages.slice(1).every((stage: any) => stage.outcome === 'code')) value.stages = [value.stages[0], { outcome: 'code', what: value.stages.slice(1).map((stage: any) => stage.what.trim()).join('\n') }];
  }
  if (value.outcome === 'staged' && !(Array.isArray(value.stages) && value.stages.length === 2 && value.stages.every((stage: any, i: number) => object(stage) && stage.outcome === (i ? 'code' : 'decision') && typeof stage.what === 'string' && stage.what.trim()))) throw new Error('The planner returned invalid stages.');
}

export function planSentBack(events: TaskEvent[]): boolean {
  for (let i = events.length - 1; i >= 0; i--) {
    const { type, data } = events[i];
    if (data.action === 'plan-ready' || type === 'plan-ready' || type === 'approved') return false;
    if (data.action === 'change-plan' || type === 'plan-started' && data.from === 'plan-ready') return true;
  }
  return false;
}

const retryableAnswers = [
  'The agent finished without the structured answer Foreman asked for.',
  'The planner returned invalid file areas.',
  invalidFiles,
];

export class InvalidPlanningAnswer extends Error {}

export function planWithRetry(run: (extra: string) => Promise<any>, recordRetry: (reason: string) => Promise<void>,
  validate: (value: any) => void | Promise<void> = validatePlan) {
  const retry = planningRetry(recordRetry);
  return (extra: string, attempt = run, correction = false) => {
    const answer = async (prompt: string) => {
      const value = await attempt(prompt);
      if (value?.questions === undefined && value?.wrong_project === undefined) {
        try { await validate(value); }
        catch (error) {
          if (correction && error instanceof Error) throw new InvalidPlanningAnswer(error.message);
          throw error;
        }
      }
      return value;
    };
    return correction ? answer(extra) : retry(extra, answer);
  };
}

export function specPlanningRetry(recordRetry: (reason: string) => Promise<void>) {
  return async <T>(extra: string, run: (prompt: string, correction: boolean) => Promise<any>, apply: (value: any, omit: boolean) => Promise<T>) => {
    const value = await run(extra, false);
    try { return await apply(value, false); }
    catch (error) {
      if (!(error instanceof InvalidSpec)) throw error;
      await recordRetry(error.message);
      const correction = 'Correct the standing spec lines in this same answer. Keep the rest of the plan and return the complete JSON. ' +
        error.message + '\nPrevious answer:\n' + JSON.stringify(value);
      let revised;
      try { revised = await run([extra, correction].filter(Boolean).join('\n\n'), true); }
      catch (retryError) {
        if (!(retryError instanceof InvalidPlanningAnswer) &&
            (!(retryError instanceof Error) || !retryableAnswers.includes(retryError.message))) throw retryError;
        return apply(value, true);
      }
      return apply(revised?.questions !== undefined || revised?.wrong_project !== undefined ? value : revised, true);
    }
  };
}

export function planningRetry(recordRetry: (reason: string) => Promise<void>) {
  let retried = false;
  return async <T>(extra: string, answer: (prompt: string) => Promise<T>) => {
    try { return await answer(extra); }
    catch (error) {
      if (retried || !(error instanceof Error) || !retryableAnswers.includes(error.message)) throw error;
      retried = true;
      await recordRetry(error.message);
      const guidance = error.message === invalidFiles
        ? ' List up to 100 individual files relative to the project root. Use forward slashes and omit directory entries, leading or trailing slashes, and . or .. path segments. Use the same file paths as keys in areas.'
        : '';
      return answer([extra, 'Foreman rejected the previous planning answer. ' + error.message + ' Return a corrected structured answer.' + guidance].filter(Boolean).join('\n\n'));
    }
  };
}
