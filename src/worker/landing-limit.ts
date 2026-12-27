import { isCodeTask } from '../core/decision.ts';
import type { ForemanStore } from '../core/store.ts';
import type { Task } from '../core/types.ts';

type LandingTask = Pick<Task, 'state' | 'kind' | 'backlog' | 'feature_work'>;

export const onTheWay = (task: LandingTask) =>
  !task.backlog && !task.kind && task.feature_work?.action !== 'try' && ['checking', 'ready', 'landing'].includes(task.state);

export const onTheWayCount = (tasks: readonly LandingTask[]) => tasks.filter(onTheWay).length;

export function isNewBuild(task: Readonly<Task>) {
  return isCodeTask(task) && !task.backlog && (task.state === 'inbox' && task.lane === 'fast' ||
    task.state === 'queued' && Boolean(task.plan.trim()) && !task.replan && !task.started_at && !task.worker?.result && !task.worker?.landing_fix);
}

const waitPrefix = 'Waiting: ';
const waitEnd = 'On a Ready task, choose Accept and land or Ask for changes to free a slot.';
const waitLine = (count: number, limit: number) => `${waitPrefix}${count} ${count === 1 ? 'task is' : 'tasks are'} built and not yet landed, and the limit is ${limit}. ${waitEnd}`;
export const isLandingLimitWait = (reason?: string) => reason?.startsWith(waitPrefix) && (reason.endsWith(waitEnd) || reason.endsWith('on their way to landing'));

async function projectWait(store: Pick<ForemanStore, 'getProject' | 'listTaskSummaries'>, project: string) {
  const limit = (await store.getProject(project)).gates?.landing_limit ?? 0;
  if (limit === 0) return;
  const tasks = await store.listTaskSummaries(project, ({ state, kind, backlog, feature_work }) => ({ state, kind, backlog, feature_work }), { unfinished: true });
  const count = onTheWayCount(tasks);
  if (count >= limit) return waitLine(count, limit);
}

export async function landingLimitHolds(store: Pick<ForemanStore, 'getProject' | 'listTaskSummaries'>, candidates: readonly Task[]) {
  const projects = new Map<string, Promise<string | undefined>>();
  const held = new Map<string, string>();
  await Promise.all(candidates.filter(isNewBuild).map(async task => {
    if (!projects.has(task.project)) projects.set(task.project, projectWait(store, task.project));
    const line = await projects.get(task.project);
    if (line) held.set(task.id, line);
  }));
  return held;
}
