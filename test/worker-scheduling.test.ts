import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { transition } from '../src/core/transitions.ts';
import { PLAN_VERSION } from '../src/worker/managed-paths.ts';
import { expectedMinutes, overlapHold } from '../src/worker/index.ts';
import { fixture, until } from './worker-fixture.ts';

test('planned files hold only overlapping work in the same project', async t => {
  const f = await fixture(t);
  const task = { ...f.task, state: 'queued' as const, files: ['answer.js'] };
  const other = { ...task, id: 'trial-0099', state: 'running' as const };
  const project = await f.store.getProject('trial');
  const strict = { ...project, overlap_hold: 'strict' as const };
  assert.ok(overlapHold(task, [other], strict));
  assert.ok(overlapHold(task, [other], { ...project, gates: { sensitive: ['answer'] } }));
  assert.ok(overlapHold({ ...task, size: 'large' }, [{ ...other, size: 'large' }], project));
  const planned = { ...task, areas: { 'answer.js': ['render'] } };
  assert.ok(overlapHold(planned, [{ ...other, areas: { 'answer.js': [' Render '] } }], project));
  assert.equal(overlapHold(planned, [{ ...other, areas: { 'answer.js': ['save'] } }], project), undefined);
  assert.equal(overlapHold(task, [other], project), undefined);
  assert.ok(overlapHold(task, [{ ...other, state: 'landing' }], project));
  assert.equal(overlapHold(task, [{ ...other, state: 'landing' }], { ...project, overlap_hold: 'off' }), undefined);
  for (const state of ['ready', 'queued', 'stuck'] as const) assert.equal(overlapHold({ ...task, overlap: { task: other.id, files: task.files } }, [{ ...other, state }], strict), undefined);
  assert.equal(overlapHold(task, [{ ...other, worker: { epoch: 'a', spent_ms: 0, tokens: 0, pause: { agent: 'codex', kind: 'limit', until: 100 } } }], strict, 99), undefined);
  for (const candidate of [{ ...task, files: ['other.js'] }, { ...task, files: undefined }, { ...task, overlap_ok: true }, { ...task, project: 'other' }]) assert.equal(overlapHold(candidate, [other], strict), undefined);
  const start = new Date(0).toISOString();
  const running = { runs: [{ step: 'code' as const, started: start, ended: null }], events: [] };
  assert.equal(expectedMinutes(other, running, [], 60000), 14);
  const history = [1, 7, 20].map(minutes => ({ events: [], runs: [{ step: 'code' as const, started: start, ended: new Date(minutes * 60000).toISOString() }] }));
  assert.equal(expectedMinutes(other, running, history, 60000), 19);
});

test('scenario: a ready task releases a queued task even in strict mode', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  await f.store.saveProject({ overlap_hold: 'strict' }, 'trial');
  await f.store.updateTask(f.task.id, task => ({ ...task, files: ['answer.js'] }));
  await f.start();
  await f.state('ready');
  const next = await f.store.createTask('trial', { title: 'Second change', request: 'Fix answer.js', backlog: true });
  await f.store.updateTask(next.id, task => ({ ...task, backlog: false, state: 'queued', plan: f.task.plan, plan_version: PLAN_VERSION, files: ['answer.js'], overlap: { task: f.task.id, files: ['answer.js'] } }));
  await until(async () => (await f.store.readEvents(next.id)).some(e => e.data.to === 'running'));
  const events = await f.store.readEvents(next.id);
  assert.ok(events.some(e => e.type === 'overlap-clear'));
  assert.ok(!events.some(e => e.type === 'overlap-wait'));
});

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
  await f.store.orderBacklog('trial', [second.id, f.task.id]);
  await f.store.writeSettings({ ...await f.store.readSettings(), concurrency: 1 });
  await f.store.editTask(f.task.id, { backlog: false });
  await f.store.editTask(second.id, { backlog: false });
  await f.start();
  await until(async () => (await f.store.readRuns(second.id)).length);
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
