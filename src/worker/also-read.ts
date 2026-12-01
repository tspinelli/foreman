import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { withheldPaths } from '../core/secrets.ts';
import type { ForemanStore, Project, Task } from '../core/index.ts';

export interface AlsoRead {
  id: string; name: string; repo: string; folder: string; gitDir: string; branch: string; dirty: boolean | 'unknown';
  withheld: string[];
}
interface AlsoReadResult {
  ok: AlsoRead[];
  skipped: { id: string; reason: string }[];
  withheld?: string[];
}
const exec = promisify(execFile);
const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
};

export async function alsoReadFor(store: ForemanStore, project: Project, task: Task,
  writable: { cwd: string; worktree?: string; gitDir?: string }, signal: AbortSignal): Promise<AlsoReadResult> {
  const result: AlsoReadResult = { ok: [], skipped: [] };
  if (!task.also_read?.length) return result;
  result.withheld = withheldPaths(project);
  const ownRepo = await realpath(project.repo).catch(() => resolve(project.repo));
  const canonical = (path: string) => realpath(path).catch(() => undefined);
  const ownGitDir = writable.gitDir && await canonical(writable.gitDir);
  const roots = await Promise.all([writable.cwd, writable.worktree].filter((path): path is string => Boolean(path)).map(canonical));
  if (writable.gitDir) roots.push(ownGitDir || undefined);
  const env = {
    PATH: process.env.PATH?.split(delimiter).filter(isAbsolute).join(delimiter),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0',
  };
  for (const id of new Set(task.also_read)) {
    if (id === project.id) continue;
    let other;
    try { other = await store.getProject(id); }
    catch (error) { if ((error as { code?: string }).code !== 'NOT_FOUND') throw error; }
    const skip = (reason: string) => result.skipped.push({ id, reason });
    if (!other) { skip('The project is no longer on the board.'); continue; }
    const repo = await realpath(other.repo).catch(() => undefined);
    const folder = repo && await realpath(join(repo, other.subdir)).catch(() => undefined);
    if (!repo || !folder) { skip('The checkout folder could not be resolved.'); continue; }
    const git = async (args: string[]) => (await exec('git', [
      '--no-pager', '--no-optional-locks', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'protocol.allow=never', ...args,
    ], { cwd: repo, env, signal, timeout: 5000 })).stdout.trim();
    const common = await git(['rev-parse', '--git-common-dir']).catch(() => '');
    const gitDir = common && await realpath(resolve(repo, common)).catch(() => undefined);
    if (!gitDir) { skip('The Git directory could not be resolved.'); continue; }
    if (repo === ownRepo || gitDir === ownGitDir) { skip('It shares this task’s Git repository.'); continue; }
    if (roots.some(root => !root || [folder, gitDir].some(path => inside(root, path) || inside(path, root)))) {
      skip('Its checkout or Git directory overlaps a path the task can write to.');
      continue;
    }
    let branch = 'unknown';
    try { branch = await git(['symbolic-ref', '--short', '-q', 'HEAD']); }
    catch (error) {
      if ((error as { code?: number }).code === 1) {
        const sha = await git(['rev-parse', '--short', 'HEAD']).catch(() => '');
        if (sha) branch = 'detached at ' + sha;
      }
    }
    let dirty: AlsoRead['dirty'] = 'unknown';
    try {
      // Status may run a configured clean filter while comparing tracked files.
      const keys = await git(['config', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.'])
        .catch(error => { if (error.code === 1) return ''; throw error; });
      // Git splits -c overrides at the first '=', so these filters cannot be disabled by name.
      if (keys.includes('=')) throw new Error('Cannot disable filters with an equals sign in the name.');
      const filters = keys.split('\0').filter(key => /\.(clean|process|required)$/.test(key))
        .flatMap(key => ['-c', key + (key.endsWith('.required') ? '=false' : '=')]);
      dirty = Boolean(await git([...filters, 'status', '--porcelain', '--untracked-files=no', '--ignore-submodules=all']));
    } catch { /* Metadata is unavailable. The checkout is still readable. */ }
    result.ok.push({ id, name: other.name, repo, folder, gitDir, branch, dirty, withheld: withheldPaths(other) });
  }
  signal.throwIfAborted();
  return result;
}

export function alsoReadPrompt({ ok, skipped }: AlsoReadResult): string {
  if (!ok.length && !skipped.length) return '';
  const lines = ok.map(({ id, name, folder, branch, dirty }) =>
    `- ${name} (${id}), ${folder}, branch ${branch}, uncommitted changes: ${dirty === 'unknown' ? dirty : dirty ? 'yes' : 'no'}.`);
  if (ok.length) {
    const project = ok[0].id;
    lines.push(
      'Read these folders as they are on disk now, including uncommitted and Git-ignored files. Never write there. Private files are refused.',
      'With project set in the git tool, HEAD is that checkout’s current commit.',
      `Use the read-only git tool for their Git history, for example ${JSON.stringify({ project, args: ['grep', '-n', '-e', 'exportFormat'] })}, then ${JSON.stringify({ project, args: ['show', 'HEAD:path/File.swift'] })}.`,
      'If you write a report, say which branch and working tree state you read.',
    );
  }
  lines.push(...skipped.map(({ id, reason }) => `- Skipped ${id}: ${reason}`));
  return '\n\nAlso read:\n' + lines.join('\n') + '\n';
}
