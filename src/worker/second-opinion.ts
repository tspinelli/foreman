import { join } from 'node:path';
import { ForemanError, type ForemanStore, type Project } from '../core/index.ts';
import { frontMatter, withLock } from '../core/files.ts';
import { withGoodToKnow } from '../core/owner-checks.ts';
import type { Budget, ModelRule, ResearchReport, Task } from '../core/types.ts';
import { InvalidResearchReport, researchReport } from '../core/validation.ts';
import type { ProviderAvailability } from './providers.ts';
import { renderResearch } from '../core/research.ts';
import { deepReviewBudget } from './config.ts';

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
    + 'Use Confirmed, Wrong or Unproven and give the evidence or explain what could not be verified. Run a short probe wherever it could turn Unproven into Confirmed or Wrong. List missed issues in findings. '
    + 'Put proposals in final fix order and include the findings they address so each proposal can reference one.';
}

const researchSlug = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'question';

export async function saveReport(store: ForemanStore, project: Project, task: Task, title: string, date: string, rendered: string) {
  return withLock(join(store.root, project.id, 'research-notes'), async () => {
    const base = `research/${date}-${researchSlug(title)}`;
    let name = task.research?.note ?? base + '.md';
    let existing;
    try { existing = await store.readNote(project.id, name); } catch (error) { if (!(error instanceof ForemanError) || error.code !== 'NOT_FOUND') throw error; }
    if (existing && frontMatter(existing.content).header.task !== task.id) name = `${base}-${task.id}.md`;
    const previous = researchFollowUpBase(task, existing?.content);
    const content = previous && task.research?.follow_up ? previous + `\n## Follow-up: ${task.research.follow_up.trimEnd()} (${date})\n` + rendered.replace(/^---\n[\s\S]*?\n---\n/, '') : rendered;
    return store.writeNote(project.id, name, task.kind === 'research' ? withGoodToKnow(task.plan, content) : content);
  });
}

/** Renders and saves a research report, and returns the task change that records it. */
export async function storeResearchReport(store: ForemanStore, project: Project, task: Task, report: ResearchReport) {
  const date = new Date().toISOString().slice(0, 10);
  const runs = await store.readRuns(task.id);
  report.probe_files = [...new Set(runs.flatMap(run => run.probe_files ?? []))];
  const rendered = renderResearch(report, { date, model: runs.at(-1)?.model || `${runs.at(-1)?.agent ?? 'agent'} default`, task: task.id });
  const { file: name, content } = await saveReport(store, project, task, report.question, date, rendered);
  await store.writeAttachment(task.id, { name: 'research-report.md', base64: Buffer.from(content).toString('base64') });
  const allowance = task.second_opinion && !task.research?.report ? deepReviewBudget(await store.readSettings()) : undefined;
  return (t: Task) => researchPatch(t, report, name, content, allowance);
}
