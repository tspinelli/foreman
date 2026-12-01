import type { Task } from './types.ts';

export function dependencyState(dependency: Task | undefined): Task['state'] | 'awaiting-landing' | undefined {
  if (dependency?.kind === 'research' && dependency.state === 'ready') return 'done';
  if (dependency?.state === 'done' && (dependency.unlanded || dependency.undone)) return 'awaiting-landing';
  return dependency?.state;
}
