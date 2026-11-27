import { execFile } from 'node:child_process';
import { appendFile, statfs } from 'node:fs/promises';
import { cpus, totalmem } from 'node:os';
import { atomicWrite, jsonLines, textFile } from '../core/files.ts';
import { machineJobs } from './machine-jobs.ts';
import { shadowReading, type ShadowStore } from './scheduler-shadow.ts';
import type { ForemanStore } from '../core/store.ts';

type Usage = { jobs: number; server: number; other: number; total: number };
type Pressure = 'normal' | 'warn' | 'critical';
type Reading = {
  at: number;
  logicalCores: number;
  cores: Usage;
  memory: Usage;
  pressure: Pressure;
  freeDiskBytes: number;
  ownerActive: boolean;
  allowed: { cores: number; memoryBytes: number };
  waiting?: string[];
  limits?: { concurrency: number; heavy_at_once: number; test_files_at_once: number | null };
};

const day = 24 * 60 * 60 * 1000;
const diskRetention = day + 60 * 60 * 1000;
const historyFile = 'machine-readings.jsonl';
type Store = ShadowStore & Pick<ForemanStore, 'root'> & Partial<Pick<ForemanStore, 'readSettings'>>;
type State = {
  at?: number;
  pending?: Promise<Reading>;
  latest?: Reading;
  cpu?: ReturnType<typeof cpuTicks>;
  history?: Reading[];
  oldestOnDisk?: number;
};
const states = new WeakMap<Store, State>();

function command(path: string, args: string[], probePids: Set<number>) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile(path, args, { timeout: 1500, env: { LC_ALL: 'C' } }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
    if (child.pid !== undefined) probePids.add(child.pid);
  });
}

function cpuTicks() {
  const cores = cpus();
  return cores.reduce((sum, { times }) => ({
    count: sum.count,
    idle: sum.idle + times.idle,
    total: sum.total + times.idle + times.user + times.sys + times.nice + times.irq,
  }), { count: cores.length, idle: 0, total: 0 });
}

function split(total: number, jobs: number, server: number): Usage {
  server = Math.min(total, server);
  jobs = Math.min(total - server, jobs);
  return { jobs, server, other: total - server - jobs, total };
}

function processUsage(output: string, server: number, probePids: Set<number>) {
  const children = new Map<number, number[]>();
  const rows = new Map<number, { cores: number; bytes: number }>();
  for (const line of output.split('\n')) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s*$/);
    if (!match) continue;
    const [, pid, parent, cpu, rss] = match.map(Number);
    if (probePids.has(pid)) continue;
    rows.set(pid, { cores: cpu / 100, bytes: rss * 1024 });
    const siblings = children.get(parent) ?? [];
    siblings.push(pid);
    children.set(parent, siblings);
  }
  const own = rows.get(server);
  if (!own) throw new Error('Machine readings could not find the Foreman process.');
  const queue = [...children.get(server) ?? []];
  const jobs = { cores: 0, bytes: 0 };
  for (const pid of queue) {
    const row = rows.get(pid)!;
    jobs.cores += row.cores;
    jobs.bytes += row.bytes;
    for (const child of children.get(pid) ?? []) queue.push(child);
  }
  return { own, jobs };
}

/**
 * Samples one server and shares its latest reading across callers.
 * Both allowed values are total limits for all Foreman jobs, including running jobs.
 * All memory values are bytes.
 */
export async function readMachineReading(store: Store, jobsRunning: boolean, probes = {
  command, cpuTicks, totalmem, pid: process.pid, now: Date.now,
  freeDisk: async (path: string) => {
    const { bavail, bsize } = await statfs(path);
    return bavail * bsize;
  },
}): Promise<Reading> {
  const state = states.get(store) ?? {};
  states.set(store, state);
  const at = probes.now();
  if (state.pending) return state.pending;
  if (state.at !== undefined && at - state.at < (jobsRunning ? 5000 : 30000)) {
    if (state.latest) return state.latest;
    throw new Error('Machine readings are temporarily unavailable.');
  }
  state.at = at;
  state.pending = (async () => {
    const probePids = new Set<number>();
    const [ps, vm, pressureText, hid, freeDiskBytes] = await Promise.all([
      probes.command('/bin/ps', ['-axo', 'pid=,ppid=,pcpu=,rss='], probePids),
      probes.command('/usr/bin/vm_stat', [], probePids),
      probes.command('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level', 'kern.memorystatus_level'], probePids),
      probes.command('/usr/sbin/ioreg', ['-r', '-d', '1', '-c', 'IOHIDSystem'], probePids).catch(() => ''),
      probes.freeDisk(store.root),
    ]);
    const ticks = probes.cpuTicks();
    const previous = state.cpu ?? { total: 0, idle: 0 };
    const elapsed = ticks.total - previous.total;
    const busy = elapsed > 0 ? 1 - (ticks.idle - previous.idle) / elapsed : 0;
    const { own, jobs } = processUsage(ps, probes.pid, probePids);
    const logicalCores = ticks.count;
    const cores = split(logicalCores * Math.max(0, Math.min(1, busy)), jobs.cores, own.cores);

    const pageSize = Number(vm.match(/page size of (\d+) bytes/)?.[1]);
    const pages = (label: string) => Number(vm.match(new RegExp('^' + label + ':\\s+(\\d+)', 'm'))?.[1]);
    // Match the PhysMem used total in Apple's top. The job and server splits estimate resident memory from ps.
    const used = pageSize * (pages('Pages active') + pages('Pages inactive') + pages('Pages wired down') + pages('Pages occupied by compressor'));
    if (!Number.isFinite(used)) throw new Error('Machine readings could not parse physical memory.');
    const memory = split(used, jobs.bytes, own.bytes);
    const [level, availablePercent] = pressureText.trim().split(/\s+/).map(Number);
    const pressure = level === 1 ? 'normal' : level === 2 ? 'warn' : 'critical';
    const idleTimes = [...hid.matchAll(/"HIDIdleTime"\s*=\s*(\d+)/g)];
    const ownerActive = !idleTimes.length || idleTimes.some(match => Number(match[1]) < 300e9);
    // Reserve at least 25% of RAM as a buffer. A snapshot cannot predict future pressure.
    const memoryHeadroom = pressure === 'normal' && availablePercent <= 100
      ? Math.max(0, Math.floor(probes.totalmem() * (availablePercent - 25) / 100)) : 0;
    const coresForJobs = Math.max(0, logicalCores * (ownerActive ? 0.5 : 0.9) - cores.other - cores.server);
    const settings = await store.readSettings?.().catch(() => undefined);
    const reading: Reading = {
      at, logicalCores, cores, memory, pressure, freeDiskBytes, ownerActive,
      waiting: [...new Set(machineJobs(store).filter(job => job.waiting).map(job => job.reason))],
      ...(settings && { limits: { concurrency: settings.concurrency ?? 3, heavy_at_once: settings.heavy_at_once ?? 1, test_files_at_once: settings.test_files_at_once ?? null } }),
      allowed: { cores: memoryHeadroom > 0 ? coresForJobs : 0, memoryBytes: memory.jobs + memoryHeadroom },
    };

    const path = await store.path('cache', historyFile);
    const cutoff = at - day;
    if (!state.history) {
      const contents = await textFile(path, '');
      state.history = jsonLines<Reading>(contents.slice(0, contents.lastIndexOf('\n') + 1));
    }
    const history = state.history;
    const firstCurrent = history.findIndex(row => row.at >= cutoff);
    const expired = firstCurrent === -1 ? history.length : firstCurrent;
    const line = JSON.stringify(reading) + '\n';
    if (state.oldestOnDisk === undefined || at - state.oldestOnDisk >= diskRetention) {
      await atomicWrite(path, history.slice(expired).map(row => JSON.stringify(row) + '\n').join('') + line);
      state.oldestOnDisk = history[expired]?.at ?? at;
    } else await appendFile(path, line);
    if (expired) history.splice(0, expired);
    history.push(reading);
    state.cpu = ticks;
    state.latest = reading;
    shadowReading(store, { cores: reading.allowed.cores, memory: reading.allowed.memoryBytes / 1024 ** 3 }, probes.now());
    return reading;
  })();
  try { return await state.pending; }
  finally { state.pending = undefined; }
}

export function cachedMachineReading(store: Store) { return states.get(store)?.latest; }
export function cachedMachineHistory(store: Store) { return states.get(store)?.history ?? []; }

// A shared ps probe keeps measurement overhead independent of the number of running jobs.
type TreeSample = { cpuSeconds: number; elapsedSeconds: number; peakMemoryBytes: number };
type ProcessSample = { pid: number; parent: number; group: number; cpu: number; rss: number };
const trees = new Set<(rows: ProcessSample[]) => void>();
let treeTimer: ReturnType<typeof setInterval> | undefined;
let treeProbe: Promise<void> | undefined;

function pollTrees() {
  treeProbe ??= command('/bin/ps', ['-axo', 'pid=,ppid=,pgid=,time=,rss='], new Set()).then(output => {
    const rows: ProcessSample[] = [];
    for (const line of output.split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d:.]+)\s+(\d+)\s*$/.exec(line);
      if (!match) continue;
      const [, pid, parent, group, time, rss] = match;
      const cpu = time.split(':').reduce((sum, unit) => sum * 60 + Number(unit), 0);
      rows.push({ pid: Number(pid), parent: Number(parent), group: Number(group), cpu, rss: Number(rss) * 1024 });
    }
    for (const tree of trees) tree(rows);
  }).catch(() => {}).finally(() => { treeProbe = undefined; });
  return treeProbe;
}

export function watchProcessTree(root: number) {
  const start = performance.now();
  const cpu = new Map<number, number>();
  let peakMemoryBytes = 0;
  let live: { cores: number | null; bytes: number | null } = { cores: null, bytes: null };
  let previous: { at: number; cpuSeconds: number } | undefined;
  const accept = (rows: ProcessSample[]) => {
    const children = new Map<number, ProcessSample[]>();
    const queue = rows.filter(row => row.group === root || row.pid === root);
    for (const row of rows) {
      const siblings = children.get(row.parent) ?? [];
      siblings.push(row);
      children.set(row.parent, siblings);
    }
    const seen = new Set<number>();
    let bytes = 0;
    for (const row of queue) {
      if (seen.has(row.pid)) continue;
      seen.add(row.pid);
      cpu.set(row.pid, Math.max(row.cpu, cpu.get(row.pid) ?? 0));
      bytes += row.rss;
      for (const child of children.get(row.pid) ?? []) queue.push(child);
    }
    peakMemoryBytes = Math.max(peakMemoryBytes, bytes);
    const at = performance.now(), cpuSeconds = [...cpu.values()].reduce((sum, value) => sum + value, 0);
    // ps reports rounded CPU time. Use a longer window for the live rate.
    if (!previous || at - previous.at >= 2000) {
      live = { cores: previous ? (cpuSeconds - previous.cpuSeconds) * 1000 / (at - previous.at) : null, bytes };
      previous = { at, cpuSeconds };
    } else live.bytes = bytes;
  };
  trees.add(accept);
  treeTimer ??= setInterval(pollTrees, 250).unref();
  void pollTrees();
  const finish = async (): Promise<TreeSample> => {
    const elapsedSeconds = (performance.now() - start) / 1000;
    await treeProbe;
    trees.delete(accept);
    if (!trees.size) { clearInterval(treeTimer); treeTimer = undefined; }
    return { elapsedSeconds, peakMemoryBytes, cpuSeconds: [...cpu.values()].reduce((sum, value) => sum + value, 0) };
  };
  return Object.assign(finish, { usage: () => live });
}
