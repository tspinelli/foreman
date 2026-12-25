import { AsyncLocalStorage } from 'node:async_hooks';
import type { ForemanStore } from '../core/store.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { jobNeeds, type Job, type processUsage } from './job-needs.ts';
import { lowMemoryWarning, memoryPressureBusy } from './machine.ts';
import { readMachineReading } from './machine-readings.ts';
import { scheduleJobs, type SchedulerBudget, type SchedulerDecision, type SchedulerJob } from './scheduler.ts';
import { schedulerWaitMessage, taskFromLabel } from './machine-jobs.ts';

type Notice = 'scheduler-idle' | 'scheduler-error' | 'machine-reading' | 'machine-hold';
type ReleasePhase = 'tests' | 'build' | 'upload';
const releaseWaitReasons: Record<ReleasePhase, string> = {
  tests: 'Waiting for the release to finish its tests',
  build: 'Waiting for the release to finish its build',
  upload: 'Waiting for the release to finish uploading',
};
type Entry = {
  label: string; task: string | null; running: boolean; children: number;
  needs: SchedulerJob; reason: string; blocked?: string;
  live?: () => ReturnType<typeof processUsage>; lowSince?: number; sampledAt?: number;
  charge?: Pick<SchedulerJob, 'cores' | 'memory'>;
};
const lowUsageMs = 180_000, maxSampleGapMs = 30_000;
type Services = {
  now: () => number;
  budget: () => Promise<SchedulerBudget>;
  notice: (text: string, kind: Notice, recovered?: boolean) => void;
  clearNotice?: () => void;
};

export class SchedulerAdmission {
  #parent = new AsyncLocalStorage<Entry>();
  #jobs = new Map<string, Entry>();
  #front?: string;
  #idleSince?: number;
  #warned = false;
  #machineHold?: { since: number; noticed: boolean };
  #error?: string;
  #readingOutage?: { since: number; noticed: boolean; error: string };
  #reportedErrors = new Map<string, string>();
  #refresh?: Promise<'new'>;
  #budget?: SchedulerBudget;
  #releasePhase?: ReleasePhase;

  private readonly services: Services;

  constructor(services: Services) {
    this.services = services;
  }

  moveToFront(id: string) {
    const target = [...this.#jobs.values()].find(job => !job.running && (job.needs.id === id || job.task === id));
    if (!target) return false;
    this.#front = target.task ?? target.needs.id;
    return true;
  }

  isFront(id: string, task: string | null) { return this.#front === (task ?? id); }

  setReleasePhase(phase: ReleasePhase | undefined) { this.#releasePhase = phase; }

  readingError() { return this.#readingOutage?.error; }

  readingRecovered() {
    const outage = this.#readingOutage;
    this.#readingOutage = undefined;
    if (outage?.noticed) this.services.notice('Machine readings are back.', 'machine-reading', true);
  }

  waitingTasks() {
    return [...new Set([...this.#jobs.values()].flatMap(job => !job.running && job.task ? [job.task] : []))];
  }

  register(id: string, label: string, needs: Omit<SchedulerJob, 'id' | 'queuedAt'>) {
    const at = this.services.now();
    const parent = this.#parent.getStore();
    // A child takes over the resource budget while its task waits for it.
    if (parent) parent.children++;
    const entry: Entry = { label, task: taskFromLabel(label) ?? parent?.task ?? null, running: false, children: 0,
      needs: { ...needs, id, queuedAt: at }, reason: 'Waiting for the Mac to be measured.' };
    this.#jobs.set(id, entry);
    const start = () => {
      if (entry.running) return;
      entry.running = true;
      if (this.#front === (entry.task ?? id)) this.#front = undefined;
      this.#resetIdle();
      this.services.clearNotice?.();
      this.#clearMachineHold();
    };
    return {
      id, start,
      isFront: () => this.isFront(id, entry.task),
      run: <T>(work: () => T) => this.#parent.run(entry, work),
      error: (error: unknown) => this.#reportError('The new scheduler could not read job costs', error),
      updateNeeds: (values: Partial<SchedulerJob>) => { Object.assign(entry.needs, values); },
      watch: (live: NonNullable<Entry['live']>) => { entry.live = live; },
      poll: () => this.#poll(),
      hasPositiveBudget: () => this.#budget !== undefined && this.#budget.cores > 0 && this.#budget.memory > 0,
      wait: (reason: string) => { entry.reason = reason; },
      block: (reason?: string) => { entry.blocked = reason; if (reason) entry.reason = reason; },
      claim: (stalled = false) => {
        let result: SchedulerDecision | undefined;
        try { result = this.#decisions(stalled ? id : undefined).find(result => result.id === id); }
        catch (error) { this.#reportError('The new scheduler could not choose a job', error); }
        if (result?.start) { start(); return true; }
        if (result && !result.start) entry.reason = result.reason;
        return false;
      },
      fitsWithout: (ids: ReadonlySet<string>) => this.#decisions(undefined, ids, id).some(result => result.id === id && result.start),
      reason: () => entry.reason,
      finish: () => {
        if (this.#jobs.get(id) !== entry) return;
        this.#jobs.delete(id);
        if (parent) parent.children--;
        if (this.#front === (entry.task ?? id) && ![...this.#jobs.values()].some(other => (other.task ?? other.needs.id) === (entry.task ?? id) && !other.running)) this.#front = undefined;
        if (!this.#jobs.size) this.#resetIdle();
        if (this.#machineHold && (parent?.running && !parent.children || ![...this.#jobs.values()].some(job => !job.running))) {
          this.#clearMachineHold();
        }
      },
    };
  }

  #decisions(stalledId?: string, omitted?: ReadonlySet<string>, unblockedId?: string) {
    const budget = this.#budget;
    if (!budget) return [];
    const now = this.services.now();
    const jobs = [...this.#jobs.values()];
    const running = jobs.filter(job => job.running && !omitted?.has(job.needs.id)).map(job => {
      if (job.children) return { ...job.needs, cores: 0, memory: 0 };
      if (job.charge && job.sampledAt !== undefined && now - job.sampledAt <= maxSampleGapMs) return { ...job.needs, ...job.charge };
      return job.needs;
    });
    const waiting = jobs.filter(job => !job.running && (!job.blocked || job.needs.id === unblockedId)).map(job => ({
      ...job.needs, front: this.#front === (job.task ?? job.needs.id),
      stalled: job.needs.id === stalledId,
    }));
    const decisions = scheduleJobs(budget, running, waiting, now, undefined, true);
    const isRelease = (job: SchedulerJob) => job.exclusive?.startsWith('release-and-signing:');
    const needsCapacity = (decision: SchedulerDecision) => !decision.start && /^needs \S+ (cores|GB of memory), /.test(decision.reason);
    if (!decisions.some(needsCapacity) || !running.some(isRelease)) return decisions;

    const withoutReleaseCharge = running.map(job => isRelease(job) ? { ...job, cores: 0, memory: 0 } : job);
    const wouldStart = new Set(scheduleJobs(budget, withoutReleaseCharge, waiting, now, undefined, true)
      .filter(result => result.start).map(result => result.id));
    const reason = this.#releasePhase ? releaseWaitReasons[this.#releasePhase] : 'Waiting for the release to free cores';
    return decisions.map<SchedulerDecision>(result => needsCapacity(result) && wouldStart.has(result.id)
      ? { id: result.id, start: false, reason } : result);
  }

  #resetIdle() { this.#idleSince = undefined; this.#warned = false; }

  #clearMachineHold() {
    const hold = this.#machineHold;
    this.#machineHold = undefined;
    if (hold?.noticed) this.services.notice('Work can start again: the memory pressure eased or a job started.', 'machine-hold', true);
  }

  #reportError(message: string, error: unknown) {
    const reason = message + '. ' + String(error).split('\n')[0];
    if (this.#reportedErrors.get(message) !== reason) this.services.notice(reason, 'scheduler-error');
    this.#reportedErrors.set(message, reason);
    this.#error = reason;
  }

  #poll() {
    this.#refresh ??= this.#update().finally(() => { this.#refresh = undefined; });
    return this.#refresh;
  }

  async #update(): Promise<'new'> {
    try {
      this.#budget = await this.services.budget();
    } catch (error) {
      this.#budget = undefined;
      const now = this.services.now();
      const detail = String(error).split('\n')[0];
      const reason = 'Foreman could not measure the Mac. ' + detail;
      const outage = this.#readingOutage ??= { since: now, noticed: false, error: reason };
      outage.error = reason;
      this.#error = 'The new scheduler could not measure available resources. ' + detail;
      if (!outage.noticed && now - outage.since >= 120_000) {
        outage.noticed = true;
        const since = new Date(outage.since).toLocaleString();
        const waiting = [...new Set([...this.#jobs.values()].filter(job => !job.running).map(job => job.label))];
        const jobs = waiting.length ? `Waiting: ${waiting.join(', ')}.` : 'No jobs are waiting.';
        this.services.notice(`Foreman has been unable to measure the Mac’s available resources since ${since}. ${jobs}`, 'machine-reading');
      }
    }
    const observedAt = this.services.now();
    for (const job of this.#jobs.values()) {
      if (!job.running || !job.live) continue;
      const usage = job.live();
      const sampledAt = usage?.readAt;
      const memory = usage?.bytes == null ? undefined : usage.bytes / 1024 ** 3;
      if (sampledAt !== undefined && observedAt - sampledAt <= maxSampleGapMs && usage?.cores != null &&
          memory !== undefined && usage.cores < job.needs.cores / 2 && memory < job.needs.memory / 2) {
        if (job.sampledAt !== undefined && sampledAt - job.sampledAt > maxSampleGapMs) job.lowSince = undefined;
        job.lowSince ??= sampledAt;
        job.charge = sampledAt - job.lowSince >= lowUsageMs ? { cores: Math.max(1, usage.cores), memory: Math.max(1, memory) } : undefined;
      } else {
        job.lowSince = undefined;
        job.charge = undefined;
      }
      job.sampledAt = sampledAt;
    }
    if (this.#budget) {
      this.readingRecovered();
      this.#error = undefined;
      try {
        for (const result of this.#decisions()) {
          const job = this.#jobs.get(result.id);
          if (job) job.reason = result.start ? 'The job fits the available resources and is waiting to start.' : result.reason;
        }
        this.#reportedErrors.delete('The new scheduler could not measure available resources');
      } catch (error) {
        this.#budget = undefined;
        this.#reportError('The new scheduler could not measure available resources', error);
      }
    }
    const waiting = [...this.#jobs.values()].filter(job => !job.running);
    const running = [...this.#jobs.values()].some(job => job.running && !job.children);
    const budget = this.#budget;
    if (budget?.hold && waiting.length && !running && waiting.every(job => !job.blocked && (job.reason === budget.hold || job.reason === budget.criticalHold))) {
      const now = this.services.now();
      const incident = this.#machineHold ??= { since: now, noticed: false };
      if (!incident.noticed && now - incident.since >= 600_000) {
        incident.noticed = true;
        const pressure = budget.criticalHold ? 'critical' : 'warn';
        const jobs = [...new Set(waiting.map(job => job.label))].join(', ');
        this.services.notice(`Foreman has held all waiting work for 10 minutes because the Mac is under ${pressure} memory pressure. Waiting: ${jobs}.`, 'machine-hold');
      }
    } else this.#clearMachineHold();
    if (!waiting.length || running) {
      this.#resetIdle();
      return 'new';
    }
    const now = this.services.now();
    this.#idleSince ??= now;
    const age = now - this.#idleSince;
    const reason = this.#error ?? schedulerWaitMessage(waiting[0].reason);
    if (age >= 120_000 && !this.#warned) {
      this.services.notice(`Foreman has work waiting and no jobs running for two minutes. ${waiting[0].label}. ${reason}`, 'scheduler-idle');
      this.#warned = true;
    }
    return 'new';
  }
}

const schedulers = new WeakMap<ForemanStore, SchedulerAdmission>();
const notices = new WeakMap<ForemanStore, string>();
const machineHoldNotices = new WeakMap<ForemanStore, string>();
export const schedulerReadingRecovered = (store: ForemanStore) => schedulers.get(store)?.readingRecovered();
export const schedulerNotice = (store: ForemanStore) => machineHoldNotices.get(store) ?? notices.get(store);
async function machineBudget(store: ForemanStore): Promise<SchedulerBudget> {
  return budgetFromReading(await readMachineReading(store, true, undefined, 2000));
}

export function budgetFromReading(reading: Pick<Awaited<ReturnType<typeof readMachineReading>>, 'pressure' | 'freePercent' | 'allowed'>): SchedulerBudget {
  const held = memoryPressureBusy(reading);
  const smallBudget = lowMemoryWarning(reading);
  return {
    cores: smallBudget ? 2 : reading.allowed.cores,
    memory: smallBudget ? 2 : reading.allowed.memoryBytes / 1024 ** 3,
    ...(held && { hold: 'The Mac is busy (' + reading.pressure + ' memory pressure).' }),
    ...(reading.pressure === 'critical' && { criticalHold: 'The Mac is busy (critical memory pressure).' }),
  };
}

let reader = machineBudget;
export function setSchedulerMachineReader(fn = machineBudget) { reader = fn; }

export function liveScheduler(store: ForemanStore, budget = () => reader(store)) {
  let scheduler = schedulers.get(store);
  if (!scheduler) {
    let expiry: ReturnType<typeof setTimeout> | undefined;
    const clearNotice = () => {
      clearTimeout(expiry);
      if (notices.delete(store)) store.changes.emit('scheduler-notice');
    };
    scheduler = new SchedulerAdmission({
      now: Date.now,
      budget,
      clearNotice,
      notice: (text, kind, recovered) => {
        if (kind === 'machine-hold') {
          if (recovered) machineHoldNotices.delete(store);
          else machineHoldNotices.set(store, text);
        }
        if (kind === 'machine-reading' || kind === 'machine-hold') {
          store.changes.emit('scheduler-notice', text, kind, recovered);
          return;
        }
        clearTimeout(expiry);
        notices.set(store, text);
        store.changes.emit('scheduler-notice', text, kind);
        expiry = setTimeout(clearNotice, 120_000).unref();
      },
    });
    schedulers.set(store, scheduler);
  }
  return scheduler;
}

export function setReleasePhase(store: ForemanStore, phase: ReleasePhase | undefined) {
  liveScheduler(store).setReleasePhase(phase);
}

export function registerJob(store: ForemanStore, id: string, label: string, job: Job, needs: Omit<SchedulerJob, 'id' | 'queuedAt'>) {
  const scheduler = liveScheduler(store);
  const registration = scheduler.register(id, label, { ...needs, allowOversize: job.kind === 'build' || job.kind === 'release' });
  let measured: Promise<void> | undefined;
  const measure = () => measured ??= jobNeeds(job).then(({ cores, memory }) => {
    registration.updateNeeds({ cores, memory });
  }).catch(registration.error);
  return { ...registration, measure, async poll() {
    const mode = await registration.poll();
    if (mode === 'new') await measure();
    return mode;
  } };
}

export async function awaitLightAdmission(admission: ReturnType<typeof registerJob>, signal: AbortSignal, onWait?: (reason: string) => unknown, hold?: () => string | undefined) {
  let last: string | undefined;
  while (await admission.poll() === 'new') {
    signal.throwIfAborted();
    const blocked = hold?.();
    admission.block(blocked);
    if (!blocked && admission.claim()) return true;
    const reason = schedulerWaitMessage(admission.reason());
    if (last !== reason) { last = reason; await onWait?.(reason); }
    await sleep(250, undefined, { signal });
  }
  return false;
}
