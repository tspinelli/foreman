import './process-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { acquireBuildSlot, checkAdmission, runningChecks, enterSerialTestPhase, heavyLane, queueBuild, reserveTryStart } from '../src/worker/build-queue.ts';
import { observeCheck, overloaded, retryBusyCheck, setMachineReader, type Reading } from '../src/worker/machine.ts';

const idle: Reading = { cores: 4, memory: 16 * 1024 ** 3, load: [0, 0, 0] };
test('full swap alone does not count as a busy Mac; low free memory under pressure does', () => {
  const quiet = { ...idle, cores: 10, load: [7.6, 8, 24] };
  assert.equal(overloaded({ ...quiet, swapUsed: 10.6e9, swapTotal: 11.3e9, pressure: 'normal', freePercent: 58 }), false);
  assert.equal(overloaded({ ...quiet, swapUsed: 10.6e9, swapTotal: 11.3e9, pressure: 'warn', freePercent: 58 }), false);
  assert.equal(overloaded({ ...quiet, pressure: 'warn', freePercent: 12 }), true);
  assert.equal(overloaded({ ...quiet, pressure: 'critical', freePercent: 40 }), true);
});

test('a second heavy job waits for the first to release the default slot', async t => {
  setMachineReader(() => idle); t.after(() => setMachineReader());
  const signal = AbortSignal.timeout(5000);
  const first = await acquireBuildSlot('first', signal, undefined, { label: 'first build' }); t.after(first);
  const blocked = Promise.withResolvers<string>();
  const second = queueBuild('second', signal, undefined, { label: 'second build', onWait: blocked.resolve });
  assert.match(await blocked.promise, /first build is running/);
  assert.deepEqual(heavyLane(), { running: ['first build'], waiting: ['second build'] });
  first();
  const release = await second.ready;
  assert.deepEqual(heavyLane(), { running: ['second build'], waiting: [] });
  await release();
  assert.deepEqual(heavyLane(), { running: [], waiting: [] });
});

test('capacity two allows two holders and an exclusive release waits for both', async t => {
  setMachineReader(() => idle); t.after(() => setMachineReader());
  const signal = AbortSignal.timeout(5000);
  const first = await acquireBuildSlot('first', signal, undefined, { label: 'first', capacity: 2 });
  const second = await acquireBuildSlot('second', signal, undefined, { label: 'second', capacity: 2 });
  t.after(first); t.after(second);
  assert.notEqual(first.token, second.token);
  assert.deepEqual(heavyLane().running, ['first', 'second']);

  const checkWait = Promise.withResolvers<string>();
  const check = queueBuild('check', signal, undefined, { label: 'check', capacity: 2, onWait: checkWait.resolve });
  await checkWait.promise;
  const shipWait = Promise.withResolvers<string>();
  const shipping = queueBuild('release', signal, undefined, { label: 'release', kind: 'release', capacity: 2, onWait: shipWait.resolve });
  await shipWait.promise;
  await first();
  assert.deepEqual(heavyLane(), { running: ['second'], waiting: ['release', 'check'] });
  second();
  const finishRelease = await shipping.ready; t.after(finishRelease);
  assert.deepEqual(heavyLane(), { running: ['release'], waiting: ['check'] });
  finishRelease();
  const finishCheck = await check.ready;
  assert.deepEqual(heavyLane(), { running: ['check'], waiting: [] });
  await finishCheck();
  assert.deepEqual(heavyLane(), { running: [], waiting: [] });
});

test('an owner Try it jumps queued checks, which keep their arrival order', async t => {
  setMachineReader(() => idle); t.after(() => setMachineReader());
  const signal = AbortSignal.timeout(5000);
  const release = await acquireBuildSlot('building', signal); t.after(release);
  async function enqueue(id: string, kind: 'task-check' | 'try-owner') {
    const blocked = Promise.withResolvers<string>();
    const slot = queueBuild(id, signal, undefined, { label: id, kind, onWait: blocked.resolve });
    assert.match(await blocked.promise, kind === 'try-owner' ? /Starting after the check for building finishes/ : /Waiting for Try it to start/);
    return slot;
  }
  const started = reserveTryStart('owner build'); t.after(started);
  const a = await enqueue('check A', 'task-check'), b = await enqueue('check B', 'task-check');
  const owner = await enqueue('owner build', 'try-owner');
  assert.deepEqual(heavyLane().waiting, ['owner build', 'check A', 'check B']);
  await release();
  const ownerDone = await owner.ready;
  t.after(ownerDone);
  assert.deepEqual(heavyLane().running, ['owner build']);
  await ownerDone();
  started();
  for (const [slot, label] of [[a, 'check A'], [b, 'check B']] as const) {
    const done = await slot.ready;
    assert.deepEqual(heavyLane().running, [label]);
    await done();
  }
  assert.deepEqual(heavyLane(), { running: [], waiting: [] });
});

test('a pending restart holds new checks while the running check finishes', async t => {
  const scope = 'draining test board', signal = AbortSignal.timeout(5000);
  setMachineReader(() => idle); t.after(() => setMachineReader());
  const before = Date.now();
  const first = await acquireBuildSlot('running', signal, undefined, { checkScope: scope, project: 'example' });
  t.after(first);
  checkAdmission.set(scope, () => true);
  t.after(() => { checkAdmission.delete(scope); });
  const paused = Promise.withResolvers<void>();
  const second = queueBuild('waiting', signal, undefined, {
    checkScope: scope, onWait: reason => { if (reason.includes('restart')) paused.resolve(); },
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
  setMachineReader(() => idle); t.after(() => setMachineReader());
  const scope = 'recovery test board', stopping = new AbortController();
  const signal = AbortSignal.timeout(5000);
  const initialSignal = AbortSignal.any([signal, stopping.signal]);
  const opts = { checkScope: scope, recovery: 'same task epoch', preserveOnAbort: () => !crash };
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

  // Recovery can encounter tasks in the opposite order to the old lane.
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

test('a heavy job reports current CPU pressure and starts when CPU drops despite high load', async t => {
  let cpuPercent = 95;
  setMachineReader(() => ({ ...idle, cpuPercent, load: [60, 0, 0], recentHighLoad: true })); t.after(() => setMachineReader());
  const busy = Promise.withResolvers<string>();
  const slot = queueBuild('compile', AbortSignal.timeout(5000), undefined, { label: 'compile', pollMs: 10, onWait: busy.resolve });
  assert.equal(await busy.promise, 'The Mac is busy (CPU 95% in use); starting when it calms down');
  assert.deepEqual(heavyLane(), { running: [], waiting: ['compile'] });
  cpuPercent = 10;
  const release = await slot.ready;
  assert.deepEqual(heavyLane().running, ['compile']);
  await release();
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
  setMachineReader(() => idle); t.after(() => setMachineReader());
  const signal = AbortSignal.timeout(5000);
  const running = await acquireBuildSlot('check-a', signal, undefined, { label: 'check a', kind: 'task-check', project: 'p', resource: 'tests:p', capacity: 2 });
  t.after(running);
  const waited = Promise.withResolvers<string>();
  const second = queueBuild('check-b', signal, undefined, { label: 'check b', kind: 'task-check', project: 'p', resource: 'tests:p', capacity: 2, onWait: waited.resolve });
  await waited.promise;
  const setup = await acquireBuildSlot('setup', signal, undefined, { label: 'setup', kind: 'prepare', project: 'p', resource: 'prepare:p', capacity: 2 });
  assert.deepEqual(heavyLane().running, ['check a', 'setup']);
  await setup();
  await running();
  const next = await second.ready; t.after(next);
  assert.deepEqual(heavyLane().running, ['check b']);
});

test('a serial test tail frees cores for an independent test check', async t => {
  setMachineReader(() => idle); t.after(() => setMachineReader());
  const signal = AbortSignal.timeout(30000);
  const suite = (scope: string, cores: number, isolated = false) => ({ tests: { scope, cores, isolated, budget: 7 } });
  const first = await acquireBuildSlot('first', signal, undefined, suite('first', 5, true));
  t.after(first);
  const second = queueBuild('second', signal, undefined, suite('second', 6));
  assert.equal(await second.waiting, 'first');
  await enterSerialTestPhase(first);
  const releaseSecond = await second.ready; t.after(releaseSecond);
  assert.equal(heavyLane().running.length, 2);
  await releaseSecond();
  const sameProject = queueBuild('same-project', signal, undefined, suite('first', 1));
  assert.equal(await sameProject.waiting, 'first');
  await first();
  await (await sameProject.ready)();
});

test('parallel Node checks can share configured capacity while isolated suites keep their scope', async t => {
  setMachineReader(() => idle); t.after(() => setMachineReader());
  const signal = AbortSignal.timeout(30000);
  const suite = (scope: string, isolated = false) => ({ capacity: 2, tests: { scope, cores: 4, isolated, budget: 7 } });
  const first = await acquireBuildSlot('first', signal, undefined, suite('project'));
  t.after(first);
  const second = await acquireBuildSlot('second', signal, undefined, suite('project'));
  t.after(second);
  assert.deepEqual(heavyLane().running, ['a build for first', 'a build for second']);
  await second();
  let undo = false;
  const isolatedWait = Promise.withResolvers();
  const isolated = queueBuild('isolated', signal, undefined, {
    ...suite('project', true), onWait: () => isolatedWait.resolve(undefined), refreshTests: async () => {
      if (!undo) return;
      undo = false;
      return { tests: suite('project').tests };
    },
  });
  assert.equal(isolated.waitingFor, 'first');
  await isolatedWait.promise;
  undo = true;
  const replanned = await isolated.ready;
  t.after(replanned);
  assert.deepEqual(heavyLane().running, ['a build for first', 'a build for isolated']);
});
