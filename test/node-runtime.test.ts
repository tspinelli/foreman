import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { installLoginItem } from '../scripts/install-login-item.ts';
import { nodeExecutable, NodeRuntimeRemoved, replacementNode } from '../src/core/node-runtime.ts';

test('a removed Node falls back to the supported launch executable', () => {
  const launch = '/opt/homebrew/bin/node';
  assert.equal(nodeExecutable('/missing/foreman-node/bin/node', () =>
    replacementNode([launch], path => path === launch, () => 'v26.15.0')), launch);
  assert.equal(nodeExecutable(process.execPath, () => assert.fail('a present executable should not need a fallback')), process.execPath);
});

test('a removed Node with no supported replacement explains that a restart is needed', () => {
  const launch = '/opt/homebrew/bin/node';
  assert.throws(() => nodeExecutable('/missing/foreman-node/bin/node', () =>
    replacementNode([launch], () => true, () => 'v25.9.0')), NodeRuntimeRemoved);
});

test('the login item keeps a supported non-Homebrew executable over the launch path', async t => {
  const home = await mkdtemp(join(tmpdir(), 'foreman-node-login-'));
  const executable = process.execPath;
  t.after(() => { process.execPath = executable; });
  t.after(() => rm(home, { recursive: true, force: true }));
  const resolved = join(home, 'resolved-node');
  await symlink(executable, resolved);
  process.execPath = resolved;
  const plist = await installLoginItem({ home, checkout: home, loginPath: '/usr/bin' });
  assert.equal((await readFile(plist, 'utf8')).match(/<key>ProgramArguments<\/key><array><string>([^<]+)/)?.[1], resolved);
});

test('re-executing the same Node preserves the original launch path', async t => {
  const { reexecNode } = await import('../src/server/self-update.ts');
  const executable = process.execPath;
  t.after(() => { process.execPath = executable; });
  process.execPath = '/resolved/bin/node';
  const execve = t.mock.fn((_file: string, _argv: readonly string[]) => {});
  t.mock.method(process, 'execve', execve, {});
  reexecNode(process.execPath);
  reexecNode('/replacement/bin/node');
  assert.deepEqual(execve.mock.calls.map(({ arguments: [file, argv] }) => [file, argv[0]]), [
    [process.execPath, process.argv0],
    ['/replacement/bin/node', '/replacement/bin/node'],
  ]);
});

test('Node recovery checks login-item ownership even when checkout self-update is disabled', async t => {
  const { nodeHealth } = await import('../src/server/node-health.ts');
  const executable = process.execPath;
  process.execPath = '/missing/foreman-node/bin/node';
  t.after(() => { process.execPath = executable; });

  let ownershipChecks = 0;
  const health = nodeHealth({} as Parameters<typeof nodeHealth>[0], {
    enabled: false,
    options: { launchd: async () => { ownershipChecks++; return false; } },
  } as Parameters<typeof nodeHealth>[1], {
    changed() {},
    busy: () => true,
    reserve: async () => assert.fail('a process outside the login item must not reserve an automatic restart'),
    release() {},
  });
  t.after(() => health.stop());
  health.start();
  assert.match(health.message() ?? '', /Node was upgraded while Foreman was running/);
  assert.equal(ownershipChecks, 1);
});

test('self-update stays busy until all queued checks finish', async () => {
  const { SelfUpdate } = await import('../src/server/self-update.ts');
  const update = new SelfUpdate({} as ConstructorParameters<typeof SelfUpdate>[0], { enabled: false });
  const first = update.check('startup');
  const second = update.check('landed');
  assert.equal(update.inProgress, true);
  await first;
  assert.equal(update.inProgress, true);
  await second;
  assert.equal(update.inProgress, false);
});
