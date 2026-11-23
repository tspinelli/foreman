import { realpath, readFile, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { atomicWrite, ForemanError } from '../core/index.ts';
import type { ForemanStore } from '../core/index.ts';
import { git } from '../worker/git.ts';
import { smokeTest } from './smoke.ts';
import { subscriptionEnvironment } from '../worker/runner.ts';

type Receipt = { previous: string; since: string; updates: number; tasks: { id: string; title: string }[] };
type Update = { prior?: Receipt; updates?: number; since?: string; dismissed?: boolean; previous: string; current: string; project: string; tasks: { id: string; title: string }[]; restart: boolean; at: string; state: string; message?: string; recovery?: string; changed?: boolean; smoke?: { commit: string; error: string; fixes: string[] } };
type Options = { smoke?: typeof smokeTest; root?: string; enabled?: boolean; exit?: () => void; launchd?: () => Promise<boolean>; idle?: () => Promise<boolean>; releasing?: () => boolean; resume?: () => void };
export class SelfUpdate {
  store: ForemanStore; options: Options; root: string; enabled: boolean;
  #project?: string; #state?: Update; #running = ''; #queue: Promise<unknown> = Promise.resolve(); #timer?: ReturnType<typeof setInterval>; #seen = new Set<string>();
  constructor(store: ForemanStore, options: Options = {}) {
    this.store = store; this.options = options;
    this.root = resolve(options.root ?? fileURLToPath(new URL('../../', import.meta.url)));
    this.enabled = options.enabled ?? (!process.env.NODE_TEST_CONTEXT && (!process.env.FOREMAN_PORT || process.env.FOREMAN_PORT === '4317') && (!process.env.FOREMAN_DATA || resolve(process.env.FOREMAN_DATA) === resolve(this.root, 'data')));
  }
  #git(args: string[]) { return git(this.root, args, AbortSignal.timeout(30000)); }
  #serial<T>(fn: () => Promise<T>): Promise<T> { const next = this.#queue.then(fn); this.#queue = next.catch(() => {}); return next; }
  async #self() {
    this.root = await realpath(await this.#git(['rev-parse', '--show-toplevel']));
    this.#project = undefined;
    for (const p of await this.store.listProjects()) { try { if (await realpath(p.repo) === this.root) { this.#project = p.id; return p; } } catch {} }
  }
  async #save(state: Update) {
    this.#state = state; await atomicWrite(await this.store.path('self-update.json'), JSON.stringify(state, null, 2) + '\n');
    this.store.changes.emit('change', { path: this.store.root + '/self-update.json' });
  }
  view() {
    const s = this.#state;
    return { self_project: this.#project, state: !this.enabled && s?.state !== 'applied' ? 'disabled' : s?.state, message: !this.enabled && s?.state !== 'applied' ? 'Self-update is off for this test copy of Foreman.' : s?.message,
      at: s?.at, since: s?.since, updates: s?.updates, dismissed: s?.dismissed, recovery: s?.recovery, failed: Boolean(s?.smoke),
      current: s?.current, previous: s?.previous, tasks: s?.tasks ?? [], actions: !this.enabled || !this.#project ? [] : [...(s?.state === 'available' ? ['apply'] : []), ...(s?.state === 'restart-pending' ? ['restart'] : []), ...(s?.changed && s.previous !== s.current && s.state !== 'available' ? ['go-back'] : [])] };
  }
  async start() {
    try {
      try { this.#state = JSON.parse(await readFile(await this.store.path('self-update.json'), 'utf8')); } catch (e: any) { if (e.code !== 'ENOENT') throw e; }
      if (!this.enabled) { if (this.#state?.state !== 'applied') this.#state = undefined; return; }
      await this.#self(); if (!this.#project) return;
      this.#running = await this.#git(['rev-parse', 'HEAD']);
      if (this.#state?.project !== this.#project) this.#state = undefined;
      if (this.#state && ['restarting', 'restart-pending'].includes(this.#state.state) && this.#running === this.#state.current) await this.#applied(this.#state);
      this.store.changes.on('change', this.#changed);
      this.#timer = setInterval(() => { void this.#serial(() => this.#maybeRestart()).catch(() => {}); }, 30000); this.#timer.unref();
      await this.check('startup');
    } catch { /* A failed update must never prevent Foreman from starting. */ }
  }
  stop() { clearInterval(this.#timer); this.store.changes.off('change', this.#changed); }
  #changed = (change: { taskId?: string }) => {
    if (!change.taskId) return;
    void (async () => { const t = await this.store.getTask(change.taskId!); if (t.project === this.#project && ['landed', 'done'].includes(t.state) && t.landed_commit && (!t.landing?.batch || t.landing.batch.members.at(-1) === t.id) && !this.#seen.has(t.landed_commit)) { this.#seen.add(t.landed_commit); await this.check('landed'); } })().catch(() => {});
  };
  async #applied(s: Update) {
    if (s.recovery) { await this.#save({ ...s, state: 'rolled-back', tasks: [], changed: false, at: new Date().toISOString(), message: `Foreman went back to ${s.current.slice(0, 7)}. ${s.recovery}` }); return; }
    const { prior, ...state } = s;
    const tasks = [...new Map([...(prior?.tasks ?? []), ...s.tasks].map(task => [task.id, task])).values()];
    const at = new Date().toISOString();
    const message = tasks.length === 1 ? `Now running: ${tasks[0].title}.` :
      tasks.length ? `${tasks.length} finished tasks are now running.` : 'The latest changes are now running.';
    await this.#save({ ...state, state: 'applied', tasks, previous: prior?.previous ?? s.previous, at, since: prior?.since ?? at,
      updates: (prior?.updates ?? 0) + 1, message: message + (s.restart ? '' : ' — refresh the page') });
  }
  dismiss() { return this.#serial(async () => {
    if (this.#state?.state === 'applied') await this.#save({ ...this.#state, dismissed: true });
    return this.view();
  }); }
  async #smoke(state: Update, lockChanged: boolean) {
    const signal = AbortSignal.timeout(45000);
    const folder = await mkdtemp(join(tmpdir(), 'foreman-smoke-code-'));
    const code = join(folder, 'candidate');
    let added = false;
    try {
      await this.#git(['worktree', 'add', '--detach', code, state.current]);
      added = true;
      if (lockChanged) await promisify(execFile)('npm', ['ci', '--ignore-scripts'], { cwd: code, signal, env: { ...subscriptionEnvironment(), npm_config_cache: await this.store.path('self-update-npm-cache'), npm_config_update_notifier: 'false' } });
      else await symlink(join(this.root, 'node_modules'), join(code, 'node_modules'), 'dir');
      await (this.options.smoke ?? smokeTest)({ code, data: this.store.root, project: state.project, task: state.tasks[0]?.id, signal });
    } finally {
      try { if (added) await this.#git(['worktree', 'remove', '--force', code]); }
      finally { await rm(folder, { recursive: true, force: true }); await this.#git(['worktree', 'prune']); }
    }
  }
  check(reason: string, force = false) { return this.#serial(async () => {
    if (!this.enabled) return this.view();
    let state = this.#state;
    try {
      const p = await this.#self(); if (!p) return this.view();
      const head = await this.#git(['rev-parse', 'HEAD']);
      state = { smoke: this.#state?.smoke, previous: head, current: head, project: p.id, tasks: [], restart: false, at: new Date().toISOString(), state: 'blocked' };
      let base = p.base ?? '';
      if (!base) try { base = (await this.#git(['symbolic-ref', 'refs/remotes/origin/HEAD'])).replace('refs/remotes/origin/', ''); } catch {}
      if (!base) for (const name of ['main', 'master']) { try { await this.#git(['show-ref', '--verify', `refs/heads/${name}`]); base = name; break; } catch {} }
      if (!base) throw new Error('No base branch was found. Set the base branch in Project settings.');
      const branch = await this.#git(['branch', '--show-current']);
      if (branch !== base && this.#state?.state === 'rolled-back' && this.#state.current === head) return this.view();
      let remote = 'origin'; try { remote = await this.#git(['config', '--get', `branch.${base}.remote`]); } catch {}
      if (remote === '.') throw new Error('The base branch has no remote. Configure its remote before updating.');
      try { await this.#git(['fetch', '--no-tags', remote, `refs/heads/${base}`]); } catch { throw new Error(`Could not fetch ${base}. Check the remote connection and try again.`); }
      const old = await this.#git(['rev-parse', 'HEAD']), current = await this.#git(['rev-parse', 'FETCH_HEAD']);
      state = { smoke: this.#state?.smoke, previous: old, current, project: p.id, tasks: [], restart: false, at: new Date().toISOString(), state: 'available' };
      let upToDate = false;
      try { await this.#git(['merge-base', '--is-ancestor', current, old]); upToDate = true; } catch {}
      if (upToDate) { if (!this.#state || ['available', 'blocked'].includes(this.#state.state)) await this.#save({ ...state, previous: this.#state?.previous ?? old, changed: this.#state?.changed, current: old, smoke: undefined, state: 'current', message: 'Foreman is up to date' }); await this.#maybeRestart(); return this.view(); }
      if (branch !== base) throw new Error(`Foreman is on ${branch || 'a detached commit'}, not ${base}. Switch back with git switch ${base} before updating.`);
      if (await this.#git(['status', '--porcelain'])) throw new Error('Foreman has uncommitted changes. Save or commit those changes before updating; nothing was discarded.');
      try { await this.#git(['merge-base', '--is-ancestor', old, current]); } catch { throw new Error(`Foreman has diverged from ${remote}/${base}. Reconcile the branches yourself before updating; nothing was merged.`); }
      const log = await this.#git(['log', '--format=%B', `${old}..${current}`]);
      for (const match of log.matchAll(/Foreman task ([\w-]+)/g)) { try { const t = await this.store.getTask(match[1]); if (!state.tasks.some(x => x.id === t.id)) state.tasks.push({ id: t.id, title: t.title }); } catch {} }
      const last = this.#state;
      state.prior = last?.state === 'applied' && !last.dismissed
        ? { previous: last.previous, since: last.since ?? last.at, updates: last.updates ?? 1, tasks: last.tasks }
        : last?.prior;
      if (!force && (await this.store.readSettings()).self_update_auto === false) {
        const message = 'An update is ready';
        const at = last?.state === 'available' && last.message === message && last.current === current ? last.at : state.at;
        await this.#save({ ...state, at, message }); return this.view();
      }
      const files = (await this.#git(['diff', '--name-only', `${old}..${current}`])).split('\n');
      try {
        if (!force && state.smoke?.commit === current) throw new Error(state.smoke.error);
        await this.#smoke(state, files.includes('package-lock.json'));
      } catch (error: any) {
        const detail = error.message;
        const fixes: string[] = [];
        for (const id of state.smoke?.fixes ?? []) {
          const repair = await this.store.getTask(id);
          if (!['done', 'landed', 'cancelled'].includes(repair.state)) fixes.push(id);
        }
        const landed = state.tasks[0];
        if (!fixes.length) {
          const task = landed && await this.store.getTask(landed.id);
          let request = `Foreman failed its start-up check at ${current}: ${detail}`;
          if (task) request += `\n\nThis came back after ${task.id} ("${task.title}") was done${task.landed_commit ? `, landed in ${task.landed_commit}` : ''}.\n\n${task.request}`;
          fixes.push((await this.store.createTask(p.id, { title: `Fix again: ${task?.title ?? 'Foreman update ' + current.slice(0, 7)}`, request })).id);
        }
        const titles = state.tasks.length > 1 ? `${state.tasks.length} tasks` : state.tasks[0]?.title || 'the latest changes';
        const applied = this.#state?.changed && this.#state.current === old ? this.#state : undefined;
        const pending = applied?.state === 'restart-pending';
        const running = this.#running || (pending ? applied.previous : old);
        await this.#save({ ...(applied ?? state), state: pending ? 'restart-pending' : 'blocked', smoke: { commit: current, error: detail, fixes },
          message: `Foreman did not update. The new version failed its start-up check after ${titles} landed: ${detail}. Foreman keeps running ${running.slice(0, 7)}.${fixes.length ? ' Created Fix again: ' + fixes.join(', ') + '.' : ''}` });
        return this.view();
      }
      if (await this.#git(['rev-parse', 'HEAD']) !== old || await this.#git(['branch', '--show-current']) !== base || await this.#git(['status', '--porcelain'])) throw new Error('The Foreman checkout changed during its start-up check. Check for updates again.');
      delete state.smoke;
      const pending = this.#state?.state === 'restart-pending' ? this.#state : undefined;
      state.previous = pending?.previous ?? old;
      state.tasks = [...(pending?.tasks ?? []), ...state.tasks.filter(t => !pending?.tasks.some(x => x.id === t.id))];
      state.restart = Boolean(pending || (this.#state?.smoke && !this.#state.changed && this.#state.restart)) || files.includes('package-lock.json') || files.some(f => f.startsWith('src/') && !f.startsWith('src/ui/'));
      // Save recovery information before changing the checkout or dependencies.
      await this.#save({ ...state, state: 'available', message: 'Applying Foreman update' });
      await this.#git(['merge', '--ff-only', current]);
      state.changed = true;
      if (files.includes('package-lock.json')) try { await promisify(execFile)('npm', ['ci', '--ignore-scripts'], { cwd: this.root, timeout: 300000, env: { ...process.env, npm_config_cache: await this.store.path('self-update-npm-cache'), npm_config_update_notifier: 'false' } }); } catch { throw new Error('Dependency installation failed. Run npm ci --ignore-scripts in the Foreman folder before restarting, or go back to the previous version.'); }
      if (state.restart) { await this.#save({ ...state, state: 'restart-pending', message: 'Update ready; Foreman will restart when the current work finishes' }); await this.#maybeRestart(); }
      else await this.#applied(state);
    } catch (error: any) {
      if (state) await this.#save({ ...state, ...(this.#state && this.#state.state !== 'available' ? { previous: this.#state.previous, tasks: this.#state.tasks, changed: state.changed || this.#state.changed } : {}), state: 'blocked', message: `Could not update Foreman: ${error.message}` });
    }
    return this.view();
  }); }
  maybeRestart() { return this.#serial(() => this.#maybeRestart()); }
  async #maybeRestart(force = false) {
    if (!this.enabled || !this.#project || this.#state?.state !== 'restart-pending') return;
    if (this.options.releasing?.()) { if (force) throw new ForemanError('Wait until the release or make finishes before restarting.', 409); return; }
    if (!await this.options.launchd?.()) { if (this.#state.smoke && !this.#state.recovery) return; await this.#save({ ...this.#state, message: `${this.#state.recovery ? this.#state.recovery + ' ' : ''}Restart Foreman to finish updating` }); return; }
    if (!force && !await this.options.idle?.()) return;
    if (this.options.releasing?.()) { this.options.resume?.(); if (force) throw new ForemanError('Wait until the release or make finishes before restarting.', 409); return; }
    try { await this.#save({ ...this.#state, state: 'restarting' });
      if (this.options.releasing?.()) { await this.#save({ ...this.#state, state: 'restart-pending' }); this.options.resume?.(); if (force) throw new ForemanError('Wait until the release or make finishes before restarting.', 409); return; }
      this.options.exit?.(); }
    catch (e) { this.options.resume?.(); throw e; }
  }
  restartNow() { return this.#serial(async () => { await this.#maybeRestart(true); return this.view(); }); }
  goBack() { return this.#serial(async () => {
    if (!this.enabled || !await this.#self() || !this.#state?.changed || !this.#state.previous) return this.view();
    if (this.options.releasing?.()) throw new ForemanError('Wait until the release or make finishes before going back.', 409);
    if (await this.#git(['status', '--porcelain'])) throw new ForemanError('Save or commit uncommitted changes before going back.', 409);
    const previous = this.#state.previous, branch = `foreman-previous-${previous.slice(0, 7)}-${Date.now()}`;
    const files = (await this.#git(['diff', '--name-only', `${previous}..HEAD`])).split('\n');
    await this.#git(['switch', '-c', branch, previous]);
    const p = await this.store.getProject(this.#project!);
    let base = p.base || '';
    if (!base) try { base = (await this.#git(['symbolic-ref', 'refs/remotes/origin/HEAD'])).replace('refs/remotes/origin/', ''); } catch {}
    if (!base) for (const name of ['main', 'master']) { try { await this.#git(['show-ref', '--verify', `refs/heads/${name}`]); base = name; break; } catch {} }
    await this.#save({ ...this.#state, current: previous, tasks: [], changed: false, restart: true, state: 'restart-pending', recovery: `Foreman now runs from branch ${branch}. Updates pause until you switch back to ${base || 'the base branch'} (git switch ${base || '<base>'}).`, message: `Foreman now runs from branch ${branch}. Updates pause until you switch back to ${base || 'the base branch'} (git switch ${base || '<base>'}). Restart Foreman to finish updating.` });
    if (files.includes('package-lock.json')) try { await promisify(execFile)('npm', ['ci', '--ignore-scripts'], { cwd: this.root, timeout: 300000, env: { ...process.env, npm_config_cache: await this.store.path('self-update-npm-cache'), npm_config_update_notifier: 'false' } }); } catch {
      await this.#save({ ...this.#state!, state: 'blocked', message: `${this.#state!.recovery} Dependency installation failed while going back. Run npm ci --ignore-scripts in the Foreman folder before restarting.` });
      return this.view();
    }
    await this.#maybeRestart(); return this.view();
  }); }
}
