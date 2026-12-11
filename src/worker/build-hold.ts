import type { ForemanStore, Task } from '../core/index.ts';
import { isCodeTask } from '../core/decision.ts';
import { sharedFiles } from '../core/hot-files.ts';
import { landingKey } from './landing.ts';
import { needsFreshBase, staleNamedFiles } from './plan-freshness.ts';

export async function buildHold(store: ForemanStore, task: Task, tasks: Task[], earlier: Task[], active: ReadonlyMap<string, unknown>, wake: () => void) {
  if (task.state === 'queued' && !task.backlog && isCodeTask(task) && (task.files?.length || task.change_report?.file_reasons.length)) {
    if (needsFreshBase(task)) {
      const reason = await staleNamedFiles(store, await store.getProject(task.project), task, wake);
      if (reason) return reason;
    }
    if (!task.overlap_ok) {
      const blockers = tasks.filter(other => ['running', 'checking', 'landing'].includes(other.state) || other.state === 'queued' && active.has(other.id));
      for (const other of blockers.concat(earlier.filter(other => other.state === 'queued'))) {
        if (other.id === task.id || !isCodeTask(other) || landingKey(other) !== landingKey(task)) continue;
        const files = sharedFiles(task, other);
        if (!files.length) continue;
        const reason = `Waiting for ${other.id}: both change ${files.join(', ')}.`;
        if (task.overlap?.task !== other.id || JSON.stringify(task.overlap.files) !== JSON.stringify(files)) {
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
  if (task.overlap) {
    await store.updateTask(task.id, current => ({ ...current, overlap: undefined }));
    await store.appendEvent(task.id, { t: new Date().toISOString(), type: 'overlap-clear', text: 'The shared files no longer require a wait.', data: {} });
  }
}
