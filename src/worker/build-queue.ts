import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ForemanStore } from '../core/store.ts';
import { ForemanError, type Task, type WaitKind } from '../core/types.ts';
import { processGroupAlive, processIdentity } from './runner.ts';
import { ownsCommand, stopCommand } from './command.ts';
import { registerJob } from './scheduler-admission.ts';
import { schedulerWaitMessage } from './machine-jobs.ts';
import { declaredNeeds, shadowJobNeeds, type Job as JobNeeds } from './job-needs.ts';
import { MachineStillBusy, maxMachineWait, waitForMachine, weight, type HeavyKind } from './machine.ts';

type TestSlot = { cores: number; budget: number; scope: string; isolated: boolean };

export interface BuildOptions {
  shadow?: JobNeeds;
  tests?: TestSlot;
  refreshTests?: () => Promise<{ tests?: TestSlot } | undefined>;
  kind?: HeavyKind; label?: string; capacity?: number; resource?: string; project?: string;
  preparing?: string;
  checkScope?: string; checkProject?: string; recovery?: string; preserveOnAbort?: () => boolean; rejectOnRestart?: boolean;
  onWait?: (reason: string, holder?: string, waitKind?: WaitKind) => unknown;
  maxWaitMs?: number; pollMs?: number; clearBy?: number;
}
export type BuildRelease = (() => Promise<void>) & { token: string; modern?: boolean };
interface Marker { token: string; owner: number; owner_identity?: string }
interface Job extends Marker {
  tests?: TestSlot;
  id: string; kind?: HeavyKind; label?: string; capacity?: number; resource?: string; project?: string;
  checkScope?: string; recovery?: string; parked?: boolean; recoverUntil?: number; interrupted?: boolean;
  order?: number; build_pid?: number; build_identity?: string; started?: number; checkProject?: string;
}
interface State { holders: Job[]; pending: Job[] }
interface Admission {
  granted?: Job; paused?: boolean; orphan?: Job; ahead?: { job: Job; queued: boolean; count: number; running?: Job };
}
const root = () => process.env.FOREMAN_BUILD_LOCK_DIR || join(tmpdir(), `foreman-native-build-${process.getuid?.() ?? 'user'}`);
const file = (dir: string, token: string) => join(dir, `owner-${token}.json`);
const active = new Map<string, { base: string; job: Job; releasing: boolean }>();
const ownerStarts = new Set<{ id: string }>();
export function reserveTryStart(id: string) {
  const request = { id };
  ownerStarts.add(request);
  return () => { ownerStarts.delete(request); };
}
const kind = (job: Job) => job.kind ?? 'task-check';
const label = (job: Job) => job.label ?? `a build for ${job.id}`;
const priority = (job: Job) => job.interrupted ? 0.75 : weight(kind(job)).priority;
const byPriority = (a: Job, b: Job) => priority(a) - priority(b) || (a.order ?? 0) - (b.order ?? 0) || a.token.localeCompare(b.token);
const live = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error: any) { return error.code === 'EPERM'; } };
let identity: Promise<string | undefined> | undefined;
const ownIdentity = () => identity ??= processIdentity(process.pid);
const recentlyAlive = new Map<number, { identity: string; checked: number }>();
async function alive(value: Marker) {
  if (!live(value.owner)) return false;
  if (!value.owner_identity) return true;
  const recent = recentlyAlive.get(value.owner);
  if (recent?.identity === value.owner_identity && Date.now() - recent.checked < 5000) return true;
  const current = await (value.owner === process.pid ? ownIdentity() : processIdentity(value.owner));
  if (current === value.owner_identity) {
    if (recentlyAlive.size > 128) recentlyAlive.clear();
    recentlyAlive.set(value.owner, { identity: current, checked: Date.now() });
  }
  return !current || current === value.owner_identity;
}
function mutexOwner(dir: string): Marker | undefined {
  try {
    const name = readdirSync(dir).find(name => /^owner-[\w-]+\.json$/.test(name));
    if (name) return JSON.parse(readFileSync(join(dir, name), 'utf8'));
  } catch (error: any) { if (error.code !== 'ENOENT') throw error; }
}
function unlock(dir: string, token: string) {
  // Another contender can already have replaced the empty directory. Its unique
  // marker keeps rmdir from removing its lock, even when two processes reap us.
  rmSync(file(dir, token), { force: true });
  try { rmdirSync(dir); } catch (error: any) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
}
async function withMutex<T>(base: string, action: () => T, signal?: AbortSignal): Promise<T> {
  const marker: Marker = { token: randomUUID(), owner: process.pid, owner_identity: await ownIdentity() };
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const candidate = mkdtempSync(join(base, 'claim-')), mutex = join(base, 'mutex');
  try {
    writeFileSync(file(candidate, marker.token), JSON.stringify(marker), { mode: 0o600 });
    for (;;) {
      signal?.throwIfAborted();
      try { renameSync(candidate, mutex); break; }
      catch (error: any) { if (!['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
      const holder = mutexOwner(mutex);
      if (holder && !await alive(holder)) unlock(mutex, holder.token);
      else await sleep(20, undefined, { signal });
    }
    try { return action(); } finally { unlock(mutex, marker.token); }
  } finally { rmSync(candidate, { recursive: true, force: true }); }
}

function stateText(base: string) {
  try { return readFileSync(join(base, 'state.json'), 'utf8'); }
  catch (error: any) { if (error.code === 'ENOENT') return '{"holders":[],"pending":[]}'; throw error; }
}
function snapshot(base: string): State { return JSON.parse(stateText(base)); }
function update<T>(base: string, change: (state: State) => T, signal?: AbortSignal): Promise<T> {
  return withMutex(base, () => {
    const previous = stateText(base), state: State = JSON.parse(previous);
    const result = change(state), next = JSON.stringify(state);
    if (next !== previous) {
      const temp = join(base, 'state.tmp');
      writeFileSync(temp, next, { mode: 0o600 });
      renameSync(temp, join(base, 'state.json'));
    }
    return result;
  }, signal);
}

// Probe process identity and command ownership outside the mutex. Only act if
// both owner and child still match when we next hold it.
export const checkAdmission = new Map<string, () => boolean>();
const checksHeld = (job: Job) => job.checkScope !== undefined && checkAdmission.get(job.checkScope)?.();
const canLead = (job: Job, entry: Job) => (!job.parked || entry.checkScope === job.checkScope && (job.recoverUntil ?? Infinity) > Date.now())
  && (!checksHeld(job) || checksHeld(entry));
export type RunningCheck = { token: string; started: number; project?: string };
export function runningChecks(scope: string): RunningCheck[] {
  return snapshot(root()).holders.flatMap(job => job.owner === process.pid && job.checkScope === scope && job.started !== undefined
    ? [{ token: job.token, started: job.started, project: job.checkProject }] : []);
}

const sameCheck = (a: Job, b: Job) => a.checkScope === b.checkScope && a.id === b.id && a.recovery === b.recovery;
function parkCheck(state: State, job: Job, interrupted: boolean) {
  if (!job.recovery || state.pending.some(other => other.parked && sameCheck(other, job))) return;
  state.pending.push({ ...job, token: randomUUID(), parked: true, recoverUntil: undefined,
    interrupted: interrupted || job.interrupted, build_pid: undefined, build_identity: undefined });
}

async function abandoned({ holders, pending }: State, recoveringPid?: number) {
  const dead = new Map<string, Job>(), stoppable = new Set<string>();
  const owners = new Map<string, Promise<boolean>>();
  await Promise.all([...holders, ...pending].map(async job => {
    if (job.parked) return;
    const key = `${job.owner}/${job.owner_identity ?? ''}`;
    if (!owners.has(key)) owners.set(key, alive(job));
    if (await owners.get(key)) return;
    dead.set(job.token, job);
    if (!recoveringPid && job.build_pid && kind(job) !== 'release' && job.build_identity && await ownsCommand(job.build_pid, job.build_identity)) stoppable.add(job.token);
  }));
  return { matches(job: Job) {
    const old = dead.get(job.token);
    return old && old.owner === job.owner && old.owner_identity === job.owner_identity && old.build_pid === job.build_pid && old.build_identity === job.build_identity;
  }, any: dead.size > 0, stoppable };
}
const isCheck = (job: Job) => ['task-check', 'landing-check', 'landing-batch'].includes(kind(job));
function independentSetupAndCheck(setup: Job, check: Job) {
  return kind(setup) === 'prepare' && setup.project && check.project && setup.project !== check.project
    && isCheck(check);
}
function testIsolationConflict(a?: TestSlot, b?: TestSlot) {
  return a && b && a.scope === b.scope && (a.isolated || b.isolated);
}
function shareTestSlots(a?: TestSlot, b?: TestSlot) {
  return a && b && (a.cores === 1 || b.cores === 1) && a.cores + b.cores <= Math.min(a.budget, b.budget)
    && !testIsolationConflict(a, b);
}

export function queuedBuildsAhead(ids: Set<string>) {
  const counts = new Map<string, number>();
  if (!ids.size) return counts;
  try {
    const pending = snapshot(root()).pending.sort(byPriority);
    for (const [index, job] of pending.entries()) {
      if (job.parked || job.owner !== process.pid || !ids.has(job.id) || counts.has(job.id)) continue;
      counts.set(job.id, pending.slice(0, index).filter(other =>
        canLead(other, job) && !independentSetupAndCheck(job, other) && !independentSetupAndCheck(other, job)).length);
    }
  } catch { /* A queue snapshot is optional for display. */ }
  return counts;
}

function blocker(entry: Job, running: Job[], waiting: Job[]) {
  const competes = (job: Job) => !independentSetupAndCheck(entry, job) && !independentSetupAndCheck(job, entry);
  // A waiter that is only held up by its own resource (another check of the same project is running)
  // must not hold back later jobs that use something else, or setups starve behind alternating checks.
  const held = (job: Job) => job.token !== entry.token && kind(job) !== 'release' && running.some(other =>
    (job.resource && job.resource !== entry.resource && other.resource === job.resource)
    || (job.tests?.scope !== entry.tests?.scope && testIsolationConflict(job.tests, other.tests)));
  const queue = waiting.filter(job => competes(job) && canLead(job, entry) && !held(job)).sort(byPriority);
  const first = queue[0];
  running = running.filter(competes);
  if (first && first.token !== entry.token) return { job: first, queued: true, count: Math.max(1, queue.findIndex(job => job.token === entry.token)), running: running[0] };
  if (!running.length) return;
  const limit = Math.min(entry.capacity!, ...running.map(job => job.capacity ?? 1));
  const sharing = running.length === 1 && shareTestSlots(entry.tests, running[0].tests);
  if ((!sharing && running.length >= limit) || kind(entry) === 'release' || weight(kind(entry)).background) return { job: running[0], queued: false, count: 0 };
  const conflict = running.find(job => kind(job) === 'release' || (entry.resource && entry.resource === job.resource)
    || testIsolationConflict(entry.tests, job.tests));
  if (conflict) return { job: conflict, queued: false, count: 0 };
}
function releaseHandle(base: string, job: Job, preserve: () => boolean, modern: boolean): BuildRelease {
  const holder = { base, job, releasing: false };
  active.set(job.token, holder);
  async function release() {
    const { build_pid, build_identity } = holder.job;
    if (build_pid && processGroupAlive(build_pid) && build_identity && await ownsCommand(build_pid, build_identity)) await stopCommand(build_pid).catch(() => {});
    while (build_pid && processGroupAlive(build_pid)) await sleep(100);
    await update(base, state => {
      state.holders = state.holders.filter(other => other.token !== job.token);
      if (preserve()) parkCheck(state, job, true);
    });
    active.delete(job.token);
  }
  let completion: Promise<void> | undefined;
  return Object.assign(() => {
    if (completion) return completion;
    holder.releasing = true;
    completion = release();
    completion.catch(() => { completion = undefined; holder.releasing = false; });
    return completion;
  }, { token: job.token, modern });
}
async function machineSlot(base: string, job: Job, signal: AbortSignal, opts: BuildOptions, scheduled: ReturnType<typeof registerJob> | undefined, notify: (id: string | undefined, reason: string, waitKind?: WaitKind) => Promise<void>): Promise<BuildRelease> {
  job.owner_identity = await ownIdentity();
  const preserve = () => signal.aborted && Boolean(opts.preserveOnAbort?.());
  const recover = (state: State, dead: Awaited<ReturnType<typeof abandoned>>) => {
    const expired = (other: Job) => other.recoverUntil !== undefined && other.recoverUntil <= Date.now();
    const lost = state.pending.filter(other => dead.matches(other));
    state.pending = state.pending.filter(other => !dead.matches(other) && !expired(other));
    for (const other of lost) parkCheck(state, other, false);
    for (const other of state.holders.filter(other => dead.matches(other))) {
      parkCheck(state, other, true);
      delete other.recovery;
    }
  };
  const previous = await abandoned(snapshot(base), job.build_pid);
  await update(base, state => {
    recover(state, previous);
    // An absent check can block only its own board, and only for a bounded
    // time once that board starts asking for slots again.
    for (const other of state.pending) {
      if (other.parked && other.checkScope === job.checkScope) other.recoverUntil ??= Date.now() + 15 * 60000;
    }
    const saved = job.recovery && state.pending.find(other => other.parked && sameCheck(other, job));
    job.order = saved ? saved.order : state.pending.reduce((latest, other) => Math.max(latest, other.order ?? 0), 0) + 1;
    if (saved) {
      job.interrupted = saved.interrupted;
      state.pending = state.pending.filter(other => other !== saved);
    }
    state.pending.push(job);
  }, signal);
  let checked = false, wasModern = false, deadline: number | undefined;
  const ownerTry = kind(job) === 'try-owner';
  const ownerStarting = () => !job.build_pid && !ownerTry && kind(job) !== 'release' && ownerStarts.values().next().value;
  try {
    for (;;) {
      const modern = await scheduled?.poll() === 'new';
      if (modern !== wasModern) { checked = false; deadline = undefined; wasModern = modern; }
      if (checksHeld(job) && opts.rejectOnRestart) throw new ForemanError('Foreman is waiting to restart. Try the check again after it restarts.', 409);
      const request = ownerStarting();
      if (request) {
        if (modern) scheduled?.block('Waiting for Try it to start for ' + request.id);
        await notify(request.id, 'Waiting for Try it to start for ' + request.id, 'queue');
        checked = false;
        await sleep(100, undefined, { signal });
        continue;
      }
      const refreshed = await opts.refreshTests?.();
      if (refreshed) {
        job.tests = refreshed.tests;
        if (modern && opts.shadow?.kind === 'test' && job.tests) {
          const { cores, memory } = declaredNeeds({ ...opts.shadow, parallelFiles: job.tests.cores });
          scheduled?.updateNeeds({ cores, memory });
        }
        await update(base, state => {
          const pending = state.pending.find(other => other.token === job.token);
          if (pending) pending.tests = job.tests;
        }, signal);
      }
      const observed = snapshot(base);
      const dead = await abandoned(observed, job.build_pid);
      // A blocked waiter can poll the atomic snapshot without contending for
      // the mutex. Grant, adoption and orphan cleanup always recheck under it.
      const blocked = !modern && !dead.any && blocker(job, observed.holders, observed.pending);
      const step: Admission = blocked ? { ahead: blocked } : await update(base, state => {
        recover(state, dead);
        state.holders = state.holders.filter(other => !dead.matches(other) || Boolean(other.build_pid && processGroupAlive(other.build_pid)));
        const adopted = job.build_pid && state.holders.find(other => other.build_pid === job.build_pid && dead.matches(other));
        if (adopted) {
          adopted.owner = job.owner;
          adopted.owner_identity = job.owner_identity;
          adopted.started ??= Date.now();
          adopted.checkProject ??= job.checkProject;
          state.pending = state.pending.filter(other => other.token !== job.token);
          return { granted: adopted };
        }
        const orphan = !job.build_pid && state.holders.find(other => dead.matches(other) && dead.stoppable.has(other.token)
          && !state.pending.some(recovering => recovering.build_pid === other.build_pid));
        if (orphan) {
          // Reserve cleanup before signalling so adoption cannot race the stop.
          const previous = { ...orphan };
          orphan.owner = job.owner; orphan.owner_identity = job.owner_identity;
          return { orphan: previous };
        }
        if (modern && scheduled) {
          if (checksHeld(job)) {
            scheduled.block('Waiting for Foreman to restart before running this check.');
            return { paused: true };
          }
          // Keep the shared folder and test-isolation protections across Foreman processes.
          const holder = state.holders.find(other => (job.resource && job.resource === other.resource) || testIsolationConflict(job.tests, other.tests));
          const request = ownerStarting();
          scheduled.block(request ? 'Waiting for Try it to start for ' + request.id : holder ? 'Waiting for ' + label(holder) + ' to release its shared resources.' : undefined);
          if (!job.build_pid && !scheduled.claim()) return {};
          state.pending = state.pending.filter(other => other.token !== job.token);
          job.started = Date.now();
          state.holders.push(job);
          return { granted: job };
        }
        const ahead = blocker(job, state.holders, state.pending);
        if (ahead) return { ahead };
        if (ownerStarting()) return {};
        if (!checked && !job.build_pid) return {};
        if (checksHeld(job)) return { paused: true };
        job.started = Date.now();
        state.pending = state.pending.filter(other => other.token !== job.token);
        state.holders.push(job);
        return { granted: job };
      }, signal);
      if (step.granted) { scheduled?.start(); return releaseHandle(base, step.granted, preserve, modern); }
      if (step.paused) {
        if (opts.rejectOnRestart) throw new ForemanError('Foreman is waiting to restart. Try the check again after it restarts.', 409);
        await notify(undefined, 'Waiting for Foreman to restart before running this check.');
        await sleep(100, undefined, { signal });
        continue;
      }
      if (step.orphan) {
        const orphan = step.orphan;
        try { if (await ownsCommand(orphan.build_pid, orphan.build_identity)) await stopCommand(orphan.build_pid!); }
        finally {
          await update(base, state => {
            state.holders = state.holders.filter(other => other.token !== orphan.token);
            if (processGroupAlive(orphan.build_pid!)) state.holders.push(orphan);
          });
        }
        continue;
      }
      if (step.ahead) {
        const { job: other, queued, count, running } = step.ahead;
        const holder = running ?? other;
        const releasing = (!queued || running) && kind(holder) === 'release';
        const detail = opts.preparing && isCheck(other) ? ` (${opts.preparing} after the test run)` : '';
        const reason = releasing ? 'Waiting for the release to finish'
          : ownerTry && (!queued || running) ? `Starting after ${isCheck(holder) ? 'the check for ' + holder.id : label(holder)} finishes`
          : `Waiting its turn: ${label(holder)} ${!queued || running ? 'is running' : 'is queued'}, ${count} ahead${detail}`;
        await notify(ownerTry ? holder.id : other.id, reason, releasing ? 'release' : 'queue');
        checked = false;
        await sleep(100, undefined, { signal });
      } else {
        if (modern && scheduled) {
          await notify(undefined, scheduled.reason(), 'machine');
          await sleep(250, undefined, { signal });
          continue;
        }
        if (ownerStarting()) continue;
        deadline ??= opts.clearBy ?? Date.now() + (opts.maxWaitMs ?? maxMachineWait);
        const { cleared, changed } = await waitForMachine(signal, { changed: scheduled && (async () => await scheduled.poll() === 'new'), criticalOnly: ownerTry, maxWaitMs: ownerTry ? Infinity : Math.max(0, deadline - Date.now()), pollMs: opts.pollMs, onWait: reason => notify(undefined, reason, 'machine') });
        if (changed) continue;
        if (!cleared && opts.clearBy !== undefined) throw new MachineStillBusy();
        checked = true;
      }
    }
  } catch (error) {
    await update(base, state => {
      state.pending = state.pending.filter(other => other.token !== job.token);
      if (preserve()) parkCheck(state, job, false);
    });
    throw error;
  }
}

export async function recoverCheckActivity(store: ForemanStore, task: Task) {
  if (task.state === 'checking' && !task.needs_you && !task.worker?.pause)
    await store.activity(task.id, 'Foreman just restarted; checks start in a moment', true, 'restart');
}

/** A machine-wide slot shared by all Foreman instances for this user. */
export function queueBuild(id: string, signal: AbortSignal, recoveringPid?: number, opts: BuildOptions = {}) {
  const base = root();
  let resolveWaiting!: (id: string) => void;
  const waiting = new Promise<string>(resolve => { resolveWaiting = resolve; });
  // A second manager can attach to this exact existing group in this process.
  const existing = recoveringPid && [...active.values()].find(holder => holder.base === base && holder.job.build_pid === recoveringPid);
  if (existing) return { waitingFor: undefined, waiting, ready: Promise.resolve(Object.assign(async () => {}, { token: existing.job.token })) };
  const job: Job = { token: randomUUID(), owner: process.pid, id, kind: opts.kind ?? 'task-check', label: opts.label, resource: opts.resource, project: opts.project, tests: opts.tests, checkScope: opts.checkScope, recovery: opts.recovery,
    checkProject: opts.checkScope ? opts.checkProject ?? opts.shadow?.project ?? opts.project : undefined,
    capacity: Number.isFinite(opts.capacity) ? Math.max(1, Math.floor(opts.capacity!)) : 1, order: Number.MAX_SAFE_INTEGER, build_pid: recoveringPid };
  const { holders, pending } = snapshot(base);
  const ahead = blocker(job, holders, [...pending, job]);
  // The ready loop supplies the matching reason through onWait after rechecking.
  const waitingFor = ahead?.job.id;
  if (waitingFor) resolveWaiting(waitingFor);
  let reported: { holder?: string; reason: string } | undefined;
  const observe = opts.shadow && shadowJobNeeds(opts.shadow, label(job), {
    ...(job.resource ? { exclusive: job.resource } : {}),
    pressure: kind(job) === 'try-owner' ? 'critical-only' : undefined,
  }, () => job.tests?.cores);
  const needs = opts.shadow;
  const scheduled = needs && observe && 'readSettings' in needs.store && registerJob(needs.store as ForemanStore, observe.id, label(job),
    { ...needs, parallelFiles: job.tests?.cores ?? needs.parallelFiles }, {
      ...observe.needs(), ...(job.tests?.isolated && !job.resource && { exclusive: 'tests:' + job.tests.scope }),
      ...(kind(job) === 'try-owner' || kind(job) === 'release' ? { rank: 0 } : {}),
      pressure: kind(job) === 'try-owner' ? 'critical-only' : undefined,
      ownerTry: kind(job) === 'try-owner',
    });
  if (scheduled) observe?.('wait', 'Waiting for available resources.');
  const admission = machineSlot(base, job, signal, opts, scheduled || undefined, async (holder, reason, waitKind) => {
    if (scheduled) scheduled.wait(reason);
    resolveWaiting(holder ?? 'the Mac');
    const message = schedulerWaitMessage(reason);
    if (reported?.reason === message && reported.holder === holder) return;
    reported = { holder, reason: message };
    observe?.('wait', reason);
    await opts.onWait?.(message, holder, waitKind);
  });
  const ready = observe ? admission.then(release => {
    observe('start', 'The heavy lane granted a slot.');
    return Object.assign(async () => {
      await release();
      if (scheduled) scheduled.finish();
      observe('finish', 'The heavy lane released the slot.');
    }, { token: release.token, modern: release.modern });
  }, error => { if (scheduled) scheduled.finish(); observe('withdraw', 'The heavy lane wait ended.'); throw error; }) : admission;
  return { waitingFor, waiting, ready };
}

/** Persist the held command's group before its start gate opens. */
export async function markBuildPid(pid: number, identity?: string, release?: BuildRelease) {
  const holder = release ? active.get(release.token) : active.size === 1 ? [...active.values()][0] : undefined;
  if (!holder || holder.releasing) throw new Error('The build command needs its own machine slot.');
  await update(holder.base, state => {
    const job = state.holders.find(other => other.token === holder.job.token);
    if (!job || holder.releasing) throw new Error('The build command needs its own machine slot.');
    job.build_pid = pid; job.build_identity = identity;
    holder.job = job;
  });
}
export async function enterSerialTestPhase(release: BuildRelease) {
  const holder = active.get(release.token);
  if (!holder?.job.tests || holder.job.tests.cores === 1) return;
  await update(holder.base, state => {
    const job = state.holders.find(other => other.token === release.token);
    if (!job?.tests) return;
    job.tests.cores = 1;
    holder.job = job;
  });
}
export async function acquireBuildSlot(id: string, signal: AbortSignal, onWait?: (id: string) => unknown, opts: BuildOptions = {}) {
  const slot = queueBuild(id, signal, undefined, opts);
  void slot.waiting.then(holder => onWait?.(holder)).catch(() => {});
  return slot.ready;
}
export function buildBlockerKind(opts: BuildOptions, holder?: string) {
  const { holders, pending } = snapshot(root());
  const running = holders.filter(job => live(job.owner) || (job.build_pid && processGroupAlive(job.build_pid)));
  const waiting = pending.filter(job => !job.parked && live(job.owner));
  const entry: Job = { id: '', token: '', owner: process.pid, kind: opts.kind, resource: opts.resource,
    project: opts.project, capacity: opts.capacity ?? 1, order: Number.MAX_SAFE_INTEGER };
  const job = holder === undefined ? blocker(entry, running, [...waiting, entry])?.job
    : [...running, ...waiting].find(job => job.id === holder);
  return job && kind(job);
}

export function heavyLane() {
  const { holders, pending } = snapshot(root());
  return { running: holders.filter(job => live(job.owner) || (job.build_pid && processGroupAlive(job.build_pid))).map(label),
    waiting: pending.filter(job => !job.parked && live(job.owner)).sort(byPriority).map(label) };
}
export function buildSlotBusy() { const lane = heavyLane(); return Boolean(lane.running.length || lane.waiting.length); }
