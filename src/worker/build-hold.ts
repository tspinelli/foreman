import type { ForemanStore, Task } from '../core/index.ts';
import { isCodeTask } from '../core/decision.ts';
import { sharedFiles } from '../core/hot-files.ts';
import { dependencyState } from '../core/suggested-tasks.ts';
import { landedDependencies } from './check-base.ts';
import { landingKey, sharedFileCanHold } from './landing.ts';
import { needsFreshBase, staleNamedFiles } from './plan-freshness.ts';

export function landingFixFirst(task: Task) {
  return task.state === 'queued' && Boolean(task.worker?.landing_fix);
}

function waitsFor(repair: Task, id: string, tasks: Task[]) {
  const pending = [...(repair.after ?? [])], seen = new Set<string>();
  for (const prerequisite of pending) {
    if (prerequisite === id) return true;
    if (seen.has(prerequisite)) continue;
    seen.add(prerequisite);
    pending.push(...(tasks.find(task => task.id === prerequisite)?.after ?? []));
  }
  return false;
}

export function releaseHold(task: Task, releasing?: () => unknown) {
  if (task.state === 'landing' && releasing?.()) return 'Waiting for all releases and shared files to finish.';
}

export async function buildHold(store: ForemanStore, task: Task, tasks: Task[], earlier: Task[], active: ReadonlyMap<string, unknown>, wake: () => void, releasing?: () => unknown) {
  const hold = releaseHold(task, releasing);
  if (hold) return hold;
  const project = await store.getProject(task.project);
  const repair = landingFixFirst(task);
  const started = Date.parse(task.started_at ?? task.created);
  const newer = (other: Task) => Date.parse(other.started_at ?? other.created) > started;
  const previous = task.overlap && tasks.find(other => other.id === task.overlap?.task);
  if (task.state === 'queued' && previous && !(repair && newer(previous)) && !task.overlap_ok &&
      task.overlap?.files.some(file => sharedFileCanHold(project, file)) && dependencyState(previous) === 'done' && task.worktree && task.base) {
    const landed = await landedDependencies(store, project, task, [previous], wake);
    if (!landed.length) return `Waiting for ${previous.id} to reach the base branch.`;
    await store.updateTask(task.id, current => current.overlap?.task === previous.id ? {
      ...current, overlap: undefined,
      pending_base_dependencies: [...new Set([...(current.pending_base_dependencies ?? []), previous.id])],
    } : current);
    wake();
    return `Preparing to update the task copy with ${previous.id}.`;
  }
  if (task.state === 'queued' && !task.backlog && isCodeTask(task) && (task.files?.length || task.change_report?.file_reasons.length)) {
    if (!repair && needsFreshBase(task)) {
      const reason = await staleNamedFiles(store, project, task, wake);
      if (reason) return reason;
    }
    if (!task.overlap_ok) {
      const blockers = tasks.filter(other => ['running', 'checking', 'landing'].includes(other.state) || other.state === 'queued' && (active.has(other.id) || !repair && landingFixFirst(other)));
      blockers.push(...earlier.filter(other => other.state === 'queued'));
      blockers.sort((a, b) => Number(b.id === previous?.id) - Number(a.id === previous?.id)
        || Date.parse(a.created) - Date.parse(b.created) || a.id.localeCompare(b.id));
      for (const other of blockers) {
        if (other.id === task.id || !isCodeTask(other) || landingKey(other) !== landingKey(task)) continue;
        if (repair && !other.worker?.landing_fix && newer(other)) continue;
        const files = sharedFiles(task, other).filter(file => sharedFileCanHold(project, file));
        if (!files.length) continue;
        if (landingFixFirst(other) && waitsFor(other, task.id, tasks)) continue;
        const saved = task.overlap;
        const unchanged = saved?.task === other.id && saved.files.length === files.length && files.every(file => saved.files.includes(file));
        const reason = `Waiting for ${other.id}: both change ${(unchanged ? saved.files : files).join(', ')}.`;
        if (!unchanged) {
          const t = new Date().toISOString();
          const updated = await store.updateTask(task.id, current => current.state === 'queued' && !current.backlog && !current.overlap_ok
            ? { ...current, overlap: { task: other.id, files, since: t } } : current);
          if (updated.overlap?.since !== t) return;
          await store.appendEvent(task.id, { t, type: 'overlap-wait', text: reason, data: { task: other.id, files } });
        }
        return reason;
      }
    }
  }
  if (task.overlap && task.state !== 'checking') {
    await store.updateTask(task.id, current => ({ ...current, overlap: undefined }));
    await store.appendEvent(task.id, { t: new Date().toISOString(), type: 'overlap-clear', text: 'The shared files no longer require a wait.', data: {} });
  }
}
