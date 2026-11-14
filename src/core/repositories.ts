import { stat, realpath, readFile } from 'node:fs/promises';
import { resolve, relative, basename, join, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ForemanError } from './types.ts';
const run = promisify(execFile);
export const expandHome = (path: string) => path === '~' ? homedir() : path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
export async function git(repo: string, ...args: string[]) {
  return (await run('git', ['-C', repo, ...args], { timeout: 5000, maxBuffer: 1024 * 1024 })).stdout.trim();
}
export async function repoCheck(path: unknown): Promise<any> {
  if (typeof path !== 'string' || !path.trim()) return { ok: false, error: 'Enter a folder path.' };
  let folder: string;
  try { folder = await realpath(resolve(expandHome(path))); if (!(await stat(folder)).isDirectory()) throw new Error(); }
  catch { return { ok: false, error: 'That path is not a folder.' }; }
  let repo: string;
  try { repo = await git(folder, 'rev-parse', '--show-toplevel'); }
  catch { return { ok: false, error: 'That folder is not a git repository.' }; }
  const branches = (await git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads')).split('\n').filter(Boolean).sort();
  const current = await git(repo, 'branch', '--show-current');
  const exists = async (name: string) => { try { return (await stat(join(folder, name))).isFile(); } catch { return false; } };
  const setup = await exists('package-lock.json') ? 'npm ci --ignore-scripts' : await exists('pnpm-lock.yaml') ? 'pnpm install --frozen-lockfile' : await exists('yarn.lock') ? 'yarn install --frozen-lockfile' : '';
  const checks: string[] = [];
  if (await exists('tsconfig.json')) checks.push('npx tsc --noEmit');
  try {
    const script = JSON.parse(await readFile(join(folder, 'package.json'), 'utf8')).scripts?.test;
    // Bare vitest/jest and CRA select interactive/watch modes; explicit run/CI modes are safe.
    if (typeof script === 'string' && !/(?:--watch|--interactive|--ui|\bwatch\b|\binquirer\b|\bprompt\b|react-scripts\s+test|no test specified)/i.test(script) &&
      !(/\bvitest\b/.test(script) && !/\brun\b|--run\b/.test(script))) checks.push('npm test');
  } catch { /* A missing/invalid package does not prevent inspecting the repo. */ }
  return { ok: true, repo, subdir: relative(repo, folder), name: basename(folder), branches, current, suggestion: { setup, checks } };
}
export async function validateRepo(repo: unknown, subdir: unknown, base: unknown) {
  const inspected = await repoCheck(repo);
  if (!inspected.ok) throw new ForemanError(inspected.error);
  if (typeof subdir !== 'string' || isAbsolute(subdir)) throw new ForemanError('Choose a subdirectory inside the repository.');
  const selected = resolve(inspected.repo, inspected.subdir, subdir);
  let actual: string;
  try { actual = await realpath(selected); if (!(await stat(actual)).isDirectory()) throw new Error(); }
  catch { throw new ForemanError('Choose an existing project subdirectory.'); }
  const rel = relative(inspected.repo, actual);
  if (rel === '..' || rel.startsWith('../')) throw new ForemanError('Choose a subdirectory inside the repository.');
  const branch = base ?? inspected.current;
  if (typeof branch !== 'string' || !branch || !inspected.branches.includes(branch)) throw new ForemanError('Choose an existing base branch.');
  return { repo: inspected.repo, subdir: rel, base: branch };
}
