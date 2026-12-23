import { acceptNotice, taskNotices } from '../src/core/task-notices.ts';
import { CandidateCrash } from '../src/server/smoke.ts';
import { NodeRuntimeRemoved } from '../src/core/node-runtime.ts';
import { addSampleProject } from './server-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ForemanStore } from '../src/core/index.ts';
import { createServer } from '../src/server/app.ts';
import { Worker } from '../src/worker/index.ts';
import { TryManager } from '../src/worker/try.ts';
import { problems } from '../src/worker/environment.ts';
import { SelfUpdate } from '../src/server/self-update.ts';
import { macBusy, smokeTimeoutUnderLoad } from '../src/server/smoke-gate.ts';
import { smokeTest } from '../src/server/smoke.ts';
import { checkAdmission, queueBuild, runningChecks } from '../src/worker/build-queue.ts';
import { setMachineReader } from '../src/worker/machine.ts';

const run = promisify(execFile);
async function fixture(t: test.TestContext, enabled = true) {
  const dir = await mkdtemp(join(tmpdir(), 'foreman-update-'));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.test', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.test' };
  const git = async (cwd: string, ...args: string[]) => (await run('git', args, { cwd, env })).stdout.trim();
  await git(dir, 'init', '--bare', 'remote');
  await git(dir, 'clone', join(dir, 'remote'), 'source');
  const source = join(dir, 'source'), root = join(dir, 'live');
  await git(source, 'switch', '-c', 'main');
  await writeFile(join(source, 'README'), 'initial');
  await git(source, 'add', '.'); await git(source, 'commit', '-m', 'initial'); await git(source, 'push', 'origin', 'main');
  await git(dir, 'clone', '-b', 'main', join(dir, 'remote'), 'live');
  const store = await ForemanStore.open(join(dir, 'data'), { watch: false });
  await addSampleProject(store, root);
  await store.writeProject({ ...await store.getProject('ibird-react'), repo: root, base: 'main' });
  let exits = 0, idle = true, releasing = false, busyMac = false;
  const updater = new SelfUpdate(store, { root, smoke: async () => {}, machineBusy: async () => busyMac, ...(enabled ? { enabled: true } : {}), idle: async urgent => urgent || idle, launchd: async () => true, releasing: () => releasing, exit: () => { exits++; } });
  t.after(async () => { updater.stop(); store.close(); await rm(dir, { recursive: true, force: true }); });
  const change = async (file: string, message = 'update') => { await mkdir(join(source, file, '..'), { recursive: true }); await writeFile(join(source, file), 'new'); await git(source, 'add', '.'); await git(source, 'commit', '-m', message); await git(source, 'push', 'origin', 'main'); return git(source, 'rev-parse', 'HEAD'); };
  return { source, root, store, updater, git, change, exits: () => exits, busy: () => { idle = false; }, free: () => { idle = true; }, release: () => { releasing = true; }, finishRelease: () => { releasing = false; }, macBusy: (value: boolean) => { busyMac = value; } };
}
test('scenario: clean server update fast-forwards and requests one restart after the landing window', async t => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() }); await f.change('src/server/example.ts'); await f.updater.check('landed');
  assert.equal(await f.git(f.root, 'rev-parse', 'HEAD'), await f.git(f.root, 'rev-parse', 'FETCH_HEAD'));
  assert.equal(f.exits(), 0);
  t.mock.timers.tick(60000);
  await f.updater.maybeRestart();
  assert.equal(f.exits(), 1); await f.updater.maybeRestart(); assert.equal(f.exits(), 1);
});
test('an idle landing suite waits for the restart while Foreman checks the landed server change', async t => {
  const f = await fixture(t);
  const scope = f.store.root;
  checkAdmission.set(scope, () => f.updater.holdsChecks());
  t.after(() => { checkAdmission.delete(scope); });
  f.updater.options.restartWork = () => runningChecks(scope);
  const first = Promise.withResolvers<string>();
  let suite: ReturnType<typeof queueBuild>;
  f.updater.options.smoke = async () => {
    suite = queueBuild('landing', AbortSignal.timeout(10000), undefined, {
      shadow: { store: f.store, project: 'ibird-react', kind: 'test' }, kind: 'landing-check', landingTests: true,
      checkScope: scope, onWait: (reason, _, kind) => { if (reason.includes('restart')) first.resolve(String(kind)); },
    });
    void suite.ready.then(release => { t.after(release); first.resolve('started'); }, first.reject);
    await first.promise;
  };
  await f.change('src/server/example.ts');
  await f.updater.check('landed');
  assert.equal(await first.promise, 'restart');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.timers.tick(60000);
  await f.updater.maybeRestart();
  assert.equal(f.exits(), 1);
  checkAdmission.delete(scope);
  await (await suite!.ready)();
});

test('undismissed updates merge task receipts and dismissal starts a fresh notice', async t => {
  const f = await fixture(t);
  const tasks = await Promise.all(['First, rough title', 'Second title', 'Third title'].map(title => f.store.createTask('ibird-react', { title, request: '' })));
  const previous = await f.git(f.root, 'rev-parse', 'HEAD');
  const refs = tasks.map(task => 'Foreman task ' + task.id);
  await f.change('src/ui/first.js', refs.slice(0, 2).join('\n'));
  const first = await f.updater.check('landed');
  const secondCommit = await f.change('src/ui/second.js', refs.slice(1).join('\n'));
  const merged = await f.updater.check('landed');
  assert.equal(merged.message, '3 finished tasks are now running. — refresh the page');
  assert.deepEqual(merged.tasks.map(task => task.id), tasks.map(task => task.id));
  assert.equal(merged.previous, previous);
  assert.equal(merged.since, first.at);
  assert.equal(merged.updates, 2);
  assert.equal((await f.updater.dismiss()).dismissed, true);
  await f.change('src/ui/third.js', refs[2]);
  const fresh = await f.updater.check('landed');
  assert.equal(fresh.updates, 1);
  assert.equal(fresh.previous, secondCommit);
  assert.deepEqual(fresh.tasks, [merged.tasks[2]]);
  assert.ok(!fresh.dismissed);
});
test('UI-only update applies without restart and reports refresh', async t => {
  const f = await fixture(t); await f.change('src/ui/example.js'); await f.updater.check('landed');
  assert.equal(f.updater.view().state, 'applied'); assert.equal(f.updater.view().message, 'The latest changes are now running. — refresh the page'); assert.equal(f.exits(), 0);
});
for (const mode of ['dirty', 'diverged', 'off-base']) test(`${mode} folder is left alone`, async t => {
  const f = await fixture(t); await f.change('src/server/example.ts');
  if (mode === 'dirty') await writeFile(join(f.root, 'local'), 'keep');
  else if (mode === 'off-base') await f.git(f.root, 'switch', '-c', 'owner-work');
  else { await writeFile(join(f.root, 'local'), 'keep'); await f.git(f.root, 'add', '.'); await f.git(f.root, 'commit', '-m', 'local'); }
  const old = await f.git(f.root, 'rev-parse', 'HEAD'); await f.updater.check('owner', true);
  assert.equal(await f.git(f.root, 'rev-parse', 'HEAD'), old); assert.equal(f.updater.view().state, 'blocked');
  assert.match(f.updater.view().message!, mode === 'dirty' ? /uncommitted/ : mode === 'diverged' ? /diverged/ : /Switch back/); assert.equal(f.exits(), 0);
});
test('scenario: moving the checkout releases a pending restart hold on checks', async t => {
  const f = await fixture(t);
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const previous = await f.git(f.root, 'rev-parse', 'HEAD');
  let running = [{ token: 'active', started: now }];
  f.updater.options.restartWork = () => running;
  await f.change('src/server/example.ts');
  await f.updater.check('landed');
  assert.equal(f.updater.holdsChecks(), true);

  await f.git(f.root, 'switch', '-c', 'owner-work', previous);
  await f.updater.check('owner');
  await f.updater.maybeRestart();
  assert.equal(f.updater.holdsChecks(), false);
  assert.match(f.updater.view().message!, /cannot restart from its current checkout/);
  assert.equal(f.exits(), 0);

  await f.git(f.root, 'switch', 'main');
  await f.updater.maybeRestart();
  assert.equal(f.updater.holdsChecks(), true);
  assert.equal(f.exits(), 0);
  running = [];
  await f.updater.restartNow();
  assert.equal(f.exits(), 1);
});
test('scenario: a five-minute fallback interrupts busy work, and a release holds restart indefinitely', async t => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  f.busy(); await f.change('src/server/example.ts'); await f.updater.check('landed');
  assert.equal(f.updater.view().state, 'restart-pending');
  t.mock.timers.tick(299999); await f.updater.maybeRestart();
  assert.equal(f.exits(), 0);
  t.mock.timers.tick(1); await f.updater.maybeRestart();
  assert.equal(f.exits(), 1);

  const g = await fixture(t); g.release(); await g.change('src/server/example.ts'); await g.updater.check('landed');
  assert.equal(g.updater.holdsChecks(), false);
  await assert.rejects(g.updater.restartNow(), /release or make/);
  t.mock.timers.tick(30 * 60000); await g.updater.maybeRestart();
  assert.equal(g.exits(), 0);
  g.finishRelease(); await g.updater.maybeRestart();
  assert.equal(g.exits(), 1);
});
for (const mode of ['fallback', 'requested', 60, 80] as const) test(`scenario: a running check protects restart until ${typeof mode === 'number' ? `it exceeds ${mode} minutes` : `it finishes and the ${mode} restart can proceed`}`, async t => {
  const f = await fixture(t);
  const limit = typeof mode === 'number' ? mode : 0;
  const now = Date.now(), minute = 60000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const project = 'ibird-react';
  if (limit === 80) {
    const past = await f.store.createTask(project, { title: 'Earlier landing checks', request: '' });
    for (const [command, duration, age] of [['recent', 65, minute], ['older', 120, 8 * 24 * 60 * minute]] as const) {
      for (const [type, time] of [['stage-command-start', now - age - duration * minute], ['stage-command-end', now - age]] as const) {
        await f.store.appendEvent(past.id, { t: new Date(time).toISOString(), type, text: 'Recorded a landing check.', data: { command, origin: 'landing-check' } });
      }
    }
  }
  let running = [{ token: 'active', started: now - 10 * minute, project }];
  f.updater.options.restartWork = () => running;
  f.updater.options.restartBusy = () => true;
  f.busy();
  await f.change('src/server/example.ts');
  await f.updater.check('landed');
  if (mode === 'requested' || limit) await f.updater.restartNow();
  t.mock.timers.tick(((limit || 26) - 10) * minute);
  await f.updater.maybeRestart();
  assert.equal(f.exits(), 0);
  assert.equal(f.updater.holdsChecks(), true);
  assert.match(f.updater.view().message!, /waiting for the running/);
  if (limit) {
    t.mock.timers.tick(1);
  } else running = [];
  if (mode === 'fallback') {
    await f.updater.maybeRestart();
    t.mock.timers.tick(5 * minute - 1);
    await f.updater.maybeRestart();
    assert.equal(f.exits(), 0);
    t.mock.timers.tick(1);
  }
  await f.updater.maybeRestart();
  assert.equal(f.exits(), 1);
  if (limit) assert.match(f.updater.view().restart_notice!, new RegExp(`check exceeded its safety limit of ${limit} minutes`));
  else assert.equal(f.updater.view().restart_notice, undefined);
});

test('scenario: Restart now interrupts busy work inside the landing window', async t => {
  const f = await fixture(t);
  f.busy(); await f.change('src/server/example.ts'); await f.updater.check('landed');
  assert.equal(f.exits(), 0);
  await f.updater.restartNow();
  assert.equal(f.exits(), 1);
});
test('scenario: two landings share a restart, and Try it holds it even past the deadline', async t => {
  const f = await fixture(t);
  const queued = await f.store.createTask('ibird-react', { title: 'Still queued', request: '' });
  const checking = await f.store.createTask('ibird-react', { title: 'Between code and checks', request: '' });
  await f.store.updateTask(queued.id, task => ({ ...task, state: 'queued' }));
  await f.store.updateTask(checking.id, task => ({ ...task, state: 'checking' }));
  const worker = new Worker(f.store);
  const trying = new TryManager(f.store);
  let tryRunning = false;
  t.mock.getter(trying, 'alive', () => tryRunning);
  const server = createServer(f.store, { worker, workerEnabled: false, selfUpdate: f.updater, trying });
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  await f.change('src/server/example.ts');
  await f.updater.check('landed');
  assert.match(f.updater.view().message!, /Restarting in about 5 min to pick up 1 landed change/);
  assert.deepEqual(f.updater.view().actions, ['restart', 'go-back']);
  t.mock.timers.tick(45000);
  // A UI-only follow-up must stay behind the pending server update.
  f.updater.options.refreshUi = () => assert.fail('UI refreshed while a server restart was pending');
  await f.change('src/ui/example.js');
  await f.updater.check('landed');
  t.mock.timers.tick(15000);
  await f.updater.maybeRestart();
  assert.match(f.updater.view().message!, /2 landed changes/);
  assert.equal(f.exits(), 0);
  assert.equal(worker.live().paused, false);
  tryRunning = true;
  assert.equal(f.updater.holdsChecks(), false);
  await assert.rejects(f.updater.restartNow(), /Try it/);
  t.mock.timers.tick(4 * 60000);
  await f.updater.maybeRestart();
  assert.equal(f.exits(), 0);
  assert.equal(worker.live().paused, false);
  tryRunning = false;
  await f.updater.maybeRestart();
  await f.updater.maybeRestart();
  assert.equal(f.exits(), 1);
  assert.equal(worker.live().paused, true);
  assert.equal((await f.store.getTask(queued.id)).state, 'queued');
  assert.equal((await f.store.getTask(checking.id)).state, 'checking');
});

test('automatic updates off waits for explicit apply', async t => {
  const f = await fixture(t); await f.store.writeSettings({ ...await f.store.readSettings(), self_update_auto: false });
  await f.change('src/ui/example.js'); const old = await f.git(f.root, 'rev-parse', 'HEAD');
  await f.updater.check('owner'); assert.equal(f.updater.view().state, 'available'); assert.equal(await f.git(f.root, 'rev-parse', 'HEAD'), old);
  const since = f.updater.view().at;
  await f.updater.check('owner'); assert.equal(f.updater.view().at, since);
  await f.updater.check('owner', true); assert.equal(f.updater.view().state, 'applied');
});
test('test instance never updates', async t => {
  const f = await fixture(t, false); await f.change('src/server/example.ts'); const old = await f.git(f.root, 'rev-parse', 'HEAD');
  await f.updater.start(); await f.updater.check('owner', true); await f.updater.restartNow();
  assert.equal(await f.git(f.root, 'rev-parse', 'HEAD'), old); assert.equal(f.updater.view().state, 'disabled'); assert.equal(f.exits(), 0);
});

test('checking clears an available update after the checkout catches up separately', async t => {
  const f = await fixture(t);
  await f.store.writeSettings({ ...await f.store.readSettings(), self_update_auto: false });
  await f.change('src/ui/example.js'); await f.updater.check('owner');
  assert.equal(f.updater.view().state, 'available');
  await f.git(f.root, 'merge', '--ff-only', 'FETCH_HEAD');
  await f.updater.check('owner');
  assert.equal(f.updater.view().state, 'current');
  assert.equal(f.updater.view().current, await f.git(f.root, 'rev-parse', 'HEAD'));
  assert.deepEqual(f.updater.view().actions, []);
  assert.equal(f.exits(), 0);
});

for (const mode of ['dirty', 'off-base']) test(`up-to-date ${mode} folder does not block updates`, async t => {
  const f = await fixture(t);
  if (mode === 'dirty') await writeFile(join(f.root, 'local'), 'keep');
  else await f.git(f.root, 'switch', '-c', 'owner-work');
  const old = await f.git(f.root, 'rev-parse', 'HEAD');
  await f.updater.check('owner');
  assert.equal(f.updater.view().state, 'current');
  assert.equal(await f.git(f.root, 'rev-parse', 'HEAD'), old);
  assert.equal(f.exits(), 0);
});

test('checking clears a resolved block and preserves rollback information', async t => {
  const f = await fixture(t);
  const previous = await f.git(f.root, 'rev-parse', 'HEAD');
  await f.change('src/ui/example.js'); await f.updater.check('landed');
  await f.change('src/ui/another.js');
  await writeFile(join(f.root, 'local'), 'keep');
  await f.updater.check('owner');
  assert.equal(f.updater.view().state, 'blocked');
  await rm(join(f.root, 'local'));
  await f.git(f.root, 'merge', '--ff-only', 'FETCH_HEAD');
  await f.updater.check('owner');
  assert.equal(f.updater.view().state, 'current');
  assert.equal(f.updater.view().message, 'Foreman is up to date');
  assert.equal(f.updater.view().previous, previous);
  assert.ok(f.updater.view().actions.includes('go-back'));
  assert.equal(f.exits(), 0);
});

test('landed self task triggers update and next startup reports its receipt in the summary', async t => {
  const f = await fixture(t); await f.updater.start();
  const exit = f.updater.options.exit!;
  Object.assign(f.updater.options, { launchd: async () => false, reexec: true, exit: (reexec?: boolean) => { assert.equal(reexec, true); exit(); } });
  f.busy();
  const task = await f.store.createTask('ibird-react', { title: 'Server improvement', request: '' });
  const commit = await f.change('src/server/example.ts', `Server improvement\n\nForeman task ${task.id}`);
  // A landing that advances the local checkout still needs the running version to catch up.
  await f.git(f.root, 'fetch', 'origin', 'main');
  await f.git(f.root, 'merge', '--ff-only', 'FETCH_HEAD');
  await f.store.updateTask(task.id, task => ({ ...task, state: 'done', landed_commit: commit }));
  const until = Date.now() + 5000;
  while (f.updater.view().state !== 'restart-pending' && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 10));
  assert.match(f.updater.view().message!, /Restarting in about [1-5] min to pick up 1 landed change/);
  assert.equal(f.exits(), 0);
  f.free();
  await f.updater.restartNow();
  assert.equal(f.exits(), 1); f.updater.stop();
  const next = new SelfUpdate(f.store, { root: f.root, enabled: true }); t.after(() => next.stop());
  await next.start(); assert.equal(next.view().state, 'applied'); assert.match(next.view().message!, /Server improvement/);
  const { summary } = await import('../src/server/summary.ts');
  const digest = await summary(f.store); assert.equal(digest.updates[0].commit, commit); assert.equal(digest.updates[0].tasks[0].id, task.id);
});
test('manual process stays running and going back creates a recovery branch without moving main', async t => {
  const f = await fixture(t); f.updater.options.launchd = async () => false;
  const task = await f.store.createTask('ibird-react', { title: 'Undone improvement', request: '' });
  const previous = await f.git(f.root, 'rev-parse', 'HEAD'); await f.change('src/server/example.ts', `Foreman task ${task.id}`); await f.updater.check('landed');
  assert.equal(f.updater.view().tasks[0].id, task.id);
  await f.updater.restartNow();
  const current = await f.git(f.root, 'rev-parse', 'main'); assert.equal(f.exits(), 0); assert.match(f.updater.view().message!, /Restart Foreman to finish updating/);
  await f.updater.goBack(); assert.equal(await f.git(f.root, 'rev-parse', 'HEAD'), previous);
  assert.equal(await f.git(f.root, 'rev-parse', 'main'), current); assert.match(await f.git(f.root, 'branch', '--show-current'), /^foreman-previous-/);
  assert.match(f.updater.view().message!, /Updates pause.*git switch main/); assert.equal(f.exits(), 0);
  // Recovery must remain visible even when the remote cannot be reached after restarting.
  await f.git(f.root, 'remote', 'set-url', 'origin', join(f.root, 'missing-remote'));
  f.updater.stop();
  const next = new SelfUpdate(f.store, { root: f.root, enabled: true }); t.after(() => next.stop());
  await next.start();
  assert.equal(next.view().state, 'rolled-back');
  assert.match(next.view().message!, new RegExp(`Foreman went back to ${previous.slice(0, 7)}`));
  assert.match(next.view().message!, /Updates pause.*git switch main/);
  assert.deepEqual(next.view().tasks, []);
  assert.ok(!next.view().actions.includes('go-back'));
  const { summary } = await import('../src/server/summary.ts');
  assert.deepEqual((await summary(f.store)).updates, []);
});
test('non-default port or data folder disables updates outside the test runner too', async t => {
  const f = await fixture(t); await f.change('src/server/example.ts'); const old = await f.git(f.root, 'rev-parse', 'HEAD');
  const saved = { NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT, FOREMAN_PORT: process.env.FOREMAN_PORT, FOREMAN_DATA: process.env.FOREMAN_DATA };
  try {
    delete process.env.NODE_TEST_CONTEXT;
    for (const mode of ['port', 'data']) {
      delete process.env.FOREMAN_PORT; delete process.env.FOREMAN_DATA;
      if (mode === 'port') process.env.FOREMAN_PORT = '9999'; else process.env.FOREMAN_DATA = f.store.root;
      const updater = new SelfUpdate(f.store, { root: f.root, exit: () => assert.fail('must not exit') });
      await updater.check('owner', true); await updater.goBack(); assert.equal(updater.view().state, 'disabled');
    }
  } finally { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
  assert.equal(await f.git(f.root, 'rev-parse', 'HEAD'), old);
});

for (const fails of [false, true]) test(`rollback restores lockfile dependencies${fails ? ' and blocks restart on install failure' : ''}`, async t => {
  const f = await fixture(t);
  const bin = await mkdtemp(join(tmpdir(), 'foreman-update-npm-'));
  const record = join(bin, 'installed.json'), failure = join(bin, 'fail');
  await writeFile(join(bin, 'npm'), `#!${process.execPath}
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ lock: fs.readFileSync('package-lock.json', 'utf8'), args: process.argv.slice(2), cache: process.env.npm_config_cache, notifier: process.env.npm_config_update_notifier }));
process.exit(fs.existsSync(${JSON.stringify(failure)}) ? 1 : 0);
`);
  await chmod(join(bin, 'npm'), 0o755);
  const path = process.env.PATH; process.env.PATH = bin + ':' + path;
  t.after(async () => { process.env.PATH = path; await rm(bin, { recursive: true, force: true }); });
  await writeFile(join(f.source, 'package-lock.json'), 'old');
  await f.git(f.source, 'add', '.'); await f.git(f.source, 'commit', '-m', 'old lock');
  await f.git(f.source, 'push', 'origin', 'main');
  await f.git(f.root, 'pull', '--ff-only');
  f.busy();
  await f.change('package-lock.json'); await f.updater.check('landed');
  let exits = 0; f.updater.options.exit = () => { exits++; };
  f.free();
  const updater = f.updater;
  if (fails) await writeFile(failure, 'fail');
  await updater.goBack();
  const installed = JSON.parse(await readFile(record, 'utf8'));
  assert.equal(installed.lock, 'old');
  assert.deepEqual(installed.args, ['ci', '--ignore-scripts']);
  assert.equal(installed.cache, await f.store.path('cache', 'self-update-npm-cache'));
  assert.equal(installed.notifier, 'false');
  assert.equal(exits, fails ? 0 : 1);
  if (fails) { assert.equal(updater.view().state, 'blocked'); assert.match(updater.view().message!, /Dependency installation failed.*npm ci --ignore-scripts.*before restarting/); }
});

test('a missing Node during the start-up check waits and retries without opening a repair', async t => {
  const f = await fixture(t);
  await f.change('src/ui/first.js');
  const running = process.execPath, removed = '/opt/homebrew/Cellar/node/0.0.0/bin/node';
  t.after(() => { process.execPath = running; });
  f.updater.options.smoke = async () => { process.execPath = removed; throw new Error('spawn ' + removed + ' ENOENT'); };
  const waiting = await f.updater.check('landed');
  process.execPath = running;
  assert.equal(waiting.state, 'waiting');
  assert.match(waiting.message!, /Waiting on the Mac: .*Node/);
  assert.match(problems(f.store, [])[0].message, /start-up check.*Node/);
  assert.equal((await f.store.listTasks()).length, 0);
  f.updater.options.smoke = async () => {};
  assert.equal((await f.updater.check('smoke-retry')).state, 'applied');
  assert.deepEqual(problems(f.store, []), []);
});

test('failed smoke check keeps the live checkout and keeps one open repair', async t => {
  const f = await fixture(t);
  const old = await f.git(f.root, 'rev-parse', 'HEAD');
  const task = await f.store.createTask('ibird-react', { title: 'Board change', request: 'Update the board.' });
  let probes = 0;
  f.updater.options.smoke = async ({ code, task: sample }) => {
    probes++;
    assert.equal(sample, task.id);
    assert.equal(await f.git(code, 'rev-parse', 'HEAD'), await f.git(f.source, 'rev-parse', 'HEAD'));
    throw new CandidateCrash('chat.js is broken\n    at candidate/src/ui/chat.js:1:1');
  };
  await f.change('src/ui/chat.js', 'Foreman task ' + task.id);
  await f.updater.check('landed');
  await f.updater.check('startup');
  assert.equal(probes, 1);
  await f.change('src/ui/another.js');
  await f.updater.check('landed');
  assert.equal(probes, 2);
  assert.equal(f.updater.view().state, 'blocked');
  assert.match(f.updater.view().message!, /Board change landed: chat.js is broken/);
  const repairs = (await f.store.listTasks()).filter(t => t.title === 'Fix again: Board change');
  assert.equal(repairs.length, 1);
  const repairCommit = await f.change('src/ui/repair.js', 'Foreman task ' + repairs[0].id);
  await f.store.updateTask(repairs[0].id, task => ({ ...task, state: 'done', landed_commit: repairCommit }));
  f.updater.options.smoke = async () => { throw new CandidateCrash('repair still fails\n    at candidate/src/server/index.ts:1:1'); };
  await f.updater.check('landed');
  const replacements = (await f.store.listTasks()).filter(t => t.title === 'Fix again: ' + repairs[0].title);
  assert.equal(replacements.length, 1);
  assert.ok(f.updater.view().message!.endsWith('Created Fix again: ' + replacements[0].id + '.'));
  assert.equal(await f.git(f.root, 'rev-parse', 'HEAD'), old);
  assert.equal((await f.git(f.root, 'worktree', 'list')).split('\n').length, 1);
  assert.equal(f.exits(), 0);
  f.updater.options.smoke = async () => {};
  assert.equal((await f.updater.check('owner', true)).state, 'applied');
});

test('a dismissed update failure returns only after a fresh start-up check fails', async t => {
  const f = await fixture(t);
  await f.change('src/ui/first.js');
  let attempts = 0;
  f.updater.options.smoke = async () => { attempts++; throw new Error('Verification failed'); };
  await f.updater.check('landed');
  const [notice] = await taskNotices(f.store);
  await acceptNotice(f.store, notice.id, true);
  await f.updater.check('landed');
  assert.equal(attempts, 1);
  assert.equal((await taskNotices(f.store)).length, 1);
  await f.updater.check('owner', true);
  assert.equal(attempts, 2);
  const rows = await taskNotices(f.store);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].finding, notice.finding);
  assert.ok(!rows[0].dismissed);
});

test('a missing Node executable leaves the update waiting with one notice', async t => {
  const f = await fixture(t);
  await f.change('src/ui/first.js');
  let attempts = 0;
  f.updater.options.smoke = async () => { attempts++; throw new Error('spawn /old/node ENOENT'); };
  for (const reason of ['landed', 'smoke-retry', 'smoke-retry', 'smoke-retry']) assert.equal((await f.updater.check(reason)).state, 'waiting');
  assert.equal((await f.store.listTasks()).length, 0);
  assert.equal(attempts, 3);
  const notices = await taskNotices(f.store);
  assert.equal(notices.length, 1);
  assert.match(notices[0].input.request, /spawn .*ENOENT/);
  f.updater.options.smoke = async () => {};
  assert.equal((await f.updater.check('owner', true)).state, 'applied');
});

test('Node removed during the start-up check counts as an environment reason', async t => {
  const f = await fixture(t);
  await f.change('src/ui/first.js');
  f.updater.options.smoke = async () => { throw new NodeRuntimeRemoved(); };
  assert.equal((await f.updater.check('landed')).state, 'waiting');
  assert.equal((await f.store.listTasks()).length, 0);
  assert.equal((await taskNotices(f.store))[0].input.title, 'The executable needed for the start-up check could not be found');
});

test('smoke timeouts can retry at the core count even when the scheduler allows startup', async t => {
  let load = 350, cpuPercent: number | undefined = 35;
  setMachineReader(() => ({ cores: 10, memory: 16 * 1024 ** 3, load: [load, 0, 0], cpuPercent }));
  t.after(() => setMachineReader());
  assert.equal(await macBusy(), undefined);
  assert.equal(await smokeTimeoutUnderLoad(), false);
  load = 9;
  cpuPercent = 97;
  assert.equal(await macBusy(), 'CPU 97% in use');
  assert.equal(await smokeTimeoutUnderLoad(), true);
  cpuPercent = undefined;
  load = 10;
  assert.equal(await smokeTimeoutUnderLoad(), true);
  load = 9;
  assert.equal(await smokeTimeoutUnderLoad(), false);
});

test('busy Mac or a preparation timeout leaves the update waiting without a Fix again task', async t => {
  const f = await fixture(t);
  const previous = await f.git(f.root, 'rev-parse', 'HEAD');
  await f.change('src/ui/first.js'); await f.updater.check('landed');
  await f.change('src/ui/next.js');
  const checks = t.mock.method(f.updater, 'check');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const retry = async () => { t.mock.timers.tick(60000); return await checks.mock.calls.at(-1)!.result; };
  let attempts = 0;
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    if (ms !== 180000) return timeout(ms);
    attempts++;
    return AbortSignal.abort();
  });
  f.updater.options.smoke = smokeTest;
  f.macBusy(true);
  assert.equal((await f.updater.check('landed')).state, 'waiting');
  const waiting = await f.updater.check('owner', true);
  assert.equal(waiting.message, 'Waiting for the Mac to calm down before checking the new version.');
  assert.equal(waiting.previous, previous);
  assert.deepEqual(waiting.actions, ['apply', 'go-back']);
  assert.equal(attempts, 0);
  assert.deepEqual(await f.store.listTasks(), []);

  f.macBusy(false);
  for (const count of [1, 2, 3]) {
    const timedOut = await retry();
    assert.equal(timedOut?.state, 'waiting');
    assert.equal(timedOut?.failed, false);
    assert.equal(attempts, count * 2);
  }
  assert.deepEqual(await f.store.listTasks(), []);
  assert.equal(JSON.parse(await readFile(await f.store.path('self-update.json'), 'utf8')).smoke, undefined);
  assert.match(f.updater.view().message!, /after 3 tries.*Press Update now/);
  const calls = checks.mock.callCount();
  t.mock.timers.tick(60000);
  assert.equal(checks.mock.callCount(), calls);

  await f.store.writeSettings({ ...await f.store.readSettings(), self_update_auto: false });
  f.macBusy(true);
  assert.equal((await f.updater.check('owner', true)).message, waiting.message);
  f.macBusy(false);
  f.updater.options.smoke = async () => {};
  assert.equal((await retry())?.state, 'applied');
});

test('an old saved preparation-timeout block is checked again', async t => {
  const f = await fixture(t);
  const current = await f.change('src/ui/next.js');
  const previous = await f.git(f.root, 'rev-parse', 'HEAD');
  await writeFile(await f.store.path('self-update.json'), JSON.stringify({ previous, current, project: 'ibird-react', tasks: [], restart: false,
    at: new Date().toISOString(), state: 'blocked', smoke: { commit: current, error: 'Preparing the Foreman smoke check copy exceeded 45 seconds.', fixes: [] } }));
  let checked = false;
  f.updater.options.smoke = async () => { checked = true; };
  await f.updater.start();
  assert.equal(checked, true);
  assert.equal(f.updater.view().state, 'applied');
});

test('a rejected landing preserves the previous update and its pending restart', async t => {
  const f = await fixture(t);
  f.busy();
  await f.updater.start();
  const running = await f.git(f.root, 'rev-parse', 'HEAD');
  const task = await f.store.createTask('ibird-react', { title: 'Good server update', request: '' });
  const good = await f.change('src/server/example.ts', 'Foreman task ' + task.id);
  await f.updater.check('landed');
  f.updater.options.smoke = async () => { throw new Error('bad module'); };
  await f.change('src/ui/bad.js');
  const pending = await f.updater.check('landed');
  assert.equal(pending.state, 'restart-pending');
  assert.equal(pending.current, good);
  assert.equal(pending.previous, running);
  assert.deepEqual(pending.tasks.map(t => t.id), [task.id]);
  assert.deepEqual(pending.actions, ['restart', 'go-back']);
  assert.match(pending.message!, new RegExp('bad module.*keeps running ' + running.slice(0, 7)));
  assert.equal(f.exits(), 0);
  f.free();
  await f.updater.restartNow();
  assert.equal(f.exits(), 1);
});

test('smoke gives the candidate a fresh startup window and reports a startup crash', async t => {
  const f = await fixture(t);
  await writeFile(join(f.store.root, 'models.json'), JSON.stringify({ checked: new Date().toISOString(), agents: {}, previous: {}, unseen: [] }));
  const settings = await f.store.readSettings();
  await f.store.writeSettings({ ...settings, worker: { ...settings.worker, worktree_root: join(f.source, '..', 'worktrees') } });
  const task = await f.store.createTask('ibird-react', { title: 'Sample', request: 'Smoke check' });
  const options = { data: f.store.root, project: task.project, task: task.id };
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  let preparation: AbortController | undefined;
  const mockedTimeout = t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    const signal = timeout(ms);
    if (ms === 180000 && !preparation) {
      preparation = new AbortController();
      return AbortSignal.any([signal, preparation.signal]);
    }
    if (ms === 20000) {
      // Time runs out on the old preparation budget as the startup check begins.
      preparation?.abort();
      preparation = undefined;
    }
    return signal;
  });
  try { await smokeTest({ ...options, code: process.cwd() }); }
  finally { mockedTimeout.mock.restore(); }
  await mkdir(join(f.source, 'src/server'), { recursive: true });
  await writeFile(join(f.source, 'src/server/index.ts'), 'throw new Error("candidate crashed")');
  await assert.rejects(smokeTest({ ...options, code: f.source }), error => error instanceof CandidateCrash && /candidate crashed/.test(error.message));
});

test('smoke leaves bulky run and attachment files out of the candidate data', async t => {
  const f = await fixture(t);
  const task = await f.store.createTask('ibird-react', { title: 'Sample', request: 'Smoke check' });
  const data = f.store.root;
  const taskDir = relative(data, dirname(await f.store.taskFile(task.id)));
  const projectDir = join('projects', task.project);
  const transcript = join(taskDir, 'runs/1/transcript.jsonl');
  const skipped = [transcript, join(taskDir, 'runs/1/prompt.md'), join(taskDir, 'attachments/shot.png'),
    join(taskDir, 'chat-attachments/shot.png'), join(projectDir, 'chat-runs/1/prompt.md'), join(projectDir, 'chat-attachments/shot.png')];
  const receipt = join(taskDir, 'runs/1/receipt.json');
  const notesPrompt = join(projectDir, 'notes/prompt.md');
  for (const file of [...skipped, receipt, notesPrompt]) {
    await mkdir(dirname(join(data, file)), { recursive: true });
    await writeFile(join(data, file), file === transcript ? Buffer.alloc(1024 * 1024) : '{}');
  }
  const server = join(f.source, 'src/server');
  await mkdir(server, { recursive: true });
  await mkdir(join(f.source, 'src/ui'), { recursive: true });
  await writeFile(join(server, 'index.ts'), `
import { readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
writeFileSync(new URL('copied-paths.json', import.meta.url), JSON.stringify(readdirSync(process.env.FOREMAN_DATA!, { recursive: true })));
createServer((_req, res) => res.end('{}')).listen(Number(process.env.FOREMAN_PORT), '127.0.0.1');
`);
  await writeFile(join(f.source, 'src/ui/app.js'), 'export {}');
  await smokeTest({ code: f.source, data, project: task.project, task: task.id });
  const copied = new Set(JSON.parse(await readFile(join(server, 'copied-paths.json'), 'utf8')));
  for (const path of skipped) assert.ok(!copied.has(path), `Copied ${path}`);
  for (const path of [join(taskDir, 'task.md'), join(taskDir, 'events.jsonl'), receipt, notesPrompt]) assert.ok(copied.has(path), `Missing ${path}`);
});
