import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, realpath } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { ForemanStore } from '../src/core/index.ts';
import { ReleaseManager } from '../src/worker/release.ts';
import type { Jira } from '../src/integrations/jira.ts';

async function fixture(t: test.TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'foreman-release-'))), repo = join(root, 'repo'), remote = join(root, 'remote');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  git(repo, 'config', 'user.name', 'Test'); git(repo, 'config', 'user.email', 'test@example.invalid');
  await writeFile(join(repo, 'app.pbxproj'), 'CURRENT_PROJECT_VERSION = 1;\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base');
  execFileSync('git', ['init', '--bare', '-q', remote]);
  git(repo, 'remote', 'add', 'origin', remote); git(repo, 'push', '-qu', 'origin', 'main');
  const store = await ForemanStore.open(join(root, 'data'), { watch: false });
  await store.writeSettings({ ...await store.readSettings(), worker: { worktree_root: join(root, 'worktrees') } });
  await store.writeProject({ id: 'trial', name: 'Trial', repo, base: 'main', subdir: '', setup: '', checks: [], agent: 'codex', rules: '', release: 'true' });
  const releases = new ReleaseManager(store, { syncDone: async () => {} } as unknown as Jira);
  t.after(async () => { await releases.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const wait = async () => {
    const end = Date.now() + 10000;
    while (releases.alive && Date.now() < end) await new Promise(r => setTimeout(r, 10));
    assert.equal(releases.alive, false);
    return (await releases.view('trial')).state!;
  };
  return { root, repo, store, releases, git, wait, copy: join(root, 'worktrees', 'trial', '_release') };
}

test('release refuses a copy pointing at the owner checkout before resetting it', async t => {
  const f = await fixture(t);
  await mkdir(dirname(f.copy), { recursive: true }); await symlink(f.repo, f.copy);
  await writeFile(join(f.repo, 'app.pbxproj'), 'unsaved owner work\n');
  await f.releases.start('trial'); const state = await f.wait();
  assert.equal(await readFile(join(f.repo, 'app.pbxproj'), 'utf8'), 'unsaved owner work\n');
  assert.equal(state.ok, false);
});

test('storage refuses to delete an unregistered release directory', async t => {
  const f = await fixture(t);
  await mkdir(f.copy, { recursive: true }); await writeFile(join(f.copy, 'keep.txt'), 'owner file');
  await assert.rejects(f.releases.removeCopy('trial'));
  assert.equal(await readFile(join(f.copy, 'keep.txt'), 'utf8'), 'owner file');
});

test('concurrent release starts reserve one slot before reading project files', async t => {
  const f = await fixture(t);
  const results = await Promise.allSettled([f.releases.start('trial'), f.releases.start('trial')]);
  await f.wait();
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.filter(r => r.status === 'rejected').length, 1);
});

test('release notes never overwrite a symlink target outside the data folder', async t => {
  const f = await fixture(t), outside = join(f.root, 'owner-notes.md');
  await writeFile(outside, 'keep these notes');
  await symlink(outside, join(f.store.root, 'projects', 'trial', 'release-notes.md'));
  await f.releases.start('trial', 'release notes'); await f.wait();
  assert.equal(await readFile(outside, 'utf8'), 'keep these notes');
});

test('export paths cannot register or delete a file beside the release copy', async t => {
  const f = await fixture(t), outside = join(f.copy + '-backup', 'owner.zip');
  await mkdir(dirname(outside), { recursive: true }); await writeFile(outside, 'keep this file');
  await f.store.writeProject({ ...await f.store.getProject('trial'), exports: [{ name: 'zip', command: "printf '%s\\n' ../_release-backup/owner.zip", file: 'missing.zip' }] });
  await f.releases.make('trial', 'zip'); await f.wait();
  assert.equal((await f.releases.view('trial')).made?.ok, false);
  // A ledger created by an older version must not authorize deletion outside the copy either.
  await writeFile(join(f.store.root, 'projects', 'trial', 'made-files.json'), JSON.stringify([{ name: 'zip', file: outside, build: '1', at: new Date().toISOString() }]));
  await assert.rejects(f.releases.deleteFile('trial', outside));
  assert.equal(await readFile(outside, 'utf8'), 'keep this file');
});

test('an ordinary exported file can still be made and deleted', async t => {
  const f = await fixture(t);
  await f.store.writeProject({ ...await f.store.getProject('trial'), exports: [{ name: 'zip', command: ': > app.zip', file: 'app.zip' }] });
  await f.releases.make('trial', 'zip'); await f.wait();
  const made = (await f.releases.view('trial')).made!;
  assert.equal(made.ok, true);
  assert.equal((await f.releases.deleteFile('trial', made.file!)).files.length, 0);
  await assert.rejects(readFile(made.file!), /ENOENT/);
});
