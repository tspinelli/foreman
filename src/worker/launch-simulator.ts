import { execFile } from 'node:child_process';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { atomicWrite, textFile } from '../core/files.ts';
import type { ForemanStore } from '../core/index.ts';
import { acquireBuildSlot } from './build-queue.ts';
import { subscriptionEnvironment } from './runner.ts';

export interface SimulatorRunner {
  create(name: string, signal?: AbortSignal): Promise<string>;
  exists(id: string, signal?: AbortSignal): Promise<boolean>;
  shutdown(id: string, signal?: AbortSignal): Promise<void>;
  erase(id: string, signal?: AbortSignal): Promise<void>;
  boot(id: string, signal?: AbortSignal): Promise<void>;
  install(id: string, app: string, signal?: AbortSignal): Promise<void>;
  bundleId(app: string, signal?: AbortSignal): Promise<string>;
  launch(id: string, bundle: string, signal?: AbortSignal): Promise<number>;
  alive(id: string, pid: number, signal?: AbortSignal): Promise<boolean>;
  crashReport(bundle: string, pid: number, since: number, signal?: AbortSignal): Promise<string | undefined>;
  logTail(id: string, pids: number[], since: number, lines: number, signal?: AbortSignal): Promise<string>;
}

const exec = promisify(execFile);
async function simctl(args: string[], signal?: AbortSignal, timeout = 10_000) {
  try { return (await exec('/usr/bin/xcrun', ['simctl', ...args], { signal, timeout, maxBuffer: 16 * 1024 ** 2, env: subscriptionEnvironment() })).stdout; }
  catch (error) {
    signal?.throwIfAborted();
    if ((error as { killed?: boolean }).killed) throw new Error(`The simulator ${args[0]} command timed out.`);
    throw error;
  }
}
function deviceId(id: string) {
  if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id)) throw new Error('The simulator did not have a valid device ID.');
  return id;
}

export function logShowArgs(id: string, pids: number[], since: number) {
  const start = new Date(since).toLocaleString('sv-SE');
  const predicate = pids.map(pid => `processIdentifier == ${pid}`).join(' OR ');
  return ['spawn', deviceId(id), 'log', 'show', '--style', 'compact', '--start', start, '--predicate', predicate];
}

export const xcrunSimulator: SimulatorRunner = {
  async create(name, signal) {
    const { runtimes } = JSON.parse(await simctl(['list', 'runtimes', '--json'], signal));
    const runtime = runtimes.filter((r: { isAvailable: boolean; identifier: string }) => r.isAvailable && r.identifier.startsWith('com.apple.CoreSimulator.SimRuntime.iOS-')).at(-1);
    const phone = runtime?.supportedDeviceTypes?.find((d: { identifier: string }) => d.identifier.startsWith('com.apple.CoreSimulator.SimDeviceType.iPhone-'));
    if (!runtime || !phone) throw new Error('No available iOS simulator runtime with a compatible iPhone was found. Install an iOS simulator runtime in Xcode.');
    return deviceId((await simctl(['create', name, phone.identifier, runtime.identifier], signal, 60_000)).trim());
  },
  async exists(id, signal) {
    const { devices } = JSON.parse(await simctl(['list', 'devices', '--json', deviceId(id)], signal));
    return (Object.values(devices).flat() as { udid: string }[]).some(device => device.udid === id);
  },
  async shutdown(id, signal) {
    try { await simctl(['shutdown', deviceId(id)], signal, 60_000); }
    catch (error) { if (!/current state: Shutdown/i.test(String((error as { stderr?: string }).stderr))) throw error; }
  },
  async erase(id, signal) { await simctl(['erase', deviceId(id)], signal, 120_000); },
  async boot(id, signal) {
    await simctl(['boot', deviceId(id)], signal, 60_000);
    await simctl(['bootstatus', deviceId(id), '-b'], signal, 180_000);
  },
  async install(id, app, signal) { await simctl(['install', deviceId(id), app], signal, 120_000); },
  async bundleId(app, signal) {
    const plist = join(app, 'Info.plist');
    if (!(await lstat(plist)).isFile()) throw new Error('The built app has no regular Info.plist file.');
    const { stdout } = await exec('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plist], { signal, timeout: 5000, env: subscriptionEnvironment() });
    const bundle = stdout.trim();
    if (!/^[a-z\d][\w.-]*$/i.test(bundle)) throw new Error('The built app did not have a valid bundle identifier.');
    return bundle;
  },
  async launch(id, bundle, signal) {
    const output = await simctl(['launch', deviceId(id), bundle], signal, 60_000);
    const pid = Number(output.trim().split(': ').at(-1));
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('The simulator did not return the app process ID.');
    return pid;
  },
  async alive(id, pid, signal) {
    const output = await simctl(['spawn', deviceId(id), 'launchctl', 'list'], signal);
    return output.split('\n').some(line => Number(line.split(/\s+/, 1)[0]) === pid);
  },
  async crashReport(bundle, pid, since, signal) {
    const folder = join(homedir(), 'Library/Logs/DiagnosticReports');
    const files = await readdir(folder, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
    for (const file of files) {
      signal?.throwIfAborted();
      if (!file.isFile() || !file.name.endsWith('.ips')) continue;
      const path = join(folder, file.name);
      const info = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (!info?.isFile() || info.mtimeMs < since) continue;
      const source = await readFile(path, { encoding: 'utf8', signal }).catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
      try {
        const end = source.indexOf('\n');
        const header = JSON.parse(source.slice(0, end)), report = JSON.parse(source.slice(end + 1));
        const time = Date.parse(report.captureTime ?? header.timestamp);
        if (!Number.isFinite(time) || time < since || report.pid !== pid || (report.bundleInfo?.CFBundleIdentifier ?? header.bundleID) !== bundle) continue;
        const reason = [report.exception?.type, report.exception?.signal, report.termination?.indicator].filter(Boolean).join(' / ');
        return reason || 'The simulator recorded an app crash.';
      } catch { /* The report may still be writing. Read it again on the next poll. */ }
    }
  },
  async logTail(id, pids, since, lines, signal) {
    const output = await simctl(logShowArgs(id, pids, since), signal, 30_000);
    return output.trimEnd().split('\n').slice(-lines).join('\n');
  },
};

const recordedPath = (store: ForemanStore) => store.path('cache', 'launch-check', 'simulator.json');
async function recordedId(store: ForemanStore) {
  const { id } = JSON.parse(await textFile(await recordedPath(store), '{}'));
  return typeof id === 'string' && id ? id : undefined;
}

export async function ownedSimulator(store: ForemanStore, runner: SimulatorRunner, signal: AbortSignal) {
  const id = await recordedId(store);
  if (id && await runner.exists(id, signal)) return id;
  const created = await runner.create('Foreman launch check', signal);
  await atomicWrite(await recordedPath(store), JSON.stringify({ id: created }));
  return created;
}

export async function launchSlot(store: ForemanStore, signal: AbortSignal, id: string, project: string | null) {
  const label = 'the release launch check for ' + id;
  return acquireBuildSlot(id, signal, undefined, {
    shadow: { store, project, kind: 'try', rank: 2 }, label, heavy: label, launchCheck: true,
    resource: await store.path('cache', 'launch-check'),
    checkScope: project ? store.root : undefined,
    onWait: project ? (reason, _holder, kind) => store.activity(id, reason, true, kind) : undefined,
  });
}

const startup = new Map<string, Promise<void>>();
export function startupShutdown(store: ForemanStore, runner: SimulatorRunner) {
  let pending = startup.get(store.cacheRoot);
  if (!pending) {
    pending = (async () => {
      if (!await recordedId(store)) return;
      const signal = AbortSignal.timeout(180_000);
      const release = await launchSlot(store, signal, 'worker startup', null);
      try {
        const id = await recordedId(store);
        if (id) await runner.shutdown(id, signal);
      } finally { await release(); }
    })().catch(() => {});
    startup.set(store.cacheRoot, pending);
  }
  return pending;
}

export async function watchLaunch(runner: SimulatorRunner, id: string, bundle: string, signal: AbortSignal, watchMs = 20_000) {
  const launches: { pid: number; since: number }[] = [];
  const failed = (detail: string) => ({ detail, since: launches[0].since, pids: launches.map(launch => launch.pid) });
  for (let attempt = 0; attempt < 2; attempt++) {
    const since = Date.now();
    const pid = await runner.launch(id, bundle, signal);
    launches.push({ pid, since });
    const deadline = performance.now() + watchMs;
    let reportDeadline: number | undefined;
    for (;;) {
      if (reportDeadline === undefined && !await runner.alive(id, pid, signal)) {
        reportDeadline = performance.now() + Math.min(10_000, watchMs);
      }
      for (const launch of launches) {
        const crash = await runner.crashReport(bundle, launch.pid, launch.since, signal);
        if (crash) return failed(`The app crashed within 20 seconds: ${crash}`);
      }
      const remaining = (reportDeadline ?? deadline) - performance.now();
      if (remaining <= 0) {
        if (reportDeadline === undefined) return;
        break;
      }
      await sleep(Math.min(1000, remaining), undefined, { signal });
    }
  }
  return failed('The app closed within 20 seconds on both launches. No crash report appeared.');
}
