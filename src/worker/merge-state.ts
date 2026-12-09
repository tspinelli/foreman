import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { missing, safePath } from '../core/files.ts';
import type { ForemanStore, Project, Task } from '../core/index.ts';
import { agentsMayRead } from '../core/secrets.ts';
import { removeUnreadableShared } from '../core/shared.ts';
import { git } from './git.ts';
import { isLandingLock } from './lock-merge.ts';
import { digest, reviewText } from './reviews.ts';
import { subscriptionEnvironment } from './runner.ts';

const exec = promisify(execFile);
export const conflictMarkers = /^(<{7}|\|{7}|={7}|>{7})( |$)/m;
export const mergeRetryAdvice = (base: string) => `The task copy is still in the middle of that merge. Try again continues from the prepared resolution if ${base} has not moved and the resolution can be trusted. Otherwise it saves the copy's edits and starts the merge again.`;

export async function mergeHead(cwd: string, signal: AbortSignal) {
  const path = await git(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD'], signal);
  return (await readFile(path, 'utf8').catch(error => { if (missing(error)) return ''; throw error; })).trim();
}

export async function saveMergeAttempt(store: ForemanStore, task: Task, signal: AbortSignal) {
  const cwd = task.worktree!;
  const incoming = await mergeHead(cwd, signal);
  if (!incoming) return;
  const project = await store.getProject(task.project);
  for (const file of await removeUnreadableShared(project, cwd, signal)) {
    await store.appendEvent(task.id, { t: new Date().toISOString(), type: 'share', text: `Removed ${file} from the task copy because agents may not read it.`, data: {} });
  }
  const head = await git(cwd, ['rev-parse', 'HEAD'], signal);
  const stamp = Date.now() + '-' + randomUUID();
  const patch = await safePath(dirname(await store.taskFile(task.id)), `merge-attempt-${stamp}.patch`);
  const ref = `refs/foreman/merge-attempt/${task.id}-${stamp}`;
  const cache = await store.path('cache', 'merge-state');
  await mkdir(cache, { recursive: true });
  const temp = await mkdtemp(join(cache, 'attempt-'));
  const patchTemp = patch + '.tmp';
  const index = join(temp, 'index');
  const run = async (args: string[]) => (await exec('git', args, {
    cwd, signal, timeout: 20000, env: { ...subscriptionEnvironment(), GIT_INDEX_FILE: index },
  })).stdout.trim();
  try {
    // Seed from the merge index so paths already tracked by this merge stay tracked in the snapshot.
    await copyFile(await git(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'index'], signal), index);
    await run(['add', '-A']);
    const tree = await run(['write-tree']);
    const snapshot = await run(['commit-tree', tree, '--no-gpg-sign', '-p', head, ...incoming.split(/\s+/).flatMap(parent => ['-p', parent]), '-m', 'Save unfinished merge for ' + task.id]);
    await writeFile(patchTemp, '', { flag: 'wx', mode: 0o600 });
    await git(cwd, ['diff', '--binary', '--no-ext-diff', '--no-textconv', '--output=' + patchTemp, head], signal);
    await rename(patchTemp, patch);
    await git(cwd, ['update-ref', ref, snapshot], signal);
    return { patch, ref, head, incoming };
  } finally {
    await rm(patchTemp, { force: true });
    await rm(temp, { recursive: true, force: true });
  }
}

export async function abortMergeSafely(store: ForemanStore, task: Task, signal: AbortSignal) {
  const saved = await saveMergeAttempt(store, task, signal);
  if (!saved) return;
  const cwd = task.worktree!;
  if (await git(cwd, ['rev-parse', 'HEAD'], signal) !== saved.head || await mergeHead(cwd, signal) !== saved.incoming) {
    throw new Error('The task copy changed while Foreman was saving the unfinished merge');
  }
  await git(cwd, ['reset', '--hard', 'HEAD'], signal);
  return saved;
}

export async function preparedResolution(task: Task, project: Project, fetchedTip: string, signal: AbortSignal) {
  const cwd = task.worktree!, run = (args: string[]) => git(cwd, args, signal);
  if (await mergeHead(cwd, signal) !== fetchedTip || task.feature_work?.action === 'sync') return;
  const review = task.merge_review, reviewHead = task.landing?.review_head;
  // Restart from the original conflict stages if regeneration was interrupted or the owner asks for a fresh proposal.
  if (task.landing?.lock_merge_pending || review && !review.approved && review.files.some(isLandingLock)) return;
  if (review || reviewHead) {
    const head = await run(['rev-parse', 'HEAD']);
    if (review && (head !== review.head || fetchedTip !== review.incoming) || reviewHead && head !== reviewHead) return;
  }
  const unstaged = await run(['diff', '--name-only', '--no-renames', '-z']);
  const unmerged = await run(['ls-files', '-u', '-z']);
  const files = [...new Set([
    ...unmerged.split('\0').filter(Boolean).map(entry => entry.slice(entry.indexOf('\t') + 1)),
    ...unstaged.split('\0').filter(Boolean), ...(review?.files ?? []),
  ])];
  if (files.some(file => file.endsWith('docs/agent-handoff.md') ||
    !agentsMayRead(project, file) || !agentsMayRead(project, relative(project.subdir || '.', file)))) return;
  try {
    if (review) {
      if (digest(await run(['ls-files', '-s', '-z'])) !== review.index) return;
      for (const [i, file] of review.files.entries()) {
        if (digest(await reviewText(cwd, file)) !== review.hashes[i]) return;
      }
    } else if (!reviewHead) {
      for (const file of files) {
        const bytes = await readFile(await safePath(cwd, file), 'utf8').catch(error => { if (missing(error)) return ''; throw error; });
        if (conflictMarkers.test(bytes)) return;
      }
    }
    return files;
  } catch {
    signal.throwIfAborted();
    return;
  }
}

const mergeOptions = (cwd: string, signal: AbortSignal) => ({
  cwd, signal, timeout: 20000, env: subscriptionEnvironment(), encoding: 'buffer' as const, maxBuffer: 32 * 1024 * 1024,
});

export async function readMergeStages(cwd: string, file: string, signal: AbortSignal) {
  const entries = await git(cwd, ['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', file], signal);
  const stages = new Map<number, { mode: string; bytes: Buffer }>();
  await Promise.all(entries.split('\0').filter(Boolean).map(async entry => {
    const match = /^(100(?:644|755)) ([a-f0-9]+) ([0-3])\t/.exec(entry);
    if (!match) throw new Error(`Cannot read the merge index for ${file} as a regular file`);
    const { stdout: bytes } = await exec('git', ['cat-file', 'blob', match[2]], mergeOptions(cwd, signal));
    stages.set(Number(match[3]), { mode: match[1], bytes });
  }));
  return stages;
}

export async function mergeConflictSnapshot(cwd: string, file: string, output: string, signal: AbortSignal, union?: Awaited<ReturnType<typeof readMergeStages>>) {
  const stages = union ?? await readMergeStages(cwd, file, signal);
  const entry = stages.get(0) ?? stages.get(2) ?? stages.get(3);
  if (!entry) throw new Error(`Cannot read the merge index for ${file}`);
  let bytes: Buffer;
  if (stages.has(0)) bytes = entry.bytes;
  else {
    const temp = await mkdtemp(join(dirname(output), 'conflict-'));
    try {
      for (const stage of [1, 2, 3]) await writeFile(join(temp, String(stage)), stages.get(stage)?.bytes ?? '', { mode: 0o600 });
      const args = ['merge-file', '-p', ...(union ? ['--union'] : []), '-L', 'HEAD', '-L', 'Base', '-L', 'Incoming', '2', '1', '3'];
      bytes = await exec('git', args, mergeOptions(temp, signal)).then(result => result.stdout, error => {
        if (Number.isInteger(error.code) && error.code >= 1 && error.code <= 127 && error.stdout.length) return error.stdout;
        throw error;
      });
    } finally { await rm(temp, { recursive: true, force: true }); }
  }
  await writeFile(output, bytes);
  return entry.mode === '100755';
}
