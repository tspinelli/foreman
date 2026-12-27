import './process-fixture.ts';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ForemanStore, ownerResponses, type Action } from '../src/core/index.ts';
import { PLAN_VERSION } from '../src/worker/managed-paths.ts';
import { Worker } from '../src/worker/index.ts';
import { derivedDataRoot } from '../src/worker/cleanup.ts';

export async function until(check: () => Promise<any>, timeout = 120000): Promise<any> {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await check(); if (value) return value; await new Promise(r => setTimeout(r, 25)); }
  throw new Error('Timed out waiting for worker outcome');
}
export async function fixture(t: any, request = 'Fix answer.js', queued = false, setup = '', from_branch?: string, options: { separateCache?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'foreman-worker-'));
  const previousLock = process.env.FOREMAN_BUILD_LOCK_DIR;
  process.env.FOREMAN_BUILD_LOCK_DIR = join(root, 'build-lock');
  t.after(() => { if (previousLock === undefined) delete process.env.FOREMAN_BUILD_LOCK_DIR; else process.env.FOREMAN_BUILD_LOCK_DIR = previousLock; });
  const repo = join(root, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('config', 'user.name', 'Foreman Test'); git('config', 'user.email', 'test@example.invalid');
  await writeFile(join(repo, 'package.json'), '{"type":"module"}\n');
  await writeFile(join(repo, '.gitignore'), '.fake-*\n');
  await writeFile(join(repo, 'answer.js'), `export const answer = ${request.includes('fix-round') ? 42 : 0};\n`);
  await writeFile(join(repo, 'answer.test.js'), "import { answer } from './answer.js'; import assert from 'node:assert/strict'; import test from 'node:test'; test('answer', () => assert.equal(answer, 42));\n");
  git('add', '.'); git('commit', '-qm', 'Base fixture');
  const store = await ForemanStore.open(join(root, 'data'), { watch: false, cache: options.separateCache ? join(root, 'cache') : undefined });
  await store.writeProject({ id: 'trial', name: 'Trial', fast_lane: { off: true }, repo, subdir: '', setup, checks: [`${process.execPath} --test`], agent: 'codex', rules: 'Keep the change small.', plan_critic: false });
  const settings = await store.readSettings();
  await store.writeSettings({ ...settings, projects: ['trial'], model_rules: { plan: { agent: 'claude', model: '' }, execute: { agent: 'codex', model: '' }, review: { agent: 'claude', model: '' } }, worker: { worktree_root: join(root, 'worktrees'), stagger_ms: 0, poll_ms: 25, executables: { claude: { command: process.execPath, args: [fileURLToPath(new URL('./fixtures/agent.mjs', import.meta.url))] }, codex: { command: process.execPath, args: [fileURLToPath(new URL('./fixtures/agent.mjs', import.meta.url))] } } } });
  assert.ok(derivedDataRoot(await store.readSettings()).startsWith(join(tmpdir(), sep)));
  await store.noteAllowance('codex', { percent: 0, checked: Date.now(), source: 'probe' });
  let task = await store.createTask('trial', { title: 'Fix the answer', request, from_branch });
  if (queued) task = await store.updateTask(task.id, task => ({ ...task, state: 'queued', plan_version: PLAN_VERSION, size: 'small', plan: 'Fix the answer.\n\n## Done when\nThe test passes.' }));
  const workers: Worker[] = [];
  const start = async (paused = false, options?: ConstructorParameters<typeof Worker>[1]) => { const worker = new Worker(store, options); workers.push(worker); if (paused) await worker.pauseWhenIdle(); await worker.start(); return worker; };
  t.after(async () => { for (const worker of workers) await worker.stop(); store.close(); await rm(root, { recursive: true, force: true }).catch(error => { if (error.code !== 'EPERM' && error.code !== 'ENOTEMPTY') throw error; }); });
  const state = (wanted: string, timeout?: number) => until(async () => {
    const current = await store.getTask(task.id);
    if (current.state === 'stuck' && wanted !== 'stuck') throw new Error('Worker task became stuck');
    return current.state === wanted && current;
  }, timeout).catch(async error => { throw new Error(`${error.message}; wanted ${wanted}: ${JSON.stringify(await store.getTask(task.id))}; events: ${JSON.stringify(await store.readEvents(task.id))}`); });
  return { root, repo, store, task, start, state, git };
}

export async function ownerCount(f: Awaited<ReturnType<typeof fixture>>) {
  const events = await f.store.readEvents(f.task.id);
  return events.filter(event => !event.data.auto && ownerResponses.includes(event.data.action as Action)).length;
}

export async function retryModels(store: ForemanStore) {
  await writeFile(await store.path('models.json'), JSON.stringify({ agents: { claude: [{ id: 'opus' }], codex: [{ id: 'gpt-6.1-sol' }] } }));
  const settings = await store.readSettings();
  await store.writeSettings({ ...settings, model_rules: { execute: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'low' }, review: { agent: 'claude', model: 'opus' } } });
}
