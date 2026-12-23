import { landingFixFirst } from './build-hold.ts';
import type { ForemanStore, Task } from '../core/index.ts';
import { declaredNeeds, shadowJobNeeds, type Job } from './job-needs.ts';
import { isLandingLimitWait, landingLimitHolds } from './landing-limit.ts';
import { landingKey } from './landing.ts';
import { join } from 'node:path';
import { schedulerWaitMessage } from './machine-jobs.ts';
import { registerJob } from './scheduler-admission.ts';

const tasks = new WeakMap<ForemanStore, Map<string, ReturnType<typeof shadowJobNeeds>>>();
const waits = new WeakMap<ForemanStore, Map<string, string>>();
export function taskShadow(store: ForemanStore, task: Task, action: 'wait' | 'start' | 'finish' | 'withdraw', reason: string) {
  if (!tasks.has(store)) tasks.set(store, new Map());
  const jobs = tasks.get(store)!;
  let job = jobs.get(task.id);
  if (!job && (action === 'wait' || action === 'start')) {
    const needs = taskJob(task);
    job = shadowJobNeeds({ store, ...needs }, 'Task ' + task.id, { front: task.rank === 0, pressure: needs.kind === 'merge' ? undefined : 'critical-only' });
    jobs.set(task.id, job);
  }
  job?.(action, reason);
  const reasons = waits.get(store) ?? new Map<string, string>();
  waits.set(store, reasons);
  const next = action === 'wait' ? schedulerWaitMessage(reason) : undefined;
  if (reasons.get(task.id) !== next) {
    if (next) reasons.set(task.id, next);
    else reasons.delete(task.id);
    store.changes.emit('change', { path: join(store.root, 'projects', task.project, 'tasks'), taskId: task.id, project: task.project });
  }
  if (action === 'finish' || action === 'withdraw') { jobs.delete(task.id); finishTaskStart(store, task.id); }
  return job;
}

export function pruneShadowTasks(store: ForemanStore, eligible: Set<string>, otherHolds: Set<string>, active: ReadonlyMap<string, unknown>) {
  const jobs = tasks.get(store);
  for (const [id, job] of jobs ?? []) {
    if (eligible.has(id) || otherHolds.has(id) || active.has(id)) continue;
    job('withdraw', 'The task is no longer waiting for admission.');
    jobs!.delete(id);
    waits.get(store)?.delete(id);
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
    const needs = observed.needs();
    entry = registerJob(store, observed.id, label, job, { ...needs, rank: job.rank ?? needs.rank });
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
  return { project: task.project, kind, rank: landingFixFirst(task) ? 0 : undefined, resource: kind === 'merge' ? landingKey(task) : task.branch };
}

export function taskStartOrder(tasks: Task[]) {
  return [...tasks].reverse().sort((a, b) => declaredNeeds(taskJob(a)).rank - declaredNeeds(taskJob(b)).rank
    || Date.parse(a.landing_queued_at ?? a.created) - Date.parse(b.landing_queued_at ?? b.created));
}

export async function admitTaskStarts(store: ForemanStore, candidates: Task[], launch: (task: Task) => Promise<void>) {
  const held = await landingLimitHolds(store, candidates);
  const previous = waits.get(store);
  for (const id of held.keys()) finishTaskStart(store, id);
  const entries = candidates.flatMap(task => {
    const line = held.get(task.id);
    if (line) {
      taskShadow(store, task, 'wait', line);
      return [];
    }
    if (isLandingLimitWait(previous?.get(task.id))) taskShadow(store, task, 'wait', 'Waiting for available resources.');
    return [{ task, admission: taskStart(store, task) }];
  });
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

export function releaseBlocksNewWork(store: ForemanStore, releasing?: () => unknown) {
  return async () => false;
}
