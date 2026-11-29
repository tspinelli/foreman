import { AsyncLocalStorage } from 'node:async_hooks';
import type { ForemanStore } from '../core/store.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { jobNeeds, type Job } from './job-needs.ts';
import { readMachineReading } from './machine-readings.ts';
import { scheduleJobs, type SchedulerBudget, type SchedulerDecision, type SchedulerJob } from './scheduler.ts';
import { schedulerWaitMessage, taskFromLabel } from './machine-jobs.ts';

type Mode = 'old' | 'new';
type Notice = 'scheduler-idle' | 'scheduler-fallback' | 'scheduler-error' | 'machine-reading';
type Entry = {
  label: string; task: string | null; running: boolean; children: number;
  needs: SchedulerJob; reason: string; blocked?: string;
};
type Services = {
  now: () => number;
  budget: () => Promise<SchedulerBudget>;
  mode: () => Promise<Mode>;
  fallBack: () => Promise<boolean>;
  notice: (text: string, kind: Notice, recovered?: boolean) => void;
  clearNotice?: () => void;
};

export class SchedulerAdmission {
  #parent = new AsyncLocalStorage<Entry>();
  #mode: Mode = 'old';
  #jobs = new Map<string, Entry>();
  #front?: string;
  #idleSince?: number;
  #warned = false;
  #newIdleSince?: number;
  #error?: string;
  #readingOutage?: { since: number; noticed: boolean; error: string };
  #reportedErrors = new Map<string, string>();
  #refresh?: Promise<Mode>;
  #budget?: SchedulerBudget;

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
    };
    return {
      start,
      run: <T>(work: () => T) => this.#parent.run(entry, work),
      error: (error: unknown) => this.#reportError('The new scheduler could not read job costs', error),
      updateNeeds: (values: Partial<SchedulerJob>) => { Object.assign(entry.needs, values); },
      poll: () => this.#poll(),
      wait: (reason: string) => { entry.reason = reason; },
      block: (reason?: string) => { entry.blocked = reason; if (reason) entry.reason = reason; },
      claim: () => {
        let result: SchedulerDecision | undefined;
        try { result = this.#decisions().find(result => result.id === id); }
        catch (error) { this.#reportError('The new scheduler could not choose a job', error); }
        if (result?.start) { start(); return true; }
        if (result && !result.start) entry.reason = result.reason;
        return false;
      },
      reason: () => entry.reason,
      finish: () => {
        if (this.#jobs.get(id) !== entry) return;
        this.#jobs.delete(id);
        if (parent) parent.children--;
        if (this.#front === (entry.task ?? id) && ![...this.#jobs.values()].some(other => (other.task ?? other.needs.id) === (entry.task ?? id) && !other.running)) this.#front = undefined;
        if (!this.#jobs.size) this.#resetIdle();
      },
    };
  }

  #decisions() {
    if (!this.#budget) return [];
    const jobs = [...this.#jobs.values()];
    return scheduleJobs(this.#budget, jobs.filter(job => job.running).map(job => job.children ? { ...job.needs, cores: 0, memory: 0 } : job.needs),
      jobs.filter(job => !job.running && !job.blocked).map(job => ({
        ...job.needs, front: this.#front === (job.task ?? job.needs.id),
      })), this.services.now(), undefined, true);
  }

  #resetIdle() { this.#idleSince = this.#newIdleSince = undefined; this.#warned = false; }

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

  async #update(): Promise<Mode> {
    let mode = this.#mode;
    let readable = true;
    try {
      mode = this.#mode = await this.services.mode();
      this.#reportedErrors.delete('The scheduler could not read its setting');
    }
    catch (error) {
      this.#reportError('The scheduler could not read its setting', error);
      this.#budget = undefined;
      readable = false;
    }
    if (mode === 'new' && readable) {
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
    }
    const waiting = [...this.#jobs.values()].filter(job => !job.running);
    if (!waiting.length || [...this.#jobs.values()].some(job => job.running && !job.children)) {
      this.#resetIdle();
      return mode;
    }
    const now = this.services.now();
    this.#idleSince ??= now;
    const age = now - this.#idleSince;
    const reason = this.#error ?? schedulerWaitMessage(waiting[0].reason);
    if (age >= 120_000 && !this.#warned) {
      this.services.notice(`Foreman has work waiting and no jobs running for two minutes. ${waiting[0].label}. ${reason}`, 'scheduler-idle');
      this.#warned = true;
    }
    this.#newIdleSince = mode === 'new' ? this.#newIdleSince ?? now : undefined;
    if (this.#newIdleSince !== undefined && now - this.#newIdleSince >= 600_000) {
      try {
        if (await this.services.fallBack()) {
          this.services.notice(`Foreman switched back to the old scheduler after ten minutes without a job starting. ${reason}`, 'scheduler-fallback');
          this.#resetIdle();
          return this.#mode = 'old';
        }
      } catch (error) {
        this.#reportError('Foreman could not switch back to the old scheduler', error);
      }
    }
    return mode;
  }
}

const schedulers = new WeakMap<ForemanStore, SchedulerAdmission>();
const notices = new WeakMap<ForemanStore, string>();
export const schedulerReadingRecovered = (store: ForemanStore) => schedulers.get(store)?.readingRecovered();
export const schedulerNotice = (store: ForemanStore) => notices.get(store);
async function machineBudget(store: ForemanStore): Promise<SchedulerBudget> {
  const reading = await readMachineReading(store, true, undefined, 2000);
  return {
    cores: reading.allowed.cores, memory: reading.allowed.memoryBytes / 1024 ** 3,
    ...(reading.pressure !== 'normal' && { hold: 'The Mac is busy (' + reading.pressure + ' memory pressure).' }),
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
      mode: async () => (await store.readSettings()).scheduler ?? 'old',
      budget,
      fallBack: () => store.restoreOldScheduler(),
      clearNotice,
      notice: (text, kind, recovered) => {
        if (kind === 'machine-reading') {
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
