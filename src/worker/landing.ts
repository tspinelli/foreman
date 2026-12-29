import { MachineStillBusy } from './machine.ts';
import { Environment } from './environment.ts';
import { suggestFeatureMessage } from './feature-message.ts';
import { landingCheckStop, movedLandingStop, networkErrorLine } from '../core/task-stop.ts';
import { checkSetupStop } from '../core/stuck-reasons.ts';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, relative } from 'node:path';
import { safePath, withLock } from '../core/files.ts';
import type { ForemanStore, Gate, Project, Task } from '../core/index.ts';
import { prunePrepared, removeCopy, temporaryCopy } from './cleanup.ts';
import { changedFilesFrom, ensureWorktree, featureHead, git, resolveBase, workdir } from './git.ts';
import type { Context } from './index.ts';
import { keepLocalBase } from './local-base.ts';
import { appendLesson } from '../core/context.ts';
import { oncePerRun, shareFiles, withheldBaseAdvice, withheldEditedAdvice, withheldHistoryAdvice, withheldInTaskHistory, withheldInTree } from '../core/shared.ts';
import { pushProblem } from './build-errors.ts';
import { checkFiles, landingRequired, fullSuite, requiredGates } from './config.ts';
import type { FeatureUpdates } from './feature-updates.ts';
import { digest } from './reviews.ts';
import { jobScope } from './job-needs.ts';
import { landingCommand } from './stage-command.ts';
import { applyingProposalPaths, prepareProposal } from './proposal-refresh.ts';
import { abortMergeSafely, mergeHead, mergeRetryAdvice, preparedResolution } from './merge-state.ts';
import { BudgetStop } from './task-budget.ts';
import { SecretScanError, scanCommits, secretsFindingText, secretsGate, secretsPassed, secretsSkipped, secretsStopText, withSecretsGate } from './secret-scan.ts';
import { batchFailureContext, batchWait, clearBatch, markBatch, narrowBatch, type BatchCheck } from './landing-bisect.ts';
import { keepAcceptance, refreshResolvedDocs } from './acceptance.ts';

export { batchWait };
export { carry } from './acceptance.ts';

// Landing several waiting tasks together, moved intact from the Worker class (this. → host.).
interface LandingHost {
  store: ForemanStore;
  active: Map<string, Context>;
  chats: Map<string, unknown>;
  recovering: Set<string>;
  task(ctx: Context): Promise<Task>;
  move(ctx: Context, action: 'stuck', note: string): Promise<Task>;
  event(id: string, type: string, text: string, data?: Record<string, unknown>): Promise<void>;
  checks(ctx: Context, project: Project, cwd: string, base: string, origin: 'landing-batch', newFiles: string[], options: { candidate: Task; strict: boolean; testBase: string; sources: string[] }): Promise<Check[]>;
}

export class Interrupted extends Error {}
export const firstLine = (error: unknown) => String(error instanceof Error ? error.message : error).split('\n').find(s => s.trim())?.trim().slice(0, 240).replace(/[.!]+$/, '') || 'The command failed';
const copyStatus = ['status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none'];
const landingNetworkLine = (error: unknown) => networkErrorLine(error instanceof Error ? error.message : String(error));
export const landingQueuedAt = (task: Task) => task.landing_queued_at ?? task.updated;
const landingPriority = (task: Task) => task.land_first ? 0 : task.lane === 'fast' ? 1 : 2;
export const landingOrder = (a: Task, b: Task) =>
  Number(Boolean(b.landing?.batch)) - Number(Boolean(a.landing?.batch)) ||
  landingPriority(a) - landingPriority(b) ||
  landingQueuedAt(a).localeCompare(landingQueuedAt(b)) || a.id.localeCompare(b.id);
export function landingCheckWait(origin: 'task-check' | 'landing-check' | 'landing-batch' | undefined, checksPending?: boolean) {
  if (origin === 'landing-check') return checksPending ? 'Waiting to run the tests after merging newer work.' : 'Waiting to run the landing checks.';
  if (origin === 'landing-batch') return 'Waiting to run the tests for the tasks landing together.';
}
// Tasks land one at a time per target: the project base, or a feature branch.
export function landingKey(task: Task) {
  const branch = task.feature ?? (task.feature_work?.action === 'sync' ? task.feature_work.branch : undefined);
  return branch ? task.project + ':' + branch : task.project;
}
export function compatibleLandingTargets(task: Task, other: Task) {
  return !(task.feature || other.feature) || landingKey(task) === landingKey(other);
}

export function baseCheckLandingQueue(tasks: readonly Readonly<Task>[], active: { has(id: string): boolean }) {
  const activeFirst = (a: Task, b: Task) => Number(active.has(b.id)) - Number(active.has(a.id));
  const landings = tasks.filter(task => task.state === 'landing').sort((a, b) => activeFirst(a, b) || landingOrder(a, b));
  const reservations = new Map<string, Task>();
  const ahead = (landing: Task, check: Task) =>
    active.has(landing.id) || landingQueuedAt(landing) <= check.base_check_priority!;
  const held = (landing: Task) => {
    const check = reservations.get(landing.project);
    return check && check.id !== landing.id &&
      (check.state !== 'checking' || active.has(check.id) || !ahead(landing, check));
  };
  const nextLanding = new Map<string, Task>();
  for (const task of landings) {
    if ((active.has(task.id) || !held(task)) && !nextLanding.has(landingKey(task))) nextLanding.set(landingKey(task), task);
  }
  return { nextLanding, held, line(task: Task) {
    return landings.filter(other => landingKey(other) === landingKey(task)).sort((a, b) =>
      activeFirst(a, b) || Number(Boolean(held(a))) - Number(Boolean(held(b))));
  }, wait(task: Task) {
    if (task.state === 'landing' && held(task)) return reservations.get(task.project)?.state === 'ready'
      ? 'Waiting for the task first in line to be accepted.' : 'Waiting for the task first in line to finish checking or land.';
  } };
}

function landingDoc(project: Project, file: string) {
  const name = basename(file);
  const extension = extname(name).toLowerCase();
  const path = relative(project.subdir || '.', file);
  return (/^(README|CHANGELOG)/i.test(name) && ['', '.md', '.markdown', '.txt', '.rst', '.adoc'].includes(extension)) ||
    (/\.md$/i.test(file) && (file.startsWith('docs/') || path.startsWith('docs/') ||
      (project.docs_folders ?? []).some(folder => path.startsWith(folder + '/'))));
}

export function sharedFileCanHold(project: Project, file: string) {
  return !landingDoc(project, file) &&
    !(project.subdir && landingDoc(project, join(project.subdir, file)));
}

export async function revertLandingProblem(store: ForemanStore, reverts: NonNullable<Task['reverts']>) {
  const original = await store.getTask(reverts.task);
  if (original.build && original.feature_work?.action !== 'finish' || original.undone || original.landed_commit !== reverts.commit) {
    return 'The original landing changed or went out in a build. Make a new task to prepare the undo.';
  }
}

// A batch lands on the project base, so feature stories and feature work land one by one.
const batchEligible = (task: Task) => !task.reverts && !task.feature && !task.feature_work && !task.proposal_id && !task.merge_review &&
  task.landing?.verify_head !== null && !task.landing?.review_head && !task.landing?.isolate && !task.landing?.conflict && !task.landing?.batch && !task.landing?.docs_resolved && !task.landing?.resolved_files &&
  !task.gates?.some(gate => gate.status === 'overridden') && !task.trying?.running && !task.secrets?.sent_back &&
  Boolean(task.base && task.branch && task.worktree);

async function scanLandingSecrets(store: ForemanStore, task: Task, tip: string, signal: AbortSignal, fetched?: string) {
  const range = `${task.base}..${tip}` + (fetched ? ` ^${fetched}` : '');
  return scanCommits(task.worktree!, task.base!, range, task.secrets?.allowed ?? [], signal, await store.path('cache', 'secret-scan'));
}

function clearedSecretsGate(task: Task, skipped?: true, squashed?: boolean) {
  if (skipped) return secretsGate('skipped', secretsSkipped);
  const previous = task.secrets?.allowed?.length && task.gates?.find(g => g.key === 'secrets' && g.status === 'passed');
  return previous || secretsGate('passed', squashed ? 'Secrets check passed: gitleaks found nothing in the changes ready to land.' : secretsPassed);
}

async function recordSecretsCheck(host: Pick<LandingHost, 'event'>, id: string, gate: Gate) {
  await host.event(id, gate.status === 'skipped' ? 'gate-skipped' : 'check-passed', gate.detail, { gate: gate.key });
}

export async function landBatch(host: LandingHost, ctx: Context, project: Project, first: Task): Promise<boolean> {
  const limit = (await host.store.readSettings()).landing_batch_size ?? 4;
  if (!first.landing?.batch && (limit < 2 || !batchEligible(first))) return false;
  const tasks = await host.store.listTasks();
  const { held } = baseCheckLandingQueue(tasks, host.active);
  const queue = tasks.filter(task => landingKey(task) === landingKey(first) && task.state === 'landing' &&
    (first.landing?.batch ? task.landing?.batch?.tip === first.landing.batch.tip
      : !held(task) && landingPriority(task) === landingPriority(first))).sort((a, b) =>
    Number(b.id === first.id) - Number(a.id === first.id) || landingOrder(a, b));
  if (queue[0]?.id !== first.id || !first.landing?.batch && queue.length < 2) return false;

  const signal = ctx.controller.signal;
  const repo = (args: string[]) => git(project.repo, args, signal);
  let copy: string | undefined;
  let pushed = false;
  let pushing = false;
  let receiptTip: string | undefined;
  let running: Task[] = [];
  const sameAcceptance = (current: Task, task: Task) => current.state === 'landing' && landingQueuedAt(current) === landingQueuedAt(task) &&
    current.worktree === task.worktree && current.branch === task.branch && current.base === task.base;
  const setAside = async (task: Task, landing: NonNullable<Task['landing']>, type: string, text: string) => {
    await host.store.updateTask(task.id, current => {
      if (!sameAcceptance(current, task)) throw new Interrupted('The owner changed the task.');
      return { ...current, landing_queued_at: landingQueuedAt(task), landing: { ...landing, verify_head: task.landing?.verify_head } };
    });
    clearBatch([task.id]);
    await host.event(task.id, type, text);
    await host.store.activity(task.id, 'Waiting to land on its own.', true);
  };
  try {
    const base = project.base || (await resolveBase(project.repo, signal)).name;
    const ref = 'refs/heads/' + base;
    const remotes = (await repo(['remote'])).split('\n').filter(Boolean);
    const configured = await repo(['config', '--get', `branch.${base}.remote`]).catch(() => '');
    const remote = remotes.includes(configured) ? configured : remotes.includes('origin') ? 'origin' : remotes[0];
    if (!remote) return false;
    // A worktree-local ref gives the checks and the push the same base even during other fetches.
    copy = await temporaryCopy(host.store, project, 'landing');
    await jobScope.run({ store: host.store, project: project.id, kind: 'prepare', rank: 1 },
      () => repo(['worktree', 'add', '--detach', copy!, first.base ?? 'HEAD']));
    const run = (args: string[]) => {
      const command = () => git(copy!, args, signal);
      const [kind] = args;
      return kind === 'merge' || kind === 'push'
        ? jobScope.run({ store: host.store, project: project.id, kind, resource: project.repo + ':' + base }, command)
        : command();
    };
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
          await host.store.updateTask(task.id, current => ({ ...current, landing: { checks_pending: true, isolate: true, verify_head: task.landing?.batch?.source } }));
        }
      }
      return landed;
    }

    let members: { task: Task; source: string; commit: string; secrets: Gate }[] = [];
    const squash = async (task: Task, source: string, secrets: Gate) => {
      const parent = members.at(-1)?.commit ?? fetched;
      try {
        await run(['merge', '--squash', '--no-commit', source]);
      } catch (error) {
        signal.throwIfAborted();
        const files = (await run(['diff', '--name-only', '--diff-filter=U', '-z'])).split('\0').filter(Boolean);
        if (!files.length) throw error;
        await run(['reset', '--hard', parent]);
        const related = (await run(['--literal-pathspecs', 'log', '--format=%H', `${fetched}..${parent}`, '--', ...files])).split('\n');
        const siblings = members.filter(({ commit }, i) => related.includes(commit) && commit !== members[i - 1]?.commit).map(item => item.task.id);
        await setAside(task, { checks_pending: true, conflict: true }, 'landing-batch-dropped',
          `Dropped from the batch: ${files.join(', ')} also changed ${siblings.length ? `in ${siblings.join(', ')}` : `on ${base}`}. It will land on its own and the merge agent will combine the changes.`);
        return;
      }
      // Match the single-task landing: an already included change needs no empty commit.
      if (await run(['diff', '--cached', '--name-only'])) {
        await run(['commit', '-m', `${task.jira_key ? `${task.jira_key}: ` : ''}${task.title}`, '-m', `Foreman task ${task.id}`]);
      }
      members.push({ task, source, commit: await run(['rev-parse', 'HEAD']), secrets });
    };
    if ((await withheldInTree(project, copy, fetched, signal)).length) return false;
    await run(['reset', '--hard', fetched]);
    for (const task of queue.slice(0, limit)) {
      if (!batchEligible(task) || host.recovering.has(task.id) || (task.id !== first.id && host.active.has(task.id)) || host.chats.has(`task:${task.id}`)) break;
      await ensureWorktree(project, task, signal, host.store);
      const from = (args: string[]) => git(task.worktree!, args, signal);
      if (await from(copyStatus) || await from(['rev-parse', '-q', '--verify', 'MERGE_HEAD']).catch(() => '')) break;
      const source = await from(['rev-parse', 'HEAD']);
      if (task.landing?.verify_head && source !== task.landing.verify_head) break;
      if ((await withheldInTree(project, task.worktree!, source, signal, fetched)).length) break;
      const scan = await scanLandingSecrets(host.store, task, source, signal, fetched).catch(() => undefined);
      signal.throwIfAborted();
      if (!scan || scan.findings?.length) break;
      await squash(task, source, clearedSecretsGate(task, scan.skipped));
    }
    if (members.length < 2) return false;

    const showBatch = async () => {
      clearBatch(running.map(task => task.id));
      running = members.map(item => item.task);
      markBatch(running.map(task => task.id));
      for (const task of running) await host.store.activity(task.id, batchWait(task) ?? 'Landing the remaining task from the batch.', true);
    };
    const checkPrefix = async (count: number): Promise<BatchCheck | undefined> => {
      const tip = members[count - 1].commit;
      try {
        if (await run(['rev-parse', 'HEAD']) !== tip) await run(['reset', '--hard', tip]);
        const start = Date.now();
        const deferred = members.slice(0, count).flatMap(member => member.task.gates?.filter(g => g.deferred_command) ?? []);
        const candidate = { ...first, worktree: copy!, base: fetched, lane: undefined, gates: deferred, lockfiles: undefined, landing: { checks_pending: true } };
        const testBase = await run(['merge-base', '--octopus', fetched, ...new Set(members.slice(0, count).map(({ task }) => task.base!))]);
        const { files: inputs, error } = await checkFiles(project, candidate, signal, () => changedFilesFrom(candidate, testBase, project.subdir, signal));
        const checks = await host.checks(ctx, project, await workdir(copy!, project.subdir), base, 'landing-batch', inputs, { candidate, strict: true, testBase, sources: members.slice(0, count).map(member => member.source) });
        if (error) throw error;
        const failure = checks.find(check => check.exit);
        if (failure?.output.startsWith("The check itself couldn't run:") || failure?.headline?.startsWith(checkSetupStop) ||
            await run(['rev-parse', 'HEAD']) !== tip || await run(['status', '--porcelain', '--untracked-files=no'])) return;
        return { checked: checks.length > 0, test_ms: Date.now() - start, failure };
      } catch (error) {
        if (signal.aborted && !(signal.reason instanceof BudgetStop)) throw signal.reason;
        if (error instanceof Interrupted || error instanceof Environment || error instanceof MachineStillBusy) throw error;
      }
    };
    await showBatch();
    let result = await checkPrefix(members.length);
    while (result?.failure) {
      const culprit = await narrowBatch(members.length, checkPrefix, result.failure);
      if (!culprit) { result = undefined; break; }
      signal.throwIfAborted();
      const { task } = members[culprit.index];
      const siblings = members.filter(item => item.task.id !== task.id).map(item => item.task.id);
      const check = firstLine(culprit.failure.headline || culprit.failure.output || culprit.failure.command).replace(/^FAIL /, '');
      await setAside(task, { checks_pending: true, isolate: true, batch_with: siblings }, 'landing-batch-dropped', siblings.length
        ? `Dropped from the batch: ${check} failed when it was tested together with ${siblings.join(', ')}. Foreman will check it on its own on top of the others.`
        : `Dropped from the batch: ${check} failed. Foreman will check this task on its own.`);
      const wasLast = culprit.index === members.length - 1;
      members.splice(culprit.index, 1);
      if (!members.length) return false;
      if (wasLast) {
        result = culprit.passed;
      } else {
        const rest = members;
        members = [];
        await run(['reset', '--hard', fetched]);
        for (const { task, source, secrets } of rest) await squash(task, source, secrets);
        if (!members.length) return false;
      }
      await showBatch();
      if (!wasLast) result = await checkPrefix(members.length);
    }
    const tip = members.at(-1)!.commit;
    if (!result) {
      for (const { task } of members) {
        await setAside(task, { checks_pending: true, isolate: true }, 'landing-batch-retry',
          'Foreman could not use the combined check results. It will check this task on its own.');
      }
      signal.throwIfAborted();
      return false;
    }
    const { test_ms, checked } = result;
    const ids = members.map(item => item.task.id);
    for (const { task, commit, source, secrets } of members) {
      await host.store.updateTask(task.id, current => {
        if (!sameAcceptance(current, task)) throw new Interrupted('The owner changed the task.');
        return { ...current, gates: withSecretsGate(current.gates, secrets), landing_queued_at: landingQueuedAt(task),
          landing: { checks_pending: false, batch: { commit, source, tip, members: ids, test_ms, checked } } };
      });
      receiptTip = tip;
      await recordSecretsCheck(host, task.id, secrets);
    }
    // Validate the accepted branches together before publishing their shared tip.
    const lockAndPush = async (index: number): Promise<void> => {
      const member = members[index];
      if (!member) {
        await host.task(ctx);
        pushing = true;
        await run(['push', remote, `${tip}:${ref}`]);
        pushed = true;
        return;
      }
      await withLock(join(host.store.root, member.task.id), async () => {
        const current = await host.store.getTask(member.task.id);
        if (!sameAcceptance(current, member.task) || current.landing?.batch?.tip !== tip ||
            await git(current.worktree!, ['rev-parse', 'HEAD'], signal) !== member.source ||
            await git(current.worktree!, copyStatus, signal)) throw new Interrupted('The accepted copy changed.');
        await lockAndPush(index + 1);
      });
    };
    await lockAndPush(0);
    for (const { task } of members) await finishBatchLanding(host, project, await host.store.getTask(task.id), base);
    return members.some(member => member.task.id === first.id);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Environment || error instanceof MachineStillBusy) throw error;
    if (error instanceof Interrupted && !pushing) {
      if (receiptTip) for (const task of running) await host.store.updateTask(task.id, current =>
        sameAcceptance(current, task) && current.landing?.batch?.tip === receiptTip ? { ...current, landing: task.landing } : current);
      throw error;
    }
    const network = landingNetworkLine(error);
    if (!pushed && network) {
      await host.move(ctx, 'stuck', `${pushing ? 'The push was rejected:' : "Couldn't merge:"} ${firstLine(network)}.`);
      return true;
    }
    // A prepared receipt is reconciled against the remote before any retry can push.
    if (pushed || receiptTip || (await host.store.getTask(first.id)).landing?.batch) throw new Interrupted('Rechecking the landing batch.');
    await host.event(first.id, 'landing-batch-skipped', `Landing separately: ${firstLine(error)}.`);
    return false;
  } finally {
    clearBatch(running.map(task => task.id));
    for (const task of running) {
      const current = await host.store.getTask(task.id).catch(() => undefined);
      if (current && sameAcceptance(current, task) && !current.landing?.conflict && !current.landing?.isolate) {
        await host.store.activity(task.id, 'Waiting for landing to resume.', true).catch(() => {});
      }
    }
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
  const minutes = (batch.test_ms / 60000).toFixed(1);
  const checks = batch.checked ? `Checks ran once (${minutes} min).` : 'This project had no checks to run.';
  await host.store.transition(task.id, 'landed', undefined, { state: 'landing' }, { landed: {
    commit: batch.commit, members: batch.members, test_ms: batch.test_ms,
    text: others.length ? `Landed together with ${others.join(' and ')}. ${checks}` : `Landed after the batch check (${minutes} min).`,
  } });
  if (last) void prunePrepared(host.store, project.id).catch(error => host.store.changes.emit('warning', firstLine(error)));
}

export interface Check { gate: string; sorted?: string; headline?: string; command: string; exit: number; output: string; environment?: string }

interface TaskLandingHost extends Pick<LandingHost, 'store' | 'task' | 'event'> {
  checks(ctx: Context, project: Project, cwd: string, base: string, origin: 'landing-check', newFiles?: string[], options?: { strict: boolean; testBase?: string; fetched?: string }): Promise<Check[]>;
  save(ctx: Context, update: (task: Task) => Task): Promise<Task>;
  move(ctx: Context, action: 'stuck' | 'ready' | 'landed', note?: string): Promise<Task>;
  resolveConflict(ctx: Context, project: Project, task: Task, base: string, files: string[], beforeCommit?: (resolvedFiles?: string[]) => Promise<void>, options?: { resume?: boolean }): Promise<boolean>;
  reviewText(root: string, file: string): Promise<Buffer>;
  featureUpdates: FeatureUpdates;
  isControlError(error: unknown): boolean;
}

export type MergeHost = Pick<TaskLandingHost, 'store' | 'save' | 'move' | 'event' | 'reviewText' | 'resolveConflict'>;

export async function resumeMerge(host: MergeHost, ctx: Context, task: Task, base: string, { keepMerge = false } = {}): Promise<Task | undefined> {
  const signal = ctx.controller.signal, isolate = task.landing?.isolate;
  const run = (args: string[]) => git(task.worktree!, args, signal);
  const stop = (reason: string) => host.move(ctx, 'stuck', reason);
  const review = task.merge_review;
  if (keepMerge && !review?.approved) {
    if (!review) return task;
    return host.save(ctx, current => ({ ...current, merge_review: undefined,
      landing: { ...current.landing, checks_pending: true, review_head: review.head } }));
  }
  if (review?.approved) {
    const matches = await (async () => {
      if (await run(['rev-parse', 'HEAD']) !== review.head || await run(['rev-parse', 'MERGE_HEAD']) !== review.incoming || digest(await run(['ls-files', '-s', '-z'])) !== review.index) return false;
      for (const [i, file] of review.files.entries()) if (digest(await host.reviewText(task.worktree!, file)) !== review.hashes[i]) return false;
      return true;
    })().catch(() => false);
    let stagedMatches = matches;
    if (matches) {
      const dir = join(dirname(await host.store.taskFile(task.id)), 'merge-review');
      await run(['--literal-pathspecs', 'add', '--', ...review.files]);
      for (const [i, file] of review.files.entries()) {
        const snapshot = await safePath(dir, i + '.proposed');
        const expected = await run(['hash-object', '--path=' + file, '--', snapshot]);
        const entry = await run(['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', file]);
        const mode = (await lstat(snapshot)).mode & 0o100 ? '100755' : '100644';
        if (entry !== `${mode} ${expected} 0\t${file}\0` || digest(await readFile(snapshot)) !== review.hashes[i]) stagedMatches = false;
      }
    }
    if (!stagedMatches) {
      await host.save(ctx, current => ({ ...current, merge_review: { ...review, approved: false } }));
      const advice = await mergeHead(task.worktree!, signal) ? ' ' + mergeRetryAdvice(base) : '';
      await stop("The proposed resolution changed after you reviewed it. Press Try again for a new proposal, or choose I'll resolve it myself." + advice); return undefined;
    }
    if (await run(['ls-files', '-u'])) throw new Error('Unmerged files remain after staging the approved resolution');
    task = await host.save(ctx, current => ({ ...current, merge_review: undefined }));
    await host.event(ctx.id, 'landing-resolved', `Staged the approved resolution for ${review.files.join(', ')}.`);
  } else if (review || task.landing?.review_head) {
    const head = review?.head ?? task.landing!.review_head!;
    if (await run(['rev-parse', 'HEAD']) !== head) throw new Error('The task branch moved during review. Restore the reviewed task commit before retrying');
    const saved = await abortMergeSafely(host.store, task, signal);
    if (saved) await host.event(ctx.id, 'landing-merge', `The earlier edits are saved in ${saved.patch} and ${saved.ref}. Starting the merge again.`);
    task = await host.save(ctx, current => ({ ...current, merge_review: undefined, landing: { checks_pending: true, isolate, resolved_files: current.landing?.resolved_files } }));
  }
  const conflicts = !keepMerge && await run(['diff', '--name-only', '--diff-filter=U']);
  if (conflicts) {
    const saved = await abortMergeSafely(host.store, task, signal);
    if (!saved) throw new Error('There are unresolved files in the task copy without a merge in progress');
    await host.event(ctx.id, 'landing-merge', `The earlier edits are saved in ${saved.patch} and ${saved.ref}. Starting the merge again from the latest ${base}.`);
  }
  if (await mergeHead(task.worktree!, signal)) await run(['commit', '--no-edit']);
  return task;
}

export function codeGates(project: Project, task: Task, files: string[]): Gate[] {
  const gates = requiredGates(project, task, files);
  if (project.standing_spec && task.spec_code && (task.lane === 'fast' || task.plan.startsWith('Quick change:')) && !gates.some(g => g.key === 'review'))
    gates.push({ key: 'review', name: 'Adversarial review', why: 'The coder reported a behaviour change for the standing spec.', status: 'pending', detail: '', rounds: 0 });
  return gates;
}

export function gatesForChecking(project: Project, task: Task, files: string[]): Gate[] {
  const gates = codeGates(project, task, files);
  const landingFix = task.worker!.landing_fix;
  if (landingFix && !gates.some(g => g.key === landingFix.gate)) {
    const gate = task.gates?.find(g => g.key === landingFix.gate) ??
      requiredGates(project, { ...task, lane: undefined }, files).find(g => g.key === landingFix.gate);
    if (gate) gates.push({ ...gate, rounds: 0, status: 'pending' });
  }
  return gates;
}

export async function landTask(host: TaskLandingHost, ctx: Context, project: Project, task: Task): Promise<void> {
  const signal = ctx.controller.signal;
  const filteredChecks = project.checks.some(command => landingRequired(project, task, command));
  const feature = task.feature_work;
  const syncing = feature?.action === 'sync', finishing = feature?.action === 'finish';
  let base = project.base ?? '';
  const isolate = Boolean(task.landing?.isolate), batch_with = task.landing?.batch_with;
  const stop = async (reason: string, statusSignal = signal) => {
    const inProgress = !landingNetworkLine(reason) && task.worktree && await mergeHead(task.worktree, statusSignal).catch(() => '');
    await host.move(ctx, 'stuck', inProgress ? reason + ' ' + mergeRetryAdvice(base || 'the base branch') : reason);
  };
  const secretsClear = async (fetched?: string) => {
    const run = (args: string[]) => git(task.worktree!, args, signal);
    const parent = fetched ?? task.base!;
    const historyAdvice = async (branch: string, path: string) => {
      const pathspec = `:(literal)${path}`;
      const history = await run(['--no-replace-objects', 'log', '--no-show-signature', '--full-history', '-z', '--format=%H %P', `${parent}..HEAD`, '--', pathspec]);
      const commits: string[] = [];
      for (const entry of history.split('\0').filter(Boolean)) {
        const [commit, ...parents] = entry.split(' ');
        // A combined diff lists the file only if the merge changed it relative to every parent.
        if (parents.length > 1 && !await run(['--no-replace-objects', 'diff-tree', '-c', '-r', '--no-commit-id', '--name-only', '-z', '--no-renames',
          '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', commit, '--', pathspec])) continue;
        commits.push(commit);
      }
      if (!commits.length) return withheldBaseAdvice;
      const remote = await run(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}^{commit}`]).catch(error => {
        if (error.message !== 'git rev-parse failed') throw error;
        return '';
      });
      let pushed = 0;
      if (remote) for (const commit of commits) {
        const ancestor = await run(['--no-replace-objects', 'merge-base', '--is-ancestor', commit, remote]).then(() => true, error => {
          if (error.message !== 'git --no-replace-objects failed') throw error;
          return false;
        });
        if (ancestor) pushed++;
      }
      return withheldHistoryAdvice(branch, pushed === 0 ? 'local' : pushed === commits.length ? 'pushed' : 'partly');
    };
    let squash: { head: string; tree: string; commit: string } | undefined;
    let scan;
    try {
      const [tracked] = await withheldInTree(project, task.worktree!, 'HEAD', signal, parent);
      if (tracked) {
        const path = join(project.subdir, tracked);
        let advice = "Remove it from the task's commits, then choose Try again.";
        if (feature) advice = await historyAdvice(feature.branch, path);
        else if (await run(['--no-replace-objects', 'cat-file', '-e', `${parent}:${path}`]).then(() => true, () => false)) {
          const changed = await run(['--no-replace-objects', 'diff', '--name-only', '--no-renames', '--no-ext-diff', '--no-textconv',
            '--ignore-submodules=none', parent, 'HEAD', '--', `:(literal)${path}`]);
          advice = changed ? withheldEditedAdvice(path, parent) : withheldBaseAdvice;
        }
        await stop(`A withheld shared file is tracked in the task copy: ${tracked}. Agents may not read it. ${advice}`);
        return false;
      }
      const [earlier] = await withheldInTaskHistory(project, task.worktree!, parent, signal);
      if (earlier && feature) {
        const advice = await historyAdvice(feature.branch, join(project.subdir, earlier));
        await stop(`An earlier commit on this feature branch contains ${earlier}, which agents may not read. ${advice}`);
        return false;
      }
      if ((task.secrets?.sent_back || earlier) && !feature) {
        // Scan the tree that will land so a deletion can clear a finding from discarded commits.
        const head = await run(['rev-parse', 'HEAD']);
        await run(['merge-base', '--is-ancestor', parent, head]);
        const tree = await run(['rev-parse', head + '^{tree}']);
        const title = `${task.jira_key ? `${task.jira_key}: ` : ''}${task.title}`;
        const commit = await run(['commit-tree', tree, '--no-gpg-sign', '-p', parent, '-m', title, '-m', `Foreman task ${task.id}`]);
        squash = { head, tree, commit };
      }
      scan = await scanLandingSecrets(host.store, task, squash?.commit ?? 'HEAD', signal, fetched);
    } catch (error) {
      signal.throwIfAborted();
      await stop(error instanceof SecretScanError ? error.message : "The secrets scan couldn't run. Try again.");
      return false;
    }
    if (scan.findings?.length) {
      const found = scan.findings;
      const gate = secretsGate('failed', secretsFindingText(found));
      task = await host.save(ctx, current => ({ ...current, secrets: { ...current.secrets, found }, gates: withSecretsGate(current.gates, gate) }));
      await stop(secretsStopText(found));
      return false;
    }
    if (squash && !fetched) {
      // A local-only landing keeps the task branch, so point it at the squashed commit.
      try { await run(['update-ref', 'HEAD', squash.commit, squash.head]); }
      catch {
        signal.throwIfAborted();
        await stop("Couldn't merge: Foreman could not save the scanned commit on the task branch. Try again.");
        return false;
      }
    }
    const gate = clearedSecretsGate(task, scan.skipped, Boolean(squash));
    task = await host.save(ctx, current => ({ ...current, gates: withSecretsGate(current.gates, gate) }));
    await recordSecretsCheck(host, task.id, gate);
    return { tree: squash?.tree };
  };
  const checkStopped = async (check: Check, baseCommit: string) => {
    if (check.headline?.startsWith(checkSetupStop)) return stop(check.headline);
    if (!feature && !task.kind && !task.reverts && !task.proposal_id && check.sorted) {
      const extra = `The check failed after merging newer work.\n${check.command}\n${check.output}\n${check.sorted}\nFix this task's code or the affected tests so that both this task's change and the merged work hold.`;
      await host.save(ctx, current => ({ ...current, landing: { checks_pending: true, isolate, batch_with,
        docs_resolved: current.landing?.docs_resolved,
        resolved_files: current.landing?.docs_resolved?.length ? current.landing.resolved_files : undefined,
        failed_check: { gate: check.gate, failure: check.output, extra, base: baseCommit, command: check.command, batch_with } } }));
    }
    const name = task.gates?.find(gate => gate.key === check.gate)?.name ??
      requiredGates(project, { ...task, lane: undefined }, []).find(gate => gate.key === check.gate)?.name ?? check.command;
    await stop(`${landingCheckStop} ${name} failed. ${(check.headline ?? firstLine(check.output || check.command)).replace(/[.!]+$/, '')}.${batchFailureContext(batch_with)}`);
  };
  // Keep the check pending through fetch failures. Foreman's own commits can then survive a restart.
  const beginUpdates = async () => {
    if (task.landing?.verify_head) task = await host.save(ctx, current => ({ ...current, landing: { ...current.landing!, verify_head: undefined } }));
  };
  try {
    if (task.landing?.verify_head === null) {
      await host.move(ctx, 'stuck', 'Foreman has no record of the reviewed commit. Choose Try again to send the task back through checks.');
      return;
    }
    await ensureWorktree(project, task, signal, host.store);
    if (task.landing?.verify_head) {
      const head = await git(task.worktree!, ['rev-parse', 'HEAD'], signal);
      const changed = head !== task.landing.verify_head ? 'It is on a different commit.'
        : await git(task.worktree!, copyStatus, signal) ? 'It has staged or uncommitted changes.' : '';
      if (changed) {
        const advice = finishing ? 'Commit or set aside any edits in the feature copy. ' : '';
        await host.move(ctx, 'stuck', `The task copy changed after review. ${changed} ${advice}Choose Try again to send it back through checks.`);
        return;
      }
    }
    await shareFiles(project, task.worktree!, oncePerRun(ctx, text => host.event(ctx.id, 'share', text)), false, host.store);
    if (!base) {
      try { base = (await git(task.worktree!, ['symbolic-ref', 'refs/remotes/origin/HEAD'], signal)).replace('refs/remotes/origin/', ''); } catch {}
      if (!base) for (const name of ['main', 'master']) {
        try { await git(task.worktree!, ['show-ref', '--verify', `refs/heads/${name}`], signal); base = name; break; } catch {}
      }
    }
    if (!base) throw new Error('No base branch was found');
    const remotes = (await git(task.worktree!, ['remote'], signal)).split('\n').filter(Boolean);
    let remote = '';
    try { remote = await git(task.worktree!, ['config', '--get', `branch.${base}.remote`], signal); } catch {}
    if (task.feature || feature || task.reverts && (await host.store.getTask(task.reverts.task)).feature_work?.action === 'finish') {
      if (!remotes.includes('origin')) throw new Error('The feature needs its branch on origin');
      remote = 'origin';
    } else if (!remotes.includes(remote)) remote = remotes.includes('origin') ? 'origin' : remotes[0] ?? '';
    if (remote) {
      await host.event(ctx.id, 'landing-merge', `Merging with the latest ${base}.`);
      const run = (args: string[]) => git(task.worktree!, args, signal);
      let fetchedTip: Promise<string> | undefined;
      const fetchTip = () => fetchedTip ??= feature ? featureHead(project.repo, base, signal) : (async () => {
        await landingCommand(host.store, ctx.id, 'fetch', () => run(['fetch', '--no-tags', remote, `refs/heads/${base}`]));
        return run(['rev-parse', 'FETCH_HEAD']);
      })();
      const clearDocsResolution = () => host.save(ctx, current => {
        const { docs_resolved, resolved_files, ...landing } = current.landing!;
        return { ...current, landing: { ...landing, docs_resolution_tree: undefined,
          resolved_files: [...new Set([...(resolved_files ?? []), ...(docs_resolved ?? [])])] } };
      });
      const incoming = await mergeHead(task.worktree!, signal);
      let prepared: string[] | undefined;
      let stagedByAgent = false;
      if (incoming) {
        const fetched = await fetchTip();
        prepared = await preparedResolution(task, project, fetched, signal);
        // A restart can find the agent's staged resolution before its merge commit.
        stagedByAgent = Boolean(prepared?.length === 0 && incoming === task.merged_base && !task.merge_review && task.landing?.docs_resolution_tree &&
          await run(['write-tree']) === task.landing.docs_resolution_tree);
        if (task.landing?.docs_resolved?.length && !stagedByAgent) task = await clearDocsResolution();
        const approvalChanged = task.merge_review?.approved && fetched === incoming &&
          (!prepared || prepared.some(file => !task.merge_review!.files.includes(file)));
        if (!prepared || approvalChanged) {
          const saved = await abortMergeSafely(host.store, task, signal);
          if (!saved) throw new Error('The unfinished merge disappeared before Foreman could save it');
          task = await host.save(ctx, current => ({ ...current, merge_review: undefined,
            landing: { ...current.landing, checks_pending: true, review_head: undefined, lock_merge_pending: undefined } }));
          const why = fetched !== incoming ? `The latest ${base} moved since the prepared resolution` : 'The unfinished merge could not be trusted';
          if (approvalChanged) {
            await stop(`The proposed resolution changed after you reviewed it. The earlier edits are saved in ${saved.patch} and ${saved.ref}. Press Try again for a new proposal.`);
            return;
          }
          await host.event(ctx.id, 'landing-merge', `${why}. The earlier edits are saved in ${saved.patch} and ${saved.ref}. Starting the merge again.`);
        }
      }
      const approved = prepared && task.merge_review?.approved;
      const resumed = await resumeMerge(host, ctx, task, base, { keepMerge: Boolean(prepared) });
      if (!resumed) return;
      task = resumed;
      const target = syncing ? feature.branch : base;
      if (feature && target === (syncing ? base : feature.branch)) throw new Error('The feature and base must be different branches');
      if (syncing) {
        const tip = await featureHead(project.repo, target, signal);
        if (tip !== task.base) {
          await run(['merge', '--ff-only', tip]).catch(async error => {
            const common = await run(['merge-base', tip, 'HEAD']);
            if (common !== tip) throw error;
          });
          task = await host.save(ctx, current => ({ ...current, base: tip }));
        }
      }
      merge: {
        const fetched = await fetchTip();
        await beginUpdates();
        if (finishing) {
          if (task.landed_commit && await run(['merge-base', task.landed_commit, fetched]) === task.landed_commit) break merge;
          if (await featureHead(project.repo, feature.branch, signal) !== feature.tip) {
            await stop('The feature branch moved while finishing. Cancel this review and choose Finish feature again.');
            return;
          }
        }
        if (task.proposal_head && task.base !== fetched) {
          const files = await applyingProposalPaths(host.store, project, task);
          if (files.length && await run(['--literal-pathspecs', 'diff', '--name-only', '-z', task.base!, fetched, '--', ...files])) {
            const head = await run(['rev-parse', 'HEAD']);
            if (![task.proposal_head, fetched].includes(head) || await run(['status', '--porcelain'])) {
              await stop('A file changed since this proposal and the task copy also has changes. Open the task copy and set aside your changes before refreshing the approvals.');
              return;
            }
            task = await prepareProposal({ store: host.store, save: host.save }, ctx, project, task, fetched);
          }
        }
        let changes = false;
        try { await git(task.worktree!, ['merge-base', '--is-ancestor', fetched, 'HEAD'], signal); } catch { changes = true; }
        // Persist before merging: checks must still run after a conflict or a restart.
        if (changes) {
          task = await host.save(ctx, task => ({ ...task, merged_base: fetched, landing: {
            ...task.landing, checks_pending: true, isolate, docs_resolution_tree: stagedByAgent ? task.landing?.docs_resolution_tree : undefined
          } }));
        }
        const continuing = Boolean(prepared?.length && !approved);
        let files = continuing ? prepared! : [];
        if (!prepared) {
          try {
            await landingCommand(host.store, ctx.id, 'merge', () => run(['merge', '--no-edit', fetched]), { project: project.id, branch: project.repo + ':' + task.branch });
          } catch (error) {
            if (error instanceof Environment) throw error;
            files = (await run(['diff', '--name-only', '--diff-filter=U', '-z'])).split('\0').filter(Boolean);
            if (!files.length) throw error;
            if (task.landing?.docs_resolved?.length && !files.every(file => landingDoc(project, file))) {
              task = await clearDocsResolution();
            }
          }
        } else if (!prepared.length) {
          // The agent or "Mark resolved" may have already staged every resolution.
          await run(['commit', '--no-edit']);
        }
        if (files.length) {
          // Save the review requirement before committing so a restart preserves it.
          let resolvedFiles = files;
          const beforeCommit = async (resolved = files) => {
            resolvedFiles = resolved;
            if (feature || !resolved.length) return;
            const docs = task.landing?.docs_resolved ?? [];
            const prior = task.landing?.resolved_files ?? [];
            const docs_resolved = !continuing && !task.low_risk && task.accepted_change &&
              files.every(file => landingDoc(project, file)) && prior.every(file => docs.includes(file))
              ? [...new Set([...docs, ...files])] : undefined;
            const docs_resolution_tree = docs_resolved ? await run(['write-tree']) : undefined;
            task = await host.save(ctx, current => ({ ...current, landing: { ...current.landing, checks_pending: true,
              resolved_files: [...new Set([...prior, ...docs, ...resolved])], docs_resolved, docs_resolution_tree } }));
          };
          if (!await host.resolveConflict(ctx, project, task, base, files, beforeCommit, { resume: continuing })) return;
          const resolution = !resolvedFiles.length ? 'Foreman regenerated the conflicted lockfiles.' : continuing ? 'Foreman finished the prepared merge.' : 'An agent merged both changes.';
          const next = feature || !resolvedFiles.length ? 'Checks are running again.'
            : task.landing?.docs_resolved?.length
              ? "After checks pass, Foreman lands it if this task's own change outside the resolved documents is unchanged, or returns it to Ready for you to review."
              : "After checks pass, Foreman lands it if this task's own change is unchanged, or returns it to Ready for you to review.";
          await host.event(ctx.id, 'landing-resolved', `The latest ${base} changed the same file${files.length > 1 ? 's' : ''} (${files.join(', ')}). ${resolution} ${next}`);
        }
        let featureChecks: NonNullable<NonNullable<Task['feature_work']>['checks']> = [];
        if (feature || isolate || task.landing?.checks_pending || filteredChecks || fullSuite(project)) {
          // Related tests include upstream changes since the task's check or the last landing attempt.
          const since = fullSuite(project) ? task.base : undefined;
          const files = task.landing?.checks_pending ? undefined : [];
          const checks = await host.checks(ctx, project, await workdir(task.worktree!, project.subdir), base, 'landing-check', files, { strict: Boolean(feature) || isolate, testBase: since, fetched });
          if (finishing) {
            const names = new Map(requiredGates(project, task, []).map(gate => [gate.key, gate.name]));
            if (fullSuite(project)) names.set('tests', 'Full test suite');
            featureChecks = checks.map(check => ({ name: names.get(check.gate) ?? check.gate, passed: check.exit === 0 }));
          }
          const failed = checks.find(check => check.exit);
          if (finishing && (failed || feature.checks?.some(check => !check.passed))) {
            await host.save(ctx, current => ({ ...current,
              feature_work: { ...feature, checks: featureChecks, checked_at: new Date().toISOString() }
            }));
          }
          if (failed) { await checkStopped(failed, fetched); return; }
          task = await host.save(ctx, task => ({ ...task, landing: { checks_pending: false, isolate, batch_with, resolved_files: task.landing?.resolved_files, docs_resolved: task.landing?.docs_resolved } }));
        }
        task = await host.task(ctx);
        const docs = task.landing?.docs_resolved;
        if (task.landing?.resolved_files?.length) {
          const kept = await keepAcceptance(host, ctx, fetched, base, docs);
          task = await host.save(ctx, current => ({ ...current, base: fetched, merged_base: undefined,
            landing: { ...current.landing, checks_pending: false, docs_resolved: kept ? docs : undefined,
              resolved_files: kept ? undefined : current.landing?.resolved_files ?? docs },
          }));
          if (!kept) { await host.move(ctx, 'ready'); return; }
        } else if (docs?.length && task.base !== fetched) await refreshResolvedDocs(host, ctx, task);
        if (finishing) {
          const [head, tree] = (await run(['rev-parse', 'HEAD', 'HEAD^{tree}'])).split('\n');
          if (await run(['write-tree']) !== tree) throw new Error('The checks left staged changes in the feature copy');
          if (feature.reviewed_base !== fetched || feature.reviewed_tree !== tree || changes) {
            const draft = feature.suggestion_tried ? undefined : await suggestFeatureMessage(host.store, project, task, signal);
            await host.save(ctx, current => ({ ...current,
              reviewed_change: { id: tree, head },
              feature_work: { ...feature, ...(draft && { suggested_message: draft.message, suggestion_tried: draft.tried }),
                reviewed_base: fetched, reviewed_tree: tree, checks: featureChecks, checked_at: new Date().toISOString() },
              base: fetched, merged_base: undefined, landed_commit: undefined,
              result: 'Full checks passed. Review the complete diff and the stories listed in the request, then choose Accept and land to put one commit on ' + base + '.'
            }));
            await host.move(ctx, 'ready');
            return;
          }
        }
        const scanned = await secretsClear(fetched);
        if (!scanned) return;
        if (!syncing) {
          if ((scanned.tree || task.gates?.some(g => g.key === 'secrets' && g.status === 'passed')) &&
              await run(['write-tree']) !== (scanned.tree ?? await run(['rev-parse', 'HEAD^{tree}']))) {
            await stop('The task copy has staged changes outside the secrets scan. Commit them in the working folder, then choose Try again.');
            return;
          }
          // One commit per accepted task or feature on the destination branch.
          await run(['reset', '--soft', fetched]);
          let staged = true;
          try { await run(['diff', '--cached', '--quiet']); staged = false; } catch {}
          if (staged || finishing) await run(['commit', ...(finishing ? ['--allow-empty'] : []), '-m', (finishing && feature.commit_message) || `${task.jira_key ? `${task.jira_key}: ` : ''}${task.title}`,
            '-m', finishing && !feature.commit_message ? task.request + '\n\nForeman task ' + task.id : 'Foreman task ' + task.id]);
        }
        if (task.proposal_head) {
          const proposalHead = await run(['rev-parse', 'HEAD']);
          task = await host.save(ctx, current => ({ ...current, proposal_head: proposalHead }));
        }
        try {
          if (finishing) {
            const commit = await run(['rev-parse', 'HEAD']);
            task = await host.save(ctx, current => ({ ...current, landed_commit: commit }));
          }
          await landingCommand(host.store, ctx.id, 'push', () => git(task.worktree!, ['-c', 'push.followTags=false', 'push', remote, `HEAD:refs/heads/${target}`], signal), { project: project.id, branch: project.repo + ':' + target });
        }
        catch (error) {
          if (error instanceof Environment) throw error;
          signal.throwIfAborted();
          const output = error instanceof Error ? error.message : String(error);
          await writeFile(join(dirname(await host.store.taskFile(ctx.id)), 'landing.log'), output);
          const network = landingNetworkLine(error);
          if (network) { await stop(`The push was rejected: ${firstLine(network)}.`); return; }
          const problem = pushProblem(output);
          await stop(problem.moved ? movedLandingStop + ' ' + problem.line : `The push was rejected: ${problem.line.replace(/\.$/, '')}. ${problem.meaning}`);
          return;
        }
      }
      await host.event(ctx.id, 'landing-pushed', `Pushed to ${target}.`);
      // Updating the owner's branch is best-effort and cannot fail the landing.
      try {
        const local = syncing ? { status: 'off' as const, reason: undefined } : await keepLocalBase(host.store, project, base, await git(task.worktree!, ['rev-parse', 'HEAD'], signal), signal);
        if (local.status === 'updated' || local.status === 'skipped') await host.event(ctx.id, 'landing-local', local.reason ?? `Your local ${base} now includes this.`);
      } catch {}
    } else {
      if (await mergeHead(task.worktree!, signal)) throw new Error('There is no remote to confirm the latest base branch');
      if (filteredChecks || fullSuite(project)) {
        const checks = await host.checks(ctx, project, await workdir(task.worktree!, project.subdir), base, 'landing-check', []);
        const failed = checks.find(check => check.exit);
        if (failed) { await checkStopped(failed, task.base!); return; }
      }
      await beginUpdates();
      if (!await secretsClear()) return;
      await host.event(ctx.id, 'landing-no-remote', 'This project has no remote, so nothing was pushed.');
    }
    if (task.files) try {
      const range = remote ? 'FETCH_HEAD..HEAD' : `${task.base}...HEAD`;
      const actual = (await git(task.worktree!, ['diff', '--name-only', '--no-renames', '-z', range], signal)).split('\0').filter(Boolean).map(file => relative(project.subdir || '.', file));
      const missed = actual.filter(file => !task.files!.includes(file)), unused = task.files.filter(file => !actual.includes(file));
      if (missed.length || unused.length) {
        const text = [missed.length && `The plan missed ${missed.join(', ')}.`, unused.length && `The plan listed ${unused.join(', ')} but did not change it.`].filter(Boolean).join(' ');
        await appendLesson(host.store, project.id, { key: 'plan-files:' + task.id, task: task.id, kind: 'plan-files', text, missed, unused });
        await host.event(ctx.id, 'plan-files', text);
      }
    } catch { /* Recording plan accuracy cannot block a landing. */ }
    const landed = await git(task.worktree!, ['rev-parse', 'HEAD'], signal);
    task = await host.save(ctx, task => ({ ...task, landed_commit: landed }));
    await host.move(ctx, 'landed');
    host.featureUpdates.landed(task, syncing);
    void prunePrepared(host.store, project.id).catch(error => host.store.changes.emit('warning', firstLine(error)));
  } catch (error) {
    if (signal.reason instanceof BudgetStop) {
      await stop(signal.reason.message, AbortSignal.timeout(5000));
      return;
    }
    if (signal.aborted) throw signal.reason;
    if (host.isControlError(error) || error instanceof MachineStillBusy || error instanceof Interrupted) throw error;
    const network = landingNetworkLine(error);
    await stop(network ? `Couldn't merge: ${firstLine(network)}.` : `Couldn't merge: Git stopped while merging with the latest ${base || 'base branch'} (${firstLine(error)}).`);
  }
}
