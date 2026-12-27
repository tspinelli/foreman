import assert from 'node:assert/strict';
import { readFile, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { installLoginItem } from '../scripts/install-login-item.ts';
import { reexecNode, SelfUpdate } from '../src/server/self-update.ts';
import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { fromThisMac, restartText, SetupFix, setupPlan, signIn } from '../src/server/setup-fix.ts';
import { setupHtml } from '../src/ui/page-setup.js';
import { fixture } from './server-fixture.ts';

const home = '/Users/test', brew = '/opt/homebrew/bin/brew', miseData = home + '/.local/share/mise';
function machine(path: string, files: string[] = [], version = 'v0.16.1') {
  const calls: string[][] = [];
  return {
    home, miseData, node: '22.22.0', executable: path, resolve: (p: string) => p, exists: (p: unknown) => files.includes(String(p)),
    folders: () => ['26.2.3', '26.11.0', '27.0.0'], stamp: () => '1:1', calls,
    findCommand: (name: string) => files.find(p => p === '/opt/homebrew/bin/' + name),
    readCommand: (command: string[]) => { calls.push(command); return version; },
  };
}

test('supported Node preserves live Homebrew links through upgrades and ignores a removed executable', () => {
  const running = '/opt/homebrew/Cellar/node/26.1.0/bin/node';
  const upgraded = '/opt/homebrew/Cellar/node/26.2.0/bin/node';
  const bin = '/opt/homebrew/bin/node', opt = '/opt/homebrew/opt/node/bin/node';
  const paths = new Map([[running, running], [bin, running], [opt, running]]);
  const setup = new SetupFix({ ...machine(running), node: '26.1.0',
    exists: path => typeof path === 'string' && paths.has(path), resolve: path => paths.get(path) ?? path });
  assert.equal(setup.loginTarget(), bin);
  for (const link of [bin, opt]) {
    paths.set(link, upgraded);
    assert.equal(setup.loginCurrent(link), true);
  }
  assert.equal(setup.loginTarget(), bin);
  paths.set(bin, upgraded.replace('/node/', '/node@26/'));
  assert.equal(setup.loginTarget(), opt);
  paths.set(opt, upgraded.replace('26.2.0', '25.0.0'));
  assert.equal(setup.loginTarget(), running);
  paths.set(bin, upgraded);
  paths.delete(running);
  assert.equal(setup.loginCurrent(bin), true);
  assert.equal(setup.restartTarget(), '');
  assert.equal(setup.loginTarget(), '');
});

test('supported Node preserves a matching Volta shim and falls back when its version changes', () => {
  const shim = home + '/.volta/bin/node', image = home + '/.volta/tools/image/node/26.1.0/bin/node';
  let version = 'v26.1.0';
  const setup = new SetupFix({ ...machine(image, [image, shim]), node: '26.1.0', readCommand: () => version });
  assert.equal(setup.loginTarget(), shim);
  assert.equal(setup.loginCurrent(shim), true);
  version = 'v26.2.0';
  assert.equal(setup.loginTarget(), image);
  assert.equal(setup.loginCurrent(shim), false);
});

test('each Node manager activates and verifies the expected executable', () => {
  const nvm = home + '/.nvm/versions/node', fnm = home + '/Library/Application Support/fnm/node-versions', asdf = home + '/.asdf/installs/nodejs';
  const cases = [
    [nvm, '/bin/node', 'nvm', /source "\$NVM_DIR\/nvm.sh" && nvm install 26 && nvm alias default 26/],
    [fnm, '/installation/bin/node', 'fnm', /^fnm install 26 && fnm default 26$/],
    [asdf, '/bin/node', 'asdf', /^asdf install nodejs latest:26 && asdf set -u nodejs latest:26$/],
  ] as const;
  for (const [root, suffix, manager, pattern] of cases) {
    const prefix = manager === 'asdf' ? '' : 'v', binary = root + '/' + prefix + '26.11.0' + suffix;
    const mac = machine(root + '/' + prefix + '22.0.0' + suffix, [binary]);
    mac.folders = () => ['26.2.3', '27.0.0', '26.11.0'].map(v => prefix + v);
    const fix = setupPlan('node', mac);
    assert.equal(fix.manager, manager);
    assert.match(fix.command, pattern);
    assert.equal(fix.executable?.(), binary);
    mac.exists = () => false;
    assert.throws(() => fix.executable?.(), /Could not find Node 26/);
  }
  const legacy = machine(asdf + '/22.0.0/bin/node', ['/opt/homebrew/bin/asdf'], 'v0.15.0');
  for (let i = 0; i < 2; i++) assert.match(setupPlan('node', legacy).command, /asdf global nodejs latest:26$/);
  assert.deepEqual(legacy.calls, [['/opt/homebrew/bin/asdf', '--version']]);
  const volta = setupPlan('node', machine(home + '/.volta/tools/image/node/22.0.0/bin/node'));
  assert.equal(volta.manager, 'volta');
  assert.equal(volta.command, home + '/.volta/bin/volta install node@26');
  assert.equal(volta.executable?.(), home + '/.volta/bin/node');
});

test('mise uses the Node installs folder under the default or custom data root', () => {
  for (const [root, bin] of [[miseData, 'mise'], ['/custom/mise', '/opt/homebrew/bin/mise']]) {
    const binary = root + '/installs/node/26.11.0/bin/node';
    const mac = machine(root + '/installs/node/22.22.0/bin/node', [binary, bin, brew].filter(p => p !== 'mise'));
    mac.miseData = root;
    const fix = setupPlan('node', mac);
    assert.equal(fix.manager, 'mise');
    assert.equal(fix.command, `${bin} install node@26 && ${bin} use --global node@26`);
    assert.equal(fix.executable?.(), binary);
  }
});

test('the mise data directory and binary take precedence over a Homebrew fallback', () => {
  const bin = home + '/.local/bin/mise';
  const fix = setupPlan('node', machine('/usr/local/bin/node', [brew, miseData, bin]));
  assert.equal(fix.manager, 'mise');
  assert.equal(fix.command, `${bin} install node@26 && ${bin} use --global node@26`);
});

test('an existing compatible Node gives restart guidance and cannot start a job', () => {
  const path = miseData + '/installs/node/22.22.0/bin/node', binary = '/opt/homebrew/bin/node';
  const mac = machine(path, [binary], 'v26.13.1');
  const fix = setupPlan('node', mac);
  assert.equal(fix.manager, 'existing');
  assert.equal(fix.label, '');
  assert.equal(fix.installs, false);
  assert.deepEqual(fix.commands, []);
  assert.equal(fix.command, 'PATH=/opt/homebrew/bin:"$PATH" npm start');
  assert.ok(fix.next.includes(`Node 26 is already installed at ${binary}, but Foreman was started with Node 22.22.0 from ${path}.`));
  const runner = new SetupFix();
  assert.throws(() => runner.start('node', fix, () => assert.fail('No command should run')), { status: 409, message: fix.next });
  assert.equal(runner.job, null);
});

test('version probes skip missing files and rerun after the binary changes', () => {
  const binary = miseData + '/installs/node/27.0.0/bin/node', files = [brew];
  let version = 'v22.22.0', stamp = '1:1';
  const mac = machine(miseData + '/installs/node/22.22.0/bin/node', files);
  mac.stamp = () => stamp;
  mac.readCommand = command => { mac.calls.push(command); return version; };
  assert.equal(setupPlan('node', mac).manager, 'mise');
  assert.deepEqual(mac.calls, []);
  files.push(binary, miseData + '/installs/node/26.11.0/bin/node');
  assert.equal(setupPlan('node', mac).executable?.(), binary);
  assert.equal(setupPlan('node', mac).manager, 'mise');
  assert.deepEqual(mac.calls, [[binary, '--version']]);
  version = 'v26.13.1';
  stamp = '2:1';
  assert.equal(setupPlan('node', mac).manager, 'existing');
  assert.deepEqual(mac.calls, [[binary, '--version'], [binary, '--version']]);
});

test('Homebrew uses the matching prefix and only unlinks a validated versioned formula', () => {
  for (const prefix of ['/usr/local', '/opt/homebrew']) {
    const bin = prefix + '/bin/brew';
    for (const formula of ['node', 'node@22']) {
      const mac = machine(prefix + '/bin/node', [bin, brew]);
      mac.resolve = () => prefix + '/Cellar/' + formula + '/22.22.0/bin/node';
      const fix = setupPlan('node', mac);
      assert.equal(fix.manager, 'homebrew');
      assert.equal(fix.command, formula === 'node' ? bin + ' upgrade node' : bin + ' unlink node@22 && ' + bin + ' install node && ' + bin + ' link node');
      assert.equal(fix.executable?.(), prefix + '/bin/node');
      assert.deepEqual(mac.calls, []);
    }
  }
  assert.equal(setupPlan('node', machine('/opt/homebrew/Cellar/node@22;extra/1/bin/node', [brew])).command, brew + ' install node');
});

test('official and unmanaged Node use available Homebrew or open the download page', () => {
  for (const path of ['/usr/local/bin/node', '/other/node']) {
    const fix = setupPlan('node', machine(path, [brew]));
    assert.equal(fix.manager, path === '/usr/local/bin/node' ? 'official' : 'none');
    assert.equal(fix.command, brew + ' install node');
    assert.equal(fix.executable?.(), '/opt/homebrew/bin/node');
    const manual = setupPlan('node', machine(path));
    assert.equal(manual.manager, fix.manager);
    assert.equal(manual.label, 'Open the Node download page');
    assert.equal(manual.command, '/usr/bin/open https://nodejs.org/en/download/current');
    assert.equal(manual.installs, false);
    assert.equal(manual.executable, undefined);
  }
  assert.equal(setupPlan('git').command, '/usr/bin/xcode-select --install');
});

test('restart guidance uses the verified path and the first login item argument', () => {
  const binary = home + '/Library/Application Support/fnm/node-versions/v26.1.0/installation/bin/node';
  const plist = home + '/Library/LaunchAgents/dev.foreman.plist';
  const mac = machine('/old/bin/node');
  assert.ok(restartText(binary, mac).includes(binary));
  assert.match(restartText(binary, mac), /Choose Restart Foreman/);
  mac.exists = p => p === plist;
  const readCommand = (command: string[]) => {
    assert.deepEqual(command, ['/usr/bin/plutil', '-extract', 'ProgramArguments.0', 'raw', '-o', '-', plist]);
    return mac.executable;
  };
  const installed = { ...mac, readCommand };
  assert.match(restartText(binary, installed), /Choose Start at login with the new Node/);
  mac.executable = binary;
  assert.match(restartText(binary, installed), /Choose Restart Foreman/);
});

test('setup writes require a loopback peer, local Host, matching Origin and no proxy headers', () => {
  const local = (headers: IncomingMessage['headers'] = {}, peer = '127.0.0.1', method = 'POST') => fromThisMac({
    method, headers: { host: 'localhost:4399', origin: 'http://localhost:4399', ...headers }, socket: { remoteAddress: peer } as IncomingMessage['socket'],
  });
  assert.ok(local());
  assert.ok(local({ host: '[::1]', origin: 'http://[::1]', 'sec-fetch-site': 'same-origin' }, '::1'));
  assert.ok(local({ origin: undefined }, '::1', 'GET'));
  assert.equal(local({}, '192.168.1.10'), false);
  for (const name of ['tailscale-user-login', 'forwarded', 'x-forwarded-for', 'x-forwarded-user', 'x-forwarded-host', 'x-real-ip']) assert.equal(local({ [name]: '' }), false);
  for (const headers of [{ host: 'evil.example' }, { origin: 'https://evil.example' }, { origin: undefined }, { origin: 'http://localhost:4398' }, { 'sec-fetch-site': 'cross-site' }]) assert.equal(local(headers), false);
});

test('a foreign Origin gets a 403 from the setup action', async t => {
  const { base, fetch, json } = await fixture(t, undefined, { inMemory: true, sample: false });
  const reply = await fetch(base + '/api/setup/fix', { method: 'POST', headers: { Origin: 'http://evil.example' }, body: '{"step":"node"}' });
  assert.equal(reply.status, 403);
  assert.equal((await json('/api/setup/fix')).data, null);
});

test('This Mac shows the action, copy fallback and live or failed output', () => {
  const fix = setupPlan('node', machine('/old/node', [brew]));
  const status = { local: true, mac: { node: '22.22.0', nodeReady: false, git: true, fix: { node: fix } },
    providers: { claude: {}, codex: {} }, projects: 0, copies: {}, login: null, extras: {},
    recommended: { fields: [], quickChangeLimits: {}, customLimits: [], quickChangesOff: [] } };
  assert.match(setupHtml(status), /brew install node[\s\S]*data-setup-fix="node">Update Node to 26/);
  const manual = { ...status, mac: { ...status.mac, fix: { node: setupPlan('node', machine('/old/node')) } } };
  for (const job of [null, { step: 'node', state: 'done', message: 'After installing Node, come back here.' },
    { step: 'node', state: 'needs you', message: 'Copy the command and run it in Terminal.' }]) {
    const html = setupHtml(manual, null, job);
    const note = job?.message ?? 'Download the macOS installer';
    assert.ok(html.match(/<\/code><\/pre><\/details><p class="hint setup-message" role="status">([^<]+)<\/p>\s*(?:<button[^>]+>[^<]+<\/button>\s*)?<button[^>]+data-copy=/)?.[1].includes(note));
  }
  const remote = setupHtml({ ...status, local: false });
  assert.match(remote, /Open setup on the Mac/);
  assert.doesNotMatch(remote, /brew install node|Copy command/);
  assert.doesNotMatch(remote, /data-setup-fix/);
  const existing = setupPlan('node', machine('/old/node', ['/opt/homebrew/bin/node'], 'v26.13.1'));
  const updated = { ...status, restart: { target: existing.binary, login: 'none' }, mac: { ...status.mac, fix: { node: existing } } };
  const restart = setupHtml(updated);
  assert.match(restart, /data-setup-action="restart">Restart Foreman/);
  assert.match(setupHtml({ ...updated, restart: { ...updated.restart, login: 'old' } }), /data-setup-action="repair">Start at login with the new Node/);
  assert.doesNotMatch(restart, /data-setup-fix/);
  const job = { step: 'node', state: 'running', command: fix.command, output: 'Starting <install>', message: '' };
  assert.match(setupHtml(status, null, job), /Running…[\s\S]*Starting &lt;install&gt;/);
  const done = setupHtml(updated, null, { ...job, state: 'done', verified: '/new/bin/node', message: 'Restart with /new/bin/node.' });
  assert.match(done, /Restart Foreman to use the new Node[\s\S]*data-setup-action="restart"/);
  assert.doesNotMatch(done, /data-setup-fix/);
  assert.match(setupHtml(status, null, { ...job, state: 'failed', message: 'Install failed' }), /inline-error[\s\S]*Install failed[\s\S]*Starting &lt;install&gt;[\s\S]*Try again/);
});

type Launch = NonNullable<Parameters<SetupFix['start']>[2]>;
function fakeChild() {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), killed: false,
    kill() { child.killed = true; child.emit('close', null); } });
  return child;
}

test('a failed Homebrew switch shows the restore command only after unlinking the old Node', async () => {
  const fix = setupPlan('node', machine('/opt/homebrew/Cellar/node@22/22.22.0/bin/node', [brew]));
  for (const failure of ['unlink', 'install', 'link', '--version']) {
    const job = new SetupFix().start('node', fix, cmd => {
      const child = fakeChild();
      queueMicrotask(() => child.emit('close', cmd[1] === failure ? 1 : 0));
      return child as unknown as ReturnType<Launch>;
    });
    await setImmediate();
    assert.equal(job.state, 'failed');
    if (failure === 'unlink') assert.doesNotMatch(job.message, /Homebrew unlinked/);
    else assert.ok(job.message.includes('Homebrew unlinked node@22') && job.message.includes(brew + ' link node@22 --force'));
  }
});

test('the runner refuses sudo and stops even on a split password prompt', async () => {
  const runner = new SetupFix(), fix = setupPlan('git'), child = fakeChild();
  let calls = 0;
  const launch: Launch = () => { calls++; return child as unknown as ReturnType<Launch>; };
  const blocked = runner.start('git', { ...fix, commands: [['/usr/bin/sudo', 'install']] }, launch);
  await setImmediate();
  assert.equal(calls, 0);
  assert.equal(blocked.state, 'failed');
  const job = runner.start('git', fix, launch);
  assert.throws(() => runner.start('git', fix, launch), /already running/);
  child.stderr.write('Pass');
  child.stderr.write('word:');
  await setImmediate();
  assert.ok(child.killed);
  assert.equal(job.state, 'needs you');
  assert.equal(job.command, fix.command);
});

test('the runner streams bounded output, checks the installed version and reports failed verification', async () => {
  const mac = machine('/old/node', [brew, '/opt/homebrew/bin/node']);
  const runner = new SetupFix(mac), fix = setupPlan('node', mac);
  for (const version of ['v22.22.0', 'v26.1.0']) {
    const calls: string[][] = [];
    const job = runner.start('node', fix, cmd => {
      const child = fakeChild();
      calls.push(cmd);
      queueMicrotask(() => {
        child.stdout.write(cmd.includes('--version') ? version : Array.from({ length: 210 }, (_, i) => 'line ' + i).join('\n') + '\n');
        child.emit('close', 0);
      });
      return child as unknown as ReturnType<Launch>;
    }, path => 'Restart using ' + path);
    await setImmediate();
    assert.deepEqual(calls, [[brew, 'install', 'node'], ['/opt/homebrew/bin/node', '--version']]);
    assert.equal(job.output.split('\n').length, 200);
    assert.equal(job.state, version.startsWith('v26') ? 'done' : 'failed');
    assert.ok(job.message.includes(job.verified ?? '/opt/homebrew/bin/node'));
    if (job.verified) assert.equal(runner.restartTarget(), job.verified);
    if (job.verified) assert.equal(runner.loginTarget(), '/opt/homebrew/bin/node');
  }
});

test('agent installs use Homebrew or npm and never sudo', async () => {
  for (const step of ['claude', 'codex'] as const) {
    const name = step === 'claude' ? 'Claude' : 'Codex';
    for (const useBrew of [true, false]) {
      const npm = '/installed/bin/npm', mac = machine('/installed/bin/node', useBrew ? [brew, npm] : [npm]);
      const fix = setupPlan(step, mac), calls: string[][] = [];
      const command = useBrew ? [brew, 'install', '--cask', step === 'claude' ? 'claude-code' : 'codex']
        : [npm, 'install', '-g', step === 'claude' ? '@anthropic-ai/claude-code' : '@openai/codex'];
      assert.equal(fix.label, 'Install ' + name);
      const job = new SetupFix().start(step, fix, cmd => {
        calls.push(cmd);
        const child = fakeChild();
        queueMicrotask(() => { child.stdout.write('1.0.0'); child.emit('close', 0); });
        return child as unknown as ReturnType<Launch>;
      });
      await setImmediate();
      assert.deepEqual(calls, [command, [(useBrew ? '/opt/homebrew/bin/' : '/installed/bin/') + step, '--version']]);
      assert.equal(job.state, 'done');
      assert.equal(job.message, name + ' is installed. Sign in next.');
      assert.equal(job.verified, undefined);
    }
  }
});

test('sign-in writes a fixed command file and opens Terminal only from this Mac', async t => {
  const f = await fixture(t, undefined, { inMemory: true, sample: false });
  const cache = await f.store.path('cache', 'setup');
  for (const agent of ['claude', 'codex']) {
    const post = await f.fetch(f.base + '/api/setup/sign-in', { method: 'POST', headers: { Origin: f.base, 'Content-Type': 'application/json' }, body: JSON.stringify({ agent }) });
    assert.equal(post.status, 403);
    const path = join(cache, 'sign-in-' + agent + '.command');
    await assert.rejects(stat(path), { code: 'ENOENT' });
    const open = t.mock.fn(async () => {});
    await signIn(agent, cache, open);
    assert.deepEqual(open.mock.calls[0].arguments, ['/usr/bin/open', ['-a', 'Terminal', path]]);
    assert.equal((await stat(path)).mode & 0o777, 0o755);
    assert.equal(await readFile(path, 'utf8'), '#!/bin/zsh -l\n' + (agent === 'claude' ? 'claude /login' : 'codex login') + '\n');
  }
  await assert.rejects(signIn('../elsewhere', cache, async () => assert.fail()), { status: 400 });
});

test('restart refuses without a verified Node and hands the verified Node to exit', async t => {
  let target = '', managed = false;
  t.mock.method(SetupFix.prototype, 'restartTarget', () => target);
  const verified = '/verified/bin/node';
  const launches: { binary: string; path?: string }[] = [];
  t.mock.method(process, 'execve', (binary: string, _argv: string[], env: NodeJS.ProcessEnv) => {
    launches.push({ binary, path: env.PATH });
  }, {});
  const exit = t.mock.fn((reexec?: boolean, node?: string) => { if (reexec) reexecNode(node); });
  const f = await fixture(t, store => ({ selfUpdate: new SelfUpdate(store, { enabled: false, reexec: true, launchd: async () => managed, exit }) }), { inMemory: true });
  const restart = () => f.fetch(f.base + '/api/setup/restart', { method: 'POST', headers: { Origin: f.base } });
  assert.equal((await restart()).status, 403);
  f.server.prependListener('connection', socket => Object.defineProperty(socket, 'remoteAddress', { value: '127.0.0.1' }));
  assert.equal((await restart()).status, 409);
  target = verified;
  const task = await f.store.createTask('ibird-react', { title: 'Busy board', request: '' });
  await f.store.updateTask(task.id, task => ({ ...task, state: 'running' }));
  assert.partialDeepStrictEqual(await (await restart()).json(), { error: 'Wait until nothing is running, then restart.' });
  await f.store.updateTask(task.id, task => ({ ...task, state: 'done' }));
  managed = true;
  const install = (node: string) => installLoginItem({ node, home: f.dir, checkout: f.dir, loginPath: '/usr/bin' });
  await install('/old/node');
  const old = await restart();
  assert.equal(old.status, 409);
  assert.partialDeepStrictEqual(await old.json(), { error: 'Choose Start at login with the new Node first.' });
  assert.equal(exit.mock.callCount(), 0);
  // A login item on a stable link that already points at the new Node needs no repair.
  const real = join(f.dir, 'node-26'), link = join(f.dir, 'node');
  await writeFile(real, '');
  await symlink(real, link);
  target = await realpath(real);
  await install(link);
  assert.equal((await restart()).status, 200);
  assert.deepEqual(exit.mock.calls[0].arguments, [false, undefined]);
  target = verified;

  const standalone = await fixture(t, store => ({ selfUpdate: new SelfUpdate(store, { enabled: false, reexec: true, launchd: async () => false, exit }) }), { inMemory: true, sample: false });
  standalone.server.prependListener('connection', socket => Object.defineProperty(socket, 'remoteAddress', { value: '127.0.0.1' }));
  assert.equal((await standalone.fetch(standalone.base + '/api/setup/restart', { method: 'POST', headers: { Origin: standalone.base } })).status, 200);
  assert.deepEqual(exit.mock.calls[1].arguments, [true, target]);
  assert.deepEqual(launches, [{ binary: verified, path: ['/verified/bin', process.env.PATH].filter(Boolean).join(':') }]);
});
