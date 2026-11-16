import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat } from 'node:fs/promises';
import { basename, dirname, normalize, resolve } from 'node:path';
import type { ForemanStore } from '../core/store.ts';

const run = promisify(execFile);
const generated = new Set(['node_modules', 'Pods', 'build', 'DerivedData', 'dist', 'coverage', 'tmp', '__pycache__', 'xcuserdata']);
const buildFiles = ['*.pbxproj', '*.podspec', 'Podfile', '*.gradle', '*.kts', '*.json', '*.js', '*.cjs', '*.mjs', '*.ts', '*.tsx', '*.rb', '*.sh', '*.plist', '*.yml', '*.yaml', '*.swift', '*.kt', 'justfile', 'Makefile', 'Fastfile'];
interface Problem { path: string; kind: 'missing-shared'; mentioned_in: string[]; directory: boolean }
interface Preflight { checked_at: string; problems: Problem[]; partial?: true }
const caches = new WeakMap<ForemanStore, Map<string, { at: number; key: string; result: Promise<Preflight> }>>();

/** Advice only. Git reads the owner's checkout; nothing installs, builds or writes there. */
export async function releasePreflight(store: ForemanStore, id: string, refresh = false): Promise<Preflight> {
  const project = await store.getProject(id), key = JSON.stringify([project.repo, project.subdir, project.share]);
  let cache = caches.get(store); if (!cache) caches.set(store, cache = new Map());
  const saved = cache.get(id);
  if (!refresh && saved?.key === key && Date.now() - saved.at < 60000) return saved.result;
  const result = check(); cache.set(id, { at: Date.now(), key, result });
  try { return await result; } catch (error) { if (cache.get(id)?.result === result) cache.delete(id); throw error; }

  async function check(): Promise<Preflight> {
    const root = resolve(project.repo, project.subdir), until = Date.now() + 20000;
    const result: Preflight = { checked_at: new Date().toISOString(), problems: [] };
    const git = async (...args: string[]) => {
      if (Date.now() >= until) { result.partial = true; return ''; }
      try { return (await run('git', ['-C', root, ...args], { timeout: Math.max(1, until - Date.now()), maxBuffer: 16 * 1024 * 1024 })).stdout; }
      catch (error: any) { if (error.killed || Date.now() >= until) { result.partial = true; return error.stdout ?? ''; } if (error.code === 1 && args[0] === 'grep') return ''; throw error; }
    };
    const shared = (project.share ?? []).map(path => normalize(path).replace(/\/$/, ''));
    const paths = (await git('ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z')).split('\0').filter(Boolean)
      .map(path => path.replace(/\/$/, '')).filter(path => !path.split('/').some(part => part.startsWith('.') || generated.has(part)) && !/\.(?:log|ipa|zip|tsbuildinfo|xcarchive|md|txt)$/.test(path)) // notes and docs are never build inputs
      .filter(path => !shared.some(share => path === share || path.startsWith(share + '/'))).sort().slice(0, 300);
    for (let i = 0; i < paths.length && !result.partial; i += 4) {
      await Promise.all(paths.slice(i, i + 4).map(async path => {
        if (Date.now() >= until) { result.partial = true; return; }
        let info; try { info = await lstat(resolve(root, path)); } catch { return; }
        if (!info.isDirectory() && !info.isFile()) return;
        const base = basename(path), parent = dirname(path) === '.' ? '' : basename(dirname(path)) + '/';
        const needle = base.includes('.') && base.length >= 6 ? base : parent + base;
        const mentioned = (await git('grep', '-l', '-z', '-F', '-e', needle, '--', ...buildFiles)).split('\0').filter(Boolean).sort();
        if (mentioned.length) result.problems.push({ path, kind: 'missing-shared', mentioned_in: mentioned, directory: info.isDirectory() });
      }));
    }
    result.problems.sort((a, b) => a.path.localeCompare(b.path));
    return result;
  }
}
