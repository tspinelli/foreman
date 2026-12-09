import assert from 'node:assert/strict';
import { mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Task } from '../src/core/types.ts';
import { heavyLane } from '../src/worker/build-queue.ts';
import type { Context } from '../src/worker/index.ts';
import { launchCommand, launchEnabled, launchGates, pruneApps, reserveApp, runLaunchGate } from '../src/worker/launch-gate.ts';
import { launchSlot, logShowArgs, startupShutdown, type SimulatorRunner } from '../src/worker/launch-simulator.ts';
import { fixture } from './context-fixture.ts';

async function setup(t: TestContext) {
  const { root, repo, store, git } = await fixture(t);
  const project = await store.saveProject({ release_launch_command: 'xcodebuild -sdk iphonesimulator -configuration ReleaseLocal build' }, 'trial');
  const task = { id: 'trial-0001', worktree: repo } as Task;
  const ctx = { id: task.id, controller: new AbortController() } as Context;
  const log = join(root, 'gate.log');
  const calls: [string, string | number][] = [];
  const record = (step: string, value: string | number) => {
    assert.ok(heavyLane().running.some(label => label.startsWith('the release launch check')));
    calls.push([step, value]);
  };
  let builds = 0, pid = 100;
  const simulator: SimulatorRunner = {
    create: async name => { record('create', name); return 'owned'; },
    exists: async id => { record('exists', id); return ['same-name', 'owned'].includes(id); },
    shutdown: async id => { record('shutdown', id); },
    erase: async id => { record('erase', id); },
    boot: async id => { record('boot', id); },
    install: async (id, app) => { record('install', id); assert.equal(await readFile(join(app, 'app'), 'utf8'), 'built'); },
    bundleId: async app => { record('bundleId', app); return 'com.example.fake'; },
    launch: async id => { record('launch', id); return ++pid; },
    alive: async (_id, pid) => { record('alive', pid); return true; },
    crashReport: async (_bundle, pid) => { record('crashReport', pid); return undefined; },
    logTail: async (id, _pids, _since, count) => { record('logTail', id); assert.equal(count, 80); return 'last log lines'; },
  };
  const selection = await launchCommand(store, project);
  assert.ok(selection.command);
  const { derivedData } = selection;
  const host: Parameters<typeof runLaunchGate>[0] = {
    store, simulator,
    shell: async (_ctx, _command, cwd, _log, _origin, _clear, gateBuild, _tests, _isolate, _testsGate, afterBuild) => {
      assert.equal(gateBuild, false);
      builds++;
      const app = join(derivedData, 'Build/Products/ReleaseLocal-iphonesimulator/Fake.app');
      await mkdir(app, { recursive: true });
      await writeFile(join(app, 'app'), 'built');
      await afterBuild!(cwd, git('rev-parse', 'HEAD^{tree}'));
      return { exit: 0, output: '', releaseInterrupted: false };
    },
  };
  const run = () => runLaunchGate(host, ctx, project, task, repo, log, selection, 10);
  return { repo, store, project, task, ctx, simulator, host, calls, log, run, builds: () => builds };
}

test('launch stays alive on the created simulator, finds ReleaseLocal, then reuses the passing tree', async t => {
  const f = await setup(t);
  const start = Date.now();
  const result = await f.run();
  assert.equal(result.status, 'passed', result.detail);
  assert.ok(Date.now() - start >= 10);
  assert.deepEqual(f.calls.filter(([step]) => ['create', 'shutdown', 'erase', 'boot', 'install', 'launch'].includes(step)), [
    ['create', 'Foreman launch check'], ['shutdown', 'owned'], ['erase', 'owned'], ['boot', 'owned'], ['install', 'owned'], ['launch', 'owned'], ['shutdown', 'owned'],
  ]);
  const count = f.calls.length;
  assert.match((await f.run()).detail, /already launched; reused/);
  assert.equal(f.calls.length, count);
  assert.equal(f.builds(), 1);
});

test('changing the release command rebuilds and watches the same tree again', async t => {
  const f = await setup(t);
  assert.equal((await f.run()).status, 'passed');
  const project = { ...f.project, release_launch_command: `${f.project.release_launch_command} -quiet` };
  const selection = await launchCommand(f.store, project);
  const result = await runLaunchGate(f.host, f.ctx, project, f.task, f.repo, f.log, selection, 10);
  assert.equal(result.status, 'passed', result.detail);
  assert.doesNotMatch(result.detail, /reused/);
  assert.equal(f.builds(), 2);
});

test('a matching crash includes its reason and the last 80 log lines, and the next run reuses the saved app', async t => {
  const f = await setup(t);
  f.simulator.crashReport = async (bundle, pid, since) => {
    assert.equal(bundle, 'com.example.fake');
    assert.equal(pid, 101);
    assert.ok(since <= Date.now());
    return 'SIGABRT';
  };
  const result = await f.run();
  assert.equal(result.status, 'failed');
  assert.match(result.detail, /crashed within 20 seconds: SIGABRT/);
  assert.match(result.failure, /SIGABRT[\s\S]*last log lines/);
  assert.match(await readFile(f.log, 'utf8'), /SIGABRT[\s\S]*last log lines/);
  f.simulator.crashReport = async () => undefined;
  assert.equal((await f.run()).status, 'passed');
  assert.equal(f.builds(), 1);
});

test('a late crash from the first launch fails a live relaunch and gets logs for both processes', async t => {
  const f = await setup(t);
  let relaunched = false, firstSince: number | undefined;
  f.simulator.alive = async (_id, pid) => {
    relaunched = pid === 102;
    return relaunched;
  };
  f.simulator.crashReport = async (_bundle, pid, since) => {
    if (pid !== 101) return;
    firstSince ??= since;
    assert.equal(since, firstSince);
    if (relaunched) return 'SIGSEGV';
  };
  const logCalls: unknown[][] = [];
  f.simulator.logTail = async (...args) => { logCalls.push(args.slice(0, 4)); return 'app logs'; };
  const result = await f.run();
  assert.equal(result.status, 'failed', result.detail);
  assert.match(result.detail, /crashed within 20 seconds: SIGSEGV/);
  assert.deepEqual(logCalls, [['owned', [101, 102], firstSince, 80]]);
  const args = logShowArgs('00000000-0000-0000-0000-000000000001', [101, 102], firstSince!);
  assert.deepEqual(args.slice(-2), ['--predicate', 'processIdentifier == 101 OR processIdentifier == 102']);
});

test('a saved app removed while waiting for the simulator slot is rebuilt', { timeout: 10_000 }, async t => {
  const f = await setup(t);
  t.signal.addEventListener('abort', () => f.ctx.controller.abort(), { once: true });
  const release = await launchSlot(f.store, f.ctx.controller.signal, 'another launch', null);
  const { promise: waiting, resolve: queued } = Promise.withResolvers<void>();
  t.mock.method(f.store, 'activity', async () => queued());
  const run = f.run();
  try {
    await Promise.race([waiting, run.then(result => assert.fail(result.detail))]);
    assert.equal(f.builds(), 1);
    await rm(await f.store.path('cache', 'launch-check', f.project.id, 'apps'), { recursive: true });
  } finally { await release(); }
  const result = await run;
  assert.equal(result.status, 'passed', result.detail);
  assert.equal(f.builds(), 2);
});

test('a saved app stays protected until both launches release their reservations', async t => {
  const { store, project } = await setup(t);
  const apps = await store.path('cache', 'launch-check', project.id, 'apps');
  const tree = 'a'.repeat(40), folder = join(apps, `${tree}-123456789abc`);
  for (const [index, name] of [folder, ...Array.from({ length: 7 }, (_, i) => join(apps, `${i}${tree.slice(1)}`))].entries()) {
    await mkdir(name, { recursive: true });
    const record = join(name, 'built.json');
    await writeFile(record, '{}');
    await utimes(record, index + 1, index + 1);
  }
  const first = reserveApp(folder), second = reserveApp(folder);
  first();
  try {
    await pruneApps(apps);
    assert.equal(await readFile(join(folder, 'built.json'), 'utf8'), '{}');
  } finally { second(); }
  await pruneApps(apps);
  await assert.rejects(readFile(join(folder, 'built.json')), { code: 'ENOENT' });
});

test('crash diagnostics redact credentials in the check result and its log', async t => {
  const f = await setup(t);
  const diagnostics = 'token=abc123 Bearer xyz789 https://u:p@host/path?secret=example';
  f.simulator.crashReport = async () => `SIGABRT ${diagnostics}`;
  f.simulator.logTail = async () => `app log ${diagnostics}`;
  const result = await f.run();
  assert.equal(result.status, 'failed', result.detail);
  assert.match(result.detail, /SIGABRT/);
  assert.match(result.failure, /app log/);
  for (const text of [result.detail, result.failure, await readFile(f.log, 'utf8')]) {
    assert.doesNotMatch(text, /abc123|xyz789|u:p@|secret=example/);
    assert.match(text, /\[redacted\]/);
  }
});

test('a confirmed crash survives log collection and simulator shutdown errors', async t => {
  const f = await setup(t);
  f.simulator.crashReport = async () => 'SIGABRT';
  const { logTail, shutdown } = f.simulator;
  for (const step of ['logTail', 'shutdown'] as const) {
    f.simulator.logTail = step === 'logTail' ? async () => { throw new Error('log show timed out'); } : logTail;
    f.simulator.shutdown = async (id, signal) => {
      await shutdown(id, signal);
      if (step === 'shutdown' && !signal) throw new Error('shutdown failed');
    };
    const result = await f.run();
    assert.equal(result.status, 'failed', result.detail);
    assert.match(result.detail, /crashed within 20 seconds: SIGABRT/);
    const diagnostics = step === 'logTail' ? /Log lines unavailable: log show timed out/ : /Last simulator log lines:\nlast log lines/;
    assert.match(result.failure!, diagnostics);
    assert.match(await readFile(f.log, 'utf8'), diagnostics);
  }
});

for (const survives of [true, false]) test(`an app without a crash report gets one relaunch (${survives ? 'passes' : 'fails'})`, async t => {
  const f = await setup(t);
  f.simulator.alive = async (_id, pid) => survives && pid === 102;
  assert.equal((await f.run()).status, survives ? 'passed' : 'failed');
  assert.equal(f.calls.filter(([step]) => step === 'launch').length, 2);
});

for (const [step, reason] of [['boot', 'boot error'], ['install', 'install error'], ['launch', 'launch error'], ['exists', 'simctl error'], ['alive', 'timed out']] as const) {
  test(`${reason} skips the check`, async t => {
    const f = await setup(t);
    if (step === 'exists') {
      const record = await f.store.path('cache', 'launch-check', 'simulator.json');
      await mkdir(dirname(record), { recursive: true });
      await writeFile(record, JSON.stringify({ id: 'owned' }));
    }
    f.simulator[step] = async () => { throw new Error(reason); };
    const result = await f.run();
    assert.equal(result.status, 'skipped');
    assert.equal(result.detail, `Foreman's check could not run: ${reason}`);
  });
}

test('startup shuts down only the recorded simulator, while the launch check waits for it', async t => {
  const f = await setup(t);
  const record = await f.store.path('cache', 'launch-check', 'simulator.json');
  await mkdir(dirname(record), { recursive: true });
  await writeFile(record, JSON.stringify({ id: 'owned' }));
  const shutdown = f.simulator.shutdown;
  const { promise: started, resolve: start } = Promise.withResolvers<void>();
  const { promise: hold, resolve: resume } = Promise.withResolvers<void>();
  f.simulator.shutdown = async id => { await shutdown(id); start(); await hold; };
  const cleanup = startupShutdown(f.store, f.simulator);
  await Promise.race([started, cleanup.then(() => { throw new Error('Startup returned without shutting down the recorded simulator.'); })]);
  const run = f.run();
  try {
    assert.deepEqual(f.calls, [['shutdown', 'owned']]);
    assert.equal(f.builds(), 0);
  } finally { resume(); }
  await cleanup;
  assert.equal((await run).status, 'passed');
  assert.equal(f.calls.some(([, value]) => value === 'same-name'), false);
  assert.equal(f.calls.some(([step]) => step === 'create'), false);
});

test('app source in the fast lane gets the gate, a missing command skips it, and web projects have no gate', async t => {
  const f = await setup(t);
  const web = { ...f.project, release_launch_command: undefined };
  const app = { ...web, release_launch_check: true, try: [{ name: 'iPhone simulator', full: 'expo run:ios --device {device}' }] };
  const task = { ...f.task, lane: 'fast' } as Task;
  assert.deepEqual(await launchGates({ ...web, release_launch_check: true }, task, ['app.js']), []);
  for (const release_launch_check of [undefined, false]) {
    const disabled = { ...app, release_launch_check };
    assert.equal(launchEnabled(disabled), false);
    assert.deepEqual(await launchGates(disabled, task, ['app.js']), []);
  }
  assert.equal(launchEnabled(app), true);
  assert.equal(f.builds(), 0);
  assert.deepEqual(await launchGates(app, task, ['app.test.js']), []);
  assert.equal((await launchGates(app, task, ['app.js']))[0]?.key, 'launch');
  const selection = await launchCommand(f.store, app);
  assert.match(selection.reason ?? '', /^Not set up: .*Project settings, under Release build launch check/);
  assert.equal(f.calls.length, 0);
});

test('a machine build error skips while a project compile error fails', async t => {
  const f = await setup(t);
  const selection = await launchCommand(f.store, f.project);
  for (const [output, status] of [['No space left on device', 'skipped'], ['App.swift:1:2: error: invalid syntax', 'failed']]) {
    f.host.shell = async () => ({ exit: 1, output, releaseInterrupted: false });
    const result = await runLaunchGate(f.host, f.ctx, f.project, f.task, f.repo, f.log, selection, 10);
    assert.equal(result.status, status, result.detail);
  }
  assert.equal(f.calls.length, 0);
});
