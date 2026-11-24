import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import type { Project } from './types.ts';

const exec = promisify(execFile);
// Preserve all bytes, unlike git helpers intended for hashes/status output.
async function git(repo: string, ...args: string[]) {
  return (await exec('git', ['-C', repo, ...args], { timeout: 10000, maxBuffer: 4 * 1024 * 1024 })).stdout;
}
export async function contextBase(project: Project, root?: string): Promise<string> {
  if (root) return (await git(root, 'rev-parse', '--verify', 'HEAD^{commit}')).trim();
  if (project.base) return (await git(project.repo, 'rev-parse', '--verify', `refs/heads/${project.base}^{commit}`)).trim();
  let origin = ''; try { origin = (await git(project.repo, 'symbolic-ref', 'refs/remotes/origin/HEAD')).trim(); } catch {}
  for (const ref of [origin.replace('refs/remotes/origin/', 'refs/heads/'), origin, 'refs/heads/main', 'refs/heads/master'].filter(Boolean)) {
    try { return (await git(project.repo, 'rev-parse', '--verify', `${ref}^{commit}`)).trim(); } catch {}
  }
  throw new Error('The project needs a base branch to read context files.');
}
export async function baseFile(project: Project, path: string, root?: string, commit?: string): Promise<string | null> {
  const ref = commit ?? await contextBase(project, root), file = join(project.subdir, path);
  const listing = await git(root ?? project.repo, '--literal-pathspecs', 'ls-tree', ref, '--', file);
  if (!listing) return null;
  if (!/^100[0-7]{3} blob /.test(listing)) throw new Error('Context files must be regular files.');
  return git(root ?? project.repo, 'show', `${ref}:${file}`);
}
export async function baseFiles(project: Project, folder: string, root?: string): Promise<string[]> {
  const ref = await contextBase(project, root);
  return (await git(root ?? project.repo, 'ls-tree', '-r', '--name-only', '-z', ref, '--', join(project.subdir, folder))).split('\0').filter(Boolean).map(p => p.slice(project.subdir ? project.subdir.length + 1 : 0));
}
