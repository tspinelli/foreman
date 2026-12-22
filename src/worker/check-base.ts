import { resumeAfterSleep, sleepResumed } from './sleep-retry.ts';
import { realpath } from 'node:fs/promises';
import type { ForemanStore, Project, Task } from '../core/index.ts';
import { ensureWorktree, git, preparationGit, resolveBase } from './git.ts';
import type { Context } from './index.ts';
import { Paused } from './verify-jobs.ts';
import { firstLine, Interrupted, resumeMerge, type MergeHost } from './landing.ts';

export async function projectTaskBranches(store: ForemanStore, projectId: string, taskId: string) {
  return (await store.listTasks(projectId)).flatMap(task => task.id !== taskId && task.branch ? [task.branch] : []);
}

async function isLandedImport(run: (args: string[]) => Promise<string>, base: string, signal: AbortSignal, taskBranches: string[], stop?: string) {
  const imported = stop?.match(/^This task's branch also contains work from (foreman\/\S+): ([0-9a-f]{12}) /);
  if (!imported) return false;
  const [, source, prefix] = imported;
  if (!taskBranches.includes(source)) return false;
  // Resolve the reported object by hash so moving a branch cannot extend the exception.
  const commit = await run(['rev-parse', `--disambiguate=${prefix}`]);
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) return false;
  try {
    await run(['merge-base', '--is-ancestor', commit, `refs/heads/${source}`]);
    await run(['merge-base', '--is-ancestor', base, commit]);
    return true;
  } catch {
    signal.throwIfAborted();
    return false;
  }
}

export async function latestTaskBase(project: Project, task: Task, signal: AbortSignal, cwd = project.repo, previousStop?: string, taskBranches: string[] = [], store?: ForemanStore) {
  const base = task.feature ? { name: task.feature, commit: '' } : await resolveBase(project.repo, signal, project.base);
  const run = (args: string[]) => preparationGit(cwd, args, signal);
  const remotes = (await run(['remote'])).split('\n').filter(Boolean);
  const configured = await run(['config', '--get', `branch.${base.name}.remote`]).catch(() => '');
  const remote = task.feature ? 'origin' : remotes.includes(configured) ? configured : remotes.includes('origin') ? 'origin' : remotes[0];
  if (!remote) {
    const recorded = [task.base, task.merged_base].filter((commit): commit is string => Boolean(commit));
    if (cwd !== project.repo && recorded.length && !recorded.includes(base.commit) &&
      !await run(['rev-list', '-1', base.commit, '--not', 'HEAD']) &&
      await run(['rev-list', '-1', base.commit, '--not', ...recorded]) &&
      !await isLandedImport(run, base.commit, signal, taskBranches, previousStop)) {
      throw new Error(`The local base branch ${base.name} now points at this task's own work. Point the branch back to its previous commit in your checkout and choose Try again.`);
    }
    return base;
  }
  // Give each fetch its own ref so simultaneous checks never read another task's FETCH_HEAD.
  const ref = `refs/worktree/foreman-check-base-${task.id}`;
  const fetchBase = () => run(['fetch', '--no-write-fetch-head', '--no-tags', remote, `+refs/heads/${base.name}:${ref}`]);
  if (store) await resumeAfterSleep(fetchBase, () => store.getTask(task.id), () => signal, async waiting => {
    if (!waiting) await store.appendEvent(task.id, { t: new Date().toISOString(), type: 'sleep-resumed', text: sleepResumed, data: {} });
    await store.activity(task.id, waiting ? 'Waiting for the network to come back' : sleepResumed, true, waiting ? 'queue' : undefined);
  });
  else await fetchBase();
  return { name: base.name, commit: await run(['rev-parse', ref]) };
}

type DependencyBase = { checkedAt?: number; ready?: Promise<void>; latest?: Awaited<ReturnType<typeof latestTaskBase>> };
const dependencyBases = new WeakMap<MergeHost['store'], Map<string, DependencyBase>>();

export function dependencyBase(store: MergeHost['store'], project: Project, task: Task, wake: () => void, maxAgeMs = 5000) {
  let bases = dependencyBases.get(store);
  if (!bases) dependencyBases.set(store, bases = new Map());
  const key = JSON.stringify([project.repo, project.base, task.feature]);
  const previous = bases.get(key);
  if (previous && (previous.checkedAt === undefined || Date.now() - previous.checkedAt < (previous.latest ? maxAgeMs : 5000))) return previous;
  const next: DependencyBase = {};
  bases.set(key, next);
  // A slow fetch must not hold up the scheduler or start another fetch on every poll.
  next.ready = latestTaskBase(project, task, AbortSignal.timeout(20000)).then(
    latest => { next.latest = latest; },
    () => {},
  ).finally(() => {
    next.checkedAt = Date.now();
    wake();
  });
  return next;
}

export async function landedDependencies(store: MergeHost['store'], project: Project, task: Task, dependencies: Task[], wake: () => void) {
  const revision = (dependency: Task) => dependency.project === task.project ? dependency.landed_commit : undefined;
  if (!dependencies.some(revision)) return dependencies.map(dependency => dependency.id);
  const signal = AbortSignal.timeout(20000);
  const { latest, checkedAt } = dependencyBase(store, project, task, wake);
  const landed: string[] = [];
  for (const dependency of dependencies) {
    const commit = revision(dependency);
    if (!commit || latest && await git(project.repo, ['merge-base', '--is-ancestor', commit, latest.commit], signal).then(() => true, () => false)) {
      landed.push(dependency.id);
    }
  }
  const waiting = dependencies.filter(dependency => !landed.includes(dependency.id)).map(dependency => dependency.id);
  if (waiting.length && checkedAt !== undefined) {
    const ids = waiting.join(', ');
    await store.activity(task.id, latest
      ? `Waiting for ${ids} to reach ${latest.name} before starting this task.`
      : `Couldn't refresh the base branch to check whether ${ids} landed. Foreman will try again.`, true);
  }
  return landed;
}

export async function freshStart(host: MergeHost, ctx: Context, project: Project, task: Task, checked?: { name: string; commit: string }): Promise<Task> {
  const tree = task.worktree!, signal = ctx.controller.signal;
  if (!task.base) return task;
  const head = await preparationGit(tree, ['rev-parse', 'HEAD'], signal);
  if (head !== task.base && (!task.replan?.refresh || task.from_branch_copied?.commits || task.started_at)) return task;
  const latest = checked ?? await latestTaskBase(project, task, signal, tree, undefined, [], host.store);
  if (latest.commit === task.base) return task;
  const keepCopy = () => {
    if (task.replan?.refresh) throw new Error(`The task copy cannot fast-forward to ${latest.name} for the plan refresh. Resolve the changes in the copy and choose Try again.`);
    return task;
  };
  if (head !== task.base || await preparationGit(tree, ['status', '--porcelain', '--untracked-files=all'], signal)) return keepCopy();
  try { await git(tree, ['merge-base', '--is-ancestor', task.base, latest.commit], signal); }
  catch { signal.throwIfAborted(); return keepCopy(); }
  await preparationGit(tree, ['merge', '--ff-only', latest.commit], signal, 'merge --ff-only');
  const updated = await host.save(ctx, current => ({ ...current, base: latest.commit }));
  await host.event(task.id, 'fresh-start', `Started from the latest ${latest.name}.`);
  return updated;
}

type CheckMergeHost = MergeHost & { saveRemainingChanges(ctx: Context, task: Task): Promise<void> };

async function updateCheckBase(host: CheckMergeHost, ctx: Context, project: Project, task: Task): Promise<string | undefined> {
  const resuming = task.check_merge;
  let previousStop: string | undefined;
  const dependencies = task.pending_base_dependencies;
  if (!resuming && !dependencies?.length) {
    const events = await host.store.readEvents(ctx.id);
    // An explicit Try again can refresh once, including when the task copy is already current.
    const requestIndex = events.findLastIndex(event => event.data.to === 'queued' || event.data.to === 'ready' ||
      event.data.from === 'stuck' || event.type === 'check-merge' || event.type === 'check-base-current');
    const request = events[requestIndex];
    if (request?.type !== 'retried' || request.data.from !== 'stuck' || request.data.action !== 'retry' || request.data.auto) return task.base;
    const stop = events.slice(0, requestIndex).findLast(event => typeof event.data.to === 'string');
    if (stop?.type === 'stuck') previousStop = stop.text;
  }
  const signal = ctx.controller.signal, cwd = task.worktree!;
  const taskBranches = previousStop ? await projectTaskBranches(host.store, project.id, task.id) : [];
  const latest = await latestTaskBase(project, task, signal, cwd, previousStop, taskBranches, host.store);
  if (dependencies?.length) {
    const tasks = await host.store.listTasks();
    for (const id of dependencies) {
      const dependency = tasks.find(other => other.id === id);
      if (!dependency) throw new Error(`Couldn't find the dependency ${id}.`);
      if (dependency.project !== task.project || !dependency.landed_commit) continue;
      try { await git(cwd, ['merge-base', '--is-ancestor', dependency.landed_commit, latest.commit], signal); }
      catch { signal.throwIfAborted(); throw new Error(`${latest.name} does not include ${id} yet.`); }
    }
  }
  const run = (args: string[]) => git(cwd, args, signal);
  if (!resuming && latest.commit === task.base) {
    if (!dependencies?.length) {
      await host.event(ctx.id, 'check-base-current', `The task copy is already based on the latest ${latest.name}.`);
      return latest.commit;
    }
    if (await run(['merge-base', 'HEAD', latest.commit]) === latest.commit) {
      await host.save(ctx, current => ({ ...current, pending_base_dependencies: undefined }));
      return latest.commit;
    }
  }
  const resumed = resuming ? await resumeMerge(host, ctx, task, latest.name) : task;
  if (!resumed) return undefined;
  await host.saveRemainingChanges(ctx, resumed);
  const merging = await host.save(ctx, current => ({ ...current, check_merge: true, merged_base: latest.commit }));
  await host.event(ctx.id, 'check-merge', `Bringing the task copy up to date with ${latest.name} before checking.`);
  try {
    const cleanBase = dependencies?.length && await run(['rev-parse', 'HEAD']) === task.base;
    await run(['merge', cleanBase ? '--ff-only' : '--no-edit', latest.commit]);
  } catch (error) {
    signal.throwIfAborted();
    const files = (await run(['diff', '--name-only', '--diff-filter=U', '-z'])).split('\0').filter(Boolean);
    if (!files.length) {
      await host.move(ctx, 'stuck', `Couldn't merge: ${firstLine(error)}.`);
      return undefined;
    }
    if (!await host.resolveConflict(ctx, project, merging, latest.name, files)) return undefined;
  }
  await host.save(ctx, current => ({ ...current, base: latest.commit, pending_base_dependencies: undefined, merged_base: undefined, check_merge: undefined, landing: undefined,
    gates: current.gates?.map(gate => ({ key: gate.key, name: gate.name, why: gate.why, rounds: gate.rounds,
      status: 'pending', detail: '' })) }));
  return latest.commit;
}

export async function refreshDependencyBase(host: CheckMergeHost, ctx: Context, project: Project, task: Task) {
  try {
    const copy = await realpath(task.worktree!).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (copy === await realpath(project.repo)) {
      throw new Error('The task copy points to the project checkout.');
    }
    await ensureWorktree(project, task, ctx.controller.signal, host.store);
    if (!await updateCheckBase(host, ctx, project, task)) return;
    return await host.store.getTask(task.id);
  } catch (error) {
    if (error instanceof Paused || error instanceof Interrupted) throw error;
    ctx.controller.signal.throwIfAborted();
    await host.move(ctx, 'stuck', `Couldn't update the task copy with ${task.pending_base_dependencies?.join(', ')}. ${firstLine(error)}`);
  }
}

export async function verifyCurrentBase(host: CheckMergeHost, ctx: Context, project: Project, task: Task, verify: () => Promise<void>) {
  // These tasks already have their own base reconciliation at landing.
  if (task.reverts || task.proposal_id) { await verify(); return true; }
  if (!await updateCheckBase(host, ctx, project, task)) return false;
  await verify();
  return true;
}
