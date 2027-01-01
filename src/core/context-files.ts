import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import type { Project } from './types.ts';

const exec = promisify(execFile);
// Preserve all bytes, unlike git helpers intended for hashes/status output.
function gitOutput(repo: string, ...args: string[]) {
  return exec('git', ['-C', repo, ...args], { timeout: 10000, maxBuffer: 4 * 1024 * 1024 });
}
async function git(repo: string, ...args: string[]) {
  return (await gitOutput(repo, ...args)).stdout;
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
// Match landing's remote selection. Feature branches are created on origin.
export async function rulesBase(project: Project): Promise<string> {
  const branch = project.base;
  if (!branch) return contextBase(project);
  const remotes = (await git(project.repo, 'remote')).trim().split('\n').filter(Boolean);
  if (!remotes.length) return contextBase(project);
  const configured = await git(project.repo, 'config', '--get', `branch.${branch}.remote`).then(s => s.trim(), error => {
    if (error.code === 1) return '';
    throw error;
  });
  const remote = remotes.includes(configured) ? configured : remotes.includes('origin') ? 'origin' : remotes[0];
  const ref = `refs/remotes/${remote}/${branch}`;
  try {
    return (await git(project.repo, 'rev-parse', '--verify', `${ref}^{commit}`)).trim();
  } catch (error) {
    if ((error as { code?: number }).code !== 128) throw error;
    // Older Git lacks show-ref --exists. for-each-ref warns and skips broken refs,
    // and silently skips dangling symbolic refs, so check both before falling back.
    const { stdout, stderr } = await gitOutput(project.repo, 'for-each-ref', '--format=%(refname)', ref);
    if (stderr || stdout.split('\n').includes(ref)) throw error;
    const symbolic = await git(project.repo, 'symbolic-ref', '--quiet', ref).then(() => true, lookup => {
      if (lookup.code === 1) return false;
      throw lookup;
    });
    if (symbolic) throw error;
    return contextBase(project);
  }
}
export async function baseFile(project: Project, path: string, root?: string, commit?: string): Promise<string | null> {
  const ref = commit ?? await contextBase(project, root), file = join(project.subdir, path);
  const listing = await git(root ?? project.repo, '--literal-pathspecs', 'ls-tree', ref, '--', file);
  if (!listing) return null;
  if (!/^100[0-7]{3} blob /.test(listing)) throw new Error('Context files must be regular files.');
  return git(root ?? project.repo, 'show', `${ref}:${file}`);
}
export async function baseFiles(project: Project, folder: string, root?: string, commit?: string): Promise<string[]> {
  const ref = commit ?? await contextBase(project, root);
  return (await git(root ?? project.repo, 'ls-tree', '-r', '--name-only', '-z', ref, '--', join(project.subdir, folder))).split('\0').filter(Boolean).map(p => p.slice(project.subdir ? project.subdir.length + 1 : 0));
}

export async function untrackedFiles(project: Project, paths: string[]): Promise<string[]> {
  if (!paths.length) return [];
  // Check only the named paths, including ignored files, without reading their contents.
  return (await git(project.repo, '--literal-pathspecs', 'ls-files', '--others', '--directory', '-z', '--', ...paths))
    .split('\0').filter(Boolean).map(path => path.replace(/\/$/, ''));
}
