import './process-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFile, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture } from './context-fixture.ts';
import { liveScheduler } from '../src/worker/scheduler-admission.ts';
import { acquireBuildSlot, checkAdmission, runningChecks, heavyLane, queueBuild, reserveTryStart, markBuildPid, setHeavyLaneStallMs, slotUsage } from '../src/worker/build-queue.ts';
import { processUsage, runningProcesses, trackJob } from '../src/worker/job-needs.ts';
import { runCheck, shell } from '../src/worker/check-runner.ts';
import { ReferenceError } from '../src/worker/references.ts';
import { checkpointTestsTime } from '../src/worker/task-budget.ts';
import { buildDirectory } from '../src/worker/preparation.ts';
import { machineJobs } from '../src/worker/machine-jobs.ts';
import { repairBuild } from '../src/server/builds.ts';
import { TryManager } from '../src/worker/try.ts';
import type { Context } from '../src/worker/index.ts';
import { MachineStillBusy, observeCheck, overloaded, reduceTestConcurrency, retryBusyCheck, setMachineReader, waitForMachine, type Reading } from '../src/worker/machine.ts';

const idleReading = () => idle;
const idle: Reading = { cores: 4, memory: 16 * 1024 ** 3, load: [0, 0, 0] };
test('full swap alone does not count as a busy Mac; low free memory under pressure does', async t => {
  const quiet = { ...idle, cores: 10, load: [7.6, 8, 24] };
  assert.equal(overloaded({ ...quiet, swapUsed: 10.6e9, swapTotal: 11.3e9, pressure: 'normal', freePercent: 58 }), false);
  assert.equal(overloaded({ ...quiet, swapUsed: 10.6e9, swapTotal: 11.3e9, pressure: 'warn', freePercent: 58 }), false);
  assert.equal(overloaded({ ...quiet, pressure: 'warn', freePercent: 12 }), true);
  assert.equal(overloaded({ ...quiet, pressure: 'critical', freePercent: 40 }), true);
  assert.equal(reduceTestConcurrency({ ...quiet, pressure: 'warn', freePercent: 45 }), true);

  t.after(() => setMachineReader());
  const signal = new AbortController().signal;
  for (const [pressure, freePercent, cleared] of [
    ['warn', 45, true], ['warn', 10, false], ['warn', undefined, false], ['critical', 45, false],
  ] as const) {
    setMachineReader(() => ({ ...quiet, pressure, freePercent }));
    const reasons: string[] = [];
    assert.equal((await waitForMachine(signal, { maxWaitMs: 0, onWait: reason => reasons.push(reason) })).cleared, cleared);
    if (cleared) assert.deepEqual(reasons, []);
    else assert.match(reasons[0], /memory pressure.*Closing apps/);
  }
});

test('busy decisions use the full minute across the sample interval that contains the cutoff', async () => {
  const { minuteCpuUsage } = await import('../src/worker/machine.ts');
  const cores = 10;
  const history = [{ at: 0, cores, used: 0, total: 0 }, { at: 30_000, cores, used: 6000, total: 30_000 }];
  const current = { at: 60_100, cores, used: 35_498, total: 60_100 };
  const cpuPercent = minuteCpuUsage(history, current);
  assert.ok(cpuPercent !== undefined && Math.abs(cpuPercent - 59.13) < 0.001);
  const reading = { ...idle, cores, load: [350, 0, 0], cpuPercent };
  assert.equal(overloaded(reading), false);
  assert.equal(overloaded({ ...reading, pressure: 'warn' }), true);
  const busy = minuteCpuUsage([{ ...history[0], at: 100 }], { ...current, used: 58_200, total: 60_000 });
  assert.equal(busy, 97);
  assert.equal(overloaded({ ...reading, load: [15, 0, 0], cpuPercent: busy }), true);
  const spike = minuteCpuUsage([history[0]], { at: 1000, cores, used: 970, total: 1000 });
  assert.equal(spike, undefined);
  assert.equal(overloaded({ ...reading, load: [15, 0, 0], cpuPercent: spike }), false);
});

test('waiting tests use measured CPU instead of load average when available', { timeout: 10000 }, async t => {
  const { store } = await fixture(t);
  liveScheduler(store, async () => ({ cores: 16, memory: 64 }));
  const quiet = { ...idle, cores: 10, load: [350, 350, 350], cpuPercent: 35, pressure: 'normal' as const };
  let reading: Reading = quiet;
  setMachineReader(() => reading);
  t.after(() => setMachineReader(idleReading));

  const started = async (initial: Reading) => {
    reading = initial;
    const reasons: string[] = [];
    const release = await acquireBuildSlot('waiting tests', AbortSignal.timeout(3000), undefined, {
      shadow: { store, project: 'trial', kind: 'test' }, testsGate: true,
      onWait: reason => { reasons.push(reason); reading = { ...quiet, load: [0, 0, 0] }; },
    });
    await release();
    return reasons;
  };
  assert.deepEqual(await started(quiet), []);
  assert.deepEqual(await started({ ...quiet, load: [15, 15, 15], cpuPercent: 97 }),
    ['Waiting for the Mac to calm down before starting tests (CPU 97% in use)']);
  assert.deepEqual(await started({ ...quiet, cpuPercent: undefined }),
    ['Waiting for the Mac to calm down before starting tests (load 350.0 on 10 cores)']);
  reading = quiet;
  const failed = await observeCheck(async () => ({ exit: 1, output: 'Assertion failed' }), true);
  assert.equal(failed.busy, false);
});

test('queueBuild requires a job description', () => {
  // @ts-expect-error Check the runtime contract for callers without a description.
  assert.throws(() => queueBuild('check', new AbortController().signal, undefined, {}), /requires a job description/);
});

test('landing tests and heavy jobs wait for each other by name while owner Try it keeps priority', async t => {
  const { store } = await fixture(t);
  liveScheduler(store, async () => ({ cores: 16, memory: 64 }));
  const signal = AbortSignal.timeout(10000);
  const shadow = { store, project: 'trial', kind: 'test' as const };
  const build = { shadow: { ...shadow, kind: 'build' as const }, heavy: 'the device build for first' };
  const tests = { shadow, kind: 'landing-check' as const, landingTests: true };
  async function waiting(id: string, options: typeof build | typeof tests, reason: string) {
    const blocked = Promise.withResolvers<string>();
    const job = queueBuild(id, signal, undefined, { ...options, onWait: blocked.resolve });
    void job.ready.then(release => { t.after(release); blocked.reject(new Error('Admitted before the wait')); }, blocked.reject);
    assert.equal(await blocked.promise, reason);
    return job;
  }
  const buildDone = await acquireBuildSlot('first', signal, undefined, build);
  t.after(buildDone);
  const landing = await waiting('landing', tests, 'Waiting for the device build for first to finish.');
  await buildDone();
  await (await landing.ready)();

  const landingDone = await acquireBuildSlot('first', signal, undefined, tests);
  t.after(landingDone);
  const nextBuild = await waiting('next', build, 'Waiting for the landing tests for first to finish.');
  const releaseDone = await acquireBuildSlot('release', signal, undefined, {
    shadow: { store, project: null, kind: 'release', resource: 'machine' }, kind: 'release', heavy: 'the release',
  });
  await releaseDone();
  const ownerDone = await acquireBuildSlot('owner', signal, undefined, { ...build, kind: 'try-owner' });
  t.after(ownerDone);
  await ownerDone();
  await landingDone();
  assert.equal(landingDone.ownerTryOverlap, true);
  await (await nextBuild.ready)();
});

test('a task check names the running test copy holding its build folder', async t => {
  const { store } = await fixture(t);
  liveScheduler(store, async () => ({ cores: 16, memory: 16 }));
  const signal = AbortSignal.timeout(5000);
  const options = { shadow: { store, project: 'trial', kind: 'build' as const }, resource: 'build-folder' };
  const release = await acquireBuildSlot('trial-0112', signal, undefined, { ...options, kind: 'try-owner' });
  const wait = Promise.withResolvers<string>();
  const check = queueBuild('trial-0113', signal, undefined, { ...options, kind: 'task-check', onWait: wait.resolve });
  try {
    assert.equal(await Promise.race([wait.promise, check.ready]), 'Waiting for the test copy for trial-0112 to stop.');
  } finally {
    await release();
    await (await check.ready)();
  }
});

test('a Build gate repair waits for an open Try it to release the shared build folder', async t => {
  const { store, repo } = await fixture(t);
  const project = await store.getProject('trial');
  const task = await store.createTask(project.id, { title: 'Failed build', request: '' });
  const tryTask = await store.createTask(project.id, { title: 'Open Try it', request: '' });
  await store.updateTask(task.id, current => ({
    ...current, worktree: repo, state: 'ready', needs_you_reason: "Foreman's check failed at Build: fixture",
    gates: [{ key: 'build', name: 'Build', why: '', detail: 'fixture', status: 'failed', rounds: 1 }],
  }));
  const manager = new TryManager(store);
  const resource = await buildDirectory(store, project);
  let release: Awaited<ReturnType<typeof acquireBuildSlot>> | undefined;
  let admitted = false;
  let failure: unknown;
  const stopBeforeSync = new Error('Reached the shared build copy');
  const repair = repairBuild(store, manager, task.id, { action: 'dependencies' }, async () => {
    if (release) {
      admitted = true;
      throw stopBeforeSync;
    }
    // Try it opens after the repair has checked for running work.
    release = await acquireBuildSlot(tryTask.id, AbortSignal.timeout(5000), undefined, {
      shadow: { store, project: project.id, kind: 'build' }, kind: 'try-owner', resource, heavy: 'the simulator build',
    });
    await release.keepFolderOnly!();
  }).catch(error => { failure = error; });
  const waiting = () => machineJobs(store).find(job => job.task === task.id)?.reason;
  const expected = `Waiting for the test copy for ${tryTask.id} to stop.`;
  try {
    for (let i = 0; i < 200 && !admitted && !failure && waiting() !== expected; i++) await delay(25);
    if (failure && failure !== stopBeforeSync) throw failure;
    assert.equal(admitted, false, 'The repair reached the shared build copy while Try it still held it');
    assert.equal(waiting(), expected);
  } finally {
    await release?.();
    await repair;
    await manager.close();
  }
  assert.equal(failure, stopBeforeSync);
});

test('a full simulator Try it frees the heavy slot at the first iOS bundle but holds the shared folder until Stop', { timeout: 20000 }, async t => {
  const { store, root, git } = await fixture(t);
  const settings = await store.readSettings();
  await store.writeSettings({ ...settings, worker: { ...settings.worker, worktree_root: join(root, 'worktrees') } });
  liveScheduler(store, async () => ({ cores: 16, memory: 64 }));
  const manager = new TryManager(store);
  t.after(() => manager.close());
  const project = {
    ...await store.getProject('trial'), xcode_cache: false,
    try: [
      { name: 'iPad', full: "/bin/sh -c 'echo compile failed; exit 1'" },
      { name: 'iPad Simulator', full: `/bin/sh -c 'printf "iOS Bundled 42ms index.js (10 modules)\\n"; exec sleep 60'` },
      { name: 'iPhone', full: `/bin/sh -c 'echo Opening the app on iPhone; printf "iOS Bundled 42ms index.js (10 modules)\\n"; exec sleep 60'` },
    ],
  };
  await store.writeProject(project);
  const task = await store.createTask(project.id, { title: 'Full simulator build', request: '' });
  const tree = join(root, 'task');
  const base = git('rev-parse', 'HEAD');
  git('worktree', 'add', '--detach', tree, base);
  await store.updateTask(task.id, current => ({ ...current, state: 'ready', worktree: tree, base }));

  const signal = AbortSignal.timeout(15000);
  const shadow = { store, project: project.id, kind: 'test' as const };
  const landing = () => acquireBuildSlot('landing', signal, undefined, { shadow, landingTests: true, kind: 'landing-check' });
  const currentRun = async () => (await store.getTask(task.id)).trying!;
  const waitFor = async (predicate: (run: Awaited<ReturnType<typeof currentRun>>) => boolean) => {
    let run = await currentRun();
    while (!predicate(run)) { await delay(25, undefined, { signal }); run = await currentRun(); }
    return run;
  };

  await t.test('a failed build releases its slot and a bundle without a simulator launch keeps it', async () => {
    await manager.start(task.id, { target: 'iPad', mode: 'full' });
    const failed = await waitFor(run => !run.running);
    assert.equal(failed.exit, 1);
    assert.match(failed.output, /compile failed/);
    assert.equal(failed.running_since, undefined);
    await (await landing())();

    await manager.start(task.id, { target: 'iPad Simulator', mode: 'full' });
    try {
      const unopened = await waitFor(run => run.output.includes('iOS Bundled') || !run.running);
      assert.equal(unopened.running, true);
      assert.equal(unopened.step, 'Building');
      assert.equal(unopened.running_since, undefined);
      assert.ok(heavyLane().running.includes('a build for ' + task.id));
    } finally {
      await manager.stop(task.id);
    }
    await (await landing())();
  });

  await manager.start(task.id, { target: 'iPhone', mode: 'full' });
  const serving = await waitFor(run => Boolean(run.confirmed_at) || !run.running);
  assert.equal(serving.step, 'The app is open and ready to test', serving.output);
  assert.equal(serving.confirmed_at, serving.running_since);
  assert.ok(serving.running_since);
  assert.ok(Date.parse(serving.running_since) > Date.parse(serving.since));
  await (await landing())();
  assert.equal((await currentRun()).running, true);
  assert.equal(manager.alive, true);
  assert.ok(!heavyLane().running.includes('a build for ' + task.id));
  assert.ok(runningProcesses(store).some(job => job.kind === 'try' && job.task === task.id));

  const blocked = Promise.withResolvers<string>();
  const second = queueBuild('second-build', signal, undefined, {
    shadow: { ...shadow, kind: 'build' }, resource: await buildDirectory(store, project), onWait: blocked.resolve,
  });
  const admission = second.ready.then(release => { t.after(release); return 'Started'; });
  try {
    assert.equal(await Promise.race([blocked.promise, admission]), `Waiting for the test copy for ${task.id} to stop.`);
  } finally {
    await manager.stop(task.id);
  }
  await (await second.ready)();
});

test('landing checks wait for Tests gates and each other across boards', async t => {
  const { store } = await fixture(t);
  const { store: otherBoard } = await fixture(t);
  liveScheduler(store, async () => ({ cores: 16, memory: 64 }));
  liveScheduler(otherBoard, async () => ({ cores: 16, memory: 64 }));
  const signal = AbortSignal.timeout(5000);
  const task = { shadow: { store, project: 'trial', kind: 'test' as const }, testsGate: true };
  const landing = { ...task, shadow: { ...task.shadow, store: otherBoard }, kind: 'landing-check' as const, landingTests: true };
  const running = await acquireBuildSlot('checking', signal, undefined, task);
  t.after(running);
  const firstWait = Promise.withResolvers<string>();
  const first = queueBuild('first', signal, undefined, { ...landing, onWait: firstWait.resolve });
  void first.ready.then(release => { t.after(release); firstWait.reject(new Error('Started before checking finished')); }, firstWait.reject);
  assert.equal(await firstWait.promise, "Waiting for checking's tests to finish");
  const laterWait = Promise.withResolvers<string>();
  const later = queueBuild('later', signal, undefined, { ...task, onWait: laterWait.resolve });
  void later.ready.then(release => { t.after(release); laterWait.reject(new Error('Skipped the waiting landing')); }, laterWait.reject);
  assert.equal(await laterWait.promise, "Waiting for first's tests to finish");
  const laterDone = later.ready.then(release => release());
  void laterDone.catch(() => {});
  await running();
  const firstDone = await first.ready;

  const secondWait = Promise.withResolvers<string>();
  const second = queueBuild('second', signal, undefined, { ...task, kind: 'landing-batch', landingTests: true, onWait: secondWait.resolve });
  void second.ready.then(release => { t.after(release); secondWait.reject(new Error('Started before first finished')); }, secondWait.reject);
  assert.equal(await secondWait.promise, "Waiting for first's tests to finish");
  await firstDone();
  await (await second.ready)();
  await laterDone;
});

test('Tests gate spends its budget only after the landing and machine waits', { timeout: 10000 }, async t => {
  const { store, repo, root } = await fixture(t);
  liveScheduler(store, async () => ({ cores: 16, memory: 64 }));
  const task = { ...await store.createTask('trial', { title: 'Check', request: 'Check' }), tests_budget_minutes: 1 };
  const ctx: Context = { id: task.id, epoch: 'queue-test', controller: new AbortController(), spent: 0, testsSpent: 0, tokens: 0, lastSave: 0, promise: Promise.resolve() };
  const now = performance.now.bind(performance);
  let skipped = 0;
  t.mock.method(performance, 'now', () => now() + skipped);
  let reading = idle;
  setMachineReader(() => reading);
  t.after(() => setMachineReader(idleReading));
  const landing = await acquireBuildSlot('landing', AbortSignal.timeout(5000), undefined, {
    shadow: { store, project: 'trial', kind: 'test' }, kind: 'landing-check', landingTests: true,
  });
  t.after(landing);
  const queueWait = Promise.withResolvers<void>(), loadWait = Promise.withResolvers<void>(), memoryWait = Promise.withResolvers<void>();
  t.mock.method(store, 'activity', async (_id: string, reason: string) => {
    if (reason === "Waiting for landing's tests to finish") queueWait.resolve();
    if (reason.includes('load 100.0 on 4 cores')) loadWait.resolve();
    if (reason.includes('critical memory pressure')) {
      assert.match(reason, /45% free.*Closing apps or a simulator/);
      memoryWait.resolve();
    }
  });
  const result = shell({ store, task: async () => task, save: async () => task, event: async () => {}, closed: () => false },
    ctx, 'sleep 0.05', repo, join(root, 'tests.log'), 'task-check', undefined, false, undefined, false, true);
  for (const wait of [queueWait, loadWait, memoryWait]) void result.then(
    () => wait.reject(new Error('The Tests gate finished before the wait')), wait.reject);
  await queueWait.promise;
  skipped += 61_000;
  assert.equal(checkpointTestsTime(ctx), 0);
  reading = { ...idle, load: [100, 100, 100] };
  await landing();
  await loadWait.promise;
  reading = { ...idle, pressure: 'critical', freePercent: 45 };
  await memoryWait.promise;
  skipped += 61_000;
  assert.equal(checkpointTestsTime(ctx), 0);
  reading = idle;
  assert.equal((await result).exit, 0);
  assert.ok(ctx.testsSpent > 0 && ctx.testsSpent < 60_000);
});

test('react-0278 waits past ten minutes before starting landing tests and reports a prolonged hold separately', async t => {
  const { store, repo, root } = await fixture(t);
  liveScheduler(store, async () => ({ cores: 16, memory: 64 }));
  const task = await store.createTask('trial', { title: 'Update Background Assets', request: 'Check' });
  const ctx: Context = { id: task.id, epoch: 'queue-test', controller: new AbortController(), spent: 0, testsSpent: 0, tokens: 0, lastSave: 0, promise: Promise.resolve() };
  const host = { store, task: async () => task, save: async () => task, event: async () => {}, closed: () => false };
  // Recorded gate output from react-0278, with 0 of 217 files run.
  const recorded = "The check itself couldn't run: The Mac was still busy after (load 65.3 on 10 cores). The tests did not start.";
  const [, load, cores] = /load ([\d.]+) on (\d+) cores/.exec(recorded)!;
  const busy = { ...idle, cores: Number(cores), load: [Number(load), 0, 0] };
  const now = performance.now.bind(performance);
  let skipped = 0, minutes = 11;
  const readings = [busy, busy];
  t.mock.method(performance, 'now', () => now() + skipped);
  t.mock.method(store, 'activity', async (_id: string, reason: string) => {
    if (reason === 'Waiting for the Mac to calm down before starting tests (load 65.3 on 10 cores)') {
      skipped += minutes * 60_000;
    }
  });
  setMachineReader(() => readings.shift() ?? idle);
  t.after(() => setMachineReader(idleReading));
  const check = () => runCheck(host, ctx, 'echo started', repo, join(root, 'landing-tests.log'), 'landing-check', undefined, undefined, false, undefined, true);
  const result = await check();
  assert.equal(result.exit, 0);
  assert.equal(result.output.trim(), 'started');
  assert.equal(skipped, 11 * 60_000);
  readings.push(busy, busy);
  minutes = 60;
  await assert.rejects(check(), /The Mac stayed busy for 60 minutes .*The tests did not start. Choose Try again/);
});

test('a landing retry reports the 60-minute start limit and preserves a real rerun failure', async t => {
  const { store, repo, root } = await fixture(t);
  liveScheduler(store, async () => ({ cores: 16, memory: 64 }));
  const task = await store.createTask('trial', { title: 'Update Background Assets', request: 'Check' });
  const ctx: Context = { id: task.id, epoch: 'queue-test', controller: new AbortController(), spent: 0, testsSpent: 0, tokens: 0, lastSave: 0, promise: Promise.resolve() };
  const host = { store, task: async () => task, save: async () => task, event: async () => {}, closed: () => false };
  const busy = { ...idle, cores: 10, load: [65.3, 0, 0], cpuPercent: 100 };
  const now = performance.now.bind(performance);
  let skipped = 0, failures = 0, holdRetry = true;
  t.mock.method(performance, 'now', () => now() + skipped);
  t.mock.method(store, 'activity', async (_id: string, reason: string) => {
    if (reason.startsWith('Waiting for the Mac to calm down')) skipped += 60 * 60_000;
  });
  setMachineReader(fresh => (failures ? holdRetry : fresh) ? busy : idle);
  t.after(() => setMachineReader(idleReading));
  const check = () => runCheck(host, ctx, 'echo failed && exit 1', repo, join(root, 'landing-tests.log'), 'landing-check',
    undefined, undefined, false, async () => { failures++; }, true);
  await assert.rejects(check(), error => error instanceof MachineStillBusy &&
    error.message === 'The Mac stayed busy for 60 minutes (CPU 100% in use). The tests did not start. Choose Try again when the Mac is quieter.');
  assert.equal(failures, 1);
  failures = 0;
  holdRetry = false;
  const result = await check();
  assert.equal(failures, 2);
  assert.equal(result.exit, 1);
  assert.deepEqual(result.load_related, { retried: true, passed: false });
});

test('a landing check that fails after the Mac calms down keeps its failure without a retry', async t => {
  const { store, repo, root } = await fixture(t);
  liveScheduler(store, async () => ({ cores: 16, memory: 64 }));
  const task = await store.createTask('trial', { title: 'Check', request: 'Check' });
  const ctx: Context = { id: task.id, epoch: 'queue-test', controller: new AbortController(), spent: 0, testsSpent: 0, tokens: 0, lastSave: 0, promise: Promise.resolve() };
  const host = { store, task: async () => task, save: async () => task, event: async () => {}, closed: () => false };
  let waited = false;
  const readings = [{ ...idle, load: [100, 0, 0] }];
  setMachineReader(() => readings.shift() ?? idle);
  t.after(() => setMachineReader(idleReading));
  t.mock.method(store, 'activity', async (_id: string, reason: string) => {
    if (reason.startsWith('Waiting for the Mac to calm down')) waited = true;
  });
  const result = await runCheck(host, ctx, 'echo "Assertion failed" && exit 1', repo, join(root, 'landing-tests.log'),
    'landing-check', undefined, undefined, false, undefined, true);
  assert.equal(waited, true);
  assert.equal(result.exit, 1);
  assert.equal(result.output.trim(), 'Assertion failed');
  assert.equal(result.load_related, undefined);
});

test('a leftover-server retry keeps both attempts and the retry note in the check log', async t => {
  const { store, repo, root } = await fixture(t);
  liveScheduler(store, async () => ({ cores: 16, memory: 64 }));
  const task = await store.createTask('trial', { title: 'Check', request: 'Check' });
  const ctx: Context = { id: task.id, epoch: 'queue-test', controller: new AbortController(), spent: 0, testsSpent: 0, tokens: 0, lastSave: 0, promise: Promise.resolve() };
  const host = { store, task: async () => task, save: async () => task, event: async () => {}, closed: () => false };
  const log = join(root, 'check.log');
  const firstOutput = 'First run: café';
  const note = 'Retrying the check once after stopping a leftover server.';
  await writeFile(log, firstOutput);
  const result = await shell(host, ctx, 'echo "Retry output"', repo, log, 'landing-check',
    undefined, false, undefined, false, false, undefined, undefined, note);
  assert.equal(result.exit, 0, result.output);
  assert.equal(await readFile(log, 'utf8'), firstOutput + '\n' + note + '\nRetry output\n');
  assert.equal(result.output, 'Retry output\n');
});

test('a release starts within seconds and a parked task check starts over and passes', { timeout: 15000 }, async t => {
  const { store, repo, root, git } = await fixture(t);
  liveScheduler(store, async () => ({ cores: 8, memory: 16 }));
  const task = await store.createTask('trial', { title: 'Check', request: 'Check' });
  const controller = new AbortController();
  const ctx: Context = { id: task.id, epoch: 'release-test', controller, spent: 0, testsSpent: 0, tokens: 0, lastSave: 0, promise: Promise.resolve() };
  const host = { store, task: async () => task, save: async () => task, event: async () => {}, closed: () => false };
  const paused = Promise.withResolvers<void>();
  t.mock.method(store, 'activity', async (_id: string, reason: string) => {
    if (reason === 'Paused for a release') paused.resolve();
  });
  const command = `# playwright test
    if [ ! -f attempts ]; then
      mkdir example-snapshots
      touch example-snapshots/missing.png
      printf "Error: A snapshot doesn't exist at %s, writing actual.\\n" "$PWD/example-snapshots/missing.png"
      echo first > attempts
      exec sleep 30
    fi
    test ! -e example-snapshots/missing.png || exit 1
    echo second >> attempts
    echo passed`;
  const check = runCheck(host, ctx, command,
    await realpath(repo), join(root, 'check.log'), 'task-check', undefined, undefined, false, undefined, true);
  void check.catch(() => {});
  let release: Awaited<ReturnType<typeof acquireBuildSlot>> | undefined;
  let guarded: Promise<unknown> | undefined, queued: Promise<void> | undefined;
  const cut = () => acquireBuildSlot('release', AbortSignal.timeout(5000), undefined, {
    kind: 'release', shadow: { store, project: null, kind: 'release', resource: 'machine' },
  });
  const waitForAttempt = async (expected: string, cwd = repo) => {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
    while (await readFile(join(cwd, 'attempts'), 'utf8').catch(() => '') !== expected) await delay(25, undefined, { signal });
  };
  try {
    await Promise.race([waitForAttempt('first\n'), check.then(result => assert.fail(result.output || 'The check finished before its first attempt.'))]);
    release = await cut();
    await Promise.race([paused.promise, check.then(() => assert.fail('The check finished before the release freed its slot.'))]);
    assert.equal(ctx.testsSpent, 0);
    assert.equal(await readFile(join(repo, 'attempts'), 'utf8'), 'first\n');
    await release();
    const result = await check;
    assert.equal(result.exit, 0, result.output);
    assert.equal(result.output.trim(), 'passed');
    assert.equal(await readFile(join(repo, 'attempts'), 'utf8'), 'first\nsecond\n');

    const copy = join(root, 'guarded-copy');
    git('worktree', 'add', '--detach', copy);
    await appendFile(join(repo, '.git', 'info', 'exclude'), '\n/reference.txt\n');
    await writeFile(join(repo, 'reference.txt'), 'reference\n');
    await store.writeProject({ ...await store.getProject('trial'), reference: ['reference.txt'] });
    guarded = assert.rejects(runCheck(host, ctx, 'echo guarded > attempts; exec sleep 30',
      await realpath(copy), join(root, 'guarded.log'), 'task-check', undefined, undefined, false, undefined, true),
      error => error instanceof ReferenceError && /A command changed reference\.txt/.test(error.message));
    void guarded.catch(() => {});
    await Promise.race([waitForAttempt('guarded\n', copy), guarded.then(() => assert.fail('The reference check stopped before the release.'))]);
    const next = queueBuild('next check', AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]), undefined, {
      kind: 'landing-check', landingTests: true, checkScope: store.root, shadow: { store, project: 'trial', kind: 'test' },
    });
    queued = next.ready.then(done => done());
    void queued.catch(() => {});
    await Promise.race([next.waiting, queued.then(() => assert.fail('The next check started before the running check stopped.'))]);
    await writeFile(join(repo, 'reference.txt'), 'changed during the check\n');
    release = await cut();
    await guarded;
    await release();
    await queued;
  } finally {
    controller.abort();
    await release?.();
    await Promise.allSettled([check, guarded, queued]);
  }
});

test('a held build slot reads usage from its marked process', async t => {
  const { store } = await fixture(t);
  const shadow = { store, project: 'trial', kind: 'test' as const };
  const slot = await acquireBuildSlot('check', AbortSignal.timeout(5000), undefined, { shadow });
  t.after(slot);
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10_000)'], { env: {}, stdio: 'ignore' });
  assert.ok(child.pid);
  const measured = trackJob(child, shadow);
  try {
    assert.equal(slotUsage(store, slot.token), undefined);
    await markBuildPid(child.pid, undefined, slot);
    const usage = slotUsage(store, slot.token);
    assert.ok(usage);
    assert.deepEqual(usage, processUsage(store, child.pid));
  } finally {
    child.kill();
    await measured;
  }
});

test('an owner Try it jumps queued checks, which keep their arrival order', async t => {
  const { store } = await fixture(t);
  liveScheduler(store, async () => ({ cores: 1, memory: 16 }));
  const signal = AbortSignal.timeout(5000);
  const shadow = { store, project: 'trial', kind: 'test' as const };
  const release = await acquireBuildSlot('building', signal, undefined, { shadow, resource: 'build-folder' }); t.after(release);
  const started = reserveTryStart('owner build'); t.after(started);
  const firstCheckWaitingForCore = Promise.withResolvers<void>();
  async function enqueue(id: string, kind: 'task-check' | 'try-owner') {
    const blocked = Promise.withResolvers<string>();
    const slot = queueBuild(id, signal, undefined, {
      label: id, kind, shadow: kind === 'try-owner' ? { ...shadow, kind: 'build' } : shadow,
      resource: id === 'check A' ? undefined : 'build-folder',
      onWait: reason => {
        blocked.resolve(reason);
        if (id === 'check A' && reason.includes('free core')) firstCheckWaitingForCore.resolve();
      },
    });
    void slot.ready.catch(blocked.reject);
    assert.match(await blocked.promise, kind === 'try-owner' ? /a build for building to release its shared resources/ : /Waiting for Try it to start/);
    return slot;
  }
  const a = await enqueue('check A', 'task-check'), b = await enqueue('check B', 'task-check');
  const owner = await enqueue('owner build', 'try-owner');
  assert.deepEqual(heavyLane().waiting, ['check A', 'check B', 'owner build']);
  await release();
  const ownerDone = await owner.ready;
  t.after(ownerDone);
  assert.deepEqual(heavyLane().running, ['owner build']);
  started();
  await Promise.race([firstCheckWaitingForCore.promise, a.ready.then(() => assert.fail('Check A started while Try it held the core'))]);
  await ownerDone();
  for (const [slot, label] of [[a, 'check A'], [b, 'check B']] as const) {
    const done = await slot.ready;
    assert.deepEqual(heavyLane().running, [label]);
    await done();
  }
  assert.deepEqual(heavyLane(), { running: [], waiting: [] });
});

test('an open Try it lets unrelated checks start while a queued Try it keeps its priority', async t => {
  const { store } = await fixture(t);
  let cores = 0.5;
  liveScheduler(store, async () => ({ cores, memory: 64 }));
  setHeavyLaneStallMs(50);
  t.after(() => setHeavyLaneStallMs());
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]);
  const shadow = { store, project: 'trial', kind: 'test' as const };
  const build = { shadow: { ...shadow, kind: 'build' as const }, kind: 'try-owner' as const, resource: 'shared-folder' };
  const open = await acquireBuildSlot('trial-0100', signal, undefined, { ...build, tryTarget: { title: 'Develop', name: 'iPhone Duo' } });
  const tryStart = reserveTryStart('trial-0101');
  t.after(async () => { tryStart(); abort.abort(); await open(); });
  await open.keepFolderOnly!();

  const wait = Promise.withResolvers<string>();
  const waiting = queueBuild('trial-0101', signal, undefined, { ...build, tryStart, onWait: wait.resolve });
  void waiting.ready.then(release => t.after(release), wait.reject);
  const reason = 'Waiting for your open Try it of Develop on iPhone Duo. Stop it to start this one.';
  assert.equal(await Promise.race([wait.promise, waiting.ready]), reason);
  assert.equal(machineJobs(store).find(job => job.task === 'trial-0101')?.reason, reason);

  // Even an oversized check in another folder can start under the idle-lane rule.
  const check = await acquireBuildSlot('trial-0102', signal, undefined, { shadow, resource: 'other-folder' });
  await check();
  cores = 16;
  await open();
  const nextWait = Promise.withResolvers<string>();
  const nextCheck = queueBuild('trial-0103', signal, undefined, { shadow, resource: 'other-folder', onWait: nextWait.resolve });
  const nextDone = nextCheck.ready.then(async release => {
    nextWait.reject(new Error('The new check started ahead of Try it'));
    await release();
  });
  void nextDone.catch(nextWait.reject);
  const started = await waiting.ready;
  assert.equal(await nextWait.promise, 'Waiting for Try it to start for trial-0101');
  tryStart();
  await started();
  await nextDone;
});

test('two checks on an idle heavy lane take turns when neither fits the core budget', async t => {
  const { store } = await fixture(t);
  liveScheduler(store, async () => ({ cores: 0.5, memory: 16 }));
  setHeavyLaneStallMs(50);
  t.after(() => setHeavyLaneStallMs());
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(3000)]);
  const options = { shadow: { store, project: 'trial', kind: 'test' as const }, resource: 'build-folder' };
  const aWaiting = Promise.withResolvers<void>(), bWaiting = Promise.withResolvers<void>();
  let aReason = '', bReason = '';
  const overBudget = 'Needs more of the Mac than is free; it starts anyway after 2 minutes if nothing else is building';
  const a = queueBuild('A', signal, undefined, {
    ...options, label: 'A', async onWait(reason) {
      aReason = reason;
      assert.doesNotMatch(reason, /^Waiting its turn: B is ahead/);
      if (reason === overBudget) {
        aWaiting.resolve();
        await bWaiting.promise;
      }
    },
  });
  let b: typeof a | undefined;
  try {
    await Promise.race([aWaiting.promise, a.ready.then(() => assert.fail('A started before waiting for a core'))]);
    b = queueBuild('B', signal, undefined, {
      ...options, label: 'B', onWait(reason) {
        bReason = reason;
        if (reason.startsWith('Waiting its turn: A is ahead')) bWaiting.resolve();
      },
    });
    await Promise.race([bWaiting.promise, b.ready.then(() => assert.fail('B started before waiting behind A'))]);
    const aDone = await a.ready;
    assert.deepEqual(heavyLane(), { running: ['A'], waiting: ['B'] });
    assert.equal(aReason, overBudget);
    assert.match(bReason, /^Waiting (its turn: A is ahead|for A to release its shared resources)/);
    await aDone();
    const bDone = await b.ready;
    assert.deepEqual(heavyLane(), { running: ['B'], waiting: [] });
    await bDone();
    assert.deepEqual(heavyLane(), { running: [], waiting: [] });
  } finally {
    abort.abort();
    bWaiting.resolve();
    await Promise.allSettled([a.ready.then(done => done()), b?.ready.then(done => done())]);
  }
});

for (const [scenario, name] of [
  ['arrival', 'Jobs sharing a build folder start in arrival order when the holder releases'],
  ['rank', 'A landing check can pass an earlier task check on the same build folder'],
  ['front', 'Moving a job to the front lets it pass an earlier job on the same build folder'],
  ['restart', 'A restart-held check yields its shared build folder to work that can start'],
] as const) test(name, async t => {
  const { store } = await fixture(t);
  const scheduler = liveScheduler(store, async () => ({ cores: 16, memory: 16 }));
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]);
  const options = { shadow: { store, project: 'trial', kind: 'build' as const }, resource: 'build-folder',
    kind: scenario === 'arrival' ? 'try-owner' as const : 'task-check' as const };
  const holder = await acquireBuildSlot('holder', signal, undefined, options);
  t.after(holder);
  const gate = Promise.withResolvers<void>(), atGate = Promise.withResolvers<void>();
  const aWaiting = Promise.withResolvers<void>(), bWaiting = Promise.withResolvers<void>(), bInTurn = Promise.withResolvers<string>();
  let armed = false;
  const a = queueBuild('A', signal, undefined, {
    ...options, label: 'A', checkScope: scenario === 'restart' ? 'build-folder restart' : undefined,
    onWait: () => aWaiting.resolve(), refreshTests: async () => {
      if (armed) { atGate.resolve(); await gate.promise; }
      return undefined;
    },
  });
  const aEarly = a.ready.then(() => assert.fail('A started before the holder released'));
  await Promise.race([aWaiting.promise, aEarly]);
  const b = queueBuild('B', signal, undefined, {
    ...options, label: 'B trial-0002',
    ...(scenario === 'rank' && { kind: 'landing-check' as const, shadow: { ...options.shadow, rank: 1 as const } }),
    onWait: reason => {
      if (reason.includes('release its shared resources')) bWaiting.resolve();
      if (reason.startsWith('Waiting its turn: A')) bInTurn.resolve(reason);
    },
  });
  try {
    const bEarly = b.ready.then(() => assert.fail('B started before A'));
    await Promise.race([bWaiting.promise, bEarly]);
    armed = true;
    await Promise.race([atGate.promise, aEarly, bEarly]);
    if (scenario === 'front') assert.equal(scheduler.moveToFront('trial-0002'), true);
    if (scenario === 'restart') checkAdmission.set('build-folder restart', () => true);
    await holder();
    if (scenario !== 'arrival') {
      await Promise.race([b.ready, bInTurn.promise.then(reason => assert.fail(reason))]);
      assert.deepEqual(heavyLane(), { running: ['B trial-0002'], waiting: ['A'] });
      return;
    }
    assert.match(await Promise.race([bInTurn.promise, bEarly]), /Waiting its turn: A/);
    gate.resolve();
    const done = await a.ready;
    assert.deepEqual(heavyLane(), { running: ['A'], waiting: ['B trial-0002'] });
    await done();
    await b.ready;
    assert.deepEqual(heavyLane(), { running: ['B trial-0002'], waiting: [] });
  } finally {
    abort.abort();
    gate.resolve();
    await Promise.allSettled([a.ready.then(done => done()), b.ready.then(done => done())]);
    if (scenario === 'restart') checkAdmission.delete('build-folder restart');
  }
});

test('a pending restart holds new checks while the running check finishes', async t => {
  const { store } = await fixture(t);
  const scope = 'draining test board', signal = AbortSignal.timeout(5000);
  liveScheduler(store, async () => ({ cores: 4, memory: 16 }));
  const before = Date.now();
  const first = await acquireBuildSlot('running', signal, undefined, { shadow: { store, project: 'example', kind: 'test' }, checkScope: scope, project: 'example' });
  t.after(first);
  checkAdmission.set(scope, () => true);
  t.after(() => { checkAdmission.delete(scope); });
  const paused = Promise.withResolvers<void>();
  const second = queueBuild('waiting', signal, undefined, {
    shadow: { store, project: 'example', kind: 'test' }, checkScope: scope, onWait: reason => { if (reason.includes('restart')) paused.resolve(); },
  });
  void second.ready.catch(paused.reject);
  const [check] = runningChecks(scope);
  assert.equal(check?.token, first.token);
  assert.equal(check.project, 'example');
  assert.ok(check.started >= before && check.started <= Date.now());
  await first();
  await paused.promise;
  assert.deepEqual(runningChecks(scope), []);
  checkAdmission.delete(scope);
  await (await second.ready)();
});

for (const crash of [false, true]) test(`check order survives a ${crash ? 'crash' : 'graceful restart'}`, async t => {
  const { store } = await fixture(t);
  liveScheduler(store, async () => ({ cores: 1, memory: 16 }));
  const scope = 'recovery test board', stopping = new AbortController();
  const signal = AbortSignal.timeout(5000);
  const initialSignal = AbortSignal.any([signal, stopping.signal]);
  const opts = { shadow: { store, project: 'trial', kind: 'test' as const }, checkScope: scope, recovery: 'same task epoch', preserveOnAbort: () => !crash };
  const running = await acquireBuildSlot('interrupted', initialSignal, undefined, opts);
  t.after(running);
  async function enqueue(id: string, abort: AbortSignal) {
    const waiting = Promise.withResolvers<string>();
    const slot = queueBuild(id, abort, undefined, { ...opts, onWait: waiting.resolve });
    void slot.ready.catch(waiting.reject);
    await waiting.promise;
    return slot;
  }
  const first = await enqueue('first waiter', initialSignal);
  const second = await enqueue('second waiter', initialSignal);

  // Simulate the persisted queue immediately after a hard exit, without
  // spawning a server. The old queue owner can no longer be signalled.
  const file = join(process.env.FOREMAN_BUILD_LOCK_DIR!, 'state.json');
  const beforeCrash = crash ? JSON.parse(await readFile(file, 'utf8')) : undefined;
  stopping.abort();
  await Promise.allSettled([first.ready, second.ready]);
  await running();
  if (beforeCrash) {
    for (const job of [...beforeCrash.holders, ...beforeCrash.pending]) job.owner = 2147483647;
    await writeFile(file, JSON.stringify(beforeCrash));
  }

  // Recovery can encounter tasks in the opposite order to the old queue.
  const last = await enqueue('second waiter', signal);
  const middle = await enqueue('first waiter', signal);
  const head = queueBuild('interrupted', signal, undefined, opts);
  for (const [slot, id] of [[head, 'interrupted'], [middle, 'first waiter'], [last, 'second waiter']] as const) {
    const release = await slot.ready;
    assert.deepEqual(heavyLane().running, ['a build for ' + id]);
    await release();
  }
  assert.deepEqual(heavyLane(), { running: [], waiting: [] });
});

test('a failed check under CPU pressure gets one retry after pressure clears', async t => {
  const readings = [95, 0, 0];
  setMachineReader(() => ({ ...idle, cpuPercent: readings.shift() ?? 0 }));
  t.after(() => setMachineReader());
  const attempts: boolean[] = [];
  const result = await retryBusyCheck(retry => observeCheck(async () => {
    attempts.push(retry);
    return { exit: retry ? 0 : 1, output: retry ? 'passed' : 'timed out' };
  }), AbortSignal.timeout(1000));
  assert.deepEqual(attempts, [false, true]);
  assert.equal(result.exit, 0);
  assert.deepEqual(result.load_related, { retried: true, passed: true });
  assert.equal(readings.length, 0);
});

test('CPU use that rises during a failed check does not trigger a pressure wait or retry', async t => {
  let cpuPercent = 0;
  setMachineReader(() => ({ ...idle, cpuPercent }));
  t.after(() => setMachineReader());
  const attempts: boolean[] = [];
  const result = await retryBusyCheck(retry => observeCheck(async () => {
    attempts.push(retry);
    cpuPercent = retry ? 0 : 95;
    return { exit: 1, output: 'check failed' };
  }), AbortSignal.timeout(1000), () => assert.fail('Unexpected pressure wait'));
  assert.deepEqual(attempts, [false]);
  assert.deepEqual(result, { exit: 1, output: 'check failed', busy: false, load_related: undefined });
});

test('a check waiting for its own project does not hold back a setup that uses something else', async t => {
  const { store } = await fixture(t);
  liveScheduler(store, async () => ({ cores: 4, memory: 16 }));
  const signal = AbortSignal.timeout(5000);
  const shadow = { store, project: 'p', kind: 'test' as const };
  const running = await acquireBuildSlot('check-a', signal, undefined, { label: 'check a', kind: 'task-check', project: 'p', resource: 'tests:p', shadow });
  t.after(running);
  const waited = Promise.withResolvers<string>();
  const second = queueBuild('check-b', signal, undefined, { label: 'check b', kind: 'task-check', project: 'p', resource: 'tests:p', shadow, onWait: waited.resolve });
  await waited.promise;
  const setup = await acquireBuildSlot('setup', signal, undefined, { label: 'setup', kind: 'prepare', project: 'p', resource: 'prepare:p', shadow: { store, project: 'p', kind: 'prepare' } });
  assert.deepEqual(heavyLane().running, ['check a', 'setup']);
  await setup();
  await running();
  const next = await second.ready; t.after(next);
  assert.deepEqual(heavyLane().running, ['check b']);
});

test('parallel Node checks can share configured capacity while isolated suites keep their scope', async t => {
  const { store } = await fixture(t);
  liveScheduler(store, async () => ({ cores: 16, memory: 16 }));
  const signal = AbortSignal.timeout(30000);
  const suite = (scope: string, isolated = false) => ({ shadow: { store, project: scope, kind: 'test' as const }, tests: { scope, cores: 4, isolated, budget: 7 } });
  const first = await acquireBuildSlot('first', signal, undefined, suite('project'));
  t.after(first);
  const second = await acquireBuildSlot('second', signal, undefined, suite('project'));
  t.after(second);
  assert.deepEqual(heavyLane().running, ['a build for first', 'a build for second']);
  await second();
  let undo = false;
  const isolatedWait = Promise.withResolvers<string>();
  const isolated = queueBuild('isolated', signal, undefined, {
    ...suite('project', true), onWait: isolatedWait.resolve, refreshTests: async () => {
      if (!undo) return;
      undo = false;
      return { tests: suite('project').tests };
    },
  });
  void isolated.ready.catch(isolatedWait.reject);
  assert.equal(await isolatedWait.promise, 'Waiting for a build for first to release its shared resources.');
  assert.deepEqual(heavyLane(), { running: ['a build for first'], waiting: ['a build for isolated'] });
  undo = true;
  const replanned = await isolated.ready;
  t.after(replanned);
  assert.deepEqual(heavyLane().running, ['a build for first', 'a build for isolated']);
});
