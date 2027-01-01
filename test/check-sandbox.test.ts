import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { profileUnavailable } from './process-fixture.ts';
import { BlockedLoginRead, checkSandbox, refusedLoginRead, sandboxCommand } from '../src/worker/check-sandbox.ts';
import { cannotRun, checkLogOutput, problemLines, sandboxOptOutWarning } from '../src/worker/checks.ts';
import { runProcess } from '../src/worker/runner.ts';
import { rerunEnvironment } from '../src/worker/test-isolation.ts';

test('macOS check protection startup failures are check setup failures', () => {
  const diagnostic = 'Foreman could not start macOS check protection. sandbox-exec: sandbox_apply: Operation not permitted';
  assert.equal(cannotRun(diagnostic), true);
  assert.equal(cannotRun('Preparing check\n' + diagnostic), true);
  assert.equal(cannotRun('ok 1 - ' + diagnostic), false);
});

test('a refused login read names the file and stops a confirmation run as a check that could not run', async () => {
  const sandbox = { root: '/tmp/home/board', port: 49152, logins: ['/tmp/home/.config/gh', '/private/tmp/home/.config/gh', '~/.config/gh'] };
  for (const path of sandbox.logins) {
    const message = refusedLoginRead(sandbox, `FAIL example.test.ts\nopen '${path}/hosts.yml': operation not permitted`);
    assert.ok(message?.startsWith(`Foreman blocked reading a login file (${path}/hosts.yml)`), message ?? 'no message');
  }
  assert.equal(refusedLoginRead(sandbox, 'EPERM: /tmp/home/.config/gh-fixture/hosts.yml'), undefined);
  assert.equal(refusedLoginRead(sandbox, '/tmp/home/.config/gh/hosts.yml\nEPERM'), undefined);
  const environment = 'Foreman blocked reading a login file (~/.netrc).';
  assert.deepEqual(await rerunEnvironment({} as Parameters<typeof rerunEnvironment>[0], { exit: 1, output: 'FAIL example.test.ts', environment }, [], []),
    { environment, cannotRun: true, confirmed: [], flaky: [] });
});

test('the macOS check protection opt-out warning is excluded from failure comparison', () => {
  assert.deepEqual(problemLines(checkLogOutput(sandboxOptOutWarning), []), []);
  assert.equal(checkLogOutput('Retrying the check.\n' + sandboxOptOutWarning + 'actual failure\n'),
    'Retrying the check.\nactual failure\n');
});


test('macOS check protection resolves the data folder, supports opt-out and rejects invalid configuration', async t => {
  if (process.platform !== 'darwin') {
    assert.equal(await checkSandbox(tmpdir(), 49152), undefined);
    return;
  }
  const scratch = await mkdtemp(join(tmpdir(), 'foreman-check-profile-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const alias = join(scratch, 'alias');
  const data = join(scratch, 'data');
  await mkdir(data);
  await symlink(data, alias);
  const probe = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1) (allow default)', '/usr/bin/true'], {
    env: {}, encoding: 'utf8', timeout: 2000,
  });
  const inherited = probe.status === 71 && probe.stderr?.trim() === 'sandbox-exec: sandbox_apply: Operation not permitted';
  if (inherited && process.env.FOREMAN_CHECK_SANDBOXED === '1') {
    assert.equal(await checkSandbox(alias, 49152), undefined);
    delete process.env.FOREMAN_CHECK_SANDBOXED;
    t.after(() => { process.env.FOREMAN_CHECK_SANDBOXED = '1'; });
  }
  assert.partialDeepStrictEqual(await checkSandbox(alias, 49152), { root: await realpath(data), port: 49152 });
  assert.equal(await checkSandbox(alias, 49152, false), undefined);
  await assert.rejects(checkSandbox(alias, 0), /listening port is invalid/);
  await assert.rejects(checkSandbox(join(scratch, 'missing'), 49152), /could not resolve its data folder/);
});

test('macOS check protection blocks the board port and data writes in checks and descendants', async t => {
  if (process.platform !== 'darwin') {
    assert.equal(await checkSandbox(tmpdir(), 49152), undefined);
    return;
  }
  const sandbox = await checkSandbox(tmpdir(), 49152);
  if (!sandbox) {
    const result = await runProcess('/usr/bin/printf', ['%s', 'nested check ran'], {
      cwd: tmpdir(), sandbox, signal: AbortSignal.timeout(5000),
    });
    assert.equal(result.exit, 0);
    assert.equal(result.output, 'nested check ran');
    return;
  }
  const scratch = await mkdtemp(join(tmpdir(), 'foreman-check-sandbox-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const data = join(scratch, 'data');
  await mkdir(data);
  const profile = await checkSandbox(data, 49152);
  const probe = sandboxCommand(profile!, '/usr/bin/true', []);
  const status = spawnSync(probe.command, probe.args, { encoding: 'utf8' });
  assert.equal(status.status, 0, status.stderr);
  const moduleUrl = new URL('../src/worker/check-sandbox.ts', import.meta.url).href;
  const exec = promisify(execFile);
  await exec(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { checkSandbox } from ${JSON.stringify(moduleUrl)};
    assert.partialDeepStrictEqual(await checkSandbox(process.argv[1], 49152), { root: process.argv[2], port: 49152 });
  `, data, await realpath(data)], { env: { ...process.env, FOREMAN_CHECK_SANDBOXED: '1' }, timeout: 5000 });

  async function listen() {
    const server = createServer(socket => socket.end());
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    t.after(() => { server.close(); });
    const address = server.address();
    assert.ok(address && typeof address !== 'string' && address.port !== 4317);
    return address.port;
  }

  const blocked = await listen(), allowed = await listen();
  const original = join(data, 'existing'), outside = join(scratch, 'outside');
  await writeFile(original, 'keep');
  const script = `
    import assert from 'node:assert/strict';
    import { spawnSync } from 'node:child_process';
    import { writeFileSync, unlinkSync, readFileSync, renameSync } from 'node:fs';
    import { connect } from 'node:net';
    import { checkSandbox } from ${JSON.stringify(moduleUrl)};
    const [original, outside, blocked, allowed] = process.argv.slice(1);
    assert.equal(process.env.FOREMAN_CHECK_SANDBOXED, '1');
    assert.equal(await checkSandbox(${JSON.stringify(data)}, Number(blocked)), undefined);
    const ps = spawnSync('/bin/ps', ['-p', String(process.pid)], { encoding: 'utf8', timeout: 3000 });
    assert.equal(ps.status, 0, ps.error?.message ?? ps.stderr);
    const denied = { code: /^(EPERM|EACCES)$/ };
    assert.equal(readFileSync(original, 'utf8'), 'keep');
    assert.throws(() => writeFileSync(original, 'changed'), denied);
    assert.throws(() => writeFileSync(original + '-new', 'changed'), denied);
    assert.throws(() => unlinkSync(original), denied);
    assert.throws(() => renameSync(original, outside), denied);
    writeFileSync(outside, 'ok');
    const connectScript = ` + JSON.stringify(`
      const assert = require('node:assert/strict');
      const socket = require('node:net').connect(Number(process.argv[1]), '127.0.0.1');
      socket.on('connect', () => { socket.end(); throw new Error('Protected port accepted a connection'); });
      socket.on('error', error => assert.match(error.code, /^(EPERM|EACCES)$/));
    `) + `;
    const child = spawnSync(process.execPath, ['-e', connectScript, blocked], { encoding: 'utf8', timeout: 3000 });
    assert.equal(child.status, 0, child.stderr);
    const deniedSocket = connect(Number(blocked), '127.0.0.1');
    deniedSocket.on('connect', () => { deniedSocket.end(); throw new Error('Protected port accepted a direct connection'); });
    deniedSocket.on('error', error => assert.match(error.code, /^(EPERM|EACCES)$/));
    const socket = connect(Number(allowed), '127.0.0.1', () => socket.end());
  `;
  const command = sandboxCommand({ ...profile!, port: blocked }, process.execPath,
    ['--input-type=module', '-e', script, original, outside, String(blocked), String(allowed)]);
  await exec(command.command, command.args, { timeout: 5000 });
  assert.equal(await readFile(original, 'utf8'), 'keep');
  assert.equal(await readFile(outside, 'utf8'), 'ok');
});

test('protected macOS checks refuse saved logins and leave ordinary files readable', { skip: profileUnavailable() }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'foreman-check-logins-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { HOME: home, CODEX_HOME: join(home, 'codex'), CLAUDE_CONFIG_DIR: join(home, 'claude') };
  for (const dir of ['board', '.ssh', '.config/gh', 'codex', 'claude']) await mkdir(join(home, dir), { recursive: true });
  const denied = ['board/secrets.json', '.config/gh/hosts.yml', '.netrc', '.ssh/id_test', '.ssh/work', 'codex/auth.json', 'claude/.credentials.json'];
  const allowed = ['ordinary.txt', '.env', '.ssh/config', '.ssh/known_hosts', '.ssh/work.pub', '.ssh/signing.pem'];
  for (const file of [...denied, ...allowed]) await writeFile(join(home, file), 'dummy\n');
  const sandbox = await checkSandbox(join(home, 'board'), 49152, undefined, env);
  const cat = (files: string[]) => runProcess('/bin/cat', files.map(file => join(home, file)), { cwd: home, sandbox, signal: AbortSignal.timeout(5000) });
  for (const file of denied) {
    await assert.rejects(cat([file]), error => error instanceof BlockedLoginRead && error.message.includes('(' + join(home, file) + ')'));
  }
  assert.deepEqual(await cat(allowed), { exit: 0, output: 'dummy\n'.repeat(allowed.length) });
});
