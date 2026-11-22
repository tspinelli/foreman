import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { fixture } from './context-fixture.ts';
import { classifyGitError, cliCheck, HealthCheck, remoteCheck } from '../src/server/health.ts';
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
    const model = agent === 'claude' ? 'haiku' : 'gpt-6-luna';
    const calls: string[][] = [];
    const run = async (_agent: string, args: string[]) => { calls.push(args); const next = replies.shift(); if (!next) throw new Error('missing'); return next; };
    assert.equal((await cliCheck(agent, idle, run, model)).status, 'pass');
    const flag = calls[2].indexOf('--model');
    assert.ok(flag >= 0);
    assert.equal(calls[2][flag + 1], model);
    const deferred = await cliCheck(agent, async () => false, run, model);
    assert.equal(deferred.status, 'pass'); assert.match(deferred.message, /runs when the board is idle/); // signed in is verified; a busy board is not a warning
    const signedOut = await cliCheck(agent, idle, run, model);
    assert.match(signedOut.fix!, /login/);
    assert.equal(signedOut.detail, 'signed out');
    const wrongReply = await cliCheck(agent, idle, run, model);
    assert.equal(wrongReply.status, 'fail');
    assert.equal(wrongReply.detail, 'Rate limit reached');
    const missing = await cliCheck(agent, idle, run, model);
    assert.equal(missing.fix, 'type -a ' + agent);
    assert.equal(missing.detail, 'missing');
  }
});

test('a signed-in CLI skips the reply when no light model is available', async () => {
  const calls: string[][] = [];
  const result = await cliCheck('codex', async () => true, async (_agent, args) => {
    calls.push(args);
    return args[0] === '--version' ? '1.2.3' : 'Logged in using ChatGPT';
  });
  assert.equal(result.status, 'warn');
  assert.deepEqual(calls, [['--version'], ['login', 'status']]);
});

test('disk checks preserve other results and only full checks refresh every timestamp', async t => {
  const { store } = await fixture(t);
  const old = '2020-01-01T00:00:00.000Z';
  const remote = { id: 'remote-trial', group: 'remote', status: 'pass', title: 'Trial remote', message: 'Saved result' };
  const path = await store.path('health.json');
  await writeFile(path, JSON.stringify({ checked_at: old, items: [remote, { id: 'old-space', group: 'disk' }] }));
  const health = new HealthCheck(store, { enabled: false, idle: async () => true, run: async () => 'CLI unavailable' });
  await health.check('disk');
  const partial = await health.view();
  assert.deepEqual(partial.items[0], remote);
  assert.ok(partial.items.some(item => item.id === 'space'));
  assert.ok(!partial.items.some(item => item.id === 'old-space'));
  assert.ok(partial.checked?.disk);
  assert.equal(partial.checked_at, old);
  await health.check();
  const full = await health.view();
  assert.notEqual(full.checked_at, old);
  assert.deepEqual(full.checked, { remote: full.checked_at, cli: full.checked_at, disk: full.checked_at });
});
