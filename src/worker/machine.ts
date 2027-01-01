import { cpus, loadavg, totalmem } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { appendFile } from 'node:fs/promises';
import type { ForemanStore } from '../core/store.ts';
import { atomicWrite, jsonLines, textFile } from '../core/files.ts';
import { awaitLightAdmission, registerJob } from './scheduler-admission.ts';
import { jobScope, shadowJobNeeds, type Job } from './job-needs.ts';
import { machineProcesses, type ProcessReading } from './machine-processes.ts';
import { runProcess } from './runner.ts';
import { acquireBuildSlot, heavyLane, type BuildRelease } from './build-queue.ts';

export type HeavyKind = 'try-owner' | 'release' | 'landing-check' | 'landing-batch' | 'task-check' | 'prepare' | 'improvement' | 'health' | 'maintenance';
export type LightKind = 'agent' | 'review' | 'plan' | 'chat' | 'git' | 'try';
const backgroundJobs = new Set<HeavyKind | LightKind>(['improvement', 'health', 'maintenance']);
export function weight(kind: HeavyKind | LightKind) {
  return { background: backgroundJobs.has(kind) };
}
export async function withHeavy<T>(store: ForemanStore, kind: HeavyKind, label: string, signal: AbortSignal, work: (slot: BuildRelease) => Promise<T>, onWait?: (reason: string) => Promise<void>, check?: 'wait' | 'reject', checkProject?: string, heavy?: string) {
  const release = await acquireBuildSlot(label, signal, undefined, {
    shadow: { store, project: checkProject ?? null, kind: kind === 'release' ? 'release' : kind === 'task-check' ? 'test' : 'background', ...(kind === 'release' ? { resource: 'machine' } : {}) },
    kind, label, heavy: kind === 'release' ? 'the release' : heavy,
    onWait, checkScope: check ? store.root : undefined, checkProject, rejectOnRestart: check === 'reject',
  });
  try {
    signal.throwIfAborted();
    return await (kind === 'health' || kind === 'maintenance'
      ? jobScope.run({ store, project: checkProject ?? null, kind: 'background' }, () => work(release))
      : work(release));
  }
  finally { await release(); }
}
export interface Reading {
  cores: number; memory: number; load: number[];
  cpuPercent?: number; instantCpuPercent?: number;
  recentHighLoad?: boolean;
  swapUsed?: number; swapTotal?: number; pressure?: 'normal' | 'warn' | 'critical';
  freePercent?: number;
  topProcess?: ProcessReading;
}
const minute = 60000, day = 24 * 60 * minute, week = 7 * day;
const busyCpuPercent = 90, corroboratedCpuPercent = 80, loadPerCore = 1.5;
const cpuHistory: ReturnType<typeof cpuTicks>[] = [];
let highLoadSince: number | undefined, wasHighLoad: boolean | undefined;

function cpuTicks() {
  const cores = cpus();
  let used = 0, total = 0;
  for (const { times } of cores) {
    const active = times.user + times.nice + times.sys + times.irq;
    used += active;
    total += active + times.idle;
  }
  return { at: performance.now(), cores: cores.length || 1, used, total };
}

type CpuTicks = ReturnType<typeof cpuTicks>;

function cpuUsage(current: CpuTicks, since: CpuTicks) {
  const used = current.used - since.used, total = current.total - since.total;
  return current.cores === since.cores && total > 0 && used >= 0 && used <= total
    ? 100 * used / total : undefined;
}

export function minuteCpuUsage(history: CpuTicks[], current: CpuTicks) {
  const cutoff = current.at - minute;
  while (history.length > 1 && history[1].at <= cutoff) history.shift();
  const oldest = history[0];
  if (!oldest || oldest.at > cutoff) return;
  if (oldest.at === cutoff) return cpuUsage(current, oldest);

  // Estimate cumulative ticks at the cutoff using the interval that contains it.
  const next = history[1] ?? current;
  if (oldest.cores !== next.cores || cpuUsage(next, oldest) === undefined) return;
  const fraction = (cutoff - oldest.at) / (next.at - oldest.at);
  return cpuUsage(current, {
    at: cutoff, cores: oldest.cores,
    used: oldest.used + fraction * (next.used - oldest.used),
    total: oldest.total + fraction * (next.total - oldest.total),
  });
}

async function currentCpu() {
  let current = cpuTicks();
  let previous = cpuHistory.at(-1);
  if (!previous || current.at - previous.at < 1000 || current.at - previous.at > 6000) {
    previous = current;
    await sleep(1000);
    current = cpuTicks();
  }
  if (previous !== cpuHistory.at(-1)) cpuHistory.push(previous);
  const cpuPercent = minuteCpuUsage(cpuHistory, current);
  cpuHistory.push(current);
  return { cores: current.cores, cpuPercent, instantCpuPercent: cpuUsage(current, previous) };
}
export const maxMachineWait = 10 * minute;
async function systemReading(): Promise<Reading> {
  const cpu = currentCpu();
  async function sysctl(key: string) {
    if (process.platform !== 'darwin') return;
    try {
      const result = await runProcess('/usr/sbin/sysctl', ['-n', key], { cwd: '/', signal: AbortSignal.timeout(1500) });
      if (!result.exit) return result.output.trim();
    } catch { /* A missing metric leaves the other pressure checks available. */ }
  }
  const [{ cores, cpuPercent, instantCpuPercent }, swap, level, free] = await Promise.all([
    cpu, sysctl('vm.swapusage'), sysctl('kern.memorystatus_vm_pressure_level'), sysctl('kern.memorystatus_level'),
  ]);
  const load = loadavg();
  const highLoad = load[0] > cores * loadPerCore;
  const now = performance.now();
  // Only a crossing observed after startup can corroborate CPU use for test concurrency.
  if (!highLoad) highLoadSince = undefined;
  else if (wasHighLoad === false && process.uptime() >= 60) highLoadSince = now;
  wasHighLoad = highLoad;
  const reading: Reading = { cores, cpuPercent, instantCpuPercent, memory: totalmem(), load,
    recentHighLoad: highLoadSince !== undefined && now - highLoadSince < 2 * minute };
  if (process.platform !== 'darwin') return reading;
  function bytes(field: string) {
    const match = swap?.match(new RegExp(field + '\\s*=\\s*([\\d.]+)([KMGT]?)', 'i'));
    if (!match) return;
    const power = ['', 'K', 'M', 'G', 'T'].indexOf(match[2].toUpperCase());
    return Number(match[1]) * 1024 ** power;
  }
  reading.swapTotal = bytes('total'); reading.swapUsed = bytes('used');
  reading.pressure = level === '4' ? 'critical' : level === '2' ? 'warn' : level === '1' ? 'normal' : undefined;
  if (free !== undefined && /^\d+$/.test(free)) reading.freePercent = Number(free);
  if (overloaded(reading)) {
    const processes = await machineProcesses().catch(() => undefined);
    reading.topProcess = cpuBusy(reading)
      ? processes?.cpuTop ?? processes?.memoryTop
      : processes?.memoryTop;
  }
  return reading;
}
let reader: ((fresh: boolean) => Reading | Promise<Reading>) | undefined;
let latest: { at: number; reading: Promise<Reading> } | undefined;
let pendingReading: Promise<Reading> | undefined;
export function setMachineReader(fn?: typeof reader) { reader = fn; latest = undefined; }
export async function readMachine(fresh = false): Promise<Reading> {
  if (reader) return reader(fresh);
  // Share the sysctl probes across simultaneous admissions and fast worker ticks.
  if (pendingReading) return pendingReading;
  if (fresh || !latest || performance.now() - latest.at >= 5000) {
    pendingReading = systemReading().finally(() => { pendingReading = undefined; });
    latest = { at: performance.now(), reading: pendingReading };
  }
  return latest.reading;
}
export function cpuBusy(r: Reading) {
  return (r.cpuPercent ?? 0) >= busyCpuPercent;
}
export function reduceTestConcurrency(r: Reading) {
  const cpu = r.instantCpuPercent ?? r.cpuPercent ?? 0;
  return cpu >= (r.recentHighLoad ? corroboratedCpuPercent : busyCpuPercent) || r.pressure === 'critical' || r.pressure === 'warn';
}
export function memoryPressureBusy(r: Pick<Reading, 'pressure' | 'freePercent'>) {
  return r.pressure === 'critical' || lowMemoryWarning(r);
}
export function lowMemoryWarning(r: Pick<Reading, 'pressure' | 'freePercent'>) {
  return r.pressure === 'warn' && (r.freePercent === undefined || r.freePercent < 25);
}
function memoryPressureDetails(r: Pick<Reading, 'pressure' | 'freePercent'>) {
  return r.pressure + ' memory pressure' + (r.freePercent === undefined ? '' : `, ${r.freePercent}% free`);
}
const memoryWaitHint = 'Closing apps or a simulator you are not using can free enough memory for this to start';
export function memoryWaitReason(r: Pick<Reading, 'pressure' | 'freePercent'>) {
  return `The Mac is busy (${memoryPressureDetails(r)}). ${memoryWaitHint}.`;
}
export function machineBusyCause(r: Reading) {
  const causes = [];
  if (r.cpuPercent !== undefined && cpuBusy(r)) causes.push(`CPU ${Math.round(r.cpuPercent)}% in use`);
  if (memoryPressureBusy(r)) causes.push(`${memoryPressureDetails(r)}. ${memoryWaitHint}`);
  return causes.length ? causes.join(', ') : undefined;
}
export function overloaded(r: Reading) { return cpuBusy(r) || memoryPressureBusy(r); }
export function busyReason(r: Reading) {
  const metrics = [machineBusyCause(r)];
  if (r.topProcess) metrics.push(`top process: ${r.topProcess.name}`);
  return `The Mac is busy (${metrics.filter(Boolean).join(', ')}); starting when it calms down`;
}
export async function waitForMachine(signal: AbortSignal, { maxWaitMs = maxMachineWait, pollMs = 15000, onWait, criticalOnly = false, changed }: {
  changed?: () => Promise<boolean>; maxWaitMs?: number; pollMs?: number; onWait?: (reason: string) => unknown; criticalOnly?: boolean;
} = {}) {
  const end = Date.now() + maxWaitMs;
  let notified = false;
  for (;;) {
    signal.throwIfAborted();
    const reading = await readMachine();
    if (await changed?.()) return { cleared: false, changed: true, reading };
    if (!(criticalOnly ? reading.pressure === 'critical' : overloaded(reading))) return { cleared: true, reading };
    if (!notified) {
      notified = true;
      await onWait?.(memoryPressureBusy(reading) ? memoryWaitReason(reading) : busyReason(reading));
    }
    const remaining = end - Date.now();
    if (remaining <= 0) return { cleared: false, reading };
    const next = Date.now() + Math.min(pollMs, remaining);
    do {
      await sleep(Math.min(changed ? 250 : Infinity, Math.max(0, next - Date.now())), undefined, { signal });
      if (await changed?.()) return { cleared: false, changed: true, reading };
    } while (Date.now() < next);
  }
}
/** Measure after admission. Node test evidence also needs the load during the run. */
export async function observeCheck(run: () => Promise<{ exit: number; output: string; incomplete?: boolean }>, during = false) {
  let busy = overloaded(await readMachine(true));
  if (!during || busy) return { ...await run(), busy };
  let pending: Promise<void> | undefined;
  const measure = async () => { busy ||= overloaded(await readMachine(true)); };
  const timer = setInterval(() => {
    if (!busy && !pending) pending = measure().catch(() => { busy = true; }).finally(() => { pending = undefined; });
  }, 5000).unref();
  try {
    const result = await run();
    clearInterval(timer);
    await pending;
    if (!busy) await measure();
    return { ...result, busy };
  } finally { clearInterval(timer); }
}
export class MachineStillBusy extends Error {}
export type LoadRelated = { retried: true; passed: boolean } | { retried: false; reason: string };
export async function retryBusyCheck<Result extends Awaited<ReturnType<typeof observeCheck>>>(run: (retry: boolean, clearBy?: number) => Promise<Result>, signal: AbortSignal, onWait?: (reason: string) => unknown, retryWholeCheck = (_output: string) => true, changed?: () => Promise<boolean>) {
  const result = await run(false);
  let load_related: LoadRelated | undefined;
  if (result.exit && result.busy && retryWholeCheck(result.output)) {
    const clearBy = Date.now() + maxMachineWait;
    const ready = await changed?.() ? { changed: true, cleared: false } : await waitForMachine(signal, { onWait, changed });
    if (ready.changed || ready.cleared) {
      const next = await run(true, ready.changed ? undefined : clearBy);
      load_related = { retried: true, passed: next.exit === 0 };
      return { ...next, load_related };
    }
    load_related = { retried: false, reason: 'still busy after 10 minutes' };
  }
  return { ...result, load_related };
}
const light = new Set<{ kind: LightKind; label: string; waiting: boolean }>();
export function trackLight(kind: LightKind, label: string, waiting = false) {
  const entry = { kind, label, waiting };
  light.add(entry);
  return { start() { entry.waiting = false; }, untrack() { light.delete(entry); } };
}
export async function admitLight(kind: LightKind, label: string, signal: AbortSignal, onWait?: (reason: string) => unknown, maxWaitMs?: number, job?: Job, criticalOnly = false, alreadyAdmitted = false, providerHold?: () => string | undefined) {
  const observe = job && shadowJobNeeds(job, label, {
    pressure: kind === 'chat' ? 'ignore' : criticalOnly ? 'critical-only' : undefined,
  });
  const entry = trackLight(kind, label, true);
  const agentWork = job?.kind === 'plan' || job?.kind === 'code' || job?.kind === 'review';
  const admission = job && observe && 'readSettings' in job.store
    ? registerJob(job.store as ForemanStore, observe.id, label, job, {
      ...observe.needs(), pressure: criticalOnly || agentWork ? 'critical-only' : undefined, ownerTry: criticalOnly,
    }) : undefined;
  const waiting = (reason: string) => { admission?.wait(reason); observe?.('wait', reason); return onWait?.(reason); };
  try {
    if (admission) observe?.('wait', 'Waiting for available resources.');
    for (;;) {
      if (!alreadyAdmitted && admission && await awaitLightAdmission(admission, signal, waiting, providerHold)) break;
      for (let reason = providerHold?.(), last: string | undefined; reason; reason = providerHold?.()) {
        signal.throwIfAborted();
        if (reason !== last) { last = reason; await waiting(reason); }
        await sleep(250, undefined, { signal });
      }
      if (!alreadyAdmitted && kind !== 'chat' && (await waitForMachine(signal, { onWait: waiting, maxWaitMs: criticalOnly ? Infinity : maxWaitMs, criticalOnly,
        changed: admission && (async () => await admission.poll() === 'new') })).changed) continue;
      admission?.start();
      break;
    }
    signal.throwIfAborted();
    entry.start();
    observe?.('start', 'The light lane admitted the job.');
    return () => { entry.untrack(); admission?.finish(); observe?.('finish', 'The light job ended.'); };
  } catch (error) { entry.untrack(); admission?.finish(); observe?.('withdraw', 'The light lane wait ended.'); throw error; }
}
function lightLane() {
  const entries = [...light];
  return { running: entries.filter(e => !e.waiting).map(e => e.label), waiting: entries.filter(e => e.waiting).map(e => e.label) };
}
type Sample = { at: number; load1: number; swapPct?: number; pressure?: Reading['pressure']; busy: boolean; heavy: number; running: string[] };
async function history(store: ForemanStore) {
  const path = await store.path('machine-samples.jsonl');
  const contents = await textFile(path, '');
  const end = contents.lastIndexOf('\n') + 1;
  return { path, rows: jsonLines<Sample>(contents.slice(0, end)), partial: end !== contents.length };
}
export async function sample(store: ForemanStore) {
  const { path, rows, partial } = await history(store), at = Date.now();
  if (rows.length && at - rows.at(-1)!.at < minute - 1000) return;
  const [r, heavy] = await Promise.all([readMachine(), heavyLane()]);
  const row: Sample = { at, load1: r.load[0], swapPct: r.swapTotal ? 100 * (r.swapUsed ?? 0) / r.swapTotal : undefined, pressure: r.pressure, busy: overloaded(r), heavy: heavy.running.length, running: [...heavy.running, ...lightLane().running] };
  const trim = rows.length > 0 && rows[0].at < at - week - day;
  if (partial || !rows.length || trim) {
    const kept = trim ? rows.filter(s => s.at >= at - week) : rows;
    await atomicWrite(path, [...kept, row].map(s => JSON.stringify(s)).join('\n') + '\n');
  } else await appendFile(path, JSON.stringify(row) + '\n');
}
function sustained(rows: Sample[], predicate: (s: Sample) => boolean) {
  let start: number | undefined, previous = 0;
  const labels = new Set<string>();
  for (const row of rows) {
    if (!predicate(row) || row.at - previous > 2 * minute) { start = undefined; labels.clear(); }
    previous = row.at;
    if (predicate(row)) {
      start ??= row.at;
      row.running.forEach(label => labels.add(label));
      if (row.at - start >= 5 * minute) return [...labels];
    }
  }
}
const warningCache = new WeakMap<ForemanStore, { at: number; text?: string }>();
export async function pressureWarning(store: ForemanStore) {
  const cached = warningCache.get(store);
  if (cached && Date.now() - cached.at < minute) return cached.text;
  const { rows } = await history(store);
  const labels = sustained(rows.filter(s => s.at >= Date.now() - 60 * minute), s => s.busy);
  const text = labels && 'The Mac was under pressure for at least five minutes in the last hour. ' + (labels.length ? 'Foreman was running ' + labels.join(', ') + '.' : 'Foreman recorded no jobs running during those samples.');
  warningCache.set(store, { at: Date.now(), text });
  return text;
}
export async function machineReport(store: ForemanStore) {
  const [reading, heavy, { rows }] = await Promise.all([readMachine(), heavyLane(), history(store)]);
  const recent = rows.filter(s => s.at >= Date.now() - week);
  return { reading, heavy, light: lightLane(), samples: recent.length };
}
