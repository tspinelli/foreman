import { androidProject, androidTarget } from '../worker/try-android.ts';
import type { TryManager } from '../worker/try.ts';
import { join } from 'node:path';
import { atomicWrite, withLock } from '../core/files.ts';
import type { ForemanStore } from '../core/store.ts';
import { ForemanError, type Project, type Task } from '../core/types.ts';
import { featuresFor, featureFinish, type Feature } from '../core/features.ts';
import { object, safeBranch } from '../core/validation.ts';
import { readyReason } from '../core/transitions.ts';
import { featureHead, git, resolveBase, ensureWorktree, workdir, changedFiles } from '../worker/git.ts';
import { worktreeRoot } from '../worker/cleanup.ts';
import { currentLaunchTree, launchCheckText, launchSources, launchTargets, pickLaunchTarget, refreshLaunchReason } from '../worker/launch-check.ts';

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
        feature = { name, branch, start, created: new Date().toISOString(), state: 'creating' };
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
    const checkFinish = () => {
      if (action !== 'finish') return;
      const folder = store.unreadableTaskFolder(project.id);
      if (folder) throw new ForemanError(`Foreman cannot check all tasks in this project. Repair or restore task.md in ${folder} before finishing the feature.`, 409);
    };
    checkFinish();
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
    const accepted = stories.filter(acceptedStory);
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
      ...(action === 'finish' ? { landing: { checks_pending: true } } : {}) }), checkFinish);
    if (action === 'try') await ensureWorktree(project, task, signal, store);
    return { task };
  });
}

async function baseTryBranch(project: Project, signal: AbortSignal) {
  const base = await resolveBase(project.repo, signal, project.base).catch(() => undefined);
  if (!safeBranch(base?.name)) throw new ForemanError('Check the base branch in Project settings, then try again.', 409);
  return base.name;
}

function baseTryCopies(tasks: Task[], branch: string) {
  return tasks.filter(task => task.state === 'ready' && task.feature_work?.action === 'try' && task.feature_work.branch === branch);
}

function trackedTip(project: Project, branch: string, signal: AbortSignal) {
  return git(project.repo, ['rev-parse', '--verify', `refs/remotes/origin/${branch}^{commit}`], signal);
}

async function latestTryCommit(project: Project, branch: string) {
  const ref = 'refs/heads/' + branch;
  const refs = await git(project.repo, ['ls-remote', '--refs', 'origin', ref], AbortSignal.timeout(5000)).catch(() => '');
  const remote = refs.split('\n').map(line => line.split('\t')).find(([, name]) => name === ref)?.[0];
  return { remote: Boolean(remote), commit: remote || await trackedTip(project, branch, AbortSignal.timeout(5000)).catch(() => undefined) };
}

export async function tryCopyState(project: Project, task: Task) {
  if (task.feature_work?.action !== 'try') return;
  const { branch } = task.feature_work;
  const { commit: latest } = await latestTryCommit(project, branch);
  return { branch, commit: task.base, latest, behind: Boolean(task.base && latest && latest !== task.base) };
}

export async function taskTry(store: ForemanStore, trying: TryManager, id: string, action?: string, input?: any, recheck = false) {
  if (action === 'stop') return { task: await trying.stop(id) };
  if (action === 'launch-check') return updateLaunchCheck(store, id, input);
  if (input !== undefined && action !== 'refresh') return { task: await trying.start(id, input) };
  const task = await store.getTask(id), project = await store.getProject(task.project);
  if (action === 'refresh') return refreshTryCopy(store, project, task);
  const [targets, copy] = await Promise.all([trying.targets(id, recheck), tryCopyState(project, task)]);
  return { targets, copy, run: (await store.getTask(id)).trying };
}

async function taskLaunchTargets(project: Project, task: Task) {
  const cwd = task.worktree && await workdir(task.worktree, project.subdir).catch(() => undefined);
  return { cwd, targets: cwd ? await launchTargets(project, cwd) : [] };
}

async function backfillLaunchCheck(store: ForemanStore, task: Task) {
  if (task.kind || task.feature_work || !task.worktree) return task;
  const project = await store.getProject(task.project);
  if (!project.try?.length) return task;
  const { cwd, targets } = await taskLaunchTargets(project, task);
  if (!cwd || !targets.length) return task;
  const files = launchSources(project, await changedFiles(task, project, AbortSignal.timeout(10_000)).catch(() => []));
  if (!files.length) return task;
  const target = await pickLaunchTarget(project, cwd, targets);
  return store.updateTask(task.id, current => current.state === 'ready' && !current.launch_check && current.worktree === task.worktree
    ? { ...current, launch_check: { target, files } } : current);
}

async function releaseInstalled(task: Task) {
  const check = task.launch_check;
  return Boolean(check?.installed_tree && check.installed_tree === await currentLaunchTree(task));
}

async function otherDeviceInstalls(store: ForemanStore, task: Task) {
  const own = Date.parse(task.launch_check?.installed_at ?? '') || 0;
  const runs = await store.listTaskSummaries(task.project, other => other.id !== task.id && other.trying?.devices?.length
    ? { task: other.id, title: other.title, since: Date.parse(other.trying.since), devices: other.trying.devices } : undefined);
  const latest = new Map<string, { since: number; task: string; title: string; device: string }>();
  for (const run of runs) {
    if (!run || !(run.since > own)) continue;
    for (const device of run.devices) {
      if (device.status === 'installed' && run.since > (latest.get(device.id)?.since ?? 0))
        latest.set(device.id, { since: run.since, task: run.task, title: run.title, device: device.name });
    }
  }
  return [...latest.values()].map(({ task, title, device }) => ({ task, title, device }));
}

export async function launchCheckView(store: ForemanStore, task: Task) {
  task = await refreshLaunchReason(store, task);
  if (task.feature_work?.action === 'try' && task.feature_work.branch.startsWith('feature/')) {
    const branch = task.feature_work.branch;
    const waiting = (await store.listTaskSummaries(task.project, story =>
      story.feature === branch && story.state === 'ready' && story.launch_check && !story.launch_check.installed_at
        ? { id: story.id, title: story.title } : undefined)).filter(story => story !== undefined);
    return waiting.length ? { task, launch_waiting: waiting } : { task };
  }
  if (task.state === 'ready' && !task.launch_check) task = await backfillLaunchCheck(store, task);
  let targets: string[] = [];
  if (task.state === 'ready' && task.launch_check && !task.launch_check.target) {
    const project = await store.getProject(task.project);
    const target = project.release_target;
    if (target || !await releaseInstalled(task))
      targets = (await taskLaunchTargets(project, task)).targets.map(target => target.name);
    if (target && targets.includes(target)) {
      task = await store.updateTask(task.id, current => current.state === 'ready' && current.worktree === task.worktree && current.launch_check && !current.launch_check.target
        ? { ...current, launch_check: { ...current.launch_check, target } } : current);
    }
  }
  const check = task.launch_check;
  if (task.state !== 'ready' || !check) return { task };
  const tree = check.installed_tree || check.unknown_tree ? await currentLaunchTree(task) : undefined;
  const installed = Boolean(tree && check.installed_tree === tree);
  const unknown = Boolean(!installed && tree && check.unknown_tree === tree);
  const outdated = tree && check.installed_tree && !installed;
  const device = !installed && check.target && (await store.getProject(task.project)).try?.some(t => t.name === check.target && t.full.includes('{device}'));
  const other_installs = device ? await otherDeviceInstalls(store, task) : [];
  return { task, launch_check: { installed, targets: check.target ? [] : targets, ...(unknown ? { unknown } : {}),
    ...(installed && check.confirmed_at ? { confirmed: true, installed_at: check.installed_at, installed_on: check.installed_on } : {}),
    ...(outdated ? { outdated: true } : {}), ...(other_installs.length ? { other_installs } : {}) } };
}

async function updateLaunchCheck(store: ForemanStore, id: string, input: unknown) {
  if (!object(input) || (input.confirm === true ? input.target !== undefined : typeof input.target !== 'string' || input.confirm !== undefined))
    throw new ForemanError('Choose a release build target or confirm that the app opened.');
  const at = new Date().toISOString();
  let confirmed = false;
  const task = await store.updateTask(id, async task => {
    const check = task.launch_check;
    if (task.state !== 'ready' || !check) throw new ForemanError('Open a Ready task with a release build card.', 409);
    if (input.confirm === true) {
      if (!await releaseInstalled(task)) throw new ForemanError('Install the release build for the current code with Try it, then open the app and confirm.', 409);
      if (check.confirmed_at) return task;
      confirmed = true;
      return { ...task, needs_you_reason: task.needs_you_reason === launchCheckText ? readyReason : task.needs_you_reason,
        launch_check: { ...check, confirmed_at: at } };
    }
    if (check.target) throw new ForemanError('This task already has a release build target.', 409);
    const target = input.target;
    return withLock(join(store.root, 'project-input'), async () => {
      const project = await store.getProject(task.project);
      const { targets } = await taskLaunchTargets(project, task);
      if (!targets.some(option => option.name === target)) throw new ForemanError('Choose one of this project’s device or simulator targets.');
      if (!project.release_target) await store.writeProject({ ...project, release_target: target });
      return { ...task, launch_check: { ...check, target } };
    });
  });
  if (confirmed) await store.appendEvent(id, { t: at, type: 'release-build-opened', text: 'You confirmed the release build opened past the splash screen.', data: {} });
  return { task };
}

export async function refreshTryCopy(store: ForemanStore, project: Project, task: Task) {
  if (task.feature_work?.action !== 'try') throw new ForemanError('Open a branch Try it copy to refresh it.', 409);
  const { branch } = task.feature_work;
  if (branch !== await baseTryBranch(project, AbortSignal.timeout(5000))) return featureAction(store, project, branch, 'try');
  const { commit } = await baseTry(store, project, 'fetch');
  const result = await baseTry(store, project, 'prepare', commit);
  if (!result.task) throw new ForemanError('The branch moved again. Refresh the copy again.', 409);
  return result;
}

export async function baseTryState(store: ForemanStore, project: Project, local = false) {
  const targets = project.try?.map(target => target.name) ?? [];
  if (await androidProject(join(project.repo, project.subdir))) targets.push(androidTarget);
  if (!targets.length) return { targets };
  const branch = await baseTryBranch(project, AbortSignal.timeout(5000));
  const [{ commit, remote }, tasks] = await Promise.all([
    local ? { commit: undefined, remote: undefined } : latestTryCommit(project, branch), store.listTasks(project.id),
  ]);
  const copy = baseTryCopies(tasks, branch).sort((a, b) => b.created.localeCompare(a.created) || b.id.localeCompare(a.id))[0];
  const moved = Boolean(copy && remote && copy.base !== commit);
  let newer: number | undefined;
  if (moved && copy.base && commit) {
    try { newer = Number(await git(project.repo, ['rev-list', '--count', `${copy.base}..${commit}`], AbortSignal.timeout(5000))); }
    catch { /* The remote tip may not have been fetched yet. */ }
  }
  return { targets, branch, commit, short: commit?.slice(0, 8), remote,
    copy: copy && { id: copy.id, commit: copy.base, running: Boolean(copy.trying?.running && !copy.trying.queued), moved,
      ...(newer !== undefined && { newer }) } };
}

export async function baseTry(store: ForemanStore, project: Project, step: unknown, commit?: unknown) {
  if (!project.try?.length && !await androidProject(join(project.repo, project.subdir))) throw new ForemanError('No targets are set up. Add a Try it command in Project settings.', 409);
  if (step !== 'fetch' && step !== 'prepare') throw new ForemanError('Refresh the page and try the branch again.');
  return withLock(await featureFile(store, project), async () => {
    const signal = AbortSignal.timeout(60_000);
    const branch = await baseTryBranch(project, signal);
    if (step === 'fetch') {
      try { return { commit: await featureHead(project.repo, branch, signal) }; }
      catch { throw new ForemanError(`Could not fetch ${branch} from the remote. Check the connection and branch, then try again.`, 409); }
    }
    if (typeof commit !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) {
      throw new ForemanError('Fetch the branch before preparing a Try it copy.');
    }
    const tip = await trackedTip(project, branch, signal).catch(() => undefined);
    if (!tip) throw new ForemanError('Fetch the branch again before preparing a Try it copy.', 409);
    if (tip !== commit) return { commit: tip, moved: true };
    const copies = baseTryCopies(await store.listTasks(project.id), branch);
    const existing = copies.find(task => task.base === tip && task.worktree);
    if (existing) {
      await ensureWorktree(project, existing, signal, store);
      return { task: existing };
    }
    for (const copy of copies) await store.transition(copy.id, 'cancel');
    const root = worktreeRoot(await store.readSettings());
    const task = await store.createTask(project.id, {
      title: `Try ${branch} as it is now`, request: `Try ${branch} at ${tip}.`,
    }, task => ({ ...task, state: 'ready', base: tip, branch: 'foreman/' + task.id,
      worktree: join(root, project.id, task.id), feature_work: { branch, action: 'try', tip } }));
    await ensureWorktree(project, task, signal, store);
    return { task };
  });
}

function acceptedStory(task: Task) {
  return !task.kind && task.state === 'done' && Boolean(task.landed_commit) && !task.undone;
}

export async function featureReview(store: ForemanStore, project: Project, branch: string, task?: Task) {
  const [features, tasks] = await Promise.all([featuresFor(store, project.id), store.listTasks(project.id)]);
  const feature = features.find(item => item.branch === branch) ?? (task && { name: task.title.replace(/^Finish /, ''), state: 'open', created: undefined });
  if (!feature) throw new ForemanError('Open an existing feature from the project page.', 404);
  const stories = tasks.filter(item => item.feature === branch);
  const finish = featureFinish(tasks, branch);
  const sync = tasks.find(item => item.feature_work?.action === 'sync' && item.feature_work.branch === branch &&
    ['landing', 'stuck'].includes(item.state));
  const reviewed = task?.feature_work;
  const signal = AbortSignal.timeout(3500);
  let base = project.base, current: boolean | undefined, featureMoved = false, age = feature.created;
  let size: { files: number; added: number; removed: number } | undefined;
  try {
    base = (await resolveBase(project.repo, signal, project.base)).name;
    let tip: string | undefined, head: string | undefined;
    if (task?.state === 'ready') {
      // Landing fetches both branches again. Task reads use the last fetched heads.
      const trackingHead = (name: string) =>
        git(project.repo, ['rev-parse', '--verify', `refs/remotes/origin/${name}^{commit}`], signal).catch(() => undefined);
      [head, tip] = await Promise.all([trackingHead(base), trackingHead(branch)]);
      if (head && reviewed?.reviewed_base) current = reviewed.reviewed_base === head;
      featureMoved = Boolean(tip && reviewed?.tip && reviewed.tip !== tip);
    } else if (!task) {
      const refs = await git(project.repo, ['ls-remote', '--refs', 'origin', 'refs/heads/' + base, 'refs/heads/' + branch], signal);
      const heads = new Map(refs.split('\n').filter(Boolean).map(line => {
        const [commit, ref] = line.split('\t');
        return [ref, commit] as const;
      }));
      tip = heads.get('refs/heads/' + branch);
      head = heads.get('refs/heads/' + base);
    }
    const common = !reviewed?.reviewed_base && tip && head
      ? await git(project.repo, ['merge-base', head, tip], signal).catch(() => '') : undefined;
    if (common) current = common === head;
    const from = reviewed?.reviewed_base ?? common;
    const to = task?.landed_commit ?? reviewed?.reviewed_tree ?? task?.branch ?? tip;
    if (from && to) {
      const diff = await git(project.repo, ['diff', '--numstat', from, to, '--'], signal);
      size = { files: 0, added: 0, removed: 0 };
      for (const line of diff.split('\n').filter(Boolean)) {
        const [added, removed] = line.split('\t');
        size.files++;
        size.added += Number(added) || 0;
        size.removed += Number(removed) || 0;
      }
    }
  } catch {}
  age ??= stories.map(story => story.created).sort()[0];
  const accepted = stories.filter(acceptedStory);
  const build = accepted[0]?.build;
  return {
    name: feature.name, branch, base, current, featureMoved, age, size, state: feature.state,
    finish: finish?.id, sync: sync?.id, syncState: sync?.state, syncReason: sync?.needs_you_reason,
    build: build && accepted.every(story => story.build === build) ? build : undefined,
    stories: stories.map(story => ({ id: story.id, title: story.title, state: story.state, kind: story.outcome === 'research' ? 'research' : story.kind, accepted: acceptedStory(story) })),
  };
}
