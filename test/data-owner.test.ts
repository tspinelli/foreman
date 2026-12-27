import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ForemanStore } from '../src/core/store.ts';
import { tryPort } from '../src/core/repositories.ts';
import { recordProviderProbe } from '../src/worker/providers.ts';

const entry = new URL('../src/server/index.ts', import.meta.url);
const summary = new URL('../src/server/summary.ts', import.meta.url);
const runner = new URL('../src/worker/runner.ts', import.meta.url);
const worker = new URL('../src/worker/index.ts', import.meta.url);

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'foreman-data-owner-'));
  const data = join(root, 'records'), cache = join(root, 'cache'), marker = join(data, 'logs', 'server.json');
  const children: { child: ReturnType<typeof spawn>; closed: Promise<unknown> }[] = [];
  t.after(async () => {
    for (const { child, closed } of children) { child.kill('SIGKILL'); await closed; }
    await rm(root, { recursive: true, force: true });
  });
  const store = await ForemanStore.open(data, { cache, watch: false });
  try {
    // Keep startup provider checks from running the real CLIs.
    const settings = await store.readSettings();
    for (const agent of ['codex', 'claude'] as const) {
      await recordProviderProbe(store, settings, agent, { installed: true, signed_in: true, version: '1.0.0' });
    }
  } finally { store.close(); }
  await mkdir(join(data, 'logs'), { recursive: true });
  return {
    data, marker,
    start: async (cachePath = cache, before = '', requestedPort?: number) => {
      let port = requestedPort ?? await tryPort();
      while (port === 4317) port = await tryPort();
      const child = spawn(process.execPath, ['--input-type=module', '-e', `${before}\nawait import(${JSON.stringify(entry.href)});`], {
        env: { ...process.env, FOREMAN_DATA: data, FOREMAN_CACHE: cachePath, FOREMAN_PORT: String(port), FOREMAN_WORKER: 'off', FOREMAN_SELF_UPDATE: 'off' },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      const closed = once(child, 'close');
      children.push({ child, closed });
      assert.ok(child.stdout && child.stderr, 'Foreman test server needs piped stdout and stderr.');
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      const ready = 'Foreman is ready at http://127.0.0.1:' + port;
      return { child, port, closed, stderr: () => stderr, waitStartup: async () => {
        for (let i = 0; i < 600; i++) {
          if (stdout.includes(ready)) return true;
          if (child.exitCode !== null || child.signalCode !== null) return false;
          await delay(25);
        }
        assert.fail(stderr || stdout || 'Foreman did not report ready or exit.');
      } };
    },
  };
}

async function snapshot(data: string) {
  const paths = (await readdir(data, { recursive: true, withFileTypes: true }))
    .filter(entry => !/^(?:machine-readings\.jsonl|\.machine-readings\.jsonl\.lock|\..*\.tmp|secrets\.json)$/.test(entry.name));
  return Object.fromEntries(await Promise.all(paths.map(async entry => {
    const path = join(entry.parentPath, entry.name);
    return [path, entry.isFile() ? await readFile(path) : null];
  })));
}

test('a second Foreman on a different port refuses a data folder in use without changing it', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  // Even healthy providers write alerts during the startup summary.
  const first = await f.start(undefined, `
    const { MorningSummary } = await import(${JSON.stringify(summary.href)});
    MorningSummary.prototype.start = () => {};
  `);
  assert.ok(await first.waitStartup(), first.stderr());
  const before = await snapshot(f.data);
  const second = await f.start('');
  assert.equal(await second.waitStartup(), false, 'The second Foreman opened the data folder.');
  assert.deepEqual(await second.closed, [1, null]);
  assert.equal(second.stderr(), `Another Foreman (process ${first.child.pid}, port ${first.port}) is already using the data folder ${f.data}. This copy did not open it.\n`);
  assert.deepEqual(await snapshot(f.data), before);
  await assert.rejects(readdir(join(f.data, 'cache')), { code: 'ENOENT' });
});

test('clean shutdown holds the port for a same-port restart and preserves another owner’s record', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const first = await f.start(undefined, `
    const { once } = await import('node:events');
    const { Worker } = await import(${JSON.stringify(worker.href)});
    const stop = Worker.prototype.stop;
    Worker.prototype.stop = async function () {
      const resume = once(process, 'message');
      process.send('stopping');
      await resume;
      process.disconnect();
      await stop.call(this);
    };
  `);
  assert.ok(await first.waitStartup(), first.stderr());
  const stopping = once(first.child, 'message', { signal: AbortSignal.timeout(10_000) });
  first.child.kill('SIGTERM');
  const [message] = await stopping;
  assert.equal(message, 'stopping');

  const probe = createServer();
  try {
    const bound = once(probe, 'listening');
    probe.listen(first.port, '127.0.0.1');
    await assert.rejects(bound, { code: 'EADDRINUSE' });
  } finally { probe.close(); }

  const other = { pid: process.pid, identity: 'another owner', port: first.port };
  await writeFile(f.marker, JSON.stringify(other));
  first.child.send('resume');
  assert.deepEqual(await first.closed, [0, null]);
  assert.deepEqual(JSON.parse(await readFile(f.marker, 'utf8')), other);

  const successor = await f.start(undefined, '', first.port);
  assert.ok(await successor.waitStartup(), successor.stderr());
  const owner = JSON.parse(await readFile(f.marker, 'utf8'));
  assert.equal(owner.pid, successor.child.pid);
  assert.equal(owner.port, first.port);
  successor.child.kill('SIGTERM');
  assert.deepEqual(await successor.closed, [0, null]);
});

for (const scenario of ['stale', 'damaged', 'same process'] as const) {
  test(`Foreman starts with a ${scenario} data owner record and clears its record on shutdown`, { timeout: 30_000 }, async t => {
    const f = await fixture(t);
    if (scenario === 'stale') await writeFile(f.marker, JSON.stringify({ pid: process.pid, identity: 'previous process', port: 1 }));
    if (scenario === 'damaged') await writeFile(f.marker, '{');
    const server = await f.start(undefined, scenario === 'same process' ? `
      const { writeFile } = await import('node:fs/promises');
      const { processIdentity } = await import(${JSON.stringify(runner.href)});
      await writeFile(${JSON.stringify(f.marker)}, JSON.stringify({ pid: process.pid, identity: await processIdentity(process.pid), port: 1 }));
    ` : '');
    assert.ok(await server.waitStartup(), server.stderr());
    const owner = JSON.parse(await readFile(f.marker, 'utf8'));
    assert.equal(owner.pid, server.child.pid);
    assert.equal(owner.port, server.port);
    server.child.kill('SIGTERM');
    assert.deepEqual(await server.closed, [0, null]);
    await assert.rejects(readFile(f.marker), { code: 'ENOENT' });
  });
}
