import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { json, textFile, withLock } from './files.ts';
import { featureHead, git, resolveBase } from '../worker/git.ts';
import type { ForemanStore } from './store.ts';
import { ForemanError, type Project, type Task } from './types.ts';

export type Feature = { name: string; branch: string; start: string; created?: string; state: 'creating' | 'open' | 'abandoned' };

export async function featuresFor(store: ForemanStore, project: string) {
  return json<Feature[]>(await textFile(await store.path('features', project + '.json'), '[]'), 'features');
}

export function featureFinish(tasks: Task[], branch: string) {
  return tasks.find(task => task.feature_work?.branch === branch && task.feature_work.action === 'finish' && task.state !== 'cancelled');
}

export function featureMoveProblem(task: Readonly<Task>, stepRunning = false) {
  if (task.state === 'landing' || task.landing || task.landing_queued_at || task.landed_commit || task.state === 'done') {
    return 'This task can only move before landing begins.';
  }
  if (stepRunning || ['planning', 'running', 'checking'].includes(task.state) || task.trying?.running || task.snapshot_update?.state === 'started') {
    return 'Wait for this step to finish before moving the task.';
  }
  if (task.from_branch) return 'Choose a task that does not copy another branch.';
  if (task.feature_work || task.kind === 'batch' || task.state === 'cancelled') return 'This task cannot move between branches.';
}

export function waitingForBase(tasks: Task[]) {
  const finished = new Map(tasks.filter(task => task.feature_work?.action === 'finish' && task.state === 'done' &&
    task.landed_commit && !task.undone && !tasks.some(undo => undo.reverts?.task === task.id && undo.state === 'done'))
    .map(task => [task.feature_work!.branch, task.landed_commit!]));
  return tasks.filter(task => !task.kind && !task.feature_work && task.state === 'done' && !task.build && !task.undone && !task.reverts &&
    task.landed_commit && (!task.feature || finished.has(task.feature)))
    .map(task => task.feature ? { ...task, landed_commit: finished.get(task.feature) } : task);
}

/** Discover each waiter once, keeping the edge that brought it into the move. */
export function featureWaiters(id: string, tasks: Task[]) {
  const seen = new Set([id]), pending = [id], waiters = new Map<Task, string>();
  for (const dependency of pending) {
    for (const task of tasks) {
      if (seen.has(task.id) || !task.after?.includes(dependency)) continue;
      seen.add(task.id);
      pending.push(task.id);
      waiters.set(task, dependency);
    }
  }
  return waiters;
}

function checkFeatureWaiter(task: Task, dependency: string, project: string, feature: string | undefined, inOpenBatch: boolean, checkAfter: () => void) {
  let reason: string | undefined;
  if (task.project !== project) reason = 'belongs to another project';
  else if (inOpenBatch) reason = 'is part of an open batch';
  else if (task.state === 'cancelled') reason = 'was cancelled';
  else if (task.state === 'plan-ready') reason = 'has a plan for its current branch';
  else if (!['inbox', 'queued'].includes(task.state) || task.base || task.branch || task.worktree) reason = 'has already started';
  else if (task.from_branch) reason = 'copies work from another branch';
  else if (featureMoveProblem(task)) reason = 'cannot change branches right now';
  else {
    try { checkAfter(); }
    catch (error) {
      if (!(error instanceof ForemanError)) throw error;
      reason = 'has another wait that would be on a different branch';
    }
  }
  if (reason) throw new ForemanError(
    `${task.id} ${reason}, so it can't follow ${dependency} to ${feature ?? 'the project base'}. ${inOpenBatch ? 'Approve or cancel the batch first. ' : ''}Stop ${task.id} waiting on ${dependency}, then move this task.`,
    409, 'INVALID_INPUT', { task: task.id, waits_on: dependency, after: task.after!.filter(id => id !== dependency) },
  );
}

export async function checkFeatureWaiters(store: ForemanStore, task: Task, feature: string | undefined,
  move: { locks: string[]; waiters: Map<Task, Task> }, checkAfter: (task: Task, projected: Task[]) => void) {
  const records = new Map((await store.listTasks()).map(record => [record.id, record]));
  const locked = new Set(move.locks);
  for (const waiter of await Promise.all(move.locks.map(id => store.getTask(id)))) records.set(waiter.id, waiter);
  records.set(task.id, task);
  const moving = featureWaiters(task.id, [...records.values()]);
  const batchItems = new Set([...records.values()].filter(record => record.project === task.project &&
    record.kind === 'batch' && !['done', 'cancelled'].includes(record.state)).flatMap(batch => batch.batch!.items));
  const projected = [...records.values()].map(record => record === task || moving.has(record) ? { ...record, feature } : record);
  checkAfter(task, projected);
  for (const [waiter, dependency] of moving) {
    checkFeatureWaiter(waiter, dependency, task.project, feature, batchItems.has(waiter.id), () => checkAfter(waiter, projected));
    if (!locked.has(waiter.id)) throw new ForemanError('Starts after changed while moving this task. Choose Move task again.', 409);
    move.waiters.set(waiter, moveToFeature(waiter, feature));
  }
}

export async function saveFeatureMove(store: ForemanStore, task: Task, next: Task, waiters: Map<Task, Task>,
  save: (path: string, task: Task, previous: Task) => Promise<void>) {
  const changes = await Promise.all([...waiters, [task, next] as const].map(async ([before, after]) => ({
    path: await store.taskFile(before.id), before, after: { ...after, updated: next.updated },
  })));
  const written: typeof changes = [];
  try {
    for (const change of changes) {
      await save(change.path, change.after, change.before);
      written.push(change);
    }
  } catch (error) {
    const reverted = await Promise.allSettled(written.map(change => save(change.path, change.before, change.before)));
    const failures = reverted.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    if (failures.length) throw new AggregateError([error, ...failures], 'Could not save or restore the feature move.');
    throw error;
  }
}

export function moveToFeature(task: Task, feature?: string): Task {
  // A worker that just claimed this task must read the new destination.
  const worker = task.worker && ['inbox', 'queued'].includes(task.state) ? { ...task.worker, epoch: randomUUID() } : task.worker;
  return { ...task, worker, feature, after_hint: undefined, overlap: undefined, overlap_ok: undefined };
}

export function withWaiterLocks<T>(root: string, ids: string[], work: () => Promise<T>, index = 0): Promise<T> {
  return index === ids.length ? work() : withLock(join(root, ids[index]), () => withWaiterLocks(root, ids, work, index + 1));
}

export async function checkFeatureMove(store: ForemanStore, task: Task, feature?: string) {
  if ((task.worktree || task.branch || task.base) && !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(task.base ?? '')) {
    throw new ForemanError('Foreman could not find the starting commit for this task.', 409);
  }
  if (task.base) {
    const project = await store.getProject(task.project);
    const signal = AbortSignal.timeout(20000);
    const destination = feature ?? 'the project base';
    let common: string;
    try {
      const tip = feature ? await featureHead(project.repo, feature, signal) : await moveBaseTip(project, signal);
      common = await git(project.repo, ['merge-base', '--all', task.base, tip], signal);
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'git merge-base failed') {
        throw new ForemanError(`Foreman could not check the task's starting commit against ${destination}. Check that the branch is available, then try again.`, 409);
      }
      common = '';
    }
    if (common !== task.base) throw new ForemanError(`The task's starting commit is not in ${destination}. Bring ${destination} up to date first, then move the task.`, 409);
  }
}

async function moveBaseTip(project: Project, signal: AbortSignal): Promise<string> {
  const { repo } = project;
  const { name, commit } = await resolveBase(repo, signal, project.base);
  const remotes = (await git(repo, ['remote'], signal)).split('\n').filter(Boolean);
  const configured = await git(repo, ['config', '--get', `branch.${name}.remote`], signal).catch(() => '');
  const remote = remotes.includes(configured) ? configured : remotes.includes('origin') ? 'origin' : remotes[0];
  if (!remote) return commit;
  if (remote === 'origin') return featureHead(repo, name, signal);
  const tracking = `refs/remotes/${remote}/${name}`;
  await git(repo, ['fetch', '--no-tags', '--no-write-fetch-head', remote, `refs/heads/${name}:${tracking}`], signal);
  return git(repo, ['rev-parse', '--verify', tracking + '^{commit}'], signal);
}
