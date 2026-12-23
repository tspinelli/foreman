import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { uptime } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { ForemanError, type ForemanStore } from '../core/index.ts';
import { machineProcesses, parseProcesses, processFields, processOptions } from './machine-processes.ts';

const exec = promisify(execFile);
const minute = 60_000;
const hour = 60 * minute;
const gigabyte = 1_000_000_000;
const uid = process.getuid?.();
const descriptions: Readonly<Record<string, string>> = {
  fseventsd: 'Tracks file changes',
  mds: 'Indexes files for Spotlight',
  mds_stores: 'Maintains the Spotlight index',
  cfprefsd: 'Manages app and system preferences',
  distnoted: 'Delivers notifications between apps',
  notifyd: 'Delivers system notifications',
  QuickLookUIService: 'Shows file previews',
};

type Process = ReturnType<typeof parseProcesses>[number];
type Reason = 'threads' | 'cpu' | 'memory';
type Snapshot = { cpu: number; bytes: number; uptimeMs: number; watches: [string, number][] | null };
type Incident = { process: Process; reasons: Reason[]; threads?: number; details?: Snapshot };
type Reading = { at: number; bytes: number };
type Trend = { at: number; threadsAt?: number; threadsSince?: number; cpuSince?: number; memory: Reading[] };

function systemFileWatcher(row: Process) {
  return row.uid === 0 &&
    /^\/System\/Library\/Frameworks\/CoreServices\.framework(?:\/Versions\/A)?\/Frameworks\/FSEvents\.framework(?:\/Versions\/A)?\/Support\/fseventsd$/.test(row.executable);
}

function appleHelper(row: Process) {
  if (row.name === 'fseventsd') return systemFileWatcher(row);
  return row.executable.startsWith('/System/Library/') || row.executable.startsWith('/usr/libexec/') ||
    ((row.name === 'cfprefsd' || row.name === 'distnoted' || row.name === 'notifyd') && row.executable === `/usr/sbin/${row.name}`);
}

export function canRestart(row: Process, owner = uid) {
  return owner !== undefined && owner !== 0 && row.uid === owner &&
    /^\/System\/Library\/(?:Private)?Frameworks\/QuickLookUI\.framework\/(?:Versions\/[^/]+\/)?XPCServices\/QuickLookUIService\.xpc\/Contents\/MacOS\/QuickLookUIService$/.test(row.executable) &&
    row.name === 'QuickLookUIService';
}

function identity(row: Process) {
  return JSON.stringify([row.pid, row.uid, row.start, row.executable]);
}

export function detectIncidents(previous: Map<string, Trend>, rows: Process[], counts: Map<number, number> | undefined,
  at: number, bootAge: number, owner = uid, active: Incident[] = []) {
  const next = new Map<string, Trend>();
  const incidents: Incident[] = [];
  const activeByProcess = new Map(active.map(item => [identity(item.process), item]));
  for (const row of rows) {
    const key = identity(row);
    const prior = previous.get(key);
    const incident = activeByProcess.get(key);
    const threads = counts?.get(row.pid);
    const watchHelper = bootAge >= 2 * hour && appleHelper(row) && Object.hasOwn(descriptions, row.name);
    const recent = prior && at - prior.at <= 90_000 ? prior : undefined;
    const trend: Trend = { at, memory: [] };
    const reasons: Reason[] = [];
    if (row.uid === owner) {
      if (threads === undefined) {
        trend.threadsAt = prior?.threadsAt;
        trend.threadsSince = prior?.threadsSince;
        if (incident?.reasons.includes('threads')) reasons.push('threads');
      } else if (threads >= 300) {
        trend.threadsAt = at;
        trend.threadsSince = prior?.threadsAt !== undefined && at - prior.threadsAt <= 90_000
          ? prior.threadsSince ?? at : at;
        if (incident?.reasons.includes('threads') || at - trend.threadsSince >= 10 * minute) reasons.push('threads');
      }
    }
    if (watchHelper && row.cpu >= 80) {
      trend.cpuSince = recent?.cpuSince ?? at;
      if (incident?.reasons.includes('cpu') || at - trend.cpuSince >= hour) reasons.push('cpu');
    }
    if (watchHelper && row.bytes > gigabyte) {
      const memory = (incident?.reasons.includes('memory') ? prior : recent)?.memory.slice() ?? [];
      memory.push({ at, bytes: row.bytes });
      while (memory.length > 1 && memory[1].at <= at - hour) memory.shift();
      const middle = memory.find(sample => sample.at >= at - 30 * minute && sample.at <= at - 20 * minute);
      const recentReading = memory.findLast(sample => sample.at <= at - 10 * minute && sample.at >= at - 15 * minute);
      if (memory[0].at <= at - hour && middle && recentReading) {
        if (memory[0].bytes < middle.bytes && middle.bytes < recentReading.bytes && recentReading.bytes < row.bytes) reasons.push('memory');
      } else if (incident?.reasons.includes('memory') && memory[0].at <= at - hour && row.bytes >= (prior?.memory.at(-1)?.bytes ?? row.bytes)) {
        reasons.push('memory');
      }
      trend.memory = memory;
    }
    if (trend.threadsSince !== undefined || trend.cpuSince !== undefined || trend.memory.length) next.set(key, trend);
    if (reasons.length) incidents.push({ process: row, reasons, threads: threads ?? incident?.threads, details: incident?.details });
  }
  return { next, incidents };
}

async function threadCounts() {
  // One top sample provides thread totals. CPU and process identity come from the shared ps sample.
  const { stdout } = await exec('/usr/bin/top', ['-l', '1', '-stats', 'pid,th', '-F'], processOptions);
  return new Map(stdout.split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)(?:\/\d+)?\s*$/.exec(line);
    return match ? [[Number(match[1]), Number(match[2])] as const] : [];
  }));
}

export function watchRegistrations(log: string, rows: Process[]) {
  const byPid = new Map(rows.map(row => [row.pid, row.name]));
  const counts = new Map<string, number>();
  for (const line of log.split('\n')) {
    const match = /\bfsevent_add_client\b.*?\bpid\b[\s:=]*(\d+)\b/i.exec(line);
    if (!match) continue;
    const name = byPid.get(Number(match[1])) ?? 'Unknown program';
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1]).slice(0, 30);
}

export async function capture(store: ForemanStore, incident: Incident, rows: Process[], at: number,
  runLog: (file: string, args: string[], options: typeof processOptions) => Promise<{ stdout: string }> = exec) {
  const { cpu, bytes, start } = incident.process;
  const details: Snapshot = { cpu, bytes, uptimeMs: at - start, watches: null };
  incident.details = details;
  try {
    const { stdout } = await runLog('/usr/bin/log', ['show', '--last', '5m', '--style', 'compact', '--info',
      '--predicate', 'process == "fseventsd" AND eventMessage CONTAINS "fsevent_add_client"'],
    { ...processOptions, timeout: 5000 });
    details.watches = watchRegistrations(stdout, rows);
  } catch { /* The snapshot is useful even when the log is unavailable. */ }
  await writeFile(await store.path('fseventsd-incident.json'), JSON.stringify({ at, ...details }) + '\n');
}

async function lookup(pid: number) {
  try {
    const { stdout } = await exec('/bin/ps', ['-ww', '-p', String(pid), '-o', processFields], processOptions);
    const row = parseProcesses(stdout)[0];
    if (!row) throw new Error('Foreman could not verify the helper.');
    return row;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 1) return undefined;
    throw new ForemanError('Foreman could not verify the helper. Wait for Machine to refresh and try again.', 409);
  }
}

export async function stopHelper(expected: Process, read = lookup, signal = process.kill, wait: (ms: number) => Promise<unknown> = delay) {
  const same = (row?: Process) => row && identity(row) === identity(expected) && canRestart(row);
  if (!canRestart(expected) || !same(await read(expected.pid))) {
    throw new ForemanError('This helper has changed or stopped. Check the current Machine card.', 409);
  }
  signal(expected.pid, 'SIGTERM');
  await wait(5000);
  if (!same(await read(expected.pid))) return { stopped: true, message: 'The helper stopped. macOS will start it when needed.' };
  signal(expected.pid, 'SIGKILL');
  await wait(250);
  return same(await read(expected.pid))
    ? { stopped: false, message: 'Foreman sent a force quit signal, but the helper is still listed. Check Machine again shortly.' }
    : { stopped: true, message: 'Foreman force quit the helper. macOS will start it when needed.' };
}

const incidentServices = { machineProcesses, threadCounts, capture, stopHelper, now: Date.now, uptime, owner: uid };

export function machineIncidentMonitor(store: ForemanStore, services: Partial<typeof incidentServices> = {}) {
  const service = { ...incidentServices, ...services };
  let trends = new Map<string, Trend>();
  let incidents: Incident[] = [];
  let pending = false;
  let lastSample = -Infinity;
  let restarting = false;
  async function sample() {
    const at = service.now();
    if (pending || at - lastSample < minute) return;
    lastSample = at;
    pending = true;
    try {
      const [{ rows }, counts] = await Promise.all([
        service.machineProcesses(), service.threadCounts().catch(() => undefined),
      ]);
      if (!rows.length) return;
      const { next, incidents: found } = detectIncidents(trends, rows, counts, at, service.uptime() * 1000, service.owner, incidents);
      const before = new Set(incidents.map(item => identity(item.process)));
      trends = next;
      incidents = found;
      for (const incident of found) {
        if (systemFileWatcher(incident.process) && !before.has(identity(incident.process))) {
          void service.capture(store, incident, rows, at).catch(() => {});
        }
      }
    } catch {
      // An unavailable process list cannot establish recovery.
    } finally {
      pending = false;
    }
  }
  let timer: ReturnType<typeof setInterval> | undefined;
  return {
    sample,
    start() {
      if (process.platform !== 'darwin' || process.env.NODE_TEST_CONTEXT || timer) return;
      void sample();
      timer = setInterval(() => void sample(), minute).unref();
    },
    stop() { clearInterval(timer); timer = undefined; },
    view() {
      return incidents.map(({ process: row, reasons, threads, details }) => ({
        name: row.name, description: appleHelper(row) && Object.hasOwn(descriptions, row.name) ? descriptions[row.name] : undefined,
        ...(systemFileWatcher(row) ? { systemFileWatcher: true } : {}),
        cpu: row.cpu, bytes: row.bytes, uptimeMs: service.now() - row.start, reasons, threads, details,
        restart: canRestart(row, service.owner) ? { pid: row.pid, start: row.start } : undefined,
      }));
    },
    async restart(body: { pid?: number; start?: number; confirmed?: boolean }) {
      const incident = incidents.find(({ process: row }) => row.pid === body.pid && row.start === body.start && canRestart(row, service.owner));
      if (body.confirmed !== true) throw new ForemanError('Confirm Restart on the Machine card before stopping the helper.', 400);
      if (restarting) throw new ForemanError('A helper restart is already in progress. Wait for its result.', 409);
      if (!incident) throw new ForemanError('This helper has changed or stopped. Check the current Machine card.', 409);
      restarting = true;
      try {
        const { message, stopped } = await service.stopHelper(incident.process);
        if (stopped) {
          const key = identity(incident.process);
          incidents = incidents.filter(item => identity(item.process) !== key);
          trends.delete(key);
        }
        return { message };
      } finally {
        restarting = false;
      }
    },
  };
}
