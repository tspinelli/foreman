import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildNumber, nextBuild } from '../src/worker/git.ts';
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
