import type { ForemanStore, Settings, Task } from '../core/index.ts';
import { landingKey } from './landing.ts';
import { declaredNeeds, shadowJobNeeds, type Job } from './job-needs.ts';

import { registerJob } from './scheduler-admission.ts';

const tasks = new WeakMap<ForemanStore, Map<string, ReturnType<typeof shadowJobNeeds>>>();
export function taskShadow(store: ForemanStore, task: Task, action: 'wait' | 'start' | 'finish' | 'withdraw', reason: string) {
  if (!tasks.has(store)) tasks.set(store, new Map());
  const jobs = tasks.get(store)!;
  let job = jobs.get(task.id);
  if (!job && (action === 'wait' || action === 'start')) {
    job = shadowJobNeeds({ store, ...taskJob(task) }, 'Task ' + task.id, { front: task.rank === 0 });
    jobs.set(task.id, job);
  }
  job?.(action, reason);
  if (action === 'finish' || action === 'withdraw') { jobs.delete(task.id); finishTaskStart(store, task.id); }
  return job;
}

export function pruneShadowTasks(store: ForemanStore, eligible: Set<string>, otherHolds: Set<string>, active: ReadonlyMap<string, unknown>) {
  const jobs = tasks.get(store);
  for (const [id, job] of jobs ?? []) {
    if (eligible.has(id) || otherHolds.has(id) || active.has(id)) continue;
    job('withdraw', 'The task is no longer waiting for admission.');
    jobs!.delete(id);
  }
  for (const id of admissions.get(store)?.keys() ?? []) {
    if (!eligible.has(id) && !active.has(id)) finishTaskStart(store, id);
  }
}

const admissions = new WeakMap<ForemanStore, Map<string, ReturnType<typeof registerJob>>>();
export function taskStart(store: ForemanStore, task: Task) {
  const entries = admissions.get(store) ?? new Map<string, ReturnType<typeof registerJob>>();
  admissions.set(store, entries);
  let entry = entries.get(task.id);
  if (!entry) {
    const label = 'Task ' + task.id;
    const job = { store, ...taskJob(task) };
    const observed = tasks.get(store)?.get(task.id) ?? taskShadow(store, task, 'wait', 'Waiting for available resources.')!;
    entry = registerJob(store, observed.id, label, job, observed.needs());
    entries.set(task.id, entry);
  }
  return entry;
}

export function finishTaskStart(store: ForemanStore, id: string) {
  const entries = admissions.get(store);
  entries?.get(id)?.finish();
  entries?.delete(id);
}

function taskJob(task: Task): Omit<Job, 'store'> {
  const kind = task.state === 'landing' ? 'merge' : task.state === 'checking' ? 'review'
    : task.state === 'planning' || task.state === 'inbox' && task.lane !== 'fast' ? 'plan' : 'code';
  return { project: task.project, kind, resource: kind === 'merge' ? landingKey(task) : task.branch };
}

export function taskStartOrder(settings: Settings, tasks: Task[]) {
  return [...tasks].reverse().sort(settings.scheduler !== 'new'
    ? (a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity)
    : (a, b) => declaredNeeds(taskJob(a)).rank - declaredNeeds(taskJob(b)).rank
      || Date.parse(a.landing_queued_at ?? a.created) - Date.parse(b.landing_queued_at ?? b.created));
}

export async function admitTaskStarts(store: ForemanStore, candidates: Task[], launch: (task: Task) => Promise<void>) {
  const entries = candidates.map(task => ({ task, admission: taskStart(store, task) }));
  await Promise.all(entries.map(({ admission }) => admission.measure()));
  for (const { task, admission } of entries) {
    if (await admission.poll() !== 'new') return;
    if (!admission.claim()) { taskShadow(store, task, 'wait', admission.reason()); continue; }
    try { await launch(task); }
    catch (error) { finishTaskStart(store, task.id); throw error; }
  }
}

export function runTaskStart<T>(store: ForemanStore, task: Task, work: () => T) {
  const admission = taskStart(store, task);
  admission.start();
  return admission.run(work);
}

export function watchLegacyTaskWait(store: ForemanStore, task: Task, reason: string) {
  taskShadow(store, task, 'wait', reason);
  const admission = taskStart(store, task);
  admission.wait(reason);
  return admission.poll();
}

export function releaseBlocksNewWork(store: ForemanStore, releasing?: () => unknown) {
  return async () => (await store.readSettings()).scheduler !== 'new' && Boolean(releasing?.());
}
