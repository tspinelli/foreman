import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isAbsolute } from 'node:path';
import type { ForemanStore, Task } from '../core/index.ts';
import { ForemanError } from '../core/index.ts';

const run = promisify(execFile);
function resultField(task: Task, label: string): string | undefined {
  const line = task.result.split('\n').find(line => new RegExp(`^\\s*(?:[-*] )?(?:\\*\\*)?${label}(?:\\*\\*)?\\s*:`, 'i').test(line));
  return line?.slice(line.indexOf(':') + 1).trim().replace(/^`|`$/g, '') || undefined;
}

/** Read-only git calls; never creates a branch/worktree or runs project setup. */
export async function taskDiff(store: ForemanStore, task: Task, opts: { full?: boolean; since?: string } = {}): Promise<{ diff: string; head?: string }> {
  const worktree = task.worktree || resultField(task, '(?:Worktree|Worktree path)');
  const recordedBranch = task.branch || resultField(task, 'Branch');
  if (!recordedBranch && !worktree) return { diff: '' };
  const branch = recordedBranch || `foreman/${task.id}`;
  const base = task.base || resultField(task, 'Base') || 'main';
  if ([branch, base].some(ref => ref.startsWith('-') || /[\x00-\x20]/.test(ref))) throw new ForemanError('The task has an invalid branch or base reference.', 400);
  const project = await store.getProject(task.project);
  const locations = [...new Set([...(worktree && isAbsolute(worktree) ? [worktree] : []), project.repo])];
  let foundBranch = false;
  for (const cwd of locations) {
    const options = { cwd, timeout: 5000, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' } };
    let head = '';
    try { head = (await run('git', ['rev-parse', '--verify', '--end-of-options', `${branch}^{commit}`], options)).stdout.trim(); }
    catch { continue; }
    foundBranch = true;
    try {
      await run('git', ['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`], options);
      // `since` narrows the diff to what changed after a commit the owner already looked at.
      let range = `${base}...${branch}`;
      if (opts.since && /^[0-9a-f]{7,40}$/.test(opts.since)) {
        try { await run('git', ['merge-base', '--is-ancestor', opts.since, branch], options); range = `${opts.since}..${branch}`; } catch {}
      }
      const { stdout } = await run('git', ['diff', '--no-ext-diff', '--no-textconv', '--no-color', ...(opts.full ? ['-U100000'] : []), range, '--'], options);
      return { diff: stdout, head };
    } catch { /* A removed worktree can still have a readable branch in the project repository. */ }
  }
  if (foundBranch) throw new ForemanError('The task diff could not be read from its branch and base.', 500, 'DIFF_FAILED');
  return { diff: '' };
}
