import { Environment } from './environment.ts';
import { execFile } from 'node:child_process';
import { copyFile, lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { safePath } from '../core/files.ts';
import type { Action, ForemanStore, Task, Gate } from '../core/index.ts';
import type { shell } from './check-runner.ts';
import { checkEnvironment, environmentReport, namedFailures, serverFailure } from './busy-port.ts';
import { problemLines } from './checks.ts';
import { commandDir } from './config.ts';
import { git, workdir } from './git.ts';
import type { Context } from './index.ts';
import { firstLine, Interrupted } from './landing.ts';
import type { TestRun } from './related-tests.ts';
import { subscriptionEnvironment } from './runner.ts';
import { updateCommands, expectedByPlan, type sortFailures } from './snapshots.ts';

type Bound<F> = F extends (host: any, ...rest: infer R) => infer T ? (...rest: R) => T : never;

interface ScreenshotHost {
  store: ForemanStore;
  save(ctx: Context, update: (task: Task) => Task): Promise<Task>;
  move(ctx: Context, action: Action, note?: string): Promise<Task>;
  event(id: string, type: string, text: string, data?: Record<string, unknown>): Promise<void>;
  shell: Bound<typeof shell>;
}

export async function refreshScreenshotEvidence(host: ScreenshotHost, ctx: Context, task: Task): Promise<Task> {
    const update = task.snapshot_update;
    if (!update?.commit || !update.files?.length) return task;
    const root = await realpath(task.worktree!), signal = ctx.controller.signal;
    const head = await git(root, ['rev-parse', 'HEAD'], signal);
    const previous = update.compared_at ?? update.commit;
    if (head === previous) return task;
    const changed = new Set((await git(root, ['--literal-pathspecs', 'diff', '--name-only', '--no-renames', '-z', previous, head, '--', ...update.files.map(f => f.path)], signal)).split('\0'));
    const runs = join(dirname(await host.store.taskFile(ctx.id)), 'runs');
    for (const file of update.files.filter(f => changed.has(f.path))) {
      const path = join(root, file.path);
      file.current = null;
      if (await realpath(path).catch(() => '') === path && (await lstat(path)).isFile()) {
        file.current = dirname(file.after) + '/' + file.key + '-' + head + '.png';
        await copyFile(path, await safePath(runs, file.current));
      }
    }
    return host.save(ctx, current => ({ ...current, snapshot_update: { ...update, compared_at: head } }));
}
export async function stopScreenshots(host: ScreenshotHost, ctx: Context, gate: string, reason: string, log?: string, inspect = false): Promise<never> {
    let detail = reason.startsWith("The check itself couldn't run:") ? reason : 'Screenshot update stopped: ' + reason;
    await host.save(ctx, task => {
      if (task.snapshot_update) {
        task.snapshot_update.state = 'stopped';
        if (!task.snapshot_update.commit && detail.startsWith('Screenshot update stopped:')) {
          if (!/[.!?]$/.test(detail)) detail += '.';
          detail += ' Commit the correction to the task copy and choose Try again.';
        }
      }
      if (inspect) task.snapshot_update!.inspect = true;
      Object.assign(task.gates!.find(g => g.key === gate)!, { status: 'failed', detail, ...(log ? { log } : {}) });
      return task;
    });
    await host.move(ctx, 'stuck', detail);
    throw new Interrupted(detail);
}
export async function updateScreenshots(host: ScreenshotHost, ctx: Context, task: Task, gate: Gate, cwd: string, command: string, log: string, failures: ReturnType<typeof sortFailures>, tests?: TestRun, configured?: string) {
    const signal = ctx.controller.signal;
    const root = await realpath(task.worktree!);
    const gitRun = (...args: string[]) => git(root, ['--literal-pathspecs', ...args], signal);
    const status = async () => (await gitRun('status', '--porcelain', '--no-renames', '--untracked-files=all', '-z')).split('\0').filter(Boolean);
    const runs = join(dirname(await host.store.taskFile(ctx.id)), 'runs');
    const stepLog = (step: string) => log.replace(/\.log$/, '-' + step + '.log');
    let activeLog = log;
    const run = async (step: string, cmd: string, message: string) => {
      activeLog = stepLog(step);
      const result = await host.shell(ctx, cmd, cwd, join(runs, activeLog), 'task-check', undefined, false, tests, false, gate.key === 'tests');
      const startup = result.exit && serverFailure(result.output);
      if (startup) {
        const { message } = await checkEnvironment(host.store, startup);
        throw new Error(environmentReport(message, namedFailures(result.output, [root, cwd])));
      }
      if (result.exit || /^\s*No tests found\b/im.test(result.output)) throw new Error(message + ': ' + firstLine(problemLines(result.output, [root, cwd]).join('\n') || result.output));
      return result.output;
    };
    const previousFiles = task.snapshot_update?.files ?? [];
    const attempt = { gate: gate.key, state: 'started' as const, at: new Date().toISOString(), head: await gitRun('rev-parse', 'HEAD'), files: previousFiles, prior_files: previousFiles.length };
    if (attempt.head === task.snapshot_update?.head || attempt.head === task.snapshot_update?.commit) {
      await stopScreenshots(host, ctx, gate.key, 'a picture update was already tried for this commit.', log);
    }
    await host.save(ctx, current => ({ ...current, snapshot_update: attempt }));
    let restore = false;
    try {
      // Reporter paths can be relative to Playwright's testDir. Resolve them to one tracked test before running a filter.
      const folder = await workdir(cwd, commandDir(command) ?? '.');
      const tracked = (await git(folder, ['ls-files', '-z'], signal)).split('\0').filter(Boolean);
      const targets = failures.snapshots.map(test => {
        const matches = tracked.filter(file => file === test.file || file.endsWith('/' + test.file));
        if (matches.length !== 1) throw new Error('could not identify the test file ' + test.file);
        return { ...test, reportedFile: test.file, file: matches[0] };
      });
      const commands = updateCommands(command, { ...failures, snapshots: targets }, cwd, configured);
      if (!commands) throw new Error('could not target just the failing tests');
      if ((await status()).length) throw new Error('the task copy already has unsaved changes');
      restore = true;
      await run('update', commands.update, 'the update command failed');
      if (await gitRun('rev-parse', 'HEAD') !== attempt.head) throw new Error('the update command changed the task branch directly. Inspect its changes.');
      const changes = await status();
      if (!changes.length) throw new Error('the update changed nothing');
      const knownPaths = [...tracked, ...changes.map(entry => relative(folder, join(root, entry.slice(3))))];
      const files: NonNullable<NonNullable<Task['snapshot_update']>['files']> = [];
      const artifactDir = dirname(log) + '/snapshots';
      await mkdir(await safePath(runs, artifactDir), { recursive: true });
      for (const entry of changes) {
        const file = entry.slice(3);
        const matching = targets.filter(t => t.images?.some(image => {
          if (isAbsolute(image)) return resolve(image) === join(root, file);
          const path = relative(folder, join(root, file));
          if (image.includes('/')) {
            if (path === image) return true;
            // A wrapper can run Playwright in a subdirectory, such as client/.
            const prefix = path.slice(0, -image.length);
            return prefix.endsWith('/') && path.endsWith(image) && t.file.startsWith(prefix) &&
              !knownPaths.some(other => other !== path && (other === image || other.endsWith('/' + image)));
          }
          const directory = t.file + '-snapshots';
          if (dirname(path) !== directory) return false;
          const stem = basename(image, '.png');
          const suffixes = t.project ? ['', t.project, process.platform, t.project + '-' + process.platform] : ['', process.platform];
          const names = suffixes.map(suffix => stem + (suffix ? '-' + suffix : '') + '.png');
          return names.includes(basename(path)) && !knownPaths.some(other =>
            other !== path && dirname(other) === directory && names.includes(basename(other)));
        }));
        const target = matching[0];
        if (!target || !file.endsWith('.png') || ![' M', 'M ', 'A ', '??'].includes(entry.slice(0, 2)) ||
            !(await lstat(join(root, file))).isFile() || await realpath(join(root, file)) !== join(root, file)) {
          throw new Error('the update changed a file outside the reported pictures: ' + file);
        }
        const index = previousFiles.length + files.length + 1;
        const after = artifactDir + '/' + index + '-after.png';
        const before = artifactDir + '/' + index + '-before.png';
        const newFile = ['??', 'A '].includes(entry.slice(0, 2));
        if (!newFile) {
          const blob = await promisify(execFile)('git', ['cat-file', 'blob', 'HEAD:' + file], { cwd: root, signal, env: subscriptionEnvironment(), encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
          await writeFile(await safePath(runs, before), blob.stdout);
        }
        const png = await readFile(join(root, file));
        if (!png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) throw new Error('the update did not produce a PNG screenshot: ' + file);
        await writeFile(await safePath(runs, after), png);
        const title = matching.length === 1 ? matching[0].title : '';
        files.push({ key: 'S' + index, path: file, test: title || target.file,
          before: newFile ? undefined : before, after, expected: expectedByPlan(task.plan, title, file) });
      }
      const paths = files.map(f => f.path);
      await gitRun('add', '--', ...paths);
      const staged = await gitRun('write-tree');
      const checkChanges = async () => {
        if (await gitRun('write-tree') !== staged || (await status()).some(entry => entry[1] !== ' ')) {
          throw new Error('the check changed files in the task copy');
        }
      };
      if (commands.confirm) {
        await run('confirm', commands.confirm, 'these tests still fail after the update');
        await checkChanges();
      }
      const output = await run('full', command, 'the full check still fails after the update');
      await checkChanges();
      // Persist the evidence first so a restart immediately after git commits cannot hide the update.
      await host.save(ctx, current => ({ ...current, snapshot_update: { ...attempt, files: [...previousFiles, ...files] } }));
      try {
        await gitRun('commit', '--only', '-m', 'Update screenshots for the intended change', '--', ...paths);
      } catch (error) {
        await host.save(ctx, current => ({ ...current, snapshot_update: attempt }));
        throw new Error('the commit failed: ' + firstLine(error));
      }
      const commit = await gitRun('rev-parse', 'HEAD');
      restore = false;
      const detail = `Foreman updated ${files.length} screenshot${files.length === 1 ? '' : 's'} to match this change (${files.filter(f => !f.expected).length} not mentioned in the plan). Check them on Changes before Accept.`;
      await host.save(ctx, current => ({ ...current, snapshot_update: { ...attempt, state: 'done', commit, files: [...previousFiles, ...files] } }));
      await host.event(ctx.id, 'screenshots-updated', detail, { gate: gate.key, commit });
      return { detail, output };
    } catch (error) {
      signal.throwIfAborted();
      let reason = error instanceof Error && error.message.startsWith("The check itself couldn't run:") ? error.message : firstLine(error);
      let inspect = false;
      if (restore) try {
        // The copy was clean at entry. Restore tracked paths and remove newly generated files only.
        for (const entry of await status()) {
          const file = entry.slice(3);
          if (entry.startsWith('?? ')) await rm(join(root, file), { force: true });
          else {
            await gitRun('restore', '--source=HEAD', '--staged', '--worktree', '--', file);
          }
        }
      } catch (cleanup) { inspect = true; reason += '. Could not restore the task copy: ' + firstLine(cleanup); }
      if (error instanceof Environment && !inspect) {
        await host.save(ctx, current => ({ ...current, snapshot_update: undefined }));
        throw error;
      }
      return stopScreenshots(host, ctx, gate.key, reason, activeLog, inspect);
    }
}
