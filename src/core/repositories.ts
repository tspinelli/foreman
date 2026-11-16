import { stat, lstat, realpath, readFile, readdir } from 'node:fs/promises';
import { resolve, relative, basename, join, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ForemanError } from './types.ts';
const run = promisify(execFile);
export const expandHome = (path: string) => path === '~' ? homedir() : path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
export async function git(repo: string, ...args: string[]) {
  return (await run('git', ['-C', repo, ...args], { timeout: 20000, maxBuffer: 64 * 1024 * 1024 })).stdout.trim();
}
export async function ignored(folder: string, path: string) {
  try { await git(folder, 'check-ignore', '-q', '--', path); return true; } catch (error: any) { if (error.code === 1) return false; throw error; }
}
/**
 * A browser never tells a page where a dropped folder lives, only its name and what is inside it.
 * Find the folder on this Mac from that: Spotlight first, then a shallow look in the usual places.
 */
export async function findFolder(input: any): Promise<{ matches: string[] }> {
  const name = typeof input?.name === 'string' ? input.name.trim() : '';
  if (!name || name.includes('/') || name.length > 255) throw new ForemanError('Drop a folder.');
  const children: string[] = Array.isArray(input?.children) ? input.children.filter((item: unknown) => typeof item === 'string').slice(0, 80) : [];
  const home = homedir(), found = new Set<string>();
  const skip = (path: string) => /\/(?:Library|node_modules|\.Trash|foreman-worktrees|\.git)(?:\/|$)/.test(path) || path.split('/').some(part => part.startsWith('.') && part.length > 1);
  try {
    const { stdout } = await run('/usr/bin/mdfind', ['-onlyin', home, `kMDItemFSName == "${name.replaceAll('\\', '').replaceAll('"', '')}"c`], { timeout: 8000, maxBuffer: 8 * 1024 * 1024 });
    for (const path of stdout.split('\n').filter(Boolean)) if (basename(path).toLowerCase() === name.toLowerCase() && !skip(path)) found.add(path);
  } catch { /* Spotlight may be off; the shallow look below still runs */ }
  if (!found.size) {
    let level = [home, ...['Development', 'Developer', 'Projects', 'Code', 'Documents', 'Desktop', 'src'].map(dir => join(home, dir))];
    for (let depth = 0; depth < 3 && found.size < 5; depth++) {
      const next: string[] = [];
      for (const dir of level) {
        let names: string[] = []; try { names = await readdir(dir); } catch { continue; }
        for (const entry of names) {
          if (entry.startsWith('.') || entry === 'node_modules' || entry === 'Library') continue;
          const path = join(dir, entry);
          if (entry.toLowerCase() === name.toLowerCase()) found.add(path); else if (next.length < 4000) next.push(path);
        }
      }
      level = next;
    }
  }
  const scored: { path: string; score: number }[] = [];
  for (const path of found) {
    try { if (!(await stat(path)).isDirectory()) continue; } catch { continue; }
    let inside: string[] = []; try { inside = await readdir(path); } catch {}
    scored.push({ path, score: children.filter(child => inside.includes(child)).length });
  }
  scored.sort((a, b) => b.score - a.score || a.path.length - b.path.length);
  // When what was dropped matches one folder's contents clearly better than the rest, that is the one.
  const best = scored[0], clear = best && children.length && best.score > 0 && (scored.length === 1 || best.score > scored[1].score);
  return { matches: (clear ? [best] : scored).slice(0, 6).map(item => item.path) };
}
/** The Mac's own folder chooser (it has a New Folder button). Shown on this Mac's screen; resolves when the owner picks or cancels. */
export async function pickFolder(): Promise<{ path?: string; cancelled?: boolean }> {
  if (process.platform !== 'darwin') throw new ForemanError('Choosing a folder this way works only on a Mac. Type the path instead.', 501);
  try {
    const { stdout } = await run('/usr/bin/osascript', ['-e', 'tell me to activate', '-e', 'POSIX path of (choose folder with prompt "Choose the project folder for Foreman. Use New Folder to create one.")'], { timeout: 10 * 60 * 1000 });
    return { path: stdout.trim().replace(/\/$/, '') };
  } catch (error: any) {
    if (/-128|User canceled/i.test(String(error?.stderr ?? error?.message))) return { cancelled: true };
    throw new ForemanError('The folder chooser could not be opened on this Mac. Type the path instead.', 500);
  }
}
/** Turn a folder that is not yet a git repository into one, with a first commit so work can branch from it. Never touches an existing repository. */
export async function repoInit(path: unknown): Promise<{ ok: true }> {
  if (typeof path !== 'string' || !path.trim()) throw new ForemanError('Enter a folder path.');
  let folder: string;
  try { folder = await realpath(resolve(expandHome(path))); if (!(await stat(folder)).isDirectory()) throw new Error(); } catch { throw new ForemanError('That path is not a folder.'); }
  let inside = true; try { await git(folder, 'rev-parse', '--show-toplevel'); } catch { inside = false; }
  if (inside) throw new ForemanError('That folder is already inside a git repository.', 409);
  try {
    await git(folder, 'init', '-b', 'main');
    await git(folder, 'add', '-A');
    await git(folder, 'commit', '--allow-empty', '-m', 'Start the project');
  } catch (error: any) { throw new ForemanError('Git could not start a repository there: ' + String(error?.stderr || error?.message || '').trim().split('\n').at(-1), 500); }
  return { ok: true };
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
  const gates: Record<string, string> = {};
  let pkg: any = {};
  const targets = new Map<string, { name: string; full: string; fast?: string }>();
  const targetName = (name: string) => /^(?:sim-[\w:.-]+|ios[\w:.-]*|start)$/.test(name);
  if (await exists('tsconfig.json')) { checks.push('npx tsc --noEmit'); gates.types = 'npx tsc --noEmit'; }
  if ((await readdir(folder)).some(name => /^(?:eslint\.config\.(?:[cm]?[jt]s)|\.eslintrc(?:\.(?:[cm]?js|json|ya?ml))?)$/.test(name))) gates.lint = 'npx eslint {files}';
  try {
    pkg = JSON.parse(await readFile(join(folder, 'package.json'), 'utf8'));
    const script = pkg.scripts?.test;
    if (pkg.eslintConfig && typeof pkg.eslintConfig === 'object') gates.lint ??= 'npx eslint {files}';
    if (typeof pkg.scripts?.lint === 'string' && pkg.scripts.lint.trim()) gates.lint ??= /\beslint\b/.test(pkg.scripts.lint) ? 'npx eslint {files}' : 'npm run lint -- {files}';
    const dependencies = { ...pkg.dependencies, ...pkg.devDependencies };
    if (dependencies.jest) gates.tests = 'npx jest --findRelatedTests {files} --passWithNoTests';
    else if (dependencies.vitest) gates.tests = 'npx vitest related --run {files} --passWithNoTests';
    // Bare vitest/jest and CRA select interactive/watch modes; explicit run/CI modes are safe.
    if (typeof script === 'string' && !/(?:--watch|--interactive|--ui|\bwatch\b|\binquirer\b|\bprompt\b|react-scripts\s+test|no test specified)/i.test(script) &&
      !(/\bvitest\b/.test(script) && !/\brun\b|--run\b/.test(script))) checks.push('npm test');
  } catch { /* A missing/invalid package does not prevent inspecting the repo. */ }
  for (const name of Object.keys(pkg.scripts ?? {})) if (targetName(name) && typeof pkg.scripts[name] === 'string' && pkg.scripts[name].trim()) targets.set(name, { name, full: `npm run ${name}` });
  for (const file of ['justfile', 'Justfile', '.justfile']) {
    try {
      const source = await readFile(join(folder, file), 'utf8');
      for (const match of source.matchAll(/^([\w-]+)(?:[ \t]+[^:\n]+)?:[^=\n]*(?:$|\n)/gm)) if (targetName(match[1])) targets.set(match[1], { name: match[1], full: `just ${match[1]}` });
      break;
    } catch { /* No justfile. */ }
  }
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  if (deps['expo-dev-client']) for (const target of targets.values()) target.fast = 'npx expo start --dev-client';
  const names = await readdir(folder);
  const appConfig = names.some(name => /^(?:app.json|app.config\.[\w.]+)$/.test(name)) && Boolean(deps.expo || deps['react-native']);
  const share: string[] = [];
  const inputs = async (path: string, root = false): Promise<boolean> => {
    const info = await stat(join(folder, path));
    if (info.isFile()) return await ignored(folder, path);
    if (!info.isDirectory()) return false;
    if (!root && await ignored(folder, path)) { share.push(path); return true; }
    let found = false;
    for (const entry of await readdir(join(folder, path), { withFileTypes: true })) {
      if (entry.name.startsWith('.') || /^(?:node_modules|build|dist|out|target|web-build|docs?|coverage|ios|android)$/i.test(entry.name) || entry.isSymbolicLink()) continue;
      const child = join(path, entry.name);
      if (entry.isDirectory()) found = await inputs(child) || found;
      else if (entry.isFile() && !/\.(?:md|mdx|rst|pdf)$/i.test(entry.name) && await ignored(folder, child)) { share.push(child); found = true; }
    }
    return found;
  };
  for (const name of names) {
    if ((await lstat(join(folder, name))).isSymbolicLink()) continue;
    if (/^\.env/.test(name) && (await stat(join(folder, name))).isFile() && await ignored(folder, name)) share.push(name);
    if (['assets', 'data', 'config'].includes(name)) await inputs(name, true);
    if (appConfig && ['ios', 'android'].includes(name) && await ignored(folder, name)) share.push(name);
  }
  return { ok: true, repo, subdir: relative(repo, folder), name: basename(folder), branches, current, suggestion: { setup, checks, gates, share, try: [...targets.values()] } };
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
