import { defaultCoresShareWhileActive } from '../core/types.ts';
import type { ForemanStore } from '../core/index.ts';
import { cachedMachineHistory, cachedMachineReading } from '../worker/machine-readings.ts';
import { machineJobs } from '../worker/machine-jobs.ts';
import { machineCosts, runningProcesses } from '../worker/job-needs.ts';
import { liveScheduler, schedulerNotice } from '../worker/scheduler-admission.ts';
import { providerLevels } from '../worker/provider-levels.ts';
import { sleptToday } from '../worker/power-watch.ts';
import { tidyReport } from '../worker/size-tidy.ts';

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
    memory: reading?.memory.total ?? null,
    running: running.length, waiting: waiting.length,
  };
}

const day = 86_400_000;
const minute = 60_000;
function waitCategory(reason: string) {
  if (/^(Waiting for the Mac to calm down\b|The Mac is busy \(|Waiting for (a free core|free memory) \(the Mac is busy\))/.test(reason)) return 0;
  if (/^Waiting for [^:]+: both change /.test(reason)) return 1;
  if (reason.startsWith('Starts after ')) return 2;
  return 3;
}

function minutePoint(at: number) {
  return { at, elapsed: 0, used: 0, server: 0, other: 0, allowed: 0, load: 0, loadTime: 0,
    waited: 0, waitingOther: 0, waits: [0, 0, 0, 0], reasons: new Set<string>(),
    tasks: new Map<string, string | null>(), hasTasks: false, groups: new Map<string, number>(), groupTime: 0 };
}

export function historySummary(readings: ReturnType<typeof cachedMachineHistory>, now: number) {
  const from = now - day;
  const samples = readings.filter(sample => sample.at >= from && sample.at <= now);
  const points: ReturnType<typeof minutePoint>[] = [];
  const waiting = new Map<string, number>();
  const changes = [];
  let used = 0, allowed = 0;
  for (const [index, sample] of samples.entries()) {
    const previous = samples[index - 1];
    const elapsed = Math.max(0, Math.min(minute, (samples[index + 1]?.at ?? now) - sample.at));
    const reasons = new Set(sample.waiting);
    for (const task of sample.tasks ?? []) if (task.reason) reasons.add(task.reason);
    const categories = new Set([...reasons].map(waitCategory));
    for (let at = sample.at; at < sample.at + elapsed;) {
      const end = Math.min(sample.at + elapsed, (Math.floor(at / minute) + 1) * minute);
      const ms = end - at;
      let point = points.at(-1);
      if (!point || point.at + point.elapsed !== at || Math.floor(point.at / minute) !== Math.floor(at / minute)) {
        point = minutePoint(at);
        points.push(point);
      }
      point.elapsed += ms;
      point.used += ms * sample.cores.jobs;
      point.server += ms * sample.cores.server;
      point.other += ms * sample.cores.other;
      point.allowed += ms * sample.allowed.cores;
      if (sample.load1 != null) {
        point.load += ms * sample.load1;
        point.loadTime += ms;
      }
      if (categories.size) {
        point.waited += ms;
        point.waitingOther += ms * sample.cores.other;
        for (const category of categories) point.waits[category] += ms;
        for (const reason of reasons) point.reasons.add(reason);
      }
      point.hasTasks ||= sample.tasks !== undefined;
      for (const { id, reason } of sample.tasks ?? []) {
        if (reason || !point.tasks.has(id)) point.tasks.set(id, reason);
      }
      if (sample.processGroups) {
        point.groupTime += ms;
        for (const [name, group] of Object.entries(sample.processGroups)) {
          point.groups.set(name, (point.groups.get(name) ?? 0) + ms * group.cores);
        }
      }
      at = end;
    }
    if (sample.waiting?.length || sample.cores.jobs >= 0.1) {
      used += elapsed * sample.cores.jobs;
      allowed += elapsed * sample.allowed.cores;
    }
    if (reasons.size) {
      for (const reason of reasons) waiting.set(reason, (waiting.get(reason) ?? 0) + elapsed);
    }
    if (sample.limits && previous?.limits && new Date(sample.at).toDateString() === new Date(now).toDateString()) {
      const before = previous.limits.test_files_at_once, after = sample.limits.test_files_at_once;
      if (before !== after) changes.push({ at: sample.at, limit: 'test_files_at_once', before, after });
    }
  }
  return {
    from, now,
    points: points.map(p => ({
      at: p.at, elapsed: p.elapsed, used: p.used / p.elapsed, server: p.server / p.elapsed,
      other: p.other / p.elapsed, allowed: p.allowed / p.elapsed, load: p.loadTime ? p.load / p.loadTime : null,
      waits: p.waits, waited: p.waited, waitingOther: p.waitingOther, reasons: [...p.reasons],
      tasks: p.hasTasks ? Array.from(p.tasks, ([id, reason]) => ({ id, reason })) : undefined,
      groups: p.groupTime ? Object.fromEntries([...p.groups].sort((a, b) => b[1] - a[1]).slice(0, 5)
        .map(([name, sum]) => [name, { cores: sum / p.groupTime }])) : undefined,
    })),
    utilization: allowed ? used / allowed : null,
    waiting: [...waiting].sort((a, b) => b[1] - a[1]), changes,
  };
}

export async function machinePage(store: ForemanStore) {
  const now = Date.now();
  const file_sizes = tidyReport(store);
  const [costs, projects, levels, settings] = await Promise.all([
    machineCosts(store), store.listProjects(),
    providerLevels(store), store.readSettings(),
  ]);
  const jobs = currentJobs(store);
  jobs.waiting = jobs.waiting.map(job => ({ ...job, front: liveScheduler(store).isFront(job.id, job.task) }));
  return { now, cores_share_while_active: settings.cores_share_while_active ?? defaultCoresShareWhileActive, slept_today_ms: sleptToday(now), scheduler_notice: schedulerNotice(store),
    reading_error: liveScheduler(store).readingError(), reading: cachedMachineReading(store), ...jobs, history: historySummary(cachedMachineHistory(store), now),
    ...costs, provider_levels: (['claude', 'codex'] as const).map(agent => ({ agent, ...levels.view(agent) })),
    file_sizes, projects: projects.map(({ id, name }) => ({ id, name })) };
}
