import { Environment, environmentFailure, noteEnvironment, preflight } from './environment.ts';
import { cacheRetryTracker, xcodeCacheRun } from './xcode-cache.ts';
import { detectBuildGate, setupSource } from '../core/repositories.ts';
import { registerCleanupStop, removeCopy, temporaryCopy } from './cleanup.ts';
import { stripVTControlCharacters } from 'node:util';
import { dirname, join } from 'node:path';
import { mkdir, writeFile, appendFile, lstat } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { finished } from 'node:stream/promises';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { ForemanError } from '../core/index.ts';
import { missing } from '../core/files.ts';
import type { ForemanStore, Task, Action, Project } from '../core/index.ts';
import type { TryTarget } from '../core/types.ts';
import { noBuildFailure } from '../core/web-try.ts';
import { simulatorTarget, simulatorStatus, simulatorNativeHistory, missingNativeModule, expoCommand, confirmTaskBundle, bundleServed, bundleWaitMs, reserveSimulatorTry } from './try-simulator.ts';
import { TryDevices, deviceScript, deviceProgress, finishDevices, buildFailureLine, deviceBuildFailure } from './try-devices.ts';
import { tryPort } from '../core/repositories.ts';
import { referenceFailure, startReferenceGuard } from './references.ts';
import { shareFiles } from '../core/shared.ts';
import { workdir, git, featureHead, ensureWorktree } from './git.ts';
import { subscriptionEnvironment, processGroupAlive } from './runner.ts';
import { prepareCopy, buildDirectory } from './preparation.ts';
import { jobScope, markSimulatorServing, trackJob, tryJob } from './job-needs.ts';
import { commandCleanup, recoverCleanup } from './process-cleanup.ts';
import { heldCommand, ownsCommand, stopCommand, findBuilds } from './command.ts';
import { queueBuild, markBuildPid, reserveTryStart, startTryNext, type BuildRelease } from './build-queue.ts';
import { admitLight } from './machine.ts';
import { nativeChange, buildCopyPath, syncBuildCopy, verifyBuildTree, nativeFingerprint, nativeBuilds, fingerprintDifferences, saveBuild, buildSpeed, recordBuildTime } from './build-copy.ts';
import { phoneCommand } from './android-install.ts';
import type { AndroidRun } from './try-android.ts';
import { androidTarget, androidProject, androidTools, androidCommand, bootAndroid, checkAndroidBuild, finishAndroid, phoneProgress, stopAndroid, androidProgress } from './try-android.ts';
import { tryPhase, otherWork, waitPhase, prepareStep, buildIssueCounter } from './try-progress.ts';
import { installEvidence, launchRequiresFullBuild, needsLaunchInstall, newSimulatorRelease, recordLaunchInstall, recordUnknownInstall } from './launch-check.ts';
export { nativeDefaults } from './build-copy.ts';
type ReportPhase = (step: string, line: string) => Promise<void>;
interface Trying {
  id: string; pid?: number; value: NonNullable<Task['trying']>; buffer: string; stopping: boolean;
  stop?: () => Promise<void>;
  controller: AbortController; own?: boolean;
  releaseCache?: () => void;
  dispose?: () => Promise<void>;
  release?: BuildRelease; untrack?: () => void; startToken?: string;
  build?: { project: Project; tree: string; commit?: string; recorded?: boolean };
  timer?: ReturnType<typeof setTimeout>; launching?: Promise<void>; done: Promise<void>; pending: Promise<void>;
}
/** Interactive sessions replace the previous fast command. Full builds share the machine queue. */
// Only report reuse for commands whose simulator build can be identified without executing them.
async function sameSimulatorBuild(gate: string, full: string, cwd: string) {
  const words = (command: string) => /[\n;&|<>`$\\]/.test(command) ? [] : (command.match(/"[^"]*"|'[^']*'|[^\s"']+/g) ?? []).map(word => word.replace(/^(['"])(.*)\1$/, '$2'));
  const flag = (args: string[], name: string) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
  const build = words(gate);
  const scheme = flag(build, '-scheme'), config = flag(build, '-configuration'), workspace = flag(build, '-workspace');
  if (build[0] !== 'xcodebuild' || !scheme || !config || !workspace || flag(build, '-sdk') !== 'iphonesimulator') return false;
  let args = words(full);
  if (args.length === 3 && args[0] === 'npm' && args[1] === 'run') {
    try {
      const pkg = JSON.parse(await setupSource(cwd, 'package.json'));
      const script = pkg.scripts?.[args[2]];
      args = typeof script === 'string' ? words(script) : [];
      if (args[0] === 'expo' && args[1] === 'run:ios') {
        const detected = await detectBuildGate(cwd, [], pkg);
        return flag(words(detected?.command ?? ''), '-workspace') === workspace && workspace.startsWith('ios/')
          && flag(args, '--scheme') === scheme && (flag(args, '--configuration') ?? 'Debug') === config
          && flag(build, '-derivedDataPath') === 'ios/build';
      }
    } catch { return false; }
  }
  return args[0] === 'xcodebuild' && flag(args, '-workspace') === workspace && flag(args, '-scheme') === scheme
    && flag(args, '-configuration') === config && flag(args, '-sdk') === 'iphonesimulator'
    && flag(args, '-derivedDataPath') === flag(build, '-derivedDataPath');
}

export class TryManager {
  #commands = new Map<string, Trying>();
  #queue: Promise<unknown> = Promise.resolve();
  #closed = false;
  #starting = 0;
  readonly store: ForemanStore;
  #devices: TryDevices;
  #simulator: typeof simulatorTarget;
  constructor(store: ForemanStore, devices = new TryDevices(), simulator = simulatorTarget) {
    this.#devices = devices; this.#simulator = simulator; this.store = store;
    registerCleanupStop(store, id => this.stop(id)); store.changes.on('before-transition', this.#action);
  }
  /** Adopt a surviving command only after checking its persisted ownership. */
  async recover(): Promise<void> {
    for (const task of await this.store.listTasks()) {
      const value = task.trying;
      if (!value) continue;
      if (!value.running) {
        if (value.android?.started) await this.#cleanAndroid(task.id, value.android);
        continue;
      }
      if (value.demo && value.pid === undefined) continue;
      if (value.queued) {
        if (value.android?.started) await this.#cleanAndroid(task.id, value.android);
        finishAndroid(value.android, 'The queued run was cancelled when Foreman restarted. Try again.');
        finishDevices(value.devices, 'The queued run was cancelled when Foreman restarted. Try again.');
        await this.store.updateTask(task.id, t => ({ ...t, trying: { ...t.trying!, android: value.android, devices: value.devices, step: 'Failed: Foreman restarted before the run started.', running: false, queued: false, waiting_for: undefined, reason: 'The waiting command was cancelled when Foreman restarted. Press Try again.' } }));
        continue;
      }
      const log = async (line: string) => {
        value.output += '\n' + line;
        if (value.log) await appendFile(value.log, line + '\n');
        await this.#event(task.id, line);
      };
      const recovered = await recoverCleanup({ store: this.store, log }, value.identity, value.pid);
      const owned = recovered ? await recovered.running() : await ownsCommand(value.pid, value.identity);
      if (owned) {
        const ctx: Trying = { id: task.id, pid: value.pid, stop: recovered?.stop, value, buffer: value.output, controller: new AbortController(), stopping: false, done: Promise.resolve(), pending: Promise.resolve() };
        if (value.mode === 'full') {
          const project = await this.store.getProject(task.project);
          if (value.clean !== undefined && task.worktree) ctx.build = { project, tree: task.worktree, commit: value.commit };
          ctx.release = await queueBuild(task.id, ctx.controller.signal, value.pid, {
            shadow: tryJob(this.store, project.id, value, true), kind: 'try-owner', label: 'a build for ' + task.id, heavy: 'the device build for ' + task.id, resource: await buildDirectory(this.store, project),
            tryTarget: { title: task.title, name: value.target },
          }).ready;
          await markBuildPid(value.pid!, value.identity, ctx.release);
          if (value.running_since) await ctx.release.keepFolderOnly?.();
        } else ctx.untrack = await admitLight('try', 'Try it for ' + task.id, ctx.controller.signal, undefined, undefined, tryJob(this.store, task.project, value, true), true, true);
        this.#commands.set(task.id, ctx);
        if (ctx.value.verification === 'waiting') ctx.value.verification = 'failed';
        ctx.value.reason = 'Still running from before Foreman restarted';
        await this.#save(ctx);
        ctx.done = (async () => {
          try {
            while (!ctx.stopping && (recovered ? await recovered.running() : ctx.pid && processGroupAlive(ctx.pid))) await new Promise(r => setTimeout(r, 500));
            await recovered?.stop();
            ctx.buffer = value.output;
            ctx.value.running = false;
            ctx.value.step = 'Failed: Foreman restarted before the result could be confirmed.';
            finishAndroid(ctx.value.android, 'Foreman restarted. Check the device and try again if needed.');
            finishDevices(ctx.value.devices, 'Foreman restarted. Check the device and try again if needed.');
            ctx.buffer += '\nThe command stopped after Foreman restarted. Press Try again if needed.';
            await this.#save(ctx);
          } finally { await this.#finish(ctx); }
        })();
      } else if (owned === undefined) {
        throw new ForemanError('Foreman could not verify the Try-it command. It may still be running.', 409);
      } else {
        await recovered?.stop();
        if (value.android?.started) await this.#cleanAndroid(task.id, value.android);
        finishAndroid(value.android, 'Foreman restarted. Check the device and try again if needed.');
        finishDevices(value.devices, 'Foreman restarted. Check the device and try again if needed.');
        await this.store.updateTask(task.id, t => ({ ...t, trying: { ...t.trying!, android: value.android, devices: value.devices, step: 'Failed: Foreman restarted before the result could be confirmed.',
          running: false, verification: value.verification === 'waiting' ? 'failed' : value.verification, output: value.output + '\nThe previous Try-it command is no longer running. Press Try again.' } }));
      }
    }
  }
  get alive() { return Boolean(this.#starting || this.#commands.size); }
  async #cleanAndroid(id: string, run: NonNullable<Trying['value']['android']>) {
    await stopAndroid(run).catch(() => this.#event(id, 'Foreman could not close the Android emulator. Close it in Android Studio.').catch(() => {}));
  }
  async #finish(ctx: Trying) {
    ctx.releaseCache?.(); ctx.releaseCache = undefined;
    if (ctx.value.android?.started) await this.#cleanAndroid(ctx.id, ctx.value.android);
    const dispose = ctx.dispose; ctx.dispose = undefined;
    await dispose?.();
    ctx.release?.();
    ctx.untrack?.();
    if (this.#commands.get(ctx.id) === ctx && !ctx.stopping) this.#commands.delete(ctx.id);
  }
  #action = async (id: string, action: Action) => {
    if (['accept', 'accept-anyway', 'request-changes', 'retry', 'more-budget', 'cancel'].includes(action)) await this.stop(id);
  };
  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(fn); this.#queue = result.catch(() => {}); return result;
  }
  async #event(id: string, text: string) { await this.store.appendEvent(id, { t: new Date().toISOString(), type: 'try', text, data: {} }); }
  async #recordBuild(ctx: Trying, outcome: Parameters<typeof recordBuildTime>[3]['outcome']) {
    const build = ctx.build;
    if (!build || build.recorded) return;
    build.recorded = true;
    const ms = ctx.value.duration_ms ?? Math.max(0, Date.now() - Date.parse(ctx.value.since));
    const commit = build.commit ?? await git(build.tree, ['rev-parse', 'HEAD'], AbortSignal.timeout(5000)).catch(() => ctx.value.commit ?? null);
    await recordBuildTime(this.store, build.project, ctx.value.target, { ms, clean: Boolean(ctx.value.clean), commit, outcome })
      .catch(() => this.#event(ctx.id, 'Foreman could not record the build time.').catch(() => {}));
  }
  #save(ctx: Trying, event?: string) {
    const output = stripVTControlCharacters(ctx.buffer).replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n$/, '').split('\n').slice(-300).join('\n');
    ctx.value.output = output;
    const value = { ...ctx.value, devices: ctx.value.devices?.map(d => ({ ...d })),
      issues: ctx.value.issues && { ...ctx.value.issues } };
    ctx.pending = ctx.pending.then(async () => {
      await this.store.updateTask(ctx.id, task => ({ ...task, trying: value }));
      if (event) await this.#event(ctx.id, event);
    });
    return ctx.pending;
  }
  async #targetStatus(project: Project, task: Task, cwd: string, target: TryTarget) {
    const signal = AbortSignal.timeout(30_000);
    const simulator = await this.#simulator(target, cwd);
    if (simulator?.installed === 'release' || simulator?.installed === 'missing') {
      return { ...simulatorStatus(simulator.installed), simulator, expo: undefined };
    }
    const previous = task.base && target.fast ? (await nativeBuilds(this.store, project))[target.name] : undefined;
    const matchingApp = Boolean(simulator?.identity && previous?.simulatorIdentity === simulator.identity);
    const current = previous && (!simulator || !previous.simulatorIdentity || matchingApp)
      ? await nativeFingerprint(project, target, task.worktree!, signal) : undefined;
    const matchingBuild = Boolean(current && previous?.hash === current.hash);
    const history = simulator?.installed === 'development' && target.fast && !(matchingApp && matchingBuild)
      ? await simulatorNativeHistory(project, task, cwd, target, simulator, signal) : undefined;
    if (history) return { ...simulatorStatus('development', history), simulator, expo: undefined, needsNativeBuild: true };
    let native: string | undefined;
    if (previous && current && !matchingBuild) {
      const paths = fingerprintDifferences(previous, current);
      native = `Native inputs differ from the last build: ${paths.slice(0, 3).join(', ')}${paths.length > 3 ? ` (+${paths.length - 3} more)` : ''}.`;
    } else if (task.base && target.fast && !(matchingBuild && (!simulator || matchingApp))) {
      native = await nativeChange(project, task, cwd, target.native, signal);
    }
    const reason = native && (!native.endsWith('.') ? `This task changed native files (${native}).` : native);
    if (!simulator) return {
      status: (target.fast && task.base && !native) || (!target.fast && target.full.includes('{port}')) ? 'test' : 'build',
      installed: 'Runs in the test copy',
      testCopy: true,
      reason: reason || (matchingBuild ? 'This task changes nothing native since the last build.'
        : target.fast ? 'Loading this task from the test copy.' : 'Open the test copy to check this task.'),
    };
    const expo = target.fast && await expoCommand(target.fast, cwd);
    const unavailable = !task.base ? 'The native changes could not be checked.' :
      !target.fast ? 'This target has no fast command.' : undefined;
    return { ...simulatorStatus(simulator.installed, reason || unavailable), simulator, expo };
  }
  async targets(id: string, recheck = false) {
    const task = await this.store.getTask(id);
    const project = await this.store.getProject(task.project);
    const cwd = task.worktree && await workdir(task.worktree, project.subdir).catch(() => undefined);
    const configured = project.try ?? [];
    const devices = configured.some(t => t.full.includes('{device}')) ? this.#devices.list(recheck).catch(error => [{ deviceError: error.message }]) : [];
    const targets = await Promise.all(configured.filter(t => !t.full.includes('{device}')).map(async target => {
      const result = cwd
        ? await this.#targetStatus(project, task, cwd, target).catch(() => simulatorStatus('unknown', 'Check the task copy or try a full build.'))
        : simulatorStatus('unknown', 'This task needs a working copy before you can try it.');
      return { name: target.name, status: result.status, installed: result.installed, reason: result.reason, needsNativeBuild: 'needsNativeBuild' in result, testCopy: 'testCopy' in result };
    }));
    const android = cwd && await androidProject(cwd, project.android_command);
    const tools = android ? await androidTools() : undefined;
    return [...targets, ...await devices, ...(android ? [{
      android: true, name: androidTarget, reason: android.reason ?? tools?.reason,
      phones: tools?.phones ?? [], phoneReason: android.phoneReason,
      emulators: tools?.devices?.map(device => ({ name: device.name, running: Boolean(device.serial) })) ?? [],
    }] : [])];
  }
  async start(id: string, input: any, owner = true): Promise<Task> {
    let releaseStart = owner ? reserveTryStart(id) : undefined;
    this.#starting++;
    const simulatorStart = input.android === undefined ? reserveSimulatorTry() : undefined;
    return this.#serial(async () => {
      await simulatorStart?.ready;
      if (this.#closed) throw new ForemanError('Foreman is shutting down.', 409);
      let task = await this.store.getTask(id);
      const project = await this.store.getProject(task.project);
      const own = typeof input.command === 'string' ? input.command.trim() : ''; // a command the owner typed, run in this task's copy
      const android: AndroidRun | undefined = input.android === undefined ? undefined : { name: input.android };
      if (android && (!owner || own || input.devices !== undefined || input.target || input.mode === 'fast' || typeof android.name !== 'string'))
        throw new ForemanError('Choose an Android emulator in Try it to start a full build.', 409);
      if (!android && !own && !project.try?.length) throw new ForemanError('Set a Try-it command in Project settings first.', 409);
      if (!['ready', 'stuck'].includes(task.state)) throw new ForemanError('Try it is available when this task is ready or stuck.', 409);
      if (task.after?.length || task.pending_base_dependencies?.length || task.overlap) {
        throw new ForemanError('Try it is available after the task copy has been updated with the work it was waiting for.', 409);
      }
      if (!task.worktree) throw new ForemanError('This task needs a worktree before you can try it.', 409);
      const deviceRun = input.devices !== undefined;
      if (deviceRun && (!owner || own || input.target)) throw new ForemanError('Only the owner can start a device install by picking connected devices in Try it.', 409);
      const configured = deviceRun ? project.try!.find(t => t.full.includes('{device}')) : project.try?.find(t => t.name === input.target && !t.full.includes('{device}'));
      if (deviceRun && !configured) throw new ForemanError('Add a Try it command with {device} in Project settings first.', 409);
      const clean = input.clean === true, cleanFlag = configured?.clean_flag?.trim();
      if (clean && !deviceRun) throw new ForemanError('Clean builds are available when installing on connected devices.', 409);
      if (clean && !cleanFlag) throw new ForemanError('Set a clean build flag for the device target in Project settings first.', 409);
      // Typed commands run in the owner’s login shell.
      const target = android ? { name: androidTarget, full: '' } : own ? { name: 'your command', full: `exec /bin/zsh -lic '${own.replaceAll("'", `'\\''`)}'` } : configured;
      if (!target) throw new ForemanError('Choose a Try-it target from Project settings.', 409);
      if (input.mode !== undefined && !['fast', 'full'].includes(input.mode)) throw new ForemanError('Choose fast or full for the Try-it mode.');
      if (input.mode === 'fast' && !target.fast) throw new ForemanError('This target has no fast command. Choose a full build.', 409);
      const devices = deviceRun ? await this.#devices.select(input.devices) : undefined;
      const background = Boolean(devices || android);
      if (android) {
        const selected = input.phones ?? [];
        if (!Array.isArray(selected) || selected.some(serial => typeof serial !== 'string'))
          throw new ForemanError('Pick phones from the current list.', 409);
        if ([...this.#commands.values()].some(ctx => ctx.id !== id && (android.name && ctx.value.android?.name === android.name || ctx.value.android?.phones?.some(phone => selected.includes(phone.serial)))))
          throw new ForemanError('A selected device is in use by another Try it run. Stop that run or choose another device.', 409);
        const cwd = await workdir(task.worktree, project.subdir);
        const build = await androidProject(cwd, project.android_command);
        if (!build || build.reason) throw new ForemanError(build?.reason ?? 'This copy has no Android app to build.', 409);
        if (selected.length && build.phoneReason) throw new ForemanError(build.phoneReason, 409);
        const tools = await androidTools();
        if (selected.length) {
          if (tools.reason) throw new ForemanError(tools.reason, 409);
          android.phones = [...new Set<string>(selected)].map(serial => {
            const phone = tools.phones?.find(phone => phone.serial === serial && phone.state === 'device');
            if (!phone) throw new ForemanError('Reconnect and authorize the selected phone, then press Check again.', 409);
            return { name: phone.name, serial, progress: 'Waiting for the build' };
          });
        }
        if ((android.name || !selected.length) && !tools.devices?.some(device => device.name === android.name))
          throw new ForemanError(tools.reason ?? 'Pick an Android emulator from the current list.', 409);
      }
      const preparedTree: Pick<Trying, 'dispose'> = {};
      try {
        const prepareTree = async (holder: Pick<Trying, 'dispose'>, phase?: ReportPhase) => {
          await phase?.('Preparing the copy', "Preparing this task's copy.");
          if (task.feature) {
            const signal = AbortSignal.timeout(60_000);
            const tip = await featureHead(project.repo, task.feature, signal);
            const common = await git(task.worktree!, ['merge-base', tip, 'HEAD'], signal);
            if (common !== tip) {
              if (await git(task.worktree!, ['status', '--porcelain'], signal)) throw new ForemanError('Save the story changes before trying it with the latest feature branch.', 409);
              const head = await git(task.worktree!, ['rev-parse', 'HEAD'], signal);
              const copy = await temporaryCopy(this.store, project, 'feature-try');
              holder.dispose = async () => { await removeCopy(this.store, project, { worktree: copy, force: true }).catch(() => {}); };
              const job = { store: this.store, project: project.id, rank: owner ? 0 : 2 } as const;
              await jobScope.run({ ...job, kind: 'prepare' }, () => git(project.repo, ['worktree', 'add', '--detach', copy, head], signal));
              try {
                await jobScope.run({ ...job, kind: 'merge', resource: copy }, () => git(copy, ['merge', '--no-edit', tip], signal));
              }
              catch { throw new ForemanError('The story conflicts with the latest feature branch. Resolve the conflict before trying the combined code.', 409); }
              task = { ...task, worktree: copy, base: tip };
            }
          } else if (task.feature_work?.action === 'try') {
            await ensureWorktree(project, task, AbortSignal.timeout(60_000), this.store);
          }
          const tree = task.worktree!;
          let cwd: string;
          try { cwd = await workdir(tree, project.subdir); } catch { throw new ForemanError('This task needs an existing worktree before you can try it.', 409); }
          await phase?.('Sharing files', 'Sharing project files into the copy.');
          await shareFiles(project, tree, text => this.#event(id, text), false, this.store);
          return { task, cwd };
        };
        const cwd = background ? task.worktree : (await prepareTree(preparedTree)).cwd;
        const full = background || own || input.force === true || input.mode === 'full';
        const launchBuild = !full && launchRequiresFullBuild(task, target.name);
        const preview = full || launchBuild ? undefined : await this.#targetStatus(project, task, cwd, target);
        const mode = preview && (preview.status === 'ready' || preview.status === 'test') ? 'fast' : 'full';
        const testCopy = preview ? 'testCopy' in preview : !background && !own && !await simulatorTarget(target, cwd);
        const reason = android ? 'Building and installing on ' + (android.name || 'the selected phones') + '.' : devices ? 'Building once and installing on the selected devices.' : own ? "Running your command in this task's copy of the code." :
          launchBuild ? 'Building the full release app for this install.' :
          testCopy && mode === 'fast' ? 'Starting the test copy' : preview?.reason || 'Building the app because you asked for a full build.';
        const simulator = preview && 'simulator' in preview ? preview.simulator : undefined;
        const expo = preview && 'expo' in preview ? preview.expo : undefined;
        const verification = mode === 'fast' && simulator?.device && simulator.scheme
          ? { device: simulator.device, scheme: simulator.scheme, port: await tryPort(), command: expo } : undefined;
        for (const ctx of this.#commands.values()) {
          if (ctx.id === id || ctx.value.mode === 'fast') {
            await this.#stop(ctx, ctx.id === id ? 'Stopped the previous Try-it command.' : 'Stopped trying this because you started trying another task.');
          }
        }
        let command = mode === 'fast' ? target.fast ?? target.full : target.full;
        if (verification?.command) command = verification.command + ' --port ' + verification.port;
        if (!own && command.includes('{clean}')) command = command.replaceAll('{clean}', () => clean ? cleanFlag! : '');
        else if (clean) command += ' ' + cleanFlag;
        if (command.includes('{port}')) command = command.replaceAll('{port}', String(verification?.port ?? await tryPort()));
        const log = join(dirname(await this.store.taskFile(id)), 'try.log');
        const ctx: Trying = { id, own: Boolean(own), value: { since: new Date().toISOString(), running: true, output: '', target: target.name, mode, android, devices, testCopy, verification: verification ? 'waiting' : undefined, reason, command, cwd, log }, buffer: '', stopping: false, controller: new AbortController(), done: Promise.resolve(), pending: Promise.resolve() };
        if (mode === 'full' && !own) {
          ctx.build = { project, tree: task.worktree! };
          ctx.value.clean = clean;
        }
        ctx.value.step = 'Waiting to start';
        // Return the initial run before the background launch reports progress.
        if (background) await this.#save(ctx);
        const started = background ? await this.store.getTask(id) : undefined;
        ctx.dispose = preparedTree.dispose; delete preparedTree.dispose;
        this.#commands.set(id, ctx);
        const waiting = Promise.withResolvers<void>();
        const startReservation = releaseStart;
        ctx.startToken = startReservation?.token;
        ctx.launching = background
          ? nextTurn().then(() => this.#launch(ctx, project, task, cwd, command, owner, waiting.resolve, verification, startReservation, phase => prepareTree(ctx, phase)))
          : this.#launch(ctx, project, task, cwd, command, owner, waiting.resolve, verification, startReservation);
        if (background) void ctx.launching.catch(() => {});
        releaseStart = undefined;
        // Return the first persisted wait or the started command, outside the manager lock.
        return { started, response: background ? undefined : Promise.race([waiting.promise, ctx.launching]) };
      } finally { await preparedTree.dispose?.(); }
    }).then(async ({ started, response }) => { await response; return started ?? this.store.getTask(id); }).finally(() => { simulatorStart?.release(); releaseStart?.(); this.#starting--; });
  }
  async #launch(ctx: Trying, project: Project, task: Task, cwd: string, command: string, owner: boolean, waiting: () => void, verification: (Parameters<typeof confirmTaskBundle>[0] & { command?: string | false }) | undefined, releaseStart?: ReturnType<typeof reserveTryStart>, prepareTree?: (phase: ReportPhase) => Promise<{ task: Task; cwd: string }>) {
    const reason = ctx.value.reason, signal = ctx.controller.signal;
    const phase: ReportPhase = async (step, line) => {
      signal.throwIfAborted();
      ctx.buffer = await tryPhase(ctx.value, ctx.buffer, step, line);
      await this.#save(ctx, line);
    };
    let acceptingWait = true;
    const onWait = async (text: string, holder = 'the Mac') => {
      if (!acceptingWait || signal.aborted || this.#commands.get(ctx.id) !== ctx) return;
      ctx.value.queued = true; ctx.value.waiting_for = holder; ctx.value.reason = text;
      if (text.startsWith('Waiting for your open Try it of ')) {
        ctx.value.step = 'Waiting to start';
        await this.#save(ctx, text);
      } else if (ctx.value.devices || ctx.value.android) {
        const notice = waitPhase(text, otherWork(this.store, ctx.id));
        ctx.value.reason = notice.line;
        await phase(notice.step, notice.line);
      } else await this.#save(ctx, text);
      waiting();
    };
    const resume = () => {
      ctx.value.queued = false; delete ctx.value.waiting_for;
      ctx.value.reason = reason;
    };
    try {
      await writeFile(ctx.value.log!, '');
      if (prepareTree && !ctx.value.android) {
        ({ task, cwd } = await prepareTree(phase));
        ctx.build!.tree = task.worktree!;
      }
      const folder = await buildDirectory(this.store, project);
      if (ctx.value.mode === 'full') {
        ctx.release = await queueBuild(ctx.id, signal, undefined, {
          shadow: tryJob(this.store, project.id, ctx.value, owner), kind: owner ? 'try-owner' : 'task-check', label: 'a build for ' + ctx.id, heavy: 'the device build for ' + ctx.id, resource: folder,
          onWait, tryStart: releaseStart, tryTarget: { title: task.title, name: ctx.value.target },
        }).ready;
        acceptingWait = false;
      }
      signal.throwIfAborted();
      resume();
      const android = ctx.value.android;
      if (android && prepareTree) {
        ({ task, cwd } = await prepareTree(phase));
        ctx.build!.tree = task.worktree!;
      }
      if (!ctx.value.devices && !android) ctx.value.since = new Date().toISOString();
      await this.#save(ctx, reason);
      if (ctx.value.devices || android) {
        const exists = await lstat(await buildCopyPath(this.store, project)).catch(error => { if (!missing(error)) throw error; });
        await phase('Preparing the copy', exists ? "Updating Foreman's build copy to this task's code." : "Making Foreman's build copy (first time, slower).");
      }
      if (ctx.value.mode === 'full') {
        const tasks = await this.store.listTasks();
        const markers = tasks.filter(t => t.id !== ctx.id && t.project === project.id && t.trying?.mode === 'full').map(t => t.trying!);
        const leftovers = await findBuilds(folder, markers);
        for (const leftover of leftovers.filter(build => build.owned)) {
          await this.#event(ctx.id, `Stopping the leftover build Foreman started (${leftover.pid}).`);
          await stopCommand(leftover.pid);
        }
        const unknown = leftovers.filter(build => !build.owned);
        if (unknown.length) {
          ctx.value.leftovers = unknown;
          throw new Error(`A leftover build is using this project's build folder. Stop it before building again.\n${unknown.map(build => `${build.pid}: ${build.command}`).join('\n')}`);
        }
      }
      const sourceAndroid = android ? await androidProject(cwd, project.android_command) : undefined;
      let copy = task.worktree!;
      const requestedClean = ctx.value.clean === true;
      let snapshot: Awaited<ReturnType<typeof syncBuildCopy>> | undefined;
      if (ctx.build) {
        // Device commands can keep their native build products inside the retained copy.
        ctx.value.clean = requestedClean || (!ctx.value.devices && (await buildSpeed(this.store, project)).next.clean);
        snapshot = await syncBuildCopy(this.store, project, task, signal); copy = snapshot.copy;
        ctx.value.commit = ctx.build.commit = snapshot.commit;
        ctx.value.clean ||= snapshot.created;
        cwd = await workdir(copy, project.subdir); ctx.value.cwd = cwd;
      }
      if (ctx.value.devices || android) await phase('Preparing the copy', 'Checking whether the copy needs repairs.');
      const prepared = await prepareCopy(this.store, project, copy, {
        slotHeld: Boolean(ctx.release), slot: ctx.release, kind: owner ? 'try-owner' : 'prepare', base: copy === task.worktree ? task.base : undefined,
        signal, taskId: ctx.id, onWait, log: async text => {
          if (signal.aborted) return;
          resume();
          ctx.value.reason = text;
          const step = prepareStep(text, ctx.value.step);
          if (ctx.value.devices || android) await phase(step, text);
          else { ctx.value.step = step; await this.#save(ctx, text); }
        },
      });
      resume();
      if (snapshot) await verifyBuildTree(copy, snapshot, signal);
      if (ctx.value.mode === 'full' && !ctx.own) {
        let summary = prepared.redone?.length ? `Redid: ${prepared.redone.join(', ')}.\n` : 'Reused packages and pods.\n';
        summary += requestedClean ? 'Clean build requested.\n' : ctx.value.clean ? 'Clean build: no retained build copy or build products.\n' : 'Compiling only what changed.\n';
        ctx.buffer += summary;
        await appendFile(ctx.value.log!, summary);
      }
      const target = android ? undefined : project.try?.find(target => target.name === ctx.value.target && !target.full.includes('{device}'));
      const gate = task.gates?.find(gate => gate.key === 'build' && gate.status === 'passed');
      if (snapshot && target && gate?.commit === snapshot.commit && gate.command && gate.built_at
          && (await nativeBuilds(this.store, project))['build gate']
          && snapshot.tree === await git(copy, ['rev-parse', 'HEAD^{tree}'], signal)
          && await sameSimulatorBuild(gate.command, target.full, cwd)) {
        const reuse = `The Build gate already compiled this code at ${new Date(gate.built_at).toLocaleString()}. Xcode can reuse unchanged build output.`;
        ctx.value.reason = reason + ' ' + reuse;
        await this.#save(ctx, reuse);
      }
      const fingerprint = ctx.value.mode === 'full' && !ctx.own && target ? await nativeFingerprint(project, target, copy, signal) : undefined;
      await mkdir(folder, { recursive: true });
      if (!android && ctx.value.mode === 'full' && !command.includes('-derivedDataPath')) command = command.replace(/(^|[;&|]\s*)(\s*(?:xcrun\s+)?(?:[^\s;&|]*\/)?xcodebuild)\b/, '$1$2 -derivedDataPath "$FOREMAN_BUILD_DIR"');
      if (ctx.value.devices) {
        const waitingIds = ctx.value.devices.filter(d => d.status === 'waiting').map(d => d.id);
        const current = await this.#devices.select(waitingIds, false);
        ctx.value.devices = ctx.value.devices.map(d => current.find(device => device.id === d.id) ?? d);
        if (current.every(d => d.status === 'failed')) throw new ForemanError(current.map(d => d.message).join(' '), 409);
        command = deviceScript(command, ctx.value.devices, this.#devices.xcrun);
      }
      let androidBuild: Awaited<ReturnType<typeof androidProject>>;
      let env = subscriptionEnvironment();
      for (const key of Object.keys(env)) {
        if (key.startsWith('FOREMAN_')) delete env[key];
      }
      if (android) {
        androidBuild = await androidProject(cwd, project.android_command) ?? sourceAndroid;
        if (!androidBuild || androidBuild.reason) throw new Error(androidBuild?.reason ?? 'This copy has no Android app to build.');
        if (android.phones?.length && androidBuild.phoneReason) throw new Error(androidBuild.phoneReason);
        await checkAndroidBuild(cwd, { ...androidBuild, native: androidBuild.native || Boolean(sourceAndroid?.native) });
        const tools = await androidTools(env, undefined, signal);
        if (!tools.devices) throw new Error(tools.reason);
        const serial = android.name ? await bootAndroid(tools, android.name, cwd, ctx.value.log!, signal, async run => {
          Object.assign(android, run);
          await this.#save(ctx);
        }, phase) : '';
        const port = await tryPort();
        if (android.phones?.length && !snapshot) throw new Error('A phone build needs Foreman’s build copy.');
        if (android.phones?.length && serial) android.emulatorProgress = 'Waiting for the build';
        command = android.phones?.length
          ? phoneCommand(androidBuild, port, [...android.phones.map(phone => phone.serial), ...(serial ? [serial] : [])])
          : androidCommand(androidBuild, port, android.name, serial);
        env = { ...tools.env, ...(serial && !android.phones ? { ANDROID_SERIAL: serial } : {}), FOREMAN_TRY_PORT: String(port), RCT_METRO_PORT: String(port),
          EXPO_NO_DEPLOY: '1', EXPO_NO_TELEMETRY: '1', EXPO_UNSTABLE_DEPLOY_SERVER: '0',
          GRADLE_OPTS: [tools.env.GRADLE_OPTS, '-Dorg.gradle.daemon=false'].filter(Boolean).join(' ') };
        if (android.phones?.length) delete env.ANDROID_SERIAL;
        await phase('Building', 'Building and installing the app on ' + (android.name || 'the selected phones') + '.');
      }
      ctx.value.command = command;
      if (ctx.value.mode === 'fast') {
        ctx.untrack = await admitLight('try', 'Try it for ' + ctx.id, signal, onWait, undefined, tryJob(this.store, project.id, ctx.value, owner), owner);
        acceptingWait = false;
        resume();
      }
      signal.throwIfAborted();
      const simulatorBuild = ctx.value.mode === 'full' && !ctx.own && !ctx.value.devices && ctx.value.testCopy === false;
      const cache = android ? { command, env, release: undefined, reason: undefined }
        : await xcodeCacheRun(this.store, project, command, env, simulatorBuild, cwd);
      ctx.releaseCache = cache.release;
      const tracker = cache.release && cacheRetryTracker(this.store, project.id, text => this.#event(ctx.id, text));
      if (cache.reason) await this.#event(ctx.id, cache.reason);
      signal.throwIfAborted();
      const references = await startReferenceGuard(project);
      const launchTree = !android && snapshot && needsLaunchInstall(task, ctx.value.target) ? snapshot.tree : undefined;
      const recordSimulatorBuild = simulatorBuild && fingerprint && target?.fast;
      const previousInstall = (launchTree || recordSimulatorBuild) && target ? await simulatorTarget(target, cwd) : undefined;
      signal.throwIfAborted();
      await preflight(cwd, cache.command, [], cache.env, undefined, { store: this.store, root: copy, log: line => this.store.changes.emit('warning', line) });
      const cleanup = await commandCleanup({ store: this.store, root: copy, log: async line => {
        ctx.buffer += '\n' + line + '\n';
        await appendFile(ctx.value.log!, '\n' + line + '\n');
        await this.#event(ctx.id, line);
      } });
      const writer = createWriteStream(ctx.value.log!, { flags: 'a' });
      const written = finished(writer); written.catch(() => {});
      let started = Date.now(), ended: number | undefined;
      const child = heldCommand(cache.command, cwd, { ...cache.env, FOREMAN_DEMO_SIZE: 'large', FOREMAN_BUILD_DIR: folder,
        ...(verification ? { FOREMAN_TRY_PORT: String(verification.port) } : {}),
        GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/false', SSH_ASKPASS: '/usr/bin/false', CI: '1' }, false, cleanup);
      ctx.stop = child.owned!.stop;
      child.once('exit', () => { ended = Date.now(); });
      const measured = trackJob(child, tryJob(this.store, project.id, ctx.value, owner));
      ctx.pid = child.pid;
      // A custom fast command owns the simulator launch and serves Metro on the assigned port.
      let launched = Boolean(verification && !verification.command);
      let bundleOutput = '';
      ctx.value.step = ctx.value.mode === 'fast' && !ctx.value.testCopy ? 'Starting the app' : 'Building';
      const confirmApp = (at: string) => {
        ctx.value.verification = 'confirmed';
        ctx.value.confirmed_at = at;
        ctx.value.step = 'The app is open and ready to test';
      };
      const attemptedDevices = ctx.value.devices?.filter(d => d.status === 'waiting');
      const progress = ctx.value.devices && deviceProgress(ctx.value.devices, step => { ctx.value.step = step; });
      const counter = (ctx.value.devices || android) && buildIssueCounter(Boolean(android));
      let phoneLine = '';
      let opening: Promise<void> | undefined;
      let simulatorOpening = false;
      const watchSimulator = () => {
        let pending = '';
        return (chunk: string) => {
          if (!simulatorBuild || android || opening || signal.aborted) return;
          const lines = (pending + chunk).split(/[\r\n]/);
          pending = lines.pop()!.slice(-8192);
          // Metro can bundle before an app opens, so only accept a bundle after the simulator launch.
          if (!lines.some(line => {
            if (/^(?:› )?Opening .+ on (?:iPad|iPhone)\b/i.test(stripVTControlCharacters(line).trim())) simulatorOpening = true;
            return bundleServed(line, simulatorOpening);
          })) return;
          const opened = new Date().toISOString();
          opening = (async () => {
            await ctx.release?.keepFolderOnly?.();
            if (!ctx.value.running || signal.aborted) return;
            markSimulatorServing(this.store, ctx.pid, ctx.id);
            ctx.value.running_since = opened;
            confirmApp(opened);
            ctx.value.reason = 'The app is open in the simulator.';
            await this.#save(ctx);
          })().catch(error => { this.store.changes.emit('warning', String(error)); });
        };
      };
      const output = (chunk: string) => {
        if (android?.phones) {
          const lines = (phoneLine + chunk).split('\n');
          phoneLine = lines.pop()!.slice(-4096);
          for (const line of lines) ctx.value.step = phoneProgress(android, ctx.value.step ?? 'Building', line);
        } else if (android) ctx.value.step = androidProgress(ctx.value.step ?? 'Building', chunk);
        progress?.(chunk);
        counter?.feed(chunk);
        if (counter) ctx.value.issues = counter.issues;
        if (verification && ctx.value.verification !== 'native-missing' && missingNativeModule(ctx.buffer.slice(-128) + chunk)) {
          ctx.value.verification = 'native-missing';
          delete ctx.value.confirmed_at;
          ctx.value.step = 'The app did not load';
        }
        if (verification && launched && !signal.aborted && ctx.value.verification !== 'confirmed' && ctx.value.verification !== 'native-missing') {
          bundleOutput = (bundleOutput + chunk).slice(-8192);
          if ((!verification.command || ctx.value.verification === 'failed') &&
            bundleOutput.split(/[\r\n]/).slice(0, -1).some(line => bundleServed(line, true))) {
            confirmApp(new Date().toISOString());
          }
        }
        writer.write(chunk);
        tracker?.feed(chunk);
        ctx.buffer = (ctx.buffer + chunk).slice(-262144);
        if (!ctx.timer && !ctx.stopping) ctx.timer = setTimeout(() => { ctx.timer = undefined; void this.#save(ctx).catch(() => {}); }, 1000);
      };
      child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
      for (const stream of [child.stdout, child.stderr]) {
        const watch = watchSimulator();
        stream.on('data', chunk => { output(chunk); watch(chunk); });
      }
      child.on('error', error => output(error.message));
      ctx.done = new Promise<void>(resolve => child.once('close', async code => {
        clearTimeout(ctx.timer); writer.end();
        counter?.flush();
        if (counter) ctx.value.issues = counter.issues;
        if (verification) ctx.controller.abort();
        const exit = code ?? 1;
        ctx.value.running = false; ctx.value.exit = exit;
        const issue = exit && !ctx.stopping && await environmentFailure(ctx.buffer);
        if (issue) {
          noteEnvironment(this.store, 'Try it ' + ctx.id, issue);
          ctx.value.step = issue.message;
          ctx.buffer += '\n' + issue.message;
        }
        finishAndroid(ctx.value.android, ctx.stopping ? 'The run was stopped.' : 'Open Watch the build for details.');
        finishDevices(ctx.value.devices, ctx.stopping ? 'The run was stopped.' : 'Open Watch the build for details.');
        ctx.value.duration_ms = Math.max(0, (ended ?? Date.now()) - (tracker?.retriedAt ?? started));
        if (ctx.value.verification === 'waiting') ctx.value.verification = ctx.stopping ? undefined : 'failed';
        void written.then(async () => {
          await child.owned!.finish().catch(async error => {
            ctx.value.exit = 1;
            const line = 'Foreman could not finish cleaning up the command: ' + String(error);
            ctx.buffer += '\n' + line;
            await appendFile(ctx.value.log!, '\n' + line + '\n');
          });
          await tracker?.finish(exit);
          const failure = await referenceFailure(references);
          if (failure) { ctx.value.exit = 1; ctx.buffer += '\n' + failure + '\n'; await this.#event(ctx.id, failure); }
          const installedDevices = ctx.value.devices?.filter(d => d.status === 'installed') ?? [];
          if (!ctx.stopping) {
            const ok = ctx.value.exit === 0 || installedDevices.length > 0;
            if (!ok && attemptedDevices?.length && attemptedDevices.every(d => d.message === deviceBuildFailure(d.name)))
              ctx.value.build_failure = buildFailureLine(ctx.buffer);
            await this.#recordBuild(ctx, ok ? 'ok' : 'failed');
          }
          if (exit && !ctx.stopping && !issue && !failure && ctx.value.testCopy)
            ctx.value.no_build = await noBuildFailure(stripVTControlCharacters(ctx.buffer), cwd);
          const reason = failure || ctx.value.no_build?.message || ctx.value.devices?.find(d => d.message)?.message || ctx.buffer.trim().split('\n').at(-1) || 'The command exited.';
          if (!ctx.stopping && !issue) ctx.value.step = ctx.value.exit === 0 ? 'Done'
            : ctx.value.build_failure && !failure ? 'Build failed' : 'Failed: ' + reason;
          if (ctx.value.android && !ctx.stopping && ctx.value.exit === 0 && androidBuild?.kind === 'custom')
            ctx.value.android = { ...ctx.value.android, released: true };
          await this.#save(ctx);
          const installedApp = target && !ctx.stopping && !failure && (launchTree || recordSimulatorBuild && ctx.value.exit === 0)
            ? await simulatorTarget(target, cwd) : undefined;
          if (launchTree && !ctx.stopping && !failure) {
            if (installEvidence(ctx.value, newSimulatorRelease(previousInstall, installedApp))) await recordLaunchInstall(this.store, ctx.id, ctx.value.target, launchTree, signal,
              ctx.value.devices && installedDevices.map(d => d.name));
            else if (installedApp?.installed === 'unknown') await recordUnknownInstall(this.store, ctx.id, ctx.value.target, launchTree, signal);
          }
          if (fingerprint && installedApp?.installed === 'development' && installedApp.identity &&
              (previousInstall?.installed === 'missing' || previousInstall?.identity && previousInstall.identity !== installedApp.identity)) {
            fingerprint.simulatorIdentity = installedApp.identity;
          }
          if (ctx.value.exit === 0 && fingerprint) await saveBuild(this.store, project, ctx.value.target!, ctx.value.duration_ms!, Boolean(ctx.value.clean), fingerprint);
          if (ctx.value.mode === 'full') await this.store.writeProject({ ...await this.store.getProject(project.id), last_full_build_ms: ctx.value.duration_ms });
          if (!ctx.stopping && ctx.value.devices) {
            await this.#event(ctx.id, `Try it installed the app on ${installedDevices.length} of ${ctx.value.devices.length} selected devices.`);
          } else if (!ctx.stopping) await this.#event(ctx.id, `Try it stopped: ${ctx.value.output.split('\n').filter(Boolean).at(-1) ?? 'The command exited.'}`);
        }).finally(async () => {
          await opening;
          await measured;
          await this.#finish(ctx);
        }).catch(() => {}).finally(resolve);
      }));
      ctx.value.pid = child.pid; ctx.value.identity = child.identity;
      try {
        await child.owned!.ready;
        if (ctx.release && child.pid) await markBuildPid(child.pid, child.identity, ctx.release);
        await this.#save(ctx);
        signal.throwIfAborted();
        started = Date.now();
        child.stdin.end('start\n');
        releaseStart?.();
        const saveConfirmation = async (confirmed?: string) => {
          if (signal.aborted || !ctx.value.running || ctx.value.verification !== 'waiting') return;
          if (confirmed) confirmApp(confirmed);
          else {
            ctx.value.verification = 'failed';
            ctx.value.step = 'The app did not load';
          }
          await this.#save(ctx);
        };
        if (verification?.command) void confirmTaskBundle(verification, signal, () => {
          launched = true;
          ctx.value.launch_requested_at = new Date().toISOString();
          void this.#save(ctx).catch(() => {});
        }, () => bundleOutput)
          .catch(() => undefined).then(saveConfirmation).catch(() => {});
        else if (verification) {
          const timer = setTimeout(() => { void saveConfirmation().catch(() => {}); }, bundleWaitMs).unref();
          signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
        }
      } catch (error) { child.stdin.destroy(); await child.owned!.stop(); await ctx.done; throw error; }
    } catch (error) {
      acceptingWait = false;
      try {
        if (!signal.aborted) {
          resume();
          const message = error instanceof Error ? error.message : String(error);
          noteEnvironment(this.store, 'Try it ' + ctx.id, error);
          ctx.value.step = error instanceof Environment ? message : 'Failed: ' + (message.trim().split('\n').find(Boolean) || 'Preparation failed.').slice(0, 500);
          ctx.buffer += (ctx.buffer ? '\n' : '') + message;
          ctx.value.running = false; ctx.value.exit = 1;
          finishAndroid(ctx.value.android, 'Open Watch the build for details.');
          finishDevices(ctx.value.devices, 'Open Watch the build for details.');
          if (ctx.value.verification === 'waiting') ctx.value.verification = 'failed';
          if (!ctx.stopping) await this.#recordBuild(ctx, 'failed');
          await this.#save(ctx);
          await appendFile(ctx.value.log!, message + '\n');
        }
      } finally { await this.#finish(ctx); }
    } finally { releaseStart?.(); }
  }
  async #stop(ctx: Trying, text: string) {
    ctx.stopping = true; clearTimeout(ctx.timer);
    ctx.controller.abort();
    if (ctx.value.verification === 'waiting') delete ctx.value.verification;
    await ctx.launching;
    if (ctx.stop) await ctx.stop();
    else if (ctx.pid && processGroupAlive(ctx.pid)) await stopCommand(ctx.pid);
    await ctx.done;
    ctx.value.running = false; ctx.value.queued = false; delete ctx.value.waiting_for;
    ctx.value.reason = text; ctx.value.step = text;
    finishAndroid(ctx.value.android, text);
    finishDevices(ctx.value.devices, text);
    await this.#recordBuild(ctx, 'stopped');
    await this.#save(ctx, text);
    this.#commands.delete(ctx.id);
  }
  async stop(id: string, next?: unknown): Promise<Task> {
    return this.#serial(async () => {
      const ctx = this.#commands.get(id);
      if (next !== undefined) {
        const waiting = typeof next === 'string' ? this.#commands.get(next) : undefined;
        if (!ctx?.release || !waiting?.startToken || !await startTryNext(ctx.release.token, waiting.startToken))
          throw new ForemanError('This Try it is no longer blocking the selected run. Check the latest status and try again.', 409);
      }
      if (ctx) await this.#stop(ctx, 'Stopped trying this task.');
      return this.store.getTask(id);
    });
  }
  async close() {
    this.#closed = true; this.store.changes.off('before-transition', this.#action);
    for (const ctx of this.#commands.values()) {
      ctx.stopping = true;
      ctx.controller.abort();
    }
    await this.#serial(async () => {
      for (const ctx of this.#commands.values()) await this.#stop(ctx, 'Stopped trying this because Foreman shut down.');
    });
  }
}
