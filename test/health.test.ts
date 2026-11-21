import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { fixture } from './context-fixture.ts';
import { classifyGitError, cliCheck, remoteCheck } from '../src/server/health.ts';
import { message, summary } from '../src/server/summary.ts';

test('remote check uses the base branch and preserves a useful git error', async t => {
  const { store, root, git } = await fixture(t);
  const remote = join(root, 'origin.git'), project = await store.getProject('trial');
  execFileSync('git', ['init', '--bare', '-q', '-b', 'main', remote]);
  const local = await remoteCheck(project);
  assert.match(local.message, /no remote/);
  assert.equal(local.status, 'pass');
  git('remote', 'add', 'upstream', remote); git('push', '-q', 'upstream', 'main');
  assert.equal((await remoteCheck(project)).status, 'pass');
  const teammate = join(root, 'teammate');
  execFileSync('git', ['clone', '-q', remote, teammate]);
  execFileSync('git', ['-C', teammate, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'Advance main']);
  execFileSync('git', ['-C', teammate, 'push', '-q', 'origin', 'main']);
  git('remote', 'add', 'origin', join(root, 'unused.git'));
  git('config', 'branch.main.remote', 'upstream');
  assert.equal((await remoteCheck(project)).status, 'pass');
  git('remote', 'set-url', 'upstream', join(root, 'missing.git'));
  const failure = await remoteCheck(project);
  assert.equal(failure.status, 'fail');
  assert.match(failure.detail!, /does not appear to be a git repository/);
  assert.match(failure.fix!, /remote set-url upstream/);
  await writeFile(await store.path('health.json'), JSON.stringify({ checked_at: new Date().toISOString(), items: [failure] }));
  assert.match(message(await summary(store), 'today'), /Health: 1 failure — Trial remote/);
});

test('remote errors distinguish host, trust, access and network problems', () => {
  assert.match(classifyGitError('Could not resolve hostname').message, /host moved/);
  assert.match(classifyGitError('Host key verification failed').fix!, /ssh-keygen/);
  assert.match(classifyGitError('Permission denied (publickey)').message, /rejected/);
  assert.equal(classifyGitError('Network is unreachable').status, 'warn');
});

test('CLI checks distinguish subscription replies, deferred prompts, login and missing executables', async () => {
  const idle = async () => true;
  for (const agent of ['claude', 'codex'] as const) {
    const login = agent === 'claude' ? '{"authMethod":"claude.ai"}' : 'Logged in using ChatGPT';
    const replies = ['1.2.3', login, 'OK', '1.2.3', login, '1.2.3', 'signed out', '1.2.3', login, 'Rate limit reached'];
    const run = async () => { const next = replies.shift(); if (!next) throw new Error('missing'); return next; };
    assert.equal((await cliCheck(agent, idle, run)).status, 'pass');
    assert.equal((await cliCheck(agent, async () => false, run)).status, 'warn');
    const signedOut = await cliCheck(agent, idle, run);
    assert.match(signedOut.fix!, /login/);
    assert.equal(signedOut.detail, 'signed out');
    const wrongReply = await cliCheck(agent, idle, run);
    assert.equal(wrongReply.status, 'fail');
    assert.equal(wrongReply.detail, 'Rate limit reached');
    const missing = await cliCheck(agent, idle, run);
    assert.equal(missing.fix, 'type -a ' + agent);
    assert.equal(missing.detail, 'missing');
  }
});
