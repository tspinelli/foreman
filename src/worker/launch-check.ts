import { join } from 'node:path';
import { setupSource } from '../core/repositories.ts';
import { launchCheckText } from '../core/owner-asks.ts';
import type { ForemanStore, Project, Task } from '../core/index.ts';
import type { TryTarget } from '../core/types.ts';
import { taskTree } from './build-copy.ts';
import { testPath } from './config.ts';
import { git } from './git.ts';
import { simulatorTarget } from './try-simulator.ts';

export { launchCheckText };

export function appSource(path: string) {
  return !testPath(path) && !/(?:^|\/)__snapshots__\//i.test(path) && !/\.(?:snap|mdx?|txt|rst)$/i.test(path)
    && !/^(?:docs|\.foreman)\//i.test(path);
}

export function launchSources(project: Project, files: string[]) {
  return files.filter(file => appSource(file) && appSource(join(project.subdir, file)));
}

export async function launchTargets(project: Project, cwd: string) {
  const targets = project.try ?? [];
  const app = await Promise.all(targets.map(async target => target.full.includes('{device}') || Boolean(await simulatorTarget(target, cwd, false))));
  return targets.filter((_, index) => app[index]);
}

export async function appProject(project: Project, cwd: string) {
  return (await launchTargets(project, cwd)).length > 0;
}

const release = /(?:^|[\s'"])-{1,2}configuration[\s=]+['"]?Release[\w.-]*(?=$|[\s'";&|])/;

export async function releaseTarget(project: Project, cwd: string, targets?: Awaited<ReturnType<typeof launchTargets>>) {
  let scripts: Record<string, unknown> | undefined;
  for (const { name, full } of targets ?? await launchTargets(project, cwd)) {
    if (release.test(full)) return name;
    const script = full.match(/(?:^|[\s'"])npm\s+run\s+([\w:-]+)(?=$|[\s'"])/)?.[1];
    if (script) {
      if (!scripts) {
        try { scripts = JSON.parse(await setupSource(cwd, 'package.json'))?.scripts ?? {}; } catch { scripts = {}; }
      }
      const command = scripts?.[script];
      if (typeof command === 'string' && release.test(command)) return name;
    }
  }
}

export async function pickLaunchTarget(project: Project, cwd: string, targets: TryTarget[], earlier?: string) {
  return targets.find(target => target.name === project.release_target)?.name
    ?? await releaseTarget(project, cwd, targets)
    ?? targets.find(target => target.name === earlier)?.name;
}

export function installEvidence(run: Pick<NonNullable<Task['trying']>, 'devices' | 'exit'>, simulatorInstalled?: 'release' | 'development' | 'missing' | 'unknown') {
  return run.devices ? run.devices.some(device => device.status === 'installed') : simulatorInstalled === 'release';
}

type Simulator = Pick<NonNullable<Awaited<ReturnType<typeof simulatorTarget>>>, 'installed' | 'identity'> | undefined;
export function newSimulatorRelease(before: Simulator, after: Simulator) {
  // A release app left on the simulator by another run is not install evidence.
  if (after?.installed === 'release' && after.identity && (before?.installed === 'missing' || before?.identity && before.identity !== after.identity)) return 'release';
}

export async function currentLaunchTree(task: Task, signal?: AbortSignal) {
  if (!task.worktree) return;
  const timeout = AbortSignal.timeout(10_000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    if (!await git(task.worktree, ['status', '--porcelain'], deadline)) return await git(task.worktree, ['rev-parse', 'HEAD^{tree}'], deadline);
    return (await taskTree(task.worktree, deadline)).tree;
  } catch { return undefined; }
}

interface LaunchHost<Context> { save(ctx: Context, update: (task: Task) => Task): Promise<Task> }

export async function recordLaunchCheck<Context extends { controller: AbortController }>(host: LaunchHost<Context>, ctx: Context, project: Project, task: Task, files: string[], cwd: string) {
  if (task.state === 'landing') return;
  const sources = launchSources(project, files);
  const targets = sources.length ? await launchTargets(project, cwd) : [];
  if (!targets.length && !task.launch_check) return;
  const target = await pickLaunchTarget(project, cwd, targets, task.launch_check?.target);
  const tree = targets.length && task.launch_check?.installed_tree ? await currentLaunchTree(task, ctx.controller.signal) : undefined;
  await host.save(ctx, current => {
    const earlier = current.launch_check;
    const keep = tree && earlier?.installed_tree === tree && earlier.target === target;
    return { ...current, launch_check: targets.length ? { ...(keep ? earlier : {}), target, files: sources } : undefined };
  });
}

export function needsLaunchInstall(task: Task, target: string, tree?: string) {
  const check = task.launch_check;
  return task.state === 'ready' && check?.target === target && (!check.confirmed_at || !tree || check.installed_tree !== tree);
}

export async function launchRequiresFullBuild(task: Task, target: string) {
  if (task.state !== 'ready' || task.launch_check?.target !== target) return false;
  return needsLaunchInstall(task, target, await currentLaunchTree(task));
}

export async function refreshLaunchReason(store: Pick<ForemanStore, 'updateTask'>, task: Task, tree?: string) {
  const check = task.launch_check;
  if (task.state !== 'ready' || !check?.confirmed_at || !check.installed_tree || task.needs_you_reason === launchCheckText) return task;
  tree ??= await currentLaunchTree(task);
  if (!tree || tree === check.installed_tree) return task;
  return store.updateTask(task.id, current => {
    if (current.state !== 'ready' || current.worktree !== task.worktree || current.launch_check?.confirmed_at !== check.confirmed_at ||
        current.launch_check?.installed_tree !== check.installed_tree) return current;
    return { ...current, needs_you_reason: launchCheckText };
  });
}

export async function recordLaunchInstall(store: Pick<ForemanStore, 'updateTask' | 'appendEvent'>, id: string, target: string, tree: string, signal: AbortSignal) {
  let installed_at: string | undefined;
  await store.updateTask(id, async task => {
    if (signal.aborted || !needsLaunchInstall(task, target, tree) || await currentLaunchTree(task, signal) !== tree || signal.aborted) return task;
    installed_at = new Date().toISOString();
    return { ...task, needs_you_reason: launchCheckText, launch_check: { ...task.launch_check!, installed_at, installed_tree: tree, confirmed_at: undefined, unknown_tree: undefined } };
  });
  if (installed_at) await store.appendEvent(id, { t: installed_at, type: 'release-build-installed', text: 'Try it installed the release build for this task.', data: { target, tree } });
}

export async function recordUnknownInstall(store: Pick<ForemanStore, 'updateTask'>, id: string, target: string, tree: string, signal: AbortSignal) {
  await store.updateTask(id, async task => {
    if (signal.aborted || !needsLaunchInstall(task, target, tree) || await currentLaunchTree(task, signal) !== tree || signal.aborted) return task;
    return { ...task, launch_check: { ...task.launch_check!, unknown_tree: tree } };
  });
}
