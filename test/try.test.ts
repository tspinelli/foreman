import './process-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, lstat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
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
