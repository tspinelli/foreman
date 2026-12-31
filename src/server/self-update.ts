import { postNotice } from '../core/task-notices.ts';
import { nodeExecutable, NodeRuntimeRemoved } from '../core/node-runtime.ts';
import { realpath, readFile, mkdtemp, rm, symlink } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { atomicWrite, ForemanError } from '../core/index.ts';
import type { ForemanStore } from '../core/index.ts';
import { git } from '../worker/git.ts';
import { CandidateCrash, installSmokeDependencies, SmokeNotRun, smokeTest } from './smoke.ts';
import { macBusy, oldCopyTimeout, SmokeRetry, waitingForMac } from './smoke-gate.ts';
import { Environment, environmentFailure, noteEnvironment } from '../worker/environment.ts';
import { subscriptionEnvironment } from '../worker/runner.ts';
import type { RunningCheck } from '../worker/build-queue.ts';

type Receipt = { previous: string; since: string; updates: number; tasks: { id: string; title: string }[] };
type Update = { pending_since?: string; pending_latest?: string; pending_changes?: number; restart_requested?: boolean; restart_notice?: string; prior?: Receipt; updates?: number; since?: string; dismissed?: boolean; previous: string; current: string; project: string; tasks: { id: string; title: string }[]; restart: boolean; at: string; state: string; message?: string; recovery?: string; changed?: boolean; smoke?: { commit: string; error: string; fixes: string[] } };
type Options = { smoke?: typeof smokeTest; machineBusy?: () => Promise<boolean>; root?: string; enabled?: boolean; exit?: (reexec?: boolean, node?: string) => void;
  waitForDownload?: () => Promise<void> | undefined;
  reexec?: boolean; launchd?: () => Promise<boolean>; idle?: (urgent: boolean) => Promise<boolean>; releasing?: () => boolean; restartBlocked?: () => string | undefined; restartBusy?: () => boolean; restartWork?: () => RunningCheck[]; resume?: () => void; refreshUi?: () => void };
const minute = 60000;
const restartWait = 5 * minute;
const minimumCheckLimit = 60 * minute;
const checkMargin = 15 * minute;
const checkHistoryWindow = 7 * 24 * 60 * minute;
const landingQuiet = 60000;
async function checkLimit(store: ForemanStore, project?: string) {
  if (!project) return minimumCheckLimit;
  const now = Date.now(), since = now - checkHistoryWindow;
  const tasks = await store.listTaskSummaries(project, ({ id }) => id);
  let longest = 0;
  for (const id of tasks) {
    const starts = new Map<string, number>();
    for (const { type, t, data } of await store.readEvents(id)) {
      if (typeof data.command !== 'string' || !['task-check', 'landing-check', 'landing-batch'].includes(String(data.origin))) continue;
      const at = Date.parse(t);
      if (type === 'stage-command-start') starts.set(data.command, at);
      if (type === 'stage-command-end') {
        const started = starts.get(data.command);
        if (started !== undefined && at >= since && at <= now && at >= started) longest = Math.max(longest, at - started);
        starts.delete(data.command);
      }
    }
  }
  return Math.max(minimumCheckLimit, longest + checkMargin);
}
function scratchUpdates(root: string) {
  const { FOREMAN_SELF_UPDATE, FOREMAN_DATA, FOREMAN_PORT } = process.env;
  if (FOREMAN_SELF_UPDATE !== 'on' || !FOREMAN_DATA || !FOREMAN_PORT || Number(FOREMAN_PORT) === 4317) return false;
  try {
    const temp = realpathSync(tmpdir());
    return [root, FOREMAN_DATA].every(folder => {
      const path = relative(temp, realpathSync(folder));
      return path && path !== '..' && !path.startsWith('../') && !isAbsolute(path);
    });
  } catch { return false; }
}
export function reexecNode(node = nodeExecutable()) {
  const sameNode = node === process.execPath;
  const env = sameNode ? process.env : { ...process.env,
    PATH: [dirname(node), process.env.PATH].filter(Boolean).join(delimiter) };
  process.execve!(node, [sameNode ? process.argv0 : node, ...process.execArgv, ...process.argv.slice(1)], env);
}
export class SelfUpdate {
  store: ForemanStore; options: Options; root: string; enabled: boolean;
  #project?: string; #state?: Update; #running = ''; #queue: Promise<unknown> = Promise.resolve(); #timer?: ReturnType<typeof setInterval>; #seen = new Set<string>();
  #pending = 0;
  #restartTick = false;
  #checkingRestart = false;
  #restartCheckoutChanged = false;
  #checkLimits = new Map<string, number>();
  #checkWait?: { pendingSince: string; finishedAt?: number };
  #smokeRetry = new SmokeRetry();
  constructor(store: ForemanStore, options: Options = {}) {
    this.store = store; this.options = options;
    this.root = resolve(options.root ?? fileURLToPath(new URL('../../', import.meta.url)));
    this.enabled = options.enabled ?? (!process.env.NODE_TEST_CONTEXT && (scratchUpdates(this.root) ||
      (!process.env.FOREMAN_PORT || process.env.FOREMAN_PORT === '4317') && (!process.env.FOREMAN_DATA || resolve(process.env.FOREMAN_DATA) === resolve(this.root, 'data'))));
  }
  #git(args: string[]) { return git(this.root, args, AbortSignal.timeout(30000)); }
  get inProgress() { return this.#pending > 0; }
  #serial<T>(fn: () => Promise<T>): Promise<T> {
    this.#pending++;
    const next = this.#queue.then(fn).finally(() => { this.#pending--; });
    this.#queue = next.catch(() => {});
    return next;
  }
  async #self() {
    this.root = await realpath(await this.#git(['rev-parse', '--show-toplevel']));
    this.#project = undefined;
    for (const p of await this.store.listProjects()) { try { if (await realpath(p.repo) === this.root) { this.#project = p.id; return p; } } catch {} }
  }
  async #save(state: Update) {
    this.#state = state; await atomicWrite(await this.store.path('self-update.json'), JSON.stringify(state, null, 2) + '\n');
    this.store.changes.emit('change', { path: this.store.root + '/self-update.json' });
  }
  holdsChecks() {
    const state = this.#state;
    if (!this.enabled || this.#restartBlocked()) return false;
    if (this.#checkingRestart) return true;
    return Boolean(state && !state.message?.endsWith('Restart Foreman to finish updating') && (state.state === 'restarting' || state.state === 'restart-pending' && !this.#restartCheckoutChanged
      || state.state === 'available' && state.pending_since && state.message === 'Applying Foreman update'));
  }
  view() {
    const s = this.#state;
    const pending = s?.state === 'restart-pending';
    const count = s?.pending_changes ?? s?.tasks.length ?? 0;
    const changes = count === 1 ? '1 landed change' : `${count} landed changes`;
    let message = s?.message;
    if (pending && this.#restartCheckoutChanged) {
      message = 'Foreman cannot restart from its current checkout. Switch back to the updated checkout to finish updating.';
    } else if (pending && this.#runningChecks().some(check => !this.#checkExpired(check)) && !this.#restartBlocked()) {
      message = `Foreman is waiting for the running check to finish before restarting to pick up ${changes}.` +
        (s.recovery || s.smoke ? ` ${s.message ?? ''}` : '');
    } else if (pending && !s.recovery && !message?.includes('Restart Foreman to finish updating')) {
      const remaining = this.#restartDeadline(s) - Date.now();
      const blocked = this.#restartBlocked();
      const timing = blocked ? `Foreman will restart after ${blocked.includes('Try it') ? 'Try it' : blocked.includes('project download') ? 'the project download' : 'the release or make'} finishes`
        : !s.restart_requested && remaining > 0 ? `Restarting in about ${Math.ceil(remaining / minute)} min` : 'Restarting as soon as possible';
      const sooner = !blocked && !s.restart_requested && remaining > 0 ? ' Foreman can restart sooner between steps.' : '';
      message = `${timing} to pick up ${changes}.${sooner}` + (s.smoke ? ` ${s.message ?? ''}` : '');
    }
    return { self_project: this.#project, state: !this.enabled && s?.state !== 'applied' ? 'disabled' : s?.state, message: !this.enabled && s?.state !== 'applied' ? 'Self-update is off for this test copy of Foreman.' : message,
      restart_notice: s?.restart_notice, at: s?.at, since: s?.since, updates: s?.updates, dismissed: s?.dismissed, recovery: s?.recovery, failed: s?.state !== 'waiting' && Boolean(s?.smoke),
      current: s?.current, previous: s?.previous, tasks: s?.tasks ?? [], actions: !this.enabled || !this.#project ? [] : [
        ...(s?.state === 'available' || s?.state === 'waiting' ? ['apply'] : []), ...(s?.state === 'restart-pending' ? ['restart'] : []),
        ...(s?.changed && s.previous !== s.current && s.state !== 'available' ? ['go-back'] : [])] };
  }
  async start() {
    try {
      try { this.#state = JSON.parse(await readFile(await this.store.path('self-update.json'), 'utf8')); } catch (e: any) { if (e.code !== 'ENOENT') throw e; }
      if (!this.enabled) { if (this.#state?.state !== 'applied') this.#state = undefined; return; }
      await this.#self(); if (!this.#project) return;
      if (this.#smokeRetry.stopped) this.#smokeRetry = new SmokeRetry();
      this.#running = await this.#git(['rev-parse', 'HEAD']);
      if (this.#state?.project !== this.#project) this.#state = undefined;
      if (this.#state && ['restarting', 'restart-pending'].includes(this.#state.state) && this.#running === this.#state.current) await this.#applied(this.#state);
      this.store.changes.on('change', this.#changed);
      let message = this.view().message;
      this.#timer = setInterval(() => {
        const next = this.view().message;
        if (next !== message) {
          message = next;
          this.store.changes.emit('change', { path: this.store.root + '/self-update.json' });
        }
        if (this.#state?.state !== 'restart-pending' || this.#restartTick) return;
        this.#restartTick = true;
        void this.maybeRestart().catch(() => {}).finally(() => { this.#restartTick = false; });
      }, 1000); this.#timer.unref();
      await this.check('startup');
    } catch { /* A failed update must never prevent Foreman from starting. */ }
  }
  stop() { clearInterval(this.#timer); this.#smokeRetry.stop(); this.store.changes.off('change', this.#changed); }
  #changed = (change: { taskId?: string }) => {
    if (!change.taskId) return;
    void (async () => { const t = await this.store.getTask(change.taskId!); if (t.project === this.#project && ['landed', 'done'].includes(t.state) && t.landed_commit && (!t.landing?.batch || t.landing.batch.members.at(-1) === t.id) && !this.#seen.has(t.landed_commit)) { this.#seen.add(t.landed_commit); await this.check('landed'); } })().catch(() => {});
  };
  async #applied(s: Update) {
    if (s.recovery) { await this.#save({ ...s, state: 'rolled-back', tasks: [], changed: false, at: new Date().toISOString(), message: `Foreman went back to ${s.current.slice(0, 7)}. ${s.recovery}` }); return; }
    const { prior, pending_since, pending_latest, pending_changes, restart_requested, ...state } = s;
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
    const folder = await mkdtemp(join(tmpdir(), 'foreman-smoke-code-'));
    const code = join(folder, 'candidate');
    let added = false, failed = false;
    try {
      await this.#git(['worktree', 'add', '--detach', code, state.current]);
      added = true;
      if (lockChanged) {
        const env = { ...subscriptionEnvironment(), npm_config_cache: await this.store.path('cache', 'self-update-npm-cache'), npm_config_update_notifier: 'false' };
        await installSmokeDependencies(code, env);
      } else await symlink(join(this.root, 'node_modules'), join(code, 'node_modules'), 'dir');
      await (this.options.smoke ?? smokeTest)({ code, data: this.store.root, project: state.project, task: state.tasks[0]?.id });
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      try {
        try { if (added) await this.#git(['worktree', 'remove', '--force', code]); }
        finally { await rm(folder, { recursive: true, force: true }); await this.#git(['worktree', 'prune']); }
      } catch (error) {
        // Keep the check's timeout or failure when cleanup also fails.
        if (!failed) throw error;
      }
    }
  }
  async #waitForSmoke(state: Update, checkout: string, message: string) {
    const last = this.#state;
    if (last?.state !== 'restart-pending') {
      await this.#save({ ...state, current: checkout, previous: last?.changed ? last.previous : state.previous, changed: last?.changed, state: 'waiting', message });
    }
    this.#smokeRetry.schedule(() => { void this.check('smoke-retry').catch(() => {}); });
    return this.view();
  }
  check(reason: string, force = false) { return this.#serial(async () => {
    if (!this.enabled) return this.view();
    await this.options.waitForDownload?.();
    if (reason === 'smoke-retry' && (this.#smokeRetry.stopped || this.#state?.recovery || !['waiting', 'restart-pending'].includes(this.#state?.state ?? ''))) return this.view();
    this.#checkingRestart = reason === 'landed';
    const previousPending = this.#state?.state === 'restart-pending' ? this.#state : undefined;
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
      const checkout = await this.#git(['rev-parse', 'HEAD']), fetched = await this.#git(['rev-parse', 'FETCH_HEAD']);
      let old = checkout, current = fetched;
      const known = previousPending?.current ?? this.#running;
      if (branch === base && known && known !== checkout) {
        await this.#git(['merge-base', '--is-ancestor', known, checkout]);
        // The checkout can already contain a landing while this process still runs the old version.
        old = known;
        current = checkout;
      }
      state = { smoke: this.#state?.smoke, previous: old, current, project: p.id, tasks: [], restart: false, at: new Date().toISOString(), state: 'available' };
      let upToDate = false;
      try { await this.#git(['merge-base', '--is-ancestor', current, old]); upToDate = true; } catch {}
      if (upToDate) {
        this.#smokeRetry.reset();
        if (!this.#state || ['available', 'blocked', 'waiting'].includes(this.#state.state)) {
          await this.#save({ ...state, previous: this.#state?.previous ?? old, changed: this.#state?.changed, current: old, smoke: undefined, state: 'current', message: 'Foreman is up to date' });
        }
        await this.#maybeRestart(); return this.view();
      }
      if (branch !== base) throw new Error(`Foreman is on ${branch || 'a detached commit'}, not ${base}. Switch back with git switch ${base} before updating.`);
      if (await this.#git(['status', '--porcelain'])) throw new Error('Foreman has uncommitted changes. Save or commit those changes before updating; nothing was discarded.');
      try { await this.#git(['merge-base', '--is-ancestor', old, current]); } catch { throw new Error(`Foreman has diverged from ${remote}/${base}. Reconcile the branches yourself before updating; nothing was merged.`); }
      const log = await this.#git(['log', '--format=%B', `${old}..${current}`]);
      for (const match of log.matchAll(/Foreman task ([\w-]+)/g)) { try { const t = await this.store.getTask(match[1]); if (!state.tasks.some(x => x.id === t.id)) state.tasks.push({ id: t.id, title: t.title }); } catch {} }
      const last = this.#state;
      state.prior = last?.state === 'applied' && !last.dismissed
        ? { previous: last.previous, since: last.since ?? last.at, updates: last.updates ?? 1, tasks: last.tasks }
        : last?.prior;
      if (oldCopyTimeout(state.smoke?.error)) delete state.smoke;
      this.#smokeRetry.begin(current, force);
      if (!this.#smokeRetry.manual && checkout !== current && (await this.store.readSettings()).self_update_auto === false) {
        this.#smokeRetry.clear();
        if (previousPending) { await this.#maybeRestart(); return this.view(); }
        const message = 'An update is ready';
        const at = last?.state === 'available' && last.message === message && last.current === current ? last.at : state.at;
        await this.#save({ ...state, at, message }); return this.view();
      }
      const files = (await this.#git(['diff', '--name-only', '--no-renames', '-z', `${old}..${current}`])).split('\0');
      const restart = Boolean(previousPending || (this.#state?.smoke && !this.#state.changed && this.#state.restart)) || files.some(f => f === 'package.json' || f === 'package-lock.json' || f.startsWith('src/') && !f.startsWith('src/ui/'));
      // Close admission before the smoke test and dependency install can race the next landing.
      this.#checkingRestart = restart;
      const previousFailure = !this.#smokeRetry.manual && state.smoke?.commit === current ? state.smoke : undefined;
      if (!previousFailure) {
        if (this.#smokeRetry.exhausted) return await this.#waitForSmoke(state, checkout, last?.message || this.#smokeRetry.message);
        const busy = await (this.options.machineBusy ?? macBusy)();
        if (busy) {
          const message = typeof busy === 'string'
            ? `Waiting for the Mac to calm down before checking the new version (${busy}).` : waitingForMac;
          return await this.#waitForSmoke(state, checkout, message);
        }
      }
      this.#smokeRetry.clear();
      try {
        if (previousFailure) throw new Error(previousFailure.error);
        await this.#smoke(state, files.includes('package-lock.json'));
        noteEnvironment(this.store, 'Foreman start-up check', undefined);
      } catch (error: any) {
        const failedAt = previousFailure ? undefined : Date.now();
        const issue = error instanceof Environment ? error : await environmentFailure(error.message ?? '');
        if (issue) {
          delete state.smoke;
          noteEnvironment(this.store, 'Foreman start-up check', issue);
          return await this.#waitForSmoke(state, checkout, issue.message);
        }
        if (error instanceof SmokeNotRun) {
          return this.#waitForSmoke(state, checkout, this.#smokeRetry.notRun());
        }
        const detail = error.message;
        const environment = /EADDRINUSE|address already in use/i.test(detail) ? 'The start-up port is already in use'
          : error instanceof NodeRuntimeRemoved || /spawn .*ENOENT/i.test(detail) ? 'The executable needed for the start-up check could not be found' : '';
        if (environment || !(error instanceof CandidateCrash) && !previousFailure?.fixes.length) {
          const title = environment || 'Foreman could not verify the update';
          await postNotice(this.store, p.id, { title, request: detail, backlog: true }, environment || title + detail, undefined, failedAt);
          if (environment) {
            delete state.smoke;
            this.#smokeRetry.notRun();
            return this.#waitForSmoke(state, checkout, title + ': ' + detail + (this.#smokeRetry.exhausted ? '. Press Update now to retry.' : '. Foreman will retry.'));
          }
        }
        this.#smokeRetry.reset();
        const fixes: string[] = [];
        for (const id of state.smoke?.fixes ?? []) {
          const repair = await this.store.getTask(id);
          if (!['done', 'landed', 'cancelled'].includes(repair.state)) fixes.push(id);
        }
        const landed = state.tasks[0];
        if (!fixes.length && error instanceof CandidateCrash) {
          const task = landed && await this.store.getTask(landed.id);
          let request = `Foreman failed its start-up check at ${current}: ${detail}`;
          if (task) request += `\n\nThis came back after ${task.id} ("${task.title}") was done${task.landed_commit ? `, landed in ${task.landed_commit}` : ''}.\n\n${task.request}`;
          fixes.push((await this.store.createTask(p.id, { title: `Fix again: ${task?.title ?? 'Foreman update ' + current.slice(0, 7)}`, request })).id);
        }
        const titles = state.tasks.length > 1 ? `${state.tasks.length} tasks` : state.tasks[0]?.title || 'the latest changes';
        const applied = this.#state?.changed && this.#state.current === checkout ? this.#state : undefined;
        if (previousPending && !applied) this.options.resume?.();
        const pending = applied?.state === 'restart-pending';
        const running = this.#running || (pending ? applied.previous : old);
        await this.#save({ ...(applied ?? state), state: pending ? 'restart-pending' : 'blocked', smoke: { commit: current, error: detail, fixes },
          message: `Foreman did not update. ${error instanceof CandidateCrash || fixes.length ? 'The new version failed its start-up check after ' + titles + ' landed' : 'The start-up check failed'}: ${detail}. Foreman keeps running ${running.slice(0, 7)}.${fixes.length ? ' Created Fix again: ' + fixes.join(', ') + '.' : ''}` });
        return this.view();
      }
      this.#smokeRetry.reset();
      if (await this.#git(['rev-parse', 'HEAD']) !== checkout || await this.#git(['branch', '--show-current']) !== base || await this.#git(['status', '--porcelain'])) throw new Error('The Foreman checkout changed during its start-up check. Check for updates again.');
      delete state.smoke;
      const pending = this.#state?.state === 'restart-pending' ? this.#state : undefined;
      state.previous = pending?.previous ?? old;
      state.pending_since = pending?.pending_since ?? pending?.at;
      state.restart_requested = pending?.restart_requested;
      state.pending_changes = (pending?.pending_changes ?? pending?.tasks.length ?? 0) +
        (state.tasks.length ? state.tasks.filter(t => !pending?.tasks.some(x => x.id === t.id)).length
          : Number(await this.#git(['rev-list', '--count', '--first-parent', `${old}..${current}`])));
      state.tasks = [...(pending?.tasks ?? []), ...state.tasks.filter(t => !pending?.tasks.some(x => x.id === t.id))];
      state.restart = restart;
      // Save recovery information before changing the checkout or dependencies.
      await this.#save({ ...state, state: 'available', message: 'Applying Foreman update' });
      if (checkout !== current) await this.#git(['merge', '--ff-only', current]);
      state.changed = true;
      if (files.includes('package-lock.json')) try { await promisify(execFile)('npm', ['ci', '--ignore-scripts'], { cwd: this.root, timeout: 300000, env: { ...process.env, npm_config_cache: await this.store.path('cache', 'self-update-npm-cache'), npm_config_update_notifier: 'false' } }); } catch { throw new Error('Dependency installation failed. Run npm ci --ignore-scripts in the Foreman folder before restarting, or go back to the previous version.'); }
      if (state.restart) {
        const pendingAt = new Date().toISOString();
        await this.#save({ ...state, pending_since: state.pending_since ?? pendingAt, pending_latest: pendingAt, state: 'restart-pending', message: 'Foreman will restart between steps and resume your tasks.' });
        await this.#maybeRestart();
      } else {
        this.options.refreshUi?.();
        if (this.#running) this.#running = current;
        await this.#applied(state);
      }
    } catch (error: any) {
      this.#smokeRetry.clear();
      if (previousPending && !state?.changed) {
        await this.#save({ ...previousPending, message: `Could not apply the newer update: ${error.message}. Foreman will restart between steps.` });
        return this.view();
      }
      if (previousPending) this.options.resume?.();
      if (state) await this.#save({ ...state, ...(this.#state && this.#state.state !== 'available' ? { previous: this.#state.previous, tasks: this.#state.tasks, changed: state.changed || this.#state.changed } : {}), state: 'blocked', message: `Could not update Foreman: ${error.message}` });
    } finally { this.#checkingRestart = false; }
    return this.view();
  }); }
  maybeRestart() { return this.#serial(() => this.#maybeRestart()); }
  #restartDeadline(state: Update) {
    const pendingSince = state.pending_since ?? state.at;
    const finishedAt = this.#checkWait?.pendingSince === pendingSince ? this.#checkWait.finishedAt : undefined;
    return (finishedAt ?? Date.parse(pendingSince)) + restartWait;
  }
  #runningChecks() { return this.options.restartWork?.() ?? []; }
  #checkExpired(check: RunningCheck) { return Date.now() - check.started > (this.#checkLimits.get(check.token) ?? Infinity); }
  #restartBlocked() { return this.options.restartBlocked?.() ?? (this.options.releasing?.() ? 'Wait until the release or make finishes before restarting.' : undefined); }
  async #restartCheckoutMatches(state: Update) {
    this.#restartCheckoutChanged = await this.#git(['rev-parse', 'HEAD']).catch(() => '') !== state.current;
    return !this.#restartCheckoutChanged;
  }
  async #maybeRestart(force = false) {
    if (!this.enabled || !this.#project || this.#state?.state !== 'restart-pending') return;
    let state = this.#state;
    const blocked = this.#restartBlocked();
    if (blocked) {
      if (force) throw new ForemanError(blocked, 409);
      return;
    }
    if (force && !state.restart_requested) {
      state = { ...state, restart_requested: true };
      await this.#save(state);
    }
    if (!await this.#restartCheckoutMatches(state)) return;
    const checks = this.#runningChecks();
    const pendingSince = state.pending_since ?? state.at;
    if (checks.length) this.#checkWait = { pendingSince };
    for (const token of this.#checkLimits.keys()) if (!checks.some(check => check.token === token)) this.#checkLimits.delete(token);
    for (const check of checks) {
      if (!this.#checkLimits.has(check.token) && Date.now() - check.started > minimumCheckLimit) {
        this.#checkLimits.set(check.token, await checkLimit(this.store, check.project).catch(() => minimumCheckLimit));
      }
    }
    let running = this.#runningChecks();
    if (running.some(check => !this.#checkExpired(check))) return;
    const waitedForCheck = this.#checkWait?.pendingSince === pendingSince;
    if (!running.length && this.#checkWait?.pendingSince === pendingSince) this.#checkWait.finishedAt ??= Date.now();
    const ordinaryDeadline = force || state.restart_requested === true || !running.length && Date.now() >= this.#restartDeadline(state);
    const urgent = running.length > 0 || ordinaryDeadline;
    if (!urgent && !waitedForCheck && !state.recovery && Date.now() - Date.parse(state.pending_latest ?? state.at) < landingQuiet) return;
    if (!urgent && this.options.restartBusy?.()) return;
    const managed = await this.options.launchd?.();
    if (!managed && !this.options.reexec) {
      if (state.smoke && !state.recovery) return;
      const message = `${state.recovery ? state.recovery + ' ' : ''}Restart Foreman to finish updating`;
      if (state.message !== message) await this.#save({ ...state, message });
      return;
    }
    if (!await this.#restartCheckoutMatches(state)) return;
    const protection = this.#restartBlocked();
    if (protection && force) throw new ForemanError(protection, 409);
    if (protection) return;
    running = this.#runningChecks();
    if (running.some(check => !this.#checkExpired(check)) || !await this.options.idle?.(running.length > 0 || ordinaryDeadline)) return;
    try {
      const unfinished = this.#runningChecks();
      const limit = Math.max(...unfinished.map(check => this.#checkLimits.get(check.token) ?? Infinity));
      const restart_notice = unfinished.length && Number.isFinite(limit)
        ? `Foreman restarted because a running check exceeded its safety limit of ${Math.round(limit / minute * 10) / 10} minutes. The limit is at least 60 minutes and allows 15 minutes beyond the project's longest recorded check in the past week. Foreman will pick up the interrupted work.` : undefined;
      await this.#save({ ...state, restart_notice, state: 'restarting' });
      const protection = this.#restartBlocked();
      running = this.#runningChecks();
      if (protection || running.some(check => !this.#checkExpired(check)) || !running.length && !ordinaryDeadline && this.options.restartBusy?.()) {
        await this.#save(state);
        this.options.resume?.();
        if (protection && force) throw new ForemanError(protection, 409);
        return;
      }
      this.options.exit?.(!managed);
    } catch (e) { this.options.resume?.(); throw e; }
  }
  restartNow() { return this.#serial(async () => { await this.#maybeRestart(true); return this.view(); }); }
  goBack() { return this.#serial(async () => {
    if (!this.enabled || !await this.#self() || !this.#state?.changed || !this.#state.previous) return this.view();
    await this.options.waitForDownload?.();
    if (this.options.releasing?.()) throw new ForemanError('Wait until the release or make finishes before going back.', 409);
    if (await this.#git(['status', '--porcelain'])) throw new ForemanError('Save or commit uncommitted changes before going back.', 409);
    const previous = this.#state.previous, branch = `foreman-previous-${previous.slice(0, 7)}-${Date.now()}`;
    const files = (await this.#git(['diff', '--name-only', `${previous}..HEAD`])).split('\n');
    await this.#git(['switch', '-c', branch, previous]);
    this.#smokeRetry.reset();
    const p = await this.store.getProject(this.#project!);
    let base = p.base || '';
    if (!base) try { base = (await this.#git(['symbolic-ref', 'refs/remotes/origin/HEAD'])).replace('refs/remotes/origin/', ''); } catch {}
    if (!base) for (const name of ['main', 'master']) { try { await this.#git(['show-ref', '--verify', `refs/heads/${name}`]); base = name; break; } catch {} }
    await this.#save({ ...this.#state, current: previous, tasks: [], pending_since: new Date().toISOString(), restart_requested: false, restart_notice: undefined, changed: false, restart: true, state: 'restart-pending', recovery: `Foreman now runs from branch ${branch}. Updates pause until you switch back to ${base || 'the base branch'} (git switch ${base || '<base>'}).`, message: `Foreman now runs from branch ${branch}. Updates pause until you switch back to ${base || 'the base branch'} (git switch ${base || '<base>'}). Restart Foreman to finish updating.` });
    if (files.includes('package-lock.json')) try { await promisify(execFile)('npm', ['ci', '--ignore-scripts'], { cwd: this.root, timeout: 300000, env: { ...process.env, npm_config_cache: await this.store.path('cache', 'self-update-npm-cache'), npm_config_update_notifier: 'false' } }); } catch {
      await this.#save({ ...this.#state!, state: 'blocked', message: `${this.#state!.recovery} Dependency installation failed while going back. Run npm ci --ignore-scripts in the Foreman folder before restarting.` });
      return this.view();
    }
    await this.#maybeRestart(); return this.view();
  }); }
}
