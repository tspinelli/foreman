import assert from 'node:assert/strict';
import childProcess, { spawn, ChildProcess, type ExecFileOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { promisify } from 'node:util';
import test, { type TestContext } from 'node:test';
import type { ForemanStore } from '../src/core/store.ts';
import type { Task } from '../src/core/types.ts';
import { checkEnvironment, retryPortCheck, serverFailure } from '../src/worker/busy-port.ts';
import { commandCleanup, processFolder, processProbes, processRows, recoverCleanup } from '../src/worker/process-cleanup.ts';
import { runProcess } from '../src/worker/runner.ts';

const listener = String.raw`
  const net = require('node:net'), fs = require('node:fs');
  const server = net.createServer();
  server.listen(Number(process.argv[1]), '127.0.0.1', () => {
    fs.writeFileSync(process.argv[2], process.pid + ' ' + server.address().port);
  });
  process.on('SIGTERM', () => {});
`;
const cleanEnv = { PATH: '/bin:/usr/bin:/usr/sbin' };

async function fixture(t: TestContext) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'foreman-process-cleanup-')));
  const worktrees = join(temp, 'worktrees'), copy = join(worktrees, 'trial', 'trial-1');
  const outside = join(temp, 'outside'), records = join(temp, 'cache', 'command-ownership');
  for (const folder of [copy, outside, records]) await mkdir(folder, { recursive: true });
  const task = { id: 'trial-1', worktree: copy, state: 'checking' } as Task;
  const store = {
    path: async (...parts: string[]) => join(temp, ...parts),
    readSettings: async () => ({ worker: { worktree_root: worktrees } }) as Awaited<ReturnType<ForemanStore['readSettings']>>,
    listTasks: async () => [task],
  };
  const onExit: (() => void | Promise<void>)[] = [];
  t.after(async () => {
    try { for (const cleanup of onExit) await cleanup(); }
    finally { await rm(temp, { recursive: true, force: true }); }
  });
  return { copy, outside, records, task, store, onExit };
}

async function bound(server: ReturnType<typeof createServer>, port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      if (address.port === 4317) { server.close(() => { void bound(server).then(resolve, reject); }); return; }
      resolve(address.port);
    });
  });
}
const close = (server: ReturnType<typeof createServer>) => new Promise<void>(resolve => server.close(() => resolve()));
async function portFree(port: number) {
  const server = createServer();
  try { assert.equal(await bound(server, port), port); } finally { await close(server); }
}
async function ready(file: string): Promise<[number, number]> {
  for (let i = 0; i < 200; i++) {
    const info = await readFile(file, 'utf8').catch(() => undefined);
    if (info?.includes(' ')) return info.split(' ').map(Number) as [number, number];
    await pause(25);
  }
  throw new Error('The fixture server did not start.');
}
function reap(t: TestContext, child: ChildProcess) {
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
}

test('a failed ps cannot prevent escalation for a live command group', async t => {
  const { store, copy } = await fixture(t);
  const signals: string[] = [], logs: string[] = [];
  const pid = 12345;
  let firstProbe = true;
  t.mock.method(processProbes, 'rows', async () => undefined);
  t.mock.method(process, 'kill', (target: number, signal: NodeJS.Signals | 0) => {
    assert.equal(target, -pid);
    if (signals.includes('SIGKILL')) throw Object.assign(new Error(), { code: 'ESRCH' });
    if (signal === 0 && firstProbe) {
      firstProbe = false;
      throw Object.assign(new Error(), { code: 'EPERM' });
    }
    if (signal) signals.push(signal);
    return true;
  });
  const cleanup = await commandCleanup({ store, root: copy, groupOnly: true, log: line => logs.push(line) });
  const owned = cleanup.attach(Object.assign(new ChildProcess(), { pid }));
  await owned.ready;
  await owned.stop();
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.deepEqual(logs, [`Foreman force-killed command group (process ${pid}).`]);
});

test('a failed ps at command end keeps the ownership record', async t => {
  const { store, copy, records } = await fixture(t);
  const pid = 12345;
  t.mock.method(processProbes, 'rows', async () => undefined);
  t.mock.method(process, 'kill', (target: number, signal: NodeJS.Signals | 0) => {
    assert.equal(target, -pid);
    if (signal === 0) throw Object.assign(new Error(), { code: 'ESRCH' });
    return true;
  });
  const cleanup = await commandCleanup({ store, root: copy });
  const owned = cleanup.attach(Object.assign(new ChildProcess(), { pid }));
  await owned.ready;
  await owned.stop();
  const receipt = JSON.parse(await readFile(join(records, cleanup.marker + '.json'), 'utf8'));
  assert.equal(receipt.marker, cleanup.marker);
});

test('a failed ps at launch or during Try it recovery does not end a live run', async t => {
  const { store, copy, records } = await fixture(t);
  const pid = 12345, marker = randomUUID();
  let alive = true;
  t.mock.method(processProbes, 'rows', async () => undefined);
  t.mock.method(process, 'kill', (target: number, signal: number) => {
    assert.equal(target, pid);
    assert.equal(signal, 0);
    if (!alive) throw Object.assign(new Error(), { code: 'ESRCH' });
    return true;
  });
  for (const leader of [{ pid, started: 'Wed Dec 16 12:00:00 2026' }, undefined]) {
    await writeFile(join(records, marker + '.json'), JSON.stringify({ marker, root: copy, leader, processes: [] }));
    const recovered = await recoverCleanup({ store }, marker, pid);
    assert.ok(recovered);
    alive = true;
    assert.equal(await recovered.running(), true);
    alive = false;
    assert.equal(await recovered.running(), false);
  }
});

const sweepCases: { mode: 'success' | 'failure' | 'timeout' | 'stop' | 'immediate'; detached: boolean; unreadableFolders?: boolean }[] = [
  ...(['success', 'failure', 'timeout', 'stop', 'immediate'] as const).map(mode => ({ mode, detached: true })),
  { mode: 'success', detached: true, unreadableFolders: true },
  { mode: 'timeout', detached: false },
  { mode: 'stop', detached: false },
];
for (const { mode, detached, unreadableFolders } of sweepCases) {
  const name = detached ? 'detached server is swept on ' : 'command group server outside the task copy is swept on ';
  const sweep = async (t: TestContext) => {
    const { copy, outside, records, store, onExit } = await fixture(t);
    const serverCwd = detached ? copy : outside;
    const marker = processProbes.marker;
    // A server whose parent exits at once is proved only by the marker it carries, so keep that probe real.
    // Otherwise the identity recorded while it was a descendant must prove it.
    if (mode !== 'immediate') processProbes.marker = async () => undefined;
    t.after(() => { processProbes.marker = marker; });
    const socket = createServer(), port = await bound(socket);
    await close(socket);
    const file = join(copy, 'ready'), pidFile = join(copy, 'pid');
    if (unreadableFolders) {
      // Model a listed candidate that exits before lsof. Stub execFile so this also runs against the base.
      const rows = processProbes.rows, exitedPid = 2147483647;
      const serverPid = async () => Number(await readFile(pidFile, 'utf8').catch(() => ''));
      t.mock.method(processProbes, 'rows', async (pids?: number[]) => {
        const listed = await rows(pids);
        if (pids || !listed) return listed;
        const pid = await serverPid();
        const server = listed.find(row => row.pid === pid);
        return server ? [...listed, { ...server, pid: exitedPid, parent: 1, group: exitedPid }] : listed;
      });
      const original = childProcess.execFile, execute = promisify(original);
      const replacement = Object.assign(
        (...args: Parameters<typeof original>) => original(...args),
        { [promisify.custom]: async (command: string, args: string[], options: ExecFileOptions) => {
          const pids = args[args.indexOf('-p') + 1]?.split(',');
          if (command === '/usr/sbin/lsof' && args.includes('cwd') && pids?.includes(String(exitedPid))) {
            throw Object.assign(new Error('No matching processes'), { code: 1, stdout: '' });
          }
          return execute(command, args, options);
        } },
      );
      childProcess.execFile = replacement as unknown as typeof original;
      syncBuiltinESMExports();
      t.after(() => { childProcess.execFile = original; syncBuiltinESMExports(); });
    }
    onExit.push(async () => {
      const pid = Number(await readFile(pidFile, 'utf8').catch(() => ''));
      if (pid && await processFolder(pid) === serverCwd) try { process.kill(pid, 'SIGKILL'); } catch {}
    });
    const command = `
      const { spawn } = require('node:child_process'), fs = require('node:fs');
      const server = spawn(process.execPath, ['-e', ${JSON.stringify(listener)}, ${port}, ${JSON.stringify(file)}], {
        cwd: ${JSON.stringify(serverCwd)}, detached: ${detached}, stdio: 'ignore',
      });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(server.pid));
      server.unref();
      if (${mode === 'immediate'}) process.exit(0);
      const record = require('node:path').join(${JSON.stringify(records)}, process.env.FOREMAN_COMMAND_ID + '.json');
      const recorded = () => { try { return JSON.parse(fs.readFileSync(record, 'utf8')).processes.some(row => row.pid === server.pid); } catch { return false; } };
      const timer = setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(file)}) || !recorded()) return;
        console.log('ready');
        clearInterval(timer);
        if (${mode === 'timeout' || mode === 'stop'}) setInterval(() => {}, 1000);
        else process.exit(${mode === 'failure' ? 7 : 0});
      }, 10);
    `;
    const controller = new AbortController(), timeout = new AbortController();
    const logs: string[] = [];
    let group: number | undefined;
    if (mode === 'timeout' && detached) {
      const kill = process.kill.bind(process);
      t.mock.method(process, 'kill', (pid: number, signal?: number | NodeJS.Signals) => {
        try { return kill(pid, signal); }
        catch (error) {
          // Exercise macOS reporting EPERM while a terminated group is disappearing.
          if (group !== undefined && pid === -group && signal === 0 && (error as NodeJS.ErrnoException).code === 'ESRCH') {
            throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
          }
          throw error;
        }
      });
    }
    const result = await runProcess(process.execPath, ['-e', command], {
      cwd: copy, signal: AbortSignal.any([controller.signal, timeout.signal]), env: cleanEnv,
      cleanup: { store, root: copy, log: line => logs.push(line) },
      onSpawn: async pid => { group = pid; },
      stdout: chunk => {
        if (!chunk.includes('ready')) return;
        if (mode === 'stop') controller.abort();
        if (mode === 'timeout') AbortSignal.timeout(20).addEventListener('abort', event => timeout.abort((event.target as AbortSignal).reason));
      },
    });
    const pid = Number(await readFile(pidFile, 'utf8'));
    assert.equal(result.exit, mode === 'success' || mode === 'immediate' ? 0 : mode === 'failure' ? 7 : 1);
    if (mode !== 'immediate') assert.equal((await ready(file))[1], port);
    assert.ok(logs.some(line => line.includes(`(process ${pid})`) && (detached || line.startsWith('Foreman force-killed '))));
    assert.equal((await processRows([pid])).length, 0);
    await portFree(port);
    if (unreadableFolders) {
      const [record] = (await readdir(records)).filter(file => file.endsWith('.json'));
      assert.ok(record, 'Incomplete capture must retain the ownership record');
      const receipt = JSON.parse(await readFile(join(records, record), 'utf8'));
      assert.ok(receipt.processes.some((row: { pid: number }) => row.pid === pid));
    }
  };
  if (unreadableFolders) {
    test('detached server is swept on success when candidate folders are unreadable', { timeout: 20000 }, sweep);
  } else {
    test(name + mode, { timeout: 20000 }, sweep);
  }
}

for (const proof of ['marker', 'hold file', 'saved identity'] as const) {
  const name = proof === 'hold file'
    ? 'an open hold file alone does not prove a leftover is Foreman\'s'
    : 'a finished check retries exactly once for a leftover proved by ' + proof;
  test(name, { timeout: 20000 }, async t => {
    const { copy, outside, records, task, store, onExit } = await fixture(t);
    const marker = randomUUID(), hold = join(records, marker + '.hold');
    const file = join(copy, 'ready');
    const fd = openSync(hold, 'wx', 0o400);
    let parent: ChildProcess;
    try {
      // The marker case also covers an owned listener with a live outside parent.
      parent = proof === 'marker' ? spawn(process.execPath, ['-e', `
        const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(listener)}, '0', ${JSON.stringify(file)}],
          { cwd: ${JSON.stringify(copy)}, detached: true, stdio: 'ignore' });
        child.unref(); setInterval(() => {}, 1000);
      `], { cwd: outside, env: cleanEnv, detached: true, stdio: 'ignore' }) : spawn(process.execPath, ['-e', listener, '0', file], {
        cwd: copy, env: cleanEnv, detached: true, stdio: proof === 'hold file' ? ['ignore', 'ignore', 'ignore', fd] : 'ignore',
      });
    } finally { closeSync(fd); }
    reap(t, parent);
    const [pid, port] = await ready(file);
    if (pid !== parent.pid) onExit.push(async () => { if (await processFolder(pid) === copy) try { process.kill(pid, 'SIGKILL'); } catch {} });
    const [row] = await processRows([pid]);
    assert.ok(row);
    const processes = proof === 'saved identity' ? [{ pid, started: row.started }] : [];
    await writeFile(join(records, marker + '.json'), JSON.stringify({ marker, root: copy, processes }));
    const original = processProbes.marker;
    processProbes.marker = async checked => checked === pid && proof === 'marker' ? marker : undefined;
    t.after(() => { processProbes.marker = original; });
    const failed = { exit: 1, output: `[help-demo] Port ${port} is in use` };
    if (proof === 'hold file') {
      // Any process can open the hold file, so holding it never authorises a stop.
      const retried = await retryPortCheck(store, task.id, failed, async () => assert.fail('The check should not run again.'));
      assert.equal(retried.retried, false);
      const { message } = await checkEnvironment(store, serverFailure(failed.output)!, { task: task.id, retry: true });
      assert.match(message, new RegExp(`\\(process ${pid}\\).*Foreman could not verify that it started`));
      assert.ok((await processRows([pid])).some(row => row.pid === pid));
      return;
    }
    let attempts = 1;
    const retried = await retryPortCheck(store, task.id, failed, async stopped => {
      attempts++;
      assert.ok(stopped.some(line => line.includes(`(process ${pid})`)));
      await portFree(port);
      return { exit: 7, output: 'The second check failed for a different reason.' };
    });
    assert.equal(attempts, 2);
    assert.equal(retried.retried, true);
    assert.equal(retried.result.exit, 7);
    if (pid !== parent.pid) assert.equal(parent.kill(0), true);
  });
}

test('unproved port holders in and outside a task copy survive', { timeout: 20000 }, async t => {
  const { copy, outside, store, task, onExit } = await fixture(t);
  for (const [cwd, name] of [[copy, 'inside'], [outside, 'outside']]) {
    const file = join(cwd, 'ready');
    const child = spawn(process.execPath, ['-e', `
      require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(listener)}, '0', ${JSON.stringify(file)}], { detached: true, stdio: 'ignore' }).unref();
    `], { cwd, env: cleanEnv, detached: true, stdio: 'ignore' });
    reap(t, child);
    await new Promise(resolve => child.once('close', resolve));
    const [pid, port] = await ready(file);
    onExit.push(async () => { if (await processFolder(pid) === cwd) try { process.kill(pid, 'SIGKILL'); } catch {} });
    assert.equal((await processRows([pid]))[0]?.parent, 1);
    assert.equal((await runProcess('/bin/sh', ['-c', 'exit 0'], {
      cwd: copy, signal: new AbortController().signal, cleanup: { store, root: copy }, env: cleanEnv,
    })).exit, 0);
    const { message, stopped } = await checkEnvironment(store, serverFailure(`Port ${port} is in use`)!, { task: task.id, retry: true });
    assert.deepEqual(stopped, []);
    assert.ok(message.includes(cwd));
    assert.ok(message.includes(`(process ${pid})`));
    assert.match(message, /Foreman could not verify that it started/);
    assert.equal(message.includes('in task copy trial-1'), name === 'inside');
    assert.ok((await processRows([pid])).some(row => row.pid === pid));
  }
});
