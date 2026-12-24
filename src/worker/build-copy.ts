import { createHash } from 'node:crypto';
import { mkdtemp, rm, readFile, readlink, lstat, mkdir, readdir, realpath } from 'node:fs/promises';
import { join, resolve, dirname, relative, sep, basename, matchesGlob } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { atomicWrite, withLock } from '../core/index.ts';
import type { ForemanStore, Project, Task } from '../core/index.ts';
import { looksSecret } from '../core/secrets.ts';
import { shareFiles } from '../core/shared.ts';
import { changedFilesFrom, GIT_PINS, git, workdir } from './git.ts';
import { jobScope } from './job-needs.ts';
import { runProcess, subscriptionEnvironment } from './runner.ts';

export const nativeDefaults = ['ios/', 'android/', 'Podfile*', 'modules/', 'native/', 'app.json', 'app.config.*', 'eas.json', 'package.json', 'package-lock.json', 'patches/', 'plugins/', '*.entitlements', 'Info.plist'];
export const dependencySections = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies', 'overrides', 'resolutions'];
export const nativeMatch = (file: string, pattern: string) => pattern.endsWith('/') ? file.startsWith(pattern) || file.includes('/' + pattern) : matchesGlob(file, pattern) || matchesGlob(basename(file), pattern) || file.includes(pattern);
const nativeLocks = ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb', 'Podfile.lock', 'Package.resolved'];
export const buildGatePatterns = [...nativeDefaults, ...nativeLocks, '*.xcworkspace/', '*.xcodeproj/', '*.swift', '*.m', '*.mm', '*.h', '*.c', '*.cpp', '*.xib', '*.storyboard', '*.xcconfig', '*.plist', '*.xcassets/'];
export const isNative = (file: string, patterns?: string[]) => (patterns ?? nativeDefaults).some(pattern => pattern.includes('*.') && pattern.endsWith('/') ? file.split('/').slice(0, -1).some(part => matchesGlob(part, pattern.slice(0, -1))) : nativeMatch(file, pattern));
export async function nativeChange(project: Project, task: Task, cwd: string, patterns: string[] | undefined, signal: AbortSignal, gateFiles?: string[], committed?: string) {
  const files = gateFiles ? [...gateFiles] : await changedFilesFrom(task, task.base!, project.subdir, signal);
  if (!committed) files.push(...(await git(cwd, ['ls-files', '--others', '--exclude-standard', '-z'], signal)).split('\0').filter(Boolean));
  for (const file of files) {
    if (file.startsWith('../') || !isNative(file, patterns) && !(committed && nativeLocks.includes(basename(file)))) continue;
    if (basename(file) === 'package.json' && !patterns) {
      try {
        const before = JSON.parse(await git(task.worktree!, ['show', `${task.base}:${join(project.subdir || '.', file)}`], signal));
        const after = JSON.parse(committed
          ? await git(task.worktree!, ['show', `${committed}:${join(project.subdir || '.', file)}`], signal)
          : await readFile(join(cwd, file), 'utf8'));
        if (dependencySections.every(key => JSON.stringify(before[key]) === JSON.stringify(after[key]))) continue;
      } catch { signal.throwIfAborted(); /* Added, deleted or invalid manifests require a build. */ }
    }
    return file;
  }
}
export async function buildCopyPath(store: ForemanStore, project: Project) {
  return join(resolve((await store.readSettings()).worker?.worktree_root ?? join(homedir(), 'Development/foreman-worktrees')), project.id, '_build');
}
export async function taskTree(root: string, signal: AbortSignal) {
  const temporary = await mkdtemp(join(tmpdir(), 'foreman-tree-'));
  const run = async (args: string[]) => {
    const result = await runProcess('git', [...GIT_PINS, ...args], { cwd: root, signal, env: { ...subscriptionEnvironment(), GIT_INDEX_FILE: join(temporary, 'index') } });
    if (result.exit) throw new Error('Could not snapshot the task tree: ' + result.output);
    return result.output.trim();
  };
  try {
    const commit = await run(['rev-parse', 'HEAD']);
    await run(['read-tree', commit]); await run(['add', '-A']);
    return { commit, tree: await run(['write-tree']) };
  } finally { await rm(temporary, { recursive: true, force: true }); }
}
export async function verifyBuildCopy(project: Project, copy: string, signal: AbortSignal) {
  const owner = await realpath(project.repo), actual = await realpath(copy);
  const rel = relative(owner, actual);
  const entries = (await git(project.repo, ['worktree', 'list', '--porcelain'], signal)).split('\n\n');
  if (!rel || !rel.startsWith('..' + sep) && rel !== '..' || (await lstat(copy)).isSymbolicLink() || !entries.some(entry => entry.split('\n').includes(`worktree ${actual}`) && entry.split('\n').includes('detached'))) throw new Error(`Foreman's build copy at ${copy} is not its own detached copy`);
}
export async function syncBuildCopy(store: ForemanStore, project: Project, task: Task, signal: AbortSignal, log?: (text: string) => Promise<void>) {
  const source = await taskTree(task.worktree!, signal), copy = await buildCopyPath(store, project);
  const owner = await realpath(project.repo);
  let ancestor = dirname(copy);
  while (!await lstat(ancestor).catch(() => undefined)) ancestor = dirname(ancestor);
  const destination = resolve(await realpath(ancestor), relative(ancestor, copy));
  const ownerRelative = relative(owner, destination);
  if (!ownerRelative || ownerRelative !== '..' && !ownerRelative.startsWith('..' + sep)) throw new Error('Foreman builds in its own copy, never inside your checkout.');
  const created = !await lstat(copy).catch(() => undefined);
  if (created) { await mkdir(dirname(copy), { recursive: true }); await jobScope.run({ store, project: project.id, kind: 'prepare' }, () => git(project.repo, ['worktree', 'add', '--detach', copy, source.commit], signal)); }
  await verifyBuildCopy(project, copy, signal);
  await git(copy, ['checkout', '--detach', '-f', source.commit], signal);
  await git(copy, ['clean', '-fd'], signal);
  await git(copy, ['read-tree', '--reset', '-u', source.tree], signal);
  await git(copy, ['reset', '-q'], signal);
  await shareFiles(project, copy, log, false, store);
  await verifyBuildTree(copy, source, signal);
  return { copy, created, ...source };
}
export async function verifyBuildTree(copy: string, source: { commit: string; tree: string }, signal: AbortSignal) {
  const actual = await taskTree(copy, signal);
  if (actual.commit !== source.commit || actual.tree !== source.tree) {
    const paths = await git(copy, ['diff', '--name-only', source.tree, actual.tree], signal);
    throw new Error(`Foreman could not make its build copy match this task (${paths.trim()}). Nothing was built.`);
  }
}
export interface NativeFingerprint { simulatorIdentity?: string; hash: string; files: Record<string, string>; xcode: string; command: string }
export async function nativeFingerprint(project: Project, target: NonNullable<Project['try']>[number], tree: string, signal: AbortSignal): Promise<NativeFingerprint> {
  const root = await workdir(tree, project.subdir), files: Record<string, string> = {};
  const names = [...new Set((await git(root, ['ls-files', '-co', '--exclude-standard', '-z'], signal)).split('\0').filter(Boolean))].sort();
  for (const name of names) {
    if (looksSecret(name) || !isNative(name, target.native) && !nativeLocks.includes(basename(name))) continue;
    const path = join(root, name), stat = await lstat(path).catch(() => undefined);
    if (!stat || stat.isDirectory()) continue;
    let content: string | Buffer = stat.isSymbolicLink() ? await readlink(path) : await readFile(path);
    if (basename(name) === 'package.json' && !target.native && !stat.isSymbolicLink()) {
      try { const pkg = JSON.parse(String(content)); content = JSON.stringify(dependencySections.map(key => pkg[key])); } catch {}
    }
    files[name] = createHash('sha256').update(content).digest('hex');
  }
  let xcode = '';
  if (/xcodebuild/.test(target.full)) {
    try { const result = await runProcess('/usr/bin/xcrun', ['xcodebuild', '-version'], { cwd: root, signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) }); if (!result.exit) xcode = result.output.trim(); } catch { if (signal.aborted) throw signal.reason; }
  }
  return { files, xcode, command: target.full, hash: createHash('sha256').update(JSON.stringify([files, target.full, xcode])).digest('hex') };
}
export const fingerprintDifferences = (a: NativeFingerprint, b: NativeFingerprint) => [...new Set([...Object.keys(a.files), ...Object.keys(b.files)])].filter(path => a.files[path] !== b.files[path]).concat(a.xcode !== b.xcode ? ['Xcode version'] : [], a.command !== b.command ? ['build command'] : []);
export async function nativeBuilds(store: ForemanStore, project: Project): Promise<Record<string, NativeFingerprint & { at: string; ms: number; clean: boolean }>> {
  try { return JSON.parse(await readFile(await store.path('projects', project.id, 'native-builds.json'), 'utf8')); } catch (error: any) { if (error.code === 'ENOENT') return {}; throw error; }
}
export async function saveBuild(store: ForemanStore, project: Project, target: string, ms: number, clean: boolean, fingerprint?: NativeFingerprint) {
  const last = { ms, clean, target, at: new Date().toISOString() };
  if (fingerprint) await atomicWrite(await store.path('projects', project.id, 'native-builds.json'), JSON.stringify({ ...await nativeBuilds(store, project), [target]: { ...fingerprint, ...last } }));
  await atomicWrite(await store.path('projects', project.id, 'build-speed.json'), JSON.stringify(last));
}
export async function buildSpeed(store: ForemanStore, project: Project) {
  const copy = await buildCopyPath(store, project), folder = join(await store.path('cache', 'builds', project.id), project.prepare?.build_dir ?? '');
  const present = Boolean(await lstat(copy).catch(() => undefined)), populated = (await readdir(folder).catch(() => [])).length > 0;
  let last; try { last = JSON.parse(await readFile(await store.path('projects', project.id, 'build-speed.json'), 'utf8')); } catch {}
  return { last, next: { clean: !present || !populated, why: !present ? 'nothing built yet' : !populated ? 'the build folder was cleared or has no build products' : 'the build copy and its build folder are kept; an Xcode upgrade may require a clean build' } };
}

interface BuildTime { ms: number; clean: boolean; commit: string | null; at: string; outcome: 'ok' | 'failed' | 'stopped' }

async function readBuildTimes(path: string): Promise<Record<string, BuildTime[]>> {
  try { return JSON.parse(await readFile(path, 'utf8')); } catch (error: any) { if (error.code === 'ENOENT') return {}; throw error; }
}

export async function recordBuildTime(store: ForemanStore, project: Project, target: string, entry: Omit<BuildTime, 'at'>) {
  const path = await store.path('projects', project.id, 'build-times.json');
  await withLock(path, async () => {
    const times = await readBuildTimes(path);
    const previous = Object.hasOwn(times, target) ? times[target] : [];
    const recent = [...previous.slice(-19), { ...entry, at: new Date().toISOString() }];
    await atomicWrite(path, JSON.stringify({ ...times, [target]: recent }));
  });
}

export async function buildTimes(store: ForemanStore, project: Project) {
  const times = await readBuildTimes(await store.path('projects', project.id, 'build-times.json'));
  return Object.fromEntries(Object.entries(times).map(([target, entries]) => {
    const ok = entries.filter(entry => entry.outcome === 'ok');
    return [target, { last: ok.at(-1), clean: ok.findLast(entry => entry.clean), incremental: ok.findLast(entry => !entry.clean) }];
  }));
}
