import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Settings } from '../src/core/types.ts';
import type { Reading } from '../src/worker/machine.ts';
import { budgetFromReading } from '../src/worker/scheduler-admission.ts';
import { scheduleJobs } from '../src/worker/scheduler.ts';
import { checkJob, trackJob, tryJob } from '../src/worker/job-needs.ts';
import { watchAdmission } from '../src/worker/machine-jobs.ts';
import { readMachineReading } from '../src/worker/machine-readings.ts';

test('machine readings split usage, reserve capacity and retain recent samples at the job cadence', async t => {
  const root = await mkdtemp(join(tmpdir(), 'foreman-machine-readings-'));
  let stopTracking = async () => {};
  t.after(async () => {
    await stopTracking();
    await rm(root, { recursive: true, force: true });
  });
  let activeShare: number | undefined;
  const store = {
    root, path: async (...parts: string[]) => join(root, ...parts),
    readSettings: async () => ({ cores_share_while_active: activeShare }) as Settings,
  };
  const file = await store.path('machine-readings.jsonl');
  await writeFile(file, '{"at":1}\n{"at":');

  let at = 100_000_000;
  let hidIdle = 299_999_999_999;
  let pressure: Reading['pressure'] = 'normal';
  let freePercent = 80;
  let memory = 1_000_000_000;
  let commands = 0;
  const probes = {
    pid: 10,
    now: () => at,
    readMachine: async () => ({ cores: 8, memory, load: [180, 0, 0], cpuPercent: 25, pressure, freePercent }),
    freeDisk: async (path: string) => { assert.equal(path, root); return 123_456; },
    command: async (path: string, _args: string[], probePids: Set<number>) => {
      commands++;
      switch (path) {
        case '/bin/ps':
          probePids.add(50);
          if (_args[1].endsWith('comm=')) return [
            '30 20 25.0 64 node', '10 1 10.0 100 node', '20 10 25.0 256 /opt/bin/claude.exe',
            '40 1 50.0 400 /Applications/Owner App.app/Contents/MacOS/OwnerApp', '50 10 10.0 300 ps',
            '60 1 25.0 32 launchd_sim', '61 60 25.0 32 TestApp', '62 1 25.0 32 CoreSimulatorSer',
            '63 1 25.0 32 com.apple.CoreSi', '70 1 50.0 32 SWBBuildService', '80 10 0.0 32 node',
            '90 10 0.0 32 sh', '91 90 50.0 32 xcodebuild', '100 10 0.0 32 sh', '101 100 25.0 32 xcodebuild',
            '120 1 25.0 32 /Applications/Claude.app/Contents/MacOS/Claude', '121 120 12.5 32 Helper',
            '122 1 75.0 32 /System/Library/Frameworks/Virtualization.framework/Versions/A/XPCServices/com.apple.Virtualization.VirtualMachine.xpc/Contents/MacOS/com.apple.Virtualization.VirtualMachine',
            '110 1 25.0 32 /System/Library/CoreServices/Spotlight.app/Contents/MacOS/Spotlight',
          ].join('\n');
          return '30 20 15.0 64\n10 1 10.0 100\n20 10 35.0 256\n40 1 50.0 400\n50 10 10.0 300\n';
        case '/usr/bin/vm_stat':
          return 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages active: 20.\nPages inactive: 10.\nPages wired down: 5.\nPages occupied by compressor: 4.\n';
        case '/usr/sbin/ioreg': return `"HIDIdleTime" = ${hidIdle}`;
        default: throw new Error(path);
      }
    },
  };

  const [active, concurrent] = await Promise.all([
    readMachineReading(store, false, probes), readMachineReading(store, false, probes),
  ]);
  assert.equal(active, concurrent);
  assert.equal(active.processGroups, undefined);
  assert.equal(active.logicalCores, 8);
  assert.equal(active.load1, 180);
  assert.deepEqual(active.cores, { jobs: 0.5, server: 0.1, other: 1.4, total: 2 });
  assert.deepEqual(active.memory, { jobs: 327680, server: 102400, other: 208896, total: 638976 });
  assert.equal(active.freeDiskBytes, 123_456);
  assert.equal(active.pressure, 'normal');
  assert.equal(active.ownerActive, true);
  assert.equal(active.allowed.cores, 8 * 0.9 - 1.4 - 0.1);
  assert.equal(active.allowed.memoryBytes, active.memory.jobs + 550_000_000);
  at += 29_999;
  assert.equal(await readMachineReading(store, false, probes), active);
  assert.equal(commands, 3);

  at++;
  activeShare = 0.5;
  hidIdle = 300_000_000_000;
  const away = await readMachineReading(store, false, probes);
  assert.equal(away.ownerActive, false);
  assert.ok(Math.abs(away.allowed.cores - 5.7) < 1e-9);
  at += 4999;
  assert.equal(await readMachineReading(store, true, probes), away);
  at++;
  freePercent = 24;
  assert.deepEqual((await readMachineReading(store, true, probes)).allowed, { cores: 0, memoryBytes: active.memory.jobs });
  at += 5000;
  pressure = 'warn';
  freePercent = 26;
  memory = 34 * 1024 ** 3;
  const warning = await readMachineReading(store, true, probes);
  const budget = budgetFromReading(warning);
  const checkJobNeeds = { id: 'check', cores: 3, memory: 3, rank: 2, queuedAt: at } as const;
  assert.equal(scheduleJobs(budget, [], [checkJobNeeds], at)[0].start, false);
  assert.deepEqual(scheduleJobs(budget, [], [{ ...checkJobNeeds, stalled: true }], at),
    [{ id: 'check', start: true }]);
  assert.equal(warning.allowed.cores, away.allowed.cores);
  assert.equal(warning.allowed.memoryBytes, warning.memory.jobs + Math.floor(memory * 0.01));
  at += 5000;
  freePercent = 45;
  const generousWarning = await readMachineReading(store, true, probes);
  assert.equal(generousWarning.allowed.memoryBytes, generousWarning.memory.jobs + Math.floor(memory * 0.10));

  for (const expected of ['warn', 'critical'] as const) {
    at += 5000;
    pressure = expected;
    freePercent = expected === 'warn' ? 10 : 45;
    const busy = await readMachineReading(store, true, probes);
    assert.equal(busy.pressure, expected);
    assert.deepEqual(scheduleJobs(budgetFromReading(busy), [], [checkJobNeeds], at), [{
      id: 'check', start: false,
      reason: `The Mac is busy (${expected} memory pressure, ${freePercent}% free). Closing apps or a simulator you are not using can free enough memory for this to start.`,
    }]);
    assert.deepEqual(busy.allowed, { cores: 0, memoryBytes: busy.memory.jobs });
  }
  const rows = (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(rows.map(row => row.pressure), ['normal', 'normal', 'normal', 'warn', 'warn', 'warn', 'critical']);

  at = active.at + 24 * 60 * 60 * 1000 + 60_000;
  hidIdle = 0;
  pressure = 'normal';
  freePercent = 80;
  const recent = await readMachineReading(store, true, probes);
  assert.equal(recent.ownerActive, true);
  assert.equal(recent.allowed.cores, 2.5);
  const folded = (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.ok(folded[0].elapsed > 0);
  assert.equal(folded.at(-1).at, recent.at);
  // Expire the newest bucket from the first burst while keeping the next day's reading.
  at = folded.at(-2).at + 7 * 24 * 60 * 60 * 1000 + 1;
  const compacted = await readMachineReading(store, true, probes);
  const retained = (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(retained[0].at, Math.floor(recent.at / 60_000) * 60_000);
  assert.equal(retained.at(-1).at, compacted.at);

  const check = Object.assign(new EventEmitter(), { pid: 90 });
  const trial = Object.assign(new EventEmitter(), { pid: 100 });
  const agent = Object.assign(new EventEmitter(), { pid: 20 });
  const measurements = [
    trackJob(agent as unknown as ChildProcess, { store, project: 'demo', kind: 'code', processGroup: 'Agent CLIs' }),
    trackJob(check as unknown as ChildProcess, checkJob(store, 'demo', 'xcodebuild')),
    trackJob(trial as unknown as ChildProcess, tryJob(store, 'demo', { mode: 'full', target: 'simulator' }, true)),
  ];
  stopTracking = async () => {
    agent.emit('close');
    check.emit('close');
    trial.emit('close');
    await Promise.all(measurements);
  };

  const observe = watchAdmission(store, 'a check for demo-0001', 'demo', 'test', () => {});
  observe('wait', 'Waiting for the Mac to calm down before starting tests (load 180 on 8 cores)');
  at += 5000;
  await readMachineReading(store, true, probes);
  const saved = (await readFile(file, 'utf8')).trim().split('\n').at(-1)!;
  assert.deepEqual(JSON.parse(saved).processGroups, {
    'Agent CLIs': { count: 1, cores: 0.25 },
    'Agent-run tests and commands': { count: 1, cores: 0.25 },
    'Owner apps': { count: 4, cores: 1.625 },
    'Other Mac processes': { count: 1, cores: 0.25 },
    'Simulators and emulators': { count: 4, cores: 1 },
    'Foreman check jobs': { count: 2, cores: 0.5 },
    'Try it jobs': { count: 2, cores: 0.25 },
    'Build tools': { count: 1, cores: 0.5 },
    'Other Foreman processes': { count: 1, cores: 0 },
  });
  assert.doesNotMatch(saved, /Claude\.app|Helper|OwnerApp|xcodebuild|claude\.exe|Spotlight|launchd_sim|SWBBuildService|VirtualMachine/);
  observe('withdraw', '');
  at += 5000;
  assert.equal((await readMachineReading(store, true, probes)).processGroups, undefined);
});
