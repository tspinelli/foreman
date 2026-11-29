import type { ForemanStore } from '../core/index.ts';
import { cachedMachineHistory, cachedMachineReading } from '../worker/machine-readings.ts';
import { machineJobs } from '../worker/machine-jobs.ts';
import { machineCosts, runningProcesses } from '../worker/job-needs.ts';
import { liveScheduler, schedulerNotice } from '../worker/scheduler-admission.ts';
import { providerLevels } from '../worker/provider-levels.ts';
import { shadowReport } from '../worker/scheduler-shadow.ts';

function currentJobs(store: ForemanStore) {
  const jobs = machineJobs(store);
  const processes = runningProcesses(store);
  const waiting = jobs.filter(job => job.waiting);
  const running = jobs.filter(job => !job.waiting && !(
    job.label.startsWith('Task ') && [...jobs, ...processes].some(other => other !== job && other.task && other.task === job.task)
  )).map(job => {
    const matches = processes.filter(process => process.kind === job.kind && process.project === job.project);
    const exact = matches.find(process => process.label === job.label || job.task && process.task === job.task);
    const sameKind = jobs.filter(other => !other.waiting && other.kind === job.kind && other.project === job.project);
    const process = exact ?? (matches.length === 1 && !matches[0].task && sameKind.length === 1 ? matches[0] : undefined);
    if (process) processes.splice(processes.indexOf(process), 1);
    return { ...job, cores: process?.cores ?? null, bytes: process?.bytes ?? null };
  });
  return { waiting, running: [...running, ...processes] };
}

export function machineMeter(store: ForemanStore) {
  const reading = cachedMachineReading(store);
  const { running, waiting } = currentJobs(store);
  return {
    cores: reading?.cores.total ?? null, capacity: reading?.logicalCores ?? null,
    running: running.length, waiting: waiting.length,
  };
}

const day = 86_400_000;
const minute = 60_000;
const roundCores = (cores: number) => Math.round(cores * 100) / 100;

export function historySummary(readings: ReturnType<typeof cachedMachineHistory>, now: number) {
  const from = now - day;
  const samples = readings.filter(sample => sample.at >= from && sample.at <= now);
  const points = new Map<number, { at: number; used: number; allowed: number; server: number; idle: boolean; gap: boolean }>();
  const waiting = new Map<string, number>();
  const changes = [];
  let used = 0, allowed = 0;
  for (const [index, sample] of samples.entries()) {
    const previous = samples[index - 1];
    const elapsed = Math.max(0, Math.min(minute, (samples[index + 1]?.at ?? now) - sample.at));
    const bucket = Math.floor(sample.at / minute) * minute;
    const point = points.get(bucket);
    const idle = Boolean(sample.waiting?.length) && sample.cores.jobs < 0.1;
    if (point) {
      // Plot the budget observed at the peak so the two lines can be compared.
      if (sample.cores.jobs >= point.used) {
        point.used = sample.cores.jobs;
        point.allowed = sample.allowed.cores;
      }
      point.server = Math.max(point.server, sample.cores.server);
      point.idle ||= idle;
    } else {
      points.set(bucket, { at: Math.max(from, bucket), used: sample.cores.jobs, allowed: sample.allowed.cores,
        server: sample.cores.server, idle, gap: Boolean(previous && sample.at - previous.at > minute) });
    }
    if (sample.waiting?.length || sample.cores.jobs >= 0.1) {
      used += elapsed * sample.cores.jobs;
      allowed += elapsed * sample.allowed.cores;
    }
    if (sample.waiting?.length) {
      for (const reason of sample.waiting) waiting.set(reason, (waiting.get(reason) ?? 0) + elapsed);
    }
    if (sample.limits && previous?.limits && new Date(sample.at).toDateString() === new Date(now).toDateString()) {
      for (const limit of ['concurrency', 'heavy_at_once', 'test_files_at_once'] as const) {
        if (sample.limits[limit] !== previous.limits[limit]) changes.push({ at: sample.at, limit, before: previous.limits[limit], after: sample.limits[limit] });
      }
    }
  }
  return {
    from, now,
    points: [...points.values()].map(point => ({ ...point, used: roundCores(point.used),
      allowed: roundCores(point.allowed), server: roundCores(point.server) })),
    utilization: allowed ? used / allowed : null,
    waiting: [...waiting].sort((a, b) => b[1] - a[1]), changes,
  };
}

const shadowSummaries = new WeakMap<ForemanStore, { report: ReturnType<typeof shadowReport>; refreshAt: number }>();
function machineShadow(store: ForemanStore, now: number) {
  const cached = shadowSummaries.get(store);
  if (cached && now < cached.refreshAt) return cached.report;

  const report = shadowReport(store).then(result => ({ ...result, days: result.days.slice(-2) }));
  const entry = { report, refreshAt: Infinity };
  shadowSummaries.set(store, entry);
  const setExpiry = () => { entry.refreshAt = Date.now() + minute; };
  void report.then(setExpiry, setExpiry);
  return report;
}

export async function machinePage(store: ForemanStore) {
  const now = Date.now();
  // Read settings first so the current shadow toggle is reflected even with the worker off.
  const { scheduler = 'old' } = await store.readSettings();
  const [costs, shadow, projects, levels] = await Promise.all([
    machineCosts(store), store.schedulerShadowEnabled ? machineShadow(store, now) : null, store.listProjects(),
    scheduler === 'new' ? providerLevels(store) : undefined,
  ]);
  const jobs = currentJobs(store);
  if (scheduler === 'new') jobs.waiting = jobs.waiting.map(job => ({ ...job, front: liveScheduler(store).isFront(job.id, job.task) }));
  return { now, scheduler, scheduler_notice: schedulerNotice(store),
    reading_error: scheduler === 'new' ? liveScheduler(store).readingError() : undefined, reading: cachedMachineReading(store), ...jobs, history: historySummary(cachedMachineHistory(store), now),
    ...costs, shadow, provider_levels: levels && (['claude', 'codex'] as const).map(agent => ({ agent, ...levels.view(agent) })),
    projects: projects.map(({ id, name }) => ({ id, name })) };
}
