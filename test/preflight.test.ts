import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fixture } from './server-fixture.ts';

test('preflight finds mentioned ignored folders, skips generated, unmentioned and shared inputs, and refreshes', async t => {
  const { dir, store, json } = await fixture(t), repo = join(dir, 'repo');
  await mkdir(join(repo, 'app'), { recursive: true });
  const git = (...args: string[]) => promisify(execFile)('git', ['-C', repo, ...args]);
  await git('init', '-b', 'main');
  await writeFile(join(repo, '.gitignore'), '*.mlpackage/\nnode_modules/\n.hidden/\n*.log\nweights/\n');
  for (const path of ['app/Bird model.mlpackage', 'app/Unused.mlpackage', 'app/Shared.mlpackage', 'app/node_modules/Generated.mlpackage', 'app/.hidden/Private.mlpackage', 'app/weights']) {
    await mkdir(join(repo, path), { recursive: true }); await writeFile(join(repo, path, 'data'), 'fixture');
  }
  await writeFile(join(repo, 'app', 'build.pbxproj'), 'Bird model.mlpackage Shared.mlpackage Generated.mlpackage Private.mlpackage weights/data');
  await writeFile(join(repo, 'README.md'), 'Unused.mlpackage');
  await git('add', '.'); await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-m', 'fixture');
  await store.saveProject({ repo, base: 'main', subdir: 'app', share: ['Shared.mlpackage'] }, 'ibird-react');
  const result = await json('/api/projects/ibird-react/release/preflight');
  assert.equal(result.status, 200);
  assert.deepEqual(result.data.problems, [
    { path: 'Bird model.mlpackage', kind: 'missing-shared', mentioned_in: ['build.pbxproj'], directory: true },
    { path: 'weights', kind: 'missing-shared', mentioned_in: ['build.pbxproj'], directory: true },
  ]);
  await writeFile(join(repo, 'app', 'build.pbxproj'), 'weights/data');
  assert.deepEqual((await json('/api/projects/ibird-react/release/preflight')).data, result.data);
  assert.deepEqual((await json('/api/projects/ibird-react/release/preflight?refresh=1')).data.problems.map((p: any) => p.path), ['weights']);
  await store.saveProject({ share: ['Shared.mlpackage', 'Bird model.mlpackage', 'weights'] }, 'ibird-react');
  assert.equal((await json('/api/projects/ibird-react/release/preflight?refresh=1')).data.problems.length, 0);
  assert.equal((await json('/api/projects/unknown/release/preflight')).status, 404);
});
