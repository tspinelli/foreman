import type { Task } from './types.ts';
import { isLandingLock } from '../worker/lock-merge.ts';

type FileTask = Pick<Task, 'id' | 'project' | 'state' | 'files' | 'change_report'>;

function taskFiles(task: FileTask) {
  return new Set([...(task.files ?? []), ...(task.change_report?.file_reasons ?? []).map(entry => entry.file)]);
}

export function sharedFiles(task: FileTask, other: FileTask) {
  const files = taskFiles(other);
  return [...taskFiles(task)].filter(file => files.has(file) && !isLandingLock(file));
}

export function hotFiles(task: FileTask, tasks: FileTask[]) {
  const hot: Record<string, string[]> = Object.create(null);
  for (const other of tasks) {
    if (other.id === task.id || other.project !== task.project || ['done', 'cancelled'].includes(other.state)) continue;
    for (const file of sharedFiles(task, other)) (hot[file] ??= []).push(other.id);
  }
  return hot;
}
