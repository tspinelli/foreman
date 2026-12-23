import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { Gate } from '../src/core/index.ts';
import type { Context } from '../src/worker/index.ts';
import { TestsTimeout, timeProcess } from '../src/worker/task-budget.ts';
import { confirmNodeFailures } from '../src/worker/test-isolation.ts';
import { evaluateGate } from '../src/worker/verify-gate.ts';
import { fixture } from './context-fixture.ts';

test('Tests resumes the failed run, keeps partial confirmations and sends 25 failures straight to the fixer', async t => {
  const { repo, store } = await fixture(t);
  const project = { ...await store.getProject('trial'), gates: { tests: 'fake suite' } };
  const task = { ...await store.createTask('trial', { title: 'Tests', request: 'Fix tests' }), worktree: repo };
  const ctx = { id: task.id, controller: new AbortController(), testsSpent: 0 } as Context;
  const gate = { key: 'tests', name: 'Tests', rounds: 0 } as Gate;
  const files = Array.from({ length: 25 }, (_, i) => 'case-' + i + '.test.js');
  const tests = { command: 'fake suite', files, full: true, skipped: 0, node: { template: 'node --test {files}', alone: [], concurrency: 1 } };
  let runs = 0, bases = 0, count = 3;
  let existing: string[] = [];
  type VerifyHost = Parameters<typeof evaluateGate>[0];
  const host: Partial<VerifyHost> = {
    store, event: async () => {}, buildCommand: () => false,
    gateSave: async (_ctx, _key, fields) => { Object.assign(gate, fields); return task; },
    runCheck: async (_ctx, _command, _cwd, log) => {
      runs++;
      const output = files.slice(0, count).map((file, i) => 'not ok ' + (i + 1) + ' - ' + file + '\n').join('');
      await mkdir(dirname(log), { recursive: true });
      await writeFile(log, output);
      return { exit: 1, output, busy: false, detail: '' };
    },
    baselineProblems: async () => {
      if (++bases === 1) throw new Error('interrupted');
      return { problems: existing };
    },
    confirmProblems: async (_ctx, _command, cwd, _log, output, roots, added, baseline) =>
      confirmNodeFailures(store, project.id, task.id, tests, output, cwd, roots, added, baseline, false, async (command, index) => {
        if (index === 2) throw new TestsTimeout(command);
        return { exit: index === 0 ? 1 : 0, output: 'not ok 1 - case-0.test.js\n', busy: false };
      }),
  };
  const run = () => evaluateGate(host as VerifyHost, ctx, project, task, repo, ['base.txt'], gate, async () => {});
  await assert.rejects(run(), /interrupted/);
  const partial = await run();
  assert.equal(runs, 1);
  assert.match(partial!.failure, /FAIL case-0.test.js\n/);
  assert.doesNotMatch(partial!.failure, /case-1.test.js/);
  assert.match(partial!.failure, /case-2.test.js \(not yet confirmed against the base\)/);
  gate.tests_result!.commit = 'previous revision';
  count = 25;
  const many = await run();
  assert.equal(runs, 2);
  assert.equal(bases, 3);
  assert.equal(many!.failure.match(/FAIL case-/g)?.length, 25);
  assert.equal(many!.projectProblem, false);
  existing = files.map(file => 'FAIL ' + file);
  assert.equal((await run())!.failure, '');

  gate.tests_result = undefined;
  existing = [];
  const output = 'Assertion error\nExpected true\nReceived false\nIn checkout';
  host.runCheck = async () => ({ exit: 1, output, busy: false, detail: '' });
  host.confirmProblems = async () => ({ confirmed: [], flaky: ['checkout'] });
  const flaky = await run();
  assert.equal(flaky!.failure, '');
  assert.match(flaky!.detail, /1 flaky, passed on re-run: checkout/);

  gate.tests_result = undefined;
  host.runCheck = async () => ({ exit: 1, output: files.slice(0, 6).map(file => 'FAIL ' + file).join('\n'), busy: true, detail: '' });
  host.confirmProblems = async (_ctx, _command, _cwd, _log, _output, _roots, added) => ({ confirmed: [], flaky: added });
  const busy = await run();
  assert.equal(busy!.failure, '');
  assert.match(busy!.detail, /6 flaky, passed on re-run/);
});

test('three twenty-minute Tests rounds on different commits each get a full allowance', async t => {
  const { repo, store, git } = await fixture(t);
  const project = { ...await store.getProject('trial'), gates: { tests: 'fake suite' } };
  const task = { ...await store.createTask('trial', { title: 'Tests', request: 'Add a check' }), worktree: repo };
  const parent = { id: task.id, controller: new AbortController(), testsSpent: 0 } as Context;
  const gate = { key: 'tests', name: 'Tests', rounds: 0 } as Gate;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  type VerifyHost = Parameters<typeof evaluateGate>[0];
  const host: Partial<VerifyHost> = {
    store, event: async () => {}, gateSave: async () => task,
    runCheck: async (check, command) => {
      const deadline = new AbortController();
      const stop = timeProcess(check, task, () => false, true, deadline, command)();
      now += 20 * 60000;
      t.mock.timers.tick(20 * 60000);
      stop();
      deadline.signal.throwIfAborted();
      return { exit: 0, output: '', busy: false, detail: '' };
    },
  };
  for (let round = 0; round < 3; round++) {
    await writeFile(join(repo, 'base.txt'), 'Revision ' + round + '\n');
    git('add', 'base.txt');
    git('commit', '-qm', 'Revision ' + round);
    const ctx = { ...parent, parallelParent: parent };
    const outcome = await evaluateGate(host as VerifyHost, ctx, project, task, repo, ['base.txt'], gate, async () => {});
    assert.equal(outcome?.failure, '');
  }
  assert.equal(parent.testsSpent, 20 * 60000);
});

test('only active test time expires the command and leaves the task available for a fix', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  const ctx = { controller: new AbortController(), testsSpent: 0 } as Context;
  const deadline = new AbortController();
  const start = timeProcess(ctx, {} as Parameters<typeof timeProcess>[1], () => false, true, deadline, 'fake suite');
  now += 90 * 60000;
  t.mock.timers.tick(90 * 60000);
  const stop = start();
  assert.equal(deadline.signal.aborted, false);
  now += 44 * 60000;
  t.mock.timers.tick(44 * 60000);
  assert.equal(deadline.signal.aborted, false);
  now += 2 * 60000;
  t.mock.timers.tick(2 * 60000);
  stop();
  assert.ok(deadline.signal.reason instanceof TestsTimeout);
  assert.equal(ctx.controller.signal.aborted, false);
  assert.equal(ctx.testsSpent, 46 * 60000);
});
