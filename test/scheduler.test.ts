import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ForemanStore, Task } from '../src/core/index.ts';
import { taskShadow } from '../src/worker/task-shadow.ts';
import { test } from 'node:test';
import { scheduleJobs, type SchedulerJob } from '../src/worker/scheduler.ts';
import { budgetFromReading, SchedulerAdmission } from '../src/worker/scheduler-admission.ts';

const budget = { cores: 8, memory: 16 };
const job = (id: string, fields: Partial<SchedulerJob> = {}): SchedulerJob =>
  ({ id, cores: 1, memory: 1, rank: 3, queuedAt: 0, ...fields });

test('a changed task wait refreshes the task once and an unchanged wait stays quiet', () => {
  const changes = new EventEmitter();
  const store = { root: '/trial', changes } as ForemanStore;
  const task = { id: 'trial-0001', project: 'trial', state: 'queued' } as Task;
  const refreshed: string[] = [];
  changes.on('change', change => refreshed.push(change.taskId));
  taskShadow(store, task, 'wait', 'needs 0.5 cores, 0.2371 free');
  taskShadow(store, task, 'wait', 'needs 0.5 cores, 0.241 free');
  assert.deepEqual(refreshed, [task.id]);
  taskShadow(store, task, 'wait', 'Waiting for available resources.');
  assert.deepEqual(refreshed, [task.id, task.id]);
});

const releaseExclusive = 'release-and-signing:machine';
const releaseWait = 'Waiting for the release to free cores';

function releaseAdmission() {
  let now = 0;
  const scheduler = new SchedulerAdmission({ now: () => now, budget: async () => ({ cores: 6.9, memory: 8.5 }), notice: () => {} });
  const release = scheduler.register('release', 'Release', { cores: 8, memory: 10, rank: 0, exclusive: releaseExclusive });
  const lowUsage = { cores: 0, bytes: 0.19 * 1024 ** 3 };
  let usage: (typeof lowUsage & { readAt?: number }) | undefined = lowUsage;
  release.watch(() => usage && { readAt: now, ...usage });
  release.start();
  return {
    scheduler, release,
    check: (id = 'foreman-0356', exclusive?: string) => scheduler.register(id, `Check ${id}`, { cores: 4, memory: 2, rank: 2, exclusive }),
    setUsage: (sample: typeof usage) => { usage = sample; },
    poll: async (advance = 0) => { now += advance; await release.poll(); },
  };
}

test('admission frees capacity after three quiet minutes and restores the release charge when use rises', async () => {
  const { scheduler, release, check, setUsage, poll } = releaseAdmission();
  const first = check();
  await poll();
  for (let sample = 0; sample < 5; sample++) await poll(30_000);
  await poll(29_999);
  assert.equal(first.claim(), false);
  assert.equal(first.reason(), releaseWait);
  await poll(1);
  assert.equal(first.claim(), true);

  const second = check('foreman-0373');
  assert.equal(second.claim(), false);
  assert.match(second.reason(), /^needs 4 cores,/);
  setUsage({ cores: 4, bytes: 0.19 * 1024 ** 3 });
  await poll(1);
  assert.deepEqual(scheduler.waitingTasks(), ['foreman-0373']);
  first.finish();
  assert.equal(second.claim(), false);
  assert.equal(second.reason(), releaseWait);
  release.finish();
  assert.equal(second.claim(), true);
});

test('admission returns to the full charge on a missing usage reading', async () => {
  const { check, setUsage, poll } = releaseAdmission();
  const waiting = check();
  await poll();
  for (let sample = 0; sample < 6; sample++) await poll(30_000);
  assert.match(waiting.reason(), /fits the available resources/);
  setUsage(undefined);
  await poll(1);
  assert.equal(waiting.claim(), false);
  assert.equal(waiting.reason(), releaseWait);
});

test('admission returns to the full charge after a cached usage reading is more than 30 seconds old', async () => {
  const { check, setUsage, poll } = releaseAdmission();
  const waiting = check();
  await poll();
  for (let sample = 0; sample < 6; sample++) await poll(30_000);
  setUsage({ cores: 0, bytes: 0.19 * 1024 ** 3, readAt: 180_000 });
  await poll(30_000);
  assert.match(waiting.reason(), /fits the available resources/);
  await poll(1);
  assert.equal(waiting.claim(), false);
  assert.equal(waiting.reason(), releaseWait);
  setUsage({ cores: 0, bytes: 0.19 * 1024 ** 3 });
  await poll(1);
  assert.equal(waiting.claim(), false);
});

test('admission names the known phase when a release is holding capacity', async () => {
  const { scheduler, check, poll } = releaseAdmission();
  const waiting = check();
  for (const [phase, reason] of [
    ['tests', 'Waiting for the release to finish its tests'],
    ['build', 'Waiting for the release to finish its build'],
    ['upload', 'Waiting for the release to finish uploading'],
    [undefined, releaseWait],
  ] as const) {
    scheduler.setReleasePhase(phase);
    await poll();
    assert.equal(waiting.reason(), reason);
  }

  check('foreman-0373').start();
  scheduler.setReleasePhase('upload');
  await poll();
  assert.match(waiting.reason(), /^needs 4 cores,/);
});

test('admission restarts the quiet period after a gap longer than 30 seconds', async () => {
  const { check, poll } = releaseAdmission();
  const waiting = check();
  await poll();
  await poll(180_000);
  assert.equal(waiting.claim(), false);
  await poll(31_000);
  for (let sample = 0; sample < 5; sample++) await poll(30_000);
  assert.equal(waiting.claim(), false);
  await poll(30_000);
  assert.equal(waiting.claim(), true);
});

test('admission keeps the release exclusive and charges live usage with a one core and one GB floor', async () => {
  const { check, setUsage, poll } = releaseAdmission();
  const shared = check('ibird-0066', releaseExclusive);
  const waiting = check();
  await poll();
  for (let sample = 0; sample < 6; sample++) await poll(30_000);
  assert.equal(shared.claim(), false);
  assert.equal(shared.reason(), `${releaseExclusive} is in use by release`);
  waiting.updateNeeds({ cores: 6 });
  assert.equal(waiting.claim(), false);
  assert.equal(waiting.reason(), releaseWait);
  waiting.updateNeeds({ cores: 4, memory: 8 });
  assert.equal(waiting.claim(), false);
  assert.equal(waiting.reason(), releaseWait);
  setUsage({ cores: 3, bytes: 4.75 * 1024 ** 3 });
  await poll(1);
  waiting.updateNeeds({ memory: 2 });
  assert.equal(waiting.claim(), false);
  waiting.updateNeeds({ cores: 3, memory: 4 });
  assert.equal(waiting.claim(), false);
  waiting.updateNeeds({ memory: 2 });
  assert.equal(waiting.claim(), true);
});

test('scheduler orders by front, rank and queue time without mutating inputs', () => {
  const waiting = Object.freeze([
    job('new coding', { queuedAt: 2 }), job('old coding'), job('landing', { rank: 1 }),
    job('front', { rank: 5, front: true }), job('release', { rank: 0 }),
    job('check', { rank: 2 }), job('plan', { rank: 4 }), job('background', { rank: 5 }),
  ].map(entry => Object.freeze(entry)));
  const expected = ['front', 'release', 'landing', 'check', 'old coding', 'new coding', 'plan', 'background']
    .map(id => ({ id, start: true }));
  assert.deepEqual(scheduleJobs(budget, [], waiting, 3), expected);
});

test('scheduler applies machine pressure holds according to live job admission', () => {
  const waiting = [
    job('owner Try it', { rank: 0, pressure: 'critical-only', ownerTry: true }),
    job('release', { rank: 0 }),
    job('chat', { pressure: 'ignore' }),
    job('automatic Try it', { rank: 2 }),
  ];
  const hold = 'The Mac is busy (CPU 95% in use); starting when it calms down';
  const criticalHold = 'The Mac is busy (critical memory pressure)';
  for (const reading of [hold, 'The Mac is busy (warn memory pressure); starting when it calms down']) {
    assert.deepEqual(scheduleJobs({ ...budget, hold: reading }, [], waiting, 3), [
      { id: 'owner Try it', start: true },
      { id: 'release', start: false, reason: reading },
      { id: 'automatic Try it', start: false, reason: reading },
      { id: 'chat', start: true },
    ]);
  }
  assert.deepEqual(scheduleJobs({ ...budget, hold: criticalHold, criticalHold }, [], waiting, 3), [
    { id: 'owner Try it', start: false, reason: criticalHold },
    { id: 'release', start: false, reason: criticalHold },
    { id: 'automatic Try it', start: false, reason: criticalHold },
    { id: 'chat', start: true },
  ]);
});

test('a stalled job can exceed the budget with light work running but respects holds and exclusives', () => {
  const smallBudget = { cores: 2, memory: 16 };
  const running = [job('light', { exclusive: 'shared' })];
  const check = job('check', { cores: 4, rank: 2 });
  assert.deepEqual(scheduleJobs(smallBudget, running, [check], 0), [
    { id: 'check', start: false, reason: 'needs 4 cores, 1 free' },
  ]);
  const stalled = { ...check, stalled: true };
  assert.deepEqual(scheduleJobs(smallBudget, running, [stalled], 0), [{ id: 'check', start: true }]);
  const hold = 'The Mac is busy (warn memory pressure).';
  assert.deepEqual(scheduleJobs({ ...smallBudget, hold }, running, [stalled], 0), [{ id: 'check', start: false, reason: hold }]);
  assert.deepEqual(scheduleJobs(smallBudget, running, [{ ...stalled, exclusive: 'shared' }], 0), [
    { id: 'check', start: false, reason: 'shared is in use by light' },
  ]);
});

test('warn allows light work only within the budget left by running jobs', () => {
  const hint = 'Closing apps or a simulator you are not using can free enough memory for this to start.';
  const hold = 'The Mac is busy (warn memory pressure). ' + hint;
  const criticalHold = 'The Mac is busy (critical memory pressure). ' + hint;
  const warn = budgetFromReading({ pressure: 'warn', allowed: { cores: 0, memoryBytes: 0 } });
  const allowed = { cores: 3, memoryBytes: 4 * 1024 ** 3 };
  assert.deepEqual(warn, { cores: 2, memory: 2, hold });
  assert.deepEqual(budgetFromReading({ pressure: 'normal', allowed }), { cores: 3, memory: 4 });
  assert.deepEqual(budgetFromReading({ pressure: 'critical', allowed }), { cores: 3, memory: 4, hold: criticalHold, criticalHold });

  const running = [job('running test', { rank: 2, memory: 1.5 })];
  const waiting = [
    job('plan', { rank: 4, front: true, cores: 0.3, memory: 0.3, pressure: 'critical-only' }),
    job('code', { cores: 0.5, pressure: 'critical-only' }),
    job('heavy test', { rank: 2 }),
  ];
  const warnWithFreeMemory = budgetFromReading({ pressure: 'warn', freePercent: 51,
    allowed: { ...allowed, cores: 0 } });
  assert.deepEqual(warnWithFreeMemory, { cores: 0, memory: 4 });
  assert.deepEqual(scheduleJobs(warnWithFreeMemory, [], waiting, 0, undefined, true), [
    { id: 'plan', start: false, reason: 'needs 0.3 cores, 0 free' },
    { id: 'heavy test', start: false, reason: 'needs 1 cores, 0 free' },
    { id: 'code', start: false, reason: 'needs 0.5 cores, 0 free' },
  ]);
  assert.deepEqual(scheduleJobs(warn, running, waiting, 0, undefined, true), [
    { id: 'plan', start: true },
    { id: 'heavy test', start: false, reason: hold },
    { id: 'code', start: false, reason: 'needs 1 GB of memory, 0.2 GB free' },
  ]);
});

test('regression: a memory warning with 45% free starts checks that fit the measured allowance', () => {
  const warn = budgetFromReading({ pressure: 'warn', freePercent: 45, allowed: { cores: 3, memoryBytes: 4 * 1024 ** 3 } });
  const waiting = [job('first check', { rank: 2, memory: 2 }), job('second check', { rank: 2, memory: 2 })];
  assert.deepEqual(scheduleJobs(warn, [], waiting, 0), [
    { id: 'first check', start: true }, { id: 'second check', start: true },
  ]);
});

test('scheduler skips jobs blocked by cores, memory or an exclusive and starts jobs that fit', () => {
  const running = [job('ibird-0050', { cores: 3, memory: 10, exclusive: 'the iPad simulator' })];
  const waiting = [
    job('cores', { cores: 8 }), job('memory', { memory: 7 }),
    job('simulator', { exclusive: 'the iPad simulator' }),
    job('fits', { cores: 4, memory: 5, exclusive: 'native build folder' }),
    job('same folder', { exclusive: 'native build folder' }),
    job('last core', { cores: 1, memory: 1 }),
  ];
  assert.deepEqual(scheduleJobs(budget, running, waiting, 0), [
    { id: 'cores', start: false, reason: 'needs 8 cores, 5 free' },
    { id: 'memory', start: false, reason: 'needs 7 GB of memory, 6 GB free' },
    { id: 'simulator', start: false, reason: 'the iPad simulator is in use by ibird-0050' },
    { id: 'fits', start: true },
    { id: 'same folder', start: false, reason: 'native build folder is in use by fits' },
    { id: 'last core', start: true },
  ]);
});

test('scheduler protects cores after the threshold and allows work outside the reservation', () => {
  const release = job('release', { rank: 0, cores: 5, exclusive: 'branch' });
  const running = [job('holder', { exclusive: 'branch' })];
  const waiting = [
    release, job('same rank', { rank: 0, cores: 3 }), job('spare cores', { cores: 2 }),
    job('would take reserved cores'), job('zero cores', { cores: 0 }),
  ];
  assert.equal(scheduleJobs(budget, running, waiting, 180_000)[3].start, true);
  assert.deepEqual(scheduleJobs(budget, running, waiting, 180_001), [
    { id: 'release', start: false, reason: 'branch is in use by holder' },
    { id: 'same rank', start: false, reason: 'saving cores for a Try it or release job (release)' },
    { id: 'spare cores', start: true },
    { id: 'would take reserved cores', start: false, reason: 'saving cores for a Try it or release job (release)' },
    { id: 'zero cores', start: true },
  ]);
  assert.equal(scheduleJobs(budget, [], waiting, 180_002)[0].start, true);

  const big = job('big', { rank: 1, cores: 8 });
  const tooBig = job('too big', { rank: 0, memory: 17 });
  const small = job('small');
  assert.equal(scheduleJobs(budget, running, [tooBig, small], 2, 1)[1].start, true);
  assert.equal(scheduleJobs(budget, running, [big, small], 2, 1)[1].start, false);
  assert.equal(scheduleJobs(budget, running, [big, { ...small, front: true }], 2, 1)[0].start, true);
  assert.equal(scheduleJobs(budget, running, [small, { ...big, rank: 5, front: true }], 2, 1)[1].start, false);

  const oversizedRelease = { ...tooBig, id: 'large release', allowOversize: true };
  assert.equal(scheduleJobs(budget, running, [oversizedRelease, small], 2, 2, true)[1].start, true);
  assert.deepEqual(scheduleJobs(budget, running, [oversizedRelease, small], 3, 2, true)[1], {
    id: 'small', start: false, reason: 'saving memory for a Try it or release job (large release)',
  });
  assert.equal(scheduleJobs(budget, [], [oversizedRelease, small], 4, 2, true)[0].start, true);
});

test('scheduler lets an older large job start during a stream of same-rank arrivals', () => {
  const large = job('large', { cores: 8 });
  let running = [job('initial')];

  for (let now = 1; now <= 4; now++) {
    const next = job(`arrival ${now}`, { queuedAt: now });
    const decisions = scheduleJobs(budget, running, [next, large], now, 2);
    assert.deepEqual(decisions.map(decision => decision.start), [now === 4, now <= 2]);
    // Each arrival overlaps the previous job, which exits after this decision.
    running = decisions[1].start ? [next] : [];
  }
});

test('scheduler saves memory for a long-waiting job even when it has enough cores', () => {
  const large = job('large', { rank: 0, memory: 16 });
  const running = [job('holder', { memory: 2 })];
  const next = job('background', { rank: 5, memory: 2 });
  assert.equal(scheduleJobs(budget, running, [large, next], 2, 2)[1].start, true);
  assert.deepEqual(scheduleJobs(budget, running, [large, next], 3, 2), [
    { id: 'large', start: false, reason: 'needs 16 GB of memory, 14 GB free' },
    { id: 'background', start: false, reason: 'saving memory for a Try it or release job (large)' },
  ]);
  assert.equal(scheduleJobs(budget, [], [large, next], 4, 2)[0].start, true);
});

test('scheduler respects capacity and starts every eligible job across seeded simulated workloads', () => {
  let seed = 260;
  const random = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * limit);
  };

  for (let mix = 0; mix < 2000; mix++) {
    const jobs = Array.from({ length: 12 }, (_, index) => ({
      ...job(String(index), {
        cores: 1 + random(budget.cores), memory: 1 + random(budget.memory),
        rank: random(6) as SchedulerJob['rank'], queuedAt: random(12),
        front: random(10) === 0, exclusive: [undefined, 'simulator', 'branch'][random(3)],
      }),
      duration: 1 + random(5),
    }));
    let running: { entry: typeof jobs[number]; ends: number }[] = [];
    const started = new Set<string>();
    // After the last arrival, even serial execution can drain this workload within 60 ticks.
    for (let now = 0; now <= 72 && started.size < jobs.length; now++) {
      running = running.filter(run => run.ends > now);
      const waiting = jobs.filter(entry => entry.queuedAt <= now && !started.has(entry.id));
      const decisions = scheduleJobs(budget, running.map(run => run.entry), waiting, now, 3);
      const byId = new Map(decisions.map(decision => [decision.id, decision]));
      assert.equal(decisions.length, waiting.length);
      const skipped: SchedulerJob[] = [];
      for (const entry of waiting.sort((a, b) =>
        Number(b.front === true) - Number(a.front === true) || a.rank - b.rank || a.queuedAt - b.queuedAt)) {
        const freeCores = budget.cores - running.reduce((sum, run) => sum + run.entry.cores, 0);
        const freeMemory = budget.memory - running.reduce((sum, run) => sum + run.entry.memory, 0);
        const fits = entry.cores <= freeCores && entry.memory <= freeMemory &&
          (entry.exclusive === undefined || running.every(run => run.entry.exclusive !== entry.exclusive));
        const protectedCores = Math.max(0, ...skipped.map(ahead => ahead.cores));
        const protectedMemory = Math.max(0, ...skipped.map(ahead => ahead.memory));
        const canStart = fits && entry.cores <= freeCores - Math.min(protectedCores, freeCores) &&
          entry.memory <= freeMemory - Math.min(protectedMemory, freeMemory);
        assert.equal(byId.get(entry.id)?.start, canStart, `mix ${mix}, tick ${now}, job ${entry.id}`);
        if (canStart) {
          running.push({ entry, ends: now + entry.duration });
          started.add(entry.id);
        } else if (!fits && now - entry.queuedAt > 3) {
          skipped.push(entry);
        }
      }
    }
    assert.equal(started.size, jobs.length, `mix ${mix} should drain`);
  }
});
