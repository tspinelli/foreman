import { join } from 'node:path';
import type { ForemanStore, Project, Task } from '../core/index.ts';
import { isCodeTask } from '../core/decision.ts';
import { dependencyBase } from './check-base.ts';
import { git } from './git.ts';

const diffs = new WeakMap<ForemanStore, Map<string, { key: string; changed: string[] }>>();
const retry = "Couldn't refresh the base branch to check this plan against newer code. Foreman will try again.";

export function needsFreshBase(task: Task): task is Task & { base: string; files: string[] } {
  return task.state === 'queued' && isCodeTask(task) && !task.started_at && !task.worker?.result && !task.from_branch_copied?.commits &&
    (!task.replan || task.replan.refresh === true) && Boolean(task.plan.trim() && task.base && task.files?.length);
}

// Admission can wait for capacity or an overlapping landing after the pump compared its cached tip.
// Use the build's fetch for the last comparison and fast-forward to exactly that checked commit.
export async function buildStartBase(store: ForemanStore, project: Project, task: Task) {
  if (!needsFreshBase(task)) return;
  const base = dependencyBase(store, project, task, () => {}, 0);
  await base.ready;
  return await staleNamedFiles(store, project, task, () => {}, base) ? false : base.latest;
}

export async function staleNamedFiles(store: ForemanStore, project: Project, task: Task, wake: () => void, base?: ReturnType<typeof dependencyBase>) {
  if (!needsFreshBase(task)) return;
  const { latest, checkedAt } = base ?? dependencyBase(store, project, task, wake, 5 * 60_000);
  if (!latest?.commit) {
    if (checkedAt !== undefined) await store.activity(task.id, retry, true);
    return retry;
  }
  if (task.replan || latest.commit === task.base) return;
  let cache = diffs.get(store);
  if (!cache) diffs.set(store, cache = new Map());
  const paths = project.subdir ? [...new Set(task.files.flatMap(file => [file, join(project.subdir, file)]))] : task.files;
  const key = JSON.stringify([task.base, latest.commit, paths]);
  let diff = cache.get(task.id);
  if (diff?.key !== key) {
    try {
      const names = await git(project.repo, ['--literal-pathspecs', 'diff', '--name-only', '-z', '--end-of-options', task.base, latest.commit, '--', ...paths], AbortSignal.timeout(20000));
      diff = { key, changed: names.split('\0').filter(Boolean) };
      cache.set(task.id, diff);
    } catch {
      await store.activity(task.id, retry, true);
      return retry;
    }
  }
  if (!diff.changed.length) return;
  const last = (await store.readEvents(task.id)).findLast(event => event.type === 'plan-refresh');
  if (last?.data.commit === latest.commit) return;
  let scheduled = false;
  await store.updateTask(task.id, current => {
    if (needsFreshBase(current) && !current.replan && current.base === task.base && current.plan === task.plan && JSON.stringify(current.files) === JSON.stringify(task.files)) {
      scheduled = true;
      current.replan = { outcome: current.outcome, size: current.size, files: current.files, plan: current.plan, refresh: true };
    }
    return current;
  });
  if (!scheduled) return 'The task changed while Foreman was checking its plan.';
  await store.appendEvent(task.id, { t: new Date().toISOString(), type: 'plan-refresh', data: { commit: latest.commit },
    text: `Plan refreshed against newer code: ${diff.changed.join(', ')} changed on ${latest.name} since this plan was written.` });
  return 'Refreshing this plan against newer code.';
}

export function replanChanges(prior: Task['replan'], outcome: Task['outcome'], size: Task['size'], files: string[] | undefined, sameScope: boolean, markdown: string) {
  const changes: string[] = [];
  if (!prior) return changes;
  if (prior.outcome !== outcome) changes.push(`outcome was ${prior.outcome ?? 'unspecified'}, now ${outcome}`);
  if (prior.size !== size) changes.push(`size was ${prior.size}, now ${size}`);
  const before = prior.files ?? [], after = files ?? [];
  if (after.some(file => !before.includes(file)) || !prior.refresh && before.some(file => !after.includes(file))) {
    changes.push(`files were ${before.join(', ') || 'unspecified'}, now ${after.join(', ') || 'unspecified'}`);
  }
  if (!changes.length && !sameScope) changes.push(`could not confirm the same deliverables. Previous plan:\n${prior.plan}\nNew plan:\n${markdown}`);
  return changes;
}

export function refreshNote(task: Task) {
  if (!task.replan?.refresh || !task.replan.same_scope || task.plan_findings?.length || task.after_hint?.length) return;
  const dropped = task.replan.files?.filter(file => !task.files?.includes(file));
  return 'Plan refreshed against newer code. Nothing you approved changed, so the build goes on.' + (dropped?.length ? ' Files dropped: ' + dropped.join(', ') + '.' : '');
}
