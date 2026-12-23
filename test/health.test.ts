import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { fixture } from './context-fixture.ts';
import { fixture as serverFixture } from './server-fixture.ts';
import { classifyGitError, cliCheck, HealthCheck, remoteCheck } from '../src/server/health.ts';
import { summary } from '../src/server/summary.ts';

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
  const cli = { command: process.execPath, args: [join(import.meta.dirname, 'fixtures/agent.mjs')] };
  await store.writeSettings({ ...await store.readSettings(), worker: { executables: { claude: cli, codex: cli } } });
  assert.match((await summary(store)).health?.line ?? '', /Health: 1 failure — Trial remote/);
});

test('remote health warns about Git LFS only for a committed filter assignment', async t => {
  const { store, root, repo, git } = await fixture(t);
  const attributes = join(repo, '.gitattributes');
  const health = new HealthCheck(store, { enabled: false, idle: async () => true });
  await writeFile(attributes, '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  git('add', '.gitattributes'); git('commit', '-qm', 'Track binaries with LFS');
  assert.ok(!(await health.check('remote')).items.some(item => item.id === 'lfs-trial'));
  const remote = join(root, 'lfs-remote.git');
  execFileSync('git', ['init', '--bare', '-q', '-b', 'main', remote]);
  git('remote', 'add', 'origin', remote);
  git('remote', 'add', 'upstream', remote);
  git('push', '-qu', 'upstream', 'main');
  const item = (await health.check('remote')).items.find(item => item.id === 'lfs-trial');
  assert.equal(item?.status, 'warn');
  assert.equal(item?.fix, 'git lfs push --all upstream main');

  await writeFile(attributes, ' # *.bin filter=lfs\n*.zip filter=lfsx\n*.bin -filter=lfs\n"file filter=lfs name" text\n');
  await writeFile(join(repo, 'example.gitattributes'), '*.bin filter=lfs\n');
  git('add', 'example.gitattributes');
  git('commit', '-qam', 'Remove LFS assignments');
  assert.ok(!(await health.check('remote')).items.some(item => item.id === 'lfs-trial'));
});

test('saving a passing health result refreshes the board without a task change', async t => {
  const { store, json, fetch, base, beforeClose } = await serverFixture(t, () => ({ workerEnabled: false }));
  const path = await store.path('health.json');
  const item = { id: 'remote-ibird-react', group: 'remote', title: 'Project remote', message: 'Saved result' };
  const save = (status: string) => writeFile(path, JSON.stringify({ checked_at: new Date().toISOString(), items: [{ ...item, status }] }));
  await save('fail');
  assert.equal((await json('/api/overview')).data.health.failing, 1);

  const abort = new AbortController();
  beforeClose(() => abort.abort());
  const timeout = setTimeout(() => abort.abort(), 5000);
  try {
    const stream = await fetch(base + '/api/stream', { signal: abort.signal });
    const reader = stream.body!.getReader();
    await save('pass');
    store.changes.emit('change', { path });
    const decoder = new TextDecoder();
    let buffer = '';
    while (!buffer.includes('event: overview\n')) {
      const chunk = await reader.read();
      assert.ok(!chunk.done);
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    assert.equal((await json('/api/overview')).data.health.failing, 0);
  } finally { clearTimeout(timeout); abort.abort(); }
});

test('health warns at the board response time and idle CPU limits', async t => {
  const { store } = await fixture(t);
  const health = new HealthCheck(store, { enabled: false, idle: async () => true, run: async () => 'CLI unavailable' });
  for (const [ms, cpu, status] of [[299, 4.9, 'pass'], [300, 5, 'warn']] as const) {
    health.recordOverview(ms, 300_000);
    // Supply the sampler's reading without waiting a minute or depending on machine load.
    Object.assign(health, { idleCorePercent: cpu });
    const { items } = await health.view();
    for (const id of ['overview-duration', 'idle-cpu']) {
      assert.equal(items.find(item => item.id === id)?.status, status, id);
    }
  }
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
    const ok = agent === 'claude' ? 'OK.\n\nExtra commentary.' : 'OK';
    const failure = 'Rate limit reached\nExpected reply: OK';
    const replies = ['1.2.3', login, ok, '1.2.3', login, '1.2.3', 'signed out', '1.2.3', login, failure];
    const model = agent === 'claude' ? 'haiku' : 'gpt-6-luna';
    const calls: string[][] = [];
    const run = async (_agent: string, args: string[]) => { calls.push(args); const next = replies.shift(); if (!next) throw new Error('missing'); return next; };
    const passed = await cliCheck(agent, idle, run, model);
    assert.equal(passed.status, 'pass');
    assert.equal(passed.detail, '1.2.3\n' + ok);
    const flag = calls[2].indexOf('--model');
    assert.ok(flag >= 0);
    assert.equal(calls[2][flag + 1], model);
    const deferred = await cliCheck(agent, async () => false, run, model);
    assert.equal(deferred.status, 'pass'); assert.match(deferred.message, /runs when the board is idle/); // signed in is verified; a busy board is not a warning
    const signedOut = await cliCheck(agent, idle, run, model);
    assert.match(signedOut.fix!, /login/);
    assert.equal(signedOut.detail, 'signed out');
    const wrongReply = await cliCheck(agent, idle, run, model);
    assert.equal(wrongReply.status, 'warn');
    assert.equal(wrongReply.detail, failure);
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

test('CLI health explains when no action is needed and what to try when verification is incomplete', async () => {
  const run = async (_agent: string, args: string[]) =>
    args[0] === '--version' ? '1.2.3' : args[0] === 'login' ? 'Logged in using ChatGPT' : 'OK';
  const passed = await cliCheck('codex', async () => true, run, 'gpt-6-luna');
  assert.match(passed.message, /There is nothing to do/);
  const skipped = await cliCheck('codex', async () => true, run);
  assert.match(skipped.message, /Sign-in works.*skipped the reply test/);
  assert.match(skipped.message, /If work with this agent stalls, check that it can answer in a terminal/);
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
  assert.deepEqual(full.checked, { remote: full.checked_at, cli: full.checked_at, disk: full.checked_at, secrets: full.checked_at });
});

test('provider settings report the chosen route, test the configured CLI and skip disabled health checks', async t => {
  const { json, store } = await serverFixture(t);
  assert.equal((await json('/api/settings', 'PUT', { providers: { codex: { off: true } } })).status, 200);
  const { data } = await json('/api/providers?project=ibird-react');
  assert.equal(data.providers.codex.problem, 'off');
  assert.equal(data.providers.claude.signed_in, true);
  assert.ok(data.routes.some((row: any) => row.configured.agent === 'codex' && row.using?.agent === 'claude'));
  await writeFile(await store.path('models.json'), JSON.stringify({ agents: { claude: [{ id: 'opus' }] } }));
  const tested = await json('/api/providers/test', 'POST', { agent: 'claude' });
  assert.equal(tested.data.status, 'warn');
  const after = (await json('/api/providers')).data.providers.claude;
  assert.equal(after.version, '1.0.0');
  assert.equal(after.last_test.at, tested.data.at);
  const checked = await new HealthCheck(store, { enabled: false, idle: async () => false, run: async (agent, args) => {
    assert.equal(agent, 'claude');
    return args.includes('--version') ? '2.0.0' : '{"authMethod":"claude.ai"}';
  } }).check('cli');
  assert.deepEqual(checked.items.map(item => [item.agent, item.status]), [['claude', 'warn'], ['codex', 'info']]);
  assert.match((await json('/api/summary')).data.providers[0].text, /uses Claude/i);
});

test('saving one provider limit preserves the other and work settings preserve both', async t => {
  const { json } = await serverFixture(t);
  assert.equal((await json('/api/settings', 'PUT', { ceilings: { claude: 80, codex: 60 } })).status, 200);
  assert.equal((await json('/api/settings', 'PUT', { ceilings: { codex: null } })).status, 200);
  assert.deepEqual((await json('/api/settings')).data.ceilings, { claude: 80, codex: null });

  const saved = await json('/api/settings', 'PUT', { ceilings: { claude: 70 } });
  assert.equal(saved.status, 200);
  const expected = { claude: 70, codex: null };
  assert.deepEqual(saved.data.ceilings, expected);
  assert.equal((await json('/api/settings', 'PUT', { landing_batch_size: saved.data.landing_batch_size })).status, 200);
  assert.deepEqual((await json('/api/settings')).data.ceilings, expected);

  assert.equal((await json('/api/settings', 'PUT', { ceilings: { claude: 150 } })).status, 400);
  assert.deepEqual((await json('/api/settings')).data.ceilings, expected);
});
