import { join } from 'node:path';
import { featureWaiters } from './features.ts';
import { withLock } from './files.ts';
import type { ForemanStore } from './store.ts';
import { ForemanError, type Task } from './types.ts';

function canChangeWaits(task: Task) {
  return ['inbox', 'queued', 'plan-ready'].includes(task.state);
}

async function pair(store: ForemanStore, task: Task, other: Task, all: Task[]) {
  const after = task.after!.filter(id => id !== other.id);
  const remaining = { ...task, after };
  const swap = ['inbox', 'queued'].includes(other.state) && !other.needs_you && !other.started_at && (other.after?.length ?? 0) < 10 &&
    !all.some(b => b.kind === 'batch' && !['done', 'cancelled'].includes(b.state) && b.batch?.items.includes(other.id)) &&
    !(await store.readEvents(other.id)).some(e => e.data.to === 'running' || e.type === 'run-started') &&
    (!after.length || !featureWaiters(other.id, all.map(t => t.id === task.id ? remaining : t)).has(remaining));
  const hint = swap ? `${other.title} will then wait for this one.` :
    `${other.title} stays where it is. If both change the same files, the later one may need a merge.`;
  return { after, swap, hint };
}

export async function taskWaits(store: ForemanStore, task: Task) {
  if (!task.after?.length || !canChangeWaits(task)) return [];
  const all = await store.listTaskRecordsForDisplay();
  return Promise.all(all.filter(t => task.after!.includes(t.id)).map(async other => {
    const { id, title, state, backlog, kind } = other;
    return { id, title, state, backlog, kind, hint: (await pair(store, task, other, all)).hint };
  }));
}

export function doFirst(store: ForemanStore, id: string, dependency: unknown) {
  return withLock(join(store.root, 'task-ids'), async () => {
    const stale = new ForemanError('This task no longer has that wait. Refresh the page.', 409);
    if (typeof dependency !== 'string' || dependency === id || !(await store.getTask(id)).after?.includes(dependency)) throw stale;
    const waiters = new Map<Task, Task>();
    let message = '';
    const task = await store.updateTask(id, async current => {
      if (!current.after?.includes(dependency)) throw stale;
      if (!canChangeWaits(current)) throw new ForemanError('This task has already started. Refresh the page.', 409);
      const other = await store.getTask(dependency);
      const { after, swap } = await pair(store, current, other, await store.listTaskRecordsForDisplay());
      if (swap) waiters.set(other, { ...other, after: [...new Set([...(other.after ?? []), id])], after_hint: undefined,
        state: other.kind === 'research' && other.state === 'inbox' ? 'queued' : other.state });
      message = swap ? `${other.title} now waits for this one.` : `This task no longer waits for ${other.title}, which stays where it is.`;
      return { ...current, after: after.length ? after : undefined, after_hint: undefined };
    }, { locks: [dependency], waiters });
    const text = `Do this one first: ${id} no longer waits for ${dependency}.` + (waiters.size ? ` ${dependency} now waits for ${id}.` : '');
    for (const key of [id, dependency]) await store.appendEvent(key, { t: task.updated, type: 'edited', text, data: {} });
    return { task, message };
  });
}
