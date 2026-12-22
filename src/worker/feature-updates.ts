import { isSelfRepo, postNotice, prepareSync } from '../core/task-notices.ts';
import { featuresFor } from '../core/features.ts';
import { withLock } from '../core/files.ts';
import type { ForemanStore, Project, Settings, Task } from '../core/index.ts';
import { worktreeRoot } from './cleanup.ts';
import { baseHead, featureHead, forkPoint, git, resolveBase } from './git.ts';
import { firstLine } from './landing.ts';

// When the base moves, each open feature gets an "Update <feature>" task that merges it in and runs the full checks.
export async function queueFeatureUpdates(store: ForemanStore, tasks: Task[], settings: Settings) {
  const hasFinish = await store.featureFinishes();
  for (const project of await store.listProjects()) {
    const path = await store.path('features', project.id + '.json');
    await withLock(path, async () => {
      const features = (await featuresFor(store, project.id)).filter(feature => feature.state === 'open');
      if (!features.length) return;
      const signal = AbortSignal.timeout(10000);
      const { name } = await resolveBase(project.repo, signal, project.base);
      const base = await featureHead(project.repo, name, signal);
      let baseTime: number | undefined;
      for (const feature of features) {
        const branch = feature.branch;
        const current = tasks.filter(task => task.project === project.id);
        if (hasFinish(project.id, branch) || current.some(task => task.feature_work?.branch === branch &&
            task.feature_work.action === 'sync' && ['landing', 'stuck'].includes(task.state))) continue;
        const tip = await featureHead(project.repo, branch, signal);
        const common = await git(project.repo, ['merge-base', base, tip], signal);
        if (common === base) continue;
        const input = { title: 'Update ' + feature.name, request: 'Merge the latest ' + name + ' into ' + branch + ' and run the full checks.' };
        const sync = { branch, tip, worktrees: worktreeRoot(settings) };
        if (await isSelfRepo(project.repo)) {
          baseTime ??= Number(await git(project.repo, ['show', '-s', '--format=%ct', base], signal)) * 1000;
          await postNotice(store, project.id, input, branch + tip, sync, baseTime, {
            kind: 'feature-update', level: 'needs-you', plain: {
              title: `${feature.name} has new changes to bring in`,
              why: `${name} has changes that the feature branch is missing.`,
              action: 'Start the update',
            },
          });
          continue;
        }
        await store.createTask(project.id, input, task => prepareSync(task, sync));
      }
    }).catch(error => store.changes.emit('warning', 'Could not check feature branches: ' + firstLine(error)));
  }
}

export class FeatureUpdates {
  #nextPoll = 0;

  poll(store: ForemanStore, tasks: Task[], settings: Settings, readTasks = () => store.listTasks(undefined, { scheduler: true })) {
    if (Date.now() >= this.#nextPoll) {
      this.#nextPoll = Date.now() + 5000;
      return queueFeatureUpdates(store, tasks, settings).then(readTasks);
    }
  }

  landed(task: Task, syncing: boolean) {
    if (!task.feature && !syncing) this.#nextPoll = 0;
  }
}

export function waitingForFeatureUpdate(task: Task, tasks: Task[]) {
  return task.feature && !task.worktree && tasks.find(update => update.project === task.project &&
    update.feature_work?.action === 'sync' && update.feature_work.branch === task.feature &&
    ['landing', 'stuck'].includes(update.state));
}

export function taskBase(project: Project, task: Task, signal: AbortSignal) {
  return task.feature ? featureHead(project.repo, task.feature, signal) : baseHead(project.repo, signal, project.base);
}

export function taskForkPoint(project: Project, task: Task, signal: AbortSignal) {
  return forkPoint(task.worktree!, 'HEAD', project.base, signal, task.feature);
}
