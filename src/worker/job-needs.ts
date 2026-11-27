import { AsyncLocalStorage } from 'node:async_hooks';
import { availableParallelism, totalmem } from 'node:os';
import type { ChildProcess } from 'node:child_process';
import { atomicWrite, textFile, withLock } from '../core/files.ts';
import { watchProcessTree } from './machine-readings.ts';
import { shadowJob, type ShadowStore } from './scheduler-shadow.ts';
import type { SchedulerJob } from './scheduler.ts';

const gb = 1024 ** 3;
const defaults = {
  plan: [0.5, 1, 4], code: [0.5, 1, 3], review: [0.5, 1, 2], chat: [0.5, 1, 3],
  prepare: [0.5, 0.5, 3], install: [2, 2, 3], test: [1, 0.5, 2], typecheck: [2, 2, 2],
  build: [8, 10, 2], try: [2, 3, 0], release: [8, 10, 0],
  merge: [0.5, 0.5, 1], push: [0.5, 0.5, 1],
  background: [0.5, 1, 5],
} as const;

type Kind = keyof typeof defaults;
export type Job = {
  store: ShadowStore;
  project: string | null;
  kind: Kind;
  resource?: string;
  parallelFiles?: number;
  rank?: SchedulerJob['rank'];
};

type Sample = { cpuSeconds: number; elapsedSeconds: number; peakMemoryBytes: number };
type Row = { project: Job['project']; kind: Kind; declared: ReturnType<typeof declaredNeeds>; samples: Sample[] };
const resources: Partial<Record<Kind, string>> = {
  install: 'package-cache', build: 'build-folder', try: 'simulator', release: 'release-and-signing',
  merge: 'branch', push: 'branch',
};

export function declaredNeeds(job: Omit<Job, 'store'>) {
  const [cores, memory, rank] = defaults[job.kind];
  const files = job.kind === 'test' ? Math.max(1, Math.min(6, Math.floor(job.parallelFiles ?? 1))) : 1;
  const resource = resources[job.kind];
  const scope = job.resource ?? (job.kind === 'try' ? undefined : job.project);
  return { cores: cores * files, memory: memory * files, rank: job.rank ?? rank,
    ...(resource && scope ? { exclusive: resource + ':' + scope } : {}) };
}

function measuredNeeds(samples: Sample[], mac = { cores: availableParallelism(), memory: totalmem() / gb }) {
  if (samples.length < 5) return null;
  const mean = (get: (sample: Sample) => number) => samples.reduce((sum, sample) => sum + get(sample), 0) / samples.length;
  return {
    cores: Math.min(mac.cores, Math.max(0.1, mean(sample => sample.cpuSeconds / sample.elapsedSeconds))),
    memory: Math.min(mac.memory, Math.max(0.125, mean(sample => sample.peakMemoryBytes / gb))),
  };
}

const recentCosts = new WeakMap<Job['store'], Map<string, ReturnType<typeof measuredNeeds>>>();
const key = (job: Job) => JSON.stringify([job.project, job.kind]);
export function shadowJobNeeds(job: Job, label: string, options: { exclusive?: string; front?: boolean } = {}, parallelFiles = () => job.parallelFiles) {
  return shadowJob(job.store, label, () => ({
    ...declaredNeeds({ ...job, parallelFiles: parallelFiles() }), ...recentCosts.get(job.store)?.get(key(job)), ...options,
  }));
}

const costPath = (store: Job['store']) => store.path('cache', 'job-costs.json');
async function readRows(path: string): Promise<Row[]> {
  return JSON.parse(await textFile(path, '[]'));
}

export async function jobNeeds(job: Job, mac?: { cores: number; memory: number }) {
  const rows = await readRows(await costPath(job.store));
  const samples = rows.find(row => row.project === job.project && row.kind === job.kind)?.samples ?? [];
  return { ...declaredNeeds(job), ...measuredNeeds(samples, mac) };
}

export async function recordJobCost(job: Job, sample: Sample) {
  if (!Object.values(sample).every(Number.isFinite) || sample.elapsedSeconds <= 0 || sample.cpuSeconds < 0 || sample.peakMemoryBytes <= 0) return;
  const path = await costPath(job.store);
  await withLock(path, async () => {
    const rows = await readRows(path);
    let row = rows.find(row => row.project === job.project && row.kind === job.kind);
    if (!row) { row = { project: job.project, kind: job.kind, declared: declaredNeeds(job), samples: [] }; rows.push(row); }
    row.declared = declaredNeeds(job);
    row.samples = [...row.samples.slice(-19), sample];
    await atomicWrite(path, JSON.stringify(rows));
    if (!recentCosts.has(job.store)) recentCosts.set(job.store, new Map());
    for (const row of rows) recentCosts.get(job.store)!.set(JSON.stringify([row.project, row.kind]), measuredNeeds(row.samples));
  });
}

export async function machineCosts(store: ForemanStore) {
  const [projects, rows] = await Promise.all([store.listProjects(), costPath(store).then(readRows)]);
  const ids = new Set([...projects.map(project => project.id), ...rows.map(row => row.project)]);
  return { costs: [...ids].flatMap(project => (Object.keys(defaults) as Kind[]).map(kind => {
    const row = rows.find(row => row.project === project && row.kind === kind);
    const samples = row?.samples ?? [];
    return { project, kind, declared: row?.declared ?? declaredNeeds({ project, kind }), measured: measuredNeeds(samples), samples: samples.length };
  })) };
}

export const jobScope = new AsyncLocalStorage<Job>();

export function trackJob(child: ChildProcess, job = jobScope.getStore()) {
  if (!job || child.pid === undefined) return;
  const finish = watchProcessTree(child.pid);
  return new Promise<void>(resolve => {
    child.once('close', () => {
      // Measurement must not change the outcome of the command.
      void finish().then(sample => recordJobCost(job, sample)).then(resolve, resolve);
    });
  });
}

export function tryJob(store: Job['store'], project: string, run: { mode: 'full' | 'fast'; target: string }, owner: boolean): Job {
  const rank = owner ? 0 : 2;
  return run.mode === 'full' ? { store, project, kind: 'build', rank }
    : { store, project, kind: 'try', resource: run.target, rank };
}

export function checkJob(store: Job['store'], project: string, command: string, options: {
  native?: boolean; typecheck?: boolean; landing?: boolean; parallelFiles?: number;
} = {}): Job {
  const kind = options.native || /\bxcodebuild\b/.test(command) ? 'build'
    : options.typecheck || /\b(?:tsc|vue-tsc|type-?check)\b/.test(command) ? 'typecheck' : 'test';
  const parallelFiles = options.parallelFiles ?? Number(command.match(/--(?:test-concurrency|maxWorkers)(?:=|\s+)(\d+)/)?.[1] ?? 1);
  return { store, project, kind, parallelFiles, rank: options.landing ? 1 : 2 };
}
