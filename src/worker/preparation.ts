import { prunePrepared } from './cleanup.ts';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile, readdir, lstat, realpath, rm, rename, chmod, utimes } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { ForemanError, withLock } from '../core/index.ts';
import type { ForemanStore, Project } from '../core/index.ts';
import { buildCopyPath } from './build-copy.ts';
import { git, workdir } from './git.ts';
import { runProcess, subscriptionEnvironment } from './runner.ts';

export interface PreparationInfo { packages: string[]; pods: string[]; generated: string[]; key?: string; log?: string; redone?: string[] }
export class PreparationError extends ForemanError {
  constructor(message: string) { super(message, 409, 'PREPARATION_REQUIRED'); }
}
const exists = (path: string) => lstat(path).then(() => true, () => false);
const ignored = new Set(['.git', '.foreman', 'node_modules', 'Pods', 'build', 'DerivedData', 'dist', 'coverage']);
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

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
  let reactNative = false;
  async function visit(folder: string, depth = 0) {
    const dir = join(root, folder);
    const entries = await readdir(dir, { withFileTypes: true });
    const names = new Set(entries.map(entry => entry.name));
    if (names.has('package-lock.json') || names.has('npm-shrinkwrap.json') || names.has('yarn.lock') || names.has('pnpm-lock.yaml')) packages.push(folder || '.');
    if (names.has('package.json')) {
      const manifest = await inside(root, join(folder, 'package.json'));
      try {
        const pkg = JSON.parse(await readFile(manifest, 'utf8'));
        if (pkg.dependencies?.['react-native'] || pkg.devDependencies?.['react-native'] || pkg.codegenConfig) reactNative = true;
      } catch { /* The install command reports malformed manifests. */ }
    }
    if (names.has('Podfile') && names.has('Podfile.lock')) pods.push(folder || '.');
    if (depth < 6) for (const entry of entries) if (entry.isDirectory() && !entry.name.startsWith('.') && !ignored.has(entry.name)) await visit(join(folder, entry.name), depth + 1);
  }
  await visit('');
  const config = project.prepare;
  const packageFolders = config?.packages ?? packages;
  const podFolders = config?.pods ?? pods;
  if (config?.generated) generated.push(...config.generated);
  else for (const folder of podFolders) if (reactNative || await exists(join(root, folder, 'build/generated')) || await exists(join(project.repo, project.subdir, folder, 'build/generated'))) generated.push(join(folder === '.' ? '' : folder, 'build/generated'));
  for (const path of [...packageFolders, ...podFolders, ...generated]) await inside(root, path);
  return { packages: [...new Set(packageFolders)].sort(), pods: [...new Set(podFolders)].sort(), generated: [...new Set(generated)].sort() };
}

async function keyFor(project: Project, root: string, info: PreparationInfo) {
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

export async function buildDirectoryPath(store: ForemanStore, project: Project): Promise<string> {
  const cache = await store.path('cache', 'builds', project.id);
  return project.prepare?.build_dir ? inside(cache, project.prepare.build_dir) : cache;
}

export async function buildDirectory(store: ForemanStore, project: Project): Promise<string> {
  const dir = await buildDirectoryPath(store, project);
  await mkdir(dir, { recursive: true });
  return dir;
}

async function copy(source: string, destination: string, signal: AbortSignal) {
  await mkdir(dirname(destination), { recursive: true });
  const result = process.platform === 'darwin' ? await runProcess('/bin/cp', ['-c', '-R', source, destination], { cwd: dirname(destination), signal }) : undefined;
  if (result?.exit === 0) return;
  await rm(destination, { recursive: true, force: true });
  const fallback = await runProcess('/bin/cp', ['-R', source, destination], { cwd: dirname(destination), signal });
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

/** One preparation pass per copy/key; validation and at most one repair on every subsequent use. */
export async function prepareCopy(store: ForemanStore, project: Project, tree: string, options: {
  signal?: AbortSignal; taskId?: string; acceptPodfileLock?: boolean; podfileLocks?: string[]; force?: 'dependencies' | 'pods' | 'all'; log?: (text: string) => Promise<void>;
} = {}): Promise<PreparationInfo> {
  const redone: string[] = [];
  const signal = options.signal ?? new AbortController().signal;
  const actual = await realpath(tree), owner = await realpath(project.repo);
  const ownerRelative = relative(owner, actual);
  if (!ownerRelative || ownerRelative !== '..' && !ownerRelative.startsWith('..' + sep) && !ownerRelative.startsWith(sep)) throw new PreparationError('Foreman prepares task copies only, never your own checkout.');
  const root = await workdir(actual, project.subdir), info = await inspectPreparation(project, actual);
  const force = options.force ?? (options.acceptPodfileLock ? 'pods' : undefined);
  let key = await keyFor(project, root, info);
  const cacheRoot = await store.path('cache', 'prepared', project.id);
  const packageHash = createHash('sha256').update(JSON.stringify([project.subdir, project.setup, project.prepare?.install_command, info.packages]));
  for (const folder of info.packages) for (const name of ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml']) {
    try { packageHash.update(join(folder, name)).update(await readFile(await inside(root, join(folder, name)))); } catch (error: any) { if (error.code !== 'ENOENT') throw error; }
  }
  const packageKey = packageHash.digest('hex');
  let cache = join(cacheRoot, key);
  const stateRoot = await store.path('cache', 'copies', project.id);
  const state = join(stateRoot, createHash('sha256').update(actual).digest('hex') + '.json');
  const logFile = options.taskId ? join(dirname(await store.taskFile(options.taskId)), 'preparation.log') : join(stateRoot, createHash('sha256').update(actual).digest('hex') + '.log');
  const artifacts = [...info.packages.map(folder => join(folder, 'node_modules')), ...info.pods.map(folder => join(folder, 'Pods')), ...info.generated];
  for (const path of artifacts) {
    if (resolve(root, path) === root || path.split(sep).some(part => part === '.git' || /^\.env(?:\.|$)/.test(part) || part === 'secrets.json')) throw new PreparationError('Prepared output must be an ignored folder inside this copy, never project files.');
    if (await git(root, ['ls-files', '-z', '--', path], signal)) throw new PreparationError(`Cannot replace ${path}: it contains tracked project files.`);
    try { await git(root, ['check-ignore', '--quiet', '--', path.replace(/\/$/, '') + '/'], signal); }
    catch { throw new PreparationError(`Add ${path}/ to this project's ignore rules before Foreman prepares it.`); }
  }
  await mkdir(dirname(logFile), { recursive: true });
  const log = async (text: string) => { await appendFile(logFile, text + '\n'); if (options.taskId) await store.activity(options.taskId, text, true); await options.log?.(text); };
  const save = async (error?: string) => { if (options.taskId) await store.updateTask(options.taskId, task => ({ ...task, preparation: { log: logFile, key, ...(error ? { error } : {}) } })); };
  const shell = async (command: string, cwd: string) => {
    await log(`$ cd ${quote(cwd)} && ${command}`);
    let outputWrites = Promise.resolve();
    const output = (text: string) => { outputWrites = outputWrites.then(() => appendFile(logFile, text)); };
    const result = await runProcess('/bin/sh', ['-c', command], { cwd, signal, stdout: output, stderr: output, env: { ...subscriptionEnvironment(), CI: '1', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/false', SSH_ASKPASS: '/usr/bin/false' } });
    await outputWrites;
    if (signal.aborted) throw signal.reason;
    if (result.exit) throw new PreparationError(result.output.trim() || `Preparation exited with status ${result.exit}.`);
  };
  try {
    return await withLock(cacheRoot, async () => {
      await mkdir(cacheRoot, { recursive: true });
      await prunePrepared(store, project.id, key);
      let previous: any; try { previous = JSON.parse(await readFile(state, 'utf8')); } catch {}
      if (!force && previous?.key === key && !(await missingFiles(root, info)).length) {
        if (await exists(cache)) await utimes(cache, new Date(), new Date());
        return { ...info, key, log: logFile, redone };
      }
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
          await copy(join(cache, 'files', path), await inside(root, path), signal);
        }
        await utimes(cache, new Date(), new Date());
        redone.push('cached packages');
        await log('Used prepared files from Foreman’s cache.');
      }
      const needs = await missingFiles(root, info);
      if ((!ready && previous?.key !== key) || !artifacts.length && previous?.key !== key || force || needs.length) {
        if (needs.length) await log(needs.join('\n') + '\nForeman is repairing this copy once.');
        let reinstalled = false;
        if (project.setup && (!ready && !retainPackages && previous?.key !== key || !artifacts.length && previous?.key !== key || force === 'all')) { redone.push('setup'); await shell(project.setup, root); reinstalled = true; }
        for (const folder of info.packages) if (!await exists(await inside(root, join(folder, 'node_modules'))) || previous?.key !== key && !ready && !retainPackages || force === 'dependencies' || force === 'all') {
          const command = project.prepare?.install_command ?? (await exists(join(root, folder, 'pnpm-lock.yaml')) ? 'pnpm install --frozen-lockfile' : await exists(join(root, folder, 'yarn.lock')) ? 'yarn install --frozen-lockfile' : 'npm ci');
          // Setup often already installed the root. Do not run it a second time.
          if (!force && (project.setup || materialized.has(join(folder, 'node_modules'))) && await exists(await inside(root, join(folder, 'node_modules'))) && previous?.key !== key) continue;
          redone.push(`packages in ${folder}`);
          await log(`Installing dependencies in ${folder}.`);
          await shell(command.replaceAll('{folder}', quote(folder)), await inside(root, folder)); reinstalled = true;
        }
        const restored: string[] = [];
        const accepted = new Map<string, Buffer>();
        try {
          for (const folder of info.pods) {
            const podInfo = { packages: [], pods: [folder], generated: info.generated.filter(path => path.startsWith(folder === '.' ? '' : folder + '/')) };
            // A fresh dependency install drops the files pod install wrote into packages, so pods must be installed again after it.
            if (!reinstalled && !['pods', 'all'].includes(force ?? '') && !(await missingFiles(root, podInfo)).length) continue;
            const podRoot = await inside(root, folder);
            const tracked = (await git(podRoot, ['ls-files', '-z', '--', '.'], signal)).split('\0').filter(file => /(?:^|\/)(?:Podfile(?:\.lock)?|project\.pbxproj|contents\.xcworkspacedata|[^/]+\.xcconfig)$/.test(file));
            const snapshots = new Map<string, { bytes: Buffer; mode: number }>();
            for (const file of tracked) {
              const path = await inside(podRoot, file);
              const stat = await lstat(path).catch(() => undefined);
              if (stat?.isFile()) snapshots.set(file, { bytes: await readFile(path), mode: stat.mode });
            }
            redone.push(`pods in ${folder}`);
            await log(`Installing CocoaPods in ${folder}.`);
            let installed = false;
            try { await shell(project.prepare?.pod_command ?? 'pod install', podRoot); installed = true; }
            finally {
              for (const [file, snapshot] of snapshots) {
                const path = join(podRoot, file), stat = await lstat(path).catch(() => undefined);
                const rewritten = stat?.isFile() ? await readFile(path) : undefined;
                if (rewritten && snapshot.bytes.equals(rewritten)) continue;
                if (installed && (options.acceptPodfileLock || options.podfileLocks?.includes(join(folder, file))) && file === 'Podfile.lock' && rewritten) {
                  const path = join(folder, file);
                  accepted.set(path, snapshot.bytes);
                  await log(`Kept Podfile.lock rewritten by CocoaPods: ${path}.`);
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
                await git(podRoot, ['checkout', '--', file], signal);
                await writeFile(path, snapshot.bytes); await chmod(path, snapshot.mode);
                const restoredPath = join(folder, file);
                restored.push(restoredPath);
                await log(`Restored tracked file rewritten by CocoaPods: ${restoredPath}.`);
              }
            }
          }
          if (accepted.size) {
            const mismatches = await missingFiles(root, { packages: [], pods: [...accepted.keys()].map(path => dirname(path)), generated: [] });
            if (mismatches.length) throw new PreparationError(mismatches.join('\n'));
            const authorization = options.acceptPodfileLock ? "at the owner's request" : 'as the approved plan allows';
            await git(root, ['--literal-pathspecs', 'commit', '--only', '-m', 'Accept CocoaPods Podfile.lock rewritten by pod install', '-m', `Foreman kept the lockfile pod install wrote during preparation, ${authorization}.`, '--', ...accepted.keys()], signal);
          }
        } catch (error) {
          for (const [path, bytes] of accepted) await writeFile(await inside(root, path), bytes);
          throw error;
        }
        if (accepted.size) {
          await log(`Committed ${[...accepted.keys()].join(', ')} to this task's branch.`);
          key = await keyFor(project, root, info);
          cache = join(cacheRoot, key);
        }
        const remaining = await missingFiles(root, info);
        if (remaining.length) {
          if (restored.length) {
            remaining.push(`CocoaPods changed tracked files in this task's copy: ${restored.join(', ')}. Foreman put them back, because changing tracked files is outside preparation.`);
            for (const lockfile of restored.filter(path => basename(path) === 'Podfile.lock')) {
              remaining.push(`This task's ${lockfile} does not match its dependencies, so CocoaPods cannot match it. The task needs a code change that updates and commits ${lockfile} (use Request changes). Reinstalling CocoaPods alone will not fix it.`);
            }
          }
          remaining.push('Foreman tried to repair this copy once. Check the preparation log.');
          throw new PreparationError(remaining.join('\n'));
        }
      }
      const remaining = await missingFiles(root, info);
      if (remaining.length) throw new PreparationError(remaining.join('\n'));
      if (!ready) {
        const staging = join(cacheRoot, `${key}.tmp`);
        await rm(staging, { recursive: true, force: true }); await mkdir(staging, { recursive: true });
        for (const path of artifacts) await copy(await inside(root, path), join(staging, 'files', path), signal);
        await writeFile(join(staging, 'ready.json'), JSON.stringify(info));
        await rm(cache, { recursive: true, force: true }); await rename(staging, cache);
        await log('Saved prepared files in Foreman’s cache.');
      }
      await mkdir(stateRoot, { recursive: true }); await writeFile(state, JSON.stringify({ key, packageKey }));
      await log('This task’s copy is ready.'); await save();
      return { ...info, key, log: logFile, redone };
    });
  } catch (error: any) {
    if (error instanceof PreparationError && !error.message.startsWith("This task's ")) {
      const missing = await missingFiles(root, info).catch(() => []);
      if (missing.length) error.message = missing.join('\n') + '\n' + error.message;
    }
    await log(error.message ?? String(error)); await save(error.message ?? String(error)); throw error;
  }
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
