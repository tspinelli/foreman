import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname, isAbsolute } from 'node:path';
import { safePath, textFile } from '../core/files.ts';
import type { ForemanStore, Task } from '../core/index.ts';
import { ForemanError } from '../core/index.ts';
import { gitPodChanges, type PodChange } from '../worker/pods.ts';
import { forkPoint, TaskRangeError } from '../worker/git.ts';

const run = promisify(execFile);
function resultField(task: Task, label: string): string | undefined {
  const line = task.result.split('\n').find(line => new RegExp(`^\\s*(?:[-*] )?(?:\\*\\*)?${label}(?:\\*\\*)?\\s*:`, 'i').test(line));
  return line?.slice(line.indexOf(':') + 1).trim().replace(/^`|`$/g, '') || undefined;
}

/** Read-only git calls; never creates a branch/worktree or runs project setup. */
export async function taskDiff(store: ForemanStore, task: Task, opts: { full?: boolean; since?: string } = {}): Promise<{ diff: string; head?: string; pods?: PodChange[] }> {
  const worktree = task.worktree || resultField(task, '(?:Worktree|Worktree path)');
  const recordedBranch = task.branch || resultField(task, 'Branch');
  if (!recordedBranch && !worktree) return { diff: '' };
  const branch = recordedBranch || `foreman/${task.id}`;
  if (branch.startsWith('-') || /[\x00-\x20]/.test(branch)) throw new ForemanError('The task has an invalid branch reference.', 400);
  const project = await store.getProject(task.project);
  const locations = [...new Set([...(worktree && isAbsolute(worktree) ? [worktree] : []), project.repo])];
  let foundBranch = false;
  let rangeError: TaskRangeError | undefined;
  for (const cwd of locations) {
    const options = { cwd, timeout: 5000, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' } };
    let head = '';
    try { head = (await run('git', ['rev-parse', '--verify', '--end-of-options', `${branch}^{commit}`], options)).stdout.trim(); }
    catch { continue; }
    foundBranch = true;
    try {
      // `since` narrows the diff to what changed after a commit the owner already looked at.
      let from: string | undefined;
      if (opts.since && /^[0-9a-f]{7,64}$/.test(opts.since)) {
        try { await run('git', ['merge-base', '--is-ancestor', opts.since, head], options); from = opts.since; } catch {}
      }
      from ??= task.feature_work?.reviewed_base;
      from ??= await forkPoint(cwd, head, project.base, AbortSignal.timeout(5000), task.feature);
      const { stdout } = await run('git', ['diff', '--no-ext-diff', '--no-textconv', '--no-color', ...(opts.full ? ['-U100000'] : []), from, head, '--'], options);
      const read = async (args: string[]) => (await run('git', args, options)).stdout;
      const pods = await gitPodChanges(read, from, head);
      return { diff: stdout, head, ...(pods.length ? { pods } : {}) };
    } catch (error) {
      if (error instanceof TaskRangeError) rangeError = error;
      // A removed worktree can still have a readable branch in the project repository.
    }
  }
  if (rangeError) throw new ForemanError(rangeError.message, 409, 'DIFF_FAILED');
  if (foundBranch) throw new ForemanError('The task diff could not be read from its branch and base.', 500, 'DIFF_FAILED');
  return { diff: '' };
}

export async function mergeReviewDiff(store: ForemanStore, task: Task) {
  if (task.state !== 'stuck' || !task.merge_review) throw new ForemanError('There is no proposed resolution to review.', 404);
  const dir = await safePath(dirname(await store.taskFile(task.id)), 'merge-review');
  const files: { name: string; conflict: string; proposed: string }[] = [];
  let diff = '';
  for (const [i, file] of task.merge_review.files.entries()) {
    try {
      await run('git', ['diff', '--no-index', '--no-ext-diff', '--no-textconv', '--no-color', '--', i + '.conflict', i + '.proposed'], { cwd: dir, timeout: 5000, maxBuffer: 32 * 1024 * 1024 });
      diff += `diff --git a/${file} b/${file}\n`;
    } catch (error) {
      const result = error as { code?: number; stdout?: string };
      if (result.code !== 1 || !result.stdout) throw new ForemanError('Could not read the proposed resolution. Try again to prepare a fresh proposal.', 500);
      const hunk = result.stdout.indexOf('\n@@');
      if (hunk < 0) throw new ForemanError('The proposed change has no text diff.', 409);
      diff += `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}${result.stdout.slice(hunk)}`;
    }
    const conflict = await textFile(await safePath(dir, i + '.conflict'));
    const proposed = await textFile(await safePath(dir, i + '.proposed'));
    files.push({ name: file, conflict, proposed });
  }
  const review = task.merge_review;
  const newer = review.with && await store.getTask(review.with).catch(() => undefined);
  const landed = newer && (await store.readEvents(newer.id)).findLast(event => event.data.action === 'landed')?.t;
  let from = newer ? newer.title : undefined;
  if (!from && /^[a-f0-9]{7,64}$/i.test(review.incoming)) {
    try {
      const project = await store.getProject(task.project);
      from = (await run('git', ['log', '-1', '--format=%s', review.incoming, '--'], { cwd: project.repo, timeout: 5000 })).stdout.trim();
    } catch { /* A proposal can outlive its incoming commit. */ }
  }
  return { diff, files, from, newer: { id: review.with, landed } };
}
