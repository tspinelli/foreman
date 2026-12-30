import { AsyncLocalStorage } from 'node:async_hooks';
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
import { declaredNeeds, processUsage, shadowJobNeeds, type Job as JobNeeds } from './job-needs.ts';
import { MachineStillBusy, machineBusyCause, readMachine, type HeavyKind } from './machine.ts';
import type { SchedulerJob } from './scheduler.ts';

type TestSlot = { cores: number; budget: number; scope: string; isolated: boolean };
type TryTarget = { title: string; name: string };

export interface BuildOptions {
  shadow: JobNeeds;
  tests?: TestSlot;
  refreshTests?: () => Promise<{ tests?: TestSlot } | undefined>;
  kind?: HeavyKind; label?: string; resource?: string; project?: string;
  heavy?: string; landingTests?: boolean; testsGate?: boolean; launchCheck?: boolean;
  checkScope?: string; checkProject?: string; recovery?: string; preserveOnAbort?: () => boolean; rejectOnRestart?: boolean;
  pauseForRelease?: (releaseToken: string) => void;
  resumeAfterRelease?: string;
  tryTarget?: TryTarget; tryStart?: ReturnType<typeof reserveTryStart>;
  onWait?: (reason: string, holder?: string, waitKind?: WaitKind) => unknown;
}
export type BuildRelease = (() => Promise<void>) & { token: string; ownerTryOverlap?: boolean; keepFolderOnly?: () => Promise<void> };
interface Marker { token: string; owner: number; owner_identity?: string }
interface Job extends Marker {
  tests?: TestSlot;
  id: string; kind?: HeavyKind; label?: string; resource?: string; project?: string; rank?: SchedulerJob['rank'];
  heavy?: string; landingTests?: boolean; testsGate?: boolean; launchCheck?: boolean; ownerTryOverlap?: boolean; serving?: boolean;
  checkId?: string; checkScope?: string; recovery?: string; parked?: boolean; recoverUntil?: number; interrupted?: boolean;
  order?: number; queued_at?: number; build_pid?: number; build_identity?: string; started?: number; checkProject?: string;
  tryTarget?: TryTarget; tryNext?: boolean;
}
interface State { holders: Job[]; pending: Job[] }
interface Admission {
  granted?: Job; paused?: boolean; orphan?: Job; wait?: { reason: string; holder?: string };
}
const root = () => process.env.FOREMAN_BUILD_LOCK_DIR || join(tmpdir(), `foreman-native-build-${process.getuid?.() ?? 'user'}`);
const file = (dir: string, token: string) => join(dir, `owner-${token}.json`);
const active = new Map<string, { base: string; job: Job; releasing: boolean; admissionId: string; pauseForRelease?: BuildOptions['pauseForRelease'] }>();
const ownerStarts = new Set<{ id: string; token: string }>();
const idleBudgetWait = 'Needs more of the Mac than is free; it starts anyway after 2 minutes if nothing else is building';
let stallMs = 120_000;
export function setHeavyLaneStallMs(ms = 120_000) { stallMs = ms; }
export function reserveTryStart(id: string) {
  const request = { id, token: randomUUID() };
  ownerStarts.add(request);
  return Object.assign(() => { ownerStarts.delete(request); }, { token: request.token });
}
const kind = (job: Job) => job.kind ?? 'task-check';
const openTryHoldingFolder = (state: State, job: Job) => kind(job) === 'try-owner' && job.resource
  ? state.holders.find(other => other.serving && kind(other) === 'try-owner' && other.resource === job.resource) : undefined;
function rank(job: Job): SchedulerJob['rank'] {
  if (job.rank !== undefined) return job.rank;
  const jobKind = kind(job);
  if (jobKind === 'try-owner' || jobKind === 'release') return 0;
  return jobKind === 'landing-check' || jobKind === 'landing-batch' ? 1 : 2;
}
const label = (job: Job) => job.label ?? `a build for ${job.id}`;
const byArrival = (a: Job, b: Job) => (a.order ?? 0) - (b.order ?? 0) || a.token.localeCompare(b.token);
const restartOrder = (a: Job, b: Job) => Number(Boolean(b.interrupted)) - Number(Boolean(a.interrupted)) || (a.queued_at ?? 0) - (b.queued_at ?? 0) || byArrival(a, b);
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

export function startTryNext(openToken: string, waitingToken: string) {
  return update(root(), state => {
    const waiting = state.pending.find(job => job.token === waitingToken);
    if (!waiting || openTryHoldingFolder(state, waiting)?.token !== openToken) return false;
    const previous = state.pending.find(job => job.tryNext && job.resource === waiting.resource);
    if (previous) delete previous.tryNext;
    waiting.tryNext = true;
    return true;
  });
}

// Probe process identity and command ownership outside the mutex. Only act if
// both owner and child still match when we next hold it.
export const checkAdmission = new Map<string, () => boolean>();
// A gate can release the machine between its first command, comparison and retries.
const currentCheck = new AsyncLocalStorage<{ id: string; onHold?: () => void }>();
const startedChecks = new Map<string, RunningCheck & { scope: string }>();
export function checkLifetime(onHold?: () => void) {
  const id = randomUUID();
  return {
    started: () => startedChecks.has(id),
    run: <T>(work: () => T) => currentCheck.run({ id, onHold }, work),
    [Symbol.dispose]() { startedChecks.delete(id); },
  };
}
const checksHeld = (job: Job) => job.checkScope !== undefined && !(job.checkId && startedChecks.has(job.checkId)) && checkAdmission.get(job.checkScope)?.();
const canLead = (job: Job, entry: Job) => (!job.parked || entry.checkScope === job.checkScope && (job.recoverUntil ?? Infinity) > Date.now())
  && (!checksHeld(job) || checksHeld(entry));
export type RunningCheck = { token: string; started: number; project?: string };
export function runningChecks(scope: string): RunningCheck[] {
  const checks = [...startedChecks.values()].filter(check => check.scope === scope)
    .map(({ scope, ...check }) => check);
  return checks.concat(snapshot(root()).holders.flatMap(job => job.owner === process.pid && job.checkScope === scope && job.started !== undefined
    && !(job.checkId && startedChecks.has(job.checkId))
    ? [{ token: job.token, started: job.started, project: job.checkProject }] : []));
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
  }, stoppable };
}
const isCheck = (job: Job) => ['task-check', 'landing-check', 'landing-batch'].includes(kind(job));
function independentSetupAndCheck(setup: Job, check: Job) {
  return kind(setup) === 'prepare' && setup.project && check.project && setup.project !== check.project
    && isCheck(check);
}
function testIsolationConflict(a?: TestSlot, b?: TestSlot) {
  return a && b && a.scope === b.scope && (a.isolated || b.isolated);
}
export function queuedBuildsAhead(ids: Set<string>) {
  const counts = new Map<string, number>();
  if (!ids.size) return counts;
  try {
    const pending = snapshot(root()).pending.sort(byArrival);
    for (const [index, job] of pending.entries()) {
      if (job.parked || job.owner !== process.pid || !ids.has(job.id) || counts.has(job.id)) continue;
      counts.set(job.id, pending.slice(0, index).filter(other =>
        canLead(other, job) && !independentSetupAndCheck(job, other) && !independentSetupAndCheck(other, job)).length);
    }
  } catch { /* A queue snapshot is optional for display. */ }
  return counts;
}

function releaseHandle(base: string, job: Job, preserve: () => boolean, admissionId: string, pauseForRelease?: BuildOptions['pauseForRelease']): BuildRelease {
  const holder = { base, job, releasing: false, admissionId, pauseForRelease };
  active.set(job.token, holder);
  async function release() {
    const { build_pid, build_identity } = holder.job;
    if (build_pid && processGroupAlive(build_pid) && build_identity && await ownsCommand(build_pid, build_identity)) await stopCommand(build_pid).catch(() => {});
    while (build_pid && processGroupAlive(build_pid)) await sleep(100);
    await update(base, state => {
      handle.ownerTryOverlap = state.holders.find(other => other.token === job.token)?.ownerTryOverlap;
      state.holders = state.holders.filter(other => other.token !== job.token);
      if (preserve()) parkCheck(state, job, true);
    });
    active.delete(job.token);
  }
  let completion: Promise<void> | undefined;
  const handle: BuildRelease = Object.assign(() => {
    if (completion) return completion;
    holder.releasing = true;
    completion = release();
    completion.catch(() => { completion = undefined; holder.releasing = false; });
    return completion;
  }, { token: job.token });
  return handle;
}
async function machineSlot(base: string, job: Job, signal: AbortSignal, opts: BuildOptions, scheduled: ReturnType<typeof registerJob>, notify: (id: string | undefined, reason: string, waitKind?: WaitKind) => Promise<void>): Promise<BuildRelease> {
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
      // Keep the saved place in the scheduler queue as well.
      if (saved.queued_at !== undefined) { job.queued_at = saved.queued_at; scheduled.updateNeeds({ queuedAt: saved.queued_at }); }
      state.pending = state.pending.filter(other => other !== saved);
    }
    state.pending.push(job);
  }, signal);
  const ownerTry = kind(job) === 'try-owner';
  const startWaitMinutes = 60;
  let laneIdleSince: number | undefined, pressureSince: number | undefined;
  const ownerStarting = (state?: State) => {
    if (job.build_pid || ownerTry || kind(job) === 'release' || !ownerStarts.size) return;
    const queue = state ?? snapshot(base);
    // Keep the reservation so it takes effect again as soon as the folder is free.
    return ownerStarts.values().find(request => !queue.pending.some(other => other.token === request.token && openTryHoldingFolder(queue, other)));
  };
  // Remember the overlap even if Try it finishes before the landing check does.
  const markOwnerTryOverlap = (state: State) => {
    if (ownerTry && job.heavy) for (const holder of state.holders) {
      if (holder.landingTests) holder.ownerTryOverlap = true;
    }
  };
  try {
    for (;;) {
      await scheduled.poll();
      if (checksHeld(job) && opts.rejectOnRestart) throw new ForemanError('Foreman is waiting to restart. Try the check again after it restarts.', 409);
      const request = ownerStarting();
      if (request) {
        laneIdleSince = undefined;
        scheduled.block('Waiting for Try it to start for ' + request.id);
        await notify(request.id, 'Waiting for Try it to start for ' + request.id, 'queue');
        await sleep(100, undefined, { signal });
        continue;
      }
      const refreshed = await opts.refreshTests?.();
      if (refreshed) {
        job.tests = refreshed.tests;
        if (opts.shadow.kind === 'test' && job.tests) {
          const { cores, memory } = declaredNeeds({ ...opts.shadow, parallelFiles: job.tests.cores });
          scheduled.updateNeeds({ cores, memory });
        }
        await update(base, state => {
          const pending = state.pending.find(other => other.token === job.token);
          if (pending) pending.tests = job.tests;
        }, signal);
      }
      const reading = job.testsGate && !job.build_pid ? await readMachine() : undefined;
      const pressure = reading && (machineBusyCause(reading) ??
        (reading.cpuPercent === undefined && reading.load[0] > reading.cores * 2
          ? `load ${reading.load[0].toFixed(1)} on ${reading.cores} cores` : undefined));
      const dead = await abandoned(snapshot(base), job.build_pid);
      const step: Admission = await update(base, state => {
        recover(state, dead);
        state.holders = state.holders.filter(other => !dead.matches(other) || Boolean(other.build_pid && processGroupAlive(other.build_pid)));
        const now = Date.now();
        if (!state.holders.some(other => !other.serving) && !state.pending.some(other => !other.parked && byArrival(other, job) < 0 && !openTryHoldingFolder(state, other))) {
          laneIdleSince ??= now;
        } else laneIdleSince = undefined;
        const adopted = job.build_pid && state.holders.find(other => other.build_pid === job.build_pid && dead.matches(other));
        if (adopted) {
          adopted.owner = job.owner;
          adopted.owner_identity = job.owner_identity;
          adopted.started ??= Date.now();
          adopted.checkProject ??= job.checkProject;
          adopted.tryTarget ??= job.tryTarget;
          if (!adopted.serving) adopted.heavy ??= job.heavy;
          if (!adopted.serving) markOwnerTryOverlap(state);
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
        if (checksHeld(job)) {
          scheduled.block('Waiting for Foreman to restart before running this check.');
          return { paused: true };
        }
        // Keep the shared folder and test-isolation protections across Foreman processes.
        const usesDeviceOrRelease = (other: Job) => kind(other) === 'release' || (kind(other) === 'try-owner' && other.heavy);
        const releaseBuild = kind(job) === 'release' && state.holders.find(other => kind(other) === 'release');
        const sharesResource = (other: Job) => (job.resource && job.resource === other.resource) || testIsolationConflict(job.tests, other.tests)
          || job.launchCheck && usesDeviceOrRelease(other) || other.launchCheck && usesDeviceOrRelease(job);
        const holder = state.holders.find(sharesResource);
        const tests = !job.build_pid && (state.holders.find(other =>
          job.landingTests && (other.landingTests || other.testsGate) || job.testsGate && other.landingTests)
          || job.testsGate && !job.landingTests && state.pending.find(other =>
            other.landingTests && !other.parked && canLead(other, job) && byArrival(other, job) < 0));
        if (tests) {
          pressureSince = undefined;
          const reason = `Waiting for ${tests.id}'s tests to finish`;
          scheduled.block(reason);
          return { wait: { reason, holder: tests.id } };
        }
        if (pressure) {
          pressureSince ??= performance.now();
          if (performance.now() - pressureSince >= startWaitMinutes * 60_000)
            throw new MachineStillBusy(`The Mac stayed busy for ${startWaitMinutes} minutes (${pressure}). The tests did not start. Choose Try again when the Mac is quieter.`);
          const reason = `Waiting for the Mac to calm down before starting tests (${pressure})`;
          scheduled.block(reason);
          return { wait: { reason } };
        }
        pressureSince = undefined;
        const openTry = !job.build_pid && openTryHoldingFolder(state, job);
        if (openTry) {
          const reason = `Waiting for your open Try it of ${openTry.tryTarget?.title ?? openTry.id} on ${openTry.tryTarget?.name ?? 'its selected target'}. Stop it to start this one.`;
          scheduled.block(reason);
          return { wait: { reason, holder: openTry.id } };
        }
        const heavy = job.landingTests && state.holders.find(other => other.heavy);
        const landing = !ownerTry && kind(job) !== 'release' && job.heavy
          && state.holders.find(other => other.landingTests);
        const tryHolder = !ownerTry && [heavy, holder].find(other => other && kind(other) === 'try-owner');
        const pendingRelease = opts.resumeAfterRelease && state.pending.some(other => other.token === opts.resumeAfterRelease);
        const conflict = releaseBuild ? `Waiting for ${label(releaseBuild)} to finish`
          : tryHolder ? `Waiting for the test copy for ${tryHolder.id} to stop.`
          : heavy ? `Waiting for ${heavy.heavy} to finish.`
          : landing ? `Waiting for the landing tests for ${landing.id} to finish.` : pendingRelease ? 'Paused for a release' : undefined;
        const request = ownerStarting(state);
        scheduled.block(request ? 'Waiting for Try it to start for ' + request.id : conflict ?? (holder ? 'Waiting for ' + label(holder) + ' to release its shared resources.' : undefined));
        // An earlier job may still be blocked in the scheduler until its next poll.
        const nextTry = job.resource && state.pending.find(other => other.resource === job.resource && other.tryNext);
        const earlier = !request && !holder && !conflict && !job.build_pid && job.resource && (nextTry
          ? nextTry.token !== job.token && nextTry
          : !scheduled.isFront() && state.pending.find(other => !other.parked && other.resource === job.resource
            && canLead(other, job) && rank(other) <= rank(job) && byArrival(other, job) < 0));
        if (earlier) { scheduled.block('Waiting its turn: ' + label(earlier) + ' is ahead for the shared build folder.'); return {}; }
        // A check that was ahead before a restart keeps its turn until it returns or its recovery time ends.
        const parked = !request && !holder && !conflict && !job.build_pid && state.pending.find(other => other.parked && canLead(other, job) && restartOrder(other, job) < 0);
        if (parked) { scheduled.wait('Waiting its turn: ' + label(parked) + ' was queued before Foreman restarted.'); return {}; }
        if (!job.build_pid && !scheduled.claim(laneIdleSince !== undefined && now - laneIdleSince >= stallMs)) {
          const interruptingRelease = opts.resumeAfterRelease && state.holders.find(other => other.token === opts.resumeAfterRelease);
          const releaseAdmission = interruptingRelease && active.get(interruptingRelease.token);
          if (interruptingRelease && releaseAdmission && !request && !conflict
            && !state.holders.some(other => other !== interruptingRelease && sharesResource(other))
            && scheduled.fitsWithout(new Set([releaseAdmission.admissionId]))) {
            scheduled.wait('Paused for a release');
          }
          if (kind(job) === 'release' && !request && !conflict) {
            const checks = state.holders.flatMap(other => {
              const running = active.get(other.token);
              return kind(other) === 'task-check' && running?.pauseForRelease && !running.releasing && other.build_pid ? [running] : [];
            });
            const omitted = new Set(checks.map(check => check.admissionId));
            if (omitted.size && !state.holders.some(other => sharesResource(other) && !checks.some(check => check.job.token === other.token))
              && scheduled.fitsWithout(omitted)) {
              // Keep checks that can run alongside the release.
              for (const check of checks) {
                if (sharesResource(check.job)) continue;
                omitted.delete(check.admissionId);
                if (!scheduled.fitsWithout(omitted)) omitted.add(check.admissionId);
              }
              for (const check of checks) if (omitted.has(check.admissionId)) check.pauseForRelease?.(job.token);
            }
          }
          return {};
        }
        state.pending = state.pending.filter(other => other.token !== job.token);
        job.started = Date.now();
        markOwnerTryOverlap(state);
        state.holders.push(job);
        return { granted: job };
      }, signal);
      if (step.granted) {
        if (job.checkId && job.checkScope && !startedChecks.has(job.checkId)) {
          startedChecks.set(job.checkId, { scope: job.checkScope, token: job.token, started: job.started!, project: job.checkProject });
        }
        scheduled.start();
        return releaseHandle(base, step.granted, preserve, scheduled.id, opts.pauseForRelease);
      }
      if (step.paused) {
        if (opts.rejectOnRestart) throw new ForemanError('Foreman is waiting to restart. Try the check again after it restarts.', 409);
        await notify(undefined, 'Waiting for Foreman to restart before running this check.', 'restart');
        currentCheck.getStore()?.onHold?.();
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
      if (step.wait) {
        const { holder, reason } = step.wait;
        await notify(holder, reason, holder ? 'queue' : 'machine');
        await sleep(250, undefined, { signal });
        continue;
      }
      const reason = scheduled.reason();
      await notify(undefined, laneIdleSince !== undefined && !job.build_pid && scheduled.hasPositiveBudget()
        && /^needs \S+ (cores|GB of memory), /.test(reason) ? idleBudgetWait : reason, 'machine');
      await sleep(250, undefined, { signal });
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
export function queueBuild(id: string, signal: AbortSignal, recoveringPid: number | undefined, opts: BuildOptions): { waiting: Promise<string>; ready: Promise<BuildRelease> } {
  if (!opts?.shadow) throw new Error('A build slot requires a job description.');
  const base = root();
  let resolveWaiting!: (id: string) => void;
  const waiting = new Promise<string>(resolve => { resolveWaiting = resolve; });
  // A second manager can attach to this exact existing group in this process.
  const existing = recoveringPid && [...active.values()].find(holder => holder.base === base && holder.job.build_pid === recoveringPid);
  if (existing) return { waiting, ready: Promise.resolve(Object.assign(async () => {}, { token: existing.job.token })) };
  const job: Job = { token: opts.tryStart?.token ?? randomUUID(), owner: process.pid, id, kind: opts.kind ?? 'task-check', label: opts.label, resource: opts.resource, project: opts.project, tests: opts.tests, checkScope: opts.checkScope, checkId: opts.checkScope ? currentCheck.getStore()?.id : undefined, recovery: opts.recovery,
    heavy: opts.heavy, landingTests: opts.landingTests, testsGate: opts.testsGate, launchCheck: opts.launchCheck,
    tryTarget: opts.tryTarget,
    checkProject: opts.checkScope ? opts.checkProject ?? opts.shadow.project ?? opts.project : undefined,
    queued_at: Date.now(), build_pid: recoveringPid };
  let reported: { holder?: string; reason: string } | undefined;
  const observe = shadowJobNeeds(opts.shadow, label(job), {
    ...(job.resource ? { exclusive: job.resource } : {}),
    pressure: kind(job) === 'try-owner' ? 'critical-only' : undefined,
  }, () => job.tests?.cores);
  const needs = opts.shadow;
  const declared = observe.needs();
  job.rank = kind(job) === 'try-owner' || kind(job) === 'release' ? 0 : declared.rank;
  const scheduled = registerJob(needs.store as ForemanStore, observe.id, label(job),
    { ...needs, parallelFiles: job.tests?.cores ?? needs.parallelFiles }, {
      ...declared, ...(job.tests?.isolated && !job.resource && { exclusive: 'tests:' + job.tests.scope }),
      rank: job.rank,
      pressure: kind(job) === 'try-owner' ? 'critical-only' : undefined,
      ownerTry: kind(job) === 'try-owner',
    });
  observe('wait', 'Waiting for available resources.');
  const admission = machineSlot(base, job, signal, opts, scheduled, async (holder, reason, waitKind) => {
    scheduled.wait(reason);
    resolveWaiting(holder ?? 'the Mac');
    const message = schedulerWaitMessage(reason);
    if (reported?.reason === message && reported.holder === holder) return;
    reported = { holder, reason: message };
    observe('wait', reason);
    await opts.onWait?.(message, holder, waitKind);
  });
  const ready = admission.then(release => {
    scheduled.watch(() => slotUsage(needs.store, release.token));
    observe('start', 'The scheduler started the job.');
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      scheduled.finish();
      observe('finish', 'The job finished.');
    };
    const done: BuildRelease = Object.assign(async () => {
      await release();
      done.ownerTryOverlap = release.ownerTryOverlap;
      finish();
    }, { token: release.token, keepFolderOnly: async () => {
      const holder = active.get(release.token);
      if (!holder || holder.releasing) return;
      // Keep the PID and folder reservation until the serving command stops.
      await update(base, state => {
        const running = state.holders.find(other => other.token === release.token);
        if (!running) return;
        delete running.heavy;
        running.serving = true;
        running.label = 'the running test copy for ' + id;
        holder.job = running;
      });
      finish();
    } });
    if (active.get(release.token)?.job.serving) finish();
    return done;
  }, error => { scheduled.finish(); observe('withdraw', 'The wait ended.'); throw error; });
  return { waiting, ready };
}

export function slotUsage(store: JobNeeds['store'], token: string) {
  const pid = active.get(token)?.job.build_pid;
  return pid === undefined ? undefined : processUsage(store, pid);
}

/** The release manager still owns the live upload. Slot cleanup must not stop it. */
export async function finishReleaseBuild(slot: BuildRelease) {
  const holder = active.get(slot.token);
  if (!holder || holder.releasing || kind(holder.job) !== 'release') return;
  delete holder.job.build_pid;
  delete holder.job.build_identity;
  await slot();
}

/** Only a dead board's matching release can be handed off by recovery. */
export async function finishRecoveredBuild(pid: number, identity: string) {
  const base = root();
  const matches = (job: Job) => kind(job) === 'release' && job.build_pid === pid && job.build_identity === identity;
  const holder = snapshot(base).holders.find(matches);
  if (!holder || await alive(holder)) return;
  await update(base, state => {
    state.holders = state.holders.filter(job => !(matches(job) && job.token === holder.token &&
      job.owner === holder.owner && job.owner_identity === holder.owner_identity));
  });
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
export async function acquireBuildSlot(id: string, signal: AbortSignal, onWait: ((id: string) => unknown) | undefined, opts: BuildOptions) {
  const slot = queueBuild(id, signal, undefined, opts);
  void slot.waiting.then(holder => onWait?.(holder)).catch(() => {});
  return slot.ready;
}
export function buildBlockerKind(opts: Pick<BuildOptions, 'kind' | 'project'>, holder?: string) {
  const { holders, pending } = snapshot(root());
  const running = holders.filter(job => live(job.owner) || (job.build_pid && processGroupAlive(job.build_pid)));
  const waiting = pending.filter(job => !job.parked && live(job.owner));
  const entry: Job = { id: '', token: '', owner: process.pid, kind: opts.kind, project: opts.project };
  const job = holder === undefined ? running.find(other => !independentSetupAndCheck(entry, other) && !independentSetupAndCheck(other, entry))
    : [...running, ...waiting].find(job => job.id === holder);
  return job && kind(job);
}

export function heavyLane() {
  const { holders, pending } = snapshot(root());
  return { running: holders.filter(job => !job.serving && (live(job.owner) || (job.build_pid && processGroupAlive(job.build_pid)))).map(label),
    waiting: pending.filter(job => !job.parked && live(job.owner)).sort(byArrival).map(label) };
}
export function buildSlotBusy() {
  const { holders, pending } = snapshot(root());
  return holders.some(job => live(job.owner) || (job.build_pid && processGroupAlive(job.build_pid)))
    || pending.some(job => !job.parked && live(job.owner));
}
