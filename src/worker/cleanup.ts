import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { appendFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { atomicWrite, withLock } from '../core/files.ts';
import type { ForemanStore, Project, Settings } from '../core/index.ts';
import { git } from './git.ts';
import { findBuilds, stopCommand } from './command.ts';

const exec = promisify(execFile), day = 86400000;
const exists = (path: string) => lstat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
const beneath = (root: string, path: string) => { const rel = relative(root, path); return rel !== '..' && !rel.startsWith('..' + sep) && !rel.startsWith(sep); };
export const worktreeRoot = (settings: Settings) => resolve(settings.worker?.worktree_root ?? join(homedir(), 'Development/foreman-worktrees'));
export const derivedDataRoot = (settings: Settings) => resolve(process.env.FOREMAN_DERIVED_DATA ?? settings.worker?.derived_data_root ?? join(homedir(), 'Library/Developer/Xcode/DerivedData'));

/** Missing descendants are allowed for orphan detection; existing symlinks are never followed. */
export async function insideRoot(root: string, path: string): Promise<boolean> {
  root = resolve(root); path = resolve(path);
  if (!beneath(root, path)) return false;
  let cursor = root;
  for (const part of ['', ...relative(root, path).split(sep).filter(Boolean)]) {
    cursor = join(cursor, part);
    try { if ((await lstat(cursor)).isSymbolicLink()) return false; }
    catch (error: any) { if (error.code === 'ENOENT') return true; throw error; }
  }
  return beneath(await realpath(root), await realpath(path));
}
export async function folderBytes(path: string): Promise<number> {
  try { return Number((await exec('/usr/bin/du', ['-sk', path], { timeout: 60000 })).stdout.split(/\s/)[0]) * 1024 || 0; } catch { return 0; }
}
export async function workspacePath(folder: string): Promise<string | undefined> {
  const file = join(folder, 'info.plist');
  if (!await insideRoot(folder, file)) return;
  try { const value = (await exec('/usr/libexec/PlistBuddy', ['-c', 'Print :WorkspacePath', file], { timeout: 5000 })).stdout.trim(); if (value.startsWith('/')) return value; } catch {}
  try {
    const xml = await readFile(file, 'utf8');
    const value = xml.match(/<key>WorkspacePath<\/key>\s*<string>([^<]*)<\/string>/)?.[1];
    const decoded = value?.replace(/&(?:amp|lt|gt|quot|apos);/g, entity => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" })[entity]!);
    if (decoded?.startsWith('/')) return decoded;
  } catch {}
}
async function children(root: string) {
  if (!await insideRoot(root, root)) return [];
  return readdir(root, { withFileTypes: true }).then(entries => entries.filter(e => e.isDirectory()).map(e => join(root, e.name)), error => { if (error.code === 'ENOENT') return []; throw error; });
}
export async function buildFoldersFor(root: string, copy: string) {
  const found: string[] = [];
  for (const folder of await children(root)) {
    const workspace = await workspacePath(folder);
    if (workspace && await insideRoot(root, folder) && await insideRoot(copy, workspace)) found.push(folder);
  }
  return found;
}
const stoppers = new WeakMap<ForemanStore, (id: string) => Promise<unknown>>();
export function registerCleanupStop(store: ForemanStore, stop: (id: string) => Promise<unknown>) { stoppers.set(store, stop); }
const activeTemporary = new Set<string>();
// Keep these records after removal so a later sweep can collect leftover DerivedData.
async function temporaryOwnershipFile(store: ForemanStore, copy: string) {
  return store.path('cache', 'copy-ownership', createHash('sha256').update(resolve(copy)).digest('hex') + '.json');
}
async function ownsTemporary(store: ForemanStore, copy: string) {
  try { return JSON.parse(await readFile(await temporaryOwnershipFile(store, copy), 'utf8')).copy === resolve(copy); }
  catch { return false; }
}
export async function temporaryCopy(store: ForemanStore, project: Project, kind: string) {
  const root = join(worktreeRoot(await store.readSettings()), project.id);
  if (!await insideRoot(worktreeRoot(await store.readSettings()), root)) throw new Error('Unsafe copy root');
  await mkdir(root, { recursive: true });
  const copy = await mkdtemp(join(root, `_temporary-${kind}-`));
  await atomicWrite(await temporaryOwnershipFile(store, copy), JSON.stringify({ copy: resolve(copy) }));
  activeTemporary.add(copy); return copy;
}
type Removal = { path: string; bytes: number };
async function protectedOwner(store: ForemanStore, path: string) {
  const actual = await realpath(path).catch(() => resolve(path));
  for (const project of await store.listProjects()) {
    const owner = await realpath(project.repo).catch(() => resolve(project.repo));
    if (beneath(actual, owner) || beneath(owner, actual)) return true;
  }
  return false;
}
async function stopBuilds(folder: string, markers: { pid?: number; identity?: string }[] = []) {
  for (const build of await findBuilds(folder, markers)) {
    if (!build.owned) throw new Error('A command in this folder could not be verified as Foreman’s; kept the folder.');
    await stopCommand(build.pid);
  }
}
async function erase(root: string, path: string): Promise<Removal | undefined> {
  if (resolve(root) === resolve(path) || !await insideRoot(root, path)) throw new Error('Refusing cleanup outside a managed folder or through a symbolic link');
  if (!await exists(path)) return;
  const bytes = await folderBytes(path);
  if (!await insideRoot(root, path)) throw new Error('Cleanup path changed');
  await rm(path, { recursive: true, force: true }); return { path, bytes };
}
export async function removeCopy(store: ForemanStore, project: Pick<Project, 'id' | 'repo'>, options: { worktree: string; branch?: string; force?: boolean; keepBranchUnlessPushed?: boolean; taskId?: string; expiredBefore?: number; onRemoved?: (entry: Removal) => Promise<void> }) {
  return withLock(resolve(options.worktree) + ':cleanup', async () => {
    const settings = await store.readSettings(), root = worktreeRoot(settings), copy = resolve(options.worktree), dd = derivedDataRoot(settings);
    if (dirname(copy) !== join(root, project.id) || !await insideRoot(root, copy) || await protectedOwner(store, copy)) throw new Error('The copy is outside the allowed cleanup location or is a symbolic link');
    if (await lstat(join(copy, '.git')).then(info => info.isDirectory() || info.isSymbolicLink(), () => false)) throw new Error('Not a disposable git worktree');
    if (options.taskId && options.expiredBefore !== undefined) {
      const task = await store.getTask(options.taskId);
      if (!['done', 'cancelled'].includes(task.state) || task.worker?.process || Date.parse(task.updated) >= options.expiredBefore) return { removed: [], branchRemoved: false };
    }
    // A removed project still has a git common directory recorded in its surviving copy.
    if (!project.repo && await exists(copy)) {
      const common = await git(copy, ['rev-parse', '--path-format=absolute', '--git-common-dir'], AbortSignal.timeout(20000)).catch(() => '');
      if (basename(common) === '.git') project = { ...project, repo: dirname(common) };
    }
    let branch = options.branch;
    if (!branch && project.repo && await exists(copy)) {
      const current = await git(copy, ['symbolic-ref', '--quiet', '--short', 'HEAD'], AbortSignal.timeout(20000)).catch(() => '');
      if (current.startsWith('foreman/')) branch = current;
    }
    const name = basename(copy);
    if (branch && !(branch === `foreman/${name}` || name === '_release' && branch === `foreman/release-${project.id}` || /^foreman\/chat-[\w-]+$/.test(branch) && (name === 'chat' || name === `${branch.slice('foreman/'.length)}-task`))) throw new Error('The branch does not belong to this Foreman copy');
    if (options.taskId) await stoppers.get(store)?.(options.taskId);
    const markers = options.taskId ? [(await store.getTask(options.taskId)).trying ?? {}] : [];
    await stopBuilds(copy, markers);
    const actual = await realpath(copy).catch(() => copy);
    const folders = await buildFoldersFor(dd, copy), removed: Removal[] = [];
    for (const folder of folders) {
      if (await protectedOwner(store, folder)) throw new Error('The build folder overlaps an owner checkout');
      await stopBuilds(folder);
    }
    const add = async (entry: Removal) => { removed.push(entry); storageSizes.get(store)?.delete(project.id); await options.onRemoved?.(entry); };
    if (await exists(copy)) {
      const bytes = await folderBytes(copy);
      if (!await insideRoot(root, copy) || await protectedOwner(store, copy)) throw new Error('Cleanup path changed');
      try { if (!project.repo) throw new Error('Project removed'); await git(project.repo, ['worktree', 'remove', ...(options.force ? ['--force'] : []), copy], AbortSignal.timeout(20000)); }
      catch (error) {
        if (!options.force) throw error;
        await erase(root, copy);
        if (project.repo) await git(project.repo, ['worktree', 'prune'], AbortSignal.timeout(20000)).catch(() => {});
      }
      await add({ path: copy, bytes });
    }
    // Re-read ownership after git removes the copy; missing paths still have to pass every symlink check.
    for (const folder of folders) {
      const workspace = await workspacePath(folder);
      if (workspace && await insideRoot(root, workspace) && await insideRoot(copy, workspace) && !await protectedOwner(store, workspace)) {
        const entry = await erase(dd, folder); if (entry) await add(entry);
      }
    }
    const hash = createHash('sha256').update(actual).digest('hex');
    for (const ext of ['json', 'log']) {
      const entry = await erase(store.root, await store.path('cache', 'copies', project.id, `${hash}.${ext}`)); if (entry) await add(entry);
    }
    let branchRemoved = false;
    if (branch && project.repo && await git(project.repo, ['branch', '--list', branch], AbortSignal.timeout(20000))) {
      if (!options.keepBranchUnlessPushed || await git(project.repo, ['branch', '-r', '--contains', branch], AbortSignal.timeout(20000))) {
        await git(project.repo, ['branch', '-D', branch], AbortSignal.timeout(20000)); branchRemoved = true;
      }
    }
    activeTemporary.delete(copy); storageSizes.get(store)?.delete(project.id);
    return { removed, branchRemoved };
  });
}
async function record(store: ForemanStore, project: string, entry: Removal, reason: string) {
  await appendFile(await store.path('cleanup.jsonl'), JSON.stringify({ t: new Date().toISOString(), project, ...entry, reason }) + '\n');
}
export async function prunePrepared(store: ForemanStore, project: string, keep?: string): Promise<Removal[]> {
  const root = await store.path('cache', 'prepared', project), removed: Removal[] = [];
  for (const folder of await children(root)) if (basename(folder) !== keep && Date.now() - (await lstat(folder)).mtimeMs > 14 * day) {
    if (await protectedOwner(store, folder)) continue;
    const entry = await erase(store.root, folder); if (entry) { removed.push(entry); await record(store, project, entry, 'unused prepared cache'); }
  }
  return removed;
}
export async function lastSweep(store: ForemanStore): Promise<{ at?: string; freed: number; projects?: Record<string, number> }> {
  try { return JSON.parse(await readFile(await store.path('cleanup.json'), 'utf8')); } catch { return { freed: 0 }; }
}
export async function sweep(store: ForemanStore) {
  return withLock(await store.path('cleanup'), async () => {
    const settings = await store.readSettings(), root = worktreeRoot(settings), dd = derivedDataRoot(settings);
    const projects = await store.listProjects(), tasks = await store.listTasks(), totals: Record<string, number> = {};
    const errors: string[] = [];
    const add = async (project: string, entries: Removal[], reason: string) => { for (const entry of entries) { await record(store, project, entry, reason); totals[project] = (totals[project] ?? 0) + entry.bytes; } };
    for (const projectRoot of await children(root)) {
      if (!await insideRoot(root, projectRoot)) continue;
      const id = basename(projectRoot), project = projects.find(p => p.id === id);
      const chat = project ? await store.readChatSession(id) : undefined;
      for (const copy of await children(projectRoot)) {
        if (['_release', 'chat'].includes(basename(copy)) || activeTemporary.has(copy) || chat?.worktree === copy) continue;
        // A shared root (or a matching task name) is not evidence this data folder owns a copy.
        const task = tasks.find(t => t.project === id && t.worktree && resolve(t.worktree) === copy);
        if (!task && !await ownsTemporary(store, copy)) continue;
        if (task && (!['done', 'cancelled'].includes(task.state) || task.worker?.process || Date.now() - Date.parse(task.updated) <= (project?.keep_finished_days ?? 1) * day)) continue;
        if (!task && (await store.listTasks()).some(t => t.worktree && resolve(t.worktree) === copy)) continue;
        if (!task && basename(copy).startsWith('_temporary-') && Date.now() - (await lstat(copy)).mtimeMs < day) continue;
        try { await removeCopy(store, project ?? { id, repo: '' }, { worktree: copy, branch: task?.branch, taskId: task?.id, force: true, keepBranchUnlessPushed: task?.state === 'done', expiredBefore: Date.now() - (project?.keep_finished_days ?? 1) * day, onRemoved: entry => add(id, [entry], 'expired copy') }); }
        catch (error) { errors.push(`${copy}: ${(error as Error).message}`); }
      }
    }
    for (const folder of await children(dd)) {
      const workspace = await workspacePath(folder);
      if (!workspace || !await insideRoot(root, workspace) || await protectedOwner(store, workspace) || await protectedOwner(store, folder)) continue;
      const parts = relative(root, workspace).split(sep);
      if (parts.length < 3) continue;
      const copy = join(root, parts[0], parts[1]);
      const task = tasks.find(t => t.project === parts[0] && t.worktree && resolve(t.worktree) === copy);
      if (!task && !await ownsTemporary(store, copy)) continue;
      if (task && (!['done', 'cancelled'].includes(task.state) || task.worker?.process)) continue;
      if (await exists(copy)) continue;
      try {
        await stopBuilds(folder);
        if (await workspacePath(folder) !== workspace || !await insideRoot(root, workspace) || await exists(copy) || await protectedOwner(store, workspace)) continue;
        const entry = await erase(dd, folder); if (entry) await add(parts[0], [entry], 'orphaned Xcode build folder');
      }
      catch (error) { errors.push(`${folder}: ${(error as Error).message}`); }
    }
    for (const folder of await children(await store.path('cache', 'prepared'))) {
      const id = basename(folder);
      const entries = await withLock(folder, () => prunePrepared(store, id));
      totals[id] = (totals[id] ?? 0) + entries.reduce((n, e) => n + e.bytes, 0);
    }
    for (const task of tasks) {
      const project = projects.find(p => p.id === task.project);
      if (!['done', 'cancelled'].includes(task.state) || task.trying?.running || Date.now() - Date.parse(task.updated) <= (project?.keep_finished_days ?? 1) * day) continue;
      const folder = dirname(await store.taskFile(task.id)), runs = join(folder, 'runs');
      if (!await insideRoot(store.root, runs)) { errors.push(`${runs}: symbolic link refused`); continue; }
      const logs = ['try.log', 'preparation.log', ...(await readdir(runs).catch(() => [])).filter(name => name.endsWith('-base.log')).map(name => join('runs', name))];
      for (const log of logs) { const entry = await erase(store.root, join(folder, log)); if (entry) await add(task.project, [entry], 'expired build log'); }
    }
    const result = { at: new Date().toISOString(), freed: Object.values(totals).reduce((a, b) => a + b, 0), projects: totals, errors };
    await atomicWrite(await store.path('cleanup.json'), JSON.stringify(result)); storageSizes.delete(store); return result;
  });
}
const storageSizes = new WeakMap<ForemanStore, Map<string, { at: number; value: Promise<unknown> }>>();
export async function buildStorage(store: ForemanStore, project: Project): Promise<any> {
  let cache = storageSizes.get(store); if (!cache) storageSizes.set(store, cache = new Map());
  const previous = cache.get(project.id); if (previous && Date.now() - previous.at < 60000) return previous.value;
  const value = (async () => {
    const settings = await store.readSettings(), root = worktreeRoot(settings), dd = derivedDataRoot(settings), rows = [];
    for (const copy of await children(join(root, project.id))) {
      if (!await insideRoot(root, copy) || await protectedOwner(store, copy)) continue;
      const folders = await buildFoldersFor(dd, copy);
      rows.push({ name: basename(copy) === '_release' ? 'Release copy' : basename(copy), path: copy, bytes: await folderBytes(copy), build_bytes: (await Promise.all(folders.map(folderBytes))).reduce((a, b) => a + b, 0) });
    }
    const owner = (await Promise.all((await buildFoldersFor(dd, project.repo)).map(folderBytes))).reduce((a, b) => a + b, 0);
    return { copies: rows, prepared: await folderBytes(await store.path('cache', 'prepared', project.id)), owner, last: await lastSweep(store) };
  })();
  cache.set(project.id, { at: Date.now(), value }); return value;
}
export class CleanupSweep {
  #timer?: ReturnType<typeof setInterval>;
  readonly store: ForemanStore;
  constructor(store: ForemanStore) { this.store = store; }
  start() {
    if (this.#timer || process.env.FOREMAN_WORKER === 'off') return;
    void sweep(this.store).catch(() => {});
    this.#timer = setInterval(() => { void this.tick().catch(() => {}); }, 3600000); this.#timer.unref();
  }
  async tick() { const last = await lastSweep(this.store); if (!last.at || Date.now() - Date.parse(last.at) >= day) await sweep(this.store); }
  stop() { clearInterval(this.#timer); this.#timer = undefined; }
}
