import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildNumber, checkAbsorbedWork, diff, diffBetween, git as workerGit, nextBuild, reviewFingerprint, snapshot } from '../src/worker/git.ts';
import { changedFilesPrompt } from '../src/worker/runner.ts';
import { taskTree } from '../src/worker/build-copy.ts';
import { fixture } from './context-fixture.ts';

test('build numbers come from the commit, preferring Xcode over the project BUILD file', async t => {
  const { repo, git } = await fixture(t);
  const signal = AbortSignal.timeout(20000);
  const build = join(repo, 'BUILD');
  await mkdir(join(repo, 'app'));
  await writeFile(build, '0\n');
  await writeFile(join(repo, 'app', 'BUILD'), '12\n');
  git('add', '.'); git('commit', '-qm', 'Add BUILD files');
  const withBuild = git('rev-parse', 'HEAD');
  assert.equal(await buildNumber(repo, withBuild, signal), 0);
  assert.equal(await nextBuild(repo, 'main'), '1');
  assert.equal(await nextBuild(repo, 'main', 'app'), '13');
  assert.equal(await buildNumber(repo, withBuild, signal, 'missing'), undefined);

  await writeFile(build, '12.5\n');
  await writeFile(join(repo, 'app', 'BUILD'), 'invalid\n');
  git('commit', '-qam', 'Write an invalid BUILD');
  assert.equal(await buildNumber(repo, 'HEAD', signal), undefined);
  assert.equal(await buildNumber(repo, 'HEAD', signal, 'app'), undefined);
  assert.equal(await buildNumber(repo, withBuild, signal), 0);

  await writeFile(build, '15\n');
  await writeFile(join(repo, 'app.pbxproj'), 'CURRENT_PROJECT_VERSION = 7;\n');
  git('add', '.'); git('commit', '-qm', 'Add an Xcode version alongside BUILD');
  assert.equal(await buildNumber(repo, 'HEAD', signal), 7);

  git('rm', 'BUILD', 'app/BUILD'); git('commit', '-qm', 'Keep only the Xcode version');
  assert.equal(await buildNumber(repo, 'HEAD', signal), 7);
});

test('Foreman Git commands skip hooks and fsmonitor in the owner checkout and task copies', async t => {
  const { root, repo, git } = await fixture(t);
  const chat = join(root, 'chat'), landing = join(root, '_temporary-landing-x'), remote = join(root, 'remote');
  git('worktree', 'add', '-qb', 'project-chat', chat);
  git('branch', 'landing');
  git('init', '--bare', '-q', remote);

  const hooks = join(root, 'hooks'), monitor = join(root, 'fsmonitor');
  await mkdir(hooks);
  for (const hook of ['pre-commit', 'pre-push', 'post-checkout']) {
    await writeFile(join(hooks, hook), `#!/bin/sh\ntouch ../${hook}-ran\n`, { mode: 0o755 });
  }
  await writeFile(monitor, '#!/bin/sh\ntouch ../fsmonitor-ran\nexit 1\n', { mode: 0o755 });
  git('config', 'core.hooksPath', hooks);
  git('config', 'core.fsmonitor', monitor);

  const signal = AbortSignal.timeout(20000);
  await writeFile(join(chat, 'pending.txt'), 'Pending change\n');
  assert.match(await changedFilesPrompt(chat, [], signal), /"pending\.txt"/);
  await workerGit(chat, ['status', '--short'], signal);
  await workerGit(chat, ['push', remote, 'HEAD:refs/heads/main'], signal);
  await workerGit(repo, ['worktree', 'add', landing, 'landing'], signal);
  await workerGit(landing, ['commit', '--allow-empty', '-qm', 'Landing commit'], signal);
  assert.deepEqual((await readdir(root)).filter(file => file.endsWith('-ran')), []);
});

test('Git pins cover streamed diffs, patch IDs and build tree snapshots', async t => {
  const { root, store, git } = await fixture(t);
  const project = await store.getProject('trial'), worktree = join(root, 'task');
  const base = git('rev-parse', 'HEAD'), branch = 'foreman/task';
  git('worktree', 'add', '-qb', branch, worktree);
  git('switch', '-qc', 'foreman/other-task');
  await writeFile(join(project.repo, 'other.txt'), 'other task\n');
  git('add', 'other.txt'); git('commit', '-qm', 'Other task');
  await writeFile(join(worktree, 'base.txt'), 'task commit\n');
  git('-C', worktree, 'commit', '-qam', 'Task change');
  await writeFile(join(worktree, 'base.txt'), 'uncommitted edit\n');
  const task = { ...await store.createTask(project.id, { title: 'Task', request: 'Edit base.txt' }), branch, base, worktree };

  const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = join(root, 'bin'), log = join(root, 'git-calls');
  await mkdir(bin);
  await writeFile(join(bin, 'git'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$FOREMAN_TEST_GIT_LOG"\nexec "$FOREMAN_TEST_REAL_GIT" "$@"\n', { mode: 0o755 });
  const previousPath = process.env.PATH;
  t.after(() => { process.env.PATH = previousPath; delete process.env.FOREMAN_TEST_GIT_LOG; delete process.env.FOREMAN_TEST_REAL_GIT; });
  process.env.PATH = `${bin}:${previousPath}`;
  process.env.FOREMAN_TEST_GIT_LOG = log;
  process.env.FOREMAN_TEST_REAL_GIT = realGit;

  const signal = AbortSignal.timeout(20000);
  await snapshot(task, signal);
  const stamp = await reviewFingerprint(task, project.base, signal);
  await diffBetween(task, project, base, signal);
  await diff(task, project.base, signal);
  await checkAbsorbedWork(task, stamp, stamp.commit, signal);

  const readCalls = async () => (await readFile(log, 'utf8')).trim().split('\n');
  const pinned = (call: string) => assert.match(call, /-c core\.hooksPath=\/dev\/null -c core\.fsmonitor=false/);
  const calls = await readCalls();
  assert.ok(calls.some(call => call.includes('log --format=')));
  assert.ok(calls.some(call => call.includes('patch-id --stable')));
  calls.forEach(pinned);

  await taskTree(worktree, signal);
  const treeCalls = (await readCalls()).slice(calls.length);
  assert.ok(treeCalls.some(call => call.endsWith('add -A')));
  treeCalls.forEach(pinned);
});

test('working diffs and build tree snapshots skip configured helpers', async t => {
  const { root, store, git } = await fixture(t);
  const project = await store.getProject('trial'), worktree = join(root, 'task'), branch = 'foreman/task';
  git('worktree', 'add', '-qb', branch, worktree);
  await writeFile(join(worktree, 'base.txt'), 'uncommitted edit\n');
  const hooks = join(root, 'hooks');
  await mkdir(hooks);
  for (const name of ['fsmonitor', 'external-diff', 'post-index-change']) {
    const directory = name === 'post-index-change' ? hooks : root;
    await writeFile(join(directory, name), `#!/bin/sh\ntouch ../${name}-ran\n`, { mode: 0o755 });
  }
  git('config', 'core.fsmonitor', join(root, 'fsmonitor'));
  git('-c', 'core.fsmonitor=false', 'config', 'core.hooksPath', hooks);
  git('-c', 'core.fsmonitor=false', 'config', 'diff.external', join(root, 'external-diff'));
  const task = { ...await store.createTask(project.id, { title: 'Task', request: 'Edit base.txt' }), branch, worktree };
  const signal = AbortSignal.timeout(20000);
  await snapshot(task, signal);
  assert.match(await diff(task, project.base, signal), /uncommitted edit/);
  await taskTree(worktree, signal);
  assert.deepEqual((await readdir(root)).filter(file => file.endsWith('-ran')), []);
});
