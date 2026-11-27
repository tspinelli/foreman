import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { writeFile, readFile, mkdir, unlink } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Gate, ReviewRecord, RunReceipt, Task } from '../src/core/types.ts';
import { transition } from '../src/core/transitions.ts';
import { PLAN_VERSION } from '../src/worker/managed-paths.ts';
import { observeCheck, readMachine, setMachineReader } from '../src/worker/machine.ts';
import { learnedIsolation } from '../src/core/test-isolation.ts';
import { confirmNodeFailures } from '../src/worker/test-isolation.ts';
import { runReview } from '../src/worker/reviews.ts';
import type { Context } from '../src/worker/index.ts';
import { recordTestUpdates, testVerdicts, withdrawnTestReason } from '../src/worker/test-updates.ts';
import { fixture, until, retryModels } from './worker-fixture.ts';

for (const scenario of ['add-skip justify-skip', 'add-skip unchanged-fix', 'manual justify-skip', 'manual uncommitted justify-skip', 'fix-round fix-skip justify-skip', 'fix-round fix-skip justify-skip omit-reason']) {
  test('scenario: weakening requires a named review reason: ' + scenario, async t => {
    const f = await fixture(t, scenario, true);
    const fix = scenario.startsWith('fix-round');
    if (fix) await f.store.updateTask(f.task.id, task => ({ ...task, plan: 'Fix the answer and make the service optional in the test environment.' }));
    const manual = scenario.startsWith('manual');
    const uncommitted = scenario.includes('uncommitted');
    const skippedTest = "import test from 'node:test';\ntest.skip('optional service', () => {});\n";
    if (uncommitted) {
      const project = await f.store.getProject('trial');
      await f.store.writeProject({ ...project, checks: ["echo 'Validation Error: missing preset'; exit 1"] });
      const worker = await f.start();
      const stuck = await f.state('stuck');
      await worker.stop();
      await writeFile(join(stuck.worktree, 'optional.test.js'), skippedTest);
      await f.store.writeProject(project);
      assert.ok((await f.store.transition(stuck.id, 'retry')).ok);
    } else if (manual) {
      const worktree = join(f.root, 'copy'), base = f.git('rev-parse', 'HEAD');
      f.git('worktree', 'add', '-qb', 'task-copy', worktree);
      await writeFile(join(worktree, 'answer.js'), 'export const answer = 42;\n');
      await writeFile(join(worktree, 'optional.test.js'), skippedTest);
      f.git('-C', worktree, 'add', 'answer.js', 'optional.test.js');
      f.git('-C', worktree, 'commit', '-qm', 'Apply manual edits');
      await f.store.updateTask(f.task.id, task => ({ ...task, worktree, base, branch: 'task-copy', state: 'running' }));
      await f.store.transition(f.task.id, 'stuck', "Couldn't get the project ready: setup stopped.");
      await f.store.transition(f.task.id, 'retry');
    }
    await f.start();
    const justified = scenario.includes('justify-skip'), missing = scenario.includes('omit-reason');
    const task = await f.state(justified && !missing ? 'ready' : 'stuck');
    const key = task.test_weakening[0].key;
    const review = (await f.store.readReviews(task.id)).at(-1)!;
    assert.equal(review.gate, 'review');
    assert.equal(review.result, justified && !missing ? 'passed' : 'failed');
    assert.ok((justified ? review.notes : review.findings.map(f => f.text)).some(text => text.startsWith(key)));
    const events = await f.store.readEvents(task.id);
    if (fix) {
      const [update] = task.test_updates;
      assert.equal(update.key, 'U1');
      assert.equal(update.file, 'optional.test.js');
      assert.ok(review.notes.some(note => note.startsWith('U1 agreed:')));
      if (missing) {
        assert.equal(update.reason, '');
        assert.ok(review.findings.some(finding => /U1.*without a reason.*optional\.test\.js/.test(finding.text)));
      } else {
        assert.equal(update.test, 'optional service');
        assert.match(update.reason, /plan makes the service optional/);
        const fallback = task.test_updates[1];
        assert.equal(fallback.test, 'service fallback');
        assert.ok(review.notes.some(note => note.startsWith(fallback.key + ' agreed:')));
      }
    }
    assert.deepEqual(events.filter(e => e.type === 'test-weakening').map(e => e.data),
      [{ keys: [key], round: fix ? { kind: 'check', gate: 'check-0' } : null, source: fix ? 'fix' : manual ? 'manual' : 'code' }]);
    if (uncommitted) assert.deepEqual((await f.store.readRuns(task.id)).map(run => run.step), ['code', 'review']);
    else if (manual) assert.ok(events.some(e => e.type === 'retry-checks'));
  });
}

for (const verdict of ['omit', 'agree', 'reject']) test('scenario: one follow-up for an omitted test verdict — ' + verdict, async t => {
  const f = await fixture(t, 'fix-round fix-skip justify-skip unchanged-fix verdict-' + verdict, true);
  await f.store.updateTask(f.task.id, task => ({ ...task, plan: 'Make the service optional. verdict-' + verdict }));
  await f.start();
  const task = await f.state(verdict === 'reject' ? 'stuck' : 'ready');
  const review = (await f.store.readReviews(task.id)).at(-1)!;
  assert.equal(review.result, verdict === 'reject' ? 'failed' : 'passed');
  const runs = (await f.store.readRuns(task.id)).filter(run => run.step === 'review');
  assert.equal(runs.length, 2);
  assert.deepEqual(runs.map(run => [run.agent, run.model]), Array(2).fill([review.agent, review.model]));
  assert.ok(review.notes.some(note => note.startsWith('U2 agreed:')));
  if (verdict === 'reject') assert.ok(review.findings.some(finding => /U1 skips required/.test(finding.text)));
  else assert.ok(review.notes.some(note => note.startsWith(verdict === 'agree' ? 'U1 agreed:' : 'No reviewer verdict for U1')));
});

test('scenario: first code step can edit an existing test without a test update reason', async t => {
  const f = await fixture(t, 'edit-existing-test', true);
  await f.store.updateTask(f.task.id, task => ({ ...task, lane: 'fast' }));
  await f.start();
  const task = await f.state('ready');
  assert.match(await readFile(join(task.worktree, 'answer.test.js'), 'utf8'), /answer, 6 \* 7/);
  assert.equal(task.test_updates?.length ?? 0, 0);
  assert.equal(task.lane, 'fast');
});

test('scenario: a renamed test needs one reason under its new title', async t => {
  const f = await fixture(t, 'fix-round fix-rename-test', true);
  await f.store.updateTask(f.task.id, task => ({ ...task, plan: 'Fix the answer and state the expected answer in the test title.' }));
  await f.start();
  const task = await f.state('ready');
  assert.deepEqual(task.test_updates, [
    { key: 'U1', file: 'answer.test.js', test: 'answer is 42', reason: 'The title states the expected answer.' },
  ]);
  const review = (await f.store.readReviews(task.id)).at(-1)!;
  assert.equal(review.result, 'passed');
  assert.ok(review.notes.some(note => note.startsWith('U1 agreed:')));
  assert.ok(!review.findings.some(finding => finding.text.includes('changed a test without a reason')));
});

test('test update flags exclude unchanged moves and pre-fix edits but include inline loop tests across fix turns', async t => {
  const f = await fixture(t);
  const original = await readFile(join(f.repo, 'answer.test.js'), 'utf8');
  const fork = f.git('rev-parse', 'HEAD');
  await writeFile(join(f.repo, 'base.test.js'), "test('base', () => assert.equal(1, 1));\n");
  f.git('add', '.'); f.git('commit', '-qm', 'Base changes brought into the copy');
  await writeFile(join(f.repo, 'owner.test.js'), "test('owner', () => assert.equal(2, 2));\n");
  f.git('add', '.'); f.git('commit', '-qm', 'Owner edits');
  const loop = "for (const answer of [42]) test('loop case', () => assert.equal(answer, 42));\n";
  await writeFile(join(f.repo, 'loop.test.js'), original + loop);
  f.git('add', '.'); f.git('commit', '-qm', 'Existing loop test');
  const before = f.git('rev-parse', 'HEAD');
  await writeFile(join(f.repo, 'loop.test.js'), original + loop.replace('answer, 42', 'answer, 6 * 7'));
  f.git('add', '.'); f.git('commit', '-qm', 'Save partial fix before resuming');
  f.git('mv', 'answer.test.js', 'moved.test.js');
  await writeFile(join(f.repo, 'moved.test.js'), original + "test('new coverage', () => assert.equal(3, 3));\n");
  await writeFile(join(f.repo, 'agent.test.js'), "test('agent coverage', () => assert.equal(4, 4));\n");
  f.git('add', '.'); f.git('commit', '-qm', 'Agent moves test and adds coverage');
  const test_updates = ['base', 'owner', 'answer'].map(name => ({
    file: name === 'answer' ? 'moved.test.js' : name + '.test.js', test: name, reason: 'matches plan',
  }));
  test_updates.push({ file: 'agent.test.js', test: 'agent coverage', reason: 'matches plan' });
  const stale = { key: 'U1', file: 'loop.test.js', test: 'old loop name', reason: '' };
  const updates = await recordTestUpdates({ ...f.task, worktree: f.repo, test_updates: [stale] }, await f.store.getProject('trial'), before, fork,
    { summary: '', how_to_test: '', learned: [], check_steps: [], watch_for: [], test_updates }, false, new AbortController().signal);
  assert.deepEqual(updates, [
    { key: 'U2', file: 'loop.test.js', test: 'loop case', reason: '' },
    { key: 'U3', ...test_updates.at(-1) },
  ]);
});

test('a withdrawn missing-reason finding stays closed across rounds until the test changes', () => {
  const finding = 'U1 changed a test without a reason: answer.test.js';
  const first: ReviewRecord = {
    id: 'first', round: 1, at: '', step: 'review', gate: 'review', agent: 'codex', model: '',
    commit: 'first', content_hash: '', context_hash: '', result: 'failed', notes: [],
    findings: [{ id: 'first-0', text: finding }], test_verdicts: { U1: { version: 'original' } },
  };
  const second: ReviewRecord = { ...first, id: 'second', round: 2, previous_id: first.id, findings: [], withdrawn: [1] };
  assert.equal(withdrawnTestReason(finding, 'U1', 'original', [first], first, []), false);
  assert.equal(withdrawnTestReason(finding, 'U1', 'original', [first], first, [1]), true);
  assert.equal(withdrawnTestReason(finding, 'U1', 'original', [first, second], second, []), true);
  assert.equal(withdrawnTestReason(finding, 'U1', 'changed', [first, second], second, []), false);
});

test('scenario: a carried test-update finding appears once and disappears when its reason is supplied', async t => {
  const f = await fixture(t);
  const project = { ...await f.store.getProject('trial'), base: 'main' };
  const base = f.git('rev-parse', 'HEAD');
  f.git('switch', '-qc', 'task-copy');
  const file = 'coverage.test.js', testName = 'new coverage';
  await writeFile(join(f.repo, file), "test('new coverage', () => {});\n");
  f.git('add', file);
  f.git('commit', '-qm', 'Add coverage');
  const update = { key: 'U1', file, test: testName, reason: '' };
  let task: Task = { ...f.task, worktree: f.repo, base, branch: 'task-copy', test_updates: [update] };
  const ctx = { id: task.id, controller: new AbortController() } as Context;
  const receipt: RunReceipt = {
    run: 1, step: 'review', agent: 'claude', model: '', started: '', ended: '', exit: 0,
    tokens: { input: 0, cached: 0, output: 0 }, commits: [], session_id: '',
  };
  t.mock.method(f.store, 'readRuns', async () => [receipt]);
  const carried = { previous: 1, text: 'U1 still needs an explanation for the test change.' };
  let blocking: typeof carried[] = [];
  const host = {
    store: f.store, save: async (_, apply) => (task = apply(task)), task: async () => task,
    agent: async () => ({ blocking, notes: ['U1 agreed: the test matches the plan.'] }),
    event: async () => {}, troubleshootDirectories: async () => [], saveRemainingChanges: async () => {},
  } satisfies Parameters<typeof runReview>[0];
  const finding = 'U1 changed a test without a reason: ' + file;
  const first = await runReview(host, ctx, project, task, f.repo, 'review', 1);
  assert.deepEqual(first?.findings.map(f => f.text), [finding]);

  await writeFile(join(f.repo, 'answer.js'), 'export const answer = 42;\n');
  f.git('commit', '-qam', 'Fix the answer');
  blocking = [carried];
  const second = await runReview(host, ctx, project, task, f.repo, 'review', 2);
  assert.deepEqual(second?.findings.map(f => f.text), [finding]);
  assert.equal(second?.classified?.blocking[0].previous, 1);

  const head = f.git('rev-parse', 'HEAD');
  for (const reason of ['The plan requires new coverage.', '']) {
    task.test_updates = await recordTestUpdates(task, project, head, base,
      { summary: '', how_to_test: '', learned: [], check_steps: [], watch_for: [], test_updates: [{ file, test: testName, reason }] },
      true, ctx.controller.signal);
    assert.deepEqual(task.test_updates, [{ ...update, reason: 'The plan requires new coverage.' }]);
  }
  const third = await runReview(host, ctx, project, task, f.repo, 'review', 3);
  assert.equal(third?.result, 'passed');
  assert.deepEqual(third?.findings, []);
});

test('an earlier verdict carries forward until the test text changes', () => {
  const approve = (note: string) => note.startsWith('U1 agreed:') ? ['U1'] : [];
  const first = testVerdicts({ U1: 'before' }, {}, ['U1 agreed: the plan changes the expected result.'], [], approve);
  assert.deepEqual(testVerdicts({ U1: 'before' }, first, [], [], approve), first);
  assert.deepEqual(testVerdicts({ U1: 'after' }, first, [], [], approve), { U1: { version: 'after' } });
  const rejected = testVerdicts({ U1: 'before' }, {}, [], ['U1 skips required coverage.'], approve);
  assert.equal(rejected.U1.blocking, 'U1 skips required coverage.');
  assert.deepEqual(testVerdicts({ U1: 'before' }, rejected, [], [], approve), { U1: { version: 'before' } });
});

for (const regression of [false, true]) test(`command gates compare findings with installed baseline dependencies (${regression ? 'new error' : 'same errors'})`, async t => {
  const f = await fixture(t, 'Fix answer.js', true, 'test -f .env || exit 1; mkdir -p node_modules .fake-cache; echo installed > node_modules/marker; echo prepared > .fake-cache/marker');
  await writeFile(join(f.repo, '.gitignore'), 'node_modules/\n.fake-*\n.env\n');
  await writeFile(join(f.repo, '.env'), 'owner input');
  await writeFile(join(f.repo, 'check.js'), `
import { readFileSync } from 'node:fs';
import { answer } from './answer.js';
if (readFileSync('.env', 'utf8') !== 'owner input') throw Error('Shared input missing');
if (readFileSync('node_modules/marker', 'utf8').trim() !== 'installed' || readFileSync('.fake-cache/marker', 'utf8').trim() !== 'prepared') throw Error('Dependencies missing');
const line = answer ? 99 : 12;
for (const code of [1001, 1002, ...(${regression} && answer ? [1003] : [])]) console.log('\\x1b[31m' + process.cwd() + '/answer.js(' + line + ',2): error TS' + code + ': Problem ' + code + '\\x1b[0m');
console.log(' '.repeat(70000));
console.log('Found ' + (${regression} && answer ? 3 : 2) + ' errors.');
process.exit(1);
`);
  f.git('add', '.'); f.git('commit', '-qm', 'Checks fixture');
  const command = `${process.execPath} check.js`;
  await f.store.writeProject({ ...await f.store.getProject('trial'), share: ['.env'], checks: [command], gates: { types: command } });
  await f.start(); const task = await f.state(regression ? 'stuck' : 'ready');
  const gate = task.gates!.find(g => g.key === 'types')!;
  assert.equal(gate.status, regression ? 'failed' : 'passed');
  assert.match(gate.detail, regression ? /^1 new problem: .*TS1003/ : /^No new problems \(2 were already there before this change\)\.$/);
  assert.equal((await f.store.readRuns(f.task.id)).length, regression ? 3 : 1);
  if (!regression) assert.equal(task.gates!.find(g => g.key === 'check-0')!.detail, gate.detail);
  const results = (await f.store.readEvents(task.id)).filter(e => e.data.gate === 'types' && ['check-passed', 'check-failed', 'gate-finished'].includes(e.type));
  assert.equal(results.length, regression ? 3 : 1);
  assert.ok(results.every(e => e.text.includes(gate.detail) && !e.text.includes(f.root)));
  assert.equal(f.git('worktree', 'list', '--porcelain').match(/worktree /g)?.length, 2);
  if (regression) {
    const fix = (await f.store.readRuns(task.id)).find(run => run.fix_gate === 'types');
    assert.ok(fix, 'Expected a fix round for the types gate');
    const prompt = (await f.store.readRunFiles(task.id, fix.run)).prompt;
    assert.match(prompt, /\(a\) Expected changes[\s\S]*\(b\) Possible bugs[\s\S]*TS1003[\s\S]*\(c\) Unrelated[\s\S]*TS1001[\s\S]*TS1002/);
    assert.match(task.needs_you_reason, /Some failures here also fail without this change or passed when re-run; Try again re-runs the checks\./);
    await f.store.transition(task.id, 'retry');
    await f.state('stuck');
    assert.equal((await f.store.readRuns(task.id)).length, 3);
    await f.store.writeProject({ ...await f.store.getProject('trial'), checks: ['exit 0'], gates: { types: 'exit 0' } });
    await f.store.transition(task.id, 'retry');
    await f.state('ready');
    assert.equal((await f.store.readRuns(task.id)).length, 3);
  }
});

for (const startupError of ['', 'npm error Missing script: "test:ui"', 'Error [ERR_MODULE_NOT_FOUND]: Cannot find package "@playwright/test"']) test('scenario: a cd client check ' + (startupError ? 'explains an unusable baseline — ' + startupError : 'uses the installed tool to identify an existing failure'), async t => {
  const f = await fixture(t, 'Fix answer.js', true, 'mkdir -p client/node_modules/.bin && cp client/tool client/node_modules/.bin/tool');
  await mkdir(join(f.repo, 'client'));
  await writeFile(join(f.repo, '.gitignore'), '.fake-*\nnode_modules/\n');
  const before = startupError ? `if grep -q "answer = 0" ../answer.js; then echo '${startupError}'; exit 1; fi\n` : '';
  await writeFile(join(f.repo, 'client/tool'), '#!/bin/sh\ncat ../answer.js\n' + before + 'echo "FAIL existing client test"\nexit 1\n', { mode: 0o755 });
  f.git('add', '.'); f.git('commit', '-qm', 'Add client check');
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: ['cd client && ./node_modules/.bin/tool'] });
  await f.start();
  const ready = await f.state(startupError ? 'stuck' : 'ready'), gate = ready.gates.find((g: Gate) => g.key === 'check-0');
  if (startupError) {
    assert.match(gate.detail, /1 problem\. Foreman could not tell which are new/);
    assert.ok(gate.detail.includes(startupError));
    const fix = (await f.store.readRuns(ready.id)).find(run => run.fix_gate === 'check-0');
    assert.ok(fix, 'Expected a fix round for the client check');
    assert.ok((await f.store.readRunFiles(ready.id, fix.run)).prompt.includes(gate.detail));
  } else assert.match(gate.detail, /No new problems \(1 were already there/);
  const runs = join(dirname(await f.store.taskFile(ready.id)), 'runs');
  assert.match(await readFile(join(runs, gate.log), 'utf8'), /export const answer = 42;/);
  assert.match(await readFile(join(runs, gate.log.replace('.log', '-base.log')), 'utf8'), /export const answer = 0;/);
  if (!startupError) assert.ok(!(await f.store.readRuns(ready.id)).some(run => run.fix_gate));
});

test('native check diagnostics retain relative paths when run in the build copy', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  await writeFile(join(f.repo, 'check.js'), `console.log(process.cwd() + '/ios/Foo.m:12: error: broken native input'); process.exit(1);\n`);
  f.git('add', '.'); f.git('commit', '-qm', 'Native check fixture');
  const command = `${process.execPath} check.js`;
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: [command], try: [{ name: 'phone', full: command }] });
  await f.start();
  const task = await f.state('stuck');
  const gate = task.gates!.find(g => g.key === 'check-0')!;
  assert.match(gate.detail, /ios\/Foo\.m: error: broken native input/);
  assert.ok(!gate.detail.includes('_build'));
  const log = await readFile(join(dirname(await f.store.taskFile(task.id)), 'runs', gate.log!), 'utf8');
  assert.match(log, /\/trial\/_build\/ios\/Foo\.m:12:/);
});

test('a Node run records overload that starts during the check', async t => {
  const idle = await readMachine();
  let cpuPercent = 0;
  setMachineReader(() => ({ ...idle, cpuPercent }));
  t.after(() => setMachineReader(() => idle));
  const result = await observeCheck(async () => {
    cpuPercent = 95;
    return { exit: 1, output: "not ok 1 - slow case\n  ---\n  location: 'example.test.ts:1:1'\n  error: 'timed out'\n  ...\n" };
  }, true);
  assert.equal(result.busy, true);
  assert.equal(result.exit, 1);
});

test('an overloaded isolated confirmation keeps a failure even when its diagnostic matches the baseline', async t => {
  const { store } = await fixture(t);
  const tests = { command: 'node --test example.test.js', files: ['example.test.js'], full: false, skipped: 0,
    node: { template: 'node --test {files}', alone: [], concurrency: 1 } };
  const output = 'not ok 1 - example.test.js\n';
  const result = await confirmNodeFailures(store, 'trial', 'trial-0001', tests, output, '.', [], [], ['FAIL example.test.js'], false,
    async () => ({ exit: 1, output, busy: true }));
  assert.deepEqual(result.confirmed, ['FAIL example.test.js']);
  assert.deepEqual(result.flaky, []);
  assert.deepEqual((await store.getProject('trial')).test_isolation ?? [], []);
});

for (const mode of ['calm', 'busy flaky', 'busy persistent']) test(
  'scenario: related gate learns a parallel failure, then landing runs the complete suite when opted in: ' + mode, async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const attempt = join(f.root, 'attempt');
  const marker = JSON.stringify(attempt);
  const idle = await readMachine();
  let observedOverload = false;
  setMachineReader(fresh => {
    // Report the spike to the running check's sampler. The baseline and
    // confirmation still use normal admission and run after CPU pressure clears.
    const busy = fresh && mode !== 'calm' && !observedOverload && existsSync(attempt);
    observedOverload ||= busy;
    return { ...idle, pressure: 'normal', cpuPercent: busy ? 95 : 0 };
  });
  t.after(() => setMachineReader(() => idle));
  await writeFile(join(f.repo, 'sometimes.test.js'), `
    import test from 'node:test';
    import { existsSync, writeFileSync } from 'node:fs';
    import { answer } from './answer.js';
    test('needs isolation', () => {
      if (answer === 42 && (${mode === 'busy persistent'} || !existsSync(${marker}))) { writeFileSync(${marker}, 'first attempt'); throw Error('first attempt'); }
    });
  `);
  for (const file of ['other.test.js', 'extra.test.js']) await writeFile(join(f.repo, file), '');
  f.git('add', '.'); f.git('commit', '-qm', 'Related test cases');
  const project = await f.store.getProject('trial');
  await f.store.writeSettings({ ...await f.store.readSettings(), heavy_at_once: 1, test_files_at_once: 3 });
  await f.store.writeProject({ ...project, checks: [], gates: { tests: 'node --test {files}', tests_full: 'node --test *.test.js', tests_full_at_landing: true, test_files_at_once: 2 } });
  await f.start();
  if (mode === 'busy persistent') {
    const result = await until(async () => (await f.store.readEvents(f.task.id)).find(
      event => event.data.gate === 'tests' && ['check-passed', 'check-failed'].includes(event.type)));
    assert.equal(result.type, 'check-failed');
    assert.equal(observedOverload, true);
    assert.match(result.text, /needs isolation/);
    assert.doesNotMatch(result.text, /flaky/i);
    const { run } = (await f.store.readRuns(f.task.id)).find(run => run.step === 'code')!;
    const replay = await readFile(join(dirname(await f.store.taskFile(f.task.id)), 'runs', String(run), 'gate-tests-0-rerun-0.log'), 'utf8');
    assert.match(replay, /not ok \d+ - needs isolation/);
    assert.deepEqual((await f.store.getProject('trial')).test_isolation ?? [], []);
    return;
  }
  const ready = await f.state('ready'), gate = ready.gates.find((g: Gate) => g.key === 'tests');
  assert.deepEqual(gate.tests_ran, ['answer.test.js', 'sometimes.test.js']);
  assert.equal(gate.tests_skipped, 2);
  assert.match(gate.command, /--test-concurrency=2/);
  assert.match(gate.detail, /flaky/i);
  assert.deepEqual(learnedIsolation(await f.store.getProject('trial')), []);
  if (mode === 'busy flaky') {
    assert.match(gate.detail, /overloaded.*skipped isolation learning/);
    assert.equal(observedOverload, true);
    const log = join(dirname(await f.store.taskFile(f.task.id)), 'runs', gate.log);
    assert.match(await readFile(log, 'utf8'), /^ok \d+ - answer$/m);
    const replay = await readFile(log.replace('.log', '-rerun-0.log'), 'utf8');
    assert.match(replay, /^ok \d+ - needs isolation$/m);
    assert.doesNotMatch(replay, /^ok \d+ - answer$/m);
    assert.deepEqual((await f.store.getProject('trial')).test_isolation ?? [], []);
    return;
  }
  await unlink(attempt);
  await f.store.transition(f.task.id, 'accept'); await f.state('done');
  const projectWithEvidence = await f.store.getProject('trial');
  const [learned] = learnedIsolation(projectWithEvidence);
  assert.equal(learned.file, 'sometimes.test.js');
  assert.equal(learned.task, f.task.id);
  assert.equal(learned.test, 'needs isolation');
  assert.match(learned.failure, /first attempt/);
  assert.deepEqual(learnedIsolation(projectWithEvidence, learned.expires), []);
  assert.deepEqual(await f.store.undoTestIsolation('trial', learned.file), []);
  const events = await f.store.readEvents(f.task.id);
  assert.ok(events.some(e => e.type === 'tests-alone'));
  assert.equal(events.filter(e => e.type === 'check-passed' && e.data.gate === 'tests' && e.data.selected).length, 2);
});

for (const baseline of [false, true]) test(`scenario: landing reuses a clean related pass (baseline failure ${baseline})`, async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  await writeFile(join(f.repo, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test *.test.js', posttest: 'echo ran >> .fake-full-suite' } }));
  f.git('add', 'package.json'); f.git('commit', '-qm', 'Full suite with a lifecycle hook');
  if (baseline) {
    await writeFile(join(f.repo, 'answer.test.js'), "import './answer.js'; import test from 'node:test'; test('existing failure', () => { throw Error('existing'); });");
    f.git('add', '.'); f.git('commit', '-qm', 'Existing test failure');
  }
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: [], gates: { tests: 'node --test {files}', tests_full: 'npm test' } });
  await f.start();
  const ready = await f.state('ready');
  assert.equal(existsSync(join(ready.worktree, '.fake-full-suite')), false);
  assert.match(ready.gates.find((g: Gate) => g.key === 'tests').detail, /Ran 1 of 1 test files/);
  await f.store.transition(f.task.id, 'accept'); await f.state('done');
  const events = await f.store.readEvents(f.task.id);
  assert.equal(events.some(e => e.type === 'gate-skipped' && e.text.includes('exact code')), !baseline);
  assert.equal(events.filter(e => e.type === 'gate-started' && e.data.gate === 'tests').length, baseline ? 2 : 1);
});

for (const moved of [false, true]) test(`scenario: accepted work reaches landing with the check lane occupied (base moved ${moved})`, async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const blocker = await f.store.createTask('trial', { title: 'Hold the check lane', request: 'Fix answer.js', backlog: true });
  const started = join(f.root, 'check-started'), finished = join(f.root, 'finish-check');
  await writeFile(join(f.repo, 'hold-check.js'), `
    import { existsSync, writeFileSync } from 'node:fs';
    import { basename } from 'node:path';
    import { setTimeout } from 'node:timers/promises';
    if (basename(process.cwd()) === ${JSON.stringify(blocker.id)}) {
      writeFileSync(${JSON.stringify(started)}, '');
      while (!existsSync(${JSON.stringify(finished)})) await setTimeout(25);
    }
  `);
  const answerTest = join(f.repo, 'answer.test.js');
  await writeFile(answerTest, "import './hold-check.js';\n" + await readFile(answerTest, 'utf8'));
  await writeFile(join(f.repo, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test *.test.js' } }));
  for (const file of ['smoke.test.js', 'unlinked.test.js']) await writeFile(join(f.repo, file), '');
  f.git('add', '.'); f.git('commit', '-qm', 'Related suite with a controllable check');
  const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  await f.store.writeSettings({ ...await f.store.readSettings(), concurrency: 1, heavy_at_once: 1 });
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: [], checks_one_at_a_time: true, gates: { tests: 'node --test {files}', tests_full: 'npm test' } });
  await f.start();
  const ready = await f.state('ready');
  await f.store.updateTask(blocker.id, task => ({ ...task, backlog: false, state: 'queued', plan_version: PLAN_VERSION, size: ready.size, plan: ready.plan }));
  try {
    await until(async () => existsSync(started));
    if (moved) {
      await writeFile(join(f.repo, 'smoke.test.js'), 'export {};\n');
      f.git('add', 'smoke.test.js'); f.git('commit', '-qm', 'Advance main'); f.git('push', '-q');
    }
    assert.ok((await f.store.transition(ready.id, 'accept')).ok);
    if (moved) {
      await until(async () => (await f.store.readEvents(ready.id)).some(e => e.type === 'activity' && e.text === 'Waiting to run the tests after merging newer work.'), 10000);
      assert.equal((await f.store.getTask(ready.id)).state, 'landing');
      assert.match(f.git('ls-remote', 'origin', 'refs/heads/main'), new RegExp('^' + f.git('rev-parse', 'HEAD')));
    } else {
      await until(async () => (await f.store.getTask(ready.id)).state === 'done', 10000);
      assert.ok((await f.store.readEvents(ready.id)).some(e => e.type === 'gate-skipped' && e.text.includes('exact code')));
    }
    assert.equal((await f.store.getTask(blocker.id)).state, 'checking');
  } finally { await writeFile(finished, ''); }
  const done = await f.state('done');
  assert.match(f.git('ls-remote', 'origin', 'refs/heads/main'), new RegExp('^' + done.landed_commit));
  const events = await f.store.readEvents(done.id);
  assert.equal(events.filter(e => e.type === 'gate-started' && e.data.gate === 'tests').length, moved ? 2 : 1);
  if (moved) assert.match(done.gates.find((gate: Gate) => gate.key === 'tests').landing_tests, /Ran 1 of 3 test files/);
});

test('a passed test named after a failure does not make a real failure look like a check that could not run', async () => {
  const { cannotRun } = await import('../src/worker/index.ts');
  assert.equal(cannotRun('✔ Leftover build detection stops the group (3ms)\nok 4 - command not found is diagnosed\n✖ adds numbers (1ms)\n  AssertionError: 1 !== 2'), false);
  assert.equal(cannotRun('✔ adds numbers (1ms)\nsh: jest: command not found'), true);
});

test('a test runner that cannot start stops without fixes and permits retry or accept-anyway', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const command = `echo 'Validation Error: missing preset'; exit 1`;
  const project = await f.store.writeProject({ ...await f.store.getProject('trial'), checks: [], gates: { tests: command } });
  const worker = await f.start(); const stuck = await f.state('stuck');
  assert.equal(stuck.needs_you_reason, "The check itself couldn't run: Validation Error: missing preset.");
  const gate = stuck.gates!.find(g => g.key === 'tests')!;
  assert.equal(gate.status, 'failed'); assert.equal(gate.rounds, 0);
  assert.equal(gate.detail, stuck.needs_you_reason);
  const { passedTree, cleanTree } = await import('../src/worker/related-tests.ts');
  assert.equal(await passedTree(f.store, project, await cleanTree(stuck.worktree, t.signal)), false);
  assert.equal((await f.store.readRuns(f.task.id)).length, 1);
  assert.ok(!stuck.worker!.pending_fix);
  await worker.stop();
  assert.ok((await f.store.transition(stuck.id, 'retry')).ok);
  await f.store.writeProject({ ...await f.store.getProject('trial'), gates: { tests: 'echo "sh: jest: command not found"; exit 127' } });
  await f.start(); const retried = await f.state('stuck');
  assert.match(retried.needs_you_reason, /^The check itself couldn't run: .*command not found/);
  assert.equal((await f.store.readRuns(f.task.id)).length, 1);
  assert.ok((await f.store.transition(stuck.id, 'accept-anyway')).ok);
  await f.state('done');
});

test('a new gate regression gets two fix rounds then accept-anyway overrides and lands', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  await retryModels(f.store);
  const project = await f.store.getProject('trial');
  await f.store.writeProject({ ...project, checks: [`echo 'The changed answer is rejected'; ${process.execPath} -e "import('./answer.js').then(m => process.exit(m.answer === 0 ? 0 : 1))"`] });
  await f.start(); const stuck = await f.state('stuck');
  assert.match(stuck.needs_you_reason, /still fails after two fix attempts/);
  assert.equal(stuck.needs_you, true);
  const runs = await f.store.readRuns(f.task.id);
  assert.equal(runs.length, 3);
  assert.equal(runs[1].escalation, undefined);
  assert.equal(runs[2].model, 'gpt-6.1-sol');
  assert.equal(runs[2].effort_source, 'escalation');
  assert.equal(runs[2].effort_requested, 'medium');
  assert.equal(runs[2].escalation?.rung, 1);
  assert.ok((await f.store.readEvents(f.task.id)).some(e => e.type === 'escalated' && e.text.includes('A fix round failed')));
  const failed = stuck.gates!.find(g => g.status === 'failed')!; assert.equal(failed.rounds, 2);
  assert.match(await readFile(join(dirname(await f.store.taskFile(stuck.id)), 'runs', failed.log!), 'utf8'), /./);
  const accepted = await f.store.transition(stuck.id, 'accept-anyway', undefined, undefined, { build: '105' });
  assert.ok(accepted.ok); if (accepted.ok) assert.equal(accepted.task.state, 'landing');
  const done = await f.state('done'); assert.equal(done.gates!.find(g => g.key === failed.key)!.status, 'overridden');
  assert.equal(done.build, '105'); assert.equal((await f.store.getProject('trial')).last_build, '105');
  assert.ok((await f.store.readEvents(stuck.id)).some(e => e.text === `Accepted with ${failed.name} failing.`));
});

test('a flaky check is confirmed on the task even when the original revision also failed under load', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const project = await f.store.getProject('trial');
  const baselineAttempt = join(f.root, 'baseline-attempt');
  const idle = await readMachine();
  let checksStarted = 0, baselineStarting = false;
  const activity = f.store.activity.bind(f.store);
  t.mock.method(f.store, 'activity', async (...args: Parameters<typeof activity>) => {
    await activity(...args);
    // This activity fires after admission and just before observeCheck.
    if (args[1] === 'Running the check.' && ++checksStarted === 2) baselineStarting = true;
  });
  setMachineReader(() => {
    if (!baselineStarting) return idle;
    baselineStarting = false;
    return { ...idle, pressure: 'critical' };
  });
  t.after(() => setMachineReader(() => idle));
  const command = `marker=.fake-checked
if grep -q 'answer = 0' answer.js; then marker='${baselineAttempt}'; fi
if test -f "$marker"; then exit 0; fi
touch "$marker"
printf 'not ok 1 - flaky thing\\n'
exit 1`;
  await f.store.writeProject({ ...project, checks: [command] });
  await f.start();
  const ready = await f.state('ready');
  assert.match(ready.gates!.find(g => g.key === 'check-0')!.detail, /flaky/);
  const pressure = (await f.store.readEvents(f.task.id)).filter(event => event.type === 'load-related-check');
  assert.equal(pressure.length, 1);
  assert.match(pressure[0].text, /original revision/);
  assert.deepEqual(pressure[0].data.load_related, { retried: true, passed: true });
  assert.equal((await f.store.readRuns(f.task.id)).length, 1);
});

test('scenario: setup can pass another project’s running check while checks still take turns', async t => {
  const f = await fixture(t, 'Fix answer.js', true, 'touch .fake-prepared');
  const { acquireBuildSlot } = await import('../src/worker/build-queue.ts');
  const release = await acquireBuildSlot('other-0001', AbortSignal.timeout(10000), undefined, {
    kind: 'task-check', project: 'other', label: 'a check for other-0001',
  });
  try {
    await f.start();
    await until(async () => (await f.store.readEvents(f.task.id)).some(event =>
      event.text === 'Waiting its turn: a check for other-0001 is running, 0 ahead'), 15000);
    const task = await f.store.getTask(f.task.id);
    assert.equal(task.state, 'checking');
    assert.ok(existsSync(join(task.worktree!, '.fake-prepared')));
  } finally { await release(); }
  await f.state('ready');
});

test('scenario: checks waiting for the test lane leave task slots and time budgets free', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  await f.store.writeSettings({ ...await f.store.readSettings(), concurrency: 2, heavy_at_once: 1 });
  const { acquireBuildSlot } = await import('../src/worker/build-queue.ts');
  const release = await acquireBuildSlot('other-0001', AbortSignal.timeout(10000), undefined, {
    kind: 'task-check', project: 'other', label: 'a check for other-0001',
  });
  const waiting = async (id: string) => (await f.store.readEvents(id)).some(event =>
    event.type === 'activity' && event.data.wait_kind === 'queue');
  const queue = async (title: string) => {
    const task = await f.store.createTask('trial', { title, request: f.task.request, backlog: true });
    return f.store.updateTask(task.id, task => ({ ...task, backlog: false, state: 'queued', plan_version: PLAN_VERSION, size: 'small', plan: f.task.plan }));
  };
  const ids = [f.task.id];
  try {
    await f.start();
    await until(() => waiting(f.task.id));
    ids.push((await queue('Second change')).id);
    await until(() => waiting(ids[1]));
    ids.push((await queue('Third change')).id);
    await until(async () => (await f.store.readEvents(ids[2])).some(event =>
      event.text === 'Waiting its turn: a check for other-0001 is running, 2 ahead'), 10000);
    assert.ok(!(await f.store.readEvents(ids[2])).some(event => event.text === 'Waiting for another task to finish before starting.'));

    const { worker, budget } = await f.store.getTask(f.task.id);
    const limit = worker!.spent_ms + 1000;
    await f.store.updateTask(f.task.id, task => ({ ...task, budget: { ...budget, minutes: limit / 60000 } }));
    await new Promise(resolve => setTimeout(resolve, 1250));
    const stillWaiting = await f.store.getTask(f.task.id);
    assert.equal(stillWaiting.state, 'checking');
    assert.equal(stillWaiting.worker!.spent_ms, worker!.spent_ms);
    await f.store.updateTask(f.task.id, task => ({ ...task, budget }));
  } finally { await release(); }
  for (const id of ids) await until(async () => (await f.store.getTask(id)).state === 'ready');
});

test('scenario: waiting for the Mac after check admission spends no task time', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const idle = { cores: 8, memory: 16 * 1024 ** 3, load: [0, 0, 0] };
  const { promise: reading, resolve: releaseReading } = Promise.withResolvers<typeof idle>();
  let checking = false, waiting = false;
  const activity = f.store.activity.bind(f.store);
  t.mock.method(f.store, 'activity', async (...args: Parameters<typeof activity>) => {
    await activity(...args);
    if (args[1] === 'Running the check.') checking = true;
  });
  setMachineReader(() => {
    if (!checking || waiting) return idle;
    waiting = true;
    return reading;
  });
  t.after(() => setMachineReader());
  try {
    await f.start();
    await until(async () => waiting);
    const before = await f.store.getTask(f.task.id);
    await f.store.updateTask(f.task.id, task => ({ ...task, budget: { ...task.budget, minutes: (before.worker!.spent_ms + 1000) / 60000 } }));
    await new Promise(resolve => setTimeout(resolve, 1250));
    const after = await f.store.getTask(f.task.id);
    assert.equal(after.state, 'checking');
    assert.equal(after.worker!.spent_ms, before.worker!.spent_ms);
    await f.store.updateTask(f.task.id, task => ({ ...task, budget: before.budget }));
  } finally { releaseReading(idle); }
  await f.state('ready');
});

test('scenario: restarting discards a running check and charges the replay once', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const timeout = 10 * 60 * 1000;
  const marker = join(f.root, 'check-started'), finish = join(f.root, 'finish-check');
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: [
    `read -r input || :; echo started >> '${marker}'; until test -f '${finish}'; do sleep 0.05; done; sleep 0.2`,
  ] });
  const worker = await f.start();
  const running = await until(async () => {
    const task = await f.store.getTask(f.task.id);
    return existsSync(marker) && task.worker?.process && task.worker;
  }, timeout);
  const before = running.spent_ms;
  const updateTask = f.store.updateTask.bind(f.store);
  let checkpointSpent: number | undefined;
  t.mock.method(f.store, 'updateTask', async (...args: Parameters<typeof updateTask>) => {
    const task = await updateTask(...args);
    if (task.worker?.process?.pid === running.process.pid) checkpointSpent ??= task.worker.spent_ms;
    return task;
  });
  await new Promise(resolve => setTimeout(resolve, 1250));
  await until(async () => checkpointSpent !== undefined, timeout);
  assert.equal(checkpointSpent, before);
  await worker.stop();
  assert.equal((await f.store.getTask(f.task.id)).worker!.spent_ms, before);

  await f.start();
  await until(async () => (await readFile(marker, 'utf8')) === 'started\nstarted\n', timeout);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal((await f.store.getTask(f.task.id)).worker!.spent_ms, before);
  await writeFile(finish, '');
  const ready = await f.state('ready', timeout);
  assert.ok(ready.worker!.spent_ms >= before + 200);
  assert.equal(await readFile(marker, 'utf8'), 'started\nstarted\n');
});

test('project check suites wait for one another when enabled', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  await f.store.writeSettings({ ...await f.store.readSettings(), heavy_at_once: 2 });
  const marker = join(f.root, 'check-marker');
  const finish = join(f.root, 'finish-check');
  const project = await f.store.getProject('trial');
  await f.store.writeProject({ ...project, checks_one_at_a_time: true, checks: [`mkdir '${marker}' || exit 1; while [ ! -f '${finish}' ]; do sleep 0.1; done; rmdir '${marker}'`] });
  await assert.rejects(f.store.saveProject({ checks_one_at_a_time: 'yes' }, 'trial'));
  await f.store.saveProject({ checks_one_at_a_time: false }, 'trial');
  assert.equal((await f.store.getProject('trial')).checks_one_at_a_time, false);
  await f.store.saveProject({ checks_one_at_a_time: true }, 'trial');
  const second = await f.store.createTask('trial', { title: 'Second answer', request: 'Fix answer.js' });
  await f.store.updateTask(second.id, task => ({ ...task, state: 'queued', plan_version: PLAN_VERSION, size: 'small', plan: 'Fix the answer.' }));
  await f.start();
  try {
    await until(async () => {
      if (!existsSync(marker)) return false;
      const events = [...await f.store.readEvents(f.task.id), ...await f.store.readEvents(second.id)];
      return events.some(e => e.text.startsWith('Waiting its turn: a check for ') && e.text.endsWith('is running, 0 ahead'));
    });
  } finally { await writeFile(finish, ''); }
  await f.state('ready');
  await until(async () => (await f.store.getTask(second.id)).state === 'ready');
  const events = [...await f.store.readEvents(f.task.id), ...await f.store.readEvents(second.id)];
  assert.ok(!events.some(e => e.type === 'check-failed'));
});
