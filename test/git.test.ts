import assert from 'node:assert/strict';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildNumber, git as workerGit, nextBuild } from '../src/worker/git.ts';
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
  await workerGit(chat, ['status', '--short'], signal);
  await workerGit(chat, ['push', remote, 'HEAD:refs/heads/main'], signal);
  await workerGit(repo, ['worktree', 'add', landing, 'landing'], signal);
  await workerGit(landing, ['commit', '--allow-empty', '-qm', 'Landing commit'], signal);
  assert.deepEqual((await readdir(root)).filter(file => file.endsWith('-ran')), []);
});
