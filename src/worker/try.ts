import { detectBuildGate, setupSource } from '../core/repositories.ts';
import { registerCleanupStop, removeCopy, temporaryCopy } from './cleanup.ts';
import { stripVTControlCharacters } from 'node:util';
import { dirname, join } from 'node:path';
import { mkdir, writeFile, appendFile } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { finished } from 'node:stream/promises';
import { ForemanError } from '../core/index.ts';
import type { ForemanStore, Task, Action, Project } from '../core/index.ts';
import { tryPort } from '../core/repositories.ts';
import { shareFiles } from '../core/shared.ts';
import { workdir, git, featureHead, ensureWorktree } from './git.ts';
import { subscriptionEnvironment, processGroupAlive } from './runner.ts';
import { prepareCopy, buildDirectory } from './preparation.ts';
import { jobScope, trackJob, tryJob } from './job-needs.ts';
import { heldCommand, ownsCommand, stopCommand, findBuilds } from './command.ts';
import { queueBuild, markBuildPid, type BuildRelease } from './build-queue.ts';
import { admitLight, trackLight } from './machine.ts';
import { nativeChange, syncBuildCopy, verifyBuildTree, nativeFingerprint, nativeBuilds, fingerprintDifferences, saveBuild, buildSpeed } from './build-copy.ts';
export { nativeDefaults } from './build-copy.ts';
interface Trying {
  id: string; pid?: number; value: NonNullable<Task['trying']>; buffer: string; stopping: boolean;
  controller: AbortController; own?: boolean;
  dispose?: () => Promise<void>;
  release?: BuildRelease; untrack?: () => void;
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
  constructor(store: ForemanStore) { this.store = store; registerCleanupStop(store, id => this.stop(id)); store.changes.on('before-transition', this.#action); }
  /** Adopt a surviving command only after checking its persisted ownership. */
  async recover(): Promise<void> {
    for (const task of await this.store.listTasks()) if (task.trying?.running) {
      const value = task.trying;
      if (value.queued) {
        await this.store.updateTask(task.id, t => ({ ...t, trying: { ...t.trying!, running: false, queued: false, waiting_for: undefined, reason: 'The waiting command was cancelled when Foreman restarted. Press Try again.' } }));
        continue;
      }
      const owned = await ownsCommand(value.pid, value.identity);
      if (owned) {
        const ctx: Trying = { id: task.id, pid: value.pid, value, buffer: value.output, controller: new AbortController(), stopping: false, done: Promise.resolve(), pending: Promise.resolve() };
        if (value.mode === 'full') {
          const project = await this.store.getProject(task.project);
          ctx.release = await queueBuild(task.id, ctx.controller.signal, value.pid, {
            shadow: tryJob(this.store, project.id, value, true), kind: 'try-owner', label: 'a build for ' + task.id, resource: await buildDirectory(this.store, project), capacity: (await this.store.readSettings()).heavy_at_once,
          }).ready;
          await markBuildPid(value.pid!, value.identity, ctx.release);
        } else ctx.untrack = trackLight('try', 'Try it for ' + task.id).untrack;
        this.#commands.set(task.id, ctx);
        ctx.value.reason = 'Still running from before Foreman restarted';
        await this.#save(ctx);
        ctx.done = (async () => {
          try {
            while (ctx.pid && processGroupAlive(ctx.pid)) await new Promise(r => setTimeout(r, 100));
            ctx.value.running = false;
            ctx.buffer += '\nThe command stopped after Foreman restarted. Press Try again if needed.';
            await this.#save(ctx);
          } finally { await this.#finish(ctx); }
        })();
      } else if (owned === undefined) {
        throw new ForemanError('Foreman could not verify the Try-it command. It may still be running.', 409);
      } else await this.store.updateTask(task.id, t => ({ ...t, trying: { ...t.trying!, running: false, output: t.trying!.output + '\nThe previous Try-it command is no longer running. Press Try again.' } }));
    }
  }
  get alive() { return Boolean(this.#starting || this.#commands.size); }
  async #finish(ctx: Trying) {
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
  #save(ctx: Trying, event?: string) {
    const output = stripVTControlCharacters(ctx.buffer).replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n$/, '').split('\n').slice(-300).join('\n');
    ctx.value.output = output;
    const value = { ...ctx.value };
    ctx.pending = ctx.pending.then(async () => {
      await this.store.updateTask(ctx.id, task => ({ ...task, trying: value }));
      if (event) await this.#event(ctx.id, event);
    });
    return ctx.pending;
  }
  async start(id: string, input: any, owner = true): Promise<Task> {
    this.#starting++;
    return this.#serial(async () => {
      if (this.#closed) throw new ForemanError('Foreman is shutting down.', 409);
      let task = await this.store.getTask(id);
      const project = await this.store.getProject(task.project);
      const own = typeof input.command === 'string' ? input.command.trim() : ''; // a command the owner typed, run in this task's copy
      if (!own && !project.try?.length) throw new ForemanError('Set a Try-it command in Project settings first.', 409);
      if (!['ready', 'stuck'].includes(task.state)) throw new ForemanError('Try it is available when this task is ready or stuck.', 409);
      if (!task.worktree) throw new ForemanError('This task needs a worktree before you can try it.', 409);
      // Typed commands run in a login shell, so they behave as they do in the owner's own terminal.
      const target = own ? { name: 'your command', full: `exec /bin/zsh -lic '${own.replaceAll("'", `'\\''`)}'` } : project.try!.find(target => target.name === input.target);
      if (!target) throw new ForemanError('Choose a Try-it target from Project settings.', 409);
      if (input.mode !== undefined && !['fast', 'full'].includes(input.mode)) throw new ForemanError('Choose fast or full for the Try-it mode.');
      if (input.mode === 'fast' && !target.fast) throw new ForemanError('This target has no fast command. Choose a full build.', 409);
      let dispose: Trying['dispose'];
      try {
        if (task.feature) {
          const signal = AbortSignal.timeout(60_000);
          const tip = await featureHead(project.repo, task.feature, signal);
          const common = await git(task.worktree, ['merge-base', tip, 'HEAD'], signal);
          if (common !== tip) {
            if (await git(task.worktree, ['status', '--porcelain'], signal)) throw new ForemanError('Save the story changes before trying it with the latest feature branch.', 409);
            const head = await git(task.worktree, ['rev-parse', 'HEAD'], signal);
            const copy = await temporaryCopy(this.store, project, 'feature-try');
            dispose = async () => { await removeCopy(this.store, project, { worktree: copy, force: true }).catch(() => {}); };
            const job = { store: this.store, project: project.id, rank: owner ? 0 : 2 };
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
        let native: string | undefined;
        if (input.mode !== 'full' && target.fast) {
          if (!task.base) throw new ForemanError('This task needs its base revision before choosing a Try-it mode.', 409);
          native = await nativeChange(project, task, cwd, target.native, AbortSignal.timeout(20000));
        }
        let mode: 'fast' | 'full' = input.force === true || input.mode === 'full' ? 'full' : target.fast && !native ? 'fast' : 'full';
        let reason = own ? `Running "${own.length > 80 ? own.slice(0, 77) + '…' : own}" in this task's copy of the code.` : mode === 'fast' ? "Loading this task's code into the app already on the simulator." : input.mode === 'full' ? 'Building the app because you asked for a full build.' : native ? `Building the app because this task changed native files (${native}).` : 'Building the app because this target has no fast command.';
        if (!own && target.fast && input.mode !== 'fast' && input.force !== true) {
          const fingerprint = await nativeFingerprint(project, target, tree, AbortSignal.timeout(30000));
          const installed = (await nativeBuilds(this.store, project))[target.name];
          if (installed?.hash === fingerprint.hash) {
            mode = 'fast'; reason = `This task changes nothing native since the app on ${target.name} was built; loading its code into that app`;
          } else if (installed) {
            mode = 'full'; const paths = fingerprintDifferences(installed, fingerprint);
            reason = `Building because native inputs differ from the app on ${target.name}: ${paths.slice(0, 3).join(', ')}${paths.length > 3 ? ` (+${paths.length - 3} more)` : ''}`;
          }
        }
        await shareFiles(project, tree, text => this.#event(id, text));
        for (const ctx of this.#commands.values()) {
          if (ctx.id === id || ctx.value.mode === 'fast') {
            await this.#stop(ctx, ctx.id === id ? 'Stopped the previous Try-it command.' : 'Stopped trying this because you started trying another task.');
          }
        }
        let command = mode === 'fast' ? target.fast! : target.full;
        if (command.includes('{port}')) command = command.replaceAll('{port}', String(await tryPort()));
        const log = join(dirname(await this.store.taskFile(id)), 'try.log');
        const ctx: Trying = { id, own: Boolean(own), value: { since: new Date().toISOString(), running: true, output: '', target: target.name, mode, reason, command, cwd, log }, buffer: '', stopping: false, controller: new AbortController(), done: Promise.resolve(), pending: Promise.resolve() };
        ctx.dispose = dispose; dispose = undefined;
        this.#commands.set(id, ctx);
        const waiting = Promise.withResolvers<void>();
        ctx.launching = this.#launch(ctx, project, task, cwd, command, owner, waiting.resolve);
        // Return the first persisted wait or the started command, outside the manager lock.
        return { response: Promise.race([waiting.promise, ctx.launching]) };
      } finally { await dispose?.(); }
    }).then(async ({ response }) => { await response; return this.store.getTask(id); }).finally(() => { this.#starting--; });
  }
  async #launch(ctx: Trying, project: Project, task: Task, cwd: string, command: string, owner: boolean, waiting: () => void) {
    const reason = ctx.value.reason, signal = ctx.controller.signal;
    let acceptingWait = true;
    const onWait = async (text: string, holder = 'the Mac') => {
      if (!acceptingWait || signal.aborted || this.#commands.get(ctx.id) !== ctx) return;
      ctx.value.queued = true; ctx.value.waiting_for = holder; ctx.value.reason = text;
      await this.#save(ctx, text);
      waiting();
    };
    const resume = () => {
      ctx.value.queued = false; delete ctx.value.waiting_for;
      ctx.value.reason = reason;
    };
    try {
      const folder = await buildDirectory(this.store, project);
      if (ctx.value.mode === 'full') {
        ctx.release = await queueBuild(ctx.id, signal, undefined, {
          shadow: tryJob(this.store, project.id, ctx.value, owner), kind: owner ? 'try-owner' : 'task-check', label: 'a build for ' + ctx.id, resource: folder,
          capacity: (await this.store.readSettings()).heavy_at_once, onWait,
        }).ready;
        acceptingWait = false;
      }
      signal.throwIfAborted();
      resume();
      ctx.value.since = new Date().toISOString();
      await this.#save(ctx, reason);
      await writeFile(ctx.value.log!, '');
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
      let copy = task.worktree!, clean = false;
      let snapshot: Awaited<ReturnType<typeof syncBuildCopy>> | undefined;
      if (ctx.value.mode === 'full' && !ctx.own) {
        clean = (await buildSpeed(this.store, project)).next.clean;
        snapshot = await syncBuildCopy(this.store, project, task, signal); copy = snapshot.copy;
        cwd = await workdir(copy, project.subdir); ctx.value.cwd = cwd;
      }
      const prepared = await prepareCopy(this.store, project, copy, {
        slotHeld: Boolean(ctx.release), slot: ctx.release, kind: owner ? 'try-owner' : 'prepare', base: copy === task.worktree ? task.base : undefined,
        signal, taskId: ctx.id, onWait, log: async text => {
          if (signal.aborted) return;
          resume(); ctx.value.reason = text; await this.#save(ctx, text);
        },
      });
      resume();
      if (snapshot) await verifyBuildTree(copy, snapshot, signal);
      if (ctx.value.mode === 'full' && !ctx.own) {
        ctx.buffer += prepared.redone?.length ? `Redid: ${prepared.redone.join(', ')}.\n` : 'Reused packages and pods. Compiling only what changed.\n';
        if (clean) ctx.buffer += 'Clean build: no retained build copy or build products.\n';
        await appendFile(ctx.value.log!, ctx.buffer);
      }
      const target = project.try?.find(target => target.name === ctx.value.target);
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
      if (ctx.value.mode === 'full' && !command.includes('-derivedDataPath')) command = command.replace(/(^|[;&|]\s*)(\s*(?:xcrun\s+)?(?:[^\s;&|]*\/)?xcodebuild)\b/, '$1$2 -derivedDataPath "$FOREMAN_BUILD_DIR"');
      ctx.value.command = command;
      if (ctx.value.mode === 'fast') {
        ctx.untrack = await admitLight('try', 'Try it for ' + ctx.id, signal, onWait, undefined, tryJob(this.store, project.id, ctx.value, owner));
        acceptingWait = false;
        resume();
      }
      signal.throwIfAborted();
      const writer = createWriteStream(ctx.value.log!, { flags: 'a' });
      const written = finished(writer); written.catch(() => {});
      const started = Date.now();
      const child = heldCommand(command, cwd, { ...subscriptionEnvironment(), FOREMAN_BUILD_DIR: folder, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/false', SSH_ASKPASS: '/usr/bin/false', CI: '1' });
      const measured = trackJob(child, tryJob(this.store, project.id, ctx.value, owner));
      ctx.pid = child.pid;
      const output = (chunk: string) => {
        writer.write(chunk);
        ctx.buffer = (ctx.buffer + chunk).slice(-262144);
        if (!ctx.timer && !ctx.stopping) ctx.timer = setTimeout(() => { ctx.timer = undefined; void this.#save(ctx).catch(() => {}); }, 1000);
      };
      child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
      child.stdout.on('data', output); child.stderr.on('data', output);
      child.on('error', error => output(error.message));
      ctx.done = new Promise<void>(resolve => child.once('close', code => {
        clearTimeout(ctx.timer); writer.end();
        ctx.value.running = false; ctx.value.exit = code ?? 1;
        ctx.value.duration_ms = Date.now() - started;
        void written.then(async () => {
          await this.#save(ctx);
          if (code === 0 && fingerprint) await saveBuild(this.store, project, ctx.value.target!, ctx.value.duration_ms!, clean, fingerprint);
          if (ctx.value.mode === 'full') await this.store.writeProject({ ...await this.store.getProject(project.id), last_full_build_ms: ctx.value.duration_ms });
          if (!ctx.stopping) await this.#event(ctx.id, `Try it stopped: ${ctx.value.output.split('\n').filter(Boolean).at(-1) ?? 'The command exited.'}`);
        }).finally(async () => {
          await measured;
          await this.#finish(ctx);
          resolve();
        }).catch(() => {});
      }));
      ctx.value.pid = child.pid; ctx.value.identity = child.identity;
      try {
        if (ctx.release && child.pid) await markBuildPid(child.pid, child.identity, ctx.release);
        await this.#save(ctx);
        signal.throwIfAborted();
        child.stdin.end('start\n');
      } catch (error) { child.stdin.destroy(); if (child.pid) await stopCommand(child.pid); await ctx.done; throw error; }
    } catch (error) {
      acceptingWait = false;
      try {
        if (!signal.aborted) {
          resume();
          ctx.buffer += (ctx.buffer ? '\n' : '') + (error instanceof Error ? error.message : String(error));
          ctx.value.running = false; ctx.value.exit = 1;
          await appendFile(ctx.value.log!, ctx.buffer);
          await this.#save(ctx);
        }
      } finally { await this.#finish(ctx); }
    }
  }
  async #stop(ctx: Trying, text: string) {
    ctx.stopping = true; clearTimeout(ctx.timer);
    ctx.controller.abort();
    await ctx.launching;
    if (ctx.pid && processGroupAlive(ctx.pid)) await stopCommand(ctx.pid);
    await ctx.done;
    ctx.value.running = false; ctx.value.queued = false; delete ctx.value.waiting_for;
    ctx.value.reason = text;
    await this.#save(ctx, text);
    this.#commands.delete(ctx.id);
  }
  async stop(id: string): Promise<Task> {
    return this.#serial(async () => {
      const ctx = this.#commands.get(id);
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
