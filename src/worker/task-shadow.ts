import type { ForemanStore, Task } from '../core/index.ts';
import { landingKey } from './landing.ts';
import { shadowJobNeeds } from './job-needs.ts';

const tasks = new WeakMap<ForemanStore, Map<string, ReturnType<typeof shadowJobNeeds>>>();
export function taskShadow(store: ForemanStore, task: Task, action: 'wait' | 'start' | 'finish' | 'withdraw', reason: string) {
  if (!tasks.has(store)) tasks.set(store, new Map());
  const jobs = tasks.get(store)!;
  let job = jobs.get(task.id);
  if (!job && store.schedulerShadowEnabled && (action === 'wait' || action === 'start')) {
    const kind = task.state === 'landing' ? 'merge' : task.state === 'checking' ? 'review'
      : task.state === 'planning' || task.state === 'inbox' && task.lane !== 'fast' ? 'plan' : 'code';
    job = shadowJobNeeds({ store, project: task.project, kind, resource: kind === 'merge' ? landingKey(task) : task.branch }, 'Task ' + task.id, { front: task.rank === 0 });
    jobs.set(task.id, job);
  }
  job?.(action, reason);
  if (action === 'finish' || action === 'withdraw') jobs.delete(task.id);
}

export function pruneShadowTasks(store: ForemanStore, eligible: Set<string>, otherHolds: Set<string>, active: ReadonlyMap<string, unknown>) {
  const jobs = tasks.get(store);
  for (const [id, job] of jobs ?? []) {
    if (eligible.has(id) || otherHolds.has(id) || active.has(id)) continue;
    job('withdraw', 'The task is no longer waiting for admission.');
    jobs!.delete(id);
  }
}
