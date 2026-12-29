import './process-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs, { mkdtemp, mkdir, writeFile, readFile, rm, lstat, realpath, symlink, utimes } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { ForemanStore, withLock } from '../src/core/index.ts';
import type { Task } from '../src/core/types.ts';
import { Worker } from '../src/worker/index.ts';
import { removeCopy, sweep, buildStorage, temporaryCopy, prunePrepared, preparedPruneReport } from '../src/worker/cleanup.ts';

async function fixture(t: any, externalCache = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'foreman-cleanup-')));
  const repo = join(root, 'repo'), trees = join(root, 'copies'), dd = join(root, 'DerivedData');
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  await writeFile(join(repo, 'source'), 'source'); git('add', '.'); git('commit', '-qm', 'Fixture');
  const store = await ForemanStore.open(join(externalCache ? repo : root, 'data'), { watch: false, cache: externalCache ? join(root, 'cache') : undefined });
  const project = { id: 'trial', name: 'Trial', repo, subdir: '', setup: '', checks: [], agent: 'codex' as const, rules: '' };
  await store.writeProject(project);
  await store.writeSettings({ ...await store.readSettings(), worker: { worktree_root: trees, derived_data_root: dd } });
  const prior = { data: process.env.FOREMAN_DATA, worker: process.env.FOREMAN_WORKER, dd: process.env.FOREMAN_DERIVED_DATA };
  process.env.FOREMAN_DATA = store.root; process.env.FOREMAN_WORKER = 'off'; process.env.FOREMAN_DERIVED_DATA = dd;
  t.after(async () => {
    store.close(); await rm(root, { recursive: true, force: true });
    for (const [key, value] of [['FOREMAN_DATA', prior.data], ['FOREMAN_WORKER', prior.worker], ['FOREMAN_DERIVED_DATA', prior.dd]]) { if (value === undefined) delete process.env[key!]; else process.env[key!] = value; }
  });
  const build = async (name: string, workspace: string) => {
    const folder = join(dd, name); await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'info.plist'), `<?xml version="1.0"?><plist version="1.0"><dict><key>WorkspacePath</key><string>${workspace.replaceAll('&', '&amp;')}</string></dict></plist>`);
    await writeFile(join(folder, 'artifact'), Buffer.alloc(8192)); return folder;
  };
  const copy = async (state: 'ready' | 'done' | 'cancelled' = 'cancelled', days = 2) => {
    let task = await store.createTask(project.id, { title: 'Example', request: 'Example' });
    const worktree = join(trees, project.id, task.id), branch = `foreman/${task.id}`;
    git('worktree', 'add', '-qb', branch, worktree);
    task = await store.updateTask(task.id, task => ({ ...task, worktree, branch, state, updated: new Date(Date.now() - days * 86400000).toISOString() }));
    const file = await store.taskFile(task.id);
    await writeFile(file, (await readFile(file, 'utf8')).replace(/^updated:.*$/m, `updated: '${new Date(Date.now() - days * 86400000).toISOString()}'`));
    return store.getTask(task.id);
  };
  return { root, repo, trees, dd, store, project, git, build, copy };
}
const present = (path: string) => lstat(path).then(() => true, () => false);

test('cleanup retries append only a new removal or a changed failure reason', async t => {
  const f = await fixture(t), task = await f.copy('done');
  const event = (type: string, text: string) => ({ t: new Date().toISOString(), type, text, data: {} });
  const removed = event('worktree-removed', 'Removed the accepted worktree and kept the branch.');
  const failed = event('cleanup-failed', 'Kept the worktree: Permission denied.');
  const changed = event('cleanup-failed', 'Kept the worktree: Directory is not empty.');
  const activity = event('owner-note', 'Checked the working copy.');
  const path = join(dirname(await f.store.taskFile(task.id)), 'events.jsonl');
  const legacy = [failed, activity, failed].map(entry => JSON.stringify(entry) + '\n').join('');
  await writeFile(path, legacy);

  const removedAgain = { ...removed, text: 'Removed the finished working copy after its retention period.' };
  const retries = [failed, changed, activity, changed, failed, removed, removedAgain, failed];
  for (const retry of retries) await f.store.appendEvent(task.id, retry);
  const saved = await readFile(path, 'utf8');
  assert.ok(saved.startsWith(legacy));
  const newCleanup = (await f.store.readEvents(task.id)).slice(3).filter(entry => entry.type !== 'owner-note');
  const before = retries.filter(entry => entry.type !== 'owner-note').length;
  t.diagnostic(`Cleanup events from the replay: ${before} before deduplication, ${newCleanup.length} after`);
  assert.equal(before, 7);
  assert.deepEqual(newCleanup, [changed, failed, removed, removedAgain, failed]);
});

test('removing a copy removes its plist-matched build folder and preparation state, but preserves owner builds', async t => {
  const f = await fixture(t), task = await f.copy();
  const folder = await f.build('arbitrary-name', join(task.worktree!, 'App.xcworkspace'));
  const owner = await f.build('same-task-name', join(f.repo, 'App.xcworkspace'));
  const key = createHash('sha256').update(await realpath(task.worktree!)).digest('hex');
  for (const ext of ['json', 'log']) { const file = await f.store.path('cache', 'copies', f.project.id, `${key}.${ext}`); await mkdir(dirname(file), { recursive: true }); await writeFile(file, '{}'); }
  const removed = await removeCopy(f.store, f.project, { worktree: task.worktree!, branch: task.branch, taskId: task.id, force: true });
  assert.equal(await present(task.worktree!), false); assert.equal(await present(folder), false); assert.equal(await present(owner), true);
  assert.equal(f.git('branch', '--list', task.branch!), '');
  assert.equal(removed.removed.length, 4); assert.ok(removed.removed.some(entry => entry.path === folder && entry.bytes > 0));
  await sweep(f.store); assert.equal(await present(owner), true);
  assert.ok((await buildStorage(f.store, f.project)).owner > 0);
});

test('removing a task copy also removes its left-out files', async t => {
  const f = await fixture(t, true), task = await f.copy();
  const leftOut = await f.store.path('cache', 'left-out', task.id);
  const other = await f.store.path('cache', 'left-out', 'trial-9999', 'run-1');
  await mkdir(join(leftOut, 'run-1'), { recursive: true });
  await writeFile(join(leftOut, 'run-1', 'bundle.js.map'), 'map');
  await mkdir(other, { recursive: true });
  const result = await removeCopy(f.store, f.project, { worktree: task.worktree!, branch: task.branch, taskId: task.id, force: true });
  assert.equal(await present(leftOut), false);
  assert.equal(await present(other), true);
  assert.ok(result.removed.some(entry => entry.path === leftOut));
});

test('sweep removes an orphan pointing at a missing copy and records its bytes', async t => {
  const f = await fixture(t), task = await f.copy();
  f.git('worktree', 'remove', '--force', task.worktree!);
  const folder = await f.build('orphan', join(task.worktree!, 'App.xcworkspace'));
  const temporary = await temporaryCopy(f.store, f.project, 'baseline');
  await removeCopy(f.store, f.project, { worktree: temporary, force: true });
  const temporaryBuild = await f.build('temporary-orphan', join(temporary, 'App.xcworkspace'));
  const result = await sweep(f.store);
  assert.equal(await present(folder), false); assert.equal(await present(temporaryBuild), false); assert.ok(result.freed > 0);
  const entries = (await readFile(await f.store.path('cleanup.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.ok(entries.some(entry => entry.path === folder && entry.bytes > 0 && entry.reason === 'orphaned Xcode build folder'));
});

test('sweep keeps Ready copies and their Xcode folders, even with zero-day retention', async t => {
  const f = await fixture(t), task = await f.copy('ready', 30);
  await f.store.writeProject({ ...f.project, keep_finished_days: 0 });
  const folder = await f.build('ready', join(task.worktree!, 'App.xcworkspace'));
  // Missing workspace inside an existing copy is not an orphan.
  await sweep(f.store);
  assert.equal(await present(task.worktree!), true); assert.equal(await present(folder), true);
});

test('expired Done copy keeps dirty work before the worker measures it', async t => {
  const f = await fixture(t), task = await f.copy('done', 3);
  await writeFile(join(task.worktree!, 'new-file'), 'unlanded');
  await sweep(f.store);
  assert.equal(await readFile(join(task.worktree!, 'new-file'), 'utf8'), 'unlanded');
});

test('cleanup refuses copy and DerivedData symlink escapes', async t => {
  const f = await fixture(t), task = await f.copy();
  const outside = join(f.root, 'outside'); await mkdir(outside); await writeFile(join(outside, 'keep'), 'keep');
  const linkedCopy = join(f.trees, f.project.id, 'linked'); await symlink(outside, linkedCopy);
  await assert.rejects(removeCopy(f.store, f.project, { worktree: linkedCopy, force: true }), /symbolic link/);
  await mkdir(f.dd); const linkedBuild = join(f.dd, 'linked'); await symlink(outside, linkedBuild);
  await writeFile(join(outside, 'info.plist'), `<plist><dict><key>WorkspacePath</key><string>${task.worktree}/App.xcworkspace</string></dict></plist>`);
  const nested = join(task.worktree!, 'escape'); await symlink(outside, nested);
  const nestedBuild = await f.build('nested', join(nested, 'App.xcworkspace'));
  await removeCopy(f.store, f.project, { worktree: task.worktree!, force: true });
  // While the copy exists, a workspace reached through its symlink cannot establish ownership.
  assert.equal(await present(nestedBuild), true);
  await sweep(f.store);
  assert.equal((await lstat(linkedCopy)).isSymbolicLink(), true); assert.equal((await lstat(linkedBuild)).isSymbolicLink(), true);
  assert.equal(await readFile(join(outside, 'keep'), 'utf8'), 'keep');
});

test('sweep respects finished retention and removes expired prepared keys and logs', async t => {
  const f = await fixture(t), recent = await f.copy('done', 0), old = await f.copy('done', 3);
  await f.store.writeProject({ ...f.project, keep_finished_days: 2 });
  const oldBuild = await f.build('old', join(old.worktree!, 'App.xcworkspace'));
  const cache = await f.store.path('cache', 'prepared', f.project.id, 'unused'); await mkdir(cache, { recursive: true }); await writeFile(join(cache, 'file'), 'cache');
  const date = new Date(Date.now() - 15 * 86400000); await utimes(cache, date, date);
  const log = join(dirname(await f.store.taskFile(old.id)), 'try.log'); await writeFile(log, 'log');
  await sweep(f.store);
  assert.equal(await present(recent.worktree!), true); assert.equal(await present(old.worktree!), false);
  assert.equal(await present(oldBuild), false); assert.equal(await present(cache), false); assert.equal(await present(log), false);
  assert.notEqual(f.git('branch', '--list', old.branch!), ''); // Unpushed accepted work stays recoverable.
});

test('prepared pruning waits for the lock and keeps active and recent copies in the external cache', async t => {
  const f = await fixture(t, true), root = await f.store.path('cache', 'prepared', f.project.id);
  for (const key of ['parked', 'active', 'tried', 'waiting', 'recently-used']) {
    const task = await f.copy('ready');
    await f.store.updateTask(task.id, current => ({
      ...current, state: key === 'active' ? 'running' : current.state, preparation: { log: 'preparation.log', key },
      ...(['tried', 'waiting'].includes(key) && { trying: { running: key === 'tried', queued: key === 'waiting',
        since: new Date().toISOString(), output: '', target: 'web', mode: 'fast', reason: 'Trying the task copy' } }),
    }));
  }
  const snapshots = ['parked', 'active', 'tried', 'waiting', 'held', 'recently-used', 'alternate', 'current'];
  const now = Date.now();
  for (const [index, name] of snapshots.entries()) {
    const copy = join(root, name);
    await mkdir(copy, { recursive: true });
    await writeFile(join(copy, 'fixture'), name);
    const used = new Date(now - (index < 4 ? 15 * 86400000 : 0) - (snapshots.length - index) * 60_000);
    await utimes(copy, used, used);
  }
  const storage = await buildStorage(f.store, f.project);
  const removable = storage.copies.filter(item => item.item.startsWith('prepared/') && item.removable).map(item => item.item).sort();
  assert.deepEqual(removable, ['prepared/held', 'prepared/parked']);
  let held = true;
  const readdir = fs.readdir;
  const spy = t.mock.method(fs, 'readdir', (path: string, options: { withFileTypes: true }) => {
    if (path === root) assert.equal(held, false, 'Pruning must take the preparation lock before reading candidates');
    return readdir(path, options);
  });
  syncBuiltinESMExports();
  try {
    let pruning!: ReturnType<typeof prunePrepared>;
    await withLock(root, async () => {
      pruning = prunePrepared(f.store, f.project.id);
      assert.equal(await readFile(join(root, 'held', 'fixture'), 'utf8'), 'held');
      held = false;
    });
    assert.deepEqual((await pruning).map(entry => entry.path), [join(root, 'held'), join(root, 'parked')]);
  } finally { spy.mock.restore(); syncBuiltinESMExports(); }
  for (const name of snapshots) assert.equal(await present(join(root, name)), !['held', 'parked'].includes(name), name);
  const report = await preparedPruneReport(f.store, f.project.id);
  assert.ok(report?.before !== undefined && report.after !== undefined && report.before >= report.after);
  assert.deepEqual(report?.kept, [
    { name: 'current', why: 'One of the two most recent unused copies' },
    { name: 'alternate', why: 'One of the two most recent unused copies' },
    ...['recently-used', 'waiting', 'tried', 'active'].map(name => ({ name, why: 'Used by an unfinished task' })),
  ]);
});

test('prepared pruning reports a parked set kept when its task starts during the final check', async t => {
  const f = await fixture(t, true), task = await f.copy('ready');
  const path = await f.store.path('cache', 'prepared', f.project.id, 'waking');
  await mkdir(path, { recursive: true });
  await writeFile(join(path, 'fixture'), 'keep');
  const old = new Date(Date.now() - 15 * 86400000);
  await utimes(path, old, old);
  await f.store.updateTask(task.id, current => ({ ...current, preparation: { key: 'waking', log: 'preparation.log' } }));
  const list = f.store.listTaskSummaries.bind(f.store);
  let scans = 0;
  t.mock.method(f.store, 'listTaskSummaries', async <T>(project: string | undefined, select: (task: Readonly<Task>) => T) => {
    if (++scans === 2) await f.store.updateTask(task.id, current => ({ ...current, state: 'running' }));
    return list(project, select);
  });
  assert.deepEqual(await prunePrepared(f.store, f.project.id), []);
  assert.equal(await readFile(join(path, 'fixture'), 'utf8'), 'keep');
  assert.deepEqual((await preparedPruneReport(f.store, f.project.id))?.kept, [{ name: 'waking', why: 'Used by an unfinished task' }]);
});

test('sweep cannot claim another data folder’s copies or orphan builds, even with a matching task name', async t => {
  const f = await fixture(t), task = await f.copy();
  await writeFile(join(task.worktree!, 'untracked'), 'keep');
  const build = await f.build('foreign-copy', join(task.worktree!, 'App.xcworkspace'));
  const orphan = await f.build('unowned-orphan', join(f.trees, f.project.id, 'missing', 'App.xcworkspace'));
  const other = await ForemanStore.open(join(f.root, 'other-data'), { watch: false });
  t.after(() => other.close());
  await other.writeProject(f.project);
  await other.writeSettings(await f.store.readSettings());
  assert.equal((await sweep(other)).freed, 0);
  const collision = await other.createTask(f.project.id, { title: 'Unrelated', request: '' });
  assert.equal(collision.id, task.id);
  await other.updateTask(collision.id, task => ({ ...task, state: 'cancelled' }));
  await other.writeProject({ ...f.project, keep_finished_days: 0 });
  await sweep(other);
  assert.equal(await readFile(join(task.worktree!, 'untracked'), 'utf8'), 'keep');
  assert.equal(await present(build), true);
  assert.equal(await present(orphan), true);
  await sweep(f.store);
  assert.equal(await present(task.worktree!), false);
  assert.equal(await present(build), false);
  assert.equal(await present(orphan), true);
});

test('restart preserves the finished timestamp and expires the copy from its final transition', async t => {
  const f = await fixture(t), task = await f.copy('done', 0);
  await f.store.appendEvent(task.id, { type: 'done', text: 'Finished', data: { to: 'done' }, t: new Date(Date.now() - 2 * 86400000).toISOString() });
  const before = await f.store.updateTask(task.id, t => ({ ...t, worker: { epoch: 'test', tokens: 0, spent_ms: 0 } }));
  const worker = new Worker(f.store);
  try { await worker.start(); } finally { await worker.stop(); }
  assert.equal((await f.store.getTask(task.id)).updated, before.updated);
  assert.equal(await present(task.worktree!), false);
});

test('a finished copy left behind after git prunes its registration can be removed without force', async t => {
  const f = await fixture(t), task = await f.copy('done');
  await rm(join(task.worktree!, '.git')); f.git('worktree', 'prune');
  await removeCopy(f.store, f.project, { worktree: task.worktree!, taskId: task.id, keepBranchUnlessPushed: true });
  assert.equal(await present(task.worktree!), false);
});

test('storage retries a fresh prunable copy and preserves its unmerged branch', async t => {
  const f = await fixture(t), task = await f.copy('cancelled', 0);
  const copy = task.worktree!, branch = task.branch!, item = 'copy/' + task.id;
  f.git('-C', copy, 'commit', '--allow-empty', '-qm', 'Task commit');
  await writeFile(join(copy, 'leftover'), Buffer.alloc(8192));
  await rm(join(copy, '.git'));
  assert.match(f.git('worktree', 'list', '--porcelain'), /prunable/);
  const raw = 'fatal: validation failed, cannot remove working tree';
  await f.store.appendEvent(task.id, { type: 'cleanup-failed', text: raw, t: new Date().toISOString(), data: {} });
  await writeFile(await f.store.path('cleanup.json'), JSON.stringify({ freed: 0, failures: { [f.project.id]: { [item]: raw } } }));

  const before = await buildStorage(f.store, f.project);
  const row = before.copies.find(row => row.item === item)!;
  assert.ok(row.removable && row.removable_bytes === row.bytes && row.bytes > 0);
  assert.equal(before.total_removable, row.bytes);
  assert.deepEqual(before.warnings, ['Foreman could not finish removing this folder earlier. Use Clean up to remove the leftover files.']);

  const result = await sweep(f.store, f.project.id, item);
  assert.equal(result.freed, row.bytes);
  assert.equal(await present(copy), false);
  assert.ok(!f.git('worktree', 'list', '--porcelain').includes(copy));
  const event = (await f.store.readEvents(task.id)).at(-1);
  assert.equal(event?.type, 'worktree-removed');
  assert.ok(event.text.includes(`Kept branch ${branch} because it has commits that are not on the base.`));
  await removeCopy(f.store, f.project, { worktree: copy, branch, taskId: task.id, force: true });
  assert.ok(f.git('branch', '--list', branch));
  assert.deepEqual((await buildStorage(f.store, f.project)).warnings, []);
});

test('a failed cleanup of an intact Done copy keeps its retention period and warning', async t => {
  const f = await fixture(t), task = await f.copy('done', 0);
  await writeFile(join(task.worktree!, 'new-file'), 'unlanded');
  const text = 'Kept the worktree: contains modified or untracked files.';
  await f.store.appendEvent(task.id, { type: 'cleanup-failed', text, t: new Date().toISOString(), data: {} });

  const storage = await buildStorage(f.store, f.project);
  const row = storage.copies.find(row => row.item === 'copy/' + task.id)!;
  assert.equal(row.removable, false);
  assert.equal(storage.total_removable, 0);
  assert.deepEqual(storage.warnings, [text]);
});

test('finished build output can be removed while the working copy is retained', async t => {
  const f = await fixture(t), task = await f.copy('done', 0);
  const output = join(task.worktree!, 'ios/build');
  await mkdir(output, { recursive: true }); await writeFile(join(output, 'product'), 'compiled');
  const before = await buildStorage(f.store, f.project);
  const row = before.copies.find(i => i.item === 'output/' + task.id)!;
  assert.ok(row.removable_bytes > 0);
  const result = await sweep(f.store, f.project.id, row.item);
  assert.equal(result.freed, row.removable_bytes);
  assert.equal(await present(output), false); assert.equal(await present(task.worktree!), true);
});

test('only an idle unchanged chat loses its copy, and its branch and messages survive', async t => {
  const f = await fixture(t), copy = join(f.trees, f.project.id, 'chat'), branch = 'foreman/chat-123';
  f.git('worktree', 'add', '-qb', branch, copy);
  await f.store.writeChatSession(f.project.id, { branch, base: f.git('rev-parse', 'HEAD'), worktree: copy, prepared: true });
  const message = { id: 'old', t: new Date(Date.now() - 3 * 86400000).toISOString(), role: 'you' as const, state: 'answered' as const, text: 'Check this project.' };
  await f.store.saveChat('project', f.project.id, message);
  await writeFile(join(copy, 'pending'), 'unaccepted change');
  await sweep(f.store); assert.equal(await present(copy), true);
  await rm(join(copy, 'pending')); await sweep(f.store);
  assert.equal(await present(copy), false);
  assert.equal((await f.store.readChatSession(f.project.id))?.prepared, false);
  assert.equal((await f.store.readChat('project', f.project.id))[0].text, message.text);
  assert.ok(f.git('branch', '--list', branch));
});
