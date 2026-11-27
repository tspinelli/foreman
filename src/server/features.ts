import { join } from 'node:path';
import { atomicWrite, withLock } from '../core/files.ts';
import type { ForemanStore } from '../core/store.ts';
import { ForemanError, type Project } from '../core/types.ts';
import { featuresFor, featureFinish, type Feature } from '../core/features.ts';
import { featureHead, git, resolveBase, ensureWorktree } from '../worker/git.ts';
import { worktreeRoot } from '../worker/cleanup.ts';

async function featureFile(store: ForemanStore, project: Project) {
  return store.path('features', project.id + '.json');
}

export async function listFeatures(store: ForemanStore, project: Project) {
  const features = await featuresFor(store, project.id);
  if (!features.length) return [];
  const tasks = await store.listTasks(project.id);
  const signal = AbortSignal.timeout(5000);
  const base = await resolveBase(project.repo, signal, project.base).catch(() => undefined);
  return Promise.all(features.map(async feature => {
    const { name, branch, state } = feature;
    const finish = featureFinish(tasks, branch);
    const sync = tasks.find(task => task.feature_work?.action === 'sync' && task.feature_work.branch === branch && ['landing', 'stuck'].includes(task.state));
    const operation = finish ?? sync;
    const row = operation ? { name, branch, task: operation.id, status: operation.state, reason: operation.needs_you_reason,
      state: finish ? finish.undone ? 'undone' : finish.state === 'done' ? 'finished' : 'finishing' : 'updating'
    } : { name, branch, state };
    if (!base || state !== 'open') return row;
    const range = `refs/remotes/origin/${base.name}...refs/remotes/origin/${branch}`;
    const counts = await git(project.repo, ['rev-list', '--left-right', '--count', range], signal).catch(() => '');
    if (!counts) return row;
    const [behind, ahead] = counts.split(/\s+/).map(Number);
    return { ...row, ahead, behind };
  }));
}

export async function createFeature(store: ForemanStore, project: Project, input: unknown) {
  const name = typeof input === 'string' ? input.trim() : '';
  const slug = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').slice(0, 70).replace(/^-|-$/g, '');
  if (!slug || name.length > 100 || /[\x00-\x1f\x7f]/.test(name)) throw new ForemanError('Enter a feature name up to 100 characters that includes a letter A–Z or a number.');
  const branch = 'feature/' + slug;
  const ref = 'refs/heads/' + branch;
  const path = await featureFile(store, project);
  return withLock(path, async () => {
    const features = await featuresFor(store, project.id);
    const save = () => atomicWrite(path, JSON.stringify(features, null, 2) + '\n');
    const signal = AbortSignal.timeout(60_000);
    let feature = features.find(item => item.branch === branch);
    if (feature && (feature.state !== 'creating' || feature.name !== name)) throw new ForemanError('A feature already uses this branch name. Choose a different name.', 409);
    try {
      const remote = await git(project.repo, ['ls-remote', '--refs', 'origin', ref], signal);
      if (remote && (!feature || remote !== `${feature.start}\t${ref}`)) throw new ForemanError('This branch already exists on the remote. Choose a different name.', 409);
      if (!feature) {
        const base = await resolveBase(project.repo, signal, project.base);
        const tracking = 'refs/remotes/origin/' + base.name;
        await git(project.repo, ['fetch', '--no-tags', 'origin', `refs/heads/${base.name}:${tracking}`], signal);
        const start = await git(project.repo, ['rev-parse', '--verify', tracking + '^{commit}'], signal);
        feature = { name, branch, start, state: 'creating' };
        features.push(feature);
        await save();
      }
      if (!remote) await git(project.repo, ['-c', 'push.followTags=false', 'push', '--porcelain', 'origin', `${feature.start}:${ref}`], signal);
      feature.state = 'open';
      await save();
      return { name, branch, state: feature.state };
    } catch (error) {
      if (error instanceof ForemanError) throw error;
      throw new ForemanError('Foreman could not create the branch on origin. Check that the base exists on origin and Git can push there, then submit the same feature name to retry.', 409);
    }
  });
}

export async function featureAction(store: ForemanStore, project: Project, branch: string, action: 'finish' | 'abandon' | 'try') {
  const path = await featureFile(store, project);
  return withLock(path, async () => {
    const features = await featuresFor(store, project.id);
    const feature = features.find(item => item.branch === branch);
    if (feature?.state !== 'open' && !(action === 'abandon' && feature?.state === 'abandoned')) throw new ForemanError('Choose an open feature.', 409);
    const tasks = await store.listTasks(project.id);
    if (featureFinish(tasks, branch)) throw new ForemanError('Open the feature review to continue or cancel finishing.', 409);
    const stories = tasks.filter(task => task.feature === branch);
    const sync = tasks.find(task => task.feature_work?.action === 'sync' && task.feature_work.branch === branch && ['landing', 'stuck'].includes(task.state));
    if (sync && action === 'finish') throw new ForemanError('Open the feature update and resolve or cancel it first.', 409);
    if (action === 'abandon') {
      if (sync?.state === 'landing' || stories.some(task => task.state === 'landing')) throw new ForemanError('Wait for the story landing to finish.', 409);
      feature.state = 'abandoned';
      await atomicWrite(path, JSON.stringify(features, null, 2) + '\n');
      if (sync) await store.transition(sync.id, 'cancel');
      for (const copy of tasks.filter(task => task.feature_work?.action === 'try' && task.feature_work.branch === branch && task.state === 'ready')) {
        await store.transition(copy.id, 'cancel');
      }
      for (const task of stories.filter(task => !['done', 'cancelled'].includes(task.state))) await store.transition(task.id, 'cancel');
      return {};
    }
    const accepted = stories.filter(task => !task.kind && task.state === 'done' && task.landed_commit && !task.undone);
    if (action === 'finish' && (!accepted.length || stories.some(task => !['done', 'cancelled'].includes(task.state)))) {
      throw new ForemanError('Accept at least one story and finish or cancel the rest before finishing the feature.', 409);
    }
    const signal = AbortSignal.timeout(60_000);
    const tip = await featureHead(project.repo, branch, signal);
    const base = await resolveBase(project.repo, signal, project.base);
    if (base.name === branch) throw new ForemanError('Choose a project base different from the feature branch.', 409);
    if (action === 'finish') {
      for (const story of accepted) {
        const common = await git(project.repo, ['merge-base', tip, story.landed_commit!], signal);
        if (common !== story.landed_commit) throw new ForemanError('An accepted story is missing from the remote feature branch. Restore the branch before finishing.', 409);
      }
    }
    if (action === 'try') {
      const existing = tasks.find(task => task.feature_work?.action === 'try' && task.feature_work.branch === branch && task.base === tip && task.state === 'ready');
      if (existing?.worktree) {
        await ensureWorktree(project, existing, signal, store);
        return { task: existing };
      }
    }
    const root = worktreeRoot(await store.readSettings());
    const task = await store.createTask(project.id, {
      title: (action === 'finish' ? 'Finish ' : 'Try ') + feature.name,
      request: action === 'finish' ? accepted.map(story => story.id + ' ' + story.title).join('\n') : 'Try the complete branch ' + branch + '.',
    }, task => ({ ...task, state: action === 'finish' ? 'landing' : 'ready',
      base: tip, branch: 'foreman/' + task.id, worktree: join(root, project.id, task.id),
      feature_work: { branch, action, tip },
      ...(action === 'finish' ? { landing: { checks_pending: true } } : {}) }));
    if (action === 'try') await ensureWorktree(project, task, signal, store);
    return { task };
  });
}
