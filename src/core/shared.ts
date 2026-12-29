import { lstat, unlink, mkdir, realpath, copyFile, constants, readFile, readlink, symlink, rm, readdir } from 'node:fs/promises';
import { resolve, relative, join, dirname, basename, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { git, ignored } from './repositories.ts';
import { ForemanError } from './types.ts';
import type { Project, Task } from './types.ts';
import { agentsMayRead, looksSecret, secretPatterns, withheldPaths } from './secrets.ts';
import { atomicWrite, shellQuote, withLock } from './files.ts';
import type { ForemanStore } from './store.ts';
import { assertReferences, referencePath, referenceRoot, relativeReferencePath, walkReference, within } from '../worker/references.ts';
import { git as workerGit } from '../worker/git.ts';

const run = promisify(execFile);
const absent = (error: any) => error.code === 'ENOENT';
export function sharePath(path: string) {
  if (!path || isAbsolute(path) || path.split(/[\\/]/).some(p => p === '..' || p === '.git') || path === '.') throw new ForemanError('Shared paths must stay inside the project folder.');
}
async function noLinks(root: string, path: string, folders?: Set<string>) {
  let current = root;
  for (const part of relative(root, path).split('/').filter(Boolean)) {
    current = join(current, part);
    if (current !== path && folders?.has(current)) continue;
    const info = await fileInfo(current);
    if (!info) return;
    if (info.isSymbolicLink()) throw new ForemanError('Shared paths cannot pass through a symbolic link.');
    if (info.isDirectory()) folders?.add(current);
    if (current === path) return info;
  }
}
type SharedEntry = { path: string; files: string[]; missing: boolean; directory: boolean };

/** Validate the entire request before copying; mixed folders are containers, never tracked inputs. */
export async function sharedEntries(project: Project, allowMissing = false, folders?: Set<string>): Promise<SharedEntry[]> {
  const root = resolve(project.repo, project.subdir); const result = [];
  for (const path of project.share ?? []) {
    sharePath(path); const source = resolve(root, path);
    const info = source === root ? await fileInfo(source) : await noLinks(root, source, folders);
    const files = info?.isDirectory() ? (await git(root, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', path)).split('\0').filter(Boolean) : [];
    // Once a mixed folder disappears, Git can no longer enumerate its ignored files.
    if ((info || !allowMissing) && !await ignored(root, path) && !files.length) throw new ForemanError(`Only paths that git ignores can be shared: ${path}.`);
    if (info && !info.isDirectory() && !info.isFile()) throw new ForemanError(`Cannot share ${path}: use a regular file or folder.`);
    result.push({ path, files: info?.isFile() ? [path] : files, missing: !info, directory: Boolean(info?.isDirectory()) });
  }
  return result;
}
export async function withholdsSharedFiles(project: Project, tree?: string, task?: SharedTaskBase): Promise<boolean> {
  const root = resolve(project.repo, project.subdir), withheld = withheldPaths(project);
  const entries = await sharedEntries(project, true);
  if (entries.some(entry => {
    if (entry.files.some(file => !agentsMayRead(project, file))) return true;
    if (!entry.missing && !entry.directory) return false;
    const path = relative(root, resolve(root, entry.path));
    return !agentsMayRead(project, path) || withheld.some(file => file.startsWith(path + '/'));
  })) return true;
  const folders = entries.filter(entry => entry.missing || entry.directory);
  if (!tree || !folders.length) return false;
  const sourceRoot = await realpath(root), targetRoot = await realpath(resolve(tree, project.subdir));
  const tracked = new Set((await git(targetRoot, 'ls-files', '-z')).split('\0'));
  const cache: SharedTracking = { task };
  for (const entry of folders) {
    const first = await withheldLeftovers(project, entry, sourceRoot, targetRoot, tracked, cache).next();
    if (!first.done) return true;
  }
  return false;
}

export async function fileAccess(project: Project) {
  const root = resolve(project.repo, project.subdir);
  const tracked = (await git(root, 'ls-files', '-z')).split('\0').filter(looksSecret);
  const paths = new Set([...tracked, ...Object.keys(project.share_agents ?? {})]);
  for (const entry of await sharedEntries(project)) {
    paths.add(entry.path);
    for (const file of entry.files) if (looksSecret(file)) paths.add(file);
  }
  return [...paths].sort().map(path => ({ path, readable: agentsMayRead(project, path) }));
}

async function withheldGitPaths(project: Project, tree: string, args: string[], signal: AbortSignal): Promise<string[]> {
  const paths = [...new Set((project.share ?? []).map(path => join(project.subdir, path)))];
  if (!paths.length) return [];
  const output = await workerGit(tree, ['--no-replace-objects', '--literal-pathspecs', ...args, '--', ...paths], signal);
  return [...new Set(output.split('\0').filter(Boolean).map(file => relative(project.subdir || '.', file)))]
    .filter(file => !agentsMayRead(project, file));
}

export function withheldInTaskHistory(project: Project, tree: string, from: string, signal: AbortSignal) {
  return withheldGitPaths(project, tree, ['log', '--no-show-signature', '--format=', '--name-only', '-z', '--no-renames',
    '--full-history', '--diff-merges=combined', `${from}..HEAD`], signal);
}

export async function withheldInTree(project: Project, tree: string, ref: string, signal: AbortSignal, base = ref) {
  const paths = await withheldGitPaths(project, tree, ['ls-tree', '-r', '--name-only', '-z', ref], signal);
  const shared = new Set(project.share?.map(path => join('.', path)));
  if (paths.every(path => shared.has(path))) return paths;
  // Unchanged base files inside a shared folder are repository files, like during preparation.
  const changed = new Set(ref === base ? [] : await withheldGitPaths(project, tree,
    ['diff-tree', '-r', '--no-commit-id', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', base, ref], signal));
  return paths.filter(path => shared.has(path) || changed.has(path));
}

export const withheldBaseAdvice = "This file is tracked on the base branch itself, so it is not part of the task's commits. In your own checkout, run git rm --cached on it and commit, or stop sharing it, then start the task again.";
export function withheldEditedAdvice(path: string, base: string) {
  return `The task changed this file, but it is tracked on the base branch. In the task copy, restore the base version with git checkout ${shellQuote(base)} -- ${shellQuote(':(top,literal)' + path)}, commit, then choose Try again.`;
}
export function withheldHistoryAdvice(branch: string, state: 'pushed' | 'partly' | 'local') {
  const passwordAdvice = 'If the file holds a real password or key, change it, because the old commits still contain it.';
  const move = 'start a new feature branch from the base, move the work there without that file, and cancel this task';
  if (state === 'local') {
    return `These commits are only in your local copy. Rewrite them so the file is absent from all of them, then choose Try again. Or ${move}. ${passwordAdvice}`;
  }
  const location = state === 'pushed'
    ? `These commits are already pushed to origin/${branch}.`
    : `Some of these commits are already pushed to origin/${branch} and some are only in your local copy.`;
  return `${location} You can ${move}. Once the work has moved, delete ${branch} on the remote. Or rewrite the commits to remove the file, force-push the feature branch, and choose Try again. ${passwordAdvice}`;
}

// Ask Git about paths, never blobs. A deleted secret can still be recovered from a commit.
export async function hasProtectedGitFiles(project: Project, tree = project.repo) {
  const paths = secretPatterns.flatMap(name => [`:(icase,glob)**/${name}`, `:(icase,glob)**/${name}/**`]);
  for (const path of withheldPaths(project)) paths.push(':(literal)' + join(project.subdir, path));
  const [tracked, commit] = await Promise.all([
    git(tree, 'ls-files', '-z', '--', ...paths),
    git(tree, 'log', '--all', '-1', '--format=%H', '--', ...paths),
  ]);
  return Boolean(tracked || commit);
}

export async function readableSecretFiles(project: Project) {
  const root = resolve(project.repo, project.subdir);
  const tracked = new Set((await git(root, 'ls-files', '-z', '--', '.', ':(exclude,glob)**/node_modules/**', ':(exclude,glob)**/Pods/**')).split('\0'));
  const names = [];
  // A secret needs an explicit grant. Inspect those paths without walking ignored folders.
  for (const path of Object.keys(project.share_agents ?? {}).sort()) {
    if (!looksSecret(path) || !agentsMayRead(project, path) || path.split('/').some(part => part === 'node_modules' || part === 'Pods')) continue;
    if (!tracked.has(path) && !project.share?.some(shared => shared === path || path.startsWith(shared + '/'))) continue;
    const info = await lstat(resolve(root, path)).catch(error => { if (!absent(error)) throw error; });
    if (info?.isFile()) names.push(path);
  }
  return names;
}

export async function referenceEntries(project: Project) {
  if (project.reference === undefined) return [];
  if (!Array.isArray(project.reference) || project.reference.some(path => typeof path !== 'string')) throw new ForemanError('Reference paths must be a list of paths.');
  if (!project.reference.length) return [];
  const root = await referenceRoot(project);
  const result = [];
  for (const path of project.reference) {
    if (!referencePath(path) || resolve(root, path) === root) throw new ForemanError('Reference paths must stay inside the project folder. Use names without permission pattern characters.');
    const name = relative(root, resolve(root, path));
    if (project.share?.some(shared => within(resolve(root, shared), resolve(root, name)) || within(resolve(root, name), resolve(root, shared)))) {
      throw new ForemanError(`${name} is already copied by Local files each task needs.`);
    }
    const scan = await walkReference(root, name, project);
    assertReferences(scan.issues);
    const folder = scan.entries.get(name)!.directory;
    // Tracked children such as .gitkeep do not override the folder's ignore rule.
    if (!await ignored(root, './' + name + (folder ? '/' : ''), folder)) throw new ForemanError(`Only paths that git ignores can be reference files: ${name}.`);
    result.push({ path: name, folder, entries: scan.entries });
  }
  return result;
}

export async function checkShares(project: Project) {
  await sharedEntries(project);
  await referenceEntries(project);
}

type ReferenceLink = { path: string; target: string };
type ReferenceStore = Pick<ForemanStore, 'path'>;

function referenceRecord(store: ReferenceStore, project: string, copy: string) {
  return store.path('projects', project, 'reference-links', createHash('sha256').update(copy).digest('hex') + '.json');
}

export async function refreshReferenceLinks(project: Project, cwd: string, store: ReferenceStore) {
  if (!project.reference?.length && !await fileInfo(await store.path('projects', project.id, 'reference-links'))) return;
  await linkReferences(project, await git(cwd, 'rev-parse', '--show-toplevel'), store);
}

export async function forgetReferenceLinks(store: ReferenceStore, project: string, copy: string) {
  await rm(await referenceRecord(store, project, copy), { force: true });
}

async function recordedLinks(record: string): Promise<ReferenceLink[]> {
  const raw = await readFile(record, 'utf8').catch(error => { if (!absent(error)) throw error; });
  if (raw === undefined) return [];
  try {
    const entries = JSON.parse(raw);
    if (Array.isArray(entries) && entries.every(entry => entry && typeof entry.path === 'string' && relativeReferencePath(entry.path) && typeof entry.target === 'string' && isAbsolute(entry.target))) return entries;
  } catch { /* A damaged record must stop reuse. */ }
  throw new ForemanError('Foreman could not verify the reference links in this task copy. Remove the task copy before retrying.');
}

const referenceConflict = (path: string) => new ForemanError(
  `${path} in the task copy is not the link to your reference files. Remove it from the task copy and try again.`,
);
const fileInfo = (path: string) => lstat(path).catch(error => { if (!absent(error)) throw error; });

export async function removeUnreadableShared(project: Project, worktree: string, signal: AbortSignal) {
  const paths = project.share ?? [];
  if (!paths.length) return [];
  const root = resolve(worktree, project.subdir);
  const scope = [];
  for (const path of paths) {
    sharePath(path);
    const target = resolve(root, path);
    if (!within(root, target) || !within(worktree, root)) throw new ForemanError('Shared paths must stay inside the project folder.');
    await noLinks(worktree, target);
    scope.push(relative(worktree, target));
  }
  const run = (args: string[]) => workerGit(worktree, ['--literal-pathspecs', ...args], signal);
  // Without ignore rules, Git lists ignored inputs along with other untracked files.
  const untracked = (await run(['ls-files', '--others', '-z', '--', ...scope])).split('\0').filter(Boolean);
  const staged = new Set((await run(['diff', '--cached', '--name-only', '--no-renames', '--diff-filter=A', '-z', '--', ...scope])).split('\0').filter(Boolean));
  const restoreFrom = new Map<string, string>();
  if (staged.size) {
    const mergePath = await run(['rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD']);
    const incoming = await readFile(mergePath, 'utf8').catch(error => { if (!absent(error)) throw error; return ''; });
    // An addition relative to HEAD can already belong to an incoming parent.
    for (const parent of incoming.trim().split(/\s+/).filter(Boolean)) {
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(parent)) throw new ForemanError('Foreman could not verify the incoming merge commit.');
      const entries = (await run(['diff', '--cached', '--raw', '--no-abbrev', '--no-renames', '-z', parent, '--', ...scope])).split('\0');
      const differs = new Set<string>();
      for (let i = 0; i + 1 < entries.length; i += 2) {
        const [, , incomingBlob, stagedBlob] = entries[i].split(' ');
        const name = entries[i + 1];
        if (incomingBlob === stagedBlob) continue;
        differs.add(name);
        if (staged.has(name) && !/^0+$/.test(incomingBlob) && !restoreFrom.has(name)) restoreFrom.set(name, parent);
      }
      for (const name of staged) if (!differs.has(name)) staged.delete(name);
    }
  }
  // Intent-to-add paths appear as additions only in the unstaged diff.
  for (const name of (await run(['diff', '--name-only', '--no-renames', '--diff-filter=A', '-z', '--', ...scope])).split('\0').filter(Boolean)) staged.add(name);
  const removed = [];
  for (const name of new Set([...untracked, ...staged])) {
    signal.throwIfAborted();
    const target = resolve(worktree, name), file = relative(root, target);
    if (!within(root, target)) throw new ForemanError('Shared paths must stay inside the project folder.');
    if (agentsMayRead(project, file)) continue;
    await noLinks(worktree, dirname(target));
    const parent = staged.has(name) && restoreFrom.get(name);
    if (parent) {
      await run(['restore', `--source=${parent}`, '--staged', '--worktree', '--', name]);
      continue;
    }
    const info = await fileInfo(target);
    if (staged.has(name)) await run(['rm', '--cached', '-q', '-f', '--', name]);
    if (!info?.isFile() && !info?.isSymbolicLink()) continue;
    await unlink(target);
    removed.push(file);
  }
  return removed;
}

async function retireLink(copy: string, entry: ReferenceLink) {
  const link = resolve(copy, entry.path);
  try {
    await noLinks(copy, dirname(link));
    if (!(await fileInfo(link))?.isSymbolicLink()) return;
    if (await readlink(link) !== entry.target) throw new Error();
    await unlink(link);
    if ((await fileInfo(link))?.isSymbolicLink()) throw new Error();
  } catch {
    throw new ForemanError(`Foreman could not verify removal of the retired reference link ${entry.path}. Remove it from the task copy and try again.`);
  }
}

export async function linkReferences(project: Project, destination: string, store?: ReferenceStore) {
  if (!store) {
    if (project.reference?.length) throw new ForemanError('Foreman needs to record the reference links before preparing this copy.');
    return;
  }
  const copy = await realpath(destination);
  const record = await referenceRecord(store, project.id, copy);
  await withLock(record, async () => {
    const previous = await recordedLinks(record);
    if (!previous.length && !project.reference?.length) return;
    const owner = await realpath(project.repo);
    if (within(owner, copy) || within(copy, owner)) throw new ForemanError('Reference files need a separate task copy.');
    const root = resolve(copy, project.subdir);
    if (!within(copy, root)) throw new ForemanError('Reference links must stay inside the task copy.');
    await noLinks(copy, root);
    const entries = await referenceEntries(project);
    const paths = entries.map(entry => entry.path);
    const source = resolve(owner, project.subdir);
    const retained = [];
    for (const entry of previous) {
      const name = relative(root, join(copy, entry.path));
      if (entry.target === resolve(source, name) && paths.some(path => name === path || name.startsWith(path + '/'))) retained.push(entry);
      else await retireLink(copy, entry);
    }
    const scope = [...new Set([...paths.map(path => relative(copy, join(root, path))), ...previous.map(entry => entry.path)])];
    const listed = scope.length ? await git(copy, '--literal-pathspecs', 'ls-files', '--stage', '-z', '--', ...scope) : '';
    const trackedFiles = new Set<string>(), trackedFolders = new Set<string>(), trackedLinks = new Set<string>();
    for (const row of listed.split('\0').filter(Boolean)) {
      const path = row.slice(row.indexOf('\t') + 1);
      if (row.startsWith('120000 ')) trackedLinks.add(path);
      const file = join(copy, path);
      if (!within(root, file)) continue;
      trackedFiles.add(relative(root, file));
      for (let folder = dirname(file); folder !== root && within(root, folder); folder = dirname(folder)) trackedFolders.add(relative(root, folder));
    }
    const desired = new Map<string, ReferenceLink>(), folders = new Set<string>();
    const children = new Map<string, Set<string>>();
    for (const entry of entries) for (const name of entry.entries.keys()) {
      const parent = dirname(name);
      if (!children.has(parent)) children.set(parent, new Set());
      children.get(parent)!.add(name);
    }
    const select = (name: string, container: boolean) => {
      const path = relative(copy, join(root, name));
      if (trackedLinks.has(path)) throw new ForemanError(`Couldn't link ${path} without git seeing it as a change.`);
      if (container) {
        folders.add(name);
        for (const child of children.get(name) ?? []) select(child, trackedFolders.has(child));
      } else if (!trackedFiles.has(name)) desired.set(path, { path, target: join(source, name) });
    };
    // The outermost selection determines which entries are real containers.
    for (const { path, folder } of entries.sort((a, b) => a.path.length - b.path.length)) {
      if (paths.some(parent => parent !== path && path.startsWith(parent + '/'))) continue;
      if (trackedFiles.has(path)) throw referenceConflict(path);
      select(path, folder);
    }

    for (const entry of retained) if (desired.get(entry.path)?.target !== entry.target) await retireLink(copy, entry);
    const trackedReference = previous.find(entry => trackedLinks.has(entry.path));
    if (trackedReference) throw new ForemanError(`Couldn't link ${trackedReference.path} without git seeing it as a change.`);
    for (const folder of folders) {
      const target = join(root, folder);
      await noLinks(copy, dirname(target));
      const info = await fileInfo(target);
      if (info && !info.isDirectory()) throw referenceConflict(folder);
      await mkdir(target, { recursive: true });
    }
    const create = [];
    for (const entry of desired.values()) {
      const link = join(copy, entry.path);
      await noLinks(copy, dirname(link));
      const info = await fileInfo(link);
      if (!info) create.push(entry);
      else if (!info.isSymbolicLink() || await readlink(link) !== entry.target) throw referenceConflict(entry.path);
    }
    // Record intent before creating links so an interrupted preparation can retire them later.
    const links = [...desired.values()];
    if (links.length) {
      if (JSON.stringify(previous) !== JSON.stringify(links)) await atomicWrite(record, JSON.stringify(links));
    } else if (previous.length) await rm(record);
    const made: ReferenceLink[] = [];
    try {
      for (const entry of create) {
        const link = join(copy, entry.path);
        await mkdir(dirname(link), { recursive: true });
        await symlink(entry.target, link);
        made.push(entry);
      }
      if (links.length) {
        const status = await git(copy, '--literal-pathspecs', 'status', '--porcelain', '-z', '--no-renames', '--untracked-files=all', '--', ...scope);
        const visible = status.split('\0').map(line => line.slice(3)).find(name => desired.has(name));
        if (visible) throw new ForemanError(`Couldn't link ${visible} without git seeing it as a change.`);
      }
    } catch (error) {
      for (const entry of made) await retireLink(copy, entry);
      throw error;
    }
  });
}

const shareEvents = new WeakMap<object, Set<string>>();
export function oncePerRun(run: object, event: (text: string) => Promise<void>): (text: string) => Promise<void> {
  const seen = shareEvents.get(run) ?? new Set<string>();
  shareEvents.set(run, seen);
  return async text => {
    if (seen.has(text)) return;
    seen.add(text);
    try { await event(text); }
    catch (error) { seen.delete(text); throw error; }
  };
}

async function removeWithheldFile(file: string, target: string, root: string, tracked?: Set<string>, task?: SharedTaskBase) {
  if (tracked?.has(file)) {
    const pathspec = ':(literal)' + file;
    const signal = AbortSignal.timeout(20000);
    const history = await workerGit(root, ['--no-replace-objects', 'rev-list', '-1', '--full-history',
      task?.base ? `${task.base}..HEAD` : 'HEAD', '--', pathspec], signal).catch(() => undefined);
    const stagedOnly = history === '' && await workerGit(root, ['--no-replace-objects', '--literal-pathspecs', 'ls-tree', 'HEAD', '--', file], signal)
      .then(tree => !tree, () => false);
    const trackedOnBase = !stagedOnly && history === '' && task?.base &&
      await workerGit(root, ['--no-replace-objects', '--literal-pathspecs', 'ls-tree', task.base, '--', file], signal).catch(() => '');
    const action = stagedOnly
      ? `In the task copy's project folder run git rm --cached -- ${shellQuote(pathspec)}, then choose Try again.`
      : trackedOnBase
        ? withheldBaseAdvice
        : 'Rewrite the task commits so this file is absent from every commit that would land, then choose Try again.';
    throw new ForemanError(`A withheld shared file is tracked in the task copy: ${file}. Agents may not read it, so it cannot be part of this task. ${action}`);
  }
  return unlink(target).then(() => true, error => { if (!absent(error)) throw error; return false; });
}

type SharedTaskBase = Pick<Task, 'base' | 'merged_base'>;
type SharedTracking = { sourceTracked?: Set<string>; taskCommitted?: Set<string>; task?: SharedTaskBase };

async function* withheldLeftovers(project: Project, entry: SharedEntry, sourceRoot: string, targetRoot: string, tracked: Set<string>, cache: SharedTracking, folders?: Set<string>) {
  const target = resolve(targetRoot, entry.path);
  const info = target === targetRoot ? await fileInfo(target) : await noLinks(targetRoot, target, folders);
  const leftovers = info?.isDirectory()
    ? (await readdir(target, { recursive: true, withFileTypes: true }))
        .filter(file => !file.isDirectory()).map(file => join(file.parentPath, file.name))
    : info ? [target] : [];
  const current = new Set(entry.files);
  for (const leftover of leftovers) {
    const file = relative(targetRoot, leftover);
    if (current.has(file) || agentsMayRead(project, file)) continue;
    if (entry.directory && tracked.has(file)) {
      // A tracked file from the checkout is part of the repo, even inside a shared folder.
      cache.sourceTracked ??= new Set((await git(sourceRoot, 'ls-files', '-z')).split('\0'));
      if (cache.sourceTracked.has(file)) continue;
      if (!withheldPaths(project).some(path => file === path || file.startsWith(path + '/'))) {
        if (!cache.taskCommitted) {
          cache.taskCommitted = new Set();
          const revisions = cache.task ? [cache.task.base, cache.task.merged_base] : ['HEAD'];
          const options = cache.task ? ['--no-replace-objects'] : [];
          for (const base of new Set(revisions)) {
            if (!base) continue;
            for (const path of (await git(targetRoot, ...options, 'ls-tree', '-r', '--name-only', '-z', base, '--', '.')).split('\0')) cache.taskCommitted.add(path);
          }
        }
        if (cache.taskCommitted.has(file)) continue;
      }
    }
    yield { file, leftover };
  }
}

async function copySharedGroup(folder: string, sources: string[]) {
  // Node 26 cannot force APFS clones, and Git can list a nested repo as one directory.
  try { await run('cp', ['-Rcn', '--', ...sources, folder]); }
  catch {
    for (const source of sources) {
      const target = join(folder, basename(source));
      if (await fileInfo(target)) continue;
      try { await run('cp', ['-Rc', '-n', '--', source, target]); }
      catch { await copyFile(source, target, constants.COPYFILE_EXCL).catch(error => { if (error.code !== 'EEXIST') throw error; }); }
    }
  }
}

export async function shareFiles(project: Project, destination: string, event: (text: string) => Promise<void> = async () => {}, forAgent: boolean | SharedTaskBase = false, store?: ReferenceStore) {
  await linkReferences(project, destination, store);
  if (!project.share?.length) return;
  const sourceRoot = await realpath(resolve(project.repo, project.subdir)); const targetRoot = await realpath(resolve(destination, project.subdir));
  if (sourceRoot === targetRoot) throw new ForemanError('Shared files need a separate task copy.');
  const tracked = forAgent ? new Set((await git(targetRoot, 'ls-files', '-z')).split('\0')) : undefined;
  const cache: SharedTracking = { task: typeof forAgent === 'object' ? forAgent : undefined };
  const folders = new Set<string>();
  for (const entry of await sharedEntries(project, Boolean(forAgent), folders)) {
    if (entry.missing) await event(`Couldn't find ${entry.path} in your checkout to share.`);
    if (tracked && (entry.missing || entry.directory)) {
      for await (const { file, leftover } of withheldLeftovers(project, entry, sourceRoot, targetRoot, tracked, cache, folders)) {
        await noLinks(targetRoot, leftover, folders);
        if (await removeWithheldFile(file, leftover, targetRoot, tracked, cache.task)) await event(`Removed ${file} from the task copy because agents may not read it.`);
      }
    }
    if (entry.missing) continue;
    if (entry.directory) {
      const target = resolve(targetRoot, entry.path);
      if (!folders.has(target)) await noLinks(targetRoot, target, folders);
      await mkdir(target, { recursive: true });
    }
    const groups = new Map<string, { sources: string[]; bytes: number }>();
    try {
      for (const file of entry.files) {
        const source = resolve(sourceRoot, file), target = resolve(targetRoot, file);
        await noLinks(sourceRoot, source, folders);
        const existing = await noLinks(targetRoot, target, folders);
        if (forAgent && !agentsMayRead(project, file)) {
          await removeWithheldFile(file, target, targetRoot, tracked, cache.task);
          continue;
        }
        if (existing) continue;
        const folder = dirname(target);
        let group = groups.get(folder);
        if (!group) {
          if (!folders.has(folder)) await mkdir(folder, { recursive: true });
          group = { sources: [], bytes: 0 };
          groups.set(folder, group);
        }
        const bytes = Buffer.byteLength(source) + 1;
        // Leave room for the environment and destination under macOS ARG_MAX.
        if (group.sources.length === 500 || group.bytes + bytes > 96 * 1024) {
          const batch = group.sources;
          group.sources = [];
          group.bytes = 0;
          await copySharedGroup(folder, batch);
        }
        group.sources.push(source);
        group.bytes += bytes;
      }
    } finally {
      // Earlier siblings still arrive if a later path is refused.
      for (const [folder, group] of groups) if (group.sources.length) await copySharedGroup(folder, group.sources);
    }
  }
}

export function taskIdForNumber(number: string, project: string, tasks: readonly Pick<Task, 'id' | 'project'>[]): string {
  const suffix = '-' + number.padStart(4, '0');
  return tasks.find(task => task.project === project && task.id.endsWith(suffix))?.id ?? project.split('-')[0] + suffix;
}

export function mentionedWaits(text: string, project: string, tasks: readonly Pick<Task, 'id' | 'project'>[] = []): string[] {
  const phrases = /\b(?:after|once|when)\s+(?:task\s+)?#?((?:[a-z0-9]+-\d{4}|\d{1,4}))\s+(?:lands|has landed|is merged|is done)\b|\bdepends on\s+(?:task\s+)?#?([a-z0-9]+-\d{4}|\d{1,4})\b/gi;
  return [...new Set(Array.from(text.matchAll(phrases), match => {
    const id = (match[1] || match[2]).toLowerCase();
    return id.includes('-') ? id : taskIdForNumber(id, project, tasks);
  }))];
}
