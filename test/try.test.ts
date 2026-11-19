import './process-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, lstat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import childProcess from 'node:child_process';
import { promisify } from 'node:util';
import { syncBuiltinESMExports } from 'node:module';
import { fixture } from './server-fixture.ts';
import { shareFiles } from '../src/core/shared.ts';

async function repoFixture(t: any) {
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
  await writeFile(join(repo, '.env'), 'local'); await writeFile(join(repo, 'assets/db/birds.db'), 'database');
  return { root, repo, tree, base, git, project: { id: 'trial', name: 'Trial', repo, subdir: '', setup: '', checks: [], agent: 'codex' as const, rules: '', share: ['.env', 'assets/db'] } };
}

test('shared inputs fill mixed tracked folders without links, overwrites, or source writes', async t => {
  const f = await repoFixture(t); const events: string[] = [];
  await shareFiles(f.project, f.tree, async text => { events.push(text); });
  assert.equal(await readFile(join(f.tree, '.env'), 'utf8'), 'local');
  assert.equal(await readFile(join(f.tree, 'assets/db/birds.db'), 'utf8'), 'database');
  assert.equal((await lstat(join(f.tree, '.env'))).isSymbolicLink(), false);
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

test('Try-it API chooses modes, streams bounded output, replaces and stops process groups', async t => {
  const f = await repoFixture(t); const { store, json, beforeClose } = await fixture(t);
  const full = "printf 'full\\n'; exec sleep 60";
  const fast = "printf '\\033[32mfast\\033[0m\\n'; exec sleep 60";
  await store.writeProject({ ...f.project, try: [{ name: 'phone', full, fast }] });
  const tasks = [];
  for (let i = 0; i < 2; i++) {
    const task = await store.createTask('trial', { title: 'Try', request: '' });
    tasks.push(await store.updateTask(task.id, task => ({ ...task, state: 'ready', worktree: f.tree, base: f.base })));
  }
  beforeClose(async () => { await json(`/api/tasks/${tasks[1].id}/try/stop`, 'POST', {}); });
  const start = (id: string, body = { target: 'phone' }) => json(`/api/tasks/${id}/try`, 'POST', body);
  assert.equal((await start(tasks[0].id)).data.task.trying.mode, 'fast');
  assert.equal((await json('/api/settings/login-item', 'POST', { enabled: true })).status, 409);
  const until = async (check: () => Promise<any>) => { for (let i = 0; i < 400; i++) { if (await check()) return; await new Promise(r => setTimeout(r, 25)); } assert.fail('Try did not update'); };
  await until(async () => (await store.getTask(tasks[0].id)).trying?.output === 'fast');
  assert.equal(await readFile(join(f.tree, '.env'), 'utf8'), 'local');
  await writeFile(join(f.tree, 'app.json'), '{"changed":true}');
  const second = await start(tasks[1].id);
  assert.equal(second.data.task.trying.mode, 'full'); assert.match(second.data.task.trying.reason, /app.json/);
  await until(async () => (await store.getTask(tasks[0].id)).trying?.running === false);
  await until(async () => (await store.readEvents(tasks[0].id)).some(e => e.text === 'Stopped trying this because you started trying another task.'));
  await json(`/api/tasks/${tasks[1].id}/try/stop`, 'POST', {});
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

test('Try recovery adopts its live group and Stop terminates it', async t => {
  const f = await repoFixture(t), { store } = await fixture(t);
  const { TryManager } = await import('../src/worker/try.ts');
  const { processGroupAlive } = await import('../src/worker/runner.ts');
  await store.writeProject({ ...f.project, try: [{ name: 'phone', full: 'exec sleep 60' }] });
  const task = await store.createTask('trial', { title: 'Recovered Try', request: '' });
  await store.updateTask(task.id, t => ({ ...t, state: 'ready', worktree: f.tree }));
  const first = new TryManager(store), recovered = new TryManager(store);
  t.after(async () => { await recovered.close(); await first.close(); });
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
  const tasks = [];
  for (let i = 0; i < 3; i++) {
    const task = await store.createTask('trial', { title: 'Build', request: '' });
    tasks.push(await store.updateTask(task.id, task => ({ ...task, state: 'ready', worktree: f.tree, base: f.base })));
  }
  beforeClose(async () => { for (const task of tasks) await json(`/api/tasks/${task.id}/try/stop`, 'POST', {}); });
  // Accelerate any reintroduced five-minute timeout. Native builds must never use it.
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => timeout(ms >= 300000 ? 10 : ms));
  const { acquireBuildSlot } = await import('../src/worker/build-queue.ts');
  const release = await acquireBuildSlot(tasks[0].id, new AbortController().signal);
  t.after(release);
  const first = await json(`/api/tasks/${tasks[0].id}/try`, 'POST', { target: 'phone' });
  assert.equal(first.data.task.trying.queued, true);
  assert.match(first.data.task.trying.reason, new RegExp(tasks[0].id));
  const second = await json(`/api/tasks/${tasks[1].id}/try`, 'POST', { target: 'phone' });
  const third = await json(`/api/tasks/${tasks[2].id}/try`, 'POST', { target: 'phone' });
  assert.ok(first.data.task.trying.running);
  assert.equal(second.data.task.trying.queued, true);
  assert.match(second.data.task.trying.reason, new RegExp(tasks[0].id));
  assert.equal(third.data.task.trying.queued, true);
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
  const original = childProcess.execFile, execute = promisify(original);
  const ps = (...args: any[]) => original(...args as Parameters<typeof original>);
  let owned = false;
  let referenced = folder;
  ps[promisify.custom] = async (file: string, args: string[], options: any) => {
    if (file !== '/bin/ps') return execute(file, args, options);
    if (!processGroupAlive(child.pid!)) return { stdout: '', stderr: '' };
    return { stdout: `${child.pid} ${child.pid} ${owned ? `foreman-cmd-${child.identity}` : 'external-build'}\n${child.pid! + 1} ${child.pid} xcodebuild -derivedDataPath ${referenced}\n`, stderr: '' };
  };
  const mock = t.mock.method(childProcess, 'execFile', ps as typeof original);
  mock[promisify.custom] = ps[promisify.custom]; syncBuiltinESMExports();
  t.after(() => { childProcess.execFile = original; syncBuiltinESMExports(); });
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
  await writeFile(script, `
import { acquireBuildSlot, markBuildPid } from ${JSON.stringify(queueURL)};
import { heldCommand } from ${JSON.stringify(commandURL)};
const id = process.argv[2];
const release = await acquireBuildSlot(id, new AbortController().signal, async holder => { console.log('waiting:' + holder); });
if (id === 'first') {
  const child = heldCommand('exec sleep 60', process.cwd(), process.env);
  // No verifiable identity: another Foreman must wait instead of guessing who owns this group.
  await markBuildPid(child.pid);
  child.stdin.end('start\\n');
  console.log('group:' + child.pid);
}
console.log('acquired:' + id);
await new Promise(resolve => process.stdin.once('data', resolve));
release();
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
  const until = async (check: () => boolean) => { for (let i = 0; i < 300; i++) { if (check()) return; await new Promise(r => setTimeout(r, 20)); } assert.fail('The machine build queue did not update.'); };
  const first = start('first'); await until(() => first.output().includes('acquired:first'));
  group = Number(first.output().match(/group:(\d+)/)![1]);
  const marker = (await readdir(join(f.root, 'machine-lock/running'))).find(name => name.endsWith('.json'))!;
  const record = JSON.parse(await readFile(join(f.root, 'machine-lock/running', marker), 'utf8'));
  assert.equal(record.owner, first.child.pid); assert.equal(record.build_pid, group);
  // A crash halfway through updating ownership must not leave cleanup permanently locked.
  await writeFile(join(f.root, 'machine-lock/running', marker.replace('.json', '.tmp')), 'interrupted update');
  const second = start('second'); await until(() => second.output().includes('waiting:first'));
  first.child.kill('SIGKILL');
  await until(() => first.child.exitCode !== null || first.child.signalCode !== null);
  await new Promise(r => setTimeout(r, 200));
  assert.equal(second.output().includes('acquired:second'), false);
  process.kill(-group, 'SIGTERM');
  await until(() => second.output().includes('acquired:second'));
  second.child.stdin!.end('release\n');
  await until(() => second.child.exitCode === 0);
});
