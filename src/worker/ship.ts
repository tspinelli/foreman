import { chmod, lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { aborted } from 'node:util';
import { safePath } from '../core/files.ts';
import type { Project, Task } from '../core/index.ts';
import { sensitivePath } from './config.ts';
import type { FeatureUpdates } from './feature-updates.ts';
import { ensureWorktree, git, workdir } from './git.ts';
import type { Context } from './index.ts';
import { firstLine, Interrupted, landBatch, landTask, landingKey, revertLandingProblem } from './landing.ts';
import { recheckQueuedProposals } from './proposal-refresh.ts';
import { digest, reviewText } from './reviews.ts';
import { releaseTaskSlotWait } from './task-budget.ts';
import { laterTasks, undoBase } from './undo.ts';
import { Paused } from './verify-jobs.ts';
import type { FinishedProposals } from './worker-pass.ts';

type TaskLandingHost = Parameters<typeof landTask>[0];
interface ShipHost extends Pick<TaskLandingHost, 'store' | 'task' | 'save' | 'move' | 'checks'> {
  landings: Map<string, { holder: string; tail: Promise<void> }>;
  featureUpdates: FeatureUpdates;
  finishedProposals: FinishedProposals;
  SandboxBlocked: new (message: string, final: string) => Error;
  agent(ctx: Context, project: Project, step: 'fix', cwd: string, extra: string): Promise<unknown>;
  prepareProposal(ctx: Context, project: Project, task: Task): Promise<Task>;
  landingHost(): Parameters<typeof landBatch>[0] & Omit<TaskLandingHost, 'featureUpdates' | 'isControlError'>;
}
type SandboxBlocked = InstanceType<ShipHost['SandboxBlocked']>;

export async function ship(host: ShipHost, ctx: Context, project: Project, task: Task): Promise<void> {
      const release = await landingSlot(host, ctx, landingKey(task));
      try {
        if (task.reverts) {
          const problem = await revertLandingProblem(host.store, task.reverts);
          if (problem) { await host.move(ctx, 'stuck', problem); return; }
          if (!task.revert_applied) {
            const prepared = await prepareRevert(host, ctx, project, task);
            if (!prepared) return;
            task = prepared;
          }
        }
        if (task.proposal_id && !task.proposal_applied) task = await host.prepareProposal(ctx, project, task);
        if (!await landBatch(host.landingHost(), ctx, project, task)) await landTask({
          ...host.landingHost(), featureUpdates: host.featureUpdates,
          isControlError: error => error instanceof Paused || error instanceof host.SandboxBlocked,
        }, ctx, project, await host.task(ctx));
        const landed = await host.store.getTask(task.id);
        if (landed.state === 'done' && landed.landed_commit) {
          await recheckQueuedProposals(host.store, project, landed, ctx.controller.signal).catch(error => {
            host.store.changes.emit('warning', `Could not re-check queued context changes after ${task.id}: ${firstLine(error)}`);
          });
        }
      } finally { release(); }
      const latest = await host.store.getTask(task.id);
      if (latest.state === 'done') await host.finishedProposals.settle(host.store, latest);
      return;
}

export async function prepareRevert(host: ShipHost, ctx: Context, project: Project, task: Task) {
    const signal = ctx.controller.signal, commit = task.reverts!.commit;
    const settings = await host.store.readSettings();
    const base = task.base ?? await undoBase(project, commit, signal, true);
    const worktree = task.worktree ?? join(resolve(settings.worker?.worktree_root ?? join(homedir(), 'Development/foreman-worktrees')), project.id, task.id);
    task = await host.save(ctx, current => ({ ...current, base, branch: `foreman/${task.id}`, worktree }));
    await ensureWorktree(project, task, signal, host.store);
    const run = (args: string[]) => git(worktree, args, signal);
    if (!await run(['merge-base', '--is-ancestor', commit, base]).then(() => true, () => false)) {
      await host.move(ctx, 'stuck', 'The landing commit is outside the current base history. Ask an agent to prepare the undo.');
      return;
    }
    if (await run(['rev-parse', 'HEAD']) === base) {
      const conflicts = () => run(['diff', '--diff-filter=U', '--name-only', '-z']);
      if (await conflicts()) await run(['revert', '--abort']);
      try { await run(['revert', '--no-edit', commit]); }
      catch (error) {
        signal.throwIfAborted();
        const files = (await conflicts()).split('\0').filter(Boolean);
        if (!files.length) throw error;
        const later = await laterTasks(worktree, commit, base, files, signal);
        await run(['revert', '--abort']);
        await host.move(ctx, 'stuck', `Couldn't undo: ${later.join(', ') || 'Later work'} changed the same lines in ${files.join(', ')}.`);
        return;
      }
    } else if (!(await run(['log', '-1', '--format=%B'])).includes(`This reverts commit ${commit}.`)) {
      throw new Error('The undo branch changed. Make a new task to review it.');
    }
    if (!await run(['remote'])) {
      const checks = await host.checks(ctx, project, await workdir(worktree, project.subdir), base, 'landing-check');
      if (checks.some(check => check.exit)) { await host.move(ctx, 'stuck', 'The undo failed its landing checks. Review the checks before retrying.'); return; }
    }
    return host.save(ctx, current => ({ ...current, revert_applied: true }));
}

export async function landingSlot(host: ShipHost, ctx: Context, key: string) {
    const previous = host.landings.get(key);
    const { promise, resolve } = Promise.withResolvers<void>();
    const tail = previous ? previous.tail.then(() => promise) : promise;
    host.landings.set(key, { holder: ctx.id, tail });
    void tail.then(() => {
      if (host.landings.get(key)?.tail === tail) host.landings.delete(key);
    });
    try {
      if (previous) {
        ctx.building ??= Date.now();
        try {
          await host.store.activity(ctx.id, `Waiting to land behind ${previous.holder}`, true);
          await Promise.race([previous.tail, aborted(ctx.controller.signal, promise)]);
        } finally { releaseTaskSlotWait(ctx); }
      }
      ctx.controller.signal.throwIfAborted();
      return resolve;
    } catch (error) { resolve(); throw error; }
}

export async function resolveConflict(host: ShipHost, ctx: Context, project: Project, task: Task, base: string, files: string[], beforeCommit?: () => Promise<void>): Promise<boolean> {
    const signal = ctx.controller.signal, cwd = task.worktree!;
    const run = (args: string[]) => git(cwd, args, signal);
    const unmerged = () => run(['diff', '--name-only', '--diff-filter=U']);
    const merging = async () => { try { await run(['rev-parse', '-q', '--verify', 'MERGE_HEAD']); return true; } catch { return false; } };
    const log = await run(['--literal-pathspecs', 'log', '--format=%B', 'HEAD..MERGE_HEAD', '--', ...files]);
    const collision = log.match(/^Foreman task ([a-z0-9]+-\d{4})$/m)?.[1];
    if (task.reverts) {
      await run(['merge', '--abort']);
      await host.move(ctx, 'stuck', `Couldn't undo: ${collision || 'Later work'} changed the same lines in ${files.join(', ')}.`);
      return false;
    }
    if (collision !== task.merge_with) await host.save(ctx, current => ({ ...current, merge_with: collision }));
    const source = collision ? `${base} (from ${collision}'s landing)` : base;
    const stop = async (why: string) => { await host.move(ctx, 'stuck', `Couldn't merge: the latest ${source} changed the same lines in ${files.join(', ')}, and ${why}.`); return false; };
    const sensitive = files.find(file => sensitivePath(project, file));
    const sensitiveReason = `${sensitive} is marked sensitive for this project, so it was not resolved automatically`;
    const head = await run(['rev-parse', 'HEAD']);
    const otherEntries = async () => (await run(['ls-files', '-s'])).split('\n').filter(line => !files.includes(line.slice(line.indexOf('\t') + 1)));
    const entries = await otherEntries();
    const untracked = (await run(['ls-files', '--others', '--exclude-standard'])).split('\n');
    const titles = await run(['log', '--format=%s', '-30', 'HEAD..MERGE_HEAD']);
    const index = sensitive ? digest(await run(['ls-files', '-s', '-z'])) : '';
    const incoming = await run(['rev-parse', 'MERGE_HEAD']);
    const reviewDir = sensitive ? await safePath(dirname(await host.store.taskFile(task.id)), 'merge-review') : '';
    let why = '';
    let blocked: SandboxBlocked | undefined;
    try {
      if (sensitive) {
        await host.save(ctx, current => ({ ...current, landing: { ...current.landing, checks_pending: true, review_head: head } }));
        await mkdir(reviewDir, { recursive: true });
        for (const [i, file] of files.entries()) {
          const conflict = await safePath(reviewDir, i + '.conflict');
          await writeFile(conflict, await reviewText(cwd, file));
          await chmod(conflict, (await lstat(join(cwd, file))).mode & 0o100 ? 0o700 : 0o600);
        }
      }
      await host.agent(ctx, project, 'fix', cwd, `FOREMAN_MERGE_RESOLVE
Conflicted files: ${files.join(', ')}
The task's intent is in Request, Approved plan and Previous result above.
Incoming commit titles:
${titles}
Keep BOTH changes' behaviour. Resolve every conflict marker. Change nothing else. Do NOT stage or run git add; ${sensitive ? 'leave the result in the working files.' : 'leave the result in the working files and Foreman stages them itself.'} Do NOT run merge --abort, reset, rebase, checkout/restore, commit, push or anything forced, or touch other files.`);
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (error instanceof Paused || error instanceof Interrupted) throw error;
      // Foreman stages the files itself, so a sandbox report only matters if the files are still unresolved.
      if (error instanceof host.SandboxBlocked) blocked = error;
      else why = `the agent stopped: ${firstLine(error)}`;
    }
    if (!why && (!await merging() || await run(['rev-parse', 'HEAD']) !== head)) why = 'the agent committed or aborted the merge';
    if (!why && !sensitive) for (const file of files) {
      if (/^(<{7}|={7}|>{7})( |$)/m.test(await readFile(join(cwd, file), 'utf8').catch(() => ''))) { why = `conflict markers remain in ${file}`; break; }
    }
    if (!why && sensitive && (digest(await run(['ls-files', '-s', '-z'])) !== index || await run(['rev-parse', 'MERGE_HEAD']) !== incoming || (await run(['diff', '--name-only', '-z'])).split('\0').some(file => file && !files.includes(file)))) why = 'the agent changed the index, merge target or other files';
    if (!why && !sensitive) await run(['add', '--', ...files]).catch(() => {});
    if (!why && !sensitive && await unmerged()) why = 'unmerged paths remain';
    if (!why && !sensitive && await run(['diff', '--name-only'])) why = 'unstaged changes remain';
    const after = await otherEntries();
    if (!why && JSON.stringify(entries) !== JSON.stringify(after)) why = 'it changed other files';
    if (!why && (await run(['ls-files', '--others', '--exclude-standard'])).split('\n').some(file => file && !untracked.includes(file))) why = 'it created other files';
    if (!why && sensitive) try {
      const hashes: string[] = [];
      for (const [i, file] of files.entries()) {
        const bytes = await reviewText(cwd, file);
        if (/^(<{7}|={7}|>{7})( |$)/m.test(bytes.toString())) throw new Error(`conflict markers remain in ${file}`);
        const mode = (await lstat(join(reviewDir, i + '.conflict'))).mode & 0o100;
        if (((await lstat(join(cwd, file))).mode & 0o100) !== mode) throw new Error(`the agent changed permissions on ${file}`);
        const proposal = await safePath(reviewDir, i + '.proposed');
        await writeFile(proposal, bytes);
        await chmod(proposal, mode ? 0o700 : 0o600);
        hashes.push(digest(bytes));
      }
      await host.save(ctx, current => ({ ...current, landing: { ...current.landing, checks_pending: true, review_head: undefined }, merge_review: { head, incoming, index, files, hashes, with: collision } }));
      return stop(`${sensitive} is marked sensitive. An agent prepared a resolution in the task's copy. Open Merge review below to choose what happens next`);
    } catch (error) { why = firstLine(error); }
    if (why) {
      if (await run(['rev-parse', 'HEAD']) !== head || !await merging()) {
        // A resolver-created commit must never become trusted input on retry.
        await run(['reset', '--hard', head]);
      } else if (sensitive || !await unmerged()) await run(['merge', '--abort']);
      if (blocked) throw blocked;
      return stop(`${sensitive ? sensitiveReason + "; " : ""}the agent could not resolve it: ${why}`);
    }
    await beforeCommit?.();
    await run(['commit', '--no-edit']);
    return true;
}
