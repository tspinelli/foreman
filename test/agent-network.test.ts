import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Environment, environmentFailure, preflight, repair, requirements, signature, verifyToolFailure, waiting } from '../src/worker/environment.ts';
import { launchNode } from '../src/core/node-runtime.ts';
import { processProbes } from '../src/worker/process-cleanup.ts';
import { EventParser, runAgent, runProcess, subscriptionEnvironment } from '../src/worker/runner.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import type { ForemanStore, RunReceipt, Task } from '../src/core/index.ts';
import { agentAttemptBudget, researchFollowUpSession, retryAgentNetwork } from '../src/worker/agent-network.ts';
import type { Context } from '../src/worker/index.ts';
import { stopHiccup } from '../src/core/task-stop.ts';
import { powerTick } from '../src/worker/power-watch.ts';
import { researchTurns } from '../src/worker/research-probes.ts';
import { BudgetStop } from '../src/worker/task-budget.ts';

function fixture() {
  const ctx: Context = { id: 'task', epoch: 'budget', controller: new AbortController(),
    spent: 100, testsSpent: 0, tokens: 20, lastSave: 0, promise: Promise.resolve() };
  const task = { state: 'checking', budget: { minutes: 1, tokens: 100 } } as Task;
  const receipt = { budget_epoch: ctx.epoch, tokens: { input: 90, cached: 0, output: 0 }, fix_gate: 'review', fix_round: 1 } as RunReceipt;
  return { ctx, task, receipt };
}

const lines = (await readFile(new URL('./fixtures/environment.txt', import.meta.url), 'utf8')).trim().split('\n');

test('environment failures refund the fake agent turn and leave fixes unspent', async t => {
  t.mock.method(processProbes, 'listeners', async (port: number) => [4390, 3000].includes(port) ? [123] : []);
  for (const line of lines) {
    if (line.includes('Timed out waiting')) continue; // Needs the command and project config below.
    const { ctx, task, receipt } = fixture();
    const budget = agentAttemptBudget(ctx, task, receipt);
    const run = budget.run('codex', '', async () => {
      const parser = new EventParser('codex');
      parser.supplied = ['/opt/homebrew/Cellar/node/26.0.0/bin/node', '/opt/homebrew/Cellar/node/26.13.1_2/bin/node'];
      parser.push({ type: 'turn.failed', error: { message: line } });
      const stop = budget.onRunning();
      receipt.tokens.input = 30;
      budget.updateTokens(parser.error);
      stop();
      await verifyToolFailure(line, import.meta.dirname, [{ command: process.execPath, args: ['--version'] }]);
      return { exit: 1, parser };
    });
    if (/limit reached|provider is paused/i.test(line)) assert.equal((await run).parser.pause?.kind, 'limit');
    else await assert.rejects(run, Environment);
    assert.equal(ctx.spent, 100);
    assert.equal(ctx.tokens, 20);
    assert.equal(receipt.budget_epoch, undefined);
    assert.equal(receipt.fix_round, undefined);
  }
  assert.equal(await environmentFailure('Error: spawn ./project-script ENOENT'), undefined);
  assert.equal(await environmentFailure('not ok 1 - handles EADDRINUSE'), undefined);
});

test('only the running, launch and supplied programs qualify for a missing executable wait', async t => {
  assert.ok(launchNode);
  for (const path of [process.execPath, launchNode]) assert.equal(signature('spawn ' + path + ' ENOENT')?.issue.node, path);
  const cwd = await mkdtemp(join(tmpdir(), 'foreman-cli-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const command = join(cwd, 'missing-cli');
  const helper = join(cwd, 'missing-helper');
  assert.equal(await environmentFailure(lines.find(line => line.includes('26.13.1_2'))!, [command, helper]), undefined);
  assert.equal((await environmentFailure('spawn ' + helper + ' ENOENT', [command, helper]))?.issue.path, helper);
  await assert.rejects(runAgent({ agent: 'codex', model: '', readonly: false, executable: { command }, cwd,
    prompt: '', transcript: join(cwd, 'transcript'), signal: AbortSignal.timeout(5000), onEvent() {} }),
  (error: unknown) => error instanceof Environment && error.issue.path === command);
});

test('preflight lets flexible dev servers start on a busy port', async t => {
  t.mock.method(processProbes, 'listeners', async (port: number) => port === 4390 ? [123] : []);
  for (const server of ['vite', './node_modules/.bin/vite', 'serve', 'next dev', 'next start']) {
    await preflight(import.meta.dirname, server + ' --port 4390');
  }
});

test('preflight waits when a server requires the busy port', async t => {
  t.mock.method(processProbes, 'listeners', async (port: number) => port === 4390 ? [123] : []);
  for (const command of ['vite --port 4390 --strictPort', 'serve --port 4390 --no-port-switching', 'http-server --port 4390']) {
    await assert.rejects(preflight(import.meta.dirname, command),
      (error: unknown) => error instanceof Environment && error.issue.port === 4390);
  }
});

test('a Playwright timeout waits only for a held port in the named or wrapped config', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'foreman-playwright-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const app = join(cwd, 'app');
  await mkdir(join(app, 'node_modules/playwright'), { recursive: true });
  await writeFile(join(app, 'node_modules/playwright/index.js'), 'exports.chromium = { executablePath: () => process.execPath };');
  await writeFile(join(app, 'package.json'), '{"devDependencies":{"playwright":"*"}}');
  await writeFile(join(app, 'playwright.config.cjs'), "module.exports = { webServer: { url: 'http://localhost:3000', reuseExistingServer: true } };");
  await writeFile(join(app, 'other.cjs'), 'module.exports = { webServer: { port: 3001, reuseExistingServer: true } };');
  const timeout = lines.find(line => line.includes('Timed out waiting'));
  assert.ok(timeout);
  await writeFile(join(cwd, 'check.sh'), 'cd app && sh ./playwright test\n');
  await writeFile(join(app, 'playwright'), "echo '" + timeout + "' >&2\nexit 1\n");
  let held = 3000;
  t.mock.method(processProbes, 'listeners', async (port: number) => port === held ? [123] : []);
  const store = { path: async (...parts: string[]) => join(cwd, '.store', ...parts) } as unknown as ForemanStore;
  const run = (command: string) => runProcess('/bin/sh', ['-c', command], { cwd, signal: AbortSignal.timeout(10000), cleanup: { store, root: cwd } });
  const named = 'cd app && sh ./playwright test --config=other.cjs';
  await assert.rejects(run('sh check.sh'), (error: unknown) => error instanceof Environment && error.issue.port === 3000);
  assert.equal((await run(named)).exit, 1);
  held = 3001;
  assert.equal((await run('sh check.sh')).exit, 1);
  await assert.rejects(run(named), (error: unknown) => error instanceof Environment && error.issue.port === 3001);
  // A directory change on its own line falls back to the config search.
  held = 3000;
  await writeFile(join(cwd, 'check.sh'), 'cd app\nsh ./playwright test\n');
  await assert.rejects(run('sh check.sh'), (error: unknown) => error instanceof Environment && error.issue.port === 3000);
});

test('the Playwright config reader is an owned command that loads only the wrapped config of a Playwright project', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'foreman-reader-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const store = { path: async (...parts: string[]) => join(cwd, '.store', ...parts) } as unknown as ForemanStore;
  const logged: string[] = [];
  const cleanup = { store, root: cwd, log: (line: string) => logged.push(line) };
  const file = (name: string) => JSON.stringify(join(cwd, name));
  await mkdir(join(cwd, 'node_modules/playwright'), { recursive: true });
  await writeFile(join(cwd, 'node_modules/playwright/index.js'), 'exports.chromium = { executablePath: () => process.execPath };');
  await writeFile(join(cwd, 'package.json'), '{"devDependencies":{"playwright":"*"}}');
  await mkdir(join(cwd, 'app')); await mkdir(join(cwd, 'other'));
  // A slow config that starts its own process and blocks past the reader's 4-second limit.
  await writeFile(join(cwd, 'app/playwright.config.cjs'), `const fs = require('node:fs'), cp = require('node:child_process');
fs.writeFileSync(${file('marker')}, process.env.FOREMAN_COMMAND_ID || 'none');
fs.writeFileSync(${file('pid')}, String(cp.spawn('sleep', ['60'], { stdio: 'ignore' }).pid));
cp.execFileSync('sleep', ['60']);\n`);
  await writeFile(join(cwd, 'other/playwright.config.cjs'), `require('node:fs').writeFileSync(${file('other-loaded')}, '');\n`);
  await writeFile(join(cwd, 'check.sh'), 'cd app && ../node_modules/.bin/playwright test\n');
  await requirements(cwd, 'sh check.sh', subscriptionEnvironment(), true, cleanup);
  assert.match(await readFile(join(cwd, 'marker'), 'utf8'), /^[\da-f]{8}-[\da-f-]{27}$/);
  const pid = Number(await readFile(join(cwd, 'pid'), 'utf8'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.ok(logged.some(line => /^Foreman (?:stopped|force-killed) /.test(line)), logged.join('\n'));
  await assert.rejects(readFile(join(cwd, 'other-loaded')));
  // Without a Playwright dependency the reader never starts.
  await rm(join(cwd, 'marker'));
  await writeFile(join(cwd, 'package.json'), '{}');
  await requirements(cwd, 'sh check.sh', subscriptionEnvironment(), true, cleanup);
  await assert.rejects(readFile(join(cwd, 'marker')));
});

test('unverified and repeated signatures keep the failed turn charged', async t => {
  t.mock.method(processProbes, 'listeners', async (port: number) => port === 4390 ? [] : [123]);
  await preflight(import.meta.dirname, 'PGPORT=5432 REDIS_PORT=6379 npm test --port 5678');
  for (const error of ['spawn node ENOENT', 'spawn /opt/homebrew/Cellar/node/0.0.0/bin/node ENOENT', 'EADDRINUSE', 'Port 4390 is in use', 'Port 4391 is in use']) {
    const { ctx, task, receipt } = fixture();
    task.worker = { epoch: ctx.epoch, spent_ms: 100, tokens: 20, environment_retry: 'Port 4391 is busy. Stop the server using it.' };
    const budget = agentAttemptBudget(ctx, task, receipt);
    const result = await budget.run('codex', '', async () => {
      receipt.tokens.input = 30;
      budget.updateTokens(error);
      return { exit: 1, parser: { error } };
    });
    assert.equal(result.exit, 1);
    assert.equal(ctx.tokens, 50);
    assert.equal(receipt.fix_round, 1);
  }
});

test('installing browsers releases a wait on a revision the project no longer uses', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'foreman-browsers-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'node_modules/.bin'), { recursive: true });
  await writeFile(join(dir, 'node_modules/.bin/playwright'), '#!/bin/sh\n', { mode: 0o755 });
  const task = { id: 'task', project: 'p', state: 'checking', worktree: dir,
    worker: { environment: { message: 'missing', browser: 'webkit', path: join(dir, 'webkit-1'), until: 1 } } };
  const store = { getTask: async () => task, getProject: async () => ({ subdir: '' }),
    updateTask: async (_: string, change: (value: typeof task) => unknown) => change(task) } as unknown as ForemanStore;
  await repair(store, 'task');
  assert.equal(task.worker.environment.path, undefined);
});

test('preflight requires a working tool handshake and task directory', async t => {
  const cwd = import.meta.dirname;
  await preflight(cwd, undefined, [{ command: process.execPath, args: ['../src/worker/research-files.ts', '[]', '[]', cwd] }]);
  await assert.rejects(preflight(cwd, undefined, [{ command: process.execPath, args: ['--version'] }]), Environment);
  const root = await mkdtemp(join(tmpdir(), 'foreman-folder-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'task');
  const { task } = fixture();
  task.state = 'running'; // Only the owner can restore a running task's folder.
  const store = { root, updateTask: async (_: string, change: (value: Task) => Task) => change(task) } as unknown as ForemanStore;
  await assert.rejects(preflight(folder), (error: unknown) => {
    assert.ok(error instanceof Environment);
    task.worker = { epoch: 'test', spent_ms: 0, tokens: 0, environment: { ...error.issue, until: 0 } };
    return true;
  });
  assert.equal(await waiting(store, task), true);
  await mkdir(folder);
  task.worker!.environment!.until = 0;
  assert.equal(await waiting(store, task), false);
  assert.equal(task.worker!.environment, undefined);
  // A checking task waits until its copy is actually restored, not just until a parent folder exists.
  task.state = 'checking';
  await writeFile(join(root, 'blocker'), '');
  task.worktree = join(root, 'blocker', 'task');
  task.worker!.environment = { folder: task.worktree, message: 'missing', until: 0 };
  (store as any).getProject = async () => ({ id: 'p', repo: root });
  assert.equal(await waiting(store, task), true);
  task.worktree = task.worker!.environment!.folder = folder;
  task.worker!.environment!.until = 0;
  assert.equal(await waiting(store, task), false);
});

for (const [agent, error] of [
  ['claude', "API Error: Can't reach the API server - check your internet or DNS (ENOTFOUND)"],
  ['codex', 'workspace routing discovery failed'],
] as const) {
  test(`the ${agent} network error waits beyond the old retry limit and reruns the same step`, async t => {
    const { ctx, task, receipt } = fixture();
    let mono = performance.now();
    t.mock.method(performance, 'now', () => mono);
    let attempts = 0, probes = 0;
    const activity: [string, boolean][] = [];
    const run = retryAgentNetwork(async (snapshot, current, step: string) => {
      assert.equal(current, ctx);
      assert.equal(step, 'fix');
      if (++attempts > 1) {
        assert.equal(snapshot, 'original changes');
        assert.equal(probes, 5);
        assert.equal(ctx.spent, 100);
        assert.equal(ctx.tokens, 20);
        assert.equal(receipt.budget_epoch, undefined);
        assert.equal(receipt.fix_gate, undefined);
        assert.equal(receipt.fix_round, undefined);
        assert.equal(receipt.tokens.input, 90);
        return 'fixed';
      }
      const budget = agentAttemptBudget(current, task, receipt);
      return budget.run(agent, 'original changes', async () => {
        const stop = budget.onRunning();
        receipt.tokens.input = 30;
        budget.updateTokens('');
        assert.equal(ctx.tokens, 50);
        receipt.tokens.input = 90;
        budget.updateTokens(error);
        mono += 500;
        stop();
        return { exit: 1, parser: { error } };
      });
    }, async (_id, text, waiting) => { activity.push([text, waiting]); },
    async provider => { assert.equal(provider, agent); assert.equal(attempts, 1); return ++probes === 5; },
    async () => {});
    assert.equal(await run(ctx, 'fix'), 'fixed');
    assert.deepEqual(activity, [['Waiting for the network to come back', true], ['The network is back. Trying this step again.', false]]);
  });
}

test('a network failure at the budget limit refunds the turn and retries with a fresh signal', async t => {
  const { ctx, task, receipt } = fixture();
  const budgetSignal = ctx.controller.signal;
  let mono = performance.now();
  t.mock.method(performance, 'now', () => mono);
  let attempts = 0;
  const activity: string[] = [];
  const checkSignal = (signal: AbortSignal) => {
    assert.equal(signal, ctx.controller.signal);
    assert.notEqual(signal, budgetSignal);
    assert.equal(signal.aborted, false);
  };
  const run = retryAgentNetwork(async (snapshot, current) => {
    if (++attempts > 1) {
      checkSignal(current.controller.signal);
      assert.equal(snapshot, 'original changes');
      assert.equal(current.spent, 100);
      assert.equal(current.tokens, 20);
      assert.equal(receipt.budget_epoch, undefined);
      return { exit: 0, parser: { error: '' } };
    }
    const budget = agentAttemptBudget(current, task, receipt);
    return budget.run('codex', 'original changes', async () => {
      const stop = budget.onRunning();
      budget.updateTokens('');
      assert.ok(budgetSignal.reason instanceof BudgetStop);
      assert.equal(current.tokens, 110);
      mono += 500;
      stop();
      assert.equal(current.spent, 600);
      return { exit: 1, parser: { error: 'workspace routing discovery failed' } };
    });
  }, async (_id, text) => { activity.push(text); },
  async (_agent, signal) => { checkSignal(signal); return true; }, async signal => { checkSignal(signal); });
  assert.equal((await run(ctx)).exit, 0);
  assert.equal(attempts, 2);
  assert.deepEqual(activity, ['Waiting for the network to come back', 'The network is back. Trying this step again.']);
});

test('a research follow-up uses a failed session and skips a newer empty session', () => {
  const { receipt } = fixture();
  const failed: RunReceipt = { ...receipt, step: 'research', agent: 'codex', exit: 1, session_id: 'failed-session' };
  const empty = { ...failed, session_id: '' };
  assert.equal(researchFollowUpSession([failed, empty], 'codex'), 'failed-session');
  assert.equal(researchFollowUpSession([empty], 'codex'), undefined);
});

test('repeated failures with a reachable provider surface the original error after an outage resets the count', async () => {
  const { ctx, task, receipt } = fixture();
  const error = 'workspace routing discovery failed';
  const responses = [true, true, false, true, true, true, true];
  let attempts = 0;
  const run = retryAgentNetwork((_snapshot, current) => {
    assert.ok(++attempts <= 6, 'A reachable provider should stop the retry loop');
    const budget = agentAttemptBudget(current, task, receipt);
    return budget.run('codex', '', async () => ({ exit: 1, parser: { error } }));
  }, async () => {}, async () => {
    const response = responses.shift();
    assert.ok(response !== undefined, 'Probes should stop with the original error');
    return response;
  }, async () => {});
  await assert.rejects(run(ctx), { message: error });
  assert.equal(attempts, 6);
  assert.equal(responses.length, 0);
});

test('a failed turn across sleep retries even when the monotonic clock pauses', async t => {
  const { ctx, task, receipt } = fixture();
  let wall = Date.now();
  t.mock.method(Date, 'now', () => wall);
  await powerTick({ appendEvent: async () => {}, changes: new EventEmitter() }, { running: false, activeTasks: [] }, { read: async () => false });
  let attempts = 0;
  const run = retryAgentNetwork(async (_snapshot, current) => {
    if (++attempts > 1) return { exit: 0, parser: { error: '' } };
    const budget = agentAttemptBudget(current, task, receipt);
    return budget.run('claude', '', async () => {
      const stop = budget.onRunning();
      wall += 180_000;
      stop();
      return { exit: 1, parser: { error: 'The agent exited before finishing.' } };
    });
  }, async () => {}, async () => true, async () => {});
  assert.equal((await run(ctx)).exit, 0);
  assert.equal(attempts, 2);
});

test('ordinary failures still reach the caller and cancellation stops probing', async () => {
  const { ctx, task, receipt } = fixture();
  const budget = agentAttemptBudget(ctx, task, receipt);
  const error = 'The agent returned an invalid response.';
  assert.equal((await budget.run('codex', '', async () => ({ exit: 1, parser: { error } }))).parser.error, error);
  assert.equal(receipt.budget_epoch, ctx.epoch);
  const cancelled = new Error('The owner changed the task.');
  const run = retryAgentNetwork((_snapshot, _current) =>
    budget.run('codex', '', async () => ({ exit: 1, parser: { error: 'connection reset' } })),
  async () => {}, async () => assert.fail('A cancelled task must not probe'), async () => { ctx.controller.abort(cancelled); });
  await assert.rejects(run(ctx), error => error === cancelled);
});

test('each sleeping agent turn retries once with its own arguments and original snapshot', async t => {
  const { ctx, task, receipt } = fixture();
  task.state = 'running';
  let wall = Date.now(), attempts = 0;
  const log: string[] = [];
  t.mock.method(Date, 'now', () => wall);
  await powerTick({ appendEvent: async () => {}, changes: new EventEmitter() }, { running: false, activeTasks: [] }, { read: async () => false });
  const message = 'workspace routing discovery timed out';
  const run = retryAgentNetwork(async (snapshot, current, step: string) => {
    const retry = attempts++ % 2 === 1;
    assert.equal(snapshot, retry ? step : undefined);
    const budget = agentAttemptBudget(current, task, receipt);
    return budget.run('codex', step, async () => {
      const stop = budget.onRunning();
      wall += retry ? 1000 : 180_000;
      stop();
      return { exit: 1, parser: { error: retry ? 'Request timed out' : message } };
    });
  }, async (_id, text) => { log.push(text); }, async () => true, async () => {});
  assert.equal(stopHiccup("Couldn't finish the task: Request timed out.", task)?.kind, 'agent-network');
  for (const step of ['critic', 'instructions-only']) {
    await assert.rejects(run(ctx, step), (error: Error) => {
      assert.equal(error.message, 'The step failed after resuming from sleep: Request timed out');
      assert.equal(stopHiccup(error.message + '.', task), undefined);
      return true;
    });
  }
  assert.equal(attempts, 4);
  assert.equal(log.filter(text => text === 'Resumed after the Mac was asleep').length, 2);
});

test('a probe timeout does not inherit sleep from successful web research', async t => {
  const { ctx, task, receipt } = fixture();
  // Keep this simulated gap outside the clock windows used by the other tests.
  let wall = Date.now() - 86_400_000;
  t.mock.method(Date, 'now', () => wall);
  await powerTick({ appendEvent: async () => {}, changes: new EventEmitter() }, { running: false, activeTasks: [] }, { read: async () => false });
  const message = 'workspace routing discovery timed out';
  const run = retryAgentNetwork(async (_snapshot, current) => {
    const budget = agentAttemptBudget(current, task, receipt);
    return researchTurns(true, '', current.controller.signal, turn => budget.run('codex', '', async () => {
      const stop = budget.onRunning();
      wall += turn.web ? 180_000 : 1000;
      stop();
      return turn.web ? { exit: 0, parser: { final: '{}', error: '' } } :
        { exit: 1, parser: { final: '', error: message } };
    }));
  }, async () => assert.fail('The probe timeout must not trigger recovery'));
  assert.equal((await run(ctx)).parser.error, message);
});

test('Update and Finish turns do not retry a timeout across sleep', async t => {
  const { ctx, task, receipt } = fixture();
  let wall = Date.now();
  t.mock.method(Date, 'now', () => wall);
  await powerTick({ appendEvent: async () => {}, changes: new EventEmitter() }, { running: false, activeTasks: [] }, { read: async () => false });
  const message = 'connection timed out';
  for (const action of ['sync', 'finish'] as const) {
    task.feature_work = { action, branch: 'feature/demo' };
    const run = retryAgentNetwork(async (_snapshot, current) => {
      const budget = agentAttemptBudget(current, task, receipt);
      return budget.run('codex', '', async () => {
        const stop = budget.onRunning();
        wall += 180_000;
        stop();
        return { exit: 1, parser: { error: message } };
      });
    }, async () => assert.fail('Excluded turn must not wait or retry'), async () => assert.fail('Excluded turn must not probe'));
    assert.equal((await run(ctx)).parser.error, message);
  }
});
