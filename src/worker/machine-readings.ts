import { execFile } from 'node:child_process';
import { appendFile, statfs } from 'node:fs/promises';
import { atomicWrite, jsonLines, textFile } from '../core/files.ts';
import { lowMemoryWarning, readMachine } from './machine.ts';
import { runningProcesses, trackedProcessGroups } from './job-needs.ts';
import { machineJobs } from './machine-jobs.ts';
import { defaultCoresShareWhileActive } from '../core/types.ts';
import type { ForemanStore } from '../core/store.ts';

type Usage = { jobs: number; server: number; other: number; total: number };
type Pressure = 'normal' | 'warn' | 'critical';
type Reading = {
  at: number;
  logicalCores: number;
  load1?: number;
  totalMemoryBytes?: number;
  cores: Usage;
  memory: Usage;
  pressure: Pressure;
  freePercent?: number;
  freeDiskBytes: number;
  ownerActive: boolean;
  allowed: { cores: number; memoryBytes: number };
  elapsed?: number;
  waitTimes?: Record<string, number>;
  groupTime?: number;
  waiting?: string[];
  tasks?: { id: string; reason: string | null }[];
  processGroups?: Record<string, { count: number; cores: number }>;
  limits?: { test_files_at_once: number | null };
};

const day = 24 * 60 * 60 * 1000;
const minute = 60_000;
const rawRetention = 120 * minute;
const diskRetention = 7 * day;
const historyFile = 'machine-readings.jsonl';
type Store = Pick<ForemanStore, 'path' | 'root'> & Partial<Pick<ForemanStore, 'readSettings'>>;
type State = {
  at?: number;
  pending?: Promise<Reading>;
  failure?: { error: unknown };
  latest?: Reading;
  history?: Reading[];
  compactedAt?: number;
};
const states = new WeakMap<Store, State>();

const dependencyWaits = new WeakMap<object, Map<string, string>>();
export function recordDependencyWaits(store: object, waits: Map<string, string>) {
  dependencyWaits.set(store, waits);
}

export function readingWaits(row: Reading) {
  return new Set([...(row.waiting ?? []), ...(row.tasks ?? []).flatMap(task => task.reason ? [task.reason] : [])]);
}

export function foldMachineReadings(history: Reading[], now: number) {
  const cutoff = Math.floor((now - rawRetention) / minute) * minute;
  const buckets = new Map<number, { row: Reading; ms: number }[]>();
  const kept: Reading[] = [];
  for (const [index, row] of history.entries()) {
    if (row.at < now - diskRetention || !row.cores) continue;
    if (row.elapsed !== undefined || row.at >= cutoff) {
      kept.push(row);
      continue;
    }
    const end = Math.min(row.at + minute, history[index + 1]?.at ?? now);
    for (let at = row.at; at < end;) {
      const bucket = Math.floor(at / minute) * minute;
      const stop = Math.min(end, bucket + minute);
      if (bucket >= cutoff) {
        // Carry the last raw observation to the boundary until the next sample.
        kept.push({ ...row, at });
        break;
      }
      if (bucket < now - diskRetention) { at = stop; continue; }
      const parts = buckets.get(bucket) ?? [];
      parts.push({ row, ms: stop - at });
      buckets.set(bucket, parts);
      at = stop;
    }
  }
  for (const [at, parts] of buckets) {
    const last = parts.at(-1)!.row;
    const elapsed = parts.reduce((sum, part) => sum + part.ms, 0);
    const mean = (value: (row: Reading) => number) =>
      parts.reduce((sum, part) => sum + part.ms * value(part.row), 0) / elapsed;
    const usage = (key: 'cores' | 'memory'): Usage => ({
      jobs: mean(row => row[key].jobs), server: mean(row => row[key].server),
      other: mean(row => row[key].other), total: mean(row => row[key].total),
    });
    const tasks = new Map<string, string | null>();
    const waitTimes = new Map<string, number>();
    const groups = new Map<string, { count: number; cores: number }>();
    let groupTime = 0;
    for (const { row, ms } of parts) {
      const reasons = [...readingWaits(row)];
      for (const reason of reasons) waitTimes.set(reason, (waitTimes.get(reason) ?? 0) + ms / reasons.length);
      for (const task of row.tasks ?? []) if (task.reason || !tasks.has(task.id)) tasks.set(task.id, task.reason);
      if (!row.processGroups) continue;
      groupTime += ms;
      for (const [name, group] of Object.entries(row.processGroups)) {
        const sum = groups.get(name) ?? { count: 0, cores: 0 };
        groups.set(name, { count: sum.count + ms * group.count, cores: sum.cores + ms * group.cores });
      }
    }
    kept.push({ ...last, at, elapsed, cores: usage('cores'), memory: usage('memory'),
      allowed: { cores: mean(row => row.allowed.cores), memoryBytes: mean(row => row.allowed.memoryBytes) },
      load1: last.load1 === undefined ? undefined : mean(row => row.load1 ?? last.load1!),
      waiting: undefined, waitTimes: Object.fromEntries(waitTimes),
      tasks: Array.from(tasks, ([id, reason]) => ({ id, reason })), groupTime,
      processGroups: groupTime ? Object.fromEntries([...groups].map(([name, group]) =>
        [name, { count: group.count / groupTime, cores: group.cores / groupTime }])) : undefined,
    });
  }
  return kept.sort((a, b) => a.at - b.at);
}

function command(path: string, args: string[], probePids: Set<number>) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile(path, args, { timeout: 1500, env: { LC_ALL: 'C' } }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
    if (child.pid !== undefined) probePids.add(child.pid);
  });
}

function split(total: number, jobs: number, server: number): Usage {
  server = Math.min(total, server);
  jobs = Math.min(total - server, jobs);
  return { jobs, server, other: total - server - jobs, total };
}

function isAgentName(executable: string) {
  return /^(claude(?:\.exe)?|codex)(-|$)/i.test(executable.slice(executable.lastIndexOf('/') + 1));
}

function processGroup(executable: string) {
  const name = executable.slice(executable.lastIndexOf('/') + 1);
  if (isAgentName(executable) || name === 'com.apple.Virtualization.VirtualMachine') return 'Owner apps';
  if (/^(Simulator|launchd_sim|CoreSimulatorSer(?:vice)?|com\.apple\.CoreSi(?:mulator\..*)?|simctl|emulator|qemu-system-.*)$/i.test(name)) return 'Simulators and emulators';
  if (/^(xcodebuild|XCBBuildService|SWBBuildService|swift-frontend|swiftc|clang|clang\+\+|gradle|ninja)$/i.test(name)) return 'Build tools';
  if (/\.app\//i.test(executable) && !executable.startsWith('/System/Library/')) return 'Owner apps';
}

function processUsage(output: string, server: number, probePids: Set<number>, trackedGroups?: ReturnType<typeof trackedProcessGroups>) {
  const children = new Map<number, number[]>();
  const rows = new Map<number, { parent: number; name: string; cores: number; bytes: number }>();
  for (const line of output.split('\n')) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)(?:\s+(.*))?$/);
    if (!match) continue;
    const [, pid, parent, cpu, rss] = match.map(Number);
    if (probePids.has(pid)) continue;
    rows.set(pid, { parent, name: match[5]?.trim() ?? '', cores: cpu / 100, bytes: rss * 1024 });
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
  const processGroups = trackedGroups ? new Map<string, { count: number; cores: number }>() : undefined;
  if (processGroups && trackedGroups) for (const [pid, row] of rows) {
    if (pid === server) continue;
    let group: string | undefined;
    let belowAgent = false;
    let fallback = 'Other Mac processes';
    const seen = new Set<number>();
    for (let current = pid; current && !seen.has(current);) {
      if (current === server) { fallback = 'Other Foreman processes'; break; }
      seen.add(current);
      const ancestor = rows.get(current);
      if (!ancestor) break;
      belowAgent ||= current !== pid && isAgentName(ancestor.name);
      const tracked = trackedGroups.get(current);
      if (tracked) {
        group = tracked === 'Agent CLIs' && belowAgent ? 'Agent-run tests and commands' : tracked;
        break;
      }
      const namedGroup = processGroup(ancestor.name);
      if (namedGroup && (!group || group === 'Owner apps' || namedGroup === 'Simulators and emulators')) group = namedGroup;
      current = ancestor.parent;
    }
    group ??= fallback;
    const totals = processGroups.get(group) ?? { count: 0, cores: 0 };
    totals.count++;
    totals.cores += row.cores;
    processGroups.set(group, totals);
  }
  return { own, jobs, processGroups: processGroups && Object.fromEntries(processGroups) };
}

/**
 * Samples one server and shares its latest reading across callers.
 * Both allowed values are total limits for all Foreman jobs, including running jobs.
 * All memory values are bytes.
 */
export async function readMachineReading(store: Store, jobsRunning: boolean, probes = {
  command, readMachine, pid: process.pid, now: Date.now,
  freeDisk: async (path: string) => {
    const { bavail, bsize } = await statfs(path);
    return bavail * bsize;
  },
}, interval = jobsRunning ? 5000 : 30000): Promise<Reading> {
  const state = states.get(store) ?? {};
  states.set(store, state);
  const at = probes.now();
  if (state.pending) return state.pending;
  if (state.at !== undefined && at - state.at < interval) {
    if (state.latest?.at === state.at) return state.latest;
    if (state.failure) throw state.failure.error;
    throw new Error('Machine readings are temporarily unavailable.');
  }
  state.at = at;
  state.failure = undefined;
  state.pending = (async () => {
    const sampledJobs = machineJobs(store);
    const tasks = new Map<string, string | null>(dependencyWaits.get(store));
    for (const job of sampledJobs) {
      if (job.task && (job.waiting || !tasks.has(job.task))) tasks.set(job.task, job.waiting ? job.reason : null);
    }
    for (const process of runningProcesses(store)) {
      if (process.task && !tasks.has(process.task)) tasks.set(process.task, null);
    }
    const waitingJobs = sampledJobs.filter(job => job.waiting);
    const testsWaiting = waitingJobs.some(job => job.kind === 'test'
      || job.reason.startsWith('Waiting for the Mac to calm down before starting tests'));
    const trackedGroups = testsWaiting ? trackedProcessGroups(store) : undefined;
    const probePids = new Set<number>();
    const [ps, vm, machine, hid, freeDiskBytes] = await Promise.all([
      probes.command('/bin/ps', ['-axo', 'pid=,ppid=,pcpu=,rss=' + (testsWaiting ? ',comm=' : ''), ...(testsWaiting ? ['-ww'] : [])], probePids),
      probes.command('/usr/bin/vm_stat', [], probePids),
      probes.readMachine(),
      probes.command('/usr/sbin/ioreg', ['-r', '-d', '1', '-c', 'IOHIDSystem'], probePids).catch(() => ''),
      probes.freeDisk(store.root),
    ]);
    const { own, jobs, processGroups } = processUsage(ps, probes.pid, probePids, trackedGroups);
    const logicalCores = machine.cores;
    const cores = split(logicalCores * (machine.instantCpuPercent ?? machine.cpuPercent ?? 0) / 100, jobs.cores, own.cores);

    const pageSize = Number(vm.match(/page size of (\d+) bytes/)?.[1]);
    const pages = (label: string) => Number(vm.match(new RegExp('^' + label + ':\\s+(\\d+)', 'm'))?.[1]);
    // Match the PhysMem used total in Apple's top. The job and server splits estimate resident memory from ps.
    const used = pageSize * (pages('Pages active') + pages('Pages inactive') + pages('Pages wired down') + pages('Pages occupied by compressor'));
    if (!Number.isFinite(used)) throw new Error('Machine readings could not parse physical memory.');
    const memory = split(used, jobs.bytes, own.bytes);
    const { freePercent: availablePercent = 0, pressure = 'critical' } = machine;
    const idleTimes = [...hid.matchAll(/"HIDIdleTime"\s*=\s*(\d+)/g)];
    const ownerActive = !idleTimes.length || idleTimes.some(match => Number(match[1]) < 300e9);
    const reservePercent = pressure === 'warn' ? 35 : 25;
    // A recoverable warning keeps a small allowance at the reserve boundary.
    const memoryHeadroom = pressure !== 'critical' && !lowMemoryWarning(machine) && availablePercent <= 100
      ? Math.floor(machine.memory * Math.max(pressure === 'warn' ? 1 : 0, availablePercent - reservePercent) / 100) : 0;
    const settings = await store.readSettings?.().catch(() => undefined);
    const share = ownerActive ? settings?.cores_share_while_active ?? defaultCoresShareWhileActive : 0.9;
    const coresForJobs = Math.max(0, logicalCores * share - cores.other - cores.server);
    const reading: Reading = {
      at, logicalCores, load1: machine.load[0], totalMemoryBytes: machine.memory, cores, memory, pressure, freePercent: machine.freePercent, freeDiskBytes, ownerActive,
      tasks: Array.from(tasks, ([id, reason]) => ({ id, reason })),
      waiting: [...new Set(waitingJobs.map(job => job.reason))],
      ...(processGroups && { processGroups }),
      ...(settings && { limits: { test_files_at_once: settings.test_files_at_once ?? null } }),
      allowed: { cores: memoryHeadroom > 0 ? coresForJobs : 0, memoryBytes: memory.jobs + memoryHeadroom },
    };

    const path = await store.path(historyFile);
    if (!state.history) {
      const contents = await textFile(path, '');
      state.history = jsonLines<Reading>(contents.slice(0, contents.lastIndexOf('\n') + 1));
    }
    const line = JSON.stringify(reading) + '\n';
    if (state.compactedAt === undefined || at - state.compactedAt >= 5 * minute) {
      const history = foldMachineReadings([...state.history, reading], at);
      await atomicWrite(path, history.map(row => JSON.stringify(row) + '\n').join(''));
      state.history = history;
      state.compactedAt = at;
    } else {
      await appendFile(path, line);
      state.history.push(reading);
    }
    state.latest = reading;
    return reading;
  })();
  try { return await state.pending; }
  catch (error) { state.failure = { error }; throw error; }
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
  let live: { cores: number | null; bytes: number | null; readAt?: number } = { cores: null, bytes: null };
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
    live.readAt = Date.now();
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
