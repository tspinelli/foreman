import { join } from 'node:path';
import { withLock } from '../core/index.ts';
import type { ForemanStore, Project, Task } from '../core/index.ts';
import { removeCopy, temporaryCopy } from './cleanup.ts';
import { ensureWorktree, git, resolveBase, workdir } from './git.ts';
import type { Context } from './index.ts';
import { keepLocalBase } from './local-base.ts';
import { refreshNativeNote } from './project-map.ts';

// Landing several waiting tasks together, moved intact from the Worker class (this. → host.).
interface LandingHost {
  store: ForemanStore;
  active: Map<string, Context>;
  chats: Map<string, unknown>;
  recovering: Set<string>;
  task(ctx: Context): Promise<Task>;
  event(id: string, type: string, text: string, data?: Record<string, unknown>): Promise<void>;
  checks(ctx: Context, project: Project, cwd: string, base: string, origin: 'landing-batch', newFiles: undefined, options: { candidate: Task; strict: boolean }): Promise<{ exit: number }[]>;
}

export class Interrupted extends Error {}
export const firstLine = (error: unknown) => String(error instanceof Error ? error.message : error).split('\n').find(s => s.trim())?.trim().slice(0, 240).replace(/[.!]+$/, '') || 'The command failed';
export const landingQueuedAt = (task: Task) => task.landing_queued_at ?? task.updated;
export const landingOrder = (a: Task, b: Task) => landingQueuedAt(a).localeCompare(landingQueuedAt(b)) || a.id.localeCompare(b.id);
// Tasks land one at a time per target: the project base, or a feature branch.
export function landingKey(task: Task) {
  const branch = task.feature ?? (task.feature_work?.action === 'sync' ? task.feature_work.branch : undefined);
  return branch ? task.project + ':' + branch : task.project;
}
// A batch lands on the project base, so feature stories and feature work land one by one.
const batchEligible = (task: Task) => !task.reverts && !task.feature && !task.feature_work && !task.proposal_id && !task.merge_review &&
  !task.landing?.review_head && !task.landing?.isolate && !task.landing?.conflict && !task.landing?.batch &&
  !task.gates?.some(gate => gate.status === 'overridden') && !task.trying?.running &&
  Boolean(task.base && task.branch && task.worktree);

export async function landBatch(host: LandingHost, ctx: Context, project: Project, first: Task): Promise<boolean> {
  const limit = (await host.store.readSettings()).landing_batch_size ?? 5;
  if (!first.landing?.batch && (limit < 2 || !batchEligible(first))) return false;
  const queue = (await host.store.listTasks()).filter(task => landingKey(task) === landingKey(first) && task.state === 'landing').sort(landingOrder);
  if (queue[0]?.id !== first.id || !first.landing?.batch && queue.length < 2) return false;

  const signal = ctx.controller.signal;
  const repo = (args: string[]) => git(project.repo, args, signal);
  let copy: string | undefined;
  let pushed = false;
  try {
    const base = project.base || (await resolveBase(project.repo, signal)).name;
    const ref = 'refs/heads/' + base;
    const remotes = (await repo(['remote'])).split('\n').filter(Boolean);
    const configured = await repo(['config', '--get', `branch.${base}.remote`]).catch(() => '');
    const remote = remotes.includes(configured) ? configured : remotes.includes('origin') ? 'origin' : remotes[0];
    if (!remote) return false;
    // A worktree-local ref gives the checks and the push the same base even during other fetches.
    copy = await temporaryCopy(host.store, project, 'landing');
    await repo(['worktree', 'add', '--detach', copy, first.base ?? 'HEAD']);
    const run = (args: string[]) => git(copy!, args, signal);
    const fetchedRef = 'refs/worktree/foreman-landing-base';
    await run(['fetch', '--no-write-fetch-head', '--no-tags', remote, `${ref}:${fetchedRef}`]);
    const fetched = await run(['rev-parse', fetchedRef]);
    if (first.landing?.batch) {
      const { tip, members } = first.landing.batch;
      const landed = await run(['merge-base', '--is-ancestor', tip, fetched]).then(() => true, () => false);
      signal.throwIfAborted();
      const pending = queue.filter(task => members.includes(task.id) && task.landing?.batch?.tip === tip);
      for (const task of pending) {
        if (landed) {
          pushed = true;
          await finishBatchLanding(host, project, task, base);
        } else {
          await host.store.updateTask(task.id, current => ({ ...current, landing: { checks_pending: true, isolate: true } }));
        }
      }
      return landed;
    }

    const members: { task: Task; source: string; commit: string }[] = [];
    await run(['reset', '--hard', fetched]);
    for (const task of queue.slice(0, limit)) {
      if (!batchEligible(task) || host.recovering.has(task.id) || (task.id !== first.id && host.active.has(task.id)) || host.chats.has(`task:${task.id}`)) break;
      await ensureWorktree(project, task, signal);
      const from = (args: string[]) => git(task.worktree!, args, signal);
      if (await from(['status', '--porcelain']) || await from(['rev-parse', '-q', '--verify', 'MERGE_HEAD']).catch(() => '')) break;
      const source = await from(['rev-parse', 'HEAD']);
      const parent = await run(['rev-parse', 'HEAD']);
      try {
        await run(['merge', '--squash', '--no-commit', source]);
      } catch (error) {
        signal.throwIfAborted();
        if (!await run(['ls-files', '-u'])) throw error;
        await run(['reset', '--hard', parent]);
        await host.store.updateTask(task.id, current => current.state === 'landing' && landingQueuedAt(current) === landingQueuedAt(task)
          ? { ...current, landing_queued_at: landingQueuedAt(task), landing: { checks_pending: true, conflict: true } } : current);
        continue;
      }
      // Match the single-task landing: an already included change needs no empty commit.
      if (await run(['diff', '--cached', '--name-only'])) {
        await run(['commit', '-m', `${task.jira_key ? `${task.jira_key}: ` : ''}${task.title}`, '-m', `Foreman task ${task.id}`]);
      }
      members.push({ task, source, commit: await run(['rev-parse', 'HEAD']) });
    }
    if (members.length < 2) return false;

    const start = Date.now();
    const candidate = { ...first, worktree: copy, base: fetched, lane: undefined, gates: undefined, lockfiles: undefined };
    const checks = await host.checks(ctx, project, await workdir(copy, project.subdir), base, 'landing-batch', undefined, { candidate, strict: true }).catch(error => {
      signal.throwIfAborted();
      if (error instanceof Interrupted) throw error;
      return undefined;
    });
    const test_ms = Date.now() - start;
    const tip = members.at(-1)!.commit;
    if (!checks || checks.some(check => check.exit) || await run(['rev-parse', 'HEAD']) !== tip || await run(['diff', '--name-only', 'HEAD', '--'])) {
      for (const { task } of members) {
        await host.store.updateTask(task.id, current => current.state === 'landing' && landingQueuedAt(current) === landingQueuedAt(task)
          ? { ...current, landing_queued_at: landingQueuedAt(task), landing: { checks_pending: true, isolate: true } } : current);
        await host.event(task.id, 'landing-batch-retry', 'The combined checks did not pass on the candidate. Foreman will check this task on its own.');
      }
      return false;
    }
    for (const { task, commit, source } of members) {
      await host.store.updateTask(task.id, current => {
        if (current.state !== 'landing' || landingQueuedAt(current) !== landingQueuedAt(task)) throw new Interrupted('The owner changed the task.');
        return { ...current, landing_queued_at: landingQueuedAt(task), landing: { checks_pending: false, batch: { commit, source, tip, members: members.map(item => item.task.id), test_ms, checked: checks.length > 0 } } };
      });
    }
    // Validate the accepted branches together before publishing their shared tip.
    const lockAndPush = async (index: number): Promise<void> => {
      const member = members[index];
      if (!member) {
        await host.task(ctx);
        await run(['push', `--force-with-lease=${ref}:${fetched}`, remote, `${tip}:${ref}`]);
        pushed = true;
        return;
      }
      await withLock(join(host.store.root, member.task.id), async () => {
        const current = await host.store.getTask(member.task.id);
        if (current.state !== 'landing' || current.landing?.batch?.tip !== tip ||
            await git(current.worktree!, ['rev-parse', 'HEAD'], signal) !== member.source ||
            await git(current.worktree!, ['status', '--porcelain'], signal)) throw new Interrupted('The accepted copy changed.');
        await lockAndPush(index + 1);
      });
    };
    await lockAndPush(0);
    for (const { task } of members) await finishBatchLanding(host, project, await host.store.getTask(task.id), base);
    return members.some(member => member.task.id === first.id);
  } catch (error) {
    signal.throwIfAborted();
    // A prepared receipt is reconciled against the remote before any retry can push.
    if (pushed || (await host.store.getTask(first.id)).landing?.batch) throw new Interrupted('Rechecking the landing batch.');
    await host.event(first.id, 'landing-batch-skipped', `Landing separately: ${firstLine(error)}.`);
    return false;
  } finally {
    if (copy) await removeCopy(host.store, project, { worktree: copy, force: true }).catch(() => {});
  }
}
export async function finishBatchLanding(host: LandingHost, project: Project, task: Task, base: string) {
  const batch = task.landing!.batch!;
  const signal = AbortSignal.timeout(10000);
  if (task.worktree) {
    const run = (args: string[]) => git(task.worktree!, args, signal);
    // Preserve work added to the task copy after the push or during recovery.
    if (await run(['rev-parse', 'HEAD']).catch(() => '') === batch.source && !await run(['status', '--porcelain']).catch(() => 'unknown')) {
      await run(['reset', '--keep', batch.commit]).catch(error =>
        host.store.changes.emit('warning', `Could not update ${task.id}'s copy: ${firstLine(error)}`));
    }
  }
  const last = batch.members.at(-1) === task.id;
  if (last) {
    const local = await keepLocalBase(host.store, project, base, batch.tip, signal).catch(() => undefined);
    if (local?.status === 'updated' || local?.status === 'skipped') await host.event(task.id, 'landing-local', local.reason ?? `Your local ${base} now includes this.`);
  }
  const others = batch.members.filter(id => id !== task.id);
  await refreshNativeNote(host.store, project, { ...task, landed_commit: batch.commit }).catch(error => host.store.changes.emit('warning', firstLine(error)));
  await host.store.transition(task.id, 'landed', undefined, { state: 'landing' }, { landed: {
    commit: batch.commit, members: batch.members, test_ms: batch.test_ms,
    text: `Landed together with ${others.join(' and ')}. ${batch.checked ? `Checks ran once (${(batch.test_ms / 60000).toFixed(1)} min).` : 'This project had no checks to run.'}`,
  } });
}
