import { idleSchedulerReading } from './process-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, lstat, symlink, realpath, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import childProcess from 'node:child_process';
import { promisify } from 'node:util';
import { syncBuiltinESMExports } from 'node:module';
import { fixture } from './server-fixture.ts';
import { newSimulatorRelease } from '../src/worker/launch-check.ts';
import { confirmTaskBundle, simulatorStatus, simulatorTarget } from '../src/worker/try-simulator.ts';
import { buildFailureLine, deviceProgress, deviceScript, TryDevices } from '../src/worker/try-devices.ts';
import { tryHtml } from '../src/ui/page-try.js';
import { buildErrorHtml } from '../src/ui/build-errors.js';
import type { Task } from '../src/core/types.ts';
import { ForemanStore } from '../src/core/index.ts';
import { TryManager } from '../src/worker/try.ts';
import { prepareStep, waitPhase, buildIssueCounter } from '../src/worker/try-progress.ts';
import { cacheRetryMarker } from '../src/worker/xcode-cache.ts';
import { tryTargets } from '../src/core/validation.ts';
import { oncePerRun, shareFiles, withheldInTaskHistory, withheldHistoryAdvice, withholdsSharedFiles } from '../src/core/shared.ts';
import { stuckReason } from '../src/core/stuck-reasons.ts';

async function repoFixture(t: any, withEnv = true) {
  const root = await mkdtemp(join(tmpdir(), 'foreman-try-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'), tree = join(root, 'tree');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  await mkdir(join(repo, 'assets/db'), { recursive: true });
  await writeFile(join(repo, '.gitignore'), '.env*\nassets/db/*.db\nios/\nnode_modules/\n');
  await writeFile(join(repo, 'assets/db/tracked.txt'), 'tracked');
  await writeFile(join(repo, 'app.json'), '{}');
  git('add', '.'); git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Base');
  const base = git('rev-parse', 'HEAD'); git('worktree', 'add', '-qb', 'task', tree);
  if (withEnv) await writeFile(join(repo, '.env'), 'local');
  await writeFile(join(repo, 'assets/db/birds.db'), 'database');
  return { root, repo, tree, base, git, project: { id: 'trial', name: 'Trial', repo, subdir: '', setup: '', checks: [], agent: 'codex' as const, rules: '', share: ['.env', 'assets/db'] } };
}

test('shared inputs fill mixed tracked folders without links, overwrites, or source writes', async t => {
  const f = await repoFixture(t); const events: string[] = [];
  await shareFiles(f.project, f.tree, async text => { events.push(text); });
  assert.equal(await readFile(join(f.tree, '.env'), 'utf8'), 'local');
  assert.equal(await readFile(join(f.tree, 'assets/db/birds.db'), 'utf8'), 'database');
  assert.equal((await lstat(join(f.tree, '.env'))).isSymbolicLink(), false);
  const example = 'assets/db/.env.example';
  await writeFile(join(f.tree, example), 'fixture');
  f.git('-C', f.tree, 'add', '-f', example);
  f.git('-C', f.tree, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Add example');
  await assert.doesNotReject(shareFiles(f.project, f.tree, undefined, true));
  await assert.rejects(lstat(join(f.tree, '.env')), { code: 'ENOENT' });
  await shareFiles(f.project, f.tree);
  assert.equal(await readFile(join(f.tree, '.env'), 'utf8'), 'local');
  await writeFile(join(f.tree, '.env'), 'task edit');
  await shareFiles(f.project, f.tree);
  assert.equal(await readFile(join(f.tree, '.env'), 'utf8'), 'task edit');
  assert.equal(await readFile(join(f.repo, '.env'), 'utf8'), 'local');
  assert.equal(f.git('status', '--porcelain'), '');
  await assert.rejects(shareFiles({ ...f.project, share: ['app.json'] }, f.tree), /git ignores/);
  await assert.rejects(shareFiles({ ...f.project, share: ['../escape'] }, f.tree), /inside/);
  await shareFiles({ ...f.project, share: ['.env.missing'] }, f.tree, async text => { events.push(text); });
  assert.ok(events.includes("Couldn't find .env.missing in your checkout to share."));
  await rm(join(f.tree, 'assets'), { recursive: true }); await symlink(join(f.repo, 'assets'), join(f.tree, 'assets'));
  await assert.rejects(shareFiles(f.project, f.tree), /symbolic link/);
});

test('only agent sharing allows a missing shared path that git does not ignore', async t => {
  const f = await repoFixture(t, false), project = { ...f.project, share: ['assets/missing'] };
  await assert.rejects(shareFiles(project, f.tree), /Only paths that git ignores can be shared: assets\/missing/);
  await assert.doesNotReject(shareFiles(project, f.tree, undefined, true));
});

test('agent sharing records the path of a removed leftover', async t => {
  const f = await repoFixture(t, false), project = { ...f.project, share: ['assets/db'] };
  const file = 'assets/db/.env.local', events: string[] = [];
  await writeFile(join(f.tree, file), 'fixture contents');
  await shareFiles(project, f.tree, async text => { events.push(text); }, true);
  await assert.rejects(lstat(join(f.tree, file)), { code: 'ENOENT' });
  assert.deepEqual(events, [`Removed ${file} from the task copy because agents may not read it.`]);
});

test('a protected leftover in a missing shared folder counts as withheld', async t => {
  const f = await repoFixture(t, false), project = { ...f.project, share: ['assets/db'] };
  const file = 'assets/db/.env.local';
  await rm(join(f.repo, 'assets/db'), { recursive: true });
  await writeFile(join(f.tree, file), 'fixture contents');
  assert.equal(await withholdsSharedFiles(project, f.tree), true);
  await shareFiles(project, f.tree, undefined, true);
  await assert.rejects(lstat(join(f.tree, file)), { code: 'ENOENT' });
  assert.ok((await lstat(join(f.tree, 'assets/db/tracked.txt'))).isFile());
  assert.equal(await withholdsSharedFiles(project, f.tree), false);
});

test('agent sharing removes withheld leftovers when shared inputs disappear', async t => {
  const f = await repoFixture(t, false);
  const hidden = 'assets/db/nested/hidden.txt', readable = 'assets/db/readable.txt', tracked = 'assets/db/tracked.txt';
  const project = { ...f.project, share_agents: { [hidden]: false } };
  const folder = { ...project, share: ['assets/db'] };
  await writeFile(join(f.repo, '.gitignore'), '.env*\nassets/db\n');
  await mkdir(join(f.repo, 'assets/db/nested'), { recursive: true });
  for (const file of [hidden, readable]) await writeFile(join(f.repo, file), 'fixture');
  await shareFiles(folder, f.tree);
  await rm(join(f.repo, hidden));
  await writeFile(join(f.tree, '.gitignore'), '.env*\n');

  await shareFiles({ ...folder, share_agents: { ...folder.share_agents, [tracked]: false } }, f.tree, undefined, true);
  await assert.rejects(lstat(join(f.tree, hidden)), { code: 'ENOENT' });
  assert.equal(await readFile(join(f.tree, tracked), 'utf8'), 'tracked');
  assert.ok((await lstat(join(f.tree, readable))).isFile());
  assert.equal(await withholdsSharedFiles(folder), true);

  await writeFile(join(f.repo, hidden), 'fixture');
  await writeFile(join(f.repo, '.env'), 'local');
  await shareFiles(project, f.tree);
  for (const file of ['.env', hidden, readable]) assert.ok((await lstat(join(f.tree, file))).isFile());
  await rm(join(f.repo, '.env'));
  await rm(join(f.repo, 'assets/db'), { recursive: true });

  await shareFiles(project, f.tree, undefined, true);
  for (const file of ['.env', hidden]) await assert.rejects(lstat(join(f.tree, file)), { code: 'ENOENT' });
  assert.ok((await lstat(join(f.tree, readable))).isFile());
  for (const path of project.share) assert.equal(await withholdsSharedFiles({ ...project, share: [path] }), true);
});

test('agent sharing rejects a tracked leftover from a missing shared input', async t => {
  const f = await repoFixture(t, false), file = 'assets/db/birds.db';
  const project = { ...f.project, share: [file], share_agents: { [file]: false } };
  await shareFiles(project, f.tree);
  await rm(join(f.repo, file));
  execFileSync('git', ['-C', f.tree, 'add', '-f', file]);
  await assert.rejects(shareFiles(project, f.tree, undefined, true), (error: Error) => {
    assert.match(error.message, /^A withheld shared file is tracked in the task copy: assets\/db\/birds\.db/);
    assert.match(error.message, /git rm --cached -- .*assets\/db\/birds\.db.*, then choose Try again/);
    assert.equal(stuckReason(`Couldn't get the project ready: ${error.message}`).key, 'withheld-tracked');
    return true;
  });
});

test('agent sharing explains when a withheld shared file is tracked on the base', async t => {
  const f = await repoFixture(t, false), file = 'assets/db/birds.db';
  const project = { ...f.project, share: [file], share_agents: { [file]: false } };
  await shareFiles(project, f.tree);
  f.git('-C', f.tree, 'add', '-f', file);
  f.git('-C', f.tree, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Fixture base tracks shared file');
  const base = f.git('-C', f.tree, 'rev-parse', 'HEAD');
  await assert.rejects(shareFiles(project, f.tree, undefined, { base }), (error: Error) => {
    assert.match(error.message, /This file is tracked on the base branch itself/);
    assert.doesNotMatch(error.message, /Rewrite the task commits/);
    assert.equal(stuckReason(`Couldn't get the project ready: ${error.message}`).key, 'withheld-tracked');
    return true;
  });
});

test('withheld feature history advice identifies local commits', () => {
  const advice = withheldHistoryAdvice('feature/background-assets', 'local');
  assert.match(advice, /only in your local copy/);
  assert.doesNotMatch(advice, /already pushed/);
  assert.match(advice, /cancel this task/);
  assert.match(advice, /password or key/);
});

test("agent sharing for a task rejects a withheld file committed after the task's fork point", async t => {
  const f = await repoFixture(t, false);
  const project = { ...f.project, base: 'main', share: ['assets/db'] };
  const file = 'assets/db/.env.local';
  const git = (...args: string[]) => f.git('-C', f.tree, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', ...args);
  const scanHistory = () => withheldInTaskHistory({ ...project, subdir: 'assets', share: ['db'] }, f.tree, f.base, AbortSignal.timeout(20000));
  assert.deepEqual(await scanHistory(), []);
  await writeFile(join(f.tree, file), 'dummy fixture');
  await writeFile(join(f.tree, 'app.json'), '{"task":true}');
  git('add', '-f', '--', file, 'app.json');
  git('commit', '-qm', 'Add shared leftover and task change');
  const withheldBlob = git('rev-parse', `HEAD:${file}`);
  git('rm', '--cached', '--', file);
  git('commit', '-qm', 'Drop the shared file from the tip');
  assert.deepEqual(await scanHistory(), ['db/.env.local']);
  git('add', '-f', '--', file);
  const task = { base: f.base };
  assert.equal(await withholdsSharedFiles(project, f.tree, task), true);
  assert.match(git('rev-list', '--objects', 'HEAD'), new RegExp(withheldBlob));
  await assert.rejects(shareFiles(project, f.tree, undefined, task), (error: Error) => {
    assert.match(error.message, /^A withheld shared file is tracked in the task copy: assets\/db\/\.env\.local/);
    assert.match(error.message, /Rewrite the task commits so this file is absent from every commit that would land, then choose Try again/);
    assert.doesNotMatch(error.message, /git rm --cached/);
    return true;
  });

  git('reset', '--soft', f.base);
  git('rm', '--cached', '--', file);
  git('commit', '-qm', 'Keep the task change only');
  assert.deepEqual(await scanHistory(), []);
  await shareFiles(project, f.tree, undefined, task);
  git('merge-base', '--is-ancestor', f.base, 'HEAD');
  assert.doesNotMatch(git('rev-list', '--objects', 'HEAD'), new RegExp(withheldBlob));
  assert.equal(git('show', 'HEAD:app.json'), '{"task":true}');
});

test('withheld task history skips base-only changes brought in by a merge', async t => {
  const f = await repoFixture(t, false), file = 'db/withheld-fixture.txt';
  const mergeOnly = 'db/withheld-merge-fixture.txt';
  const project = { ...f.project, subdir: 'assets', share: ['db'], share_agents: { [file]: false, [mergeOnly]: false } };
  const path = join(project.subdir, file);
  const git = (tree: string, ...args: string[]) => f.git('-C', tree, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', ...args);
  await writeFile(join(f.repo, path), 'Base fixture\n');
  git(f.repo, 'add', path);
  git(f.repo, 'commit', '-qm', 'Track shared fixture on base');
  git(f.tree, 'merge', '--ff-only', 'main');
  await writeFile(join(f.tree, 'app.json'), '{"task":true}');
  git(f.tree, 'commit', '-qam', 'Change app in task');
  await writeFile(join(f.repo, path), 'New base fixture\n');
  git(f.repo, 'commit', '-qam', 'Edit shared fixture on base');
  const base = git(f.repo, 'rev-parse', 'HEAD');
  git(f.tree, 'merge', '--no-edit', base);
  const scanHistory = () => withheldInTaskHistory(project, f.tree, base, AbortSignal.timeout(20000));
  assert.deepEqual(await scanHistory(), []);
  const mergePath = join(project.subdir, mergeOnly);
  await writeFile(join(f.tree, mergePath), 'Merge fixture\n');
  git(f.tree, 'add', mergePath);
  git(f.tree, 'commit', '--amend', '--no-edit');
  assert.deepEqual(await scanHistory(), [mergeOnly]);
  await writeFile(join(f.tree, path), 'Task fixture\n');
  git(f.tree, 'commit', '-qam', 'Edit shared fixture in task');
  assert.deepEqual((await scanHistory()).sort(), [file, mergeOnly]);
});

test('missing shared input events are recorded once across callbacks for the same run', async t => {
  const f = await repoFixture(t, false), project = { ...f.project, share: ['.env'] };
  const run = {}, events: string[] = [];
  await shareFiles(project, f.tree, oncePerRun(run, async text => { events.push(text); }));
  await shareFiles(project, f.tree, oncePerRun(run, async text => { events.push(text); }));
  assert.deepEqual(events, ["Couldn't find .env in your checkout to share."]);
});

test('Try-it API chooses modes, streams bounded output, replaces and stops process groups', async t => {
  const f = await repoFixture(t); const { store, json, beforeClose } = await fixture(t);
  const full = "printf 'full\\n'; exec sleep 60";
  const fast = "printf '\\033[32mfast\\033[0m\\n'; exec sleep 60";
  await store.writeProject({ ...f.project, try: [{ name: 'phone', full, fast }] });
  const tasks: Task[] = [];
  for (let i = 0; i < 2; i++) {
    const task = await store.createTask('trial', { title: 'Try', request: '' });
    tasks.push(await store.updateTask(task.id, task => ({ ...task, state: 'ready', worktree: f.tree, base: f.base })));
  }
  beforeClose(async () => { await json(`/api/tasks/${tasks[1].id}/try/stop`, 'POST', {}); });
  const start = (id: string, body = { target: 'phone' }) => json(`/api/tasks/${id}/try`, 'POST', body);
  assert.equal((await start(tasks[0].id)).data.task.trying.mode, 'fast');
  assert.equal((await json('/api/settings/login-item', 'POST', { enabled: true })).status, 409);
  const until = async (check: () => Promise<any>) => { for (let i = 0; i < 1200; i++) { if (await check()) return; await new Promise(r => setTimeout(r, 25)); } assert.fail('Try did not update'); };
  await until(async () => (await store.getTask(tasks[0].id)).trying?.output === 'fast');
  assert.equal(await readFile(join(f.tree, '.env'), 'utf8'), 'local');
  await writeFile(join(f.tree, 'app.json'), '{"changed":true}');
  const second = await start(tasks[1].id);
  assert.equal(second.data.task.trying.mode, 'full'); assert.match(second.data.task.trying.reason, /app.json/);
  await until(async () => (await store.getTask(tasks[0].id)).trying?.running === false);
  await until(async () => (await store.readEvents(tasks[0].id)).some(e => e.text === 'Stopped trying this because you started trying another task.'));
  await until(async () => (await store.getTask(tasks[1].id)).trying?.output.endsWith('full'));
  const savedSteps: string[] = [];
  const updateTask = store.updateTask.bind(store);
  t.mock.method(store, 'updateTask', async (...args: Parameters<typeof updateTask>) => {
    const task = await updateTask(...args);
    if (task.id === tasks[1].id && task.trying?.step) savedSteps.push(task.trying.step);
    return task;
  });
  const stopped = await json(`/api/tasks/${tasks[1].id}/try/stop`, 'POST', {});
  assert.equal(stopped.data.task.trying.step, 'Stopped trying this task.');
  assert.ok(savedSteps.includes('Stopped trying this task.'));
  assert.ok(savedSteps.every(step => !step.startsWith('Failed:')), savedSteps.join('\n'));
  await until(async () => (await store.getTask(tasks[1].id)).trying?.running === false);
  await start(tasks[1].id); await store.transition(tasks[1].id, 'request-changes', 'Change');
  await until(async () => !(await store.getTask(tasks[1].id)).trying?.running);
  assert.equal((await start(tasks[1].id)).status, 409);
  await store.writeProject({ ...f.project, try: [{ name: 'exit', full: "printf 'port={port}\\nlast line\\n'" }] });
  assert.equal((await start(tasks[0].id, { target: 'exit' })).status, 200);
  await until(async () => !(await store.getTask(tasks[0].id)).trying?.running);
  await until(async () => /port=\d+\nlast line/.test((await store.getTask(tasks[0].id)).trying!.output));
  await until(async () => (await store.readEvents(tasks[0].id)).some(e => e.text === 'Try it stopped: last line'));
});

test('Try it drops inherited Foreman settings and honors a setting in the command', async t => {
  const f = await repoFixture(t, false), { store, dir, beforeClose } = await fixture(t, undefined, { inMemory: true });
  const settings = { FOREMAN_DATA: dir, FOREMAN_CACHE: join(dir, 'cache'), FOREMAN_PORT: '14317', FOREMAN_WORKER: 'off', FOREMAN_EXTRA: 'inherited' };
  for (const [key, value] of Object.entries(settings)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const manager = new TryManager(store);
  beforeClose(() => manager.close());
  const fast = "printf 'inherited=<%s><%s><%s><%s><%s>\\n' \"$FOREMAN_DATA\" \"$FOREMAN_CACHE\" \"$FOREMAN_PORT\" \"$FOREMAN_WORKER\" \"$FOREMAN_EXTRA\"; FOREMAN_WORKER=off printenv FOREMAN_WORKER";
  await store.writeProject({ ...f.project, share: [], try: [{ name: 'Environment', fast, full: fast }] });
  const task = await store.createTask('trial', { title: 'Check Try it environment', request: '' });
  await store.updateTask(task.id, current => ({ ...current, state: 'ready', worktree: f.tree, base: f.base }));
  await manager.start(task.id, { target: 'Environment' });
  for (let i = 0; i < 1200 && manager.alive; i++) await new Promise(resolve => setTimeout(resolve, 25));
  const result = (await store.getTask(task.id)).trying!;
  assert.equal(result.mode, 'fast');
  assert.equal(result.exit, 0, result.output);
  assert.match(result.output, /inherited=<><><><><>\noff/);
});

test('Try recovery preserves a pid-less demo run and fails an ordinary run without a command', async t => {
  const { store, beforeClose } = await fixture(t);
  const manager = new TryManager(store);
  beforeClose(() => manager.close());
  const task = await store.createTask('ibird-react', { title: 'Saved Try it run', request: '' });
  const run: NonNullable<Task['trying']> = { running: true, step: 'Building', output: '', since: task.created,
    target: 'Phones', mode: 'full', reason: 'Building for Demo iPhone.' };
  await store.updateTask(task.id, current => ({ ...current, trying: { ...run, demo: true } }));
  await manager.recover();
  assert.deepEqual((await store.getTask(task.id)).trying, { ...run, demo: true });
  await store.updateTask(task.id, current => ({ ...current, trying: run }));
  await manager.recover();
  const failed = (await store.getTask(task.id)).trying!;
  assert.equal(failed.running, false);
  assert.match(failed.step!, /^Failed: Foreman restarted/);
});

test('Try recovery adopts its live group and Stop terminates it', async t => {
  const f = await repoFixture(t), { store, beforeClose } = await fixture(t);
  const { TryManager } = await import('../src/worker/try.ts');
  const { processGroupAlive } = await import('../src/worker/runner.ts');
  await store.writeProject({ ...f.project, try: [{ name: 'phone', full: 'exec sleep 60' }] });
  const task = await store.createTask('trial', { title: 'Recovered Try', request: '' });
  await store.updateTask(task.id, t => ({ ...t, state: 'ready', worktree: f.tree }));
  const first = new TryManager(store), recovered = new TryManager(store);
  beforeClose(async () => { await recovered.close(); await first.close(); });
  const started = await first.start(task.id, { target: 'phone' });
  await recovered.recover();
  assert.equal((await store.getTask(task.id)).trying!.running, true);
  assert.ok(started.trying!.pid && started.trying!.identity); assert.equal(recovered.alive, true);
  await recovered.stop(task.id);
  assert.equal(processGroupAlive(started.trying!.pid!), false);
  assert.equal((await store.getTask(task.id)).trying!.running, false);
});

test('Full builds wait their turn, retain all output and use one incremental folder without a time cap', async t => {
  const f = await repoFixture(t), { store, json, beforeClose } = await fixture(t);
  const command = 'mkdir "$FOREMAN_BUILD_DIR/in-progress" || exit 8; printf "folder=%s\\n" "$FOREMAN_BUILD_DIR"; sleep 0.6; rmdir "$FOREMAN_BUILD_DIR/in-progress"; printf "finished\\n"';
  await store.writeProject({ ...f.project, try: [{ name: 'phone', full: command }] });
  const tasks: Task[] = [];
  for (let i = 0; i < 3; i++) {
    const task = await store.createTask('trial', { title: 'Build', request: '' });
    tasks.push(await store.updateTask(task.id, task => ({ ...task, state: 'ready', worktree: f.tree, base: f.base })));
  }
  beforeClose(async () => { for (const task of tasks) await json(`/api/tasks/${task.id}/try/stop`, 'POST', {}); });
  // Accelerate any reintroduced five-minute timeout. Native builds must never use it.
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => timeout(ms >= 300000 ? 10 : ms));
  const { acquireBuildSlot, heavyLane } = await import('../src/worker/build-queue.ts');
  const { setSchedulerMachineReader } = await import('../src/worker/scheduler-admission.ts');
  const { buildDirectory } = await import('../src/worker/preparation.ts');
  setSchedulerMachineReader(async () => ({ cores: 16, memory: 64 })); t.after(() => setSchedulerMachineReader(idleSchedulerReading));
  const release = await acquireBuildSlot(tasks[0].id, new AbortController().signal, undefined, { shadow: { store, project: 'trial', kind: 'build' }, resource: await buildDirectory(store, await store.getProject('trial')) });
  t.after(release);
  const first = await json(`/api/tasks/${tasks[0].id}/try`, 'POST', { target: 'phone' });
  assert.equal(first.data.task.trying.queued, true);
  assert.match(first.data.task.trying.reason, new RegExp(tasks[0].id));
  const second = await json(`/api/tasks/${tasks[1].id}/try`, 'POST', { target: 'phone' });
  const third = await json(`/api/tasks/${tasks[2].id}/try`, 'POST', { target: 'phone' });
  assert.ok(first.data.task.trying.running);
  assert.equal((await json(`/api/tasks/${tasks[0].id}/try`)).data.run.running, true);
  assert.equal(second.data.task.trying.queued, true);
  assert.match(second.data.task.trying.reason, new RegExp(tasks[0].id));
  assert.equal(third.data.task.trying.queued, true);
  assert.equal(first.data.task.trying.reason, `Waiting for a build for ${tasks[0].id} to release its shared resources.`);
  assert.deepEqual(heavyLane().waiting, tasks.map(task => 'a build for ' + task.id));
  release();
  await json(`/api/tasks/${tasks[2].id}/try/stop`, 'POST', {});
  assert.equal((await store.getTask(tasks[2].id)).trying!.running, false);
  for (let i = 0; i < 200 && (await store.getTask(tasks[1].id)).trying?.running; i++) await new Promise(r => setTimeout(r, 20));
  for (const task of tasks.slice(0, 2)) {
    const value = (await store.getTask(task.id)).trying!;
    assert.equal(value.running, false); assert.equal(value.exit, 0);
    assert.ok(value.duration_ms! >= 500);
    assert.match(await readFile(value.log!, 'utf8'), /finished/);
  }
  const a = (await store.getTask(tasks[0].id)).trying!, b = (await store.getTask(tasks[1].id)).trying!;
  assert.equal(a.output.match(/folder=(.+)/)![1], b.output.match(/folder=(.+)/)![1]);
  assert.ok((await store.getProject('trial')).last_full_build_ms! >= 500);
});

test('stopping the open Try it starts the waiting Try it automatically', async t => {
  const f = await repoFixture(t, false);
  const { store, json, beforeClose } = await fixture(t, undefined, { inMemory: true });
  await store.writeProject({ ...f.project, share: ['assets/db'], xcode_cache: false, try: [
    { name: 'iPhone Duo', full: `printf 'Opening the app on iPhone\niOS Bundled 42ms index.js (10 modules)\n'; exec sleep 60` },
    { name: 'Another target', full: 'echo Second Try it started' },
  ] });
  const tasks: Task[] = [];
  for (const title of ['Develop', 'Earlier queued task', 'Check new code']) {
    const task = await store.createTask('trial', { title, request: '' });
    tasks.push(await store.updateTask(task.id, current => ({ ...current, state: 'ready', worktree: f.tree, base: f.base })));
  }
  const [open, earlier, waiting] = tasks;
  const path = (task: Task) => `/api/tasks/${task.id}/try`;
  beforeClose(async () => { for (const task of tasks) await json(path(task) + '/stop', 'POST', {}); });
  async function waitFor(task: Task, ready: (run: NonNullable<Task['trying']>) => boolean) {
    for (let i = 0; i < 200; i++) {
      const run = (await store.getTask(task.id)).trying;
      if (run && ready(run)) return run;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.fail(`Try it did not update for ${task.title}`);
  }

  assert.equal((await json(path(open), 'POST', { target: 'iPhone Duo', mode: 'full' })).status, 200);
  await waitFor(open, run => Boolean(run.running_since));
  const firstQueued = await json(path(earlier), 'POST', { target: 'iPhone Duo', mode: 'full' });
  assert.equal(firstQueued.data.task.trying.waiting_for, open.id);
  const second = await json(path(waiting), 'POST', { target: 'Another target', mode: 'full' });
  assert.equal(second.status, 200);
  assert.equal(second.data.task.trying.reason, 'Waiting for your open Try it of Develop on iPhone Duo. Stop it to start this one.');
  assert.equal(second.data.task.trying.waiting_for, open.id);
  assert.equal(second.data.task.trying.output, '');
  assert.equal(await readFile(second.data.task.trying.log, 'utf8'), '');
  assert.equal((await store.getTask(open.id)).trying?.running, true);
  assert.equal((await json(path(open) + '/stop', 'POST', { next: waiting.id })).data.task.trying.running, false);
  const run = await waitFor(waiting, run => run.exit === 0);
  assert.match(run.output, /Second Try it started/);
  await waitFor(earlier, run => Boolean(run.running_since));
});

test('Package metadata changes keep the fast path; dependency changes require a full build', async t => {
  const f = await repoFixture(t), { store, json, beforeClose } = await fixture(t);
  await writeFile(join(f.repo, 'package.json'), '{"name":"demo","dependencies":{"native-module":"1"}}');
  f.git('add', 'package.json'); f.git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Package');
  const base = f.git('rev-parse', 'HEAD');
  execFileSync('git', ['-C', f.tree, 'reset', '--hard', base]);
  await store.writeProject({ ...f.project, try: [{ name: 'phone', fast: 'printf fast', full: 'printf full' }] });
  const created = await store.createTask('trial', { title: 'Package', request: '' });
  const task = await store.updateTask(created.id, task => ({ ...task, state: 'ready', worktree: f.tree, base }));
  beforeClose(async () => { await json(`/api/tasks/${task.id}/try/stop`, 'POST', {}); });
  await writeFile(join(f.tree, 'package.json'), '{"name":"renamed","dependencies":{"native-module":"1"}}');
  const fast = await json(`/api/tasks/${task.id}/try`, 'POST', { target: 'phone' });
  assert.equal(fast.data.task.trying.mode, 'fast');
  await json(`/api/tasks/${task.id}/try/stop`, 'POST', {});
  await writeFile(join(f.tree, 'package.json'), '{"name":"renamed","dependencies":{"native-module":"2"}}');
  const full = await json(`/api/tasks/${task.id}/try`, 'POST', { target: 'phone' });
  assert.equal(full.data.task.trying.mode, 'full');
});

test('Leftover build detection finds the holder by folder, recognises Foreman and stops the group', async t => {
  const f = await repoFixture(t);
  const { heldCommand, findBuilds, stopBuild } = await import('../src/worker/command.ts');
  const { processGroupAlive } = await import('../src/worker/runner.ts');
  const folder = join(f.root, 'build-folder');
  const child = heldCommand('exec sleep 60', f.tree, {}); child.stdin.end('start\n');
  t.after(() => { try { process.kill(-child.pid!, 'SIGKILL'); } catch {} });
  const commandModule = await import('../src/worker/command.ts');
  const realPs = commandModule.ps.run;
  let owned = false;
  let referenced = folder;
  commandModule.ps.run = (args, options) => {
    if (args[0] !== '-axo') return realPs(args, options);
    const alive = processGroupAlive(child.pid!);
    return Object.assign(Promise.resolve({ stdout: alive ? `${child.pid} ${child.pid} ${owned ? `foreman-cmd-${child.identity}` : 'external-build'}\n${child.pid! + 1} ${child.pid} xcodebuild -derivedDataPath ${referenced}\n` : '', stderr: '' }), { child });
  };
  t.after(() => { commandModule.ps.run = realPs; });
  referenced = folder + '-other'; assert.deepEqual(await findBuilds(folder), []); referenced = folder;
  assert.deepEqual((await findBuilds(folder)).map(build => build.owned), [false]);
  owned = true;
  assert.deepEqual((await findBuilds(folder)).map(build => build.owned), [true]);
  await stopBuild(folder, child.pid!);
  assert.equal(processGroupAlive(child.pid!), false);
  await assert.rejects(stopBuild(folder, child.pid!), /no longer/);
});

test('The machine queue spans Foreman processes and retains an orphan build until its group stops', async t => {
  const f = await repoFixture(t);
  const script = join(f.root, 'machine-build.mjs');
  const queueURL = new URL('../src/worker/build-queue.ts', import.meta.url).href;
  const commandURL = new URL('../src/worker/command.ts', import.meta.url).href;
  const storeURL = new URL('../src/core/store.ts', import.meta.url).href;
  const schedulerURL = new URL('../src/worker/scheduler-admission.ts', import.meta.url).href;
  await writeFile(script, `
import { acquireBuildSlot, markBuildPid } from ${JSON.stringify(queueURL)};
import { heldCommand } from ${JSON.stringify(commandURL)};
import { ForemanStore } from ${JSON.stringify(storeURL)};
import { liveScheduler } from ${JSON.stringify(schedulerURL)};
const id = process.argv[2];
const store = await ForemanStore.open('data-' + id, { watch: false, cache: 'cache-' + id });
liveScheduler(store, async () => ({ cores: 16, memory: 64 }));
const release = await acquireBuildSlot(id, new AbortController().signal, undefined, {
  shadow: { store, project: 'trial', kind: 'build' }, resource: 'shared-build-folder',
  onWait: reason => console.log('waiting:' + reason),
});
if (id === 'first') {
  const child = heldCommand('exec sleep 60', process.cwd(), process.env);
  // No verifiable identity: another Foreman must wait instead of guessing who owns this group.
  await markBuildPid(child.pid);
  child.stdin.end('start\\n');
  console.log('group:' + child.pid);
}
console.log('acquired:' + id);
await new Promise(resolve => process.stdin.once('data', resolve));
await release();
store.close();
`);
  const children: ReturnType<typeof spawn>[] = [];
  let group: number | undefined;
  t.after(() => { for (const child of children) child.kill('SIGKILL'); if (group) try { process.kill(-group, 'SIGKILL'); } catch {} });
  const start = (id: string) => {
    const child = spawn(process.execPath, [script, id], { cwd: f.root, env: { ...process.env, FOREMAN_BUILD_LOCK_DIR: join(f.root, 'machine-lock') }, stdio: ['pipe', 'pipe', 'pipe'] });
    children.push(child); let output = '';
    child.stdout!.on('data', chunk => { output += chunk; }); child.stderr!.on('data', chunk => { output += chunk; });
    return { child, output: () => output };
  };
  const until = async (check: () => boolean) => { for (let i = 0; i < 1500; i++) { if (check()) return; await new Promise(r => setTimeout(r, 20)); } assert.fail('The machine build queue did not update.'); };
  const first = start('first'); await until(() => first.output().includes('acquired:first'));
  group = Number(first.output().match(/group:(\d+)/)![1]);
  const stateFile = join(f.root, 'machine-lock', 'state.json');
  const { holders } = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.equal(holders.length, 1);
  assert.equal(holders[0].owner, first.child.pid); assert.equal(holders[0].build_pid, group);
  // A crash halfway through updating ownership must leave the last snapshot readable.
  await writeFile(join(f.root, 'machine-lock', 'state.tmp'), 'interrupted update');
  const second = start('second'); await until(() => second.output().includes('waiting:Waiting for a build for first to release its shared resources.'));
  first.child.kill('SIGKILL');
  await until(() => first.child.exitCode !== null || first.child.signalCode !== null);
  await new Promise(r => setTimeout(r, 200));
  assert.equal(second.output().includes('acquired:second'), false);
  process.kill(-group, 'SIGTERM');
  await until(() => second.output().includes('acquired:second'));
  second.child.stdin!.end('release\n');
  await until(() => second.child.exitCode === 0);
});

test('A cache retry does not count the failed attempt in build times', async t => {
  const f = await repoFixture(t, false), { store, beforeClose } = await fixture(t);
  // The server fixture points the seeded project at the data root, which contains the cache.
  await store.writeProject({ ...await store.getProject('ibird-react'), repo: f.repo });
  const manager = new TryManager(store); beforeClose(() => manager.close());
  await writeFile(join(f.tree, 'compile.sh'), `case "$XCODE_XCCONFIG_FILE" in
  */foreman.xcconfig) sleep 0.6; echo 'error: CAS error encountered during compilation: corrupt object'; echo '** BUILD FAILED **'; exit 65;;
esac
echo finished
`);
  const full = '/bin/sh compile.sh';
  await store.writeProject({ ...f.project, share: [], try: [{ name: 'iPhone', full }] });
  const task = await store.createTask('trial', { title: 'Time a simulator retry', request: '' });
  await store.updateTask(task.id, current => ({ ...current, state: 'ready', base: f.base, worktree: f.tree }));
  await manager.start(task.id, { target: 'iPhone', mode: 'full', force: true });
  for (let i = 0; i < 1200 && manager.alive; i++) await new Promise(resolve => setTimeout(resolve, 25));
  const result = (await store.getTask(task.id)).trying!;
  assert.equal(result.running, false, result.output);
  assert.equal(result.exit, 0, result.output);
  assert.equal((await store.readEvents(task.id)).filter(event => event.text.startsWith(cacheRetryMarker)).length, 1);
  const builds = JSON.parse(await readFile(await store.path('projects', 'trial', 'native-builds.json'), 'utf8'));
  for (const ms of [result.duration_ms, (await store.getProject('trial')).last_full_build_ms, builds.iPhone.ms]) {
    assert.ok(Number.isInteger(ms) && ms! >= 0 && ms! < 600, `Expected only the retry time, got ${ms}`);
  }
});

test('Fixed build copies preserve task trees, reuse preparation, fingerprint installed apps and stay project-specific', async t => {
  const f = await repoFixture(t), { store } = await fixture(t);
  const { TryManager } = await import('../src/worker/try.ts');
  const { taskTree, buildCopyPath, nativeBuilds, buildSpeed } = await import('../src/worker/build-copy.ts');
  const manager = new TryManager(store); t.after(() => manager.close());
  await writeFile(join(f.repo, '.gitignore'), '.env*\nassets/db/*.db\nnode_modules/\n');
  await mkdir(join(f.repo, 'ios'), { recursive: true });
  await writeFile(join(f.repo, 'ios/x.m'), 'base native');
  await writeFile(join(f.repo, 'package.json'), '{"name":"demo"}');
  await writeFile(join(f.repo, 'package-lock.json'), '{}');
  f.git('add', '.'); f.git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Native inputs');
  const base = f.git('rev-parse', 'HEAD');
  execFileSync('git', ['-C', f.tree, 'reset', '--hard', base]);
  const tree2 = join(f.root, 'second'); f.git('worktree', 'add', '--detach', tree2, base);
  const counter = join(f.root, 'installs');
  const full = 'pwd; cat app.json extra.txt; mkdir -p "$FOREMAN_BUILD_DIR"; touch "$FOREMAN_BUILD_DIR/product"';
  const project = { ...f.project, prepare: { install_command: `mkdir -p node_modules; echo install >> '${counter}'` }, try: [{ name: 'phone', full, fast: 'printf fast' }] };
  await store.writeProject(project);
  const makeTask = async (tree: string, projectId = 'trial') => {
    const task = await store.createTask(projectId, { title: 'Build copy', request: '' });
    return store.updateTask(task.id, task => ({ ...task, state: 'ready', worktree: tree, base }));
  };
  const first = await makeTask(f.tree), second = await makeTask(tree2);
  const run = async (id: string, force = true) => {
    await manager.start(id, { target: 'phone', mode: force ? 'full' : undefined, force });
    for (let i = 0; i < 2400 && (manager.alive || (await store.getTask(id)).trying?.running); i++) await new Promise(resolve => setTimeout(resolve, 25));
    const result = (await store.getTask(id)).trying!;
    assert.equal(result.running, false, result.output); assert.equal(result.exit, 0, result.output);
    return result;
  };
  for (const tree of [f.tree, tree2]) {
    await writeFile(join(tree, 'app.json'), '{"uncommitted":true}');
    await writeFile(join(tree, 'extra.txt'), 'untracked contents');
  }
  const one = await run(first.id), copy = await buildCopyPath(store, project);
  assert.equal(one.cwd, await realpath(copy)); assert.match(one.output, /untracked contents/);
  assert.deepEqual(await taskTree(copy, AbortSignal.timeout(20000)), await taskTree(f.tree, AbortSignal.timeout(20000)));
  assert.equal((await buildSpeed(store, project)).last.clean, true);
  const two = await run(second.id);
  assert.equal(two.cwd, await realpath(copy)); assert.match(two.output, /Reused packages and pods/);
  assert.equal((await readFile(counter, 'utf8')).trim().split('\n').length, 1);
  assert.equal((await buildSpeed(store, project)).last.clean, false);
  await writeFile(join(tree2, 'package-lock.json'), '{"changed":true}');
  await run(second.id);
  assert.equal((await readFile(counter, 'utf8')).trim().split('\n').length, 2);
  const fast = await run(second.id, false);
  assert.equal(fast.mode, 'fast'); assert.equal(fast.cwd, await realpath(tree2)); assert.equal(fast.reason, 'Starting the test copy');
  await writeFile(join(tree2, 'ios/x.m'), 'different native');
  const changed = await run(second.id, false);
  assert.equal(changed.mode, 'full'); assert.match(changed.reason, /ios\/x.m/);
  assert.ok((await nativeBuilds(store, project)).phone.hash);
  const other = { ...project, id: 'another', name: 'Another' }; await store.writeProject(other);
  const third = await makeTask(tree2, other.id), three = await run(third.id);
  assert.equal(three.cwd, await realpath(await buildCopyPath(store, other))); assert.notEqual(three.cwd, copy);
  const { repairBuild } = await import('../src/server/builds.ts');
  const { buildSlotBusy } = await import('../src/worker/build-queue.ts');
  for (let i = 0; i < 100 && buildSlotBusy(); i++) await new Promise(resolve => setTimeout(resolve, 25));
  await repairBuild(store, manager, second.id, { action: 'clear' });
  assert.equal(await lstat(copy).catch(() => undefined), undefined);
  assert.deepEqual(await nativeBuilds(store, project), {});
  assert.equal((await buildSpeed(store, project)).next.clean, true);
});


test('simulator status distinguishes installed development, missing, changed native inputs and release', () => {
  assert.equal(simulatorStatus('development').status, 'ready');
  assert.equal(simulatorStatus('missing').status, 'build');
  assert.equal(simulatorStatus('development', 'Native files changed.').reason, 'Native files changed.');
  assert.equal(simulatorStatus('development', 'Native files changed.').status, 'build');
  assert.equal(simulatorStatus('release').status, 'blocked');
});

test('simulator readiness checks the installed build against the task base native history', async t => {
  const { simulatorNativeHistory } = await import('../src/worker/try-simulator.ts');
  const { nativeFingerprint } = await import('../src/worker/build-copy.ts');
  const { root, repo, tree, project, git } = await repoFixture(t, false);
  const target = { name: 'iPhone Duo', full: 'just sim-duo', fast: 'expo start' };
  const signal = AbortSignal.timeout(5000);
  const expo = { platforms: ['ios'], ios: { bundleIdentifier: 'test.app' } };
  await writeFile(join(repo, 'app.json'), JSON.stringify({ expo }));
  git('add', '--', 'app.json');
  const commit = (date: string, message: string) => {
    git('add', '--', 'pnpm-lock.yaml');
    execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', message],
      { env: { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } });
    return git('rev-parse', 'HEAD');
  };
  await writeFile(join(repo, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
  const original = commit('2026-12-01T12:00:00Z', 'Original lockfile');
  const olderBuild = await nativeFingerprint(project, target, repo, signal);
  await writeFile(join(repo, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n# ExpoSecureStore\n');
  const base = commit('2026-12-06T12:00:00Z', 'Add native module');
  const task = { worktree: tree, base } as Task;
  git('-C', tree, 'checkout', '--detach', base);
  const old = { identity: 'old', builtAt: Date.parse('2026-12-03T12:00:00Z') };
  const check = (app: { identity: string; builtAt?: number }, taskBase = base) =>
    simulatorNativeHistory?.(project, { ...task, base: taskBase }, tree, target, app, signal) ?? Promise.resolve(undefined);
  const history = check(old);
  const stale = simulatorStatus('development', await history);
  assert.equal(stale.status, 'build');
  assert.equal(check(old), history);
  assert.match(stale.reason, /native code changed.*pnpm-lock\.yaml/);
  assert.ok(stale.reason.includes(new Date(old.builtAt).toLocaleString()));
  assert.equal(simulatorStatus('development', await check(old, original)).status, 'ready');
  assert.equal(simulatorStatus('development', await check({ identity: 'new', builtAt: Date.parse('2026-12-07T12:00:00Z') })).status, 'ready');
  assert.match((await check({ identity: 'unknown' }))!, /could not check/);
  assert.match((await check({ identity: 'too-old', builtAt: Date.parse('2026-11-30T12:00:00Z') }))!, /could not check/);

  const app = join(root, 'Containers/Bundle/Application/install/Trial.app');
  await mkdir(app, { recursive: true });
  await writeFile(join(app, 'Info.plist'), `<plist version="1.0"><dict>
    <key>CFBundleIdentifier</key><string>test.app</string>
    <key>CFBundleExecutable</key><string>Trial</string>
    <key>CFBundleURLTypes</key><array><dict><key>CFBundleURLSchemes</key><array><string>exp+trial</string></array></dict></array>
  </dict></plist>`);
  const writeBinary = async (name: string, date: number) => {
    await writeFile(join(app, name), 'test binary');
    await utimes(join(app, name), new Date(date), new Date(date));
  };
  await writeBinary('Trial', old.builtAt);
  const list = async () => JSON.stringify({ devices: { 'runtime.iOS-26': [{ name: target.name, dataPath: root }] } });
  const lookup: typeof simulatorTarget = (entry, cwd) => simulatorTarget(entry, cwd, list);
  const store = new ForemanStore(join(root, 'data'));
  t.mock.method(store, 'getTask', async () => task);
  t.mock.method(store, 'getProject', async () => ({ ...project, try: [target] }));
  const manager = new TryManager(store, undefined, lookup);
  t.after(() => manager.close());
  const readiness = async () => {
    const [row] = await manager.targets('readiness');
    assert.ok(row && 'needsNativeBuild' in row);
    return row;
  };
  const installed = await lookup(target, tree);
  assert.ok(installed?.identity);
  assert.equal(installed.builtAt, old.builtAt);
  const projectData = join(store.root, 'projects', project.id);
  await mkdir(projectData, { recursive: true });
  const record = (build: typeof olderBuild) => writeFile(join(projectData, 'native-builds.json'), JSON.stringify({ [target.name]: build }));
  assert.equal((await readiness()).status, 'build');
  const currentBuild = await nativeFingerprint(project, target, tree, signal);
  await record({ ...currentBuild, simulatorIdentity: installed.identity });
  assert.equal((await readiness()).status, 'ready');

  const rebuiltAt = Date.parse('2026-12-07T12:00:00Z');
  await writeBinary('Trial.debug.dylib', rebuiltAt);
  assert.equal((await lookup(target, tree))?.builtAt, rebuiltAt);
  assert.equal((await readiness()).status, 'ready');
  await record(olderBuild);
  const legacy = await readiness();
  assert.equal(legacy.status, 'build');
  assert.match(legacy.reason, /Native inputs differ from the last build: pnpm-lock\.yaml/);
  await writeFile(join(tree, 'app.json'), JSON.stringify({ expo: { ...expo, name: 'Task app' } }));
  await record(await nativeFingerprint(project, target, tree, signal));
  assert.match((await readiness()).reason, /This task changed native files \(app\.json\)/);
});

test('a fast simulator start saves Starting the app and never Building', async t => {
  const f = await repoFixture(t, false), { store, beforeClose } = await fixture(t, undefined, { inMemory: true });
  const lookup: typeof simulatorTarget = async () => ({
    installed: 'development', identity: 'trial', builtAt: Date.now(), bundle: 'test.app', scheme: 'trial',
    device: { name: 'iPhone', udid: 'trial', dataPath: f.root, state: 'Booted' },
  });
  const manager = new TryManager(store, undefined, lookup);
  beforeClose(() => manager.close());
  await store.writeProject({ ...f.project, share: [], try: [{ name: 'iPhone', fast: 'printf fast', full: 'printf full' }] });
  const task = await store.createTask('trial', { title: 'Fast simulator start', request: '' });
  await store.updateTask(task.id, current => ({ ...current, state: 'ready', worktree: f.tree, base: f.base }));
  const savedSteps: string[] = [];
  const updateTask = store.updateTask.bind(store);
  t.mock.method(store, 'updateTask', async (...args: Parameters<typeof updateTask>) => {
    const saved = await updateTask(...args);
    if (saved.id === task.id && saved.trying?.step) savedSteps.push(saved.trying.step);
    return saved;
  });
  await manager.start(task.id, { target: 'iPhone', mode: 'fast' });
  for (let i = 0; i < 1200 && manager.alive; i++) await new Promise(resolve => setTimeout(resolve, 25));
  const run = (await store.getTask(task.id)).trying!;
  assert.equal(run.mode, 'fast');
  assert.equal(run.exit, 0, run.output);
  assert.ok(savedSteps.includes('Starting the app'), savedSteps.join('\n'));
  assert.ok(!savedSteps.includes('Building'), savedSteps.join('\n'));
});

test('a quick simulator run reporting a missing native module is not Confirmed', () => {
  const confirmed_at = '2026-12-23T12:00:00Z';
  const task = { id: 'old-simulator-app', state: 'ready', trying: {
    target: 'iPhone', mode: 'fast', running: true, verification: 'confirmed', confirmed_at,
    output: "iOS Bundled 42ms index.js (3 modules)\nERROR Cannot find native module 'ExpoSecureStore'\n",
  } };
  const render = () => tryHtml(task, { try: [{ name: 'iPhone' }] }, { esc: String, webLinks: String, folderPath: String, pending: false });
  assert.doesNotMatch(render(), /Confirmed|The app loaded this task/);
  assert.match(render(), /The installed app is too old for this code/);
  assert.match(render(), /class="primary"[^>]*data-mode="full"[^>]*>Full build/);
  task.trying.verification = 'native-missing';
  task.trying.output = 'Later Metro output';
  assert.doesNotMatch(render(), /Confirmed/);
  assert.match(render(), /The installed app is too old for this code/);
});

test('simulator selection uses exact device names in wrapped full and fast commands', async t => {
  const tree = await mkdtemp(join(tmpdir(), 'foreman-try-target-'));
  t.after(() => rm(tree, { recursive: true, force: true }));
  await writeFile(join(tree, 'app.json'), JSON.stringify({ expo: { ios: { bundleIdentifier: 'test.app' } } }));
  await writeFile(join(tree, 'justfile'), 'sim-phone:\n    npm run ios:phone\n');
  await writeFile(join(tree, 'package.json'), JSON.stringify({ scripts: { 'ios:phone': 'bash scripts/run-ios-device.sh "iPhone 17 Pro Max"' } }));
  const list = async () => JSON.stringify({ devices: { 'runtime.iOS-26': [
    'iPhone 17 Pro Max', 'iPhone 17', 'iPad Pro 11-inch (M5)', 'iPad Air',
  ].map((name, i) => ({ name, dataPath: join(tree, String(i)) })) } });
  assert.equal((await simulatorTarget({ name: 'iPhone', full: "zsh -lc 'just sim-phone'" }, tree, list))?.installed, 'missing');
  assert.equal((await simulatorTarget({ name: 'iPad', full: "zsh -lic 'just sim-ipad'",
    fast: 'zsh -lic \'./try-fast.sh "iPad Pro 11-inch (M5)"\'' }, tree, list))?.installed, 'missing');
});

test('an unknown simulator installation has no launch details or install evidence', async () => {
  const unknown = await simulatorTarget({ name: 'iPhone', full: 'expo run:ios' }, '.', false);
  assert.equal(unknown?.identity, undefined);
  assert.equal(unknown?.device, undefined);
  assert.equal(unknown?.scheme, undefined);
  assert.equal(newSimulatorRelease(unknown, { installed: 'release', identity: 'another app' }), undefined);
  assert.equal(unknown?.installed, 'unknown');
});

test('opening the simulator app does not confirm a task until Metro serves its iOS bundle', async () => {
  const target = { device: { udid: 'test', state: 'Booted' }, scheme: 'exp+test', port: 8123 };
  const session = new AbortController();
  let opened = false, output = '';
  const services = {
    fetch: async (url: Parameters<typeof fetch>[0]) => {
      assert.equal(url, 'http://127.0.0.1:8123/status');
      return new Response('packager-status:running');
    },
    open: async (_device: unknown, _scheme: string, _port: number, _signal: AbortSignal, opening: () => void) => opening(),
    delay: async () => { throw new Error('No bundle was served'); },
  };
  await assert.rejects(confirmTaskBundle(target, session.signal, () => { opened = true; }, () => output, services), /No bundle was served/);
  assert.ok(opened);
  const confirmed = await confirmTaskBundle(target, session.signal, () => { output = 'iOS Bundled 42ms index.js (3 modules)\n'; }, () => output, services);
  assert.ok(Number.isFinite(Date.parse(confirmed)));
  await assert.rejects(confirmTaskBundle(target, session.signal, () => {
    output += "ERROR Cannot find native module 'ExpoSecureStore'\n";
  }, () => output, services), /Cannot find native module/);
});

function physical(id: string, name: string, tunnel = 'connected', pairing = 'paired', reality = 'physical') {
  return { identifier: 'core-' + id, hardwareProperties: { reality, udid: id, marketingName: 'iPhone' },
    deviceProperties: { name }, connectionProperties: { pairingState: pairing, tunnelState: tunnel } };
}

async function fakeDevices(t: test.TestContext, devices: ReturnType<typeof physical>[], locks: Record<string, boolean>, failInstall = '') {
  const root = await mkdtemp(join(tmpdir(), 'foreman-fake-devices-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const xcrun = join(root, 'fake-xcrun'), log = join(root, 'calls');
  await writeFile(xcrun, `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
const id = args[args.indexOf('--device') + 1];
const output = result => fs.writeFileSync(args.at(-1), JSON.stringify({ result }));
if (args[0] === 'template') {
  const app = path.join(process.env.FOREMAN_BUILD_DIR, 'Build/Products/Debug-iphoneos/Demo App.app');
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(app, 'Info.plist'), '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>test.demo</string></dict></plist>');
} else if (args[1] === 'list') output({ devices: ${JSON.stringify(devices)} });
else if (args[2] === 'info') {
  const locked = ${JSON.stringify(locks)}[id];
  if (locked === undefined) process.exit(1);
  output({ passcodeRequired: locked });
} else if (args[2] === 'install') {
  if (!fs.existsSync(path.join(args.at(-1), 'Info.plist'))) process.exit(2);
  if (id === ${JSON.stringify(failInstall)}) { console.error('The device is locked.'); process.exit(1); }
} else if (args[2] !== 'process' || args.at(-1) !== 'test.demo') process.exit(3);
`, { mode: 0o700 });
  return { detector: new TryDevices(xcrun), template: { name: 'Device template', full: `'${xcrun}' template "{device}"` },
    calls: async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[]) };
}

test('connected devices are listed with plain states', async t => {
  const { detector, template, calls } = await fakeDevices(t, [
    physical('a', 'Phone'), physical('b', 'Tablet'), physical('c', 'New phone', 'connected', 'unpaired'), physical('d', 'Offline', 'disconnected'),
  ], { a: false, b: true });
  const { store } = await fixture(t);
  const project = await store.getProject('ibird-react');
  await store.writeProject({ ...project, try: [template, { name: 'Simulator', full: 'true' }] });
  const task = await store.createTask(project.id, { title: 'Try devices', request: '' });
  const manager = new TryManager(store, detector); t.after(() => manager.close());
  const entries = await manager.targets(task.id);
  assert.deepEqual(entries.map(d => 'name' in d && d.name), ['Simulator', 'Phone', 'Tablet', 'New phone', 'Offline']);
  assert.deepEqual((await detector.list()).map(d => [d.status, d.pickable]), [
    ['ready', true], ['locked', true], ['not trusted', false], ['not reachable', false],
  ]);
  assert.equal((await calls()).filter(args => args[1] === 'list').length, 1);
  assert.ok(tryTargets([template]));
  assert.ok(!tryTargets([template, { ...template, name: 'Other devices' }]));
  assert.ok(!tryTargets([{ ...template, fast: 'true' }]));
  assert.ok(!tryTargets([{ ...template, clean_flag: true }]));
});

test('unavailable and simulator devices are not offered', async t => {
  const { detector, calls } = await fakeDevices(t, [
    physical('sim', 'Simulator', 'connected', 'paired', 'simulated'), physical('off', 'Unavailable', 'unavailable'), physical('phone', 'My phone'),
  ], { phone: false });
  assert.deepEqual((await detector.list()).map(d => d.id), ['phone']);
  assert.deepEqual((await calls()).filter(args => args.includes('lockState')).map(args => args[5]), ['phone']);
});

test('a failed lock check never shows a device as ready', async t => {
  const { detector } = await fakeDevices(t, [physical('a', 'Phone'), physical('b', 'Tablet', 'connected', 'unpaired')], {});
  assert.deepEqual((await detector.list()).map(d => [d.status, d.pickable]), [['could not check', true], ['not trusted', false]]);
  await assert.rejects(detector.select(['b']), /Tablet does not trust this Mac/);
});

async function installOnDevices(t: test.TestContext, ids: string[], failInstall = '') {
  const fake = await fakeDevices(t, [physical('a', 'My phone'), physical('b', 'My tablet'), physical('c', 'Spare phone')], { a: false, b: false, c: false }, failInstall);
  const f = await repoFixture(t);
  let manager: TryManager;
  const { json, store, beforeClose } = await fixture(t, store => ({ trying: manager = new TryManager(store, fake.detector) }));
  beforeClose(() => manager.close());
  await store.writeProject({ ...f.project, try: [fake.template] });
  const task = await store.createTask(f.project.id, { title: 'Install a device build', request: '' });
  await store.updateTask(task.id, task => ({ ...task, state: 'ready', base: f.base, worktree: f.tree }));
  await assert.rejects(manager!.start(task.id, { devices: ids }, false), /Only the owner/);
  const path = `/api/tasks/${task.id}/try`;
  assert.equal((await json(path, 'POST', { target: fake.template.name })).status, 409);
  const start = await json(path, 'POST', { devices: ids });
  assert.equal(start.status, 200);
  assert.equal(start.data.task.trying.mode, 'full');
  for (let i = 0; i < 1200 && (await store.getTask(task.id)).trying?.running; i++) await new Promise(r => setTimeout(r, 25));
  const result = (await store.getTask(task.id)).trying!;
  assert.equal(result.running, false, result.output);
  return { result, calls: (await fake.calls()).filter(args => !args.includes('--json-output')) };
}

test('two devices install in turn with per-device progress', async t => {
  const { result, calls } = await installOnDevices(t, ['b', 'a']);
  assert.equal(result.exit, 0, result.output);
  assert.equal(result.step, 'Done');
  assert.deepEqual(result.devices?.map(d => [d.id, d.status]), [['b', 'installed'], ['a', 'installed']]);
  assert.deepEqual(calls[0], ['template', 'b']);
  assert.deepEqual(calls[1].slice(0, -1), ['devicectl', 'device', 'install', 'app', '--device', 'a']);
  assert.match(calls[1].at(-1)!, /Debug-iphoneos\/Demo App\.app$/);
  assert.deepEqual(calls.slice(2), [['devicectl', 'device', 'process', 'launch', '--device', 'a', 'test.demo']]);
});

test('a compile failure stays a build failure when a selected device is offline', async t => {
  const f = await repoFixture(t, false);
  const fake = await fakeDevices(t, [physical('a', 'Phone'), physical('b', 'Tablet', 'disconnected')], { a: false });
  const store = await ForemanStore.open(join(f.root, 'data'), { watch: false, cache: join(f.root, 'cache') });
  const manager = new TryManager(store, fake.detector);
  try {
    const settings = await store.readSettings();
    await store.writeSettings({ ...settings, worker: { ...settings.worker, worktree_root: join(f.root, 'worktrees') } });
    const error = 'error: Missing expression';
    const full = `echo '{device}: ${error}'; echo '** BUILD FAILED **'; exit 65`;
    await store.writeProject({ ...f.project, share: [], try: [{ ...fake.template, full }] });
    const task = await store.createTask(f.project.id, { title: 'Compile for selected devices', request: '' });
    await store.updateTask(task.id, current => ({ ...current, state: 'ready', base: f.base, worktree: f.tree }));
    await manager.start(task.id, { devices: ['b', 'a'] });
    for (let i = 0; i < 1200 && (await store.getTask(task.id)).trying?.running; i++) await new Promise(r => setTimeout(r, 25));
    const result = (await store.getTask(task.id)).trying!;
    assert.equal(result.step, 'Build failed', result.output);
    assert.equal(result.build_failure, 'a: ' + error);
    assert.deepEqual(result.devices?.map(d => [d.status, d.message]), [
      ['failed', 'Tablet is not reachable. Reconnect it and try again.'],
      ['failed', 'Phone was not attempted because the build failed.'],
    ]);
  } finally {
    try { await manager.close(); }
    finally { store.close(); }
  }
});

test('only a clean device install adds the flag and full runs record their build times', async t => {
  const f = await repoFixture(t);
  const fake = await fakeDevices(t, [physical('a', 'Phone')], { a: false });
  const { store, json, beforeClose } = await fixture(t);
  const manager = new TryManager(store, fake.detector);
  beforeClose(() => manager.close());
  const target = { ...fake.template, full: 'FOREMAN_BUILD_DIR=ios/build ' + fake.template.full, clean_flag: '--clean' };
  await store.writeProject({ ...f.project, try: [target] });
  const task = await store.createTask(f.project.id, { title: 'Time device builds', request: '' });
  await store.updateTask(task.id, task => ({ ...task, state: 'ready', base: f.base, worktree: f.tree }));
  for (const body of [{ devices: ['a'] }, { devices: ['a'] }, { devices: ['a'], clean: true }]) {
    await manager.start(task.id, body);
    for (let i = 0; i < 1200 && manager.alive; i++) await new Promise(r => setTimeout(r, 25));
    const result = (await store.getTask(task.id)).trying!;
    assert.equal(result.running, false, result.output);
    assert.equal(result.exit, 0, result.output);
  }
  assert.deepEqual((await fake.calls()).filter(args => args[0] === 'template'), [['template', 'a'], ['template', 'a'], ['template', 'a', '--clean']]);
  const times = JSON.parse(await readFile(await store.path('projects', f.project.id, 'build-times.json'), 'utf8'))[fake.template.name];
  assert.equal(times.length, 3);
  for (const [i, clean] of [true, false, true].entries()) {
    const { ms, at, ...entry } = times[i];
    assert.ok(Number.isInteger(ms) && ms >= 0);
    assert.ok(Number.isFinite(Date.parse(at)));
    assert.deepEqual(entry, { clean, commit: f.base, outcome: 'ok' });
  }
  const { data } = await json('/api/projects/trial?view=task&try=1');
  assert.deepEqual(data.build_times[fake.template.name], { last: times[2], clean: times[2], incremental: times[1] });
});

test('device start returns before preparation finishes and saves the preparation failure', async t => {
  const f = await repoFixture(t);
  const fake = await fakeDevices(t, [physical('a', 'Phone')], { a: false });
  const { store, beforeClose } = await fixture(t);
  const manager = new TryManager(store, fake.detector);
  beforeClose(() => manager.close());
  const marker = join(f.root, 'continue');
  // Bound the wait so a regression in start() fails the test instead of hanging.
  const setup = `touch '${marker}.entered'; i=0; while [ ! -f '${marker}' ] && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done; echo 'Device setup failed'; exit 1`;
  await store.writeProject({ ...f.project, setup, try: [fake.template] });
  const task = await store.createTask(f.project.id, { title: 'Device preparation', request: '' });
  await store.updateTask(task.id, t => ({ ...t, base: f.base, worktree: f.tree, state: 'ready' }));
  const started = await manager.start(task.id, { devices: ['a'] });
  assert.equal(started.trying?.step, 'Waiting to start');
  assert.equal(started.trying?.running, true);
  for (let i = 0; i < 1200 && !await lstat(marker + '.entered').catch(() => false); i++) await new Promise(r => setTimeout(r, 25));
  assert.equal((await store.getTask(task.id)).trying?.step, 'Preparing the copy');
  await writeFile(marker, '');
  for (let i = 0; i < 1200 && (await store.getTask(task.id)).trying?.running; i++) await new Promise(r => setTimeout(r, 25));
  const result = (await store.getTask(task.id)).trying!;
  assert.equal(result.running, false);
  assert.match(result.step!, /^Failed: .*Device setup failed/s);
});

test('a device install logs each phase before project setup finishes', async t => {
  const f = await repoFixture(t, false);
  const fake = await fakeDevices(t, [physical('a', 'Phone')], { a: false });
  const store = await ForemanStore.open(join(f.root, 'data'), { watch: false });
  const settings = await store.readSettings();
  await store.writeSettings({ ...settings, worker: { ...settings.worker, worktree_root: join(f.root, 'worktrees') } });
  const manager = new TryManager(store, fake.detector);
  const marker = join(f.root, 'continue');
  const setup = `touch '${marker}.entered'; i=0; while [ ! -f '${marker}' ] && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done`;
  await store.writeProject({ ...f.project, share: ['assets/db'], setup, try: [fake.template] });
  const task = await store.createTask(f.project.id, { title: 'Device preparation progress', request: '' });
  await store.updateTask(task.id, t => ({ ...t, base: f.base, worktree: f.tree, state: 'ready' }));
  try {
    await manager.start(task.id, { devices: ['a'] });
    for (let i = 0; i < 1200 && !await lstat(marker + '.entered').catch(() => false); i++) await new Promise(r => setTimeout(r, 25));
    await lstat(marker + '.entered');
    const run = (await store.getTask(task.id)).trying!;
    assert.equal(run.step, 'Preparing the copy');
    const log = await readFile(run.log!, 'utf8');
    const phases = ["Preparing this task's copy.", 'Sharing project files into the copy.',
      "Making Foreman's build copy (first time, slower).", 'Checking whether the copy needs repairs.'];
    assert.deepEqual(log.split('\n').filter(line => phases.includes(line)), phases);
    assert.ok(log.startsWith(run.output + '\n'));
  } finally {
    await writeFile(marker, '');
    try { await manager.close(); }
    finally { store.close(); }
  }
});

test('device progress names build blockers, competing work and preparation phases', () => {
  const buildWait = 'Waiting for a build for react-0160 to release its shared resources.';
  const work = ['research for foreman-0470'];
  assert.equal(waitPhase(buildWait, work).step, 'Waiting for a build for react-0160');
  assert.match(waitPhase(buildWait, work).line, /Other work running: research for foreman-0470/);
  const queued = waitPhase('Waiting for Try it to start for react-0160', work);
  assert.equal(queued.step, 'Waiting for Try it to start for react-0160');
  assert.match(queued.line, /Other work running: research for foreman-0470/);
  const busy = waitPhase('Waiting for a free core (the Mac is busy)', work);
  assert.equal(busy.step, 'Waiting because the Mac is busy');
  assert.match(busy.line, /Other work running: research for foreman-0470/);
  assert.equal(prepareStep('node_modules is missing.\nForeman is repairing this copy once.'), 'Repairing the copy');
  assert.equal(prepareStep('Waiting for foreman-0001 to finish preparing its copy.'), 'Waiting for foreman-0001');
});

test('device progress distinguishes Expo build failures from install failures', () => {
  const devices: NonNullable<NonNullable<Task['trying']>['devices']> = [{ id: 'a', name: 'Phone', status: 'waiting' }];
  const progress = deviceProgress(devices);
  const expoFailure = 'Failed to build iOS project. xcodebuild exited with error code 65.\n';
  progress('FOREMAN_DEVICE a start\n' + expoFailure + 'FOREMAN_DEVICE a end 65\n');
  assert.equal(devices[0].message, 'Phone was not attempted because the build failed.');
  progress('FOREMAN_DEVICE a start\n** BUILD SUCCEEDED **\nThe device is locked.\n' + expoFailure + 'FOREMAN_DEVICE a end 65\n');
  assert.equal(devices[0].message, 'Unlock Phone and try again.');
});

test('the build issue counter joins chunks and counts the final line only once', () => {
  const counter = buildIssueCounter();
  const { feed, flush } = counter;
  feed('file.swift: warn');
  feed('ing: first warning\nerror: first error\r\nerror: second error\nwarning: final warning');
  assert.deepEqual(counter.issues, { warnings: 1, errors: 2 });
  flush();
  assert.deepEqual(counter.issues, { warnings: 2, errors: 2 });
  flush();
  assert.deepEqual(counter.issues, { warnings: 2, errors: 2 });
});

test('the build issue counter estimates Expo diagnostics and uses the reported totals', () => {
  const counter = buildIssueCounter();
  counter.feed('› Compiling iBird\n');
  assert.equal(counter.issues, undefined);
  // From the react-0186 device build.
  counter.feed('\x1b[33m⚠️  block pointer is missing a nullability type specifier (_Nonnull, _Nullable, or _Null_unspecified)\x1b[0m\n');
  counter.feed('❌  example Expo diagnostic\n❌  error: another Expo diagnostic\nfile.swift: warning: raw diagnostic\n');
  assert.deepEqual(counter.issues, { warnings: 2, errors: 2 });
  counter.feed('› 0 error(s), and 1012 warning(s)');
  counter.flush();
  counter.feed('warning: a message after the summary\n');
  assert.deepEqual(counter.issues, { warnings: 1012, errors: 0 });
  counter.feed('› 0 error(s), and 0 warning(s)\n');
  assert.deepEqual(counter.issues, { warnings: 0, errors: 0 });
});

test('the issue counter bounds an unfinished line', () => {
  const counter = buildIssueCounter();
  const { feed, flush } = counter;
  feed('warning: ' + 'x'.repeat(10240));
  flush();
  assert.equal(counter.issues, undefined);
});

test('a second device installs a reported app that predates the build', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'foreman-device-reuse-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = join(root, 'Demo App.app');
  await mkdir(app);
  await writeFile(join(app, 'Info.plist'), '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>test.demo</string></dict></plist>');
  await utimes(app, 1, 1);
  const devices: NonNullable<NonNullable<Task['trying']>['devices']> = [
    { id: 'a', name: 'Phone', status: 'waiting' },
    { id: 'b', name: 'Tablet', status: 'waiting' },
  ];
  const script = deviceScript('printf "Installing %s\\n" "$PWD/Demo App.app"', devices, '/bin/echo');
  const result = childProcess.spawnSync('/bin/sh', ['-c', script], {
    cwd: root, env: { ...process.env, FOREMAN_BUILD_DIR: root }, encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout);
  assert.ok(result.stdout.includes(`devicectl device install app --device b ${app}`));
});

test('a second device installs the app reported outside the usual build folders', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'foreman-device-app-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const buildDir = join(root, 'build');
  await mkdir(buildDir);
  const devices: NonNullable<NonNullable<Task['trying']>['devices']> = [
    { id: 'a', name: 'Phone', status: 'waiting' },
    { id: 'b', name: 'Tablet', status: 'waiting' },
  ];
  const script = deviceScript(`
app="$PWD/DerivedData/Demo App.app"
mkdir -p "$app"
printf '%s\\n' '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>test.demo</string></dict></plist>' > "$app/Info.plist"
printf '\\377\\n\\033[32m› Installing %s\\033[0m\\n' "$app"
`, devices, '/bin/echo');
  const result = childProcess.spawnSync('/bin/sh', ['-c', script], {
    cwd: root, env: { ...process.env, FOREMAN_BUILD_DIR: buildDir },
    encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout);
  assert.ok(result.stdout.includes(`devicectl device install app --device b ${root}/DerivedData/Demo App.app`));
  assert.ok(result.stdout.includes('devicectl device process launch --device b test.demo'));
});

test('an early device output filter failure drains the build and preserves its status', async t => {
  const root = await mkdtemp(join(tmpdir(), 'foreman-device-filter-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'awk'), '#!/bin/sh\nIFS= read -r line\nexit 42\n', { mode: 0o700 });
  const devices: NonNullable<NonNullable<Task['trying']>['devices']> = [
    { id: 'a', name: 'Phone', status: 'waiting' },
    { id: 'b', name: 'Tablet', status: 'waiting' },
  ];
  const script = deviceScript("printf '\\377\\n'; printf '%262144s\\n' '' && echo 'Expo finished' && exit 37", devices, '/usr/bin/false');
  const result = childProcess.spawnSync('/bin/sh', ['-c', script], {
    cwd: root, env: { ...process.env, FOREMAN_BUILD_DIR: root, PATH: root + ':' + process.env.PATH },
    encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Expo finished\n/);
  assert.match(result.stdout, /filter exited with code 42/);
  assert.match(result.stdout, /FOREMAN_DEVICE a end 37/);
  deviceProgress(devices)(result.stdout);
  assert.match(devices[1].message!, /could not confirm.*Tablet because the output filter failed/);
});

test('a compile failure survives an output filter failure for every device', async t => {
  const root = await mkdtemp(join(tmpdir(), 'foreman-device-filter-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'awk'), '#!/bin/sh\nIFS= read -r line\necho "$line"\nexit 42\n', { mode: 0o700 });
  const devices: NonNullable<NonNullable<Task['trying']>['devices']> = [
    { id: 'a', name: 'Phone', status: 'waiting' },
    { id: 'b', name: 'Tablet', status: 'waiting' },
  ];
  const script = deviceScript("echo 'error: Missing expression'; echo '** BUILD FAILED **'; exit 65", devices, '/usr/bin/false');
  const result = childProcess.spawnSync('/bin/sh', ['-c', script], {
    cwd: root, env: { ...process.env, FOREMAN_BUILD_DIR: root, PATH: root + ':' + process.env.PATH },
    encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /FOREMAN_BUILD_FILTER_FAILED/);
  deviceProgress(devices)(result.stdout);
  assert.deepEqual(devices.map(d => d.message), [
    'Phone was not attempted because the build failed.',
    'Tablet was not attempted because the build failed.',
  ]);
  assert.equal(buildFailureLine(result.stdout), 'error: Missing expression');
});

test('a failing device reports plainly while the other installs', async t => {
  const { result, calls } = await installOnDevices(t, ['a', 'b', 'c'], 'b');
  assert.equal(result.exit, 1);
  assert.deepEqual(result.devices?.map(d => [d.name, d.status]), [['My phone', 'installed'], ['My tablet', 'failed'], ['Spare phone', 'installed']]);
  assert.match(result.devices![1].message!, /Unlock My tablet and try again/);
  assert.deepEqual(calls.filter(args => args[2] === 'process').map(args => args[5]), ['c']);
});

test('device install errors stay in Try it and build repairs skip the device template', async t => {
  const { store, json, dir } = await fixture(t);
  const project = await store.getProject('ibird-react');
  const template = { name: 'Devices', full: 'install "{device}"' };
  await store.writeProject({ ...project, subdir: '', checks: [], try: [template] });
  const task = await store.createTask(project.id, { title: 'Try on phone', request: '' });
  const path = `/api/tasks/${task.id}/build`;
  const start = t.mock.method(TryManager.prototype, 'start', async () => task);
  const devices: NonNullable<Task['trying']>['devices'] = [{ id: 'phone', name: 'Phone', status: 'waiting' }];
  const progress = deviceProgress(devices);
  const save = () => store.updateTask(task.id, current => ({ ...current, state: 'ready', worktree: dir, trying: {
    since: new Date().toISOString(), running: false, mode: 'full', exit: 1, target: template.name, devices,
    output: 'error: device command failed', command: 'echo FOREMAN_DEVICE', reason: 'Trying on phone',
  } }));
  progress('FOREMAN_DEVICE phone start\nThe device is locked.\nFOREMAN_DEVICE phone end 1\n');
  await save();
  assert.equal(devices[0].message, 'Unlock Phone and try again.');
  const locked = await json(path);
  assert.equal(locked.data.source, 'none');
  assert.equal(buildErrorHtml(task, locked.data), '');

  progress('FOREMAN_DEVICE phone start\n** BUILD FAILED **\nFOREMAN_DEVICE phone end 1\n');
  await save();
  const failed = await json(path);
  assert.equal(failed.data.source, 'try');
  assert.equal(failed.data.commands, '');
  assert.doesNotMatch(buildErrorHtml(task, failed.data), /data-build-copy="commands"|data-build-repair="build"/);
  const repair = () => json(path + '/repair', 'POST', { action: 'build' });
  assert.equal((await repair()).status, 409);
  assert.equal(start.mock.callCount(), 0);

  const simulator = { name: 'Simulator', full: 'run-simulator' };
  await store.writeProject({ ...project, subdir: '', try: [template, simulator] });
  assert.equal((await json(path)).data.command, simulator.full);
  assert.equal((await repair()).status, 200);
  assert.deepEqual(start.mock.calls[0].arguments, [task.id, { target: simulator.name, mode: 'full', force: true }]);
});
