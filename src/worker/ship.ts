import { NodeRuntimeRemoved } from '../core/node-runtime.ts';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { aborted } from 'node:util';
import { safePath } from '../core/files.ts';
import type { Project, Task } from '../core/index.ts';
import { packageLocks } from '../core/repositories.ts';
import { agentsMayRead } from '../core/secrets.ts';
import { requiredGates, sensitivePath } from './config.ts';
import type { FeatureUpdates } from './feature-updates.ts';
import { changedFilesFrom, ensureWorktree, git, workdir } from './git.ts';
import type { Context } from './index.ts';
import { firstLine, Interrupted, landBatch, landTask, landingKey, revertLandingProblem } from './landing.ts';
import { compareLock, isLandingLock, lockEntries, mergePackageJson } from './lock-merge.ts';
import { abortMergeSafely, conflictMarkers, mergeConflictSnapshot, mergeRetryAdvice, readMergeStages } from './merge-state.ts';
import { inspectPreparation, MergePreparationError, packageLockSources, podPackage } from './preparation.ts';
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
  prepareTaskCopy(ctx: Context, project: Project, task: Task): Promise<void>;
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
          isControlError: error => error instanceof NodeRuntimeRemoved || error instanceof Paused || error instanceof host.SandboxBlocked,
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
      const failed = checks.find(check => check.exit);
      if (failed) {
        await host.move(ctx, 'stuck', failed.output.startsWith("The check itself couldn't run:") ? failed.output : 'The undo failed its landing checks. Review the checks before retrying.');
        return;
      }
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

export async function resolveConflict(host: ShipHost, ctx: Context, project: Project, task: Task, base: string, files: string[], beforeCommit?: (resolvedFiles?: string[]) => Promise<void>, { resume = false } = {}): Promise<boolean> {
    const signal = ctx.controller.signal, cwd = task.worktree!;
    const run = (args: string[]) => git(cwd, args, signal);
    if (resume && files.some(file => sensitivePath(project, file))) {
      // A prepared merge also lists working-tree edits to paths that merged cleanly.
      const conflicted = (await run(['diff', '--name-only', '--diff-filter=U', '-z'])).split('\0').filter(Boolean);
      if (conflicted.some(file => sensitivePath(project, file))) files = conflicted;
    }
    const unmerged = () => run(['diff', '--name-only', '--diff-filter=U', '-z']);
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
    const conflicts = files;
    const head = await run(['rev-parse', 'HEAD']);
    const unresolved = new Set((await unmerged()).split('\0').filter(Boolean));
    const lockConflicts = [...unresolved].filter(isLandingLock);
    const stop = async (why: string, advice: string) => { await host.move(ctx, 'stuck', `Couldn't merge: the latest ${source} changed the same lines in ${conflicts.join(', ')}, and ${why}.${advice ? ' ' + advice : ''}`); return false; };
    const undo = async (head: string, blocked?: SandboxBlocked) => {
      const saved = await abortMergeSafely(host.store, task, signal);
      if (!saved || saved.head !== head) {
        // A resolver-created commit must never become trusted input on retry.
        await run(['reset', '--hard', head]);
      }
      if (lockConflicts.length) await host.save(ctx, current => ({ ...current, landing: { ...current.landing!, lock_merge_pending: undefined, review_head: undefined } }));
      if (blocked) {
        if (saved) await host.landingHost().event(ctx.id, 'landing-merge', `Foreman undid the unfinished merge and saved the agent's edits in ${saved.patch} and ${saved.ref}.`);
        throw blocked;
      }
      return saved ? `Foreman undid the unfinished merge and saved the agent's edits in ${saved.patch}. Try again starts the merge again.` : '';
    };
    const preparationFailed = async (error: MergePreparationError, head: string) => {
      const advice = await undo(head);
      const retry = lockConflicts.length ? ` Foreman could not finish regenerating ${lockConflicts.join(', ')}. Press Try again.` : '';
      await host.move(ctx, 'stuck', `${error.message.replace(/\.$/, '')}.${retry}${advice ? ' ' + advice : ''}`);
      return false;
    };

    const locks = new Map<string, Awaited<ReturnType<typeof readMergeStages>>>();
    const managed = new Set<string>(), protectedPaths = new Set<string>();
    if (lockConflicts.length) {
      const stopManifest = async (why: string) => {
        await undo(head);
        return stop(why, `Press Cancel task, then file the change again so it starts from the latest ${base}.`);
      };
      await host.save(ctx, current => ({ ...current, landing: { ...current.landing, checks_pending: true, lock_merge_pending: true, review_head: head } }));
      const preparation = await inspectPreparation(project, cwd).catch(error => {
        signal.throwIfAborted();
        return new MergePreparationError(`Could not prepare the copy during the merge: ${firstLine(error)}`);
      });
      if (preparation instanceof MergePreparationError) return preparationFailed(preparation, head);
      for (const file of lockConflicts) {
        const lock = relative(project.subdir || '.', file), folder = dirname(lock);
        const pod = basename(lock) === 'Podfile.lock';
        if (!(pod ? preparation.pods.includes(folder) : preparation.locks?.includes(lock))) {
          return stopManifest(`Foreman could not find a prepared manifest for ${file}`);
        }
        const manifest = join(project.subdir, pod ? podPackage(folder, preparation.packages) : folder, 'package.json');
        const podfile = join(dirname(file), 'Podfile');
        protectedPaths.add(manifest);
        if (pod) protectedPaths.add(podfile);
        if (pod && unresolved.has(podfile)) return stopManifest(`both sides changed ${podfile} on the same lines, so Foreman cannot regenerate ${file} until those edits agree`);
        try {
          locks.set(file, await readMergeStages(cwd, file, signal));
          if (!unresolved.has(manifest) || managed.has(manifest)) continue;
          const stages = await readMergeStages(cwd, manifest, signal);
          const ours = stages.get(2)?.bytes.toString(), theirs = stages.get(3)?.bytes.toString();
          if (ours === undefined || theirs === undefined) return stopManifest(`one side deleted ${manifest} while the other changed it, so Foreman cannot regenerate ${file}`);
          const merged = mergePackageJson(stages.get(1)?.bytes.toString(), ours, theirs);
          if ('conflict' in merged) {
            const problem = merged.conflict === 'invalid JSON' ? `${manifest} contains invalid JSON` : `both sides changed ${merged.conflict} in ${manifest} incompatibly`;
            return stopManifest(`${problem}, so Foreman cannot regenerate ${file}`);
          }
          await reviewText(cwd, manifest);
          await writeFile(await safePath(cwd, manifest), merged.text);
          await run(['--literal-pathspecs', 'add', '--', manifest]);
          managed.add(manifest);
        } catch (error) {
          signal.throwIfAborted();
          return preparationFailed(new MergePreparationError(`Could not prepare the copy during the merge: ${file}: ${firstLine(error)}`), head);
        }
      }
    }
    try { await host.prepareTaskCopy(ctx, project, task); }
    catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof MergePreparationError)) throw error;
      return preparationFailed(error, head);
    }
    const remaining = new Set((await unmerged()).split('\0').filter(Boolean));
    const lockReview = new Map<string, string>();
    for (const [file, stages] of locks) {
      if (remaining.has(file)) {
        const lock = relative(project.subdir || '.', file);
        const conflictingSource = project.prepare?.generated_from?.[lock]?.map(path => join(project.subdir, path))
          .find(path => remaining.has(path) && !protectedPaths.has(path) && path !== join(dirname(file), 'Podfile') && !isLandingLock(path));
        if (conflictingSource) {
          await undo(head);
          return stop(`both sides changed ${conflictingSource}, which Foreman uses to regenerate ${file}, so Foreman cannot regenerate it until that file is resolved`,
            `Press Cancel task, fix ${conflictingSource} on the latest ${base}, then file the change again.`);
        }
        return preparationFailed(new MergePreparationError(`Could not prepare the copy during the merge: Foreman could not regenerate ${file} while ${[...remaining].join(', ')} remains unresolved`), head);
      }
      let comparison: ReturnType<typeof compareLock>, bytes: Buffer;
      try {
        bytes = await reviewText(cwd, file);
        const [before, ours, theirs] = [1, 2, 3].map(stage => lockEntries(file, stages.get(stage)?.bytes.toString()));
        const checksum = basename(file) === 'Podfile.lock'
          ? createHash('sha1').update(await reviewText(cwd, join(dirname(file), 'Podfile'))).digest('hex') : undefined;
        comparison = compareLock(before, ours, theirs, lockEntries(file, bytes.toString()), checksum);
      } catch (error) {
        signal.throwIfAborted();
        return preparationFailed(new MergePreparationError(`Could not prepare the copy during the merge: could not verify ${file}: ${firstLine(error)}`), head);
      }
      if (comparison.kind === 'unexplained') {
        await undo(head);
        return stop(`Foreman regenerated ${file} and found changes neither side explains in ${comparison.entries.join(', ')}`,
          `Press Try again to merge again. If it stops the same way, press Cancel task and file the change again on the latest ${base}.`);
      }
      if (comparison.kind === 'review' && sensitivePath(project, file)) lockReview.set(file, digest(bytes));
      managed.add(file);
    }
    if (locks.size && !lockReview.size) {
      await host.save(ctx, current => ({ ...current, landing: { ...current.landing!, lock_merge_pending: undefined, review_head: undefined } }));
    }
    const heldLocks: string[] = [];
    files = [];
    for (const file of conflicts) {
      if (managed.has(file) || isLandingLock(file)) continue;
      const packageLock = packageLocks.includes(basename(file));
      if (packageLock && !remaining.has(file) &&
        !await run(['--literal-pathspecs', 'diff', '--name-only', '--', file]) &&
        await reviewText(cwd, file).then(bytes => !conflictMarkers.test(bytes.toString()), () => false)) continue;
      if (packageLock && remaining.has(file)) {
        const lock = relative(project.subdir || '.', file);
        if (!lock.startsWith('../') && (!project.prepare?.packages || project.prepare.packages.includes(dirname(lock))) &&
          packageLockSources(project, lock).some(path => remaining.has(join(project.subdir, path)))) heldLocks.push(file);
      }
      files.push(file);
    }
    const sensitive = files.find(file => sensitivePath(project, file)) ?? lockReview.keys().next().value;
    if (!sensitive && heldLocks.length) files = files.filter(file => !heldLocks.includes(file));
    const sensitiveReason = `${sensitive} is marked sensitive for this project, so it was not resolved automatically`;
    const editable = sensitive ? [...files, ...lockReview.keys()] : [...files, ...heldLocks];
    const entryPath = (line: string) => line.slice(line.indexOf('\t') + 1);
    const otherEntries = async () => (await run(['ls-files', '-s', '-z'])).split('\0').filter(line => !editable.includes(entryPath(line)));
    const entries = await otherEntries();
    const indexChanges = async (before: string[]) => {
      const after = await otherEntries();
      const oldEntries = new Set(before), newEntries = new Set(after);
      return [...new Set([...before.filter(line => !newEntries.has(line)), ...after.filter(line => !oldEntries.has(line))].map(entryPath))];
    };
    const untracked = (await run(['ls-files', '--others', '--exclude-standard'])).split('\n');
    const titles = await run(['log', '--format=%s', '-30', 'HEAD..MERGE_HEAD']);
    const index = sensitive ? digest(await run(['ls-files', '-s', '-z'])) : '';
    const incoming = await run(['rev-parse', 'MERGE_HEAD']);
    const touched = new Set<string>();
    const common = await run(['merge-base', head, incoming]);
    for (const side of [head, incoming]) {
      for (const file of (await run(['diff', '--name-only', '--no-renames', '-z', common, side])).split('\0')) {
        if (file && !conflicts.includes(file) && !isLandingLock(file) && !protectedPaths.has(file) && !file.endsWith('docs/agent-handoff.md') &&
          (sensitive || (!sensitivePath(project, file) && !packageLocks.includes(basename(file)))) &&
          agentsMayRead(project, file) && agentsMayRead(project, relative(project.subdir || '.', file))) touched.add(file);
      }
    }
    const namedIn = (file: string, output: string) => {
      const paths = [file, relative(project.subdir || '.', file), join(cwd, file)].map(path => RegExp.escape(path)).join('|');
      return new RegExp(`(?<![\\w/.-])(?:${paths})(?![\\w/-]|\\.\\w)`).test(output);
    };
    const reviewDir = sensitive ? await safePath(dirname(await host.store.taskFile(task.id)), 'merge-review') : '';
    const lastChange = (await host.store.readEvents(task.id)).findLast(event => typeof event.data.to === 'string' && event.data.from !== event.data.to);
    const note = lastChange && ['retry', 'more-budget'].includes(String(lastChange.data.action)) && typeof lastChange.data.note === 'string' ? lastChange.data.note : '';
    const ownerInstruction = note ? `\nThe owner's instruction for this merge (follow it): ${note}` : '';
    const snapshot = async (file: string, i: number, fromIndex = resume) => {
      const conflict = await safePath(reviewDir, i + '.conflict');
      const lock = lockReview.has(file) ? locks.get(file) : undefined;
      const executable = fromIndex || lock ? await mergeConflictSnapshot(cwd, file, conflict, signal, lock) : await (async () => {
        await writeFile(conflict, await reviewText(cwd, file));
        return Boolean((await lstat(join(cwd, file))).mode & 0o100);
      })();
      await chmod(conflict, executable ? 0o700 : 0o600);
    };
    const sensitiveChanges = async () => digest(await run(['ls-files', '-s', '-z'])) !== index ||
      await run(['rev-parse', 'MERGE_HEAD']) !== incoming ||
      (await run(['diff', '--name-only', '-z'])).split('\0').some(file => file && !editable.includes(file));
    const createdFiles = async () => (await run(['ls-files', '--others', '--exclude-standard'])).split('\n').some(file => file && !untracked.includes(file));
    let why = '', retry = '';
    let blocked: SandboxBlocked | undefined;
    if (sensitive) {
      try {
        await host.save(ctx, current => ({ ...current, landing: { ...current.landing, checks_pending: true, review_head: head } }));
        await mkdir(reviewDir, { recursive: true });
        for (const [i, file] of editable.entries()) await snapshot(file, i);
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        if (error instanceof Paused || error instanceof Interrupted) throw error;
        why = firstLine(error);
      }
    }
    for (let attempt = 0; !why && attempt < (sensitive ? 3 : 1); attempt++) {
      blocked = undefined;
      try {
        if (files.length && (!resume || note || attempt > 0)) await host.agent(ctx, project, 'fix', cwd, `FOREMAN_MERGE_RESOLVE
Conflicted files: ${files.join(', ')}
The task's intent is in Request, Approved plan and Previous result above.${ownerInstruction}${resume ? '\nContinue from the working files as they are. The listed files may already contain a prepared resolution.' : ''}
Incoming commit titles:
${titles}
Keep BOTH changes' behaviour. Resolve every conflict marker.${retry || (touched.size ? `\nThese files were merged without conflicts but you may edit them if the merged result needs it:\n${[...touched].join('\n')}` : ' Change nothing else.')}
Do NOT stage or run git add; ${sensitive ? 'leave the result in the working files.' : 'leave the result in the working files and Foreman stages them itself.'}
Do NOT run merge --abort, reset, rebase, checkout/restore, commit, push or anything forced, or touch ${retry || touched.size ? 'files outside the lists above' : 'other files'}.`);
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        if (error instanceof NodeRuntimeRemoved || error instanceof Paused || error instanceof Interrupted) throw error;
        if (error instanceof MergePreparationError) return preparationFailed(error, head);
        // Foreman stages the files itself, so a sandbox report only matters if the files are still unresolved.
        if (error instanceof host.SandboxBlocked) blocked = error;
        else why = `the agent stopped: ${firstLine(error)}`;
      }
      if (!why && (!await merging() || await run(['rev-parse', 'HEAD']) !== head)) why = 'the agent committed or aborted the merge';
      if (!why && sensitive) {
        const extra = (await run(['diff', '--name-only', '--no-renames', '-z'])).split('\0').filter(file => file && !editable.includes(file));
        const outside = extra.filter(file => !touched.has(file));
        if (outside.length) why = `the agent changed ${outside.join(', ')}, which neither side of the merge changed`;
        else {
          const firstExtra = editable.length;
          editable.push(...extra);
          if (await sensitiveChanges()) why = 'the agent changed the index, merge target or other files';
          else try {
            for (const [i, file] of extra.entries()) await snapshot(file, firstExtra + i, true);
          } catch (error) { why = firstLine(error); }
        }
      }
      if (!why && !sensitive) {
        const extra = (await run(['diff', '--name-only', '--no-renames', '-z'])).split('\0').filter(file => file && !editable.includes(file));
        const outside = extra.filter(file => !touched.has(file));
        if (outside.length) why = `the agent changed files outside the allowed list: ${outside.join(', ')}`;
        const stagedByAgent = why ? [] : await indexChanges(entries);
        if (stagedByAgent.length) why = `the agent changed other files in the index: ${stagedByAgent.join(', ')}`;
        const staged = [...files, ...extra];
        for (const file of why ? [] : staged) {
          let path = join(cwd, file);
          if (!files.includes(file)) {
            try {
              path = await safePath(cwd, file);
              const info = await lstat(path, { throwIfNoEntry: false });
              if (info && !info.isFile()) throw new Error('Expected a regular file');
            } catch { why = `unsafe replacement at ${file}`; break; }
          }
          if (conflictMarkers.test(await readFile(path, 'utf8').catch(() => ''))) { why = `conflict markers remain in ${file}`; break; }
        }
        if (!why && staged.length) await run(['--literal-pathspecs', 'add', '--', ...staged]).catch(() => {});
        if (!why && heldLocks.length) {
          try { await host.prepareTaskCopy(ctx, project, task); }
          catch (error) {
            signal.throwIfAborted();
            if (!(error instanceof MergePreparationError)) throw error;
            return preparationFailed(error, head);
          }
        }
        if (!why && await unmerged()) why = 'unmerged paths remain';
        if (!why && await run(['diff', '--name-only'])) why = 'unstaged changes remain';
        editable.push(...extra);
        const changed = why ? [] : await indexChanges(entries.filter(line => !extra.includes(entryPath(line))));
        if (changed.length) why = `it changed other files in the index: ${changed.join(', ')}`;
      }
      if (!why && await createdFiles()) why = 'it created other files';
      if (why || !sensitive) break;

      const hashes: string[] = [];
      try {
        for (const [i, file] of editable.entries()) {
          const bytes = await reviewText(cwd, file);
          if (lockReview.has(file) && digest(bytes) !== lockReview.get(file)) throw new Error(`The regenerated ${file} changed during the merge`);
          if (conflictMarkers.test(bytes.toString())) throw new Error(`conflict markers remain in ${file}`);
          const mode = (await lstat(join(reviewDir, i + '.conflict'))).mode & 0o100;
          if (((await lstat(join(cwd, file))).mode & 0o100) !== mode) throw new Error(`the agent changed permissions on ${file}`);
          const proposal = await safePath(reviewDir, i + '.proposed');
          await writeFile(proposal, bytes);
          await chmod(proposal, mode ? 0o700 : 0o600);
          hashes.push(digest(bytes));
        }
      } catch (error) { why = firstLine(error); break; }

      const related = await changedFilesFrom(task, head, project.subdir, signal);
      const results = await host.checks(ctx, project, await workdir(cwd, project.subdir), base, 'landing-check', related, {
        strict: Boolean(task.feature_work) || Boolean(task.landing?.isolate), testBase: head,
      }).catch(error => {
        signal.throwIfAborted();
        if (!(error instanceof MergePreparationError)) throw error;
        return error;
      });
      if (results instanceof MergePreparationError) return preparationFailed(results, head);
      const names = new Map(requiredGates(project, { ...task, lane: undefined }, related).map(gate => [gate.key, gate.name]));
      const passed = results.filter(check => !check.exit).map(check => names.get(check.gate) ?? check.gate);
      const failures = results.filter(check => check.exit);
      const failed = failures.map(check => ({ name: names.get(check.gate) ?? check.gate, output: check.output.split('\n').slice(0, 60).join('\n') }));
      // The check commands run in the same working tree as the resolver.
      try {
        if (!await merging() || await run(['rev-parse', 'HEAD']) !== head || await sensitiveChanges() || await createdFiles()) {
          throw new Error('the checks changed the merge or other files');
        }
        for (const [i, file] of editable.entries()) {
          const mode = (await lstat(join(reviewDir, i + '.proposed'))).mode & 0o100;
          if (digest(await reviewText(cwd, file)) !== hashes[i] || ((await lstat(join(cwd, file))).mode & 0o100) !== mode) {
            throw new Error(`the checks changed the proposed resolution in ${file}`);
          }
        }
      } catch (error) { why = firstLine(error); break; }
      // An agent cannot fix a busy port or a web server that could not start.
      const environment = failures.find(check => check.environment)?.environment;
      if (failed.length && attempt < 2 && files.length && !environment) {
        const diagnostics = failed.map(({ name, output }, i) => `${name} (${failures[i].command})\n${output}`).join('\n\n');
        retry = `\nThe prepared merge failed its checks:\n${diagnostics}\n\nFiles you may edit\n${[...files, ...touched].join('\n')}\nFix these check failures by editing only the files in that list. Keep both changes' behaviour.`;
        continue;
      }

      const checks = { passed, ...(failed.length ? { failed } : {}) };
      await host.save(ctx, current => ({ ...current, landing: { ...current.landing, checks_pending: true, review_head: undefined, lock_merge_pending: undefined },
        merge_review: { head, incoming, index, files: editable, hashes, with: collision, checks } }));
      const status = failed.length ? ` The prepared resolution still fails ${failed.map(check => check.name).join(', ')}.${environment ? ' ' + environment : ''}` : '';
      const missingFixes = [...touched].filter(file => !editable.includes(file) && failures.some(check => namedIn(file, check.output)));
      const extra = editable.slice(files.length + lockReview.size);
      const extraStatus = extra.length ? ` It also changed ${extra.join(', ')}, which git merged without conflicts.` : '';
      const missingStatus = missingFixes.length ? ` The merge also needs changes in ${missingFixes.join(', ')}.` : '';
      const prepared = files.length ? "An agent prepared a resolution in the task's copy." : `Foreman regenerated ${sensitive} and the result differs from the combined changes.`;
      const advice = lockReview.size ? 'Press Try again to regenerate the lockfile again from the latest base.' : mergeRetryAdvice(base);
      return stop(`${sensitive} is marked sensitive. ${prepared}${status}${extraStatus}${missingStatus} Open Merge review below to choose what happens next`, advice);
    }
    if (why) {
      if (!files.length && lockReview.size) return preparationFailed(new MergePreparationError(`Could not prepare the copy during the merge: ${why}`), head);
      const advice = await undo(head, blocked);
      return stop(`${sensitive ? sensitiveReason + ". " : ""}the agent could not resolve it: ${why}`, advice);
    }
    await beforeCommit?.([...conflicts.filter(file => !managed.has(file)), ...editable.filter(file => !conflicts.includes(file))]);
    await run(['commit', '--no-edit']);
    return true;
}
