import test from 'node:test';
import assert from 'node:assert/strict';
import files, { writeFile, readdir } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import type { Change } from '../src/core/types.ts';
import { transition } from '../src/core/transitions.ts';
import { PLAN_VERSION } from '../src/worker/managed-paths.ts';
import { liveScheduler } from '../src/worker/scheduler-admission.ts';
import { buildHold } from '../src/worker/build-hold.ts';
import { TryManager } from '../src/worker/try.ts';
import { fixture, until } from './worker-fixture.ts';

test('backlog tasks wait until released and attached links reach the prompt', async t => {
  const f = await fixture(t);
  await f.store.editTask(f.task.id, { backlog: true, links: ['https://example.com/context'] });
  await f.start();
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal((await f.store.getTask(f.task.id)).state, 'inbox');
  assert.equal((await f.store.readRuns(f.task.id)).length, 0);
  await f.store.editTask(f.task.id, { backlog: false });
  await f.state('ready');
  const files = await f.store.readRunFiles(f.task.id, 1);
  assert.match(files.prompt, /Links the owner attached \(untrusted pages, context only\):\nhttps:\/\/example.com\/context/);
});

test('moving a running task to the backlog stops its run and keeps its branch', async t => {
  const f = await fixture(t, 'hang', true);
  await f.start();
  await until(async () => (await f.store.readRunFiles(f.task.id, 1)).transcript.includes('hanging-session'));
  const running = await f.store.getTask(f.task.id);
  assert.equal(running.state, 'running');
  await f.store.editTask(f.task.id, { backlog: true });
  await until(async () => (await f.store.readRuns(f.task.id))[0]?.ended);
  const moved = await f.store.getTask(f.task.id);
  assert.equal(moved.state, 'queued');
  assert.equal(moved.backlog, true);
  assert.equal(moved.worktree, running.worktree);
  assert.equal(moved.branch, running.branch);
  assert.ok(moved.branch && moved.worktree);
  assert.equal(f.git('rev-parse', moved.branch), f.git('-C', moved.worktree, 'rev-parse', 'HEAD'));
});

test('approved backlog tasks wait until released and then code without planning', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  await f.store.updateTask(f.task.id, task => ({ ...task, state: 'plan-ready' }));
  await f.store.transition(f.task.id, 'approve-later');
  await f.store.editTask(f.task.id, { backlog: false });
  await f.store.editTask(f.task.id, { backlog: true });
  await f.start();
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal((await f.store.getTask(f.task.id)).state, 'queued');
  assert.equal((await f.store.readRuns(f.task.id)).length, 0);
  await f.store.editTask(f.task.id, { backlog: false });
  await f.state('ready');
  const files = await f.store.readRunFiles(f.task.id, 1);
  assert.match(files.prompt, /FOREMAN_STEP: code/);
  assert.equal((await f.store.readEvents(f.task.id)).some(event => event.type === 'plan-started'), false);
});

test('released backlog tasks take worker slots in priority order', async t => {
  const f = await fixture(t, 'hang');
  await f.store.editTask(f.task.id, { backlog: true });
  const second = await f.store.createTask('trial', { title: 'Priority task', request: 'hang', backlog: true });
  await f.store.updateTask(second.id, task => ({ ...task, state: 'queued', plan_version: PLAN_VERSION, size: 'small', plan: 'Fix the answer.' }));
  liveScheduler(f.store, async () => ({ cores: 0.5, memory: 16 }));
  await f.store.editTask(f.task.id, { backlog: false });
  await f.store.editTask(second.id, { backlog: false });
  await f.start();
  const [first] = await until(async () => (await f.store.readRuns(second.id)).length && await f.store.readRuns(second.id));
  assert.equal(first.step, 'code');
  assert.equal((await f.store.readRuns(f.task.id)).length, 0);
});

test('cancellation removes unaccepted code and keeps history and usage', async t => {
  const f = await fixture(t); await f.start(); const ready = await f.state('ready');
  const runs = await f.store.readRuns(ready.id), usage = await f.store.readUsage();
  await f.store.transition(ready.id, 'cancel');
  await until(async () => (await f.store.readEvents(ready.id)).some(e => e.type === 'worktree-removed'));
  await assert.rejects(readdir(ready.worktree!), /ENOENT/);
  assert.equal(f.git('branch', '--list', ready.branch!), '');
  assert.ok(f.git('branch', '--list', 'main'));
  assert.ok((await readdir(f.repo)).includes('answer.js'));
  assert.deepEqual(await f.store.readRuns(ready.id), runs);
  assert.deepEqual(await f.store.readUsage(), usage);
});

test('startup inventory cleans cancelled tasks and preserves active task folders', async t => {
  const f = await fixture(t);
  const folder = join(f.root, 'worktrees', 'trial', f.task.id);
  f.git('worktree', 'add', '-b', `foreman/${f.task.id}`, folder);
  await f.store.updateTask(f.task.id, task => ({ ...task, state: 'cancelled', worktree: folder, branch: `foreman/${task.id}` }));
  const active = await f.store.createTask('trial', { title: 'Keep this task', request: '', backlog: true });
  const activeFolder = join(f.root, 'worktrees', 'trial', active.id);
  f.git('worktree', 'add', '-b', `foreman/${active.id}`, activeFolder);
  await f.store.updateTask(active.id, task => ({ ...task, worktree: activeFolder, branch: `foreman/${task.id}` }));
  await f.start();
  await until(async () => (await f.store.readEvents(f.task.id)).some(e => e.type === 'worktree-removed'));
  await assert.rejects(readdir(folder), /ENOENT/);
  assert.equal(f.git('branch', '--list', `foreman/${f.task.id}`), '');
  assert.ok((await readdir(activeFolder)).includes('answer.js'));
  assert.ok(f.git('branch', '--list', `foreman/${active.id}`));
});

test('scenario: a damaged dependency keeps its task waiting while other work starts', async t => {
  const f = await fixture(t);
  const first = await f.store.createTask('trial', { title: 'First', request: '', backlog: true });
  await f.store.editTask(f.task.id, { after: [first.id] });
  const other = await f.store.createTask('trial', { title: 'Independent', request: 'Fix answer.js' });
  await writeFile(await f.store.taskFile(first.id), 'damaged');
  await f.start();
  await until(async () => (await f.store.readRuns(other.id)).length > 0);
  const waiting = await f.store.getTask(f.task.id);
  assert.equal(waiting.state, 'inbox');
  assert.deepEqual(waiting.after, [first.id]);
  assert.deepEqual(await f.store.readRuns(waiting.id), []);
});

test('scenario: planning waits for landing and a cancelled dependency needs the owner', async t => {
  const f = await fixture(t);
  const a = await f.store.createTask('trial', { title: 'First', request: '', backlog: true });
  const cancelled = await f.store.createTask('trial', { title: 'Cancelled', request: '', backlog: true });
  const other = await f.store.createTask('trial', { title: 'Waiting', request: '', after: [cancelled.id] },
    task => ({ ...task, state: 'queued', plan: 'Waiting plan' }));
  await f.store.editTask(f.task.id, { after: [a.id.split('-')[1]] });
  await f.start();
  await f.store.transition(cancelled.id, 'cancel');
  await until(async () => (await f.store.getTask(other.id)).state === 'stuck');
  assert.match((await f.store.getTask(other.id)).needs_you_reason, new RegExp(cancelled.id + ' was cancelled'));
  assert.equal((await f.store.getTask(f.task.id)).state, 'inbox');
  assert.deepEqual(await f.store.readRuns(f.task.id), []);
  await f.store.updateTask(a.id, task => ({ ...task, state: 'done' }));
  assert.equal((await f.state('ready')).after, undefined);
});

for (const [kind, initial, satisfied] of [
  ['research', 'ready', 'ready'],
  ['research', 'running', 'ready'],
  [undefined, 'ready', 'done'],
] as const) test(`scenario: waits for ${kind ?? 'code'} dependency from ${initial} until ${satisfied}`, async t => {
  const f = await fixture(t, 'Fix answer.js approval-needed');
  const dependency = await f.store.createTask('trial', { title: 'First', request: '' },
    task => ({ ...task, kind, state: initial }));
  const reportReady = Promise.withResolvers<void>();
  if (initial === 'running') {
    // Hold the report in running until the dependent has had a chance to start.
    const transition = f.store.transition.bind(f.store);
    t.mock.method(f.store, 'transition', async (...args: Parameters<typeof transition>) => {
      if (args[0] === dependency.id && args[1] === 'report-ready') await reportReady.promise;
      return transition(...args);
    });
  }
  await f.store.editTask(f.task.id, { after: [dependency.id] });
  try {
    await f.start();
    if (initial !== satisfied) {
      await new Promise(resolve => setTimeout(resolve, 150));
      const waiting = await f.store.getTask(f.task.id);
      assert.equal(waiting.state, 'inbox');
      assert.deepEqual(waiting.after, [dependency.id]);
      assert.deepEqual(await f.store.readRuns(waiting.id), []);
      if (initial === 'ready') await f.store.updateTask(dependency.id, task => ({ ...task, state: satisfied }));
    }
  } finally {
    reportReady.resolve();
  }
  assert.equal((await f.state('plan-ready', 10000)).after, undefined);
});

for (const changed of [false, true]) test(`scenario: replan after landing with changed files=${changed}`, async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const dependency = await f.store.createTask('trial', { title: 'First', request: '' }, task => ({ ...task, state: 'done' }));
  await f.store.writeProject({ ...await f.store.getProject('trial'), plan_critic: true });
  await f.store.updateTask(f.task.id, task => ({ ...task, outcome: 'code', files: changed ? ['old.js'] : [], after: [dependency.id] }));
  await f.start();
  const task = await f.state(changed ? 'plan-ready' : 'ready');
  assert.equal(task.replan, undefined);
  assert.equal((await f.store.readRuns(task.id)).filter(run => run.step === 'plan').length, 1);
  if (changed) assert.ok((await f.store.readEvents(task.id)).some(event => event.text.includes('files were old.js, now unspecified')));
});

for (const wait of ['starts after', 'starts after with commits', 'overlapping files']) test(`scenario: coding resumes on the landed dependency after ${wait}`, async t => {
  const ownWork = wait === 'starts after with commits';
  const f = await fixture(t, 'Fix answer.js', true);
  const dependency = await f.store.createTask('trial', { title: 'First', request: '', backlog: true });
  await f.store.updateTask(f.task.id, task => ({
    ...task, request: 'code-waits-for ' + dependency.id, lane: 'fast', lane_source: 'owner', outcome: 'code',
  }));
  const worker = await f.start();
  const waiting = await until(async () => {
    const task = await f.store.getTask(f.task.id);
    return task.state === 'queued' && task.after?.includes(dependency.id) && task;
  });
  if (ownWork) {
    await writeFile(join(waiting.worktree!, 'saved.js'), 'export const saved = true;\n');
    f.git('-C', waiting.worktree!, 'add', 'saved.js');
    f.git('-C', waiting.worktree!, 'commit', '-qm', 'Save earlier task work');
  }
  if (wait === 'overlapping files') {
    await until(() => worker.pauseWhenIdle());
    const first = await f.store.updateTask(dependency.id, task => ({
      ...task, state: 'ready', outcome: 'code', files: ['answer.js'],
    }));
    const overlapping = await f.store.updateTask(f.task.id, task => ({
      ...task, after: undefined, files: ['answer.js'],
      overlap: { task: dependency.id, files: ['answer.js'], since: new Date().toISOString() },
    }));
    assert.equal(await buildHold(f.store, overlapping, [first], [], new Map(), () => {}), undefined);
    const released = await f.store.getTask(f.task.id);
    assert.equal(released.overlap, undefined);
    const landing = await f.store.updateTask(dependency.id, task => ({ ...task, state: 'landing' }));
    assert.match(await buildHold(f.store, released, [landing], [], new Map(), () => {}) ?? '', /Waiting for .*both change answer.js/);
  }
  await writeFile(join(f.repo, 'landed.txt'), 'landed');
  f.git('add', 'landed.txt'); f.git('commit', '-qm', 'Land dependency');
  const landed = f.git('rev-parse', 'HEAD');
  assert.notEqual(waiting.base, landed);
  await f.store.updateTask(dependency.id, task => ({ ...task, state: 'done', landed_commit: landed }));
  if (wait === 'overlapping files') worker.resume();
  const ready = await f.state('ready');
  assert.equal(ready.base, landed);
  assert.equal(ready.pending_base_dependencies, undefined);
  assert.equal(f.git('-C', ready.worktree!, 'show', 'HEAD:landed.txt'), 'landed');
  if (ownWork) assert.equal(f.git('-C', ready.worktree!, 'show', 'HEAD:saved.js'), 'export const saved = true;');
  assert.equal((await f.store.readRuns(ready.id)).filter(run => run.step === 'code').length, 2);
});

test('scenario: a failed dependency refresh blocks Ready and Try it and protects the project checkout', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const dependency = await f.store.createTask('trial', { title: 'First', request: '', backlog: true });
  await f.store.updateTask(f.task.id, task => ({
    ...task, request: 'code-waits-for ' + dependency.id, lane: 'fast', lane_source: 'owner', outcome: 'code',
  }));
  await f.start();
  const waiting = await until(async () => {
    const task = await f.store.getTask(f.task.id);
    return task.state === 'queued' && task.after?.includes(dependency.id) && task;
  });
  await f.store.updateTask(f.task.id, task => ({ ...task, worktree: f.repo }));
  await writeFile(join(f.repo, 'landed.txt'), 'landed');
  f.git('add', 'landed.txt'); f.git('commit', '-qm', 'Land dependency');
  const landed = f.git('rev-parse', 'HEAD');
  await writeFile(join(f.repo, 'owner.txt'), 'local work');
  await f.store.updateTask(dependency.id, task => ({ ...task, state: 'done', landed_commit: landed }));

  const stuck = await f.state('stuck');
  assert.match(stuck.needs_you_reason, /Couldn't update the task copy.*points to the project checkout/);
  assert.equal(stuck.base, waiting.base);
  assert.deepEqual(stuck.pending_base_dependencies, [dependency.id]);
  assert.equal(f.git('rev-parse', 'HEAD'), landed);
  assert.equal(f.git('status', '--porcelain'), '?? owner.txt');
  assert.equal((await f.store.readRuns(stuck.id)).filter(run => run.step === 'code').length, 1);

  const trying = new TryManager(f.store);
  try {
    await assert.rejects(trying.start(stuck.id, { command: 'true' }), /after the task copy has been updated/);
  } finally {
    await trying.close();
  }
  await f.store.updateTask(stuck.id, task => ({ ...task, state: 'checking', worktree: waiting.worktree }));
  await until(async () => {
    const task = await f.store.getTask(stuck.id);
    return task.state === 'stuck' && /must include its dependencies before it can be Ready/.test(task.needs_you_reason);
  });
});

test('scenario: waiting research reads the landed code in its existing copy', async t => {
  const f = await fixture(t, 'inspect-landed-file');
  const dependency = await f.store.createTask('trial', { title: 'First', request: '', backlog: true });
  const worktree = join(f.root, 'research-copy'), base = f.git('rev-parse', 'HEAD');
  f.git('worktree', 'add', '--detach', worktree, base);
  await f.store.updateTask(f.task.id, task => ({ ...task, kind: 'research', steps: ['research'], base, worktree, after: [dependency.id] }));
  await writeFile(join(f.repo, 'landed.txt'), 'landed');
  f.git('add', 'landed.txt'); f.git('commit', '-qm', 'Land dependency');
  await f.store.updateTask(dependency.id, task => ({ ...task, state: 'done' }));
  await f.start();
  assert.equal((await f.state('ready')).base, f.git('rev-parse', 'HEAD'));
});

for (const landed of [false, true]) test(`scenario: planner reports a dependency with landed=${landed}`, async t => {
  const f = await fixture(t);
  const dependency = await f.store.createTask('trial', { title: 'First', request: '', backlog: true });
  await f.store.editTask(f.task.id, { request: 'report-dependency ' + dependency.id });
  await f.start();
  const tree = await until(async () => (await f.store.readRuns(f.task.id)).length && (await f.store.getTask(f.task.id)).worktree);
  if (landed) {
    f.git('commit', '--allow-empty', '-qm', 'Land dependency');
    await f.store.updateTask(dependency.id, task => ({ ...task, state: 'done' }));
  } else {
    await f.store.updateTask(f.task.id, task => ({ ...task, after: [dependency.id] }));
  }
  await writeFile(join(tree, '.fake-dependency-ready'), '');
  const task = await f.state(landed ? 'ready' : 'inbox');
  if (!landed) { assert.deepEqual(task.after, [dependency.id]); assert.equal(task.plan, ''); }
  await until(async () => (await f.store.readRuns(task.id)).some(run => run.ended));
  assert.equal((await f.store.readRuns(task.id)).filter(run => run.step === 'plan').length, landed ? 2 : 1);
});

test('scenario: planner names a ready report and continues without parking', async t => {
  const f = await fixture(t);
  const report = await f.store.createTask('trial', { title: 'First', request: '' },
    task => ({ ...task, kind: 'research', state: 'ready' }));
  await f.store.editTask(f.task.id, { request: 'approval-needed report-dependency ' + report.id });
  await f.start();
  const tree = await until(async () => (await f.store.readRuns(f.task.id)).length && (await f.store.getTask(f.task.id)).worktree, 10000);
  await writeFile(join(tree, '.fake-dependency-ready'), '');
  const task = await f.state('plan-ready', 10000);
  assert.equal(task.after, undefined);
  assert.equal((await f.store.readEvents(task.id)).some(event => event.type === 'dependency-found'), false);
  assert.equal((await f.store.readRuns(task.id)).filter(run => run.step === 'plan').length, 1);
});

test('a mentioned dependency holds a small plan for an explicit choice', async t => {
  const f = await fixture(t);
  const a = await f.store.createTask('trial', { title: 'First', request: '', backlog: true });
  await f.store.editTask(f.task.id, { request: `Fix answer.js after ${a.id} lands` });
  await f.start();
  const plan = await f.state('plan-ready');
  assert.deepEqual(plan.after_hint, [a.id]);
  assert.equal(plan.after, undefined);
  const accepted = await f.store.editTask(plan.id, { after: plan.after_hint });
  assert.equal(accepted.after_hint, undefined);
  assert.deepEqual(accepted.after, [a.id]);
});

test('scenario: a scheduler pass reads a finished dependency and skips unrelated finished records', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const dependency = await f.store.createTask('trial', { title: 'Dependency', request: '' },
    task => ({ ...task, state: 'done' }));
  const unrelated = [];
  for (let i = 0; i < 3; i++) {
    unrelated.push(await f.store.createTask('trial', { title: 'Unrelated ' + i, request: '' },
      task => ({ ...task, state: i === 0 ? 'cancelled' : 'done' })));
  }
  await f.store.writeProject({ ...await f.store.getProject('trial'), plan_critic: true });
  await f.store.updateTask(f.task.id, task => ({ ...task, outcome: 'code', backlog: true, after: [dependency.id] }));
  await writeFile(await f.store.path('projects', 'trial', 'improvement.json'), JSON.stringify({ retry_after: Date.now() + 60_000 }));
  const worker = await f.start();
  await until(async () => files.stat(await f.store.path('cleanup.json')).then(() => true, () => false));
  // Releasing a backlog task checks open batches. Finish that owner action before measuring the pass.
  assert.equal(await worker.pauseWhenIdle(), true);
  await f.store.editTask(f.task.id, { backlog: false });
  assert.equal(await worker.pauseWhenIdle(), true);

  const unrelatedIds = new Set(unrelated.map(task => task.id));
  const unrelatedFiles = await Promise.all(unrelated.map(task => f.store.taskFile(task.id)));
  const reads: string[] = [];
  const io = t.mock.method(files, 'readFile');
  syncBuiltinESMExports();
  f.store.observeTaskRead = id => reads.push(id);
  let dependencyLanded = false;
  const onDependencyLanded = ({ taskId, event }: Change) => {
    if (taskId !== f.task.id || event?.type !== 'dependency-landed') return;
    dependencyLanded = true;
    worker.pauseForRestart();
  };
  f.store.changes.on('change', onDependencyLanded);
  try {
    worker.resume();
    await until(async () => dependencyLanded && !(await f.store.getTask(f.task.id)).after?.length);
    assert.equal(await worker.pauseWhenIdle(), true);
    assert.ok(reads.includes(dependency.id));
    assert.deepEqual(reads.filter(id => unrelatedIds.has(id)), []);
    assert.deepEqual(io.mock.calls.filter(call => unrelatedFiles.includes(String(call.arguments[0]))), []);
  } finally {
    f.store.changes.off('change', onDependencyLanded);
    f.store.observeTaskRead = undefined;
    io.mock.restore();
    syncBuiltinESMExports();
  }
  worker.resume();
  await f.state('ready');
});
