import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { researchGit } from '../src/worker/research-git.ts';

test('report Git reads shared committed history without private file contents or helpers', async t => {
  const repo = await mkdtemp(join(await realpath(tmpdir()), 'report-git-'));
  t.after(() => rm(repo, { recursive: true, force: true }).catch(error => {
    if (error.code !== 'EPERM' && error.code !== 'ENOTEMPTY') throw error;
  }));
  const git = (args: string[], input?: string) => execFileSync('git', args, {
    cwd: repo, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  }).trim();
  const stage = (file: string, content: string) => {
    const hash = git(['hash-object', '-w', '--stdin'], content);
    git(['update-index', '--add', '--cacheinfo', '100644', hash, file]);
    return hash;
  };
  const commit = (message: string) => git(['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', message]);
  git(['init', '-q', '-b', 'main']);
  const secret = 'synthetic-history-canary';
  const blob = stage('.env', secret + '\n');
  stage('nested/.EnV/key.txt', secret + '\n');
  stage('nested/config[local].txt', secret + '\n');
  stage('nested/colon:.env', secret + '\n');
  stage('nested/backslash\\.env', secret + '\n');
  stage('nested/readme.txt', 'public nested file\n');
  stage('src.txt', 'public base\n');
  commit('first release');
  git(['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'tag', '-a', '-m', 'release note', 'v1']);
  git(['tag', 'blob-tag', blob]);
  stage('.env.example', secret + '\n');
  commit('private-only change');
  stage('src.txt', 'public update\n');
  commit('next release');
  const head = git(['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit-tree', git(['write-tree']), '-p', 'v1^{commit}', '-p', 'HEAD', '-m', 'release merge']);
  git(['update-ref', 'refs/remotes/origin/main', head]);

  const marker = join(repo, 'helper-ran');
  const helper = join(repo, 'helper.sh');
  await writeFile(helper, '#!/bin/sh\ntouch "$(dirname "$0")/helper-ran"\ncat\n', { mode: 0o700 });
  for (const key of ['gpg.program', 'core.alternateRefsCommand', 'filter.canary.clean', 'diff.canary.textconv']) git(['config', key, helper]);
  const worktree = join(repo, 'copy');
  git(['worktree', 'add', '--quiet', '--detach', '--no-checkout', worktree, head]);
  await writeFile(join(worktree, '.gitattributes'), 'src.txt filter=canary diff=canary\n');
  await writeFile(join(worktree, 'src.txt'), 'uncommitted edit\n');
  const read = (...args: string[]) => researchGit(worktree, args, ['nested/config[local].txt']);

  const pathLog = await read('log', '--oneline', '-2', '--', 'src.txt');
  assert.match(pathLog, /first release/);
  assert.doesNotMatch(pathLog, /release merge|private-only change/);
  const range = 'v1..HEAD';
  const patchLog = await read('log', '-p', range);
  const showRange = await read('show', range);
  for (const output of [await read('log', '--oneline', range), patchLog, showRange]) {
    assert.match(output, /release merge/);
    assert.match(output, /next release/);
    assert.match(output, /private-only change/);
  }
  for (const output of [patchLog, showRange]) assert.match(output, /\+public update/);
  const show = await read('show', 'v1');
  assert.match(show, /first release[\s\S]*\+public base/);
  assert.equal(await read('show', 'v1:src.txt'), 'public base\n');
  const all = await read('show', '--all');
  assert.match(all, /next release/);
  for (const output of [show, all, patchLog, showRange, await read('diff', 'v1', 'HEAD')]) {
    assert.doesNotMatch(output, /synthetic-history-canary|\.env\.example|config\[local\]\.txt|uncommitted edit/);
  }
  assert.match(await read('diff', '--stat', 'v1', 'HEAD', '--', 'src.txt'), /src\.txt/);
  assert.match(await read('blame', '-L', '1,1', '--', 'src.txt'), /public update/);
  assert.match(await read('tag'), /^v1$/m);
  assert.doesNotMatch(await read('tag', '--format=%(contents)', 'blob-tag'), /synthetic-history-canary/);
  assert.match(await read('branch', '-r'), /origin\/main/);
  assert.equal((await read('rev-list', '--count', range)).trim(), '3');
  assert.match(await read('grep', '-n', '-e', 'public', 'v1'), /src\.txt:1:public base/);
  assert.equal(await read('grep', 'synthetic-history'), '');
  assert.match(await read('ls-tree', 'v1', '--', 'src.txt'), /blob .*src\.txt/);
  for (const args of [
    ['ls-tree', 'v1'], ['ls-tree', '-r', 'v1'], ['ls-tree', '-r', '--name-only', 'v1'],
    ['show', 'v1:.'], ['show', 'v1:nested'], ['cat-file', '-p', 'v1:nested'],
  ]) {
    const output = await read(...args);
    assert.doesNotMatch(output, /\.env|config\[local\]\.txt|colon:|backslash/i);
    assert.match(output, args.at(-1) === 'v1:nested' ? /readme\.txt/ : /src\.txt/);
    if (args[0] === 'show') assert.match(output, /^tree [^\n]+\n\n/);
  }
  await assert.rejects(read('show', 'v1', 'v1:nested'), /one folder at a time/);
  assert.equal(await read('cat-file', '-p', 'v1:src.txt'), 'public base\n');
  assert.equal(await read('describe', '--tags', 'v1'), 'v1\n');
  assert.equal(await read('merge-base', 'origin/main', 'HEAD'), head + '\n');

  for (const args of [
    ['commit'], ['checkout'], ['tag', '-d', 'v1'], ['fetch'], ['diff', '--cached', 'HEAD'],
    ['log', '--show-signature'], ['log', '--alternate-refs'], ['log', '--format=format:%+G?'],
    ['log', '--format=%G?'], ['log', '--follow', '--', 'src.txt'], ['log', '-L1,5:src.txt'],
    ['tag', '-v', 'v1'], ['tag', '--format=%(raw)', 'blob-tag'],
  ]) await assert.rejects(read(...args), /not allowed|not available|only run/);
  for (const args of [
    ['show', 'v1:.env'], ['show', 'v1:./nested/../.env'], ['show', 'v1:nested/config[local].txt'],
    ['grep', '-e', 'synthetic', 'v1', '--', 'nested/.EnV/key.txt'],
    ['cat-file', '-p', blob], ['show', 'blob-tag'], ['show', ':src.txt'],
    ['cat-file', '-p', 'HEAD^{tree}'], ['diff', 'HEAD'],
  ]) await assert.rejects(read(...args), /private|committed/);
  await assert.rejects(stat(marker), { code: 'ENOENT' });
});
