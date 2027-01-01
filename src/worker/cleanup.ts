import { folderRemovalOptions } from './folder-removal.ts';
import { xcodeCacheItem } from './xcode-cache.ts';
import { commandPriority } from './runner.ts';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { appendFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { forgetReferenceLinks } from '../core/shared.ts';
import { atomicWrite, withLock } from '../core/files.ts';
import { ForemanError } from '../core/index.ts';
import type { ForemanStore, Project, Settings, Task } from '../core/index.ts';
import { baseHead, git, unlandedFiles } from './git.ts';
import { isCodeTask } from '../core/decision.ts';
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
export async function directoryInside(root: string, path: string): Promise<boolean> {
  if (!root || !isAbsolute(path) || path.includes('\0') || path.split(sep).includes('..')) return false;
  try { return await insideRoot(root, path) && (await lstat(path, { throwIfNoEntry: false }))?.isDirectory() === true; }
  catch { return false; }
}
export async function folderBytes(path: string): Promise<number> {
  try { return await measuredBytes(path); } catch { return 0; }
}
export async function measuredBytes(path: string, background = false, signal?: AbortSignal) {
  const invocation = commandPriority('/usr/bin/du', ['-sk', path], background);
  const { stdout } = await exec(invocation.command, invocation.args, { timeout: 60000, signal });
  const bytes = Number.parseInt(stdout.trimStart(), 10) * 1024;
  if (!Number.isFinite(bytes)) throw new Error('Could not measure ' + path);
  return bytes;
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
export async function protectedOwner(store: ForemanStore, path: string) {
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
export async function erase(root: string, path: string, eligible?: () => Promise<boolean>): Promise<Removal | undefined> {
  if (resolve(root) === resolve(path) || !await insideRoot(root, path)) throw new Error('Refusing cleanup outside a managed folder or through a symbolic link');
  if (!await exists(path)) return;
  const bytes = await folderBytes(path);
  if (eligible && !await eligible()) return;
  if (!await insideRoot(root, path)) throw new Error('Cleanup path changed');
  await rm(path, folderRemovalOptions); return { path, bytes };
}
type StorageTask = Pick<Task, 'id' | 'project' | 'state' | 'updated' | 'branch' | 'worktree' | 'landed_commit' | 'unlanded'> & {
  worker?: Pick<NonNullable<Task['worker']>, 'process'>;
  trying?: Pick<NonNullable<Task['trying']>, 'running'>;
  preparation?: Pick<NonNullable<Task['preparation']>, 'key'>;
};
const finished = (task: StorageTask) => (task.state === 'cancelled' || task.state === 'done' && !task.unlanded) && !task.worker?.process && !task.trying?.running;
async function finishedAt(store: ForemanStore, task: StorageTask) {
  const event = (await store.readEvents(task.id)).findLast(e => e.data.to === 'done' || e.data.to === 'cancelled');
  return Date.parse(event?.t ?? task.updated);
}
const gitRead = (repo: string, args: string[]) => git(repo, args, AbortSignal.timeout(20000));
async function listedWorktree(repo: string, actual: string) {
  const listing = await gitRead(repo, ['worktree', 'list', '--porcelain', '-z']);
  return listing.split('\0\0').map(entry => entry.split('\0')).find(([path]) => path === 'worktree ' + actual);
}
async function registered(repo: string, copy: string) {
  return !!await listedWorktree(repo, await realpath(copy));
}
async function unsafeGitDir(copy: string) {
  return lstat(join(copy, '.git')).then(info => !info.isFile(), error => { if (error.code === 'ENOENT') return false; throw error; });
}
async function untracked(copy: string, path: string) {
  copy = resolve(copy); path = resolve(path);
  if (path === copy || !await insideRoot(copy, path)) return false;
  for (let parent = dirname(path); parent !== copy; parent = dirname(parent)) {
    if (await exists(join(parent, '.git'))) return false;
  }
  if ((await lstat(path)).isDirectory() && await exists(join(path, '.git'))) return false;
  return !await gitRead(copy, ['--literal-pathspecs', 'ls-files', '-z', '--', relative(copy, path)]);
}
async function disposableBuildPath(store: ForemanStore, root: string, task: StorageTask, path: string) {
  const copy = task.worktree!;
  if (!finished(task) || dirname(copy) !== join(root, task.project) || !await insideRoot(root, path) || await protectedOwner(store, path) || await unsafeGitDir(copy)) return false;
  if (basename(copy) !== task.id && !(task.branch?.startsWith('foreman/chat-') && basename(copy) === task.branch.slice('foreman/'.length) + '-task')) return false;
  const project = await store.getProject(task.project);
  if (await registered(project.repo, copy)) return await exists(join(copy, '.git')) && untracked(copy, path);
  // An unregistered copy has no usable index. Check its recorded commit or surviving task branch.
  const ref = task.landed_commit && /^[a-f0-9]{7,64}$/i.test(task.landed_commit) ? task.landed_commit : task.branch === 'foreman/' + task.id ? 'refs/heads/' + task.branch : undefined;
  if (!ref || await exists(join(copy, '.git')) || await exists(join(copy, 'HEAD'))) return false;
  for (let parent = path; parent !== resolve(copy); parent = dirname(parent)) {
    if (await exists(join(parent, '.git'))) return false;
  }
  return !await gitRead(project.repo, ['--literal-pathspecs', 'ls-tree', '-z', ref, '--', relative(copy, path)]).catch(() => 'unknown');
}
async function buildOutputPaths(store: ForemanStore, root: string, task: StorageTask) {
  const paths: string[] = [];
  if (!task.worktree || !finished(task)) return paths;
  for (const name of ['ios/build', 'android/build', 'android/app/build']) {
    const path = resolve(task.worktree, name);
    if (await insideRoot(root, path) && await exists(path) && await disposableBuildPath(store, root, task, path)) paths.push(path);
  }
  return paths;
}
export async function removeBuildOutput(store: ForemanStore, root: string, task: StorageTask) {
  const copy = task.worktree!;
  return withLock(resolve(copy) + ':cleanup', async () => {
    const removed: Removal[] = [];
    for (const path of await buildOutputPaths(store, root, task)) {
      const entry = await erase(root, path, async () => {
        const latest = await store.getTask(task.id);
        return latest.worktree === copy && await disposableBuildPath(store, root, latest, path) && !(await findBuilds(copy)).length;
      });
      if (entry) { removed.push(entry); await record(store, task.project, entry, 'finished task build output'); }
    }
    return removed;
  });
}
export async function removeCopy(store: ForemanStore, project: Pick<Project, 'id' | 'repo'>, options: { worktree: string; branch?: string; force?: boolean; keepBranchUnlessPushed?: boolean; taskId?: string; expiredBefore?: number; keepBranch?: boolean; onRemoved?: (entry: Removal) => Promise<void> }) {
  return withLock(resolve(options.worktree) + ':cleanup', async () => {
    const settings = await store.readSettings(), root = worktreeRoot(settings), copy = resolve(options.worktree), dd = derivedDataRoot(settings);
    if (dirname(copy) !== join(root, project.id) || !await insideRoot(root, copy) || await protectedOwner(store, copy)) throw new Error('The copy is outside the allowed cleanup location or is a symbolic link');
    const gitFile = join(copy, '.git');
    if (await lstat(gitFile).then(info => info.isDirectory() || info.isSymbolicLink(), () => false)) throw new Error('Not a disposable git worktree');
    if (options.taskId && basename(copy) !== options.taskId && !(options.branch?.startsWith('foreman/chat-') && basename(copy) === options.branch.slice('foreman/'.length) + '-task')) throw new Error('The folder does not belong to this task.');
    if (options.taskId && options.expiredBefore !== undefined) {
      const task = await store.getTask(options.taskId);
      if (!finished(task) || task.worktree !== copy || await finishedAt(store, task) >= options.expiredBefore) return { removed: [], branchRemoved: false };
      // Retention can run before the worker discovers an old Done task, even with the worker off.
      if (task.state === 'done' && isCodeTask(task) && task.branch && !task.reverts) {
        const signal = AbortSignal.timeout(20000);
        const base = task.landed_commit ?? await baseHead(project.repo, signal, (await store.getProject(project.id)).base);
        // Without .git there is no working tree status to inspect. Still check the recorded branch.
        const work = await exists(gitFile) ? task : { ...task, worktree: undefined };
        if (await unlandedFiles(project.repo, base, work, signal)) return { removed: [], branchRemoved: false };
      }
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
    if (options.taskId && (options.expiredBefore !== undefined || !options.force)) {
      const latest = await store.getTask(options.taskId);
      if (!finished(latest) || (await findBuilds(copy)).length) throw new Error('A task or build is still using the copy.');
    }
    if (options.taskId) await stoppers.get(store)?.(options.taskId);
    const markers = options.taskId ? [(await store.getTask(options.taskId)).trying ?? {}] : [];
    await stopBuilds(copy, markers);
    const actual = await realpath(copy).catch(() => copy);
    const folders = await buildFoldersFor(dd, copy), removed: Removal[] = [];
    for (const folder of folders) {
      if (await protectedOwner(store, folder)) throw new Error('The build folder overlaps an owner checkout');
      await stopBuilds(folder);
    }
    const add = async (entry: Removal) => { removed.push(entry); await options.onRemoved?.(entry); };
    const copyExists = await exists(copy);
    let usedFallback = false;
    if (copyExists) {
      const bytes = await folderBytes(copy);
      if (!await insideRoot(root, copy) || await protectedOwner(store, copy)) throw new Error('Cleanup path changed');
      try { if (!project.repo) throw new Error('Project removed'); await git(project.repo, ['worktree', 'remove', ...(options.force ? ['--force'] : []), copy], AbortSignal.timeout(300000), 300000); }
      catch (error) {
        const task = options.taskId ? await store.getTask(options.taskId) : undefined;
        if (task ? !finished(task) || task.worktree !== copy : !await ownsTemporary(store, copy)) throw error;
        if (!project.repo && task) throw error;
        const listing = project.repo ? await listedWorktree(project.repo, actual) : undefined;
        if (listing && (!task || await exists(gitFile) || !listing.some(line => line === 'prunable' || line.startsWith('prunable ')))) throw error;
        if (await protectedOwner(store, copy) || await unsafeGitDir(copy)) throw error;
        const bare = await exists(join(copy, 'HEAD')) && await exists(join(copy, 'objects'));
        if (bare || await exists(gitFile) && await gitRead(copy, ['rev-parse', '--absolute-git-dir']).catch(() => '')) throw error;
        await stopBuilds(copy);
        await erase(root, copy);
        if (project.repo) {
          await gitRead(project.repo, ['worktree', 'prune', '--expire', 'now']);
          if (await listedWorktree(project.repo, actual)) throw new Error('Git still lists the removed task folder.');
        }
        usedFallback = true;
      }
      await add({ path: copy, bytes });
    }
    await forgetReferenceLinks(store, project.id, actual);
    // Re-read ownership after git removes the copy; missing paths still have to pass every symlink check.
    for (const folder of folders) {
      const workspace = await workspacePath(folder);
      if (workspace && await insideRoot(root, workspace) && await insideRoot(copy, workspace) && !await protectedOwner(store, workspace)) {
        const entry = await erase(dd, folder); if (entry) await add(entry);
      }
    }
    const hash = createHash('sha256').update(actual).digest('hex');
    for (const ext of ['json', 'log']) {
      const entry = await erase(store.cacheRoot, await store.path('cache', 'copies', project.id, `${hash}.${ext}`)); if (entry) await add(entry);
    }
    if (options.taskId) {
      const entry = await erase(store.cacheRoot, await store.path('cache', 'left-out', options.taskId)); if (entry) await add(entry);
    }
    let branchRemoved = false, branchKept: string | undefined;
    if (!options.keepBranch && branch && project.repo && await git(project.repo, ['branch', '--list', branch], AbortSignal.timeout(20000))) {
      if (!options.keepBranchUnlessPushed || await git(project.repo, ['branch', '-r', '--contains', branch], AbortSignal.timeout(20000))) {
        // A later cleanup can run after the fallback has already removed the task folder.
        const missingTaskCopy = !copyExists && options.taskId && (await store.getTask(options.taskId)).worktree === copy;
        if (usedFallback || missingTaskCopy) {
          const base = await store.getProject(project.id).then(p => baseHead(project.repo, AbortSignal.timeout(20000), p.base)).catch(() => '');
          const count = base && await gitRead(project.repo, ['rev-list', '--count', `${base}..refs/heads/${branch}`]).catch(() => '');
          if (count !== '0') branchKept = `Kept branch ${branch} because it has commits that are not on the base.`;
        }
        if (!branchKept) { await gitRead(project.repo, ['branch', '-D', branch]); branchRemoved = true; }
      }
    }
    activeTemporary.delete(copy);
    return { removed, branchRemoved, branchKept };
  });
}
async function record(store: ForemanStore, project: string, entry: Removal, reason: string) {
  await appendFile(await store.path('cleanup.jsonl'), JSON.stringify({ t: new Date().toISOString(), project, ...entry, reason }) + '\n');
}
type ReleaseOptions = { cache: boolean; cacheOnly?: boolean };
type ReleaseCleaner = (id: string, options: ReleaseOptions) => Promise<Removal[]>;
const cleaners = new WeakMap<ForemanStore, { clean: ReleaseCleaner; busy: () => boolean }>();
export function registerReleaseCleanup(store: ForemanStore, clean: ReleaseCleaner, busy: () => boolean) {
  cleaners.set(store, { clean, busy });
}
async function readRecord(store: ForemanStore, id: string, file: string) {
  const path = await store.path('projects', id, file);
  return await exists(path) ? JSON.parse(await readFile(path, 'utf8')) : undefined;
}
async function releaseLeftoverPaths(store: ForemanStore, project: Project, copy: string) {
  const settings = await store.readSettings(), root = worktreeRoot(settings), dd = derivedDataRoot(settings);
  const paths: { root: string; path: string; cache: boolean }[] = [];
  if (copy !== join(root, project.id, '_release') || !await insideRoot(root, copy) || await protectedOwner(store, copy) || await unsafeGitDir(copy) || !await registered(project.repo, copy) || await gitRead(copy, ['rev-parse', '--show-toplevel']) !== await realpath(copy) || await gitRead(copy, ['symbolic-ref', '--short', 'HEAD']) !== 'foreman/release-' + project.id) throw new Error('The release folder is not a managed worktree.');
  const made = (await readRecord(store, project.id, 'made-files.json') ?? []) as { file: string }[];
  const archives: { path: string; time: number }[] = [];
  async function add(path: string, cache = false, parent = root) {
    if (!await insideRoot(parent, path) || !await exists(path) || await protectedOwner(store, path)) return;
    if (made.some(entry => beneath(path, resolve(entry.file)))) return;
    if (parent === root && !await untracked(copy, path)) return;
    paths.push({ root: parent, path, cache });
  }
  async function scan(folder: string, depth: number) {
    if (!await insideRoot(root, folder)) return;
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (depth < 3 && entry.isFile() && /\.(ipa|dSYM\.zip)$/i.test(entry.name)) await add(path);
      if (!entry.isDirectory() || ['node_modules', 'Pods', '.git', 'DerivedData'].includes(entry.name)) continue;
      if (entry.name.endsWith('.xcarchive')) archives.push({ path, time: (await lstat(path)).mtimeMs });
      else if (!await exists(join(path, '.git'))) await scan(path, depth + 1);
    }
  }
  await scan(copy, 0);
  archives.sort((a, b) => b.time - a.time || a.path.localeCompare(b.path));
  for (const archive of archives.slice(1)) await add(archive.path);
  const iosBuild = join(copy, 'ios/build');
  if (!archives.length || !beneath(iosBuild, archives[0].path)) await add(iosBuild);
  await add(join(copy, 'ios/fastlane/DerivedData'), true);
  for (const path of await buildFoldersFor(dd, copy)) await add(path, true, dd);
  return paths.filter(item => !paths.some(other => other !== item && beneath(other.path, item.path)));
}
export async function releaseLeftovers(store: ForemanStore, project: Project, copy: string, options: ReleaseOptions) {
  return withLock(resolve(copy) + ':cleanup', async () => {
    const removed: Removal[] = [];
    if (!await exists(copy)) return removed;
    for (const item of await releaseLeftoverPaths(store, project, copy)) {
      if (item.cache ? !options.cache : options.cacheOnly) continue;
      const entry = await erase(item.root, item.path, async () => {
        if ((await findBuilds(copy)).length || (await findBuilds(item.path)).length) throw new Error('A running command is using the release files.');
        if (await protectedOwner(store, item.path)) return false;
        return beneath(copy, item.path) ? untracked(copy, item.path) : (await buildFoldersFor(item.root, copy)).includes(item.path);
      });
      if (entry) { removed.push(entry); await record(store, project.id, entry, item.cache ? 'release build cache' : 'release leftovers'); }
    }
    return removed;
  });
}
const preparedCopiesKept = 2;
type PreparedPrune = { at: string; before?: number; after?: number; kept?: { name: string; why: string }[] };
const pruneFailures = new WeakMap<ForemanStore, Map<string, string>>();
export async function preparedPruneReport(store: ForemanStore, project: string): Promise<PreparedPrune | undefined> {
  const path = await store.path('cache', 'prepared-cleanup', project + '.json');
  return JSON.parse(await readFile(path, 'utf8').catch(error => { if (error.code === 'ENOENT') return 'null'; throw error; })) ?? undefined;
}

async function preparedPlan(store: ForemanStore, project: string, root: string, hasUsers = true) {
  const candidates = await Promise.all((await children(root)).map(async path => ({ path, age: (await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; }))?.mtimeMs ?? 0 })));
  const used = new Set(candidates.filter(({ age }) => Date.now() - age <= 14 * day).map(({ path }) => basename(path)));
  const readActive = async () => new Set((await store.listTaskSummaries(project, task => task.trying?.running || task.trying?.queued || task.worker?.process ||
    ['planning', 'running', 'checking', 'landing'].includes(task.state) || !finished(task) && used.has(task.preparation?.key ?? '') ? task.preparation?.key : undefined)
    .catch(error => { if (error.code === 'NOT_FOUND') return []; throw error; })).filter(key => key !== undefined));
  const active = candidates.length && hasUsers ? await readActive() : new Set<string>();
  candidates.sort((a, b) => b.age - a.age || a.path.localeCompare(b.path));
  const recent = candidates.filter(({ path, age }) => !active.has(basename(path)) && !basename(path).endsWith('.tmp') && (project === 'ibird-react' || Date.now() - age <= 14 * day)).slice(0, preparedCopiesKept);
  return { candidates, active, recent, readActive, canRemove: async (path: string) => !active.has(basename(path)) && !recent.some(copy => copy.path === path) && !await protectedOwner(store, path) };
}

export async function prunePrepared(store: ForemanStore, project: string): Promise<Removal[]> {
  try {
    const root = await store.path('cache', 'prepared', project);
    // Preparation reads and publishes snapshots under this same lock.
    const removed = await withLock(root, async () => {
      const { candidates, active, recent, readActive } = await preparedPlan(store, project, root);
      const previous = await preparedPruneReport(store, project);
      if (!candidates.length && !previous?.kept?.length) return [];
      const kept: NonNullable<PreparedPrune['kept']> = [], removed: Removal[] = [];
      for (const candidate of candidates) {
        const { path } = candidate, name = basename(path);
        if (active.has(name)) kept.push({ name, why: 'Used by an unfinished task' });
        else if (recent.includes(candidate)) kept.push({ name, why: 'One of the two most recent unused copies' });
        else if (await protectedOwner(store, path)) kept.push({ name, why: 'Overlaps an owner checkout' });
        else {
          const entry = await erase(store.cacheRoot, path, async () => !(await readActive()).has(name));
          if (entry) { removed.push(entry); await record(store, project, entry, 'unused prepared cache'); }
          else if (await exists(path)) kept.push({ name, why: 'Used by an unfinished task' });
        }
      }
      if (removed.length || JSON.stringify(kept) !== JSON.stringify(previous?.kept)) {
        const after = removed.length ? await measuredBytes(root, true).catch(() => undefined) : undefined;
        const before = after === undefined ? undefined : after + removed.reduce((total, entry) => total + entry.bytes, 0);
        await atomicWrite(await store.path('cache', 'prepared-cleanup', project + '.json'),
          JSON.stringify({ at: new Date().toISOString(), before, after, kept } satisfies PreparedPrune));
      }
      return removed;
    });
    pruneFailures.get(store)?.delete(project);
    if (removed.length) store.changes.emit('cache-pruned');
    return removed;
  } catch (error) {
    const failures = pruneFailures.get(store) ?? new Map<string, string>();
    failures.set(project, (error as Error).message);
    pruneFailures.set(store, failures);
    throw error;
  }
}
export class CleanupSweep {
  #timer?: ReturnType<typeof setInterval>;
  #pending?: Promise<void>;
  #error?: string;
  readonly store: ForemanStore;
  constructor(store: ForemanStore) { this.store = store; }
  start() {
    if (this.#timer || process.env.FOREMAN_WORKER === 'off') return;
    void this.tick(true);
    this.#timer = setInterval(() => { void this.tick(); }, 3600000); this.#timer.unref();
  }
  tick(startup = false) {
    return this.#pending ??= (async () => {
      const last = await lastSweep(this.store);
      if (startup || this.#error || !last.at || Date.now() - Date.parse(last.at) >= day) await sweep(this.store);
      else {
        const cached = await children(await this.store.path('cache', 'prepared'));
        const ids = new Set([...(await this.store.listProjects()).map(project => project.id), ...cached.map(path => basename(path))]);
        for (const id of ids) await prunePrepared(this.store, id).catch(() => {});
      }
      this.#error = undefined;
    })().catch(error => { this.#error = (error as Error).message; }).finally(() => { this.#pending = undefined; });
  }
  async failure() {
    const last = await lastSweep(this.store);
    return this.#error ?? pruneFailures.get(this.store)?.values().next().value ??
      Object.values(last.failures ?? {}).flatMap(project => Object.entries(project)).find(([item]) => item !== 'prepared-cache')?.[1];
  }
  stop() { clearInterval(this.#timer); this.#timer = undefined; }
}

type SweepReport = { at?: string; freed: number; projects?: Record<string, number>; errors?: string[]; failures?: Record<string, Record<string, string>> };
export async function lastSweep(store: ForemanStore): Promise<SweepReport> {
  try { return JSON.parse(await readFile(await store.path('cleanup.json'), 'utf8')); } catch { return { freed: 0 }; }
}
export type StorageItem = {
  item: string; name: string; paths: string[]; why: string; error?: string; manual?: boolean;
  clean?: () => Promise<Removal[]>;
};
async function chatReason(store: ForemanStore, project: Project, copy: string) {
  const session = await store.readChatSession(project.id);
  if (session?.worktree !== copy) return 'Chat ownership could not be verified';
  const messages = await store.readChat('project', project.id);
  if (messages.some(m => m.role === 'you' && ['sent', 'waiting'].includes(m.state))) return 'A chat turn is waiting or running';
  const last = Date.parse(messages.at(-1)?.t ?? '');
  if (!Number.isFinite(last) || Date.now() - last < (project.keep_finished_days ?? 1) * day) return 'The chat is within its retention period';
  if (await unsafeGitDir(copy) || !await registered(project.repo, copy) || await gitRead(copy, ['symbolic-ref', '--short', 'HEAD']) !== session.branch) return 'Chat ownership could not be verified';
  if (await gitRead(copy, ['status', '--porcelain']) || await gitRead(copy, ['rev-parse', 'HEAD']) !== session.base) return 'Chat changes are waiting';
  return '';
}
async function inventory(store: ForemanStore, id: string, project?: Project): Promise<StorageItem[]> {
  const settings = await store.readSettings(), root = worktreeRoot(settings), dd = derivedDataRoot(settings);
  const tasks = project ? await store.listTaskSummaries(id, ({ id, project, state, updated, branch, worktree, landed_commit, unlanded, worker, trying, preparation }): StorageTask => ({
    id, project, state, updated, branch, worktree, landed_commit, unlanded,
    worker: worker && { process: worker.process }, trying: trying && { running: trying.running }, preparation: preparation && { key: preparation.key },
  })) : [], items: StorageItem[] = [];
  const cutoff = Date.now() - (project?.keep_finished_days ?? 1) * day;
  const projectRoot = join(root, id);
  if (!await insideRoot(root, projectRoot)) throw new Error('The project copy folder is a symbolic link.');
  const folders = new Map<string, string[]>();
  for (const path of await children(dd)) {
    const workspace = await workspacePath(path);
    if (!workspace || !await insideRoot(projectRoot, workspace) || await protectedOwner(store, path) || await protectedOwner(store, workspace)) continue;
    const parts = relative(projectRoot, workspace).split(sep);
    if (parts.length < 2) continue;
    const copy = join(projectRoot, parts[0]);
    folders.set(copy, [...folders.get(copy) ?? [], path]);
  }
  for (const copy of await children(projectRoot)) {
    if (await protectedOwner(store, copy)) continue;
    const name = basename(copy), task = tasks.find(t => t.worktree === copy);
    const item: StorageItem = { item: 'copy/' + name, name, paths: [copy], why: 'Ownership could not be verified' };
    items.push(item);
    const builds = folders.get(copy) ?? [];
    folders.delete(copy);
    try {
      if (name === '_release' && project) {
        item.name = 'Release copy'; item.why = 'Kept for the next release';
        const state = await readRecord(store, id, 'release.json'), made = await readRecord(store, id, 'export.json');
        const reason = cleaners.get(store)?.busy() || state?.running || made?.running ? 'A release or file is being made' : state?.unpushed ? 'The version commit needs to be pushed' : !state?.ok ? 'Kept until a release succeeds' : '';
        if (state?.cleanup_error) item.error = state.cleanup_error;
        const paths = await releaseLeftoverPaths(store, project, copy);
        const busy = (await findBuilds(copy)).length > 0;
        for (const cache of [false, true]) {
          const pathsForRow = paths.filter(p => p.cache === cache).map(p => p.path);
          const row: StorageItem = { item: cache ? 'release-cache' : 'release-output', name: cache ? 'Release build cache' : 'Release leftovers', paths: pathsForRow, why: reason || (busy ? 'A running command is using the release files' : '') || (cache && project.keep_release_cache !== false ? 'Keep the release build cache is on' : 'The release has finished'), manual: cache && project.keep_release_cache !== false };
          const cleaner = cleaners.get(store);
          if (!reason && !busy && pathsForRow.length && cleaner) row.clean = () => cleaner.clean(id, { cache, cacheOnly: cache });
          items.push(row);
        }
        continue;
      }
      if (task) {
        item.name += ' · ' + task.state;
        item.why = task.state === 'done' && task.unlanded ? 'Kept until the code is landed' : task.state === 'ready' ? 'Ready to try' : 'Active';
        if (finished(task)) {
          const at = await finishedAt(store, task), expired = at < cutoff;
          item.name += ' · finished ' + Math.floor((Date.now() - at) / day) + ' days ago';
          item.why = expired ? 'Retention period has ended' : 'Kept ' + Math.max(1, Math.ceil((at - cutoff) / day)) + ' more day(s)';
          const event = (await store.readEvents(task.id)).findLast(e => ['worktree-removed', 'cleanup-failed'].includes(e.type));
          const retry = event?.type === 'cleanup-failed' && (task.state === 'cancelled' || !await exists(join(copy, '.git')));
          if (retry) {
            item.why = 'An earlier cleanup did not finish';
            item.error = 'Foreman could not finish removing this folder earlier. Use Clean up to remove the leftover files.';
          } else if (event?.type === 'cleanup-failed') item.error = event.text;
          if ((expired || retry) && (await findBuilds(copy)).length) item.why = 'A running command is using the copy';
          else if (expired || retry) item.clean = async () => {
            try {
              const output = await removeBuildOutput(store, root, task);
              const result = await removeCopy(store, project!, { worktree: copy, branch: task.branch, taskId: task.id, force: true, expiredBefore: retry ? Date.now() : cutoff, keepBranchUnlessPushed: task.state === 'done' });
              if (result.removed.some(entry => entry.path === copy)) {
                const text = retry ? 'Removed the leftover working folder.' : 'Removed the finished working copy after its retention period.';
                await store.appendEvent(task.id, { t: new Date().toISOString(), type: 'worktree-removed', text: result.branchKept ? `${text} ${result.branchKept}` : text, data: {} });
              }
              return [...output, ...result.removed];
            } catch (error) {
              if (retry) throw new Error('Could not remove the leftover folder. Close any app or terminal using it, then choose Clean up again.');
              throw error;
            }
          };
          else {
            const paths = await buildOutputPaths(store, root, task);
            if (paths.length) {
              const busy = (await findBuilds(copy)).length > 0;
              items.push({ item: 'output/' + name, name: name + ' build output', paths, why: busy ? 'A command is running' : 'The task has finished', clean: busy ? undefined : () => removeBuildOutput(store, root, task) });
            }
          }
        }
      } else if (name === 'chat' && project && await store.readChatSession(id)) {
        item.name = 'Chat copy';
        const reason = await chatReason(store, project, copy);
        item.why = reason || 'The chat is idle and has no changes';
        if (!reason) item.clean = async () => withLock(await store.chatPath('project', id, 'chat-control'), async () => {
          if (await chatReason(store, project, copy)) return [];
          const session = (await store.readChatSession(id))!;
          await store.writeChatSession(id, { ...session, prepared: false });
          const result = await removeCopy(store, project, { worktree: copy, force: true, keepBranch: true, branch: session.branch });
          return result.removed;
        });
      } else if (await ownsTemporary(store, copy)) {
        const active = activeTemporary.has(copy) || name.startsWith('_temporary-') && Date.now() - (await lstat(copy)).mtimeMs < day;
        item.why = active ? 'Temporary copy in use' : 'Unused temporary copy';
        if (!active) item.clean = async () => {
          if ((await store.listTasks()).some(t => t.worktree && resolve(t.worktree) === copy) || activeTemporary.has(copy)) return [];
          return (await removeCopy(store, project ?? { id, repo: '' }, { worktree: copy, force: true })).removed;
        };
      } else if (name === '_build') item.why = 'Fixed build copy used by Try';
    } catch (error) { item.error = (error as Error).message; }
    for (const path of builds) {
      const row: StorageItem = { item: 'build/' + basename(path), name: name + ' · Xcode build folder', paths: [path], why: item.clean ? 'Also removed with the copy' : 'Used by this copy', manual: true };
      if (item.clean) row.clean = () => withLock(copy + ':cleanup', async () => {
        if (task) {
          const latest = await store.getTask(task.id);
          if (latest.worktree !== copy || !finished(latest) || await finishedAt(store, latest) >= cutoff) return [];
        } else if (name === 'chat' && project && await store.readChatSession(id)) {
          if (await chatReason(store, project, copy)) return [];
        } else if (activeTemporary.has(copy) || !await ownsTemporary(store, copy)) return [];
        const workspace = await workspacePath(path);
        if (!workspace || !await insideRoot(root, workspace) || !await insideRoot(copy, workspace) || await protectedOwner(store, path) || await protectedOwner(store, workspace)) return [];
        if ((await findBuilds(copy)).length || (await findBuilds(path)).length) throw new Error('A running command is using this build folder.');
        const entry = await erase(dd, path);
        return entry ? [entry] : [];
      });
      items.push(row);
    }
    if (item.clean) {
      item.paths.push(...builds);
      const key = createHash('sha256').update(await realpath(copy)).digest('hex');
      for (const ext of ['json', 'log']) {
        const path = await store.path('cache', 'copies', id, key + '.' + ext);
        if (await exists(path)) item.paths.push(path);
      }
    }
  }
  for (const [copy, paths] of folders) {
    const task = tasks.find(t => t.worktree === copy);
    if (task ? !finished(task) : !await ownsTemporary(store, copy)) continue;
    for (const path of paths) {
      items.push({ item: 'orphan/' + basename(path), name: basename(path), paths: [path], why: 'The copy for this Xcode build folder is gone', clean: () => withLock(copy + ':cleanup', async () => {
        const workspace = await workspacePath(path);
        if (!workspace || !await insideRoot(copy, workspace) || !await insideRoot(root, workspace) || await exists(copy) || await protectedOwner(store, path) || await protectedOwner(store, workspace)) return [];
        await stopBuilds(path);
        if (await workspacePath(path) !== workspace || !await insideRoot(root, workspace) || await exists(copy) || await protectedOwner(store, workspace)) return [];
        const entry = await erase(dd, path);
        return entry ? [entry] : [];
      }) });
    }
  }
  const xcodeCache = await xcodeCacheItem(store, id);
  if (xcodeCache) items.push(xcodeCache);
  const fixedBuild = await store.path('cache', 'builds', id);
  if (await exists(fixedBuild)) items.push({ item: 'fixed-build', name: 'Project build folder', paths: [fixedBuild], why: 'Reused by Try builds' });
  const prepared = await store.path('cache', 'prepared', id);
  const { candidates, canRemove } = await preparedPlan(store, id, prepared, tasks.some(task => task.preparation?.key));
  for (const { path } of candidates) {
    const unused = await canRemove(path);
    items.push({ item: 'prepared/' + basename(path), name: 'Prepared cache ' + basename(path), paths: [path], manual: true, why: unused ? 'Ready for automatic cleanup' : 'Kept for faster preparation', clean: unused ? () => withLock(prepared, async () => {
      const entry = await erase(store.cacheRoot, path, async () => (await preparedPlan(store, id, prepared)).canRemove(path)); return entry ? [entry] : [];
    }) : undefined });
  }
  for (const task of tasks.filter(finished)) {
    if (!task.worktree || !items.some(item => item.item === 'copy/' + basename(task.worktree!))) {
      const event = (await store.readEvents(task.id)).findLast(e => ['worktree-removed', 'cleanup-failed'].includes(e.type));
      // A failure only needs attention while the copy it could not remove is still on disk.
      if (event?.type === 'cleanup-failed' && task.worktree && await lstat(task.worktree).then(() => true, () => false)) items.push({ item: 'failed/' + task.id, name: task.id + ' · ' + task.state, paths: [], why: 'Cleanup needs attention', error: event.text });
    }
    const folder = dirname(await store.taskFile(task.id)), runs = join(folder, 'runs');
    if (!await insideRoot(store.root, runs)) {
      items.push({ item: 'logs/' + task.id, name: task.id + ' build logs', paths: [], why: 'Kept', error: 'The logs folder is a symbolic link.' });
      continue;
    }
    const paths: string[] = [];
    for (const path of [join(folder, 'try.log'), join(folder, 'preparation.log'), ...(await readdir(runs).catch(() => [])).filter(n => n.endsWith('-base.log')).map(n => join(runs, n))]) if (await insideRoot(store.root, path) && await exists(path)) paths.push(path);
    if (!paths.length) continue;
    const expired = await finishedAt(store, task) < cutoff;
    items.push({ item: 'logs/' + task.id, name: task.id + ' build logs', paths, why: expired ? 'Retention period has ended' : 'Kept during the retention period', clean: expired ? async () => {
      const latest = await store.getTask(task.id);
      if (!finished(latest) || await finishedAt(store, latest) >= cutoff) return [];
      const entries = [];
      for (const path of paths) { const entry = await erase(store.root, path); if (entry) entries.push(entry); }
      return entries;
    } : undefined });
  }
  return items;
}

export async function sweep(store: ForemanStore, projectId?: string, selected?: string, alreadyFreed: Record<string, number> = {}) {
  return withLock(await store.path('cleanup'), async () => {
    const projects = await store.listProjects(), settings = await store.readSettings();
    const removedProjects = await store.removedProjectIds();
    const ids = projectId ? [projectId] : [...new Set([...projects.map(p => p.id), ...(await children(worktreeRoot(settings))).map(p => basename(p)), ...(await children(await store.path('cache', 'prepared'))).map(p => basename(p))])];
    const previous = await lastSweep(store), failures: NonNullable<SweepReport['failures']> = Object.assign(Object.create(null), projectId ? previous.failures : undefined);
    const totals: Record<string, number> = Object.assign(Object.create(null), alreadyFreed);
    for (const id of ids) {
      if (removedProjects.has(id)) continue;
      if (!selected || !failures[id]) failures[id] = Object.create(null);
      try {
        if (!selected) {
          try { for (const entry of await prunePrepared(store, id)) totals[id] = (totals[id] ?? 0) + entry.bytes; }
          catch (error) { failures[id]['prepared-cache'] = (error as Error).message; }
        }
        const items = await inventory(store, id, projects.find(p => p.id === id));
        if (selected && !items.some(i => i.item === selected && i.clean)) throw new ForemanError('This item is no longer available for cleanup. Refresh storage.', 409);
        for (const item of items) {
          if (selected && item.item !== selected) continue;
          if (item.error) failures[id][item.item] = item.error;
          if (!item.clean || item.manual && !selected) continue;
          try {
            for (const entry of await item.clean()) {
              totals[id] = (totals[id] ?? 0) + entry.bytes;
              if (!['release-cache', 'release-output'].includes(item.item) && !item.item.startsWith('output/')) await record(store, id, entry, item.item.startsWith('orphan/') ? 'orphaned Xcode build folder' : item.name);
            }
            delete failures[id][item.item];
            if (item.item === 'release-output' || item.item === 'release-cache') delete failures[id]['copy/_release'];
          } catch (error) { failures[id][item.item] = (error as Error).message; }
        }
      } catch (error) { if (selected) throw error; failures[id].project = (error as Error).message; }
    }
    const result = { at: projectId ? previous.at : new Date().toISOString(), freed: Object.values(totals).reduce((a,b) => a+b, 0), projects: totals, failures, errors: Object.values(failures).flatMap(Object.values) };
    await atomicWrite(await store.path('cleanup.json'), JSON.stringify(result));
    return result;
  });
}
export async function buildStorage(store: ForemanStore, project: Project, background = false) {
  const items = await inventory(store, project.id, project), last = await lastSweep(store);
  const settings = await store.readSettings(), root = worktreeRoot(settings);
  const folders = new Set<string>();
  const sizes = new Map<string, number>();
  const savedFailures = last.failures?.[project.id] ?? {};
  const warnings = new Set(Object.entries(savedFailures).filter(([key]) => !items.some(item => item.item === key && item.error)).map(([, error]) => error));
  for (const path of new Set(items.flatMap(i => i.paths))) {
    if (await directoryInside(root, path) || await directoryInside(project.repo, path)) folders.add(path);
    try { sizes.set(path, await measuredBytes(path, background)); }
    catch { sizes.set(path, 0); warnings.add('Could not measure ' + basename(path) + '. Refresh storage to try again.'); }
  }
  const copies = items.map(item => {
    const bytes = item.paths.reduce((sum, p) => sum + sizes.get(p)!, 0);
    let displayed = bytes;
    if (item.item.startsWith('copy/')) {
      for (const other of items) {
        if (other === item) continue;
        for (const path of other.paths) if (item.paths.some(parent => beneath(parent, path))) displayed -= sizes.get(path)!;
      }
    }
    const error = item.error ?? savedFailures[item.item];
    if (error) warnings.add(error);
    return { item: item.item, name: item.name, path: item.paths[0], paths: item.paths.map(path => ({ path, terminal: folders.has(path) })), bytes: Math.max(0, displayed), build_bytes: 0, removable: !!item.clean, removable_bytes: item.clean ? bytes : 0, manual: item.manual, why: error ? 'Could not be removed: ' + error : item.why };
  });
  const dd = derivedDataRoot(settings);
  const owner = (await Promise.all((await buildFoldersFor(dd, project.repo)).map(path => measuredBytes(path, background).catch(() => 0)))).reduce((a,b) => a+b, 0);
  return { copies, prepared: copies.filter(i => i.item.startsWith('prepared/')).reduce((n,i) => n+i.bytes, 0), owner, last, warnings: [...warnings], total_removable: copies.reduce((n,i) => n + (i.manual ? 0 : i.removable_bytes), 0) };
}
