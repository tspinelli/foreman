import { defaultCoresShareWhileActive } from '../core/types.ts';
import type { ForemanStore } from '../core/index.ts';
import { cachedMachineHistory, cachedMachineReading, readingWaits } from '../worker/machine-readings.ts';
import { machineJobs } from '../worker/machine-jobs.ts';
import { machineCosts, runningProcesses } from '../worker/job-needs.ts';
import { liveScheduler, schedulerNotice } from '../worker/scheduler-admission.ts';
import { providerLevels } from '../worker/provider-levels.ts';
import { sleptToday } from '../worker/power-watch.ts';
import { tidyReport } from '../worker/size-tidy.ts';
import { cpuBusy, readMachine } from '../worker/machine.ts';
import { runnableThreadLeader } from '../worker/machine-processes.ts';

export async function machineMeasurements(threadLeader = runnableThreadLeader) {
  const reading = await readMachine();
  const runnable_threads = reading.cpuPercent !== undefined && !cpuBusy(reading) && reading.load[0] > reading.cores * 2
    ? await threadLeader() : undefined;
  return { cpu_percent: reading.cpuPercent, load_one: reading.load[0], top_process: reading.topProcess, runnable_threads };
}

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
  if (/shared resources| is in use by /.test(reason)) return 3;
  if (reason.startsWith('Waiting for the release')) return 4;
  if (/slots? (?:are )?full/i.test(reason)) return 5;
  if (/^Waiting: .*built and not yet landed/.test(reason)) return 7;
  if (/^Waiting for .+'s tests to finish/.test(reason)) return 8;
  return 6;
}

function minutePoint(at: number) {
  return { at, elapsed: 0, used: 0, server: 0, other: 0, allowed: 0, load: 0, loadTime: 0,
    stop: at, waited: 0, labels: new Map<string, number>(), waits: [0, 0, 0, 0, 0, 0, 0, 0, 0],
    tasks: new Map<string, Set<string | null>>(), hasTasks: false, groups: new Map<string, number>(), groupTime: 0 };
}

export function historySummary(readings: ReturnType<typeof cachedMachineHistory>, now: number, width = minute) {
  const from = now - day;
  const samples = readings.filter(sample => sample.at >= from - minute && sample.at <= now);
  const points: ReturnType<typeof minutePoint>[] = [];
  const waiting = new Map<string, number>();
  const changes = [];
  let used = 0, allowed = 0;
  for (const [index, sample] of samples.entries()) {
    const previous = samples[index - 1];
    const elapsed = sample.elapsed ?? Math.max(0, Math.min(minute, (samples[index + 1]?.at ?? now) - sample.at));
    if (!elapsed || sample.at + elapsed <= from) continue;
    const reasons = sample.waitTimes ? Object.entries(sample.waitTimes) :
      [...readingWaits(sample)].map((reason, _, all) => [reason, elapsed / all.length] as const);
    const origin = width === minute ? 0 : from;
    const bucket = (at: number) => Math.floor((at - origin) / width);
    for (let at = Math.max(from, sample.at); at < sample.at + elapsed;) {
      const end = Math.min(sample.at + elapsed, now, origin + (bucket(at) + 1) * width);
      if (end <= at) break;
      const ms = end - at;
      let point = points.at(-1);
      if (!point || bucket(point.at) !== bucket(at)) {
        point = minutePoint(at);
        points.push(point);
      }
      point.stop = end;
      point.elapsed += ms;
      point.used += ms * sample.cores.jobs;
      point.server += ms * sample.cores.server;
      point.other += ms * sample.cores.other;
      point.allowed += ms * sample.allowed.cores;
      if (sample.load1 != null) {
        point.load += ms * sample.load1;
        point.loadTime += ms;
      }
      for (const [reason, total] of reasons) {
        const category = waitCategory(reason);
        const duration = total * ms / elapsed;
        point.waited += duration;
        point.waits[category] += duration;
        point.labels.set(reason, (point.labels.get(reason) ?? 0) + duration);
      }
      point.hasTasks ||= sample.tasks !== undefined;
      for (const { id, reason } of sample.tasks ?? []) {
        if (!point.tasks.has(id)) point.tasks.set(id, new Set());
        point.tasks.get(id)!.add(reason);
      }
      if (sample.processGroups) {
        const groupMs = ms * (sample.groupTime ?? elapsed) / elapsed;
        point.groupTime += groupMs;
        for (const [name, group] of Object.entries(sample.processGroups)) {
          point.groups.set(name, (point.groups.get(name) ?? 0) + groupMs * group.cores);
        }
      }
      at = end;
    }
    if (sample.waiting?.length || (sample.waitTimes && reasons.length) || sample.cores.jobs >= 0.1) {
      used += elapsed * sample.cores.jobs;
      allowed += elapsed * sample.allowed.cores;
    }
    for (const [reason, total] of reasons) {
      waiting.set(reason, (waiting.get(reason) ?? 0) + total * Math.min(elapsed, sample.at + elapsed - from) / elapsed);
    }
    if (sample.limits && previous?.limits && new Date(sample.at).toDateString() === new Date(now).toDateString()) {
      const before = previous.limits.test_files_at_once, after = sample.limits.test_files_at_once;
      if (before !== after) changes.push({ at: sample.at, limit: 'test_files_at_once', before, after });
    }
  }
  return {
    from, now,
    points: points.map(p => ({
      at: p.at, elapsed: p.stop - p.at, used: p.used / p.elapsed, server: p.server / p.elapsed,
      other: p.other / p.elapsed, allowed: p.allowed / p.elapsed, load: p.loadTime ? p.load / p.loadTime : null,
      waits: p.waits, waited: p.waited, labels: Array.from(p.labels, ([reason, ms]) => [reason, ms, waitCategory(reason)] as const), reasons: [...p.labels.keys()],
      tasks: p.hasTasks ? [...p.tasks].flatMap(([id, reasons]) => Array.from(reasons, reason => ({ id, reason }))) : undefined,
      groups: p.groupTime ? Object.fromEntries([...p.groups].sort((a, b) => b[1] - a[1]).slice(0, 5)
        .map(([name, sum]) => [name, { cores: sum / p.groupTime }])) : undefined,
    })),
    utilization: allowed ? used / allowed : null,
    waiting: [...waiting].sort((a, b) => b[1] - a[1]), changes,
  };
}

export async function machineLive(store: ForemanStore, now = Date.now()) {
  const jobs = currentJobs(store);
  jobs.waiting = jobs.waiting.map(job => ({ ...job, front: liveScheduler(store).isFront(job.id, job.task) }));
  const ids = new Set([...jobs.running, ...jobs.waiting].flatMap(job =>
    [job.task, ...('reason' in job ? job.reason.match(/\b[a-z][a-z0-9-]*-\d{4,}\b/gi) ?? [] : [])].filter((id): id is string => Boolean(id))));
  const task_titles = Object.fromEntries(await Promise.all([...ids].map(async id =>
    [id, await store.getTask(id).then(task => task.title, () => null)] as const)));
  return { now, task_titles, slept_today_ms: sleptToday(now), scheduler_notice: schedulerNotice(store),
    reading_error: liveScheduler(store).readingError(), reading: cachedMachineReading(store), ...jobs };
}

async function machineHistory(store: ForemanStore, now: number) {
  const history = historySummary(cachedMachineHistory(store), now);
  const ids = new Set(history.points.flatMap(point => point.tasks?.map(task => task.id) ?? []));
  for (const point of history.points) for (const reason of point.reasons) {
    if ([2, 8].includes(waitCategory(reason))) {
      for (const id of reason.match(/\b[a-z][a-z0-9-]*-\d{4,}\b/gi) ?? []) ids.add(id);
    }
  }
  const titles = Object.fromEntries(await Promise.all([...ids].map(async id =>
    [id, await store.getTask(id).then(task => task.title, () => 'Unavailable task')] as const)));
  return { ...history, titles, overview: historySummary(cachedMachineHistory(store), now, 15 * minute).points };
}

export async function machinePage(store: ForemanStore, includeHistory = true) {
  const now = Date.now();
  const file_sizes = tidyReport(store);
  const [costs, projects, levels, settings] = await Promise.all([
    machineCosts(store), store.listProjects(),
    providerLevels(store), store.readSettings(),
  ]);
  return { ...await machineLive(store, now), cores_share_while_active: settings.cores_share_while_active ?? defaultCoresShareWhileActive,
    history: includeHistory ? await machineHistory(store, now) : undefined,
    ...costs, provider_levels: (['claude', 'codex'] as const).map(agent => ({ agent, ...levels.view(agent) })),
    file_sizes, projects: projects.map(({ id, name }) => ({ id, name })) };
}
