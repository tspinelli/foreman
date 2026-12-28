import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, truncate, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fixture } from './server-fixture.ts';

test('preflight finds mentioned ignored folders, skips generated, unmentioned and shared inputs, and refreshes', async t => {
  const { dir, store, json } = await fixture(t), repo = join(dir, 'repo');
  await mkdir(join(repo, 'app'), { recursive: true });
  const git = (...args: string[]) => promisify(execFile)('git', ['-C', repo, ...args]);
  await git('init', '-b', 'main');
  await writeFile(join(repo, '.gitignore'), '*.mlpackage/\nnode_modules/\n.hidden/\n*.log\nweights/\nexports/\ndocker-data/\n');
  for (const path of ['app/Bird model.mlpackage', 'app/Unused.mlpackage', 'app/Shared.mlpackage', 'app/node_modules/Generated.mlpackage', 'app/.hidden/Private.mlpackage', 'app/weights', 'app/exports', 'app/docker-data']) {
    await mkdir(join(repo, path), { recursive: true }); await writeFile(join(repo, path, 'data'), 'fixture');
  }
  await writeFile(join(repo, 'app', 'build.pbxproj'), '"Bird model.mlpackage" "Shared.mlpackage" "Generated.mlpackage" "Private.mlpackage" weights/data');
  await writeFile(join(repo, 'app', 'package.json'), JSON.stringify({ scripts: { build: "node -e 'module.exports = {}'" } }));
  await writeFile(join(repo, 'app', 'source.js'), 'module.exports = "./docker-data"');
  await writeFile(join(repo, 'app', 'source.test.js'), 'module.exports = "./docker-data"');
  await writeFile(join(repo, 'README.md'), 'Unused.mlpackage');
  await git('add', '.'); await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-m', 'fixture');
  await store.saveProject({ repo, base: 'main', subdir: 'app', share: ['Shared.mlpackage'] }, 'ibird-react');
  const result = await json('/api/projects/ibird-react/release/preflight');
  assert.equal(result.status, 200);
  assert.deepEqual(result.data.problems, [
    { path: 'Bird model.mlpackage', kind: 'missing-shared', mentioned_in: ['build.pbxproj'], directory: true, bytes: 7 },
    { path: 'weights', kind: 'missing-shared', mentioned_in: ['build.pbxproj'], directory: true, bytes: 7 },
  ]);
  await writeFile(join(repo, 'app', 'build.pbxproj'), 'weights/data');
  assert.deepEqual((await json('/api/projects/ibird-react/release/preflight')).data, result.data);
  assert.deepEqual((await json('/api/projects/ibird-react/release/preflight?refresh=1')).data.problems.map((p: any) => p.path), ['weights']);
  await store.saveProject({ share: ['Shared.mlpackage', 'Bird model.mlpackage', 'weights'] }, 'ibird-react');
  assert.equal((await json('/api/projects/ibird-react/release/preflight?refresh=1')).data.problems.length, 0);
  assert.equal((await json('/api/projects/unknown/release/preflight')).status, 404);
});

test('preflight withholds sharing for a large folder and marks SSH releases as local advice', async t => {
  const { dir, store, json } = await fixture(t), repo = join(dir, 'repo');
  await mkdir(join(repo, 'exports'), { recursive: true });
  await mkdir(join(repo, 'scripts'));
  const git = (...args: string[]) => promisify(execFile)('git', ['-C', repo, ...args]);
  await git('init', '-b', 'main');
  await writeFile(join(repo, '.gitignore'), 'exports/\n');
  await writeFile(join(repo, 'exports', 'payload'), '');
  const bytes = 51 * 1024 * 1024;
  await truncate(join(repo, 'exports', 'payload'), bytes);
  await writeFile(join(repo, 'compose.yaml'), 'volumes: ["exports:/data"]');
  await writeFile(join(repo, 'Dockerfile'), 'COPY ./exports /data');
  await writeFile(join(repo, 'scripts', 'release.sh'), 'sh ./scripts/stage.sh');
  await writeFile(join(repo, 'scripts', 'stage.sh'), 'cp -r ./exports /tmp/staging');
  await git('add', '.'); await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-m', 'fixture');
  await store.saveProject({ repo, base: 'main', release: 'sh ./scripts/release.sh && ssh nas build' }, 'ibird-react');
  const { status, data } = await json('/api/projects/ibird-react/release/preflight');
  assert.equal(status, 200);
  assert.equal(data.local_build_advice, true);
  assert.deepEqual(data.problems, [
    { path: 'exports', kind: 'missing-shared', mentioned_in: ['Dockerfile', 'compose.yaml', 'scripts/stage.sh'], directory: true, bytes, share_blocked: true },
  ]);
  const external = join(dir, 'release.sh');
  await writeFile(external, '#!/bin/sh\nssh -o BatchMode=yes nas build\n');
  const fromHome = relative(homedir(), external);
  for (const release of [
    "zsh -lic '$HOME/" + fromHome + "'",
    'bash "~/' + fromHome + '"',
    'sh -c "echo building && ssh nas build"',
  ]) {
    await store.saveProject({ repo, base: 'main', release }, 'ibird-react');
    assert.equal((await json('/api/projects/ibird-react/release/preflight')).data.local_build_advice, true, release);
  }
  await writeFile(external, '# ssh nas build\necho "ssh nas build"\n');
  await store.saveProject({ repo, base: 'main', release: "zsh -lic '$HOME/" + fromHome + "'" }, 'ibird-react');
  assert.equal((await json('/api/projects/ibird-react/release/preflight')).data.local_build_advice, undefined);
});

test('Cut checks the push destination and extra commands before reserving a release, and only overrides warnings', async t => {
  // Release job-cost recording can still be writing when the release finishes.
  const { dir, store, json, beforeClose } = await fixture(t, undefined, { cleanupRetries: 3 });
  const repo = join(dir, 'repo'), origin = join(dir, 'origin.git'), path = '/api/projects/ibird-react/release';
  beforeClose(async () => {
    assert.equal((await json(path + '/stop', 'POST', {})).status, 200);
  });
  const git = (...args: string[]) => promisify(execFile)('git', args);
  await git('init', '-b', 'main', repo);
  await git('-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'fixture');
  await git('clone', '--bare', repo, origin);
  await git('-C', repo, 'remote', 'add', 'origin', origin);
  await git('-C', repo, 'remote', 'set-url', '--push', 'origin', join(dir, 'missing.git'));
  await store.saveProject({ repo, base: 'main', release: 'sh "scripts/missing release.sh"', release_checks: ['echo test-failure; exit 1'] }, 'ibird-react');
  const refused = await json(path, 'POST', { anyway: true });
  assert.equal(refused.status, 409);
  assert.equal(refused.data.checks.find((c: { id: string }) => c.id === 'remote').status, 'fail');
  assert.equal(refused.data.checks.find((c: { id: string }) => c.id === 'command').status, 'fail');
  assert.equal(refused.data.checks.find((c: { id: string }) => c.id === 'extra-0').output, 'test-failure');
  await assert.rejects(access(await store.path('projects', 'ibird-react', 'release.json')), { code: 'ENOENT' });

  await git('-C', repo, 'remote', 'set-url', '--push', 'origin', origin);
  const release = 'true -archivePath build/App.xcarchive HEAD:refs/heads/main key:dir/file.p8 || foreman-missing-fixture-program > build/log.js';
  await store.saveProject({ release_checks: [], release }, 'ibird-react');
  const warning = await json(path, 'POST', {});
  assert.equal(warning.status, 409);
  const command = warning.data.checks.find((c: { id: string }) => c.id === 'command');
  assert.equal(command.status, 'warn');
  for (const argument of ['build/App.xcarchive', 'build/log.js', 'HEAD:refs/heads/main', 'key:dir/file.p8', 'foreman-missing-fixture-program']) {
    assert.ok(command.detail.includes(argument), argument);
  }
  assert.equal((await json(path, 'POST', { anyway: true })).status, 200);
  for (let i = 0; i < 200; i++) {
    const { state } = (await json(path)).data;
    if (!state.running) { assert.equal(state.ok, true, state.result); return; }
    await new Promise(done => setTimeout(done, 25));
  }
  assert.fail('The stub release did not finish.');
});
