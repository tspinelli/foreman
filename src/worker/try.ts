import { registerCleanupStop } from './cleanup.ts';
import { stripVTControlCharacters } from 'node:util';
import { basename, dirname, join } from 'node:path';
import { readFile, mkdir, writeFile, appendFile } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { finished } from 'node:stream/promises';
import { ForemanError } from '../core/index.ts';
import type { ForemanStore, Task, Action, Project } from '../core/index.ts';
import { tryPort } from '../core/repositories.ts';
import { shareFiles } from '../core/shared.ts';
import { changedFiles, workdir, git } from './git.ts';
import { subscriptionEnvironment, processGroupAlive } from './runner.ts';
import { prepareCopy, buildDirectory } from './preparation.ts';
import { heldCommand, ownsCommand, stopCommand, findBuilds } from './command.ts';
import { queueBuild, markBuildPid } from './build-queue.ts';
import { nativeDefaults, nativeMatch, dependencySections, syncBuildCopy, verifyBuildTree, nativeFingerprint, nativeBuilds, fingerprintDifferences, saveBuild, buildSpeed } from './build-copy.ts';
export { nativeDefaults } from './build-copy.ts';
interface Trying {
  id: string; pid?: number; value: NonNullable<Task['trying']>; buffer: string; stopping: boolean;
  controller?: AbortController; own?: boolean;
  release?: () => void;
  timer?: ReturnType<typeof setTimeout>; done: Promise<void>; pending: Promise<void>;
}
/** A single command group per Foreman server; independent of worker slots and budgets. */
export class TryManager {
  #active?: Trying;
  #build?: Trying;
  #waiting: { ctx: Trying; project: Project; task: Task; cwd: string; command: string }[] = [];
  #queue: Promise<unknown> = Promise.resolve();
  #closed = false;
  #starting = 0;
  readonly store: ForemanStore;
  constructor(store: ForemanStore) { this.store = store; registerCleanupStop(store, id => this.stop(id)); store.changes.on('before-transition', this.#action); }
  /** Adopt a surviving command only after checking its persisted ownership. */
  async recover(): Promise<void> {
    for (const task of await this.store.listTasks()) if (task.trying?.running) {
      const value = task.trying;
      if (value.queued) { await this.store.updateTask(task.id, t => ({ ...t, trying: { ...t.trying!, running: false, queued: false, reason: 'The waiting build was cancelled when Foreman restarted. Press Build again.' } })); continue; }
      const owned = await ownsCommand(value.pid, value.identity);
      if (owned) {
        const ctx: Trying = { id: task.id, pid: value.pid, value, buffer: value.output, stopping: false, done: Promise.resolve(), pending: Promise.resolve() };
        if (value.mode === 'full') { this.#build = ctx; ctx.release = await queueBuild(task.id, new AbortController().signal, value.pid).ready; await markBuildPid(value.pid!, value.identity); } else this.#active = ctx;
        ctx.value.reason = 'Still running from before Foreman restarted';
        await this.#save(ctx);
        ctx.done = (async () => {
          while (ctx.pid && processGroupAlive(ctx.pid)) await new Promise(r => setTimeout(r, 100));
          ctx.value.running = false;
          ctx.buffer += '\nThe command stopped after Foreman restarted. Press Try again if needed.';
          await this.#save(ctx);
          ctx.release?.();
          if (this.#active === ctx && !ctx.stopping) this.#active = undefined;
          if (this.#build === ctx && !ctx.stopping) { this.#build = undefined; void this.#serial(() => this.#drain()); }
        })();
      } else if (owned === undefined) {
        throw new ForemanError('Foreman could not verify the Try-it command. It may still be running.', 409);
      } else await this.store.updateTask(task.id, t => ({ ...t, trying: { ...t.trying!, running: false, output: t.trying!.output + '\nThe previous Try-it command is no longer running. Press Try again.' } }));
    }
  }
  get alive() { return Boolean(this.#starting || this.#waiting.length || [this.#active, this.#build].some(ctx => ctx && (!ctx.pid || processGroupAlive(ctx.pid)))); }
  #action = async (id: string, action: Action) => {
    if (['accept', 'accept-anyway', 'request-changes', 'retry', 'more-budget', 'cancel'].includes(action)) await this.stop(id);
  };
  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(fn); this.#queue = result.catch(() => {}); return result;
  }
  async #event(id: string, text: string) { await this.store.appendEvent(id, { t: new Date().toISOString(), type: 'try', text, data: {} }); }
  #save(ctx: Trying) {
    const output = stripVTControlCharacters(ctx.buffer).replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n$/, '').split('\n').slice(-300).join('\n');
    const value = { ...ctx.value, output }; ctx.value = value;
    ctx.pending = ctx.pending.then(async () => { await this.store.updateTask(ctx.id, task => ({ ...task, trying: value })); });
    return ctx.pending;
  }
  async start(id: string, input: any): Promise<Task> {
    this.#starting++;
    return this.#serial(async () => {
      if (this.#closed) throw new ForemanError('Foreman is shutting down.', 409);
      const task = await this.store.getTask(id), project = await this.store.getProject(task.project);
      const own = typeof input.command === 'string' ? input.command.trim() : ''; // a command the owner typed, run in this task's copy
      if (!own && !project.try?.length) throw new ForemanError('Set a Try-it command in Project settings first.', 409);
      if (!['ready', 'stuck'].includes(task.state)) throw new ForemanError('Try it is available when this task is ready or stuck.', 409);
      if (!task.worktree) throw new ForemanError('This task needs a worktree before you can try it.', 409);
      // Typed commands run in a login shell, so they behave as they do in the owner's own terminal.
      const target = own ? { name: 'your command', full: `exec /bin/zsh -lic '${own.replaceAll("'", `'\\''`)}'` } : project.try!.find(target => target.name === input.target);
      if (!target) throw new ForemanError('Choose a Try-it target from Project settings.', 409);
      if (input.mode !== undefined && !['fast', 'full'].includes(input.mode)) throw new ForemanError('Choose fast or full for the Try-it mode.');
      if (input.mode === 'fast' && !target.fast) throw new ForemanError('This target has no fast command. Choose a full build.', 409);
      let cwd: string;
      try { cwd = await workdir(task.worktree, project.subdir); } catch { throw new ForemanError('This task needs an existing worktree before you can try it.', 409); }
      let native: string | undefined;
      if (input.mode !== 'full' && target.fast) {
        if (!task.base) throw new ForemanError('This task needs its base revision before choosing a Try-it mode.', 409);
        const files = await changedFiles(task, project.subdir, AbortSignal.timeout(20000));
        files.push(...(await git(cwd, ['ls-files', '--others', '--exclude-standard', '-z'], AbortSignal.timeout(20000))).split('\0').filter(Boolean));
        for (const file of files) if ((target.native ?? nativeDefaults).some(pattern => nativeMatch(file, pattern))) {
          if (basename(file) === 'package.json' && !target.native) {
            try {
              const rootFile = join(project.subdir || '.', file);
              const before = JSON.parse(await git(task.worktree, ['show', `${task.base}:${rootFile}`], AbortSignal.timeout(20000)));
              const after = JSON.parse(await readFile(join(cwd, file), 'utf8'));
              const sections = dependencySections;
              if (sections.every(key => JSON.stringify(before[key]) === JSON.stringify(after[key]))) continue;
            } catch { /* Added, deleted or invalid package files require a full build. */ }
          }
          native = file; break;
        }
      }
      let mode: 'fast' | 'full' = input.force === true || input.mode === 'full' ? 'full' : target.fast && !native ? 'fast' : 'full';
      let reason = own ? `Running "${own.length > 80 ? own.slice(0, 77) + '…' : own}" in this task's copy of the code.` : mode === 'fast' ? "Loading this task's code into the app already on the simulator." : input.mode === 'full' ? 'Building the app because you asked for a full build.' : native ? `Building the app because this task changed native files (${native}).` : 'Building the app because this target has no fast command.';
      if (!own && target.fast && input.mode !== 'fast' && input.force !== true) {
        const fingerprint = await nativeFingerprint(project, target, task.worktree, AbortSignal.timeout(30000));
        const installed = (await nativeBuilds(this.store, project))[target.name];
        if (installed?.hash === fingerprint.hash) {
          mode = 'fast'; reason = `This task changes nothing native since the app on ${target.name} was built; loading its code into that app`;
        } else if (installed) {
          mode = 'full'; const paths = fingerprintDifferences(installed, fingerprint);
          reason = `Building because native inputs differ from the app on ${target.name}: ${paths.slice(0, 3).join(', ')}${paths.length > 3 ? ` (+${paths.length - 3} more)` : ''}`;
        }
      }
      await shareFiles(project, task.worktree, text => this.#event(id, text));
      if (this.#active) await this.#stop(this.#active.id === id ? 'Stopped the previous Try-it command.' : 'Stopped trying this because you started trying another task.');
      if (this.#build?.id === id) await this.#stop('Stopped the previous Try-it command.', this.#build);
      this.#waiting = this.#waiting.filter(entry => entry.ctx.id !== id);
      let command = mode === 'fast' ? target.fast! : target.full;
      if (command.includes('{port}')) command = command.replaceAll('{port}', String(await tryPort()));
      const log = join(dirname(await this.store.taskFile(id)), 'try.log');
      const ctx: Trying = { id, own: Boolean(own), value: { since: new Date().toISOString(), running: true, output: '', target: target.name, mode, reason, command, cwd, log }, buffer: '', stopping: false, controller: new AbortController(), done: Promise.resolve(), pending: Promise.resolve() };
      if (mode === 'full' && this.#build) {
        ctx.value.queued = true; ctx.value.waiting_for = this.#build.id;
        ctx.value.reason = `Waiting for ${this.#build.id}'s build to finish`;
        this.#waiting.push({ ctx, project, task, cwd, command });
        await this.#save(ctx); await this.#event(id, ctx.value.reason);
      } else await this.#launch(ctx, project, task, cwd, command);
      return this.store.getTask(id);
    }).finally(() => { this.#starting--; });
  }
  async #launch(ctx: Trying, project: Project, task: Task, cwd: string, command: string) {
    if (ctx.value.mode === 'full') this.#build = ctx; else this.#active = ctx;
    if (ctx.value.mode === 'full' && !ctx.release) {
      const slot = queueBuild(ctx.id, ctx.controller!.signal);
      const state = await Promise.race([slot.ready.then(release => ({ release })), slot.waiting.then(waitingFor => ({ waitingFor }))]);
      if ('waitingFor' in state) {
        ctx.value.queued = true; ctx.value.waiting_for = state.waitingFor;
        ctx.value.reason = `Waiting for ${state.waitingFor}'s build to finish`;
        await this.#save(ctx); await this.#event(ctx.id, ctx.value.reason);
        void slot.ready.then(release => {
          ctx.release = release;
          if (ctx.stopping || this.#closed) { release(); return; }
          void this.#serial(() => this.#launch(ctx, project, task, cwd, command));
        }).catch(() => {});
        return;
      }
      ctx.release = state.release;
    }
    if (ctx.value.queued) ctx.value.reason = 'Building the app after waiting for the earlier build.';
    ctx.value.queued = false; delete ctx.value.waiting_for;
    ctx.value.since = new Date().toISOString();
    await this.#save(ctx); await this.#event(ctx.id, ctx.value.reason);
    try {
      await writeFile(ctx.value.log!, '');
      const reason = ctx.value.reason;
      const folder = await buildDirectory(this.store, project);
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
        snapshot = await syncBuildCopy(this.store, project, task, ctx.controller!.signal); copy = snapshot.copy;
        cwd = await workdir(copy, project.subdir); ctx.value.cwd = cwd;
      }
      const prepared = await prepareCopy(this.store, project, copy, { base: copy === task.worktree ? task.base : undefined, signal: ctx.controller?.signal, taskId: ctx.id, log: async text => { ctx.value.reason = text; await this.#save(ctx); await this.#event(ctx.id, text); } });
      if (snapshot) await verifyBuildTree(copy, snapshot, ctx.controller!.signal);
      ctx.value.reason = reason;
      if (ctx.value.mode === 'full' && !ctx.own) {
        ctx.buffer += prepared.redone?.length ? `Redid: ${prepared.redone.join(', ')}.\n` : 'Reused packages and pods. Compiling only what changed.\n';
        if (clean) ctx.buffer += 'Clean build: no retained build copy or build products.\n';
        await appendFile(ctx.value.log!, ctx.buffer);
      }
      const target = project.try?.find(target => target.name === ctx.value.target);
      const fingerprint = ctx.value.mode === 'full' && !ctx.own && target ? await nativeFingerprint(project, target, copy, ctx.controller!.signal) : undefined;
      await mkdir(folder, { recursive: true });
      if (ctx.value.mode === 'full' && !command.includes('-derivedDataPath')) command = command.replace(/(^|[;&|]\s*)(\s*(?:xcrun\s+)?(?:[^\s;&|]*\/)?xcodebuild)\b/, '$1$2 -derivedDataPath "$FOREMAN_BUILD_DIR"');
      ctx.value.command = command;
      if (ctx.controller?.signal.aborted) throw new Error('Stopped preparing this task.');
      const writer = createWriteStream(ctx.value.log!, { flags: 'a' });
      const written = finished(writer); written.catch(() => {});
      const started = Date.now();
      const child = heldCommand(command, cwd, { ...subscriptionEnvironment(), FOREMAN_BUILD_DIR: folder, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/false', SSH_ASKPASS: '/usr/bin/false', CI: '1' });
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
        }).finally(() => {
          ctx.release?.();
          if (this.#active === ctx && !ctx.stopping) this.#active = undefined;
          if (this.#build === ctx && !ctx.stopping) { this.#build = undefined; void this.#serial(() => this.#drain()); }
          resolve();
        }).catch(() => {});
      }));
      ctx.value.pid = child.pid; ctx.value.identity = child.identity;
      try { if (ctx.value.mode === 'full' && child.pid) await markBuildPid(child.pid, child.identity); await this.#save(ctx); child.stdin.end('start\n'); }
      catch (error) { child.stdin.destroy(); if (child.pid) await stopCommand(child.pid); await ctx.done; throw error; }
    } catch (error) {
      ctx.buffer += (ctx.buffer ? '\n' : '') + (error instanceof Error ? error.message : String(error));
      ctx.value.running = false; ctx.value.exit = 1;
      ctx.release?.();
      await appendFile(ctx.value.log!, ctx.buffer);
      await this.#save(ctx);
      if (this.#active === ctx) this.#active = undefined;
      if (this.#build === ctx) { this.#build = undefined; void this.#serial(() => this.#drain()); }
    }
  }
  async #drain() {
    if (this.#closed || this.#build) return;
    const next = this.#waiting.shift();
    if (next) {
      next.ctx.value.reason = 'Building the app after waiting for the earlier build.';
      await this.#launch(next.ctx, next.project, next.task, next.cwd, next.command);
      for (const { ctx } of this.#waiting) {
        ctx.value.waiting_for = next.ctx.id; ctx.value.reason = `Waiting for ${next.ctx.id}'s build to finish`;
        await this.#save(ctx);
      }
    }
  }
  async #stop(text = 'Stopped trying this task.', ctx = this.#active) {
    if (!ctx) return;
    ctx.stopping = true; clearTimeout(ctx.timer);
    ctx.controller?.abort();
    if (ctx.pid) await stopCommand(ctx.pid);
    await ctx.done;
    ctx.release?.();
    if (ctx.value.running) { ctx.value.running = false; ctx.value.queued = false; await this.#save(ctx); }
    await this.#event(ctx.id, text);
    if (this.#active === ctx) this.#active = undefined;
    if (this.#build === ctx) this.#build = undefined;
  }
  async stop(id: string): Promise<Task> {
    for (const ctx of [this.#active, this.#build]) if (ctx?.id === id) ctx.controller?.abort();
    return this.#serial(async () => {
    const waiting = this.#waiting.findIndex(entry => entry.ctx.id === id);
    if (waiting !== -1) {
      const [{ ctx }] = this.#waiting.splice(waiting, 1);
      ctx.value.running = false; ctx.value.queued = false; ctx.value.reason = 'Stopped the waiting build.';
      await this.#save(ctx);
    }
    if (this.#active?.id === id) await this.#stop();
    if (this.#build?.id === id) await this.#stop('Stopped trying this task.', this.#build);
    await this.#drain();
    return this.store.getTask(id);
  }); }
  async close() {
    this.#closed = true; this.store.changes.off('before-transition', this.#action);
    this.#active?.controller?.abort(); this.#build?.controller?.abort();
    await this.#serial(async () => {
      for (const { ctx } of this.#waiting.splice(0)) { ctx.value.running = false; ctx.value.queued = false; ctx.value.reason = 'Stopped the waiting build because Foreman shut down.'; await this.#save(ctx); }
      await this.#stop('Stopped trying this because Foreman shut down.');
      await this.#stop('Stopped trying this because Foreman shut down.', this.#build);
    });
  }
}
