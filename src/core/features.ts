import { json, textFile } from './files.ts';
import type { ForemanStore } from './store.ts';
import type { Task } from './types.ts';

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
    (!task.feature || finished.has(task.feature) && task.landed_commit))
    .map(task => task.feature ? { ...task, landed_commit: finished.get(task.feature) } : task);
}
