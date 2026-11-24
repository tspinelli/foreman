import { join } from 'node:path';
import { featuresFor, featureFinish } from '../core/features.ts';
import { withLock } from '../core/files.ts';
import type { ForemanStore, Settings, Task } from '../core/index.ts';
import { worktreeRoot } from './cleanup.ts';
import { featureHead, git, resolveBase } from './git.ts';
import { firstLine } from './landing.ts';

// When the base moves, each open feature gets an "Update <feature>" task that merges it in and runs the full checks.
export async function queueFeatureUpdates(store: ForemanStore, tasks: Task[], settings: Settings) {
  for (const project of await store.listProjects()) {
    const path = await store.path('features', project.id + '.json');
    await withLock(path, async () => {
      const features = (await featuresFor(store, project.id)).filter(feature => feature.state === 'open');
      if (!features.length) return;
      const signal = AbortSignal.timeout(10000);
      const { name } = await resolveBase(project.repo, signal, project.base);
      const base = await featureHead(project.repo, name, signal);
      for (const feature of features) {
        const branch = feature.branch;
        const current = tasks.filter(task => task.project === project.id);
        if (featureFinish(current, branch) || current.some(task => task.feature_work?.branch === branch &&
            task.feature_work.action === 'sync' && ['landing', 'stuck'].includes(task.state))) continue;
        const tip = await featureHead(project.repo, branch, signal);
        const common = await git(project.repo, ['merge-base', base, tip], signal);
        if (common === base) continue;
        await store.createTask(project.id, { title: 'Update ' + feature.name, request: 'Merge the latest ' + name + ' into ' + branch + ' and run the full checks.' },
          task => ({ ...task, state: 'landing', base: tip, branch: 'foreman/' + task.id,
            worktree: join(worktreeRoot(settings), project.id, task.id),
            landing: { checks_pending: true }, feature_work: { branch, action: 'sync', tip } }));
      }
    }).catch(error => store.changes.emit('warning', 'Could not check feature branches: ' + firstLine(error)));
  }
}
