import { Environment } from './environment.ts';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { appendFile, cp, lstat, mkdir, readdir, realpath, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { atomicWrite, missing, textFile } from '../core/files.ts';
import type { ForemanStore, Gate, Project, Task } from '../core/index.ts';
import { buildCopyPath } from './build-copy.ts';
import { buildProblems } from './build-errors.ts';
import { checkEnvironment, environmentReport, namedFailures, serverFailure } from './busy-port.ts';
import { cannotRun } from './checks.ts';
import { derivedDataRoot } from './cleanup.ts';
import type { Context } from './index.ts';
import { appProject, currentLaunchTree, launchSources } from './launch-check.ts';
import { launchSlot, ownedSimulator, startupShutdown, watchLaunch, type SimulatorRunner } from './launch-simulator.ts';
import { ReferenceError } from './references.ts';
import { option, quote, releaseLaunchBuild, shellWord, unquote } from './release-launch.ts';
import type { shell } from './check-runner.ts';
import { releaseTaskSlotWait } from './task-budget.ts';
import { resolveCommand } from './try-simulator.ts';

type LaunchCommand = { command: string; configuration: string; derivedData: string; reason?: never }
  | { command?: never; configuration?: never; derivedData?: never; reason: string };
export type LaunchShell = (...args: Parameters<typeof shell> extends [unknown, ...infer Rest] ? Rest : never) => Promise<{
  exit: number; output: string; releaseInterrupted: boolean; ms?: number; at?: string; commit?: string; setupFailure?: string; environment?: string;
}>;
type LaunchHost = { store: ForemanStore; simulator: SimulatorRunner; shell: LaunchShell };

export const launchEnabled = (project: Project) => project.release_launch_check === true;

export async function launchGates(project: Project, _task: Task, files: string[]): Promise<Gate[]> {
  if (!launchEnabled(project)) return [];
  if (!launchSources(project, files).length || !project.release_launch_command?.trim() && !await appProject(project, join(project.repo, project.subdir))) return [];
  return [{ key: 'launch', name: 'Release build launches', why: 'This change touches app source.', status: 'pending', detail: '', rounds: 0 }];
}

const explain = (error: unknown) => error instanceof Error ? error.message : String(error);
const unavailable = (reason: string) => `Foreman's check could not run: ${reason}`;
const wordsOf = (command: string) => [...command.matchAll(shellWord)].map(match => unquote(match[1]));
const assignment = /^([A-Za-z_]\w*)=(.*)$/;
const unsafeSetting = /^(?:BASH_ENV|ENV|PATH|SHELLOPTS|ZDOTDIR|DYLD_\w*|XCODE_XCCONFIG_FILE|SDKROOT|PLATFORM_NAME|SUPPORTED_PLATFORMS|CONFIGURATION|(?:CONFIGURATION_|TARGET_|BUILT_PRODUCTS_)?BUILD_DIR|BUILT_PRODUCTS_DIR|DERIVED_DATA_DIR|SYMROOT|OBJROOT|DSTROOT|[A-Z_]*TEMP_DIR)$/;

async function resolvedPath(path: string): Promise<string> {
  try { return await realpath(path); }
  catch (error) {
    if (!missing(error) || dirname(path) === path) throw error;
    if (await lstat(path).catch(problem => { if (!missing(problem)) throw problem; })) throw new Error(`The build output path has an unresolved symbolic link: ${path}`);
    return join(await resolvedPath(dirname(path)), basename(path));
  }
}

export async function launchOutput(command: string, cwd: string, store: ForemanStore, project: Project, saved = false) {
  const output = option(wordsOf(command), 'derivedDataPath');
  if (!output) throw new Error('The release build has no output path.');
  if (output.startsWith('~')) throw new Error('Use an absolute path instead of ~ for the build output.');
  const absolute = output.startsWith(sep), path = absolute ? output : cwd + sep + output;
  const owner = join(homedir(), 'Library/Developer/Xcode/DerivedData');
  const forms = async (dir: string) => {
    const plain = resolve(dir);
    const paths = [plain, await resolvedPath(plain)];
    if (dir !== plain) paths.push(await resolvedPath(dir));
    return paths;
  };
  const actual = await forms(path);
  const inside = (dir: string, root: string) => dir === root || dir.startsWith(root.endsWith(sep) ? root : root + sep);
  const within = (roots: string[]) => actual.some(dir => roots.some(root => inside(dir.toLowerCase(), root.toLowerCase())));
  if (within(await forms(owner))) throw new Error("The build output is inside the owner's Xcode DerivedData. Choose a different output path.");
  if (within(await forms(derivedDataRoot(await store.readSettings())))
    && (saved || path !== await store.path('cache', 'launch-check', project.id, 'DerivedData'))) {
    throw new Error("The build output is inside Foreman's configured DerivedData. Choose a different output path.");
  }
  if (!absolute) {
    const copy = await forms(await buildCopyPath(store, project));
    if (actual.some(dir => !copy.some(root => inside(dir, root)))) throw new Error("The relative build output is outside Foreman's build copy. Choose a path inside the build copy.");
  }
  return path;
}

export async function launchCommand(store: ForemanStore, project: Project): Promise<LaunchCommand> {
  const cwd = join(project.repo, project.subdir);
  try {
    const detected = await releaseLaunchBuild(project, cwd);
    if (!detected.command) return { reason: `Not set up: ${detected.reason} Set a release simulator build command in Project settings, under Release build launch check.` };
    const source = detected.command.trim();
    const command = /^just [\w-]+$/.test(source) ? await resolveCommand(source, cwd) : source;
    if (/[\x00-\x08\x0a-\x1f\x7f]/.test(command) || command.replace(shellWord, '').trim()) throw new Error('Use a single xcodebuild command with literal arguments.');
    const args = wordsOf(command), env: string[] = [];
    let flagSigning = false;
    function setting(arg: string, leading: boolean) {
      const entry = arg.match(assignment);
      if (!entry) return false;
      const [, key, value] = entry;
      if (unsafeSetting.test(key) || key === 'CODE_SIGNING_ALLOWED' && value !== 'NO' || /^(?:CODE_SIGN_IDENTITY|DEVELOPMENT_TEAM|PROVISIONING_PROFILE\w*)$/.test(key) && value) {
        throw new Error(`The release simulator build cannot set ${key} to that value.`);
      }
      if (key === 'CODE_SIGNING_ALLOWED' && !leading) flagSigning = true;
      return true;
    }
    while (args.length && setting(args[0], true)) {
      const [word] = args.splice(0, 1), equals = word.indexOf('=');
      env.push(word.slice(0, equals + 1) + quote(word.slice(equals + 1)));
    }
    const program = args.shift();
    if (!program || basename(program) !== 'xcodebuild') throw new Error('Use a single xcodebuild command.');
    const seen = new Set<string>();
    let build = false;
    for (let index = 0; index < args.length; index++) {
      const arg = args[index];
      if (/\b(?:devicectl|ios-deploy)\b/.test(arg) || arg === '-allowProvisioningUpdates') throw new Error('Use an unsigned simulator build without device or provisioning options.');
      if (arg === 'build' && !build) { build = true; continue; }
      if (setting(arg, false) || /^-(?:quiet|verbose|parallelizeTargets|disableAutomaticPackageResolution)$/.test(arg)) continue;
      const flag = arg.match(/^--?(workspace|project|scheme|configuration|sdk|destination|derivedDataPath|arch|jobs)(?:=|$)/)?.[1];
      if (!flag || seen.has(flag) || !option(args.slice(index), flag)) throw new Error(`This release build option or action is unsupported or repeated: ${arg}`);
      seen.add(flag);
      if (!arg.includes('=')) index++;
    }
    const configuration = option(args, 'configuration'), sdk = option(args, 'sdk'), destination = option(args, 'destination');
    if (!configuration || !/^Release[\w.-]*$/.test(configuration)) throw new Error('Use a Release configuration such as Release or ReleaseLocal.');
    const qualifies = destination && /^(?:generic\/)?platform=iOS Simulator(?:,|$)/i.test(destination) && !/,\s*platform\s*=|\bid\s*=/i.test(destination);
    if (sdk && !/^iphonesimulator[\d.]*$/i.test(sdk) || destination && !qualifies || !sdk && !destination) {
      throw new Error('Choose the iOS Simulator SDK or a simulator destination without a device ID.');
    }
    if (!flagSigning) args.push('CODE_SIGNING_ALLOWED=NO');
    const binary = program.includes('/') ? resolve(cwd, program) : program;
    const saved = seen.has('derivedDataPath');
    const output = saved ? [] : ['-derivedDataPath', quote(await store.path('cache', 'launch-check', project.id, 'DerivedData'), true)];
    const safeArgs = args.map(arg => quote(arg));
    const checked = [...env, quote(binary), ...output, ...safeArgs].join(' ');
    return { command: checked, configuration, derivedData: await launchOutput(checked, join(await buildCopyPath(store, project), project.subdir), store, project, saved) };
  } catch (error) { return { reason: unavailable(explain(error)) }; }
}

type Outcome = { status: 'passed' | 'skipped'; detail: string; failure?: never } | { status: 'failed'; detail: string; failure: string };
const passed = (detail: string): Outcome => ({ status: 'passed', detail });
const skipped = (detail: string): Outcome => ({ status: 'skipped', detail });
const reused = () => passed('This tree already launched; reused.');

async function savedApp(folder: string, tree: string) {
  const record = JSON.parse(await textFile(join(folder, 'built.json'), '{}'));
  if (record.tree !== tree || typeof record.app !== 'string' || basename(record.app) !== record.app || !record.app.endsWith('.app')) return;
  const app = join(folder, record.app);
  if ((await lstat(app).catch(error => { if (!missing(error)) throw error; }))?.isDirectory()) return app;
}

const appReservations = new Map<string, number>();

export function reserveApp(folder: string) {
  appReservations.set(folder, (appReservations.get(folder) ?? 0) + 1);
  return () => {
    const count = appReservations.get(folder)! - 1;
    if (count) appReservations.set(folder, count);
    else appReservations.delete(folder);
  };
}

export async function pruneApps(apps: string) {
  const entries = await readdir(apps, { withFileTypes: true }).catch(error => { if (missing(error)) return []; throw error; });
  const cached = await Promise.all(entries.filter(entry => entry.isDirectory() && /^[a-f\d]{40,64}(?:-[a-f\d]{12})?$/.test(entry.name)).map(async entry => {
    const folder = join(apps, entry.name);
    const record = await lstat(join(folder, 'built.json')).catch(error => { if (!missing(error)) throw error; });
    return { folder, at: record?.mtimeMs };
  }));
  let kept = 0;
  for (const entry of cached.filter(entry => entry.at !== undefined).sort((a, b) => b.at! - a.at!)) {
    if (appReservations.has(entry.folder) || kept++ < 4) continue;
    await rm(entry.folder, { recursive: true, force: true });
  }
}

export function redact(text: string) {
  return text.replace(/(\w+:\/\/)[^\s/'"]+@/g, '$1[redacted]@')
    .replace(/(https?:\/\/[^\s?'"]+)\?[^\s'"]+/gi, '$1?[redacted]')
    .replace(/(using an API key)\b[^\n]*/gi, '$1 [redacted]')
    .replace(/\bsk-[\w-]+/g, '[redacted]')
    .replace(/\b(Bearer|Basic)[ \t]+[\w.+/=-]+/gi, '$1 [redacted]')
    .replace(/(\b(?:token|secret|password|api[ _-]?key|auth)["']?[ \t]*[:=][ \t]*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)/gi, '$1[redacted]');
}

export async function runLaunchGate(host: LaunchHost, ctx: Context, project: Project, task: Task, cwd: string, log: string, selected: LaunchCommand, watchMs?: number): Promise<Outcome> {
  const { command, configuration, reason } = selected;
  if (command === undefined) return skipped(reason);
  const { store, simulator } = host;
  const { signal } = ctx.controller;
  let decided: Outcome | undefined;
  let releaseApp: (() => void) | undefined;
  try {
    await startupShutdown(store, simulator);
    signal.throwIfAborted();
    const tree = await currentLaunchTree(task, signal);
    if (!tree || !/^[a-f\d]{40,64}$/.test(tree)) throw new Error('Foreman could not identify the task tree.');
    const key = `${tree}-${createHash('sha256').update(command).digest('hex').slice(0, 12)}`;
    const passedFile = await store.path('cache', 'launch-check', project.id, 'passed.json');
    const passingBuilds = async (): Promise<string[]> => JSON.parse(await textFile(passedFile, '[]'));
    if ((await passingBuilds()).includes(key)) return reused();
    const apps = await store.path('cache', 'launch-check', project.id, 'apps');
    const folder = await store.path('cache', 'launch-check', project.id, 'apps', key);
    releaseApp = reserveApp(folder);
    const ensureApp = async (): Promise<Outcome | undefined> => {
      if (await savedApp(folder, tree)) return;
      const result = await host.shell(ctx, command, cwd, log, 'task-check', undefined, false, undefined, false, false, async (buildCwd, builtTree) => {
        if (tree !== builtTree) throw new Error('The task tree changed before Foreman built it.');
        const output = await launchOutput(command, buildCwd, store, project);
        const products = `${output}/Build/Products/${configuration}-iphonesimulator`;
        const candidates = (await readdir(products, { withFileTypes: true }).catch(error => { if (missing(error)) return []; throw error; }))
          .filter(entry => entry.isDirectory() && entry.name.endsWith('.app'));
        if (candidates.length !== 1) throw new Error(`Expected one simulator app in ${products}, but found ${candidates.length}.`);
        if (await savedApp(folder, tree)) return;
        const { name } = candidates[0];
        await mkdir(folder, { recursive: true });
        try {
          await cp(join(await realpath(products), name), join(folder, name), { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
          await atomicWrite(join(folder, 'built.json'), JSON.stringify({ tree, app: name }));
        } catch (error) { await rm(folder, { recursive: true, force: true }); throw error; }
      });
      if (result.setupFailure) return skipped(unavailable(result.setupFailure));
      if (result.exit) {
        const startup = serverFailure(result.output);
        if (startup) {
          const { message } = await checkEnvironment(store, startup);
          const detail = environmentReport(message, namedFailures(result.output, [cwd]));
          return { status: 'failed', detail, failure: detail };
        }
        const { errors, diagnoses } = buildProblems(result.output, command);
        const machine = diagnoses.find(cause => !['unknown', 'signing'].includes(cause.id));
        const detail = errors[0] || `The release simulator build exited with status ${result.exit}.`;
        if (machine || cannotRun(result.output) || /timed out|unable to find a destination matching|requires Xcode, but active developer directory/i.test(result.output)) return skipped(unavailable(machine?.meaning ?? detail));
        return { status: 'failed', detail, failure: errors.join('\n') || detail };
      }
    };

    let release: Awaited<ReturnType<typeof launchSlot>> | undefined;
    let id: string | undefined;
    try {
      let app: string | undefined, builds: string[];
      for (let attempt = 0; ; attempt++) {
        const buildProblem = await ensureApp();
        if (buildProblem) return buildProblem;
        ctx.building ??= Date.now();
        release = await launchSlot(store, signal, ctx.id, project.id);
        releaseTaskSlotWait(ctx);
        signal.throwIfAborted();
        builds = await passingBuilds();
        if (builds.includes(key)) {
          decided = reused();
          return decided;
        }
        app = await savedApp(folder, tree);
        if (app) break;
        if (attempt) throw new Error('The saved simulator app is missing.');
        const emptySlot = release;
        release = undefined;
        await emptySlot();
      }
      id = await ownedSimulator(store, simulator, signal);
      await simulator.shutdown(id, signal);
      await simulator.erase(id, signal);
      await simulator.boot(id, signal);
      await simulator.install(id, app, signal);
      const outcome = await watchLaunch(simulator, id, await simulator.bundleId(app, signal), signal, watchMs);
      signal.throwIfAborted();
      if (outcome) {
        const logs = await simulator.logTail(id, outcome.pids, outcome.since, 80, signal)
          .then(tail => `Last simulator log lines:\n${tail}`, error => `Log lines unavailable: ${explain(error).split('\n', 1)[0]}`);
        signal.throwIfAborted();
        const detail = redact(outcome.detail), failure = `${detail}\n\n${redact(logs)}`;
        decided = { status: 'failed', detail, failure };
        await mkdir(dirname(log), { recursive: true });
        await appendFile(log, `\n${failure}\n`);
        return decided;
      }
      await simulator.shutdown(id);
      id = undefined;
      await atomicWrite(passedFile, JSON.stringify([...builds.slice(-19), key]));
      decided = passed('The app stayed open for 20 seconds.');
      return decided;
    } finally {
      try { if (id) await simulator.shutdown(id); }
      finally {
        try { if (release) await pruneApps(apps); }
        finally { await release?.(); }
      }
    }
  } catch (error) {
    signal.throwIfAborted();
    if (decided) return decided;
    if (error instanceof ReferenceError || error instanceof Environment) throw error;
    return skipped(unavailable(explain(error)));
  } finally {
    releaseApp?.();
    releaseTaskSlotWait(ctx);
  }
}
