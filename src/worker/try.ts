import { stripVTControlCharacters } from 'node:util';
import { matchesGlob, basename } from 'node:path';
import { ForemanError } from '../core/index.ts';
import type { ForemanStore, Task, Action } from '../core/index.ts';
import { tryPort } from '../core/repositories.ts';
import { shareFiles } from '../core/shared.ts';
import { changedFiles, workdir, git } from './git.ts';
import { subscriptionEnvironment, processGroupAlive } from './runner.ts';
import { heldCommand, ownsCommand, stopCommand } from './command.ts';
const nativeDefaults = ['ios/', 'android/', 'Podfile', 'app.json', 'app.config.*', 'eas.json', 'package.json', 'package-lock.json', 'patches/', 'plugins/', '*.entitlements', 'Info.plist'];
const nativeMatch = (file: string, pattern: string) => pattern.endsWith('/') ? file.startsWith(pattern) || file.includes('/' + pattern) : matchesGlob(file, pattern) || matchesGlob(basename(file), pattern) || file.includes(pattern);
interface Trying {
  id: string; pid?: number; value: NonNullable<Task['trying']>; buffer: string; stopping: boolean;
  timer?: ReturnType<typeof setTimeout>; done: Promise<void>; pending: Promise<void>;
}
/** A single command group per Foreman server; independent of worker slots and budgets. */
export class TryManager {
  #active?: Trying;
  #queue: Promise<unknown> = Promise.resolve();
  #closed = false;
  #starting = 0;
  readonly store: ForemanStore;
  constructor(store: ForemanStore) { this.store = store; store.changes.on('before-transition', this.#action); }
  /** Adopt a surviving command only after checking its persisted ownership. */
  async recover(): Promise<void> {
    for (const task of await this.store.listTasks()) if (task.trying?.running) {
      const value = task.trying;
      const owned = await ownsCommand(value.pid, value.identity);
      if (owned) {
        const ctx: Trying = { id: task.id, pid: value.pid, value, buffer: value.output, stopping: false, done: Promise.resolve(), pending: Promise.resolve() };
        this.#active = ctx;
        ctx.value.reason = 'Still running from before Foreman restarted';
        await this.#save(ctx);
        ctx.done = (async () => {
          while (ctx.pid && processGroupAlive(ctx.pid)) await new Promise(r => setTimeout(r, 100));
          ctx.value.running = false;
          ctx.buffer += '\nThe command stopped after Foreman restarted. Press Try again if needed.';
          await this.#save(ctx);
          if (this.#active === ctx && !ctx.stopping) this.#active = undefined;
        })();
      } else if (owned === undefined) {
        throw new ForemanError('Foreman could not verify the Try-it command. It may still be running.', 409);
      } else await this.store.updateTask(task.id, t => ({ ...t, trying: { ...t.trying!, running: false, output: t.trying!.output + '\nThe previous Try-it command is no longer running. Press Try again.' } }));
    }
  }
  get alive() { return Boolean(this.#starting || (this.#active && (!this.#active.pid || processGroupAlive(this.#active.pid)))); }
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
      if (!input.mode && target.fast) {
        if (!task.base) throw new ForemanError('This task needs its base revision before choosing a Try-it mode.', 409);
        const files = await changedFiles(task, project.subdir, AbortSignal.timeout(20000));
        files.push(...(await git(cwd, ['ls-files', '--others', '--exclude-standard', '-z'], AbortSignal.timeout(20000))).split('\0').filter(Boolean));
        native = files.find(file => (target.native ?? nativeDefaults).some(pattern => nativeMatch(file, pattern)));
      }
      const mode = input.mode ?? (target.fast && !native ? 'fast' : 'full');
      const reason = own ? `Running "${own.length > 80 ? own.slice(0, 77) + '…' : own}" in this task's copy of the code.` : mode === 'fast' ? "Loading this task's code into the app already on the simulator." : input.mode === 'full' ? 'Building the app because you asked for a full build.' : native ? `Building the app because this task changed native files (${native}).` : 'Building the app because this target has no fast command.';
      await shareFiles(project, task.worktree, text => this.#event(id, text));
      if (this.#active) await this.#stop(this.#active.id === id ? 'Stopped the previous Try-it command.' : 'Stopped trying this because you started trying another task.');
      let command = mode === 'fast' ? target.fast! : target.full;
      if (command.includes('{port}')) command = command.replaceAll('{port}', String(await tryPort()));
      const ctx: Trying = { id, value: { since: new Date().toISOString(), running: true, output: '', target: target.name, mode, reason }, buffer: '', stopping: false, done: Promise.resolve(), pending: Promise.resolve() };
      this.#active = ctx;
      await this.#save(ctx); await this.#event(id, reason);
      const child = heldCommand(command, cwd, { ...subscriptionEnvironment(), GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/false', SSH_ASKPASS: '/usr/bin/false', CI: '1' });
      ctx.pid = child.pid;
      const output = (chunk: string) => {
        ctx.buffer = (ctx.buffer + chunk).slice(-262144);
        if (!ctx.timer && !ctx.stopping) ctx.timer = setTimeout(() => { ctx.timer = undefined; void this.#save(ctx).catch(() => {}); }, 1000);
      };
      child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
      child.stdout.on('data', output); child.stderr.on('data', output);
      child.on('error', error => output(error.message));
      ctx.done = new Promise<void>(resolve => child.once('close', () => {
        clearTimeout(ctx.timer);
        ctx.value.running = false;
        void this.#save(ctx).then(async () => {
          if (!ctx.stopping) await this.#event(id, `Try it stopped: ${ctx.value.output.split('\n').filter(Boolean).at(-1) ?? 'The command exited.'}`);
        }).finally(() => { if (this.#active === ctx && !ctx.stopping) this.#active = undefined; resolve(); }).catch(() => {});
      }));
      ctx.value.pid = child.pid; ctx.value.identity = child.identity;
      try { await this.#save(ctx); child.stdin.end('start\n'); }
      catch (error) { child.stdin.destroy(); if (child.pid) await stopCommand(child.pid); await ctx.done; throw error; }
      return this.store.getTask(id);
    }).finally(() => { this.#starting--; });
  }
  async #stop(text = 'Stopped trying this task.') {
    const ctx = this.#active; if (!ctx) return;
    ctx.stopping = true; clearTimeout(ctx.timer);
    const kill = (signal: NodeJS.Signals) => { if (ctx.pid) try { process.kill(-ctx.pid, signal); } catch {} };
    kill('SIGTERM');
    const end = Date.now() + 5000;
    while (ctx.pid && processGroupAlive(ctx.pid) && Date.now() < end) await new Promise(r => setTimeout(r, 25));
    if (ctx.pid && processGroupAlive(ctx.pid)) kill('SIGKILL');
    await ctx.done;
    await this.#event(ctx.id, text); this.#active = undefined;
  }
  async stop(id: string): Promise<Task> { return this.#serial(async () => { if (this.#active?.id === id) await this.#stop(); return this.store.getTask(id); }); }
  async close() { this.#closed = true; this.store.changes.off('before-transition', this.#action); await this.#serial(() => this.#stop('Stopped trying this because Foreman shut down.')); }
}
