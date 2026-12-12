import type { ForemanStore } from '../core/store.ts';
import { ForemanError, type Task } from '../core/types.ts';

export function isSnoozed(task: Task, now = Date.now()) {
  return Boolean(task.snooze && (!task.snooze.until || Date.parse(task.snooze.until) > now));
}

export async function snoozeTask(store: ForemanStore, id: string, input: Record<string, unknown>) {
  const duration = input.for;
  if (typeof duration !== 'string' || !['day', 'week', 'reopen', 'wake'].includes(duration)) throw new ForemanError('Choose how long to snooze this task, or press Wake.');
  const task = await store.updateTask(id, task => {
    if (duration === 'wake') delete task.snooze;
    else {
      if (!task.needs_you) throw new ForemanError('This task is no longer waiting for you. Refresh the board.', 409);
      task.snooze = { state: task.state, reason: task.needs_you_reason };
      if (duration !== 'reopen') task.snooze.until = new Date(Date.now() + (duration === 'day' ? 1 : 7) * 86_400_000).toISOString();
    }
    return task;
  }, undefined, { preserveUpdated: true });
  return { snooze: task.snooze };
}
