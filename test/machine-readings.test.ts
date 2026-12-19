import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Settings } from '../src/core/types.ts';
import type { Reading } from '../src/worker/machine.ts';
import { budgetFromReading } from '../src/worker/scheduler-admission.ts';
import { scheduleJobs } from '../src/worker/scheduler.ts';
import { readMachineReading } from '../src/worker/machine-readings.ts';

test('machine readings split usage, reserve capacity and retain recent samples at the job cadence', async t => {
  const root = await mkdtemp(join(tmpdir(), 'foreman-machine-readings-'));
  t.after(() => rm(root, { recursive: true, force: true }));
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
  freePercent = 51;
  memory = 34 * 1024 ** 3;
  const warning = await readMachineReading(store, true, probes);
  const budget = budgetFromReading(warning);
  assert.deepEqual(scheduleJobs(budget, [], [{ id: 'check', cores: 3, memory: 4, rank: 2, queuedAt: at }], at),
    [{ id: 'check', start: true }]);
  assert.equal(warning.allowed.memoryBytes, warning.memory.jobs + Math.floor(memory * 16 / 100));

  for (const expected of ['warn', 'critical'] as const) {
    at += 5000;
    pressure = expected;
    freePercent = expected === 'warn' ? 24 : 51;
    const busy = await readMachineReading(store, true, probes);
    assert.equal(busy.pressure, expected);
    assert.equal(budgetFromReading(busy).hold, `The Mac is busy (${expected} memory pressure).`);
    assert.deepEqual(busy.allowed, { cores: 0, memoryBytes: busy.memory.jobs });
  }
  const rows = (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(rows.map(row => row.pressure), ['normal', 'normal', 'normal', 'warn', 'warn', 'critical']);

  at = active.at + 24 * 60 * 60 * 1000 + 60_000;
  hidIdle = 0;
  pressure = 'normal';
  freePercent = 80;
  const recent = await readMachineReading(store, true, probes);
  assert.equal(recent.ownerActive, true);
  assert.equal(recent.allowed.cores, 2.5);
  assert.equal((await readFile(file, 'utf8')).split('\n')[0], JSON.stringify(active));
  at = active.at + 25 * 60 * 60 * 1000;
  const compacted = await readMachineReading(store, true, probes);
  assert.equal(await readFile(file, 'utf8'), [recent, compacted].map(row => JSON.stringify(row) + '\n').join(''));
});
