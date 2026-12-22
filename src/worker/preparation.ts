import { shellQuote as quote } from '../core/files.ts';
import { linkReferences, shareFiles } from '../core/shared.ts';
import { guardReferences } from './references.ts';
import { stageCommand } from './stage-command.ts';
import { acquireBuildSlot, type BuildRelease } from './build-queue.ts';
import { defaultGeneratedPairs, packageLocks } from '../core/repositories.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { aborted } from 'node:util';
import { clearStalePods, missingLocalSpecs, podChanges, podConflict, podTable, podsToMove, readPodFacts, staleLocalSpecs, validPod, withoutGemNoise } from './pods.ts';
import { createHash } from 'node:crypto';
import { appendFile, copyFile, mkdir, mkdtemp, readFile, writeFile, readdir, lstat, realpath, rm, rename, chmod, utimes } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { atomicWrite, ForemanError, withLock } from '../core/index.ts';
import type { ForemanStore, Project, WaitKind } from '../core/index.ts';
import { firstLine, Interrupted } from './landing.ts';
import { buildCopyPath } from './build-copy.ts';
import { git, streamGit, workdir } from './git.ts';
import { isLandingLock, seedPackageLock, seedYarnOrPnpmLock } from './lock-merge.ts';
import { readMergeStages } from './merge-state.ts';
import type { Job } from './job-needs.ts';
import { runProcess, subscriptionEnvironment } from './runner.ts';
import { Paused } from './verify-jobs.ts';

export interface PreparationInfo { packages: string[]; pods: string[]; generated: string[]; locks?: string[]; key?: string; log?: string; redone?: string[] }
export class PreparationError extends ForemanError {
  readonly ignoreFix?: { folders: string[]; missingFile: boolean };
  constructor(message: string, ignoreFix?: PreparationError['ignoreFix']) {
    super(withoutGemNoise(message), 409, 'PREPARATION_REQUIRED');
    this.ignoreFix = ignoreFix;
  }
}
export class MergePreparationError extends PreparationError {}
class PodNetworkError extends PreparationError {
  constructor() { super('The network dropped during pod install. Check the connection and press Try again.'); }
}
const podNetworkFailure = /could not resolve host|unable to access|timed out|connection reset|no prebuilt artifacts found, reverting to building from source/i;
const podLockMismatch = (lockfile: string) => `This task's ${lockfile} does not match its dependencies, so CocoaPods cannot match it. Use Accept CocoaPods lockfile on this task's page to keep and commit the ${lockfile} that pod install wrote. Reinstalling CocoaPods alone will not fix it.`;
const preparingTasks = new Map<string, string>();
export function preparationErrorLine(error: unknown) {
  if (!(error instanceof PreparationError)) return firstLine(error);
  const lines = error.message.split('\n').map(line => line.trim()).filter(Boolean);
  if (/^(?:npm|pnpm|yarn) could not update /.test(lines[0])) return error.message;
  const mismatch = lines.find(line => line.includes('does not match its dependencies'));
  const detail = lines.find(line => line.startsWith('[!]')) ??
    lines.find(line => /^(?:npm (?:err!|error)|error\b|fatal:)|\bcommand (?:failed|not found)\b/i.test(line));
  const manifest = lines.find(line => line.includes('Pods/Manifest.lock'));
  if (mismatch) {
    const extra = detail ?? manifest;
    return mismatch.replace(/[.!]+$/, '') + (extra ? '. ' + firstLine(extra) : '');
  }
  const command = lines.find(line => !line.startsWith("This task's") && !line.startsWith('Foreman tried') && !line.startsWith('CocoaPods changed tracked files'));
  return firstLine(detail ?? command ?? manifest ?? error);
}
const exists = (path: string) => lstat(path).then(() => true, () => false);
import { isManaged } from './managed-paths.ts';

/** Never follow a project path through a symlink when preparing disposable files. */
async function inside(root: string, path: string) {
  const destination = resolve(root, path), rel = relative(root, destination);
  if (rel === '..' || rel.startsWith('..' + sep)) throw new PreparationError('Prepared files must stay inside this task’s copy.');
  let cursor = root;
  for (const part of rel.split(sep).filter(Boolean)) {
    cursor = join(cursor, part);
    if (await lstat(cursor).then(s => s.isSymbolicLink(), () => false)) throw new PreparationError(`Cannot prepare ${path}: it is a symbolic link.`);
  }
  return destination;
}

/** Detection reads filenames and package manifests only, never environment or credential files. */
export async function inspectPreparation(project: Project, tree: string): Promise<PreparationInfo> {
  const root = await workdir(tree, project.subdir);
  const packages: string[] = [], pods: string[] = [], generated: string[] = [];
  const locks: string[] = [];
  let reactNative = false;
  async function visit(folder: string, depth = 0) {
    const dir = join(root, folder);
    const entries = await readdir(dir, { withFileTypes: true });
    const names = new Set(entries.map(entry => entry.name));
    if (entries.some(entry => entry.name === 'package.json' && !entry.isDirectory())) {
      const manifest = await inside(root, join(folder, 'package.json'));
      const foundLocks = packageLocks.filter(name => names.has(name));
      if (foundLocks.length) packages.push(folder || '.');
      locks.push(...foundLocks.map(name => join(folder, name)));
      try {
        const pkg = JSON.parse(await readFile(manifest, 'utf8'));
        if (pkg.dependencies?.['react-native'] || pkg.devDependencies?.['react-native'] || pkg.codegenConfig) reactNative = true;
      } catch { /* The install command reports malformed manifests. */ }
    }
    if (names.has('Podfile') && names.has('Podfile.lock')) pods.push(folder || '.');
    if (depth < 6) for (const entry of entries) if (entry.isDirectory() && !entry.name.startsWith('.') && !isManaged(entry.name)) await visit(join(folder, entry.name), depth + 1);
  }
  await visit('');
  const config = project.prepare;
  const packageFolders = config?.packages ?? packages;
  const podFolders = config?.pods ?? pods;
  if (config?.generated) generated.push(...config.generated);
  else for (const folder of podFolders) if (reactNative || await exists(join(root, folder, 'build/generated')) || await exists(join(project.repo, project.subdir, folder, 'build/generated'))) generated.push(join(folder === '.' ? '' : folder, 'build/generated'));
  for (const path of [...packageFolders, ...podFolders, ...generated]) await inside(root, path);
  return { locks: locks.filter(path => packageFolders.includes(dirname(path))).sort(), packages: [...new Set(packageFolders)].sort(), pods: [...new Set(podFolders)].sort(), generated: [...new Set(generated)].sort() };
}

export function generatedPairs(project: Project, info: PreparationInfo) {
  return project.prepare?.generated_from ?? defaultGeneratedPairs(info.locks ?? [], info.pods);
}

export function packageLockSources(project: Project, lock: string) {
  return [join(dirname(lock), 'package.json'), ...(project.prepare?.generated_from?.[lock] ?? [])];
}

export function podPackage(folder: string, packages: string[]) {
  while (folder !== '.' && !packages.includes(folder)) folder = dirname(folder);
  return folder;
}

function generatedFromChanges(pairs: Record<string, string[]>, files: string[]) {
  const affected = new Set(files);
  const generated = new Set<string>();
  let size;
  do {
    size = affected.size;
    for (const [path, sources] of Object.entries(pairs)) if (sources.some(source => affected.has(source))) {
      generated.add(path);
      affected.add(path);
    }
  } while (size !== affected.size);
  return generated;
}

export function generatedInScope(pairs: Record<string, string[]>, files: string[]) {
  return [...generatedFromChanges(pairs, files)].filter(path => files.includes(path));
}

export function generatedReviewNote(pairs: Record<string, string[]>, files: string[]) {
  const paths = generatedInScope(pairs, files);
  if (!paths.length) return '';
  return '\n\nThese generated files are in scope because the task changed their source. Foreman regenerates lockfiles with the package manager. Do not flag these files as unrequested or ask the owner to approve or list their entries. Check that each change is explained by its source, including package versions and checksums.\n' +
    paths.map(path => path + ' from ' + pairs[path].join(' + ')).join('\n');
}

export async function keyFor(project: Project, root: string, info: PreparationInfo) {
  const hash = createHash('sha256').update(JSON.stringify([project.subdir, project.setup, project.prepare, info]));
  for (const folder of info.packages) for (const name of ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'package.json']) {
    const path = join(folder, name);
    try {
      const bytes = await readFile(await inside(root, path));
      hash.update(path).update(bytes);
    } catch (error: any) { if (error.code !== 'ENOENT') throw error; }
  }
  for (const folder of info.pods) for (const name of ['Podfile.lock', 'Podfile']) hash.update(join(folder, name)).update(await readFile(await inside(root, join(folder, name))));
  return hash.digest('hex');
}

async function packageKeyFor(project: Project, root: string, info: PreparationInfo) {
  const packageHash = createHash('sha256').update(JSON.stringify([project.subdir, project.setup, project.prepare?.install_command, info.packages]));
  for (const folder of info.packages) for (const name of ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml']) {
    try { packageHash.update(join(folder, name)).update(await readFile(await inside(root, join(folder, name)))); } catch (error: any) { if (error.code !== 'ENOENT') throw error; }
  }
  return packageHash.digest('hex');
}

export async function buildDirectoryPath(store: ForemanStore, project: Project): Promise<string> {
  const cache = await store.path('cache', 'builds', project.id);
  return project.prepare?.build_dir ? inside(cache, project.prepare.build_dir) : cache;
}

export async function buildDirectory(store: ForemanStore, project: Project): Promise<string> {
  const dir = await buildDirectoryPath(store, project);
  await mkdir(dir, { recursive: true });
  return dir;
}

async function copy(source: string, destination: string, signal: AbortSignal, job: Job, slot?: BuildRelease) {
  await mkdir(dirname(destination), { recursive: true });
  const result = process.platform === 'darwin' ? await runProcess('/bin/cp', ['-c', '-R', source, destination], { cwd: dirname(destination), signal, slot, job }) : undefined;
  if (result?.exit === 0) return;
  await rm(destination, { recursive: true, force: true });
  const fallback = await runProcess('/bin/cp', ['-R', source, destination], { cwd: dirname(destination), signal, slot, job });
  if (fallback.exit) throw new Error(fallback.output || 'Could not copy prepared files.');
}

async function missingFiles(root: string, info: PreparationInfo): Promise<string[]> {
  const missing: string[] = [];
  for (const folder of info.packages) if (!await exists(await inside(root, join(folder, 'node_modules')))) missing.push(`This task's copy is missing dependencies in ${folder}.`);
  for (const folder of info.pods) {
    const lock = await readFile(await inside(root, join(folder, 'Podfile.lock')));
    const manifest = await readFile(await inside(root, join(folder, 'Pods/Manifest.lock'))).catch(() => undefined);
    if (!manifest) missing.push(`This task's copy is missing CocoaPods in ${folder}: ${join(folder, 'Pods/Manifest.lock')} is missing.`);
    else if (!lock.equals(manifest)) missing.push(`This task's ${join(folder, 'Pods/Manifest.lock')} does not match ${join(folder, 'Podfile.lock')}.`);
  }
  for (const folder of info.generated) if (!await exists(await inside(root, folder))) missing.push(`This task's copy is missing generated native output in ${folder}.`);
  return missing;
}

type PrepareOptions = {
  kind?: 'try-owner' | 'landing-check' | 'landing-batch' | 'task-check' | 'prepare';
  pageCheckState?: string; podRetryMs?: number; onSlotWait?: (waiting: boolean) => void | Promise<void>; onWait?: (reason: string, holder?: string, waitKind?: WaitKind) => unknown; slotHeld?: boolean; slot?: BuildRelease; base?: string; signal?: AbortSignal; taskId?: string; acceptPodfileLock?: boolean; podfileLocks?: string[]; force?: 'dependencies' | 'pods' | 'all'; log?: (text: string) => Promise<void>;
  repairIgnoredOutput?: string[];
  shareLog?: (text: string) => Promise<void>;
};

/** One preparation pass per copy/key; validation and at most one repair on every subsequent use. */
export async function prepareCopy(store: ForemanStore, project: Project, tree: string, options: PrepareOptions = {}): Promise<PreparationInfo> {
  const signal = options.signal ?? new AbortController().signal;
  const merging = await git(tree, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], signal).then(() => true, () => false);
  signal.throwIfAborted();
  try {
    return await prepare(store, project, tree, options, signal, merging);
  } catch (error) {
    if (!merging || signal.aborted || error instanceof Paused || error instanceof Interrupted || (error instanceof Error && error.name === 'AbortError')) throw error;
    throw new MergePreparationError(`Could not prepare the copy during the merge: ${firstLine(error)}`);
  }
}

async function ignoresFolder(cwd: string, folder: string, signal: AbortSignal, probeOf?: string) {
  const context = probeOf ? [`--git-dir=${join(probeOf, '.git')}`, `--work-tree=${cwd}`] : [];
  const result = await streamGit(cwd, [...context, 'check-ignore', '--quiet', ...(probeOf ? ['--no-index'] : []), '--', folder],
    AbortSignal.any([signal, AbortSignal.timeout(20000)]), () => {});
  signal.throwIfAborted();
  if (result.exit === 0) return true;
  if (result.exit === 1) return false;
  throw new PreparationError(`Could not check Git ignore rules for ${folder}.`);
}

async function nestedIgnoreOverride(store: ForemanStore, tree: string, folders: string[], proposed: Buffer, signal: AbortSignal) {
  const nestedIgnores = new Set<string>();
  for (const folder of folders) {
    for (let dir = dirname(folder); dir !== '.'; dir = dirname(dir)) {
      const path = join(dir, '.gitignore');
      if (nestedIgnores.has(path)) continue;
      const file = await lstat(join(tree, path)).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (file?.isFile()) nestedIgnores.add(path);
    }
  }
  if (!nestedIgnores.size) return;
  await mkdir(await store.path('cache'), { recursive: true });
  const probe = await mkdtemp(await store.path('cache', 'ignore-probe-'));
  try {
    // Use the proposed root file and existing nested files without editing the worktree.
    await writeFile(join(probe, '.gitignore'), proposed);
    for (const path of nestedIgnores) {
      const destination = join(probe, path);
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(join(tree, path), destination);
    }
    for (const folder of folders) if (!await ignoresFolder(probe, folder, signal, tree)) return folder;
  } finally { await rm(probe, { recursive: true, force: true }).catch(() => {}); }
}

async function prepare(store: ForemanStore, project: Project, tree: string, options: PrepareOptions, signal: AbortSignal, merging: boolean): Promise<PreparationInfo> {
  const redone: string[] = [];
  const actual = await realpath(tree), owner = await realpath(project.repo);
  const ownerRelative = relative(owner, actual);
  if (!ownerRelative || ownerRelative !== '..' && !ownerRelative.startsWith('..' + sep) && !ownerRelative.startsWith(sep)) throw new PreparationError('Foreman prepares task copies only, never your own checkout.');
  if (options.shareLog) await shareFiles(project, actual, options.shareLog, false, store);
  else await linkReferences(project, actual, store);
  const root = await workdir(actual, project.subdir), info = await inspectPreparation(project, actual);
  const force = options.force ?? (options.acceptPodfileLock ? 'pods' : undefined);
  let key: string | undefined;
  const cacheRoot = await store.path('cache', 'prepared', project.id);
  const stateRoot = options.pageCheckState ?? await store.path('cache', 'copies', project.id);
  const state = join(stateRoot, createHash('sha256').update(actual).digest('hex') + '.json');
  const logFile = options.taskId ? join(dirname(await store.taskFile(options.taskId)), 'preparation.log') : join(stateRoot, createHash('sha256').update(actual).digest('hex') + '.log');
  const artifacts = [...info.packages.map(folder => join(folder, 'node_modules')), ...info.pods.map(folder => join(folder, 'Pods')), ...info.generated];
  const unignored = new Map<string, string>();
  for (const path of artifacts) {
    if (resolve(root, path) === root || path.split(sep).some(part => part === '.git' || /^\.env(?:\.|$)/.test(part) || part === 'secrets.json')) throw new PreparationError('Prepared output must be an ignored folder inside this copy, never project files.');
    if (await git(root, ['--literal-pathspecs', 'ls-files', '-z', '--', path], signal)) throw new PreparationError(`Cannot replace ${path}: it contains tracked project files.`);
    const folder = path.replace(/\/$/, '') + '/';
    if (!await ignoresFolder(root, folder, signal)) unignored.set(relative(actual, resolve(root, path)) + '/', folder);
  }
  if (unignored.size) {
    const folders = [...unignored.keys()];
    const ignoreFile = join(actual, '.gitignore');
    const file = await lstat(ignoreFile).catch(error => { if (error.code !== 'ENOENT') throw error; });
    const canRepair = (!file || file.isFile()) && folders.every(folder => !folder.startsWith('.gitignore/') && !/[\x00-\x1f\x7f]/.test(folder));
    const previous = canRepair && !merging && file ? await readFile(ignoreFile) : Buffer.alloc(0);
    const rules = folders.map(folder => '/' + folder.replace(/[\\*?\[\] ]/g, '\\$&')).join('\n') + '\n';
    const separator = previous.length && previous.at(-1) !== 0x0a ? '\n' : '';
    const proposed = Buffer.concat([previous, Buffer.from(separator + rules)]);
    if (canRepair && !merging && folders.every(folder => options.repairIgnoredOutput?.includes(folder))) {
      await atomicWrite(ignoreFile, proposed);
      try {
        for (const folder of unignored.values()) {
          if (!await ignoresFolder(root, folder, signal)) throw new PreparationError(`Git still does not ignore ${folder}. Check for rules in a nested .gitignore that override the root file.`);
        }
      } catch (error) {
        if (file) await atomicWrite(ignoreFile, previous);
        else await rm(ignoreFile);
        throw error;
      }
    } else {
      if (canRepair && !merging) {
        const overridden = await nestedIgnoreOverride(store, actual, folders, proposed, signal);
        if (overridden) throw new PreparationError(`A rule in a nested .gitignore overrides the root rule for ${overridden}. Update the nested rule so Git ignores that folder, then try again.`);
      }
      const folder = unignored.values().next().value!;
      const path = folder.slice(0, -1);
      const pod = info.pods.find(dir => join(dir, 'Pods') === path || (!project.prepare?.generated && join(dir, 'build/generated') === path));
      const podLock = pod === undefined ? undefined : join(pod, 'Podfile.lock');
      const lock = info.locks?.find(file => join(dirname(file), 'node_modules') === path)
        ?? (podLock && await exists(join(root, podLock)) ? podLock : undefined);
      const reason = lock ? ` because of ${dirname(lock) === '.' ? basename(lock) + ' at the top level' : lock}` : '';
      throw new PreparationError(`Foreman expects to prepare ${folder}${reason}. Add ${folders.join(', ')} to this project's ignore rules, or turn those folders off under Project settings, Preparation.`, canRepair ? { folders, missingFile: !file } : undefined);
    }
  }
  await mkdir(dirname(logFile), { recursive: true });
  const log = async (text: string, waitKind?: WaitKind) => { await appendFile(logFile, text + '\n'); if (options.taskId) await store.activity(options.taskId, text, true, waitKind); await options.log?.(text); };
  const save = async (error?: string) => { if (options.taskId) await store.updateTask(options.taskId, task => ({ ...task, preparation: { log: logFile, key, ...(error ? { error } : {}) } })); };
  const shell = async (command: string, cwd: string, explainPods?: (error: PreparationError) => ReturnType<typeof podConflict>) => {
    await log(`$ cd ${quote(cwd)} && ${command}`);
    let outputWrites = Promise.resolve();
    let networkFailed = false;
    const output = () => {
      let tail = '';
      return (text: string) => {
        if (explainPods && !networkFailed) {
          const chunk = tail + text;
          networkFailed = podNetworkFailure.test(chunk);
          tail = chunk.slice(-128);
        }
        outputWrites = outputWrites.then(() => appendFile(logFile, text));
      };
    };
    const result = await guardReferences(project, () => stageCommand(store, options.kind === 'try-owner' ? undefined : options.taskId, command, {
      cwd, signal, job: { store, project: project.id, kind: 'install', rank: options.kind === 'try-owner' ? 0 : 3 },
      slot: options.slot ?? release, stdout: output(), stderr: output(),
      env: { ...subscriptionEnvironment(), LANG: process.env.LANG || 'en_US.UTF-8', CI: '1', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/false', SSH_ASKPASS: '/usr/bin/false' },
    }, 'preparation')).finally(() => outputWrites);
    if (signal.aborted) throw signal.reason;
    if (networkFailed) {
      // A Git download can report the same DNS error as the CocoaPods spec server.
      const specOutput = result.output.replace(/^fatal: unable to access[^\n]*$/gim, '');
      if (!result.exit || explainPods?.(new PreparationError(specOutput))?.kind !== 'cdn') throw new PodNetworkError();
    }
    if (result.exit) throw new PreparationError(withoutGemNoise(result.output).trim() || `Preparation exited with status ${result.exit}.`);
  };
  let release: BuildRelease | undefined;
  const needsSlot = () => !options.slotHeld && !release;
  const prepare = async () => {
    let entered = false;
    const holder = preparingTasks.get(cacheRoot);
    if (holder && holder !== options.taskId) await log(`Waiting for ${holder} to finish preparing its copy.`);
    const work = async () => {
      entered = true;
      signal.throwIfAborted();
      await mkdir(cacheRoot, { recursive: true });
      const pairs = generatedPairs(project, info);
      const unmerged = new Set(merging ? (await git(root, ['diff', '--name-only', '--diff-filter=U', '--relative', '-z'], signal)).split('\0').filter(Boolean) : []);
      const changed = options.base ? (await git(root, ['diff', '--name-only', '--relative', '--no-renames', '-z', options.base, '--', '.'], signal)).split('\0').filter(Boolean) : [];
      const affected = generatedFromChanges(pairs, changed);
      const conflictedPods = new Set<string>();
      for (const folder of info.pods) {
        const pkg = podPackage(folder, info.packages), lock = join(folder, 'Podfile.lock');
        const sources = [join(folder, 'Podfile'), lock];
        if (info.packages.includes(pkg)) sources.push(join(pkg, 'package.json'), join(pkg, 'package-lock.json'));
        if (unmerged.has(lock)) { conflictedPods.add(lock); affected.add(lock); }
        else if (sources.some(file => changed.includes(file))) affected.add(lock);
      }
      const hashesFile = state.replace(/\.json$/, '.lockfiles.json');
      const hashes = JSON.parse(await readFile(hashesFile, 'utf8').catch((error) => { if (error.code === 'ENOENT') return '{}'; throw error; }));
      let deferred = false;
      for (const lock of info.locks ?? []) {
        const conflicted = unmerged.has(lock);
        if (merging && packageLockSources(project, lock).some(source => unmerged.has(source))) { deferred = true; continue; }
        if (!conflicted && !affected.has(lock)) continue;
        const sources = pairs[lock] ?? packageLockSources(project, lock);
        const path = await inside(root, lock), folder = dirname(path), name = basename(lock);
        const signature = async () => {
          const hash = createHash('sha256');
          for (const source of [...sources, lock]) {
            const bytes = await readFile(await inside(root, source)).catch(error => { if (error.code === 'ENOENT') return undefined; throw error; });
            hash.update(JSON.stringify([source, bytes?.length])).update(bytes ?? '');
          }
          return hash.digest('hex');
        };
        if (!conflicted && hashes[lock] === await signature()) continue;
        if (needsSlot()) return 'Updating package lockfiles';
        const legacy = /(?:^|\s)--legacy-peer-deps(?:\s|$)/.test([project.setup, project.prepare?.install_command].join(' '));
        const command = name === 'pnpm-lock.yaml' ? 'pnpm install --lockfile-only --no-frozen-lockfile --ignore-scripts' :
          name === 'yarn.lock' ? (await exists(join(folder, '.yarnrc.yml')) ? 'YARN_ENABLE_IMMUTABLE_INSTALLS=false YARN_ENABLE_SCRIPTS=false yarn install --mode=update-lockfile' : 'yarn install --ignore-scripts') :
          'npm install --package-lock-only --ignore-scripts --no-audit --no-fund' + (legacy ? ' --legacy-peer-deps' : '');
        const before = await readFile(path);
        await log(`Updating ${lock}.`);
        try {
          if (conflicted) {
            // Give the package manager a valid starting lockfile while preserving the conflict in the index.
            const seed = (side: string) => git(root, ['--literal-pathspecs', 'checkout', side, '--', lock], signal);
            const landingLock = isLandingLock(name);
            const [first, fallback] = landingLock ? ['--theirs', '--ours'] : ['--ours', '--theirs'];
            await seed(first).catch(() => { signal.throwIfAborted(); return seed(fallback); });
            if (landingLock) {
              const stages = await readMergeStages(root, lock, signal);
              const [base, ours, theirs] = [1, 2, 3].map(stage => stages.get(stage)?.bytes.toString());
              const seeded = name === 'package-lock.json' ? seedPackageLock(base, ours, theirs) : seedYarnOrPnpmLock(name, base, ours, theirs);
              if (seeded !== undefined) await writeFile(path, seeded);
            }
          }
          await shell(command, folder);
        }
        catch (error) {
          await writeFile(await inside(root, lock), before);
          if (!(error instanceof PreparationError)) throw error;
          const code = error.message.match(/\b(ERESOLVE|ETARGET|E404|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ECONNRESET|E401|E403)\b/)?.[1];
          const reason = code === 'ERESOLVE' ? 'Two packages need incompatible versions of a peer dependency. Choose versions that agree.' :
            code === 'ETARGET' || code === 'E404' ? 'The package or version does not exist in the registry. Check the requested version.' :
            code === 'E401' || code === 'E403' ? 'The registry refused access. Check the registry login on this Mac.' :
            code ? 'Foreman could not reach the registry. Check the connection and retry.' : 'The package manager failed. See its output below.';
          throw new PreparationError(`${name === 'yarn.lock' ? 'yarn' : name === 'pnpm-lock.yaml' ? 'pnpm' : 'npm'} could not update ${lock}${code ? ' (' + code + ')' : ''}. ${reason}\n${error.message.split('\n').slice(-20).join('\n')}\nFull output: ${logFile}`);
        }
        if (merging) {
          await git(root, ['--literal-pathspecs', 'add', '--', lock], signal);
          unmerged.delete(lock);
        }
        else if (await git(root, ['--literal-pathspecs', 'diff', '--name-only', 'HEAD', '--', lock], signal)) {
          await git(root, ['--literal-pathspecs', 'commit', '--only', '-m', `Update ${lock} from ${sources.join(' + ')}`, '-m', `Foreman ran ${command}.`, '--', lock], signal);
        }
        hashes[lock] = await signature();
        await atomicWrite(hashesFile, JSON.stringify(hashes));
      }
      // Install commands need a valid manifest and lockfile. Resume once the sources are staged.
      for (const lock of conflictedPods) {
        const folder = dirname(lock), pkg = podPackage(folder, info.packages);
        if ([join(folder, 'Podfile'), join(pkg, 'package.json'), join(pkg, 'package-lock.json'), ...(pairs[lock] ?? [])]
          .some(source => source !== lock && unmerged.has(source))) deferred = true;
      }
      if (deferred) return { ...info, log: logFile, redone };
      key = await keyFor(project, root, info);
      let cache = join(cacheRoot, key);
      let previous: any; try { previous = JSON.parse(await readFile(state, 'utf8')); } catch {}
      const readyHere = !force && !conflictedPods.size && previous?.key === key && !(await missingFiles(root, info)).length;
      if (readyHere) {
        if (await exists(cache)) await utimes(cache, new Date(), new Date());
        return { ...info, key, log: logFile, redone };
      }
      const packageKey = await packageKeyFor(project, root, info);
      const retainPackages = previous?.packageKey === packageKey;
      await save(); await log('Preparing this task’s copy.');
      if (previous?.key && previous.key !== key) for (const path of artifacts) if (!retainPackages || !path.endsWith('node_modules')) await rm(await inside(root, path), { recursive: true, force: true });
      if (force) {
        for (const path of artifacts) if (force === 'all' || force === 'dependencies' && path.endsWith('node_modules') || force === 'pods' && !path.endsWith('node_modules')) await rm(await inside(root, path), { recursive: true, force: true });
      }
      const ready = !force && await exists(join(cache, 'ready.json'));
      const materialized = new Set<string>();
      // Pods and node_modules are only valid as a pair from one install (pod install writes into packages), so nothing is copied from the owner's checkout.
      if (ready) {
        for (const path of artifacts) if (!await exists(await inside(root, path)) || previous?.key !== key && !(retainPackages && path.endsWith('node_modules'))) {
          // CocoaPods output holds absolute paths to the copy it was installed in, so it is installed in each copy (about half a minute), never cloned.
          if (path.endsWith('Pods') || path.includes('build/generated')) continue;
          await rm(await inside(root, path), { recursive: true, force: true });
          await copy(join(cache, 'files', path), await inside(root, path), signal, { store, project: project.id, kind: 'prepare' }, options.slot ?? release);
        }
        await utimes(cache, new Date(), new Date());
        redone.push('cached packages');
        await log('Used prepared files from Foreman’s cache.');
      }
      const needs = await missingFiles(root, info);
      const needsPodUpdate = conflictedPods.size > 0 || previous?.key !== key && info.pods.some(folder => affected.has(join(folder, 'Podfile.lock')));
      if (needsPodUpdate || (!ready && previous?.key !== key) || !artifacts.length && previous?.key !== key || force || needs.length) {
        if (needs.length) await log(needs.join('\n') + '\nForeman is repairing this copy once.');
        let reinstalled = false;
        if (project.setup && (!ready && !retainPackages && previous?.key !== key || !artifacts.length && previous?.key !== key || force === 'all')) {
          if (needsSlot()) return info.packages.length ? 'Installing packages' : 'Running project setup';
          redone.push('setup'); await shell(project.setup, root); reinstalled = true;
        }
        for (const folder of info.packages) if (!await exists(await inside(root, join(folder, 'node_modules'))) || previous?.key !== key && !ready && !retainPackages || force === 'dependencies' || force === 'all') {
          const command = project.prepare?.install_command ?? (await exists(join(root, folder, 'pnpm-lock.yaml')) ? 'pnpm install --frozen-lockfile' : await exists(join(root, folder, 'yarn.lock')) ? 'yarn install --frozen-lockfile' : 'npm ci');
          // Setup often already installed the root. Do not run it a second time.
          if (!force && (project.setup || materialized.has(join(folder, 'node_modules'))) && await exists(await inside(root, join(folder, 'node_modules'))) && previous?.key !== key) continue;
          if (needsSlot()) return 'Installing packages';
          redone.push(`packages in ${folder}`);
          await log(`Installing dependencies in ${folder}.`);
          await shell(command.replaceAll('{folder}', quote(folder)), await inside(root, folder)); reinstalled = true;
        }
        const restored: string[] = [];
        const staleLockRestores: string[] = [];
        const accepted = new Map<string, Buffer>();
        try {
          for (const folder of info.pods) {
            const podInfo = { packages: [], pods: [folder], generated: info.generated.filter(path => path.startsWith(folder === '.' ? '' : folder + '/')) };
            const lockPath = join(folder, 'Podfile.lock'), conflicted = conflictedPods.has(lockPath);
            // A fresh dependency install drops the files pod install wrote into packages, so pods must be installed again after it.
            if (!conflicted && !reinstalled && !['pods', 'all'].includes(force ?? '') && !(previous?.key !== key && affected.has(lockPath)) && !(await missingFiles(root, podInfo)).length) continue;
            if (needsSlot()) return 'Installing CocoaPods';
            const podRoot = await inside(root, folder);
            if (conflicted) await git(root, ['--literal-pathspecs', 'checkout', '--theirs', '--', lockPath], signal);
            const tracked = (await git(podRoot, ['ls-files', '--deduplicate', '-z', '--', '.'], signal)).split('\0').filter(file => /(?:^|\/)(?:Podfile(?:\.lock)?|project\.pbxproj|contents\.xcworkspacedata|[^/]+\.xcconfig)$/.test(file));
            const snapshots = new Map<string, { bytes: Buffer; mode: number }>();
            for (const file of tracked) {
              const path = await inside(podRoot, file);
              const stat = await lstat(path).catch(() => undefined);
              if (stat?.isFile()) snapshots.set(file, { bytes: await readFile(path), mode: stat.mode });
            }
            redone.push(`pods in ${folder}`);
            await log(`Installing CocoaPods in ${folder}.`);
            const pkg = podPackage(folder, info.packages), packageRoot = await inside(root, pkg);
            const facts = await readPodFacts(podRoot, packageRoot);
            const names = affected.has(lockPath) || changed.includes(join(pkg, 'package.json')) ? podsToMove(facts.model) : [];
            if (names.length) affected.add(lockPath);
            const update = (project.prepare as { pod_update_command?: string } | undefined)?.pod_update_command ?? 'pod update';
            const explain = (error: PreparationError) => podConflict(error.message, facts);
            const podShell = (command: string) => shell(command, podRoot, explain);
            const retryDelay = () => delay(options.podRetryMs ?? 5000, undefined, { signal });
            const retryLimit = 2;
            const withRepo = async (command: string) => {
              for (let attempt = 0; ; attempt++) {
                try { await podShell(command); return; }
                catch (error) {
                  if (!(error instanceof PreparationError) || explain(error)?.kind !== 'cdn' || attempt === retryLimit) throw error;
                  await log('The CocoaPods spec server could not be reached. Retrying.');
                  await retryDelay();
                }
              }
            };
            const updatePods = async (pods: string[]) => {
              const command = update + ' ' + pods.map(quote).join(' ');
              try { await podShell(command + ' --no-repo-update'); }
              catch (error) {
                if (!(error instanceof PreparationError)) throw error;
                const kind = explain(error)?.kind;
                if (!missingLocalSpecs.test(error.message) && !['cdn', 'pinned'].includes(kind ?? '')) throw error;
                await withRepo(command);
              }
            };
            const installPods = async () => {
              let installed = false, cleared = false;
              try {
                if (names.length) {
                  await log('Updating only ' + names.join(', ') + '. Current requirements: ' + facts.model
                    .filter(pod => names.includes(pod.name.split('/')[0]) && pod.version)
                    .map(pod => `${pod.name} locked at ${pod.version}, ${pod.requiredBy.map(r => `${r.owner} requires ${r.range}`).join(', ')}`).join('; '));
                  await updatePods(names);
                } else {
                  const install = project.prepare?.pod_command ?? 'pod install';
                  try { await podShell(install); }
                  catch (error) {
                    if (!(error instanceof PreparationError)) throw error;
                    if (staleLocalSpecs.test(error.message)) {
                      await inside(root, join(folder, 'Pods'));
                      await clearStalePods(podRoot);
                      await log('The installed pods were left over from an older version; reinstalling them.');
                      cleared = true;
                      try { await podShell(install); }
                      catch (retryError) {
                        if (!(retryError instanceof PreparationError) || signal.aborted) throw retryError;
                        throw error;
                      }
                    } else {
                      if (!(missingLocalSpecs.test(error.message) || explain(error)?.kind === 'cdn')) throw error;
                      await withRepo(/\bpod install$/.test(install.trim()) ? install + ' --repo-update' : install);
                    }
                  }
                }
                installed = true;
              } catch (error) {
                let failure: unknown = error;
                const updated = new Set(names);
                while (failure instanceof PreparationError && !(failure instanceof PodNetworkError) && updated.size < 8) {
                  if (cleared || staleLocalSpecs.test(failure.message)) break;
                  const kind = explain(failure)?.kind;
                  if (kind === 'deployment' || kind === 'ranges' || kind === 'cdn') break;
                  const pod = /could not find compatible versions for pod "([\w+.\/-]+)":\s+In snapshot \(Podfile\.lock\)/i.exec(failure.message)?.[1]?.split('/')[0];
                  if (!pod || !validPod(pod) || updated.has(pod)) break;
                  updated.add(pod);
                  await log(`CocoaPods reported a lockfile conflict for ${pod}. Updating only ${[...updated].join(', ')}.`);
                  try { await updatePods([...updated]); installed = true; break; }
                  catch (next) { failure = next; }
                }
                if (!installed) {
                  const problem = failure instanceof PreparationError && !staleLocalSpecs.test(failure.message) && explain(failure);
                  throw problem ? new PreparationError(problem.message) : failure;
                }
              }
              finally {
                for (const [file, snapshot] of snapshots) {
                  const path = join(podRoot, file), stat = await lstat(path).catch(() => undefined);
                  const rewritten = stat?.isFile() ? await readFile(path) : undefined;
                  if (rewritten?.equals(snapshot.bytes)) {
                    if (conflicted && installed && file === 'Podfile.lock') {
                      accepted.set(lockPath, snapshot.bytes);
                      await log(`Updating ${lockPath}.`);
                    }
                    continue;
                  }
                  if (!cleared && installed && (options.acceptPodfileLock || options.podfileLocks?.includes(join(folder, file)) || affected.has(join(folder, file))) && file === 'Podfile.lock' && rewritten) {
                    const path = join(folder, file);
                    accepted.set(path, snapshot.bytes);
                    await log(affected.has(path) ? `Updating ${path}.` : `Kept Podfile.lock rewritten by CocoaPods: ${path}.`);
                    continue;
                  }
                  if (rewritten && basename(file) === 'Podfile.lock') {
                    const filename = 'podfile-lock-from-pod-install.lock';
                    try {
                      const savedPath = await inside(dirname(logFile), filename);
                      await writeFile(savedPath, rewritten);
                      const diff = await git(podRoot, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--unified=1', 'HEAD', '--', file], signal);
                      const lines = diff.split('\n');
                      const omitted = lines.length - 40;
                      await log([`Saved the Podfile.lock that CocoaPods wrote to ${savedPath}. Differences from the committed file:`,
                        ...lines.slice(0, 40), ...(omitted > 0 ? [`(${omitted} more diff lines omitted.)`] : [])].join('\n'));
                    } catch {
                      await log('Could not save the CocoaPods lockfile or log its differences.').catch(() => {});
                    }
                  }
                  if (!unmerged.has(join(folder, file))) await git(podRoot, ['checkout', '--', file], signal);
                  await writeFile(path, snapshot.bytes); await chmod(path, snapshot.mode);
                  const restoredPath = join(folder, file);
                  if (installed) restored.push(restoredPath);
                  if (installed && cleared && restoredPath === lockPath) staleLockRestores.push(lockPath);
                  await log(`Restored tracked file rewritten by CocoaPods: ${restoredPath}.`);
                }
              }
            };
            for (let attempt = 0; ; attempt++) {
              try { await installPods(); break; }
              catch (error) {
                if (!(error instanceof PodNetworkError) || attempt === retryLimit) {
                  if (conflicted && error instanceof PreparationError && !staleLocalSpecs.test(error.message)) throw new PreparationError(`CocoaPods could not update ${lockPath}. ${error.message}`);
                  throw error;
                }
                await log('The network dropped during pod install. Retrying.');
                await retryDelay();
              }
            }
          }
          if (staleLockRestores.length) throw new PreparationError(staleLockRestores.map(podLockMismatch).join('\n'));
          if (accepted.size) {
            const mismatches = await missingFiles(root, { packages: [], pods: [...accepted.keys()].map(path => dirname(path)), generated: [] });
            if (mismatches.length) throw new PreparationError(mismatches.join('\n'));
            const authorization = options.acceptPodfileLock ? "at the owner's request" : 'as the approved plan allows';
            const automatic = !options.acceptPodfileLock && [...accepted.keys()].every(path => affected.has(path));
            const tables = await Promise.all([...accepted].map(async ([path, before]) => {
              const changes = podChanges(before.toString(), await readFile(await inside(root, path), 'utf8'));
              return changes.length ? ['-m', podTable(changes.map(change => ({ ...change, path })))] : [];
            }));
            if (merging) await git(root, ['--literal-pathspecs', 'add', '--', ...accepted.keys()], signal);
            else if (automatic) await git(root, ['--literal-pathspecs', 'commit', '--only', '-m', `Update ${[...accepted.keys()].join(', ')} from pod install`, '-m', 'Foreman regenerated this file because the task changed its dependencies.', ...tables.flat(), '--', ...accepted.keys()], signal);
            else await git(root, ['--literal-pathspecs', 'commit', '--only', '-m', 'Accept CocoaPods Podfile.lock rewritten by pod install', '-m', `Foreman kept the lockfile pod install wrote during preparation, ${authorization}.`, ...tables.flat(), '--', ...accepted.keys()], signal);
          }
        } catch (error) {
          for (const [path, bytes] of accepted) await writeFile(await inside(root, path), bytes);
          throw error;
        }
        if (accepted.size) {
          const paths = [...accepted.keys()].join(', ');
          await log(merging ? `Staged ${paths} with the merge.` : `Committed ${paths} to this task's branch.`);
          key = await keyFor(project, root, info);
          cache = join(cacheRoot, key);
        }
        const remaining = await missingFiles(root, info);
        if (remaining.length) {
          if (restored.length) {
            remaining.push(`CocoaPods changed tracked files in this task's copy: ${restored.join(', ')}. Foreman put them back, because changing tracked files is outside preparation.`);
            for (const lockfile of restored.filter(path => basename(path) === 'Podfile.lock')) {
              remaining.push(podLockMismatch(lockfile));
            }
          }
          remaining.push('Foreman tried to repair this copy once. Check the preparation log.');
          throw new PreparationError(remaining.join('\n'));
        }
      }
      const remaining = await missingFiles(root, info);
      if (remaining.length) throw new PreparationError(remaining.join('\n'));
      if (info.pods.length && options.taskId) {
        const facts = await Promise.all(info.pods.map(async folder => {
          const { digest, model, unknown } = await readPodFacts(await inside(root, folder), await inside(root, podPackage(folder, info.packages)));
          return { path: join(folder, 'Podfile.lock'), digest, model, unknown };
        }));
        await atomicWrite(join(dirname(logFile), 'pod-facts.json'), JSON.stringify(facts));
      }
      if (!ready) {
        const staging = join(cacheRoot, `${key}.tmp`);
        await rm(staging, { recursive: true, force: true }); await mkdir(staging, { recursive: true });
        for (const path of artifacts) await copy(await inside(root, path), join(staging, 'files', path), signal, { store, project: project.id, kind: 'prepare' }, options.slot ?? release);
        await writeFile(join(staging, 'ready.json'), JSON.stringify(info));
        await rm(cache, { recursive: true, force: true }); await rename(staging, cache);
        await log('Saved prepared files in Foreman’s cache.');
      }
      await mkdir(stateRoot, { recursive: true }); await writeFile(state, JSON.stringify({ key, packageKey }));
      await log('This task’s copy is ready.'); await save();
      return { ...info, key, log: logFile, redone };
    };
    const pass = withLock(cacheRoot, async () => {
      if (options.taskId) preparingTasks.set(cacheRoot, options.taskId);
      try { return await work(); }
      finally { preparingTasks.delete(cacheRoot); }
    });
    // A page check may time out while another task holds the cache lock. The
    // queued callback checks the signal before touching its discarded checkout.
    return options.pageCheckState ? Promise.race([pass, aborted(signal, pass).then(() => {
      if (!entered) throw signal.reason;
      return pass;
    })]) : pass;
  };
  try {
    for (;;) {
      const prepared = await prepare();
      if (typeof prepared !== 'string') return prepared;
      if (options.pageCheckState) throw new PreparationError('This demo needs preparation that is unavailable in the local cache.');
      // A preparation command is needed. Drop the cache lock
      // before waiting for a slot, then validate again under the lock on admission.
      options.onSlotWait?.(true);
      try {
        release = await acquireBuildSlot(options.taskId ?? project.id, signal, undefined, {
          shadow: { store, project: project.id, kind: prepared === 'Running project setup' ? 'prepare' : 'install', rank: options.kind === 'try-owner' ? 0 : 3 }, kind: options.kind ?? 'prepare', label: 'preparation for ' + (options.taskId ?? project.name),
          project: options.kind ? undefined : project.id, resource: 'prepare:' + project.id,
          onWait: options.onWait ?? ((reason, _holder, kind) => log(reason, kind)),
        });
      } finally { await options.onSlotWait?.(false); }
    }
  } catch (error: any) {
    if (error instanceof PreparationError && !(error instanceof PodNetworkError) &&
      !staleLocalSpecs.test(error.message) &&
      !/^CocoaPods (?:incompatible ranges|deployment target|CDN outage|lockfile pin|conflict could not be verified)/.test(error.message) &&
      !/^(?:npm|pnpm|yarn|CocoaPods) could not update /.test(error.message) && !error.message.startsWith("This task's ")) {
      const missing = await missingFiles(root, info).catch(() => []);
      if (missing.length) error.message = missing.join('\n') + '\n' + error.message;
    }
    await log(error.message ?? String(error)); await save(error.message ?? String(error)); throw error;
  } finally { release?.(); }
}

async function size(path: string): Promise<number> {
  const stat = await lstat(path).catch(() => undefined);
  if (!stat || stat.isSymbolicLink()) return 0;
  if (!stat.isDirectory()) return stat.size;
  let total = 0;
  for (const entry of await readdir(path)) total += await size(join(path, entry));
  return total;
}
const storageSizes = new WeakMap<ForemanStore, Map<string, { at: number; folder: string; result: Promise<{ bytes: number; build_bytes: number; build_dir: string; copy_bytes: number; copy_path: string }> }>>();
export async function preparationStorage(store: ForemanStore, project: Project) {
  const build_dir = await buildDirectoryPath(store, project);
  let sizes = storageSizes.get(store); if (!sizes) storageSizes.set(store, sizes = new Map());
  const previous = sizes.get(project.id);
  if (previous?.folder === build_dir && Date.now() - previous.at < 30000) return previous.result;
  const copy_path = await buildCopyPath(store, project);
  const result = Promise.all([size(await store.path('cache', 'prepared', project.id)), size(build_dir), size(copy_path)]).then(([bytes, build_bytes, copy_bytes]) => ({ bytes, build_bytes, build_dir, copy_bytes, copy_path }));
  sizes.set(project.id, { at: Date.now(), folder: build_dir, result });
  try { return await result; } catch (error) { sizes.delete(project.id); throw error; }
}
export async function clearPrepared(store: ForemanStore, project: Project) {
  const path = await store.path('cache', 'prepared', project.id);
  await withLock(path, () => rm(path, { recursive: true, force: true }));
  storageSizes.get(store)?.delete(project.id);
}

export function invalidatePreparationStorage(store: ForemanStore, project: Project) { storageSizes.get(store)?.delete(project.id); }
