import { nodeExecutable } from '../src/core/node-runtime.ts';
/** Isolated end-to-end trial. --fake exercises the harness without calling a real CLI. */
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { ForemanStore } from '../src/core/index.ts';
import { Worker } from '../src/worker/index.ts';
import { subscriptionEnvironment } from '../src/worker/runner.ts';
import { createServer } from '../src/server/app.ts';

const fake = process.argv.includes('--fake');
const root = await mkdtemp(join(tmpdir(), 'foreman-real-trial-'));
const repo = join(root, 'repo');
const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { env: subscriptionEnvironment(), encoding: 'utf8' }).trim();
execFileSync('git', ['init', '-q', '-b', 'main', repo], { env: subscriptionEnvironment() });
git('config', 'user.name', 'Foreman Trial'); git('config', 'user.email', 'trial@example.invalid');
await writeFile(join(repo, 'package.json'), '{"type":"module"}\n');
await writeFile(join(repo, 'answer.js'), 'export const answer = 0;\n');
await writeFile(join(repo, 'answer.test.js'), "import { answer } from './answer.js'; import assert from 'node:assert/strict'; import test from 'node:test'; test('answer', () => assert.equal(answer, 42));\n");
git('add', '.'); git('commit', '-qm', 'A deliberately failing answer test');
const store = await ForemanStore.open(join(root, 'data'));
await store.writeProject({ id: 'trial', name: 'Isolated worker trial', repo, subdir: '', setup: '', checks: [`'${nodeExecutable().replaceAll("'", "'\\''")}' --test`], agent: 'codex', rules: 'Do not change the test. Fix the exported answer in answer.js. No dependency changes.' });
const settings = await store.readSettings();
const executable = { command: nodeExecutable(), args: [fileURLToPath(new URL('../test/fixtures/agent.mjs', import.meta.url))] };
await store.writeSettings({ ...settings, worker: { worktree_root: join(root, 'worktrees'), stagger_ms: 0, ...(fake ? { executables: { claude: executable, codex: executable } } : {}) } });
const server = createServer(store); const worker = new Worker(store);
let fetch = globalThis.fetch; let base = ''; let agent: import('node:http').Agent | undefined;
console.log(`${fake ? 'FAKE' : 'REAL'} trial artifacts: ${root}`);
try {
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); }); });
    base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  } catch (error) {
    if (!fake || (error as any).code !== 'EPERM') throw error;
    const fixture = await import('../test/http-fixture.ts'); agent = fixture.memoryAgent(server); fetch = fixture.httpFetch(agent) as typeof globalThis.fetch; base = 'http://127.0.0.1';
  }
  await worker.start();
  const json = async <T>(path: string, body?: unknown) => {
    const response = await fetch(base + path, body === undefined ? undefined : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const value = await response.json(); if (!response.ok) throw new Error(JSON.stringify(value)); return value as T;
  };
  const { task } = await json<{ task: { id: string } }>('/api/projects/trial/tasks', { title: 'Correct the tiny script answer', request: 'Change answer.js so its exported answer is 42 and the existing node --test passes. Keep the test unchanged. This is a small one-file fix; make a local commit.' });
  const deadline = Date.now() + 10 * 60000; let last = '';
  type Trial = { task: import('../src/core/types.ts').Task; events: { type: string }[]; runs: import('../src/core/types.ts').RunReceipt[] };
  let result: Trial | undefined;
  while (Date.now() < deadline) {
    result = await json<Trial>(`/api/tasks/${task.id}`);
    if (result.task.state !== last) { console.log(result.task.state); last = result.task.state; }
    if (result.task.state === 'plan-ready') await json(`/api/tasks/${task.id}/actions/approve`, {});
    if (result.task.state === 'ready') break;
    if (result.task.state === 'stuck') throw new Error(result.task.needs_you_reason);
    if (result.events.some(e => e.type === 'limit-paused')) throw new Error('The subscription CLI paused; sign in or wait for its reset, then rerun this isolated trial.');
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  assert.equal(result?.task.state, 'ready');
  const worktree = result.task.worktree!;
  assert.match(await readFile(join(worktree, 'answer.js'), 'utf8'), /42/);
  assert.match(git('show', 'main:answer.js'), /answer = 0/);
  const diff = await json(`/api/tasks/${task.id}/diff`);
  assert.ok(JSON.stringify(diff).includes('42')); assert.match(result.task.result, /passed/);
  assert.ok(result.runs.every(r => r.ended && r.exit === 0 && r.session_id));
  assert.ok(result.runs.some(r => r.step === 'code' && r.commits.length));
  const usage = await json<{ totals: { runs: number } }>('/api/usage?project=trial'); assert.equal(usage.totals.runs, result.runs.length);
  const report = { mode: fake ? 'fake' : 'real', root, task: task.id, state: result.task.state, branch: result.task.branch, worktree, result: result.task.result, runs: result.runs, usage: usage.totals, diff };
  await mkdir('.build', { recursive: true });
  await writeFile(`.build/brief-2-${fake ? 'fake' : 'real'}-trial.json`, JSON.stringify(report, null, 2) + '\n');
  console.log('Verified ready, correct diff, result, committed branch, receipts and usage.');
} finally {
  await worker.stop(); store.close(); agent?.destroy(); server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}
