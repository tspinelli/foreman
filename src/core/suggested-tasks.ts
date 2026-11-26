import type { Task } from './types.ts';

export function dependencyState(task: Task, dependency: Task | undefined): Task['state'] | 'awaiting-landing' | undefined {
  if (task.suggested_from?.position && dependency?.state === 'done' && (dependency.unlanded || dependency.undone)) return 'awaiting-landing';
  return dependency?.state;
}
