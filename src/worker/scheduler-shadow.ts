import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { jsonLines, textFile } from '../core/files.ts';
import type { ForemanStore } from '../core/store.ts';
import { scheduleJobs, type SchedulerBudget, type SchedulerDecision, type SchedulerJob } from './scheduler.ts';

type Action = 'wait' | 'start' | 'finish' | 'withdraw';
type ShadowJob = SchedulerJob & { label: string };
export type ShadowEvent = { at: number } & ({ old: Action; job: ShadowJob; reason: string } |
  { old: 'reading'; budget: SchedulerBudget });
type Unsafe = { at: number; reason: string; jobs: string[] };
type Decision = { id: string; action: 'start' | 'wait' | 'finish' | 'withdraw' | 'unavailable'; reason: string };
export type ShadowRecord = { session: string; event: ShadowEvent; shadow: Decision[]; unsafe: Unsafe[] };
const file = 'scheduler-decisions.jsonl';
const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);
const dayMs = 86_400_000;
const readingMaxAge = 60_000;
const sumCores = (jobs: Iterable<ShadowJob>) => [...jobs].reduce((sum, job) => sum + job.cores, 0);

class Simulation {
  budget?: SchedulerBudget;
  readingAt?: number;
  oldWaiting = new Map<string, ShadowJob>();
  oldRunning = new Map<string, ShadowJob>();
  waiting = new Map<string, ShadowJob>();
  running = new Map<string, ShadowJob>();
  starts = new Map<string, number>();
  completions = new Map<string, number>();

  private durations?: ReadonlyMap<string, number>;
  private schedule: typeof scheduleJobs;

  constructor(durations?: ReadonlyMap<string, number>, schedule = scheduleJobs) {
    this.durations = durations;
    this.schedule = schedule;
  }

  budgetAt(at: number) { return this.readingAt !== undefined && at - this.readingAt <= readingMaxAge ? this.budget : undefined; }

  private dispatch(at: number, unsafe: Unsafe[]): Decision[] {
    const budget = this.budgetAt(at);
    if (!budget) return [...this.waiting.keys()].map(id => ({ id, action: 'unavailable', reason: 'No recent machine reading is available.' }));
    return this.schedule(budget, [...this.running.values()], [...this.waiting.values()], at).map((decision: SchedulerDecision) => {
      const { id } = decision;
      const job = this.waiting.get(id);
      if (!decision.start) return { id, action: 'wait', reason: decision.reason };
      if (job) {
        const holder = job.exclusive === undefined ? undefined
          : [...this.running.values()].find(running => running.exclusive === job.exclusive);
        this.waiting.delete(id);
        this.running.set(id, job);
        const running = [...this.running.values()];
        const jobs = running.map(entry => entry.id);
        if (sumCores(running) > budget.cores + 1e-9) unsafe.push({ at, reason: 'Core budget exceeded.', jobs });
        if (running.reduce((sum, entry) => sum + entry.memory, 0) > budget.memory + 1e-9) unsafe.push({ at, reason: 'Memory budget exceeded.', jobs });
        if (holder) unsafe.push({ at, reason: 'Exclusive resource shared: ' + job.exclusive, jobs: [holder.id, id] });
        this.starts.set(id, at);
        const duration = this.durations?.get(id);
        if (duration !== undefined) this.completions.set(id, at + duration);
      }
      return { id, action: 'start', reason: 'The job fits the available budget and exclusive resources.' };
    });
  }

  complete(at: number) {
    for (const [id, end] of this.completions) if (end === at) {
      this.completions.delete(id);
      this.running.delete(id);
    }
    const unsafe: Unsafe[] = [];
    this.dispatch(at, unsafe);
    return unsafe;
  }

  accept(event: ShadowEvent) {
    const { at, old } = event;
    const shadow: Decision[] = [];
    if (old === 'reading') { this.budget = event.budget; this.readingAt = at; }
    else {
      const { job } = event, { id } = job;
      if (old === 'start' || old === 'wait') {
        if (old === 'wait') this.oldWaiting.set(id, job);
        else { this.oldWaiting.delete(id); this.oldRunning.set(id, job); }
        if (!this.starts.has(id)) this.waiting.set(id, job);
      } else {
        this.oldWaiting.delete(id);
        this.oldRunning.delete(id);
        if (old === 'withdraw' || !this.durations?.has(id)) {
          if (this.running.delete(id)) shadow.push({ id, action: old, reason: event.reason });
          this.completions.delete(id);
          if (this.waiting.delete(id)) shadow.push({ id, action: 'withdraw', reason: 'The old job ended before the shadow could start it.' });
        }
        if (!shadow.length) shadow.push({ id, action: old, reason: event.reason });
        if (!this.durations) this.starts.delete(id);
      }
    }
    const unsafe: Unsafe[] = [];
    shadow.push(...this.dispatch(at, unsafe));
    if (old !== 'reading' && !shadow.some(decision => decision.id === event.job.id)) {
      shadow.push({ id: event.job.id, action: 'start', reason: 'The shadow already started this job.' });
    }
    return { shadow, unsafe };
  }
}

export class SchedulerShadow {
  private simulation: Simulation;
  private session: ReturnType<typeof randomUUID>;

  constructor(session = randomUUID(), schedule = scheduleJobs) {
    this.session = session;
    this.simulation = new Simulation(undefined, schedule);
  }
  record(event: ShadowEvent): ShadowRecord {
    return { session: this.session, event, ...this.simulation.accept(event) };
  }
}

export function summarizeShadow(records: ShadowRecord[]) {
  const makeLane = () => ({ waiting_ms: 0, used_core_ms: 0, allowed_core_ms: 0 });
  const days = new Map<string, {
    date: string; observed_ms: number; decisions: number; without_budget: number;
    old: ReturnType<typeof makeLane>; shadow: ReturnType<typeof makeLane>;
    starts: { id: string; job: string; old_at: number; shadow_at: number | null; sooner_ms: number | null }[];
    unsafe: Unsafe[];
  }>();
  const day = (at: number) => {
    const date = utcDay(at);
    if (!days.has(date)) days.set(date, { date, observed_ms: 0, decisions: 0, without_budget: 0, old: makeLane(), shadow: makeLane(), starts: [], unsafe: [] });
    return days.get(date)!;
  };
  const sessions = new Map<string, ShadowRecord[]>();
  for (const record of records) {
    const rows = sessions.get(record.session) ?? [];
    rows.push(record);
    sessions.set(record.session, rows);
  }

  for (const rows of sessions.values()) {
    const actualStarts = new Map<string, Extract<ShadowEvent, { job: ShadowJob }>>();
    const durations = new Map<string, number>();
    for (const { event } of rows) {
      if (event.old === 'start') actualStarts.set(event.job.id, event);
      if (event.old === 'finish') {
        const started = actualStarts.get(event.job.id);
        if (started) durations.set(event.job.id, Math.max(1, event.at - started.at));
      }
    }

    const simulation = new Simulation(durations);
    let last = rows[0].event.at;
    function integrate(until: number) {
      const budget = simulation.budgetAt(last);
      const coveredUntil = Math.min(until, (simulation.readingAt ?? -Infinity) + readingMaxAge);
      if (budget) for (let at = last; at < coveredUntil;) {
        const end = Math.min(coveredUntil, (Math.floor(at / dayMs) + 1) * dayMs);
        const ms = end - at, current = day(at);
        current.observed_ms += ms;
        for (const [lane, waiting, running] of [
          [current.old, simulation.oldWaiting, simulation.oldRunning],
          [current.shadow, simulation.waiting, simulation.running],
        ] as const) {
          if (!waiting.size) continue;
          lane.waiting_ms += ms;
          lane.used_core_ms += ms * sumCores(running.values());
          lane.allowed_core_ms += ms * budget.cores;
        }
        at = end;
      }
      last = until;
    }
    for (const { event, unsafe } of rows) {
      for (;;) {
        let end = Infinity;
        for (const completion of simulation.completions.values()) end = Math.min(end, completion);
        if (end > event.at) break;
        integrate(end);
        day(end).unsafe.push(...simulation.complete(end));
      }
      integrate(event.at);
      const current = day(event.at);
      if (event.old !== 'reading') {
        current.decisions++;
        if (!simulation.budgetAt(event.at)) current.without_budget++;
      }
      // The recorded live path and duration-adjusted replay can expose different conflicts.
      const replay = simulation.accept(event);
      const seen = new Set<string>();
      for (const issue of [...unsafe, ...replay.unsafe]) {
        const key = JSON.stringify([issue.reason, [...issue.jobs].sort()]);
        if (!seen.has(key)) current.unsafe.push(issue);
        seen.add(key);
      }
    }
    for (const [id, { at, job }] of actualStarts) {
      const shadowAt = simulation.starts.get(id) ?? null;
      day(at).starts.push({ id, job: job.label, old_at: at, shadow_at: shadowAt, sooner_ms: shadowAt === null ? null : at - shadowAt });
    }
  }
  const ratio = (lane: ReturnType<typeof makeLane>) => lane.allowed_core_ms ? lane.used_core_ms / lane.allowed_core_ms : null;
  return [...days.values()].sort((a, b) => a.date.localeCompare(b.date)).map(row => ({
    ...row, old: { ...row.old, utilization: ratio(row.old) }, shadow: { ...row.shadow, utilization: ratio(row.shadow) },
  }));
}

export type ShadowStore = Pick<ForemanStore, 'path'> & Partial<Pick<ForemanStore, 'schedulerShadowEnabled' | 'root'>>;
const states = new WeakMap<ShadowStore, { shadow?: SchedulerShadow; writes: Promise<void>; logPath?: string; at?: number; writeErrors: number }>();
function state(store: ShadowStore) {
  if (!states.has(store)) states.set(store, { writes: Promise.resolve(), writeErrors: 0 });
  return states.get(store)!;
}

function record(store: ShadowStore, event: ShadowEvent) {
  const current = state(store);
  const row = current.shadow!.record({ ...event, at: current.at = Math.max(event.at, current.at ?? 0) });
  current.writes = current.writes.then(async () => {
    if (!current.logPath) {
      const cache = await store.path('cache');
      await mkdir(cache, { recursive: true });
      current.logPath = join(cache, file);
    }
    const output = await open(current.logPath, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
    try { await output.appendFile(JSON.stringify(row) + '\n'); }
    finally { await output.close(); }
  }).catch(() => { current.writeErrors++; });
}

function enabled(store: ShadowStore) {
  const current = state(store);
  if (store.schedulerShadowEnabled !== true || !store.root) { current.shadow = undefined; return false; }
  current.shadow ??= new SchedulerShadow();
  return true;
}

export function shadowReading(store: ShadowStore, budget: SchedulerBudget, at: number) {
  if (!enabled(store)) return;
  try { record(store, { old: 'reading', at, budget }); }
  catch { state(store).writeErrors++; }
}

export function shadowJob(store: ShadowStore, label: string, needs: () => Omit<ShadowJob, 'id' | 'label' | 'queuedAt'>, queuedAt = Date.now()) {
  let session: SchedulerShadow | undefined, id: string | undefined, started = false, previous: string | undefined, previousFront: boolean | undefined;
  return (old: Action, reason: string) => {
    const at = Date.now();
    if (!enabled(store)) return;
    const current = state(store);
    if (session !== current.shadow) { session = current.shadow; id = undefined; started = false; previous = undefined; }
    if ((old === 'finish' || old === 'withdraw') && !id) return;
    try {
      const currentNeeds = needs();
      if (old === 'wait' && previous === reason && previousFront === currentNeeds.front) return;
      previousFront = currentNeeds.front;
      if (old === 'start') started = true;
      if (old === 'finish' && !started) old = 'withdraw';
      previous = reason;
      record(store, { old, at, job: { ...currentNeeds, id: id ??= randomUUID(), label, queuedAt }, reason });
    }
    catch { current.writeErrors++; }
    if (old === 'finish' || old === 'withdraw') { id = undefined; previous = undefined; started = false; }
  };
}

export function flushShadow(store: ShadowStore) { return states.get(store)?.writes; }

export async function shadowReport(store: ForemanStore) {
  await flushShadow(store);
  const log = await textFile(await store.path('cache', file), '');
  const days = summarizeShadow(jsonLines<ShadowRecord>(log));
  return { enabled: store.schedulerShadowEnabled, write_errors: states.get(store)?.writeErrors ?? 0, days };
}
