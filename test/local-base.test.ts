import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ForemanStore } from '../src/core/index.ts';
import { keepLocalBase, localBaseNotice } from '../src/worker/local-base.ts';

async function fixture(t: any) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'foreman-local-base-')));
  const repo = join(root, 'owner'), origin = join(root, 'origin'), copy = join(root, 'task');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(root, 'init', '--bare', '-b', 'Develop', origin);
  git(root, 'clone', origin, repo);
  git(repo, 'config', 'user.name', 'Test'); git(repo, 'config', 'user.email', 'test@example.invalid');
  await writeFile(join(repo, 'source'), 'before\n');
  git(repo, 'add', 'source'); git(repo, 'commit', '-m', 'Initial'); git(repo, 'push', 'origin', 'Develop');
  const before = git(repo, 'rev-parse', 'Develop');
  git(repo, 'worktree', 'add', '-b', 'task', copy);
  await writeFile(join(copy, 'source'), 'landed\n');
  git(copy, 'add', 'source'); git(copy, 'commit', '-m', 'Landed'); git(copy, 'push', 'origin', 'HEAD:refs/heads/Develop');
  const commit = git(copy, 'rev-parse', 'HEAD');
  const prior = { data: process.env.FOREMAN_DATA, worker: process.env.FOREMAN_WORKER };
  process.env.FOREMAN_DATA = join(root, 'data'); process.env.FOREMAN_WORKER = 'off';
  const store = await ForemanStore.open(process.env.FOREMAN_DATA, { watch: false });
  t.after(async () => {
    store.close(); await rm(root, { recursive: true, force: true });
    if (prior.data === undefined) delete process.env.FOREMAN_DATA; else process.env.FOREMAN_DATA = prior.data;
    if (prior.worker === undefined) delete process.env.FOREMAN_WORKER; else process.env.FOREMAN_WORKER = prior.worker;
  });
  const project = { id: 'trial', name: 'Trial', repo, base: 'Develop', subdir: '', setup: '', checks: [], agent: 'codex' as const, rules: '' };
  await store.writeProject(project);
  const update = () => keepLocalBase(store, project, project.base, commit, AbortSignal.timeout(10000));
  return { repo, store, project, before, commit, update, git: (...args: string[]) => git(repo, ...args), notice: await store.path('projects', project.id, 'local-base.json') };
}

test('moves only the base pointer when another branch is checked out', async t => {
  const f = await fixture(t);
  f.git('switch', '-c', 'owner-work');
  await writeFile(join(f.repo, 'source'), 'owner edit\n');
  const status = f.git('status', '--porcelain');
  assert.equal((await f.update()).status, 'updated');
  assert.equal(f.git('rev-parse', 'Develop'), f.commit);
  assert.equal(f.git('rev-parse', 'HEAD'), f.before);
  assert.equal(f.git('symbolic-ref', '--short', 'HEAD'), 'owner-work');
  assert.equal(f.git('status', '--porcelain'), status);
  assert.equal(await readFile(join(f.repo, 'source'), 'utf8'), 'owner edit\n');
});

test('fast-forwards the checked-out clean base and updates working files', async t => {
  const f = await fixture(t);
  await writeFile(join(f.repo, 'untracked'), 'keep\n');
  assert.equal((await f.update()).status, 'updated');
  assert.equal(f.git('rev-parse', 'HEAD'), f.commit);
  assert.equal(f.git('symbolic-ref', '--short', 'HEAD'), 'Develop');
  assert.equal(await readFile(join(f.repo, 'source'), 'utf8'), 'landed\n');
  assert.equal(await readFile(join(f.repo, 'untracked'), 'utf8'), 'keep\n');
});

test('leaves dirty base alone with a notice that clears once the owner catches up', async t => {
  const f = await fixture(t);
  await writeFile(join(f.repo, 'source'), 'owner edit\n');
  const result = await f.update();
  assert.equal(result.status, 'skipped'); assert.match(result.reason!, /uncommitted changes/);
  assert.equal(f.git('rev-parse', 'Develop'), f.before);
  assert.equal(await readFile(join(f.repo, 'source'), 'utf8'), 'owner edit\n');
  assert.equal(JSON.parse(await readFile(f.notice, 'utf8')).commit, f.commit);
  assert.equal((await localBaseNotice(f.store, f.project))?.text, result.reason);
  await writeFile(join(f.repo, 'source'), 'before\n');
  f.git('merge', '--ff-only', f.commit);
  assert.equal(await localBaseNotice(f.store, f.project), null);
  await assert.rejects(readFile(f.notice), { code: 'ENOENT' });
});

test('leaves a local base with its own commits alone', async t => {
  const f = await fixture(t);
  await writeFile(join(f.repo, 'owner-file'), 'local\n');
  f.git('add', 'owner-file'); f.git('commit', '-m', 'Owner commit');
  const own = f.git('rev-parse', 'HEAD');
  const result = await f.update();
  assert.equal(result.status, 'skipped'); assert.match(result.reason!, /commits that aren't on the remote/);
  assert.equal(f.git('rev-parse', 'Develop'), own);
  assert.equal(await readFile(join(f.repo, 'source'), 'utf8'), 'before\n');
});

test('disabled setting leaves the branch alone without writing a notice', async t => {
  const f = await fixture(t);
  const result = await keepLocalBase(f.store, { ...f.project, keep_local_base: false }, 'Develop', f.commit, AbortSignal.timeout(10000));
  assert.equal(result.status, 'off');
  assert.equal(f.git('rev-parse', 'Develop'), f.before);
  assert.equal(await readFile(join(f.repo, 'source'), 'utf8'), 'before\n');
  await assert.rejects(readFile(f.notice), { code: 'ENOENT' });
});
