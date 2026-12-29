import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { writeFile, readFile, mkdir, realpath, unlink, readdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Gate, Task } from '../src/core/types.ts';
import { parseDecision } from '../src/core/decision.ts';
import { stuckReason } from '../src/core/stuck-reasons.ts';
import { transition } from '../src/core/transitions.ts';
import { PLAN_VERSION } from '../src/worker/managed-paths.ts';
import { namedFailures } from '../src/worker/busy-port.ts';
import { observeCheck, readMachine, setMachineReader } from '../src/worker/machine.ts';
import { isolationFiles, learnedIsolation } from '../src/core/test-isolation.ts';
import { useLearnedRules } from '../src/worker/learned-rules.ts';
import { confirmNodeFailures } from '../src/worker/test-isolation.ts';
import { recordTestUpdates } from '../src/worker/test-updates.ts';
import { runningChecks } from '../src/worker/build-queue.ts';
import { NightlySuite } from '../src/worker/suite-check.ts';
import { liveScheduler } from '../src/worker/scheduler-admission.ts';
import { fixture, until, retryModels } from './worker-fixture.ts';

for (const scenario of ['add-skip justify-skip', 'add-skip unchanged-fix', 'manual justify-skip', 'manual uncommitted justify-skip', 'fix-round fix-skip justify-skip', 'fix-round fix-skip justify-skip omit-reason']) {
  test('scenario: a skipped test blocks review: ' + scenario, async t => {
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
    const task = await f.state('decision');
    const key = task.test_weakening.find((f: { kind: string }) => f.kind === 'Test skipped or restricted').key;
    const choices: NonNullable<Task['decision']>['choices'] = task.decision.choices;
    assert.ok(choices.some(choice => choice.label.startsWith('Waive this finding: ' + key) && choice.waive?.length));
    const review = (await f.store.readReviews(task.id)).at(-1)!;
    if (scenario.includes('unchanged-fix')) assert.equal((await f.store.readRuns(task.id)).filter(r => r.step === 'review').length, 1);
    assert.equal(review.gate, 'review');
    assert.equal(review.result, 'failed');
    assert.ok(review.findings.some(f => f.text.startsWith(key + ' Test skipped or restricted:')));
    if (scenario.includes('justify-skip')) assert.ok(review.notes.some(note => note.startsWith(key + ' justified:')));
    const events = await f.store.readEvents(task.id);
    assert.deepEqual(events.filter(e => e.type === 'test-weakening').map(e => e.data),
      [{ keys: [key], round: fix ? { kind: 'check', gate: 'check-0' } : null, source: fix ? 'fix' : manual ? 'manual' : 'code' }]);
    if (manual && !uncommitted) assert.ok(events.some(e => e.type === 'retry-checks'));
  });
}

test('scenario: a malformed fix decision with only scan findings reaches a waive card', async t => {
  const f = await fixture(t, 'add-skip malformed-fix-decision', true);
  await f.start();
  const task = await f.state('decision');
  const skip = task.test_weakening.find((f: { kind: string }) => f.kind === 'Test skipped or restricted');
  assert.ok(skip.blocking);
  assert.doesNotThrow(() => parseDecision(task.decision));
  const choices: NonNullable<Task['decision']>['choices'] = task.decision.choices;
  assert.ok(choices.some(choice => choice.label.startsWith('Waive this finding: ' + skip.key) && choice.waive?.length));
  assert.ok(choices.some(choice => choice.label === 'Try again with a different approach'));
  const review = (await f.store.readReviews(task.id)).at(-1)!;
  assert.equal(review.result, 'failed');
  assert.ok(review.findings.some(f => f.text.startsWith(skip.key + ' Test skipped or restricted:')));
});

for (const mixed of [false, true]) test('scenario: ' + (mixed
  ? 'test removals mixed with a skip finding get a second fix'
  : 'remaining test removals ask for a decision after one changed fix'), async t => {
  const f = await fixture(t, 'remove-test-cases' + (mixed ? ' add-skip' : ''), true);
  for (const n of [1, 2, 3]) await writeFile(join(f.repo, `remove-${n}.test.js`),
    `import test from 'node:test';\ntest('case ${n}', () => {});\n`);
  f.git('add', '.');
  f.git('commit', '-qm', 'Add three test cases');
  await f.start();
  const task: Task = await f.state(mixed ? 'ready' : 'decision');
  assert.equal(task.gates?.find(g => g.key === 'review')?.rounds, mixed ? 2 : 1);
  const reviews = (await f.store.readReviews(task.id)).filter(r => r.gate === 'review');
  assert.deepEqual(reviews.map(r => r.findings.length), mixed ? [4, 3, 0] : [3, 2]);
  if (!mixed) {
    const findings = reviews.at(-1)!.classified!.blocking;
    assert.ok(findings.every(item => / Test removed: /.test(item.text)));
    assert.deepEqual(task.decision?.choices.flatMap(choice => choice.waive ?? []), findings.map(item => item.id));
    assert.equal(task.review_scope, undefined);
  }
});

test('scenario: removed tests reach a waiver after the reviewer accepts an unchanged fix explanation', async t => {
  const f = await fixture(t, 'remove-test-cases unchanged-fix accept-fixer-explanation', true);
  for (const n of [1, 2, 3]) await writeFile(join(f.repo, `remove-${n}.test.js`),
    `import test from 'node:test';\ntest('case ${n}', () => {});\n`);
  f.git('add', '.');
  f.git('commit', '-qm', 'Add tests for review');
  await f.start();
  const task: Task = await f.state('decision');
  const reviews = (await f.store.readReviews(task.id)).filter(r => r.gate === 'review');
  assert.deepEqual(reviews.map(r => r.findings.length), [4, 3]);
  assert.equal(reviews[0].commit, reviews[1].commit);
  assert.match(task.decision?.headline ?? '', /test removals after a fix attempt/);
  assert.equal(task.decision?.choices.flatMap(choice => choice.waive ?? []).length, 3);
});

for (const [mode, name] of [
  ['none', 'a review waiver reuses the saved result and runs the remaining review gates'],
  ['choice', 'a review waiver with an instruction runs the coder'],
  ['decision', 'a review waiver runs the coder for work added in chat while deciding'],
  ['pending', 'a review waiver runs the coder for unanswered chat sent during the decision'],
  ['queued', 'a review waiver runs the coder for a chat note added while queued'],
]) test('scenario: ' + name, async t => {
  const instruction = 'Add an owner-requested comment.';
  const f = await fixture(t, 'add-skip unchanged-fix', true);
  await f.store.updateTask(f.task.id, task => ({ ...task, requested_gates: ['review', 'security'] }));
  const worker = await f.start();
  const stopped: Task = await f.state('decision');
  const waiver = stopped.decision?.choices.find(choice => choice.waive);
  assert.ok(waiver);
  const codeRuns = async () => (await f.store.readRuns(stopped.id)).filter(run => run.step === 'code').length;
  const before = await codeRuns();
  await worker.stop();
  if (mode === 'decision') await f.store.amendTask(stopped.id, instruction);
  if (mode === 'pending') {
    const { message } = await f.store.sendChat('task', stopped.id, instruction);
    assert.equal(message.state, 'sent');
  }
  assert.ok((await f.store.transition(stopped.id, 'choose', waiver.label + ' — ' + waiver.effect +
    (mode === 'choice' ? '\n' + instruction : ''), undefined, mode === 'choice' ? { waive: waiver.waive } : {})).ok);
  if (mode === 'pending') assert.ok((await f.store.getTask(stopped.id)).worker?.result);
  if (mode === 'queued') await f.store.sendChat('task', stopped.id, instruction);
  await f.start();
  const task: Task = await f.state('ready');
  assert.equal(await codeRuns(), before + Number(mode !== 'none'));
  for (const gate of ['review', 'security']) assert.equal(task.gates?.find(g => g.key === gate)?.status, 'passed');
  if (mode !== 'none') {
    assert.ok(task.worktree);
    assert.match(await readFile(join(task.worktree, 'answer.js'), 'utf8'), /Owner-requested comment/);
  }
});

for (const remark of [false, true]) test('scenario: ' + (remark ? 'a reviewer finding on a test file becomes a note' : 'an edited test without a reason or verdict is a note'), async t => {
  const f = await fixture(t, 'fix-round edit-test-in-fix' + (remark ? ' test-file-remark' : ''), true);
  await f.store.updateTask(f.task.id, task => ({ ...task, requested_gates: ['review'] }));
  await f.start();
  const task = await f.state('ready');
  const review = (await f.store.readReviews(task.id)).findLast(record => record.gate === 'review')!;
  assert.equal(review.result, 'passed');
  assert.ok(review.notes.includes('Test updated: answer in answer.test.js — no reason given'));
  const runs = await f.store.readRuns(task.id);
  const fix = runs.find(run => run.fix_gate === 'check-0');
  assert.ok(fix);
  assert.equal(runs.filter(run => run.step === 'review' && run.run > fix.run).length, 1);
  if (remark) assert.ok(review.notes.some(n => n.startsWith('About a test file: Add another example.')));
});

test('scenario: a security finding on a test file blocks landing', async t => {
  const f = await fixture(t, 'edit-existing-test test-file-remark unchanged-fix', true);
  await f.store.updateTask(f.task.id, task => ({ ...task, requested_gates: ['security'] }));
  await f.start();
  const security = await until(async () => (await f.store.readReviews(f.task.id)).find(r => r.gate === 'security'));
  assert.equal(security.result, 'failed');
  assert.equal(security.findings[0]?.text, 'Add another example.');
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

test('scenario: a renamed test is recorded once under its new title', async t => {
  const f = await fixture(t, 'fix-round fix-rename-test', true);
  await f.store.updateTask(f.task.id, task => ({ ...task, requested_gates: ['review'], plan: 'Fix the answer and state the expected answer in the test title.' }));
  await f.start();
  const task = await f.state('ready');
  assert.deepEqual(task.test_updates, [
    { key: 'U1', file: 'answer.test.js', test: 'answer is 42', reason: 'The title states the expected answer.' },
  ]);
  const review = (await f.store.readReviews(task.id)).at(-1)!;
  assert.equal(review.result, 'passed');
  assert.ok(review.notes.some(note => note.startsWith('Test updated: answer is 42 in answer.test.js')));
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

test('scenario: review starts after a project check that needs a withheld shared file', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const file = '.fake-shared-input'; // The fixture repo already ignores .fake-*.
  await writeFile(join(f.repo, file), 'owner input');
  await f.store.writeProject({ ...await f.store.getProject('trial'), share: [file], share_agents: { [file]: false }, checks: [`test -f ${file}`] });
  await f.store.updateTask(f.task.id, task => ({ ...task, requested_gates: ['review'] }));
  await f.start();
  const task = await f.state('ready');
  const events = await f.store.readEvents(task.id);
  const check = events.findIndex(e => e.type === 'check-passed' && e.data.gate === 'check-0');
  const deferred = events.findIndex(e => e.type === 'activity' && e.text === 'The review starts after the checks finish');
  assert.ok(deferred >= 0 && deferred < check, 'The review wait must be recorded before the project check passes');
  const review = events.findIndex(e => e.type === 'gate-started' && e.data.gate === 'review');
  assert.ok(check >= 0 && review > check, 'The project check must pass before review starts');
  assert.equal(task.gates!.find((g: Gate) => g.key === 'check-0')?.status, 'passed');
});

test('scenario: a withheld shared file is present in the task and baseline checks', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const file = '.fake-shared-input';
  const record = join(f.root, 'shared-input-checks');
  await writeFile(join(f.repo, file), 'owner input');
  const command = `if test -f ${file}; then state=present; else state=missing; fi; printf '%s %s\\n' "$(pwd -P)" "$state" >> '${record}'; echo 'FAIL existing problem'; exit 1`;
  await f.store.writeProject({ ...await f.store.getProject('trial'), share: [file], share_agents: { [file]: false }, checks: [command] });
  await f.start();
  const task = await f.state('ready');
  const rows = (await readFile(record, 'utf8')).trim().split('\n');
  assert.equal(rows.length, 2);
  assert.equal(rows[0], `${await realpath(task.worktree!)} present`);
  assert.match(rows[1], /\/_temporary-baseline-[^/]+ present$/);
});

test('scenario: strict type checks fail even when the original revision has the same error', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const types = "echo 'answer.js(1,1): error TS1001: Existing error'; exit 1";
  await f.store.writeProject({ ...await f.store.getProject('trial'), gates: { types, types_strict: true } });
  await f.start();
  const task = await f.state('stuck');
  const gate = task.gates!.find((g: Gate) => g.key === 'types')!;
  assert.equal(gate.status, 'failed');
  assert.match(gate.detail, /TS1001/);
  const fix = (await f.store.readRuns(task.id)).find(run => run.fix_gate === 'types');
  assert.ok(fix, 'Expected a Type check fix round');
  const { prompt } = await f.store.readRunFiles(task.id, fix.run);
  assert.match(prompt, /Account for every confirmed TypeScript diagnostic at its reported location\. Inspect related uses of the same value or fixture, and read the full check log if a diagnostic message is clipped\./);
});

for (const regression of [false, true]) test(`command gates compare findings with installed baseline dependencies (${regression ? 'new error' : 'same errors'})`, async t => {
  const f = await fixture(t, 'Fix answer.js', true, 'test -f .fake-shared-input || exit 1; mkdir -p node_modules .fake-cache; echo installed > node_modules/marker; echo prepared > .fake-cache/marker');
  await writeFile(join(f.repo, '.gitignore'), 'node_modules/\n.fake-*\n');
  await writeFile(join(f.repo, '.fake-shared-input'), 'owner input');
  await writeFile(join(f.repo, 'check.js'), `
import { readFileSync } from 'node:fs';
import { answer } from './answer.js';
if (readFileSync('.fake-shared-input', 'utf8') !== 'owner input') throw Error('Shared input missing');
if (readFileSync('node_modules/marker', 'utf8').trim() !== 'installed' || readFileSync('.fake-cache/marker', 'utf8').trim() !== 'prepared') throw Error('Dependencies missing');
const line = answer ? 99 : 12;
for (const code of [1001, 1002, ...(${regression} && answer ? [1003] : [])]) console.log('\\x1b[31m' + process.cwd() + '/answer.js(' + line + ',2): error TS' + code + ': Problem ' + code + '\\x1b[0m');
console.log(' '.repeat(70000));
console.log('Found ' + (${regression} && answer ? 3 : 2) + ' errors.');
process.exit(1);
`);
  f.git('add', '.'); f.git('commit', '-qm', 'Checks fixture');
  const command = `${process.execPath} check.js`;
  await f.store.writeProject({ ...await f.store.getProject('trial'), share: ['.fake-shared-input'], checks: [command], gates: { types: command } });
  await f.start(); const task = await f.state(regression ? 'stuck' : 'ready');
  // Verify runs both gates (same command) side by side; whichever fails first stops the other, and each gate has its own two fix rounds.
  const gate = task.gates!.find((g: Gate) => regression ? g.status === 'failed' : g.key === 'types')!;
  assert.equal(gate.status, regression ? 'failed' : 'passed');
  assert.match(gate.detail, regression ? /^1 new problem: .*TS1003/ : /^No new problems \(2 were already there before this change\)\.$/);
  const runs = await f.store.readRuns(f.task.id);
  const rounds = (list: typeof runs, key: string) => list.filter(run => run.fix_gate === key).map(run => run.fix_round);
  const other = gate.key === 'types' ? 'check-0' : 'types', upToTwo = /^\[(1(,2)?)?\]$/;
  // One coding run, then only fix rounds: exactly two for the failed gate, at most two for the other gate.
  assert.equal(runs[0].fix_gate, undefined);
  assert.equal(gate.rounds, regression ? 2 : 0);
  assert.deepEqual(rounds(runs, gate.key), regression ? [1, 2] : []);
  assert.match(JSON.stringify(rounds(runs, other)), regression ? upToTwo : /^\[\]$/);
  assert.equal(runs.length, 1 + rounds(runs, gate.key).length + rounds(runs, other).length);
  if (!regression) assert.equal(task.gates!.find((g: Gate) => g.key === 'check-0')!.detail, gate.detail);
  const results = (await f.store.readEvents(task.id)).filter(e => (regression ? ['types', 'check-0'] : ['types']).includes(e.data.gate as string) && ['check-passed', 'check-failed', 'gate-finished'].includes(e.type));
  assert.equal(results.length, runs.length);
  assert.ok(results.every(e => e.text.includes(gate.detail) && !e.text.includes(f.root)));
  assert.equal(f.git('worktree', 'list', '--porcelain').match(/worktree /g)?.length, 2);
  if (regression) {
    const fix = (await f.store.readRuns(task.id)).find(run => run.fix_gate);
    assert.ok(fix, 'Expected a fix round for the failed gate');
    const prompt = (await f.store.readRunFiles(task.id, fix.run)).prompt;
    assert.match(prompt, /\(a\) Expected changes[\s\S]*\(b\) Possible bugs[\s\S]*TS1003[\s\S]*\(c\) Unrelated[\s\S]*TS1001[\s\S]*TS1002/);
    assert.match(task.needs_you_reason, /Some failures here also fail without this change or passed when re-run; Try again re-runs the checks\./);
    await f.store.transition(task.id, 'retry');
    await f.state('stuck');
    const retried = await f.store.readRuns(task.id);
    // Try again gives the gate that used its two fix rounds no third one.
    assert.deepEqual(rounds(retried, gate.key), [1, 2]);
    assert.match(JSON.stringify(rounds(retried, other)), upToTwo);
    assert.equal(retried.length, 3 + rounds(retried, other).length);
    await f.store.writeProject({ ...await f.store.getProject('trial'), checks: ['exit 0'], gates: { types: 'exit 0' } });
    await f.store.transition(task.id, 'retry');
    await f.state('ready');
    assert.equal((await f.store.readRuns(task.id)).length, retried.length);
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

test('scenario: a cd client baseline check can use installed sibling package dependencies', async t => {
  const f = await fixture(t, 'Fix answer.js', true, 'mkdir -p client/node_modules/.bin server/node_modules/dep && cp client/tool client/node_modules/.bin/tool && echo sibling-dependency-installed > server/node_modules/dep/marker');
  await writeFile(join(f.repo, '.gitignore'), '.fake-*\nnode_modules/\n');
  for (const folder of ['client', 'server']) {
    await mkdir(join(f.repo, folder));
    await writeFile(join(f.repo, folder, 'package.json'), '{}\n');
    await writeFile(join(f.repo, folder, 'package-lock.json'), '{}\n');
  }
  await writeFile(join(f.repo, 'client/tool'), `#!/bin/sh
cat ../server/node_modules/dep/marker || { echo 'Cannot find server dependency'; exit 1; }
echo 'FAIL existing client test'
exit 1
`, { mode: 0o755 });
  f.git('add', '.'); f.git('commit', '-qm', 'Add client check with a server dependency');
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: ['cd client && ./node_modules/.bin/tool'] });
  await f.start();
  const ready = await f.state('ready'), gate = ready.gates.find((g: Gate) => g.key === 'check-0');
  const runs = join(dirname(await f.store.taskFile(ready.id)), 'runs');
  const baseline = await readFile(join(runs, gate.log.replace('.log', '-base.log')), 'utf8');
  assert.match(baseline, /sibling-dependency-installed/);
  assert.doesNotMatch(baseline, /Cannot find/);
  assert.match(gate.detail, /No new problems \(1 were already there/);
});

for (const regression of [true, false]) test(regression
  ? 'scenario: a base that cannot reach its API server stops as a setup problem only when new failures remain'
  : 'scenario: Playwright failures shared with the base are not new problems', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const remote = join(f.root, 'remote.git'), toggle = join(f.root, 'regression');
  const logs = await Promise.all(['', '-base', '-rerun'].map(suffix =>
    readFile(new URL(`./fixtures/db-0024-check${suffix}.log`, import.meta.url), 'utf8')));
  const [task, base, rerun] = logs;
  const title = '/settings renders without scroll traps';
  const entry = `    [desktop] › tests/admin-layout.spec.js:117:5 › admin workspace responsive layout › ${title}\n`;
  const withRegression = (log: string) => log.replace(/^  (\d+) failed$/m, (_, count) => `  ${Number(count) + 1} failed\n${entry.trimEnd()}`);
  assert.match(base, /✓\s+\d+ \[desktop\].*\/settings renders without scroll traps/);
  await writeFile(join(f.repo, 'check.js'), `
    import { existsSync, readFileSync } from 'node:fs';
    const base = readFileSync('answer.js', 'utf8').includes('answer = 0');
    process.stdout.write(base ? ${JSON.stringify(base)} : existsSync(${JSON.stringify(toggle)})
      ? ${JSON.stringify(withRegression(rerun))} : ${JSON.stringify(task)});
    process.exitCode = 1;
  `);
  f.git('add', 'check.js'); f.git('commit', '-qm', 'Add Playwright output fixture');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: [`${process.execPath} check.js`] });
  const environment = "This check cannot pass on the base either: the suite could not reach http://localhost:3001 (49 tests). The project's check needs its API server started.";
  const gate = (task: Task) => task.gates!.find(g => g.key === 'check-0')!;
  const checkStop = (task: Task) => {
    assert.equal(task.needs_you_reason, environment);
    assert.equal(stuckReason(task.needs_you_reason).key, 'check-setup');
    assert.equal(gate(task).status, 'failed');
    assert.ok(gate(task).detail.includes('1 more failed only with this change: FAIL [desktop]'));
    assert.ok(gate(task).detail.includes(title));
    assert.equal(task.landing?.failed_check, undefined);
  };
  if (regression) await writeFile(toggle, '');
  await f.start();
  if (regression) {
    const stopped = await f.state('stuck');
    checkStop(stopped);
    await unlink(toggle);
    assert.ok((await f.store.transition(stopped.id, 'retry')).ok);
    assert.ok((await f.store.getTask(stopped.id)).worker?.result);
  }
  const ready = await f.state('ready');
  assert.equal(gate(ready).status, 'passed');
  assert.match(gate(ready).detail, /^No new problems \(48 were already there/);
  assert.ok(gate(ready).detail.includes(environment));

  if (regression) await writeFile(toggle, '');
  await writeFile(join(f.repo, 'upstream.txt'), 'The base moved.\n');
  f.git('add', 'upstream.txt'); f.git('commit', '-qm', 'Advance main'); f.git('push', '-q');
  assert.ok((await f.store.transition(ready.id, 'accept')).ok);
  const landed = await f.state(regression ? 'stuck' : 'done');
  if (regression) checkStop(landed);
  else {
    assert.equal(gate(landed).status, 'passed');
    assert.match(gate(landed).detail, /^No new problems \(48 were already there/);
    assert.ok(gate(landed).detail.includes(environment));
  }
  const events = await f.store.readEvents(ready.id);
  assert.ok(events.some(e => e.type === 'gate-started' && e.data.gate === 'check-0' && e.text.endsWith('at landing.')));
  assert.ok(!(await f.store.readRuns(ready.id)).some(run => run.fix_gate));
});

test('native check diagnostics retain relative paths when run in the build copy', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  await writeFile(join(f.repo, 'check.js'), `console.log(process.cwd() + '/ios/Foo.m:12: error: broken native input'); process.exit(1);\n`);
  f.git('add', '.'); f.git('commit', '-qm', 'Native check fixture');
  const command = `${process.execPath} check.js`;
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: [command], try: [{ name: 'phone', full: command }] });
  await f.start();
  const task = await f.state('stuck');
  const gate = task.gates!.find((g: Gate) => g.key === 'check-0')!;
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

test('two calm confirmations record a learned file without announcing isolation during the trial', async t => {
  const { store, task } = await fixture(t);
  const reports: unknown[] = [];
  useLearnedRules(store, { async inEffect() { return false; }, async report(id, sample) { reports.push({ id, ...sample }); } });
  const files = ['example.test.js', 'other.test.js'];
  const tests = { command: 'node --test *.test.js', files, full: false, skipped: 0,
    node: { template: 'node --test {files}', alone: [], concurrency: 2 } };
  const output = "not ok 1 - example failure\n  ---\n  location: 'example.test.js:1:1'\n  ...\n";
  const confirm = () => confirmNodeFailures(store, 'trial', task.id, tests, output, '.', [], [], [], false,
    async () => ({ exit: 0, output: '', busy: false }));
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await confirm();
  assert.deepEqual(reports, []);
  now++;
  assert.deepEqual((await confirm()).learned, []);
  const project = await store.getProject('trial');
  assert.deepEqual(isolationFiles(project), [files[0]]);
  assert.deepEqual(isolationFiles(project, false), []);
  assert.deepEqual(reports, [{ id: 'learned-run-alone', firing: true, value: files[0],
    text: `Would run alone: ${files[0]}. It failed beside other tests in ${task.id} (example failure) and passed alone.` }]);
});

for (const mode of ['calm', 'busy flaky', 'busy persistent']) test(
  'scenario: related gate learns a parallel failure, then landing runs the complete suite when opted in: ' + mode, async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  if (mode === 'calm') useLearnedRules(f.store, { async inEffect() { return true; }, async report() {} });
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
  await f.store.writeSettings({ ...await f.store.readSettings(), test_files_at_once: 3 });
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

test('scenario: six failures on a busy Mac pass on one calm Tests retry without a fix round', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const output = await readFile(new URL('./fixtures/load-timeouts-6.log', import.meta.url), 'utf8');
  assert.equal(namedFailures(output, []).length, 6);
  const command = `if test -f '${f.root}/first-attempt'; then exit 0; fi
touch '${f.root}/first-attempt'
cat <<'FAILURES'
${output.trimEnd()}
FAILURES
exit 1`;
  const idle = { ...await readMachine(), pressure: 'normal' as const, cpuPercent: 0 };
  let attempts = 0, startingBusy = false;
  const activity = f.store.activity.bind(f.store);
  t.mock.method(f.store, 'activity', async (...args: Parameters<typeof activity>) => {
    await activity(...args);
    if (args[1] === 'Running the check.' && ++attempts === 1) startingBusy = true;
  });
  setMachineReader(fresh => {
    if (!fresh || !startingBusy) return idle;
    startingBusy = false;
    return { ...idle, cpuPercent: 95 };
  });
  t.after(() => setMachineReader(() => idle));
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: [], gates: { tests: command } });
  await f.start();
  const gate = (await f.state('ready')).gates!.find((g: Gate) => g.key === 'tests');
  assert.equal(attempts, 2);
  assert.equal(gate?.status, 'passed');
  assert.deepEqual(gate.load_related, { retried: true, passed: true });
  assert.ok(!(await f.store.readRuns(f.task.id)).some(run => run.fix_gate));
});

test('scenario: a landing test passes alone when the baseline cannot run', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const node = join(f.root, 'node'), attempts = join(f.root, 'test-commands'), marker = join(f.root, 'failed-once');
  await writeFile(node, `#!/bin/sh
printf '%s\\n' "$*" >> '${attempts}'
if grep -q 'answer = 0' answer.js; then
  echo 'Missing script: test'
  exit 1
fi
exec '${process.execPath}' "$@"
`, { mode: 0o700 });
  await writeFile(join(f.repo, 'sometimes.test.js'), `
import test from 'node:test';
import { existsSync, writeFileSync } from 'node:fs';
const marker = ${JSON.stringify(marker)};
test('passes on a quiet Mac', () => {
  if (!existsSync(marker)) { writeFileSync(marker, ''); throw Error('first attempt'); }
});
`);
  f.git('add', 'sometimes.test.js'); f.git('commit', '-qm', 'Add landing-only test');
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: [],
    gates: { tests: `${node} --test {files}`, tests_full: `${node} --test`, tests_full_at_landing: true } });
  await f.start();
  const ready = await f.state('ready');
  assert.equal(existsSync(marker), false);
  await writeFile(attempts, '');
  assert.ok((await f.store.transition(ready.id, 'accept')).ok);
  const done = await f.state('done');
  const commands = (await readFile(attempts, 'utf8')).trim().split('\n');
  assert.equal(commands.length, 3);
  assert.match(commands[0], /^--test --test-reporter=tap --test-concurrency=\d+$/);
  assert.match(commands[1], / sometimes\.test\.js$/);
  assert.equal(commands[2], '--test --test-reporter=tap --test-concurrency=1 sometimes.test.js');
  const events = await f.store.readEvents(done.id);
  assert.equal(events.find(event => event.type === 'tests-passed-alone')?.text,
    '1 tests failed under load and passed alone: passes on a quiet Mac');
  assert.ok(!(await f.store.readRuns(done.id)).some(run => run.fix_gate));
  const [entry] = (await f.store.getProject('trial')).load_flaky!;
  assert.deepEqual({ test: entry.test, count: entry.count, task: entry.task }, { test: 'passes on a quiet Mac', count: 1, task: done.id });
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
      await until(async () => (await f.store.readEvents(ready.id)).some(e => e.type === 'activity' && e.text === `Waiting for ${blocker.id}'s tests to finish`), 10000);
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
  if (moved) assert.match(done.gates.find((gate: Gate) => gate.key === 'tests').landing_tests, /Ran 2 of 3 test files/);
});

test('a passed test named after a failure does not make a real failure look like a check that could not run', async () => {
  const { cannotRun } = await import('../src/worker/index.ts');
  assert.equal(cannotRun('✔ Leftover build detection stops the group (3ms)\nok 4 - command not found is diagnosed\n✖ adds numbers (1ms)\n  AssertionError: 1 !== 2'), false);
  assert.equal(cannotRun('✔ adds numbers (1ms)\nsh: jest: command not found'), true);
});

test('test runner output takes precedence over setup errors printed by tests', async () => {
  const { cannotRun, failureHeadline, problemLines } = await import('../src/worker/checks.ts');
  const jest = '\x1b[31mFAIL\x1b[0m a.test.tsx\n  ✕ test\n  ● Console\n    Error: database is locked\n    Failed to read durable configuration\n  ● suite › test\n\n    TypeError: missing export\nTests: 3 failed, 457 passed';
  const tap = 'not ok 1 - broken test\n  ---\n  error: |-\n    An assertion failed\n  ...\n# tests 1';
  assert.equal(cannotRun(jest), false);
  assert.equal(cannotRun('PASS a.test.tsx\nError: database is locked\nTest Suites: 1 failed, 1 passed'), false);
  assert.equal(cannotRun('# tests 4\n# fail 0\nError: database is locked'), false);
  assert.equal(cannotRun('ok 1 - test\nError: database is locked'), false);
  for (const output of ['sh: jest: command not found', 'Validation Error: missing preset', 'Error: database is locked',
    '● Validation Error:\n\n  Preset x not found.', '● Multiple configurations found:\n\n  Select a config file.']) {
    assert.equal(cannotRun(output), true, output);
  }
  assert.deepEqual(problemLines(jest, []), ['FAIL a.test.tsx', 'FAIL a.test.tsx › suite › test']);
  assert.equal(failureHeadline(jest), 'suite › test: TypeError: missing export');
  assert.equal(failureHeadline(tap), 'broken test: An assertion failed');
  assert.equal(failureHeadline('FAIL a.test.tsx'), 'FAIL a.test.tsx');
  assert.equal(failureHeadline('● one\nError one\n● two\nError two\n● three\nError three\n● four\nError four'),
    'one: Error one; two: Error two; three: Error three; and 1 more');
});

test('a test runner that cannot start stops without fixes and permits retry or accept-anyway', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const command = `echo 'Validation Error: missing preset'; exit 1`;
  const project = await f.store.writeProject({ ...await f.store.getProject('trial'), checks: [], gates: { tests: command } });
  const worker = await f.start(); const stuck = await f.state('stuck');
  assert.equal(stuck.needs_you_reason, "The check itself couldn't run: Validation Error: missing preset.");
  const gate = stuck.gates!.find((g: Gate) => g.key === 'tests')!;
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
  const failed = stuck.gates!.find((g: Gate) => g.status === 'failed')!; assert.equal(failed.rounds, 2);
  assert.match(await readFile(join(dirname(await f.store.taskFile(stuck.id)), 'runs', failed.log!), 'utf8'), /./);
  const accepted = await f.store.transition(stuck.id, 'accept-anyway', undefined, undefined, { build: '105' });
  assert.ok(accepted.ok); if (accepted.ok) assert.equal(accepted.task.state, 'landing');
  const done = await f.state('done'); assert.equal(done.gates!.find((g: Gate) => g.key === failed.key)!.status, 'overridden');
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
  assert.match(ready.gates!.find((g: Gate) => g.key === 'check-0')!.detail, /flaky/);
  const pressure = (await f.store.readEvents(f.task.id)).filter(event => event.type === 'load-related-check');
  assert.equal(pressure.length, 1);
  assert.match(pressure[0].text, /original revision/);
  assert.deepEqual(pressure[0].data.load_related, { retried: true, passed: true });
  assert.equal((await f.store.readRuns(f.task.id)).length, 1);
});

test('scenario: a Playwright test was flaky on the base and fails every retry on the task', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const project = await f.store.getProject('trial');
  const existing = '[desktop] › tests/example.spec.js:1:1 › existing failure';
  const regression = '[desktop] › tests/example.spec.js:2:1 › newly persistent failure';
  const command = `if grep -q 'answer = 0' answer.js; then
  printf '  1 failed\\n    %s\\n  1 flaky\\n    %s\\n' '${existing}' '${regression}'
else
  printf '  2 failed\\n    %s\\n    %s\\n' '${existing}' '${regression}'
fi
exit 1`;
  await f.store.writeProject({ ...project, checks: [command] });
  await f.start();
  const stuck = await f.state('stuck');
  const gate = stuck.gates!.find((g: Gate) => g.key === 'check-0')!;
  assert.equal(gate.status, 'failed');
  assert.match(gate.detail, /1 new problem: FAIL .* › newly persistent failure/);
  const runs = join(dirname(await f.store.taskFile(stuck.id)), 'runs');
  const rerun = await readFile(join(runs, gate.log!.replace('.log', '-rerun.log')), 'utf8');
  assert.match(rerun, /2 failed[\s\S]*newly persistent failure/);
});

test('scenario: setup can pass another project’s running check while checks still take turns', async t => {
  const f = await fixture(t, 'Fix answer.js', true, 'touch .fake-prepared');
  liveScheduler(f.store, async () => ({ cores: 1.5, memory: 16 }));
  const { acquireBuildSlot } = await import('../src/worker/build-queue.ts');
  const release = await acquireBuildSlot('other-0001', AbortSignal.timeout(10000), undefined, {
    kind: 'task-check', project: 'other', label: 'a check for other-0001', shadow: { store: f.store, project: 'other', kind: 'test' },
  });
  try {
    await f.start();
    await until(async () => (await f.store.readEvents(f.task.id)).some(event =>
      event.text === 'Waiting for a free core (the Mac is busy)'), 15000);
    const task = await f.store.getTask(f.task.id);
    assert.equal(task.state, 'checking');
    assert.ok(existsSync(join(task.worktree!, '.fake-prepared')));
  } finally { await release(); }
  await f.state('ready');
});

test('scenario: checks waiting for the test lane leave task slots and time budgets free', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  liveScheduler(f.store, async () => ({ cores: 1.5, memory: 16 }));
  const { acquireBuildSlot } = await import('../src/worker/build-queue.ts');
  const release = await acquireBuildSlot('other-0001', AbortSignal.timeout(10000), undefined, {
    kind: 'task-check', project: 'other', label: 'a check for other-0001', shadow: { store: f.store, project: 'other', kind: 'test' },
  });
  const waiting = async (id: string) => (await f.store.readEvents(id)).some(event =>
    event.type === 'activity' && event.data.wait_kind === 'machine' && event.text === 'Waiting for a free core (the Mac is busy)');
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
    await until(() => waiting(ids[2]), 10000);
    for (const id of ids) assert.equal((await f.store.getTask(id)).state, 'checking');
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
  const previous = await readMachine();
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
  t.after(() => setMachineReader(() => previous));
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
    return existsSync(marker) && task.worker?.verify_processes?.length && task.worker;
  }, timeout);
  const before = running.spent_ms;
  const updateTask = f.store.updateTask.bind(f.store);
  let checkpointSpent: number | undefined;
  t.mock.method(f.store, 'updateTask', async (...args: Parameters<typeof updateTask>) => {
    const task = await updateTask(...args);
    if (task.worker?.verify_processes?.some(process => process.pid === running.verify_processes[0].pid)) checkpointSpent ??= task.worker.spent_ms;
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
  liveScheduler(f.store, async () => ({ cores: 16, memory: 64 }));
  const marker = join(f.root, 'check-marker');
  const finish = join(f.root, 'finish-check');
  const typesPassed = join(f.root, 'types-passed');
  await writeFile(join(f.repo, 'hold.test.js'), `
    import { existsSync, writeFileSync } from 'node:fs';
    import { setTimeout } from 'node:timers/promises';
    writeFileSync(${JSON.stringify(marker)}, '');
    while (!existsSync(${JSON.stringify(finish)})) await setTimeout(25);
  `);
  f.git('add', 'hold.test.js'); f.git('commit', '-qm', 'Add a controllable full suite');
  const project = await f.store.getProject('trial');
  await f.store.writeProject({ ...project, checks_one_at_a_time: true, checks: [], gates: {
    types: `echo {files} > '${typesPassed}'`,
    tests: 'node --test',
  } });
  await assert.rejects(f.store.saveProject({ checks_one_at_a_time: 'yes' }, 'trial'));
  await f.store.saveProject({ checks_one_at_a_time: false }, 'trial');
  assert.equal((await f.store.getProject('trial')).checks_one_at_a_time, false);
  await f.store.saveProject({ checks_one_at_a_time: true }, 'trial');
  const second = await f.store.createTask('trial', { title: 'Second answer', request: 'Fix answer.js', backlog: true });
  await f.start();
  try {
    await until(async () => existsSync(marker));
    await until(async () => existsSync(typesPassed));
    await unlink(typesPassed);
    await f.store.updateTask(second.id, task => ({ ...task, backlog: false, state: 'queued', plan_version: PLAN_VERSION, size: 'small', plan: 'Fix the answer.' }));
    await until(async () => {
      const events = await f.store.readEvents(second.id);
      // Gate outcomes are published together after the waiting suite finishes.
      return existsSync(typesPassed) &&
        events.some(e => e.text === `Waiting for a check for ${f.task.id} to release its shared resources.`);
    });
    assert.equal((await readFile(typesPassed, 'utf8')).trim(), 'answer.js');
    assert.equal((await f.store.getTask(f.task.id)).state, 'checking');
  } finally { await writeFile(finish, ''); }
  await f.state('ready');
  await until(async () => (await f.store.getTask(second.id)).state === 'ready');
  const secondEvents = await f.store.readEvents(second.id);
  assert.ok(secondEvents.some(e => e.type === 'check-passed' && e.data.gate === 'types'));
  const events = [...await f.store.readEvents(f.task.id), ...secondEvents];
  assert.ok(!events.some(e => e.type === 'check-failed'));
});

test('scenario: base check results are reused across tasks only for matching usable checks', async t => {
  const previous = await readMachine();
  let busy = false;
  // Change the cached load reading while keeping check execution itself idle.
  setMachineReader(fresh => ({ cores: 8, memory: 16 * 1024 ** 3, load: [0, 0, 0], cpuPercent: busy && !fresh ? 95 : 0 }));
  t.after(() => setMachineReader(() => previous));
  const f = await fixture(t, 'Fix answer.js', true);
  const marker = join(f.root, 'base-checks');
  await writeFile(marker, '');
  const [baseOutput, taskOutput] = await Promise.all(['-base', '-rerun'].map(suffix =>
    readFile(new URL(`./fixtures/db-0024-check${suffix}.log`, import.meta.url), 'utf8')));
  const regressionOutput = taskOutput.replace(/^  (\d+) failed$/m, (_, count) =>
    `  ${Number(count) + 1} failed\n    [desktop] › tests/cache.spec.js:1:1 › task-only failure`);
  await writeFile(join(f.repo, 'check.js'), `
import { appendFileSync, writeSync } from 'node:fs';
import { answer } from './answer.js';
const mode = process.argv[2];
if (!answer) appendFileSync(${JSON.stringify(marker)}, 'base\\n');
if (mode === 'environment') {
  process.stdout.write(answer ? ${JSON.stringify(regressionOutput)} : ${JSON.stringify(baseOutput)});
} else {
  if (!answer) console.log('ok 1 - applied-then-timeout evicts cached flags');
  writeSync(1, 'answer.js(1,1): error TS1001: Existing problem\\n');
  if (!answer && mode === 'suite-timeout') console.log('Error: Timed out waiting 10s for the test suite to run');
  if (!answer && mode === 'signal') process.kill(process.pid, 'SIGKILL');
}
process.exitCode = !answer && mode === 'command-timeout' ? 124 : 1;
`);
  f.git('add', '.'); f.git('commit', '-qm', 'Add failing check');
  const command = `${process.execPath} check.js`;
  // Earlier tasks stay Ready so later cases can compare against the same base.
  const project = { ...await f.store.getProject('trial'), gates: { landing_limit: 0 } };
  await f.store.writeProject({ ...project, checks: [command] });
  await f.start();
  await f.state('ready');

  async function next(check: string, state: 'ready' | 'stuck' = 'ready') {
    await f.store.writeProject({ ...project, checks: [check] });
    const task = await f.store.createTask('trial', { title: 'Another answer', request: 'Fix answer.js', backlog: true });
    await f.store.updateTask(task.id, task => ({ ...task, backlog: false, state: 'queued', plan_version: PLAN_VERSION, size: 'small', plan: 'Fix the answer.' }));
    const finished = await until(async () => {
      const current = await f.store.getTask(task.id);
      return current.state === state && current;
    });
    if (state === 'stuck') assert.equal(stuckReason(finished.needs_you_reason).key, 'check-setup');
    return finished.gates!.find((gate: Gate) => gate.key === 'check-0')!;
  }
  const count = async () => (await readFile(marker, 'utf8')).trim().split('\n').length;
  assert.equal(await count(), 1);
  busy = true;
  assert.equal((await next(command)).base_reused?.task, f.task.id);
  busy = false;
  assert.equal(await count(), 1);

  assert.equal((await next(command + ' changed')).base_reused, undefined);
  assert.equal(await count(), 2);

  f.git('commit', '--allow-empty', '-qm', 'Move the base');
  assert.equal((await next(command)).base_reused, undefined);
  assert.equal(await count(), 3);

  const cache = await f.store.path('cache', 'base-checks');
  const saved = (await readdir(cache)).sort();
  for (const mode of ['signal', 'suite-timeout', 'command-timeout']) {
    const before = await count();
    await next(command + ' ' + mode);
    assert.equal(await count(), before + 1, mode);
    assert.deepEqual((await readdir(cache)).sort(), saved, mode);
  }
  await next(command + ' environment', 'stuck');
  const before = await count();
  assert.equal((await next(command + ' environment', 'stuck')).base_reused, undefined);
  assert.ok(await count() > before);
  assert.deepEqual((await readdir(cache)).sort(), saved);
});

for (const weak of [false, true]) test('scenario: regression proof ' + (weak ? 'sends a passing base case back for a fix' : 'accepts a failing base case'), async t => {
  const f = await fixture(t, 'The wrong value is shown. proof-case' + (weak ? ' weak-proof' : ''), true);
  await f.store.saveProject({ checks: [], gates: { tests: 'node --test {files}' } }, 'trial');
  await f.start();
  const ready = await f.state('ready');
  assert.match(ready.result, /Proof: 1 new or changed test fails on the base and passes with the change/);
  assert.equal(ready.gates.find((g: Gate) => g.key === 'tests').rounds, Number(weak));
});

test('scenario: a test that hangs on the base proves the fix and frees the check slot', async t => {
  const f = await fixture(t, 'The wrong value is shown. proof-case hanging-proof', true);
  await f.store.saveProject({ checks: [], gates: { tests: 'node --test {files}' } }, 'trial');
  // Before 6 a.m. the nightly suite can take the freed slot as soon as the task reaches Ready.
  t.mock.method(NightlySuite.prototype, 'pump', () => undefined);
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => timeout(ms === 60_000 ? 1_500 : ms));
  await f.start();
  const ready = await f.state('ready', 20_000);
  assert.match(ready.check_steps[0], /^Proof: 1 new or changed test fails on the base and passes with the change\. 1 test did not finish on the base\.$/);
  assert.equal(ready.gates.find((g: Gate) => g.key === 'tests').rounds, 0);
  assert.equal(runningChecks(f.store.root).length, 0);
});

test('scenario: a bug fix with no changed test goes back to the agent for a reproducer', async t => {
  const f = await fixture(t, 'The wrong value is shown. missing-proof-case', true);
  await f.store.saveProject({ checks: [], gates: { tests: 'node --test {files}' } }, 'trial');
  await f.start();
  const ready = await f.state('ready');
  assert.equal(ready.gates.find((g: Gate) => g.key === 'tests').rounds, 1);
  assert.match(ready.check_steps[0], /^Proof: 1 new or changed test fails on the base and passes with the change/);
});

test('scenario: a changed test that fails with the change goes back to the agent', async t => {
  const f = await fixture(t, 'The wrong value is shown. proof-case failed-proof-replay', true);
  // The regular check misses the new test. The selected proof replay runs it.
  await writeFile(join(f.repo, 'playwright'), `#!/bin/sh
case " $* " in
  *" --grep "*) exec '${process.execPath}' --test --test-reporter=tap regression.test.js ;;
  *) exec '${process.execPath}' --test --test-reporter=tap answer.test.js ;;
esac
`, { mode: 0o755 });
  f.git('add', 'playwright'); f.git('commit', '-qm', 'Add fake browser check');
  await f.store.saveProject({ checks: [], gates: { tests: './playwright test {files}' } }, 'trial');
  await f.start();
  const ready = await f.state('ready');
  assert.equal(ready.gates.find((g: Gate) => g.key === 'tests').rounds, 1);
  assert.match(ready.check_steps[0], /^Proof: 1 new or changed test fails on the base and passes with the change/);
});

test('scenario: a test command that cannot select proof cases leaves a proof note and reaches Ready', async t => {
  const f = await fixture(t, 'The wrong value is shown. proof-case', true);
  await f.store.saveProject({ checks: [], gates: { tests: 'true && node --test {files}' } }, 'trial');
  await f.start();
  const ready = await f.state('ready');
  const proof = 'Proof: could not be established - Foreman cannot run selected cases with the configured test command.';
  assert.equal(ready.check_steps[0], proof);
  assert.ok(ready.result.includes('How to check it:\n1. ' + proof));
  assert.equal(ready.gates.find((g: Gate) => g.key === 'tests').rounds, 0);
});

test('scenario: a documentation correction skips regression proof', async t => {
  const f = await fixture(t, 'The guide is wrong. proof-docs', true);
  await f.store.saveProject({ checks: [], gates: { tests: 'node --test {files}' } }, 'trial');
  await f.start();
  assert.match((await f.state('ready')).result, /Proof: skipped. Only documentation/);
});

test('scenario: a regression test that throws while loading on the base leaves a proof note and reaches Ready', async t => {
  const f = await fixture(t, 'The wrong value is shown. proof-case proof-load-error', true);
  await f.store.saveProject({ checks: [], gates: { tests: 'node --test {files}' } }, 'trial');
  await f.start();
  const ready = await f.state('ready');
  const proof = 'Proof: could not be established - No changed test failure could be identified on the base.';
  assert.equal(ready.check_steps[0], proof);
  assert.ok(ready.result.includes('How to check it:\n1. ' + proof));
  assert.equal(ready.gates.find((g: Gate) => g.key === 'tests').rounds, 0);
});

test('scenario: Playwright failure with a shell diagnostic still proves the fix', async t => {
  const f = await fixture(t, 'The wrong value is shown. proof-case', true);
  await writeFile(join(f.repo, 'playwright'), `#!/bin/sh
test -f regression.test.js || exit 2
if grep -q 'answer = 42' answer.js; then
  echo '✓  1 regression.test.js:2:1 › reproduces the wrong value (12ms)'
else
  echo '✘  1 regression.test.js:2:1 › reproduces the wrong value (12ms)'
  echo 'sh: x: not found' >&2
  exit 1
fi
`, { mode: 0o755 });
  f.git('add', 'playwright'); f.git('commit', '-qm', 'Add fake browser check');
  await f.store.saveProject({ checks: [], gates: { tests: './playwright test {files}' } }, 'trial');
  await f.start();
  const ready = await f.state('ready');
  assert.equal(ready.check_steps[0], 'Proof: 1 new or changed test fails on the base and passes with the change.');
});

test('scenario: a task linked to a stuck check carries the original evidence', async t => {
  const f = await fixture(t);
  const runs = join(dirname(await f.store.taskFile(f.task.id)), 'runs', '1');
  await mkdir(runs, { recursive: true });
  await writeFile(join(runs, 'gate-tests-2.log'), 'not ok 1 - original failure\nExpected 42, got 0.');
  await f.store.updateTask(f.task.id, task => ({ ...task, gates: [{ key: 'tests', name: 'Tests', status: 'failed', why: '', rounds: 2, detail: 'One failure.', log: '1/gate-tests-2.log' }] }));
  assert.ok((await f.store.transition(f.task.id, 'stuck', 'Tests still fail.')).ok);
  const child = await f.store.createTask('trial', { title: 'Repair', request: 'Reproduce this.', links: [f.task.id] });
  const evidence = (await f.store.readAttachment(child.id, 'failure-' + f.task.id + '.txt')).toString();
  assert.match(evidence, /FAIL original failure/);
  assert.match(evidence, /Expected 42, got 0/);
});

test('scenario: proof requests a fixture, reports the unverified replay and reuses the same base comparison', async t => {
  const f = await fixture(t, 'The wrong value is shown. proof-case proof-evidence', true);
  await f.store.writeAttachment(f.task.id, { name: 'original.log', base64: Buffer.from('Expected 42, got 0').toString('base64') });
  await f.store.saveProject({ checks: [], gates: { tests: 'node --test {files}', landing_limit: 0 } }, 'trial');
  await f.start();
  const ready = await f.state('ready');
  assert.match(ready.result, /Agent replay \(unverified\): original\.log, the view stayed in place.*Proof: 1 new or changed test fails on the base/);
  const next = await f.store.createTask('trial', { title: 'Another answer', request: 'The wrong value is shown. proof-case', backlog: true });
  await f.store.updateTask(next.id, task => ({ ...task, backlog: false, state: 'queued', plan_version: PLAN_VERSION, size: 'small', plan: 'Fix the answer.' }));
  const finished = await until(async () => {
    const task = await f.store.getTask(next.id);
    return task.state === 'ready' && task;
  });
  const reuse = finished.gates.find((gate: Gate) => gate.key === 'tests').base_reused;
  assert.equal(reuse.task, f.task.id);
  assert.match(reuse.log, /-proof-base\.log$/);
});
