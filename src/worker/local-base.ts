import { readFile, realpath, rm, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWrite } from '../core/files.ts';
import type { ForemanStore, Project } from '../core/index.ts';
import { git } from './git.ts';

interface LocalBaseResult { status: 'off' | 'updated' | 'skipped' | 'current'; reason?: string }
interface Notice { reason: string; commit: string; base: string; at: string }
const noticePath = (store: ForemanStore, project: Project) => store.path('projects', project.id, 'local-base.json');
async function exists(path: string): Promise<boolean> {
  try { await stat(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

/** The only owner-checkout mutation allowed here is a fast-forward of the configured base. */
export async function keepLocalBase(store: ForemanStore, project: Project, base: string, commit: string, signal: AbortSignal): Promise<LocalBaseResult> {
  if (project.keep_local_base === false || !base) return { status: 'off' };
  const skip = async (reason: string): Promise<LocalBaseResult> => {
    await noticePath(store, project).then(path => atomicWrite(path, JSON.stringify({ reason, commit, base, at: new Date().toISOString() }))).catch(() => {});
    return { status: 'skipped', reason };
  };
  const done = async (status: 'current' | 'updated'): Promise<LocalBaseResult> => {
    await noticePath(store, project).then(path => rm(path, { force: true })).catch(() => {});
    return { status };
  };
  try {
    const repo = await realpath(project.repo);
    if (repo === await realpath(fileURLToPath(new URL('../..', import.meta.url)))) return { status: 'off' };
    const run = (args: string[]) => git(repo, args, signal);
    const ref = `refs/heads/${base}`;
    const refs = (await run(['for-each-ref', '--format=%(refname)', 'refs/heads/'])).split('\n');
    if (!refs.includes(ref)) return await skip(`There is no local ${base} branch.`);
    const old = await run(['rev-parse', '--verify', ref]);
    // rev-list distinguishes non-ancestry from git errors, which must also leave the checkout alone.
    if (await run(['rev-list', '--count', `${old}..${commit}`]) === '0') return await done('current');
    if (await run(['rev-list', '--count', `${commit}..${old}`]) !== '0') return await skip(`Your local ${base} has commits that aren't on the remote, so Foreman left it alone. Push or reconcile it when ready.`);
    for (const operation of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']) {
      if (await exists(resolve(repo, await run(['rev-parse', '--git-path', operation])))) return await skip(`Your checkout has a merge, rebase or cherry-pick in progress, so Foreman left your local ${base} alone. Finish it when ready.`);
    }
    const trees = (await run(['worktree', 'list', '--porcelain', '-z'])).split('\0\0').map(entry => entry.split('\0'));
    const matches = trees.filter(lines => lines.some(line => line.toLowerCase() === `branch ${ref}`.toLowerCase()));
    if (matches.some(lines => !lines.includes(`branch ${ref}`))) return await skip(`Your local ${base} is checked out as a differently-cased branch, so Foreman left it alone. Pull when ready.`);
    if (!matches.length) {
      await run(['update-ref', ref, commit, old]);
    } else {
      if (matches.length !== 1 || await realpath(matches[0].find(line => line.startsWith('worktree '))!.slice(9)) !== repo) return await skip(`Your local ${base} is checked out in another work folder, so Foreman left it alone. Pull there when ready.`);
      if (await run(['status', '--porcelain', '--untracked-files=no'])) return await skip(`Your local ${base} has uncommitted changes, so Foreman left it alone. Pull when ready.`);
      // Recheck the checkout before touching files; never switch branches ourselves.
      if (await run(['symbolic-ref', 'HEAD']) !== ref || await run(['rev-parse', 'HEAD']) !== old) return await skip(`Your checkout changed while Foreman was checking it, so Foreman left your local ${base} alone. Pull when ready.`);
      await run(['merge', '--ff-only', '--no-overwrite-ignore', commit]);
    }
    return await done('updated');
  } catch (error) {
    return skip(`Foreman could not update your local ${base}, so it left it alone. ${String((error as Error).message ?? error).split('\n')[0]} Pull when ready.`);
  }
}

export async function localBaseNotice(store: ForemanStore, project: Project): Promise<{ text: string } | null> {
  if (project.keep_local_base === false) return null;
  const path = await noticePath(store, project);
  let notice: Notice;
  try { notice = JSON.parse(await readFile(path, 'utf8')); } catch { return null; }
  try {
    await git(project.repo, ['merge-base', '--is-ancestor', notice.commit, `refs/heads/${notice.base}`], AbortSignal.timeout(5000));
    await rm(path, { force: true });
    return null;
  } catch { return { text: notice.reason }; }
}
