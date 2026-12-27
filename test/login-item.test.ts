import test from 'node:test';
import { EventEmitter } from 'node:events';
import type { spawn } from 'node:child_process';
import { LoginItem, reloadCommand } from '../src/server/login-item.ts';
import { SetupFix } from '../src/server/setup-fix.ts';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { ForemanStore } from '../src/core/index.ts';
import { installLoginItem, uninstallLoginItem } from '../scripts/install-login-item.ts';
import { fixture } from './server-fixture.ts';
import { setupHtml } from '../src/ui/page-setup.js';

test('login item uses this checkout, explicit Node, logs and a temporary home only', async t => {
  const home = await mkdtemp(join(tmpdir(), 'foreman-login-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = await installLoginItem({ home, checkout: join(home, 'Example & Project'), node: '/opt/homebrew/bin/node', loginPath: '/owner/node/bin:/usr/bin' });
  const plist = await readFile(path, 'utf8');
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(plist, /<key>KeepAlive<\/key><true\/>/);
  assert.match(plist, /Example &amp; Project/); assert.match(plist, /\/opt\/homebrew\/bin/);
  assert.match(plist, /data\/logs\/foreman.out.log/);
  assert.match(plist, /\/owner\/node\/bin/);
  const store = await ForemanStore.open(join(home, 'Example & Project', 'data'), { watch: false });
  t.after(() => store.close());
  assert.equal((await store.readSettings()).budget.minutes, 45);
  assert.equal((await store.listProjects()).length, 0);
  await uninstallLoginItem(home);
  await assert.rejects(readFile(path), { code: 'ENOENT' });
});

async function loginFixture(t: test.TestContext, existingRoot?: string, inMemory = false) {
  const root = existingRoot ?? await mkdtemp(join(tmpdir(), 'foreman-launchctl-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = join(root, 'launchctl'), state = join(root, 'state'), calls = join(root, 'calls');
  await writeFile(executable, `#!${process.execPath}
import { readFileSync, writeFileSync, appendFileSync, existsSync, unlinkSync } from 'node:fs';
const args = process.argv.slice(2), root = ${JSON.stringify(root)};
appendFileSync(root + '/calls', JSON.stringify(args) + '\\n');
if (args[0] === 'print') {
  if (!existsSync(root + '/state')) process.exit(113);
  console.log('pid = ' + readFileSync(root + '/state', 'utf8'));
} else if (args[0] === 'bootstrap') {
  if (existsSync(root + '/fail')) process.exit(5);
  if (!existsSync(args[2])) process.exit(2);
  writeFileSync(root + '/state', '999999');
} else if (args[0] === 'bootout') {
  if (existsSync(root + '/fail')) process.exit(5);
  if (existsSync(root + '/state')) unlinkSync(root + '/state');
} else process.exit(2);
`, { mode: 0o755 });
  let exits = 0;
  const f = await fixture(t, () => ({ loginItem: { home: root, checkout: root, launchctl: executable, uid: 501, loginPath: '/owner/node/bin:/usr/bin', exit: () => { exits++; } } }), { inMemory });
  return { ...f, root, state, calls, exits: () => exits, plist: join(root, 'Library/LaunchAgents/dev.foreman.plist') };
}

test('settings report plist and loaded job independently; enable hands over after responding, disable removes both', async t => {
  const f = await loginFixture(t);
  assert.deepEqual((await f.json('/api/settings')).data.login_item, { installed: false, active: false });
  await writeFile(f.state, '999999');
  assert.deepEqual((await f.json('/api/settings')).data.login_item, { installed: false, active: true });
  await rm(f.state);
  const enabled = await f.json('/api/settings/login-item', 'POST', { enabled: true });
  assert.equal(enabled.status, 200);
  assert.deepEqual(enabled.data, { login_item: { installed: true, active: true } });
  assert.equal(f.exits(), 0);
  assert.equal((await f.json('/api/settings/login-item', 'POST', { enabled: true })).status, 409);
  const plist = await readFile(f.plist, 'utf8');
  assert.ok(plist.includes(f.root)); assert.match(plist, /\/owner\/node\/bin/);
  const deadline = Date.now() + 30000;
  while (f.exits() !== 1 && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
  assert.equal(f.exits(), 1);
  const replacement = await loginFixture(t, f.root);
  const disabled = await replacement.json('/api/settings/login-item', 'POST', { enabled: false });
  assert.deepEqual(disabled.data, { login_item: { installed: false, active: false } });
  await assert.rejects(readFile(f.plist), { code: 'ENOENT' });
  const calls = (await readFile(f.calls, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.ok(calls.some(args => JSON.stringify(args) === JSON.stringify(['bootstrap', 'gui/501', f.plist])));
  assert.ok(calls.some(args => JSON.stringify(args) === JSON.stringify(['bootout', 'gui/501/dev.foreman'])));
  // A failed bootstrap must not schedule a handover.
  await writeFile(join(f.root, 'fail'), '');
  assert.equal((await replacement.json('/api/settings/login-item', 'POST', { enabled: true })).status, 500);
  await new Promise(r => setTimeout(r, 1100)); assert.equal(replacement.exits(), 0);
  assert.deepEqual((await replacement.json('/api/settings')).data.login_item, { installed: true, active: false });
});

test('login item validates the toggle and refuses every busy task state without installing', async t => {
  const f = await loginFixture(t);
  for (const enabled of [undefined, 'true', 1, null]) assert.equal((await f.json('/api/settings/login-item', 'POST', { enabled })).status, 400);
  const project = (await f.store.listProjects())[0];
  const task = await f.store.createTask(project.id, { title: 'Busy', request: '' });
  for (const state of ['planning', 'running', 'checking', 'landing'] as const) {
    await f.store.updateTask(task.id, task => ({ ...task, state }));
    const result = await f.json('/api/settings/login-item', 'POST', { enabled: true });
    assert.equal(result.status, 409);
    assert.equal(result.data.error, 'Wait until nothing is running, then turn this on.');
  }
  await assert.rejects(readFile(f.plist), { code: 'ENOENT' });
  assert.equal(f.exits(), 0);
});

test('disabling the launchd-owned process responds before bootout can stop it', async t => {
  const f = await loginFixture(t);
  for (const [key, value] of Object.entries({ XPC_SERVICE_NAME: 'dev.foreman', XPC_FLAGS: '0x0', FOREMAN_DATA: join(f.root, 'nonexistent') })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  await installLoginItem({ home: f.root, checkout: f.root, loginPath: '/usr/bin' });
  await writeFile(f.state, String(process.pid));
  const result = await f.json('/api/settings/login-item', 'POST', { enabled: false });
  assert.equal(result.status, 200);
  assert.equal(result.data.message, 'Foreman will stop now. Start it again with npm start.');
  assert.equal(await readFile(f.state, 'utf8'), String(process.pid));
  // bootout removes its state before the child exits; wait for the whole handover.
  const deadline = Date.now() + 30000;
  while (f.exits() !== 1 && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
  await assert.rejects(readFile(f.state), { code: 'ENOENT' });
  assert.equal(f.exits(), 1);
});

test('a verified Node rewrites the login item and reloads it; other paths are refused', async t => {
  const f = await loginFixture(t), node = '/verified/bin/node';
  t.mock.method(SetupFix.prototype, 'restartTarget', () => node);
  t.mock.method(SetupFix.prototype, 'loginTarget', () => '/stable/bin/node');
  // The HTTP fixture can use an in-memory socket with no peer address.
  f.server.prependListener('connection', socket => Object.defineProperty(socket, 'remoteAddress', { value: '127.0.0.1' }));
  const change = (path: string, headers: Record<string, string> = {}) => f.fetch(f.base + '/api/settings/login-item', {
    method: 'POST', headers: { Origin: f.base, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ enabled: true, node: path }),
  });
  assert.equal((await change(node, { 'X-Forwarded-For': '192.0.2.1' })).status, 403);
  assert.equal((await change('/unverified/node')).status, 400);
  await assert.rejects(readFile(f.plist), { code: 'ENOENT' });
  await writeFile(f.state, '999999');
  assert.equal((await change(node)).status, 200);
  assert.ok((await readFile(f.plist, 'utf8')).includes('<key>ProgramArguments</key><array><string>/stable/bin/node</string>'));
  const calls = (await readFile(f.calls, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(calls.slice(-2), [['bootout', 'gui/501/dev.foreman'], ['bootstrap', 'gui/501', f.plist]]);

  await writeFile(f.state, String(process.pid));
  const child = Object.assign(new EventEmitter(), { unref: t.mock.fn() });
  const spawnReload = t.mock.fn(() => child);
  const item = new LoginItem({ home: f.root, checkout: f.root, launchctl: join(f.root, 'launchctl'), uid: 501,
    loginPath: '/usr/bin', spawnReload: spawnReload as unknown as typeof spawn });
  const result = await item.change(true, node);
  assert.equal(result.stop, true);
  assert.equal(result.reload, f.plist);
  assert.equal(await readFile(f.state, 'utf8'), String(process.pid));
  assert.equal(spawnReload.mock.callCount(), 0);
  const failed = t.mock.fn();
  item.afterResponse(true, result.reload, failed);
  const command = reloadCommand(item.job, item.domain, f.plist);
  assert.deepEqual(command, ['/bin/sh', ['-c', '/bin/sleep 1; /bin/launchctl bootout "$1" && /bin/launchctl bootstrap "$2" "$3"', 'foreman-reload', 'gui/501/dev.foreman', 'gui/501', f.plist]]);
  assert.deepEqual(spawnReload.mock.calls[0].arguments, [...command, { detached: true, stdio: 'ignore' }]);
  assert.equal(child.unref.mock.callCount(), 1);
  child.emit('close', 1);
  assert.equal(failed.mock.callCount(), 1);
  assert.ok(item.needsReload);
});

test('setup repairs a stale login item after a manual restart on supported Node', async t => {
  const f = await loginFixture(t, undefined, true);
  const target = await realpath(process.execPath), shellBin = join(f.root, 'fnm_multishells');
  const link = join(shellBin, 'node');
  await mkdir(shellBin);
  await symlink(target, link);
  const path = process.env.PATH;
  process.env.PATH = [shellBin, path].filter(Boolean).join(':');
  t.after(() => { if (path === undefined) delete process.env.PATH; else process.env.PATH = path; });
  f.server.prependListener('connection', socket => Object.defineProperty(socket, 'remoteAddress', { value: '127.0.0.1' }));
  await installLoginItem({ home: f.root, checkout: f.root, node: '/old/node', loginPath: '/usr/bin' });

  const status = (await f.json('/api/setup')).data;
  assert.equal(status.mac.nodeReady, true);
  assert.equal(status.restart.target, target);
  assert.equal(status.restart.login, 'old');
  assert.notEqual(status.restart.node, link);
  if (status.restart.node !== join(homedir(), '.volta/bin/node')) assert.equal(await realpath(status.restart.node), target);
  const html = setupHtml(status);
  assert.match(html, /data-setup-action="repair">Start at login with the new Node/);
  assert.doesNotMatch(html, /data-setup-action="restart"/);

  const response = await f.fetch(f.base + '/api/settings/login-item', {
    method: 'POST', headers: { Origin: f.base, 'Content-Type': 'application/json' }, body: JSON.stringify({ setup: true, enabled: true, node: status.restart.target }),
  });
  assert.equal(response.status, 200);
  const repaired = (await f.json('/api/setup')).data;
  assert.deepEqual(repaired.login, { installed: true, active: true, node: status.restart.node });
  assert.equal(repaired.restart, undefined);
});
