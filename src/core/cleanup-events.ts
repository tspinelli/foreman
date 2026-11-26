import { jsonLines } from './files.ts';
import type { TaskEvent } from './types.ts';

export function isRepeatedCleanupEvent(history: string, event: TaskEvent): boolean {
  if (event.type !== 'cleanup-failed') return false;
  const previous = jsonLines<TaskEvent>(history).findLast(entry => entry.type === 'cleanup-failed' || entry.type === 'worktree-removed');
  return previous?.type === 'cleanup-failed' && previous.text === event.text;
}
