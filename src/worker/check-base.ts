import { movedBaseStop } from '../core/task-stop.ts';
import type { Project, Task } from '../core/index.ts';
import { git, resolveBase } from './git.ts';
import type { Context } from './index.ts';
import { firstLine, resumeMerge, type MergeHost } from './landing.ts';

export class BaseMoved extends Error {}

export async function latestTaskBase(project: Project, task: Task, signal: AbortSignal, cwd = project.repo) {
  const base = task.feature ? { name: task.feature, commit: '' } : await resolveBase(project.repo, signal, project.base);
  const run = (args: string[]) => git(cwd, args, signal);
  const remotes = (await run(['remote'])).split('\n').filter(Boolean);
  const configured = await run(['config', '--get', `branch.${base.name}.remote`]).catch(() => '');
  const remote = task.feature ? 'origin' : remotes.includes(configured) ? configured : remotes.includes('origin') ? 'origin' : remotes[0];
  if (!remote) return base;
  // Give each fetch its own ref so simultaneous checks never read another task's FETCH_HEAD.
  const ref = `refs/worktree/foreman-check-base-${task.id}`;
  await run(['fetch', '--no-write-fetch-head', '--no-tags', remote, `+refs/heads/${base.name}:${ref}`]);
  return { name: base.name, commit: await run(['rev-parse', ref]) };
}

type DependencyBase = { retryAt: number; latest?: Awaited<ReturnType<typeof latestTaskBase>> };
const dependencyBases = new WeakMap<MergeHost['store'], Map<string, DependencyBase>>();

function dependencyBase(store: MergeHost['store'], project: Project, task: Task, wake: () => void) {
  let bases = dependencyBases.get(store);
  if (!bases) dependencyBases.set(store, bases = new Map());
  const key = JSON.stringify([project.repo, project.base, task.feature]);
  const previous = bases.get(key);
  if (previous && Date.now() < previous.retryAt) return previous;
  const next: DependencyBase = { retryAt: Infinity };
  bases.set(key, next);
  // A slow fetch must not hold up the scheduler or start another fetch on every poll.
  void latestTaskBase(project, task, AbortSignal.timeout(20000)).then(
    latest => { next.latest = latest; },
    () => {},
  ).finally(() => {
    next.retryAt = Date.now() + 5000;
    wake();
  });
  return next;
}

export async function landedDependencies(store: MergeHost['store'], project: Project, task: Task, dependencies: Task[], wake: () => void) {
  const revision = (dependency: Task) => dependency.project === task.project ? dependency.landed_commit : undefined;
  if (!dependencies.some(revision)) return dependencies.map(dependency => dependency.id);
  const signal = AbortSignal.timeout(20000);
  const { latest, retryAt } = dependencyBase(store, project, task, wake);
  const landed: string[] = [];
  for (const dependency of dependencies) {
    const commit = revision(dependency);
    if (!commit || latest && await git(project.repo, ['merge-base', '--is-ancestor', commit, latest.commit], signal).then(() => true, () => false)) {
      landed.push(dependency.id);
    }
  }
  const waiting = dependencies.filter(dependency => !landed.includes(dependency.id)).map(dependency => dependency.id);
  if (waiting.length && retryAt !== Infinity) {
    const ids = waiting.join(', ');
    await store.activity(task.id, latest
      ? `Waiting for ${ids} to reach ${latest.name} before starting this task.`
      : `Couldn't refresh the base branch to check whether ${ids} landed. Foreman will try again.`, true);
  }
  return landed;
}

export async function freshStart(host: MergeHost, ctx: Context, project: Project, task: Task): Promise<Task> {
  const tree = task.worktree!, signal = ctx.controller.signal;
  if (!task.base || await git(tree, ['rev-parse', 'HEAD'], signal) !== task.base) return task;
  const latest = await latestTaskBase(project, task, signal, tree);
  if (latest.commit === task.base || await git(tree, ['status', '--porcelain', '--untracked-files=all'], signal)) return task;
  try { await git(tree, ['merge-base', '--is-ancestor', task.base, latest.commit], signal); }
  catch { signal.throwIfAborted(); return task; }
  await git(tree, ['merge', '--ff-only', latest.commit], signal);
  const updated = await host.save(ctx, current => ({ ...current, base: latest.commit }));
  await host.event(task.id, 'fresh-start', `Started from the latest ${latest.name}.`);
  return updated;
}

type CheckMergeHost = MergeHost & { saveRemainingChanges(ctx: Context, task: Task): Promise<void> };

async function updateCheckBase(host: CheckMergeHost, ctx: Context, project: Project, task: Task): Promise<string | undefined> {
  const signal = ctx.controller.signal, cwd = task.worktree!;
  const latest = await latestTaskBase(project, task, signal, cwd);
  if (task.base === latest.commit && !task.check_merge) return latest.commit;
  const run = (args: string[]) => git(cwd, args, signal);
  if (task.check_merge) {
    const resumed = await resumeMerge(host, ctx, task, latest.name);
    if (!resumed) return undefined;
    task = resumed;
  }
  await host.saveRemainingChanges(ctx, task);
  await host.save(ctx, current => ({ ...current, check_merge: true }));
  await host.event(ctx.id, 'check-merge', `Bringing the task copy up to date with ${latest.name} before checking.`);
  try {
    await run(['merge', '--no-edit', latest.commit]);
  } catch (error) {
    signal.throwIfAborted();
    const files = (await run(['diff', '--name-only', '--diff-filter=U', '-z'])).split('\0').filter(Boolean);
    if (!files.length) {
      await host.move(ctx, 'stuck', `Couldn't merge: ${firstLine(error)}.`);
      return undefined;
    }
    if (!await host.resolveConflict(ctx, project, task, latest.name, files)) return undefined;
  }
  await host.save(ctx, current => ({ ...current, base: latest.commit, check_merge: undefined, landing: undefined,
    gates: current.gates?.map(gate => ({ key: gate.key, name: gate.name, why: gate.why, rounds: gate.rounds,
      status: 'pending', detail: '' })) }));
  return latest.commit;
}

export async function verifyCurrentBase(host: CheckMergeHost, ctx: Context, project: Project, task: Task, checkDir: string, verify: () => Promise<void>) {
  // These tasks already have their own base reconciliation at landing.
  if (task.reverts || task.proposal_id) { await verify(); return true; }
  const signal = ctx.controller.signal, cwd = task.worktree!;
  const base = await updateCheckBase(host, ctx, project, task);
  if (!base) return false;
  ctx.checkBase = async dir => {
    if (dir !== checkDir) return;
    const latest = await latestTaskBase(project, task, signal, cwd);
    if (latest.commit === base) return;
    if (!task.base_check_priority) throw new BaseMoved();
    const subject = await git(cwd, ['show', '-s', '--format=%s', latest.commit], signal).catch(() => '');
    signal.throwIfAborted();
    throw new BaseMoved(`${latest.name} advanced from ${base.slice(0, 12)} to ${latest.commit.slice(0, 12)}${subject ? ` (${subject})` : ''}.`);
  };
  try {
    await verify();
    await ctx.checkBase(checkDir);
    return true;
  } catch (error) {
    if (!(error instanceof BaseMoved)) throw error;
    await host.move(ctx, 'stuck', error.message ? `${movedBaseStop} ${error.message}` : movedBaseStop);
    return false;
  } finally { delete ctx.checkBase; }
}
