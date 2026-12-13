import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { transition } from '../src/core/transitions.ts';
import { PLAN_VERSION } from '../src/worker/managed-paths.ts';
import { fixture, until, retryModels } from './worker-fixture.ts';
import { providerWaitReason } from '../src/worker/provider-levels.ts';

test('stuck retry always executes in the same worktree with a fresh session', async t => {
  const f = await fixture(t, 'no-change', true); await f.start(); const stuck = await f.state('stuck');
  assert.match(stuck.needs_you_reason, /without changing anything/);
  assert.match(stuck.agent_note, /test\/x\.test\.ts/);
  assert.equal((await f.store.transition(stuck.id, 'accept-anyway')).ok, false);
  assert.equal(transition(stuck, 'accept').ok, true);
  f.git('commit', '--allow-empty', '-qm', 'New main');
  const upstream = f.git('commit-tree', 'main^{tree}', '-p', 'main', '-m', 'Upstream only');
  f.git('update-ref', 'refs/remotes/origin/main', upstream);
  await f.store.transition(f.task.id, 'retry', 'try now'); const ready = await f.state('ready');
  assert.equal(ready.base, f.git('rev-parse', 'main'));
  assert.ok((await f.store.readEvents(ready.id)).some(event => event.text === 'Started from the latest main.'));
  assert.equal(ready.worktree, stuck.worktree); assert.equal((await f.store.readRuns(f.task.id)).length, 2);
  assert.match((await f.store.readRunFiles(f.task.id, 2)).prompt, /try now/);
});

for (const scenario of ['preparation retry', 'requested changes retry', 'process-decision']) test(scenario + ' checks the committed work', async t => {
  const f = await fixture(t, scenario, true);
  const worktree = join(f.root, 'copy'), branch = 'task-copy', base = f.git('rev-parse', 'HEAD');
  f.git('worktree', 'add', '-qb', branch, worktree);
  await writeFile(join(worktree, 'answer.js'), scenario === 'requested changes retry' ? 'export const answer = 1;\n' : 'export const answer = 42;\n');
  f.git('-C', worktree, 'commit', '-qam', 'Implement the answer');
  await f.store.updateTask(f.task.id, task => ({ ...task, worktree, branch, base }));
  if (scenario === 'requested changes retry') {
    await f.store.updateTask(f.task.id, task => ({ ...task, state: 'ready' }));
    assert.ok((await f.store.transition(f.task.id, 'request-changes', 'Correct the answer.')).ok);
  }
  if (scenario !== 'process-decision') {
    await f.store.updateTask(f.task.id, task => ({ ...task, state: 'running' }));
    assert.ok((await f.store.transition(f.task.id, 'stuck', "Couldn't get the project ready: setup stopped.")).ok);
    assert.ok((await f.store.transition(f.task.id, 'retry')).ok);
  }
  await f.start();
  if (scenario === 'requested changes retry') {
    const plan = await f.state('plan-ready');
    assert.ok((await f.store.transition(plan.id, 'approve')).ok);
  }
  const ready = await f.state('ready'), events = await f.store.readEvents(ready.id);
  if (scenario === 'preparation retry') {
    assert.equal((await f.store.readRuns(ready.id)).length, 0);
    assert.deepEqual(ready.check_steps, ['Use Try it and check the requested behaviour.']);
    assert.ok(events.some(e => e.type === 'retry-checks'));
  } else if (scenario === 'requested changes retry') {
    assert.ok((await f.store.readRuns(ready.id)).some(run => run.step === 'code'));
    assert.ok(!events.some(e => e.type === 'retry-checks'));
  } else {
    assert.match(ready.result, /^The answer is already implemented\./);
    assert.ok(events.some(e => e.type === 'process-decision'));
    assert.ok(!events.some(e => e.data.to === 'decision'));
  }
});

test('stuck retry rechecks existing branch work with fresh gates when the coder makes no changes', async t => {
  const f = await fixture(t, 'Fix answer.js', true); await f.start(); await f.state('ready');
  await f.store.updateTask(f.task.id, task => ({ ...task, gates: task.gates!.map(gate => gate.key === 'tests' ? { ...gate, status: 'failed', rounds: 2 } : gate), worker: undefined }));
  assert.ok((await f.store.transition(f.task.id, 'stuck', 'Tests still fails after two fix attempts: x.')).ok);
  f.git('commit', '--allow-empty', '-qm', 'New main');
  const updatedBase = f.git('rev-parse', 'HEAD');
  await f.store.transition(f.task.id, 'retry'); const ready = await f.state('ready');
  assert.equal(ready.base, updatedBase);
  assert.ok(ready.gates!.every((gate: import('../src/core/types.ts').Gate) => gate.status === 'passed' || gate.status === 'skipped'));
  assert.equal(transition(ready, 'accept').ok, true);
  assert.ok((await f.store.readEvents(f.task.id)).some(event => event.text === 'Nothing new to change; checking the work already on the branch.'));
});

test('failed checks get one fix run and then pass', async t => {
  const f = await fixture(t, 'fix-round', true); await f.start(); const ready = await f.state('ready');
  assert.match(ready.result, /passed/); assert.equal((await f.store.readRuns(f.task.id)).length, 2);
  assert.match((await f.store.readRunFiles(f.task.id, 2)).prompt, /Failing checks/);
});

test('a time-budget retry extends only time and preserves the check checkpoint', async t => {
  const f = await fixture(t);
  const task = await f.store.updateTask(f.task.id, current => ({ ...current, state: 'checking',
    worker: { epoch: 'test', spent_ms: 1000, tokens: 27 },
  }));
  const retried = await f.store.transition(task.id, 'stuck', 'Ran out of its time budget.', { epoch: task.worker!.epoch });
  assert.ok(retried.ok);
  assert.equal(retried.task.state, 'checking');
  assert.deepEqual(retried.task.budget, { ...task.budget, minutes: task.budget.minutes + 45 });
  assert.deepEqual(retried.task.worker, task.worker);
});

test('scenario: a budget stop retries once and asks the owner on recurrence', async t => {
  const f = await fixture(t, 'hang token-budget', true);
  await f.store.updateTask(f.task.id, task => ({ ...task, budget: { minutes: 5, tokens: 50 } }));
  await f.start();
  const task = await f.state('stuck');
  assert.match(task.needs_you_reason, /Ran out of its token budget.*Earlier:.*Recommended: choose Give it more time/);
  assert.deepEqual(task.budget, { minutes: 5, tokens: 2000050 });
  const events = await f.store.readEvents(task.id);
  assert.equal(events.filter(event => event.type === 'hiccup-retried' && event.data.hiccup === 'token-budget').length, 1);
  assert.equal(events.filter(event => event.type === 'stuck').length, 1);
  const runs = await f.store.readRuns(task.id);
  assert.equal(runs.length, 2);
  assert.ok(runs.every(run => run.ended && run.process_started));
  await f.store.transition(task.id, 'more-budget', 'try now');
  await f.state('ready');
  assert.equal((await f.store.readRuns(task.id)).length, 3);
});

test('restart recovers running tasks with persisted worktree and records recovery', async t => {
  const f = await fixture(t, 'Fix answer.js', true); const worker = await f.start();
  const ready = await f.state('ready'); await worker.stop();
  await f.store.updateTask(f.task.id, task => ({ ...task, state: 'running', needs_you: false, needs_you_reason: '' }));
  await f.start(); const recovered = await f.state('ready'); assert.equal(recovered.worktree, ready.worktree);
  assert.ok((await f.store.readEvents(f.task.id)).some(e => e.text === 'Foreman restarted and picked this back up.'));
});

test('medium plans await approval; requested review runs on the review model', async t => {
  const f = await fixture(t, 'approval-needed review-needed'); await f.start(); await f.state('plan-ready');
  assert.equal((await f.store.readRuns(f.task.id)).length, 1);
  await f.store.transition(f.task.id, 'change-plan', 'Revise the approach');
  const repeated = await f.state('plan-ready');
  assert.match(repeated.circling_warning, /^Foreman is going in circles/);
  assert.equal((await f.store.transition(repeated.id, 'retry')).ok, false);
  assert.equal(transition(repeated, 'change-plan').ok, true);
  const settings = await f.store.readSettings();
  await f.store.writeSettings({ ...settings, model_rules: { execute: { agent: 'codex', model: '' }, review: { agent: 'codex', model: '' } } });
  await f.store.updateTask(f.task.id, task => ({ ...task, plan_stale: true, plan_version: PLAN_VERSION - 1, managed_write: 'OBSOLETE_WRITE_WARNING', result: 'CODER_SUMMARY_MUST_NOT_LEAK', owner_notes: 'PRIVATE_OWNER_NOTES', plan: '## Done when\nUntrusted earlier criterion.\n\n## Approach\nPRIVATE_APPROACH\n\n## Done when\nThe answer test passes.\n\n## Implementation notes\nPRIVATE_IMPLEMENTATION' }));
  await f.store.transition(f.task.id, 'approve'); const ready = await f.state('ready');
  const review = (await f.store.readRuns(f.task.id)).at(-1)!; assert.notEqual(review.agent, ready.agent);
  const prompt = (await f.store.readRunFiles(f.task.id, review.run)).prompt;
  assert.doesNotMatch(prompt, /OBSOLETE_WRITE_WARNING|Corrected the answer|CODER_SUMMARY_MUST_NOT_LEAK|PRIVATE_APPROACH|PRIVATE_IMPLEMENTATION|Untrusted earlier criterion|ES modules|Fix answer.js and run node --test/);
  assert.match(prompt, /Owner's later instructions[^\n]*:\nPRIVATE_OWNER_NOTES/);
  assert.match(prompt, /The answer test passes/); assert.match(prompt, /diff|Diff/);
  assert.deepEqual((await f.store.readRuns(f.task.id)).map(r => r.step), ['plan', 'plan', 'code', 'review']);
});

test('code at the Codex ceiling waits in the provider queue instead of using Claude', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  await retryModels(f.store);
  for (const type of ['stuck', 'retried', 'stuck', 'retried']) await f.store.appendEvent(f.task.id, {
    type, t: new Date().toISOString(), text: type === 'stuck' ? 'The agent finished without changing anything.' : 'Try again.',
    data: type === 'retried' ? { from: 'stuck', to: 'queued' } : {},
  });
  const worker = await f.start(true);
  const checked = Date.now(), reset = checked + 2000;
  await f.store.noteAllowance('codex', { percent: 90, checked, resets_at: reset, source: 'probe' });
  worker.resume();
  await until(async () => (await f.store.readEvents(f.task.id)).some(e => e.type === 'activity'
    && e.text.includes(`New Codex steps wait until it resets at ${new Date(reset).toLocaleString()}.`)), 10000);
  const waiting = await f.store.getTask(f.task.id);
  assert.equal(waiting.worker?.pause, undefined);
  assert.equal(waiting.needs_you, false);
  await f.state('ready');
  const code = (await f.store.readRuns(f.task.id)).find(r => r.step === 'code');
  assert.ok(code);
  assert.equal(code.agent, 'codex');
  assert.ok(code.process_started && Date.parse(code.process_started) >= reset);
  assert.equal(code.escalation?.rung, 1);
  assert.equal(code.effort_requested, 'medium');
  assert.equal(code.fallback, undefined);
});

test('two allowance ceilings hold the step in the provider queue without a pause', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const checked = Date.now(), claudeReset = checked + 600000, codexReset = checked + 1200000;
  await f.store.writeSettings({ ...await f.store.readSettings(), ceilings: { claude: 50 } });
  await f.store.noteAllowance('claude', { percent: 50, checked, resets_at: claudeReset, source: 'run' });
  await f.store.noteAllowance('codex', { percent: 95, checked, resets_at: codexReset, source: 'probe' });
  await f.start();
  await until(async () => (await f.store.readEvents(f.task.id)).some(e => e.type === 'activity'
    && e.text.includes(`New Codex steps wait until it resets at ${new Date(codexReset).toLocaleString()}.`)), 10000);
  const waiting = await f.store.getTask(f.task.id);
  assert.equal(waiting.worker?.pause, undefined);
  assert.equal(waiting.needs_you, false);
  assert.equal(waiting.worker?.spent_ms, 0);
  const runs = await f.store.readRuns(f.task.id);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].step, 'code');
  assert.equal(runs[0].agent, 'codex');
  assert.equal(runs[0].process_started, undefined);
  assert.equal(runs[0].ended, null);
});

test('subscription limit preserves state and resumes without owner action', async t => {
  const f = await fixture(t, 'pause-once', true); await f.start(); const ready = await f.state('ready');
  const events = await f.store.readEvents(f.task.id); assert.ok(events.some(e => e.text.startsWith(providerWaitReason('codex')))); assert.equal(ready.state, 'ready');
});

test('cancel terminates a live process before cleaning its branch and worktree', async t => {
  const f = await fixture(t, 'hang', true); await f.start();
  await until(async () => (await f.store.readRuns(f.task.id)).length);
  await f.store.transition(f.task.id, 'cancel');
  await until(async () => (await f.store.readRuns(f.task.id))[0]?.ended);
  const task = await f.store.getTask(f.task.id); assert.equal(task.state, 'cancelled');
  await until(async () => (await f.store.readEvents(task.id)).some(e => e.type === 'worktree-removed'));
  await assert.rejects(readdir(task.worktree!), /ENOENT/);
  assert.equal(f.git('branch', '--list', task.branch!), '');
});

test('live stop records the interrupted run; restarting a planning task uses a fresh session', async t => {
  const f = await fixture(t, 'hang', true); const worker = await f.start();
  await until(async () => (await f.store.readRunFiles(f.task.id, 1)).transcript.includes('hanging-session'));
  await worker.stop();
  await f.store.updateTask(f.task.id, task => ({ ...task, state: 'planning', request: 'Fix answer.js' }));
  await f.start(); await f.state('ready');
  const runs = await f.store.readRuns(f.task.id);
  assert.equal(runs.length, 3); assert.ok(runs[0].ended); assert.notEqual(runs[0].exit, 0);
  assert.equal((await f.store.readUsage()).length, 3);
});

test('a no-op request-changes cannot reuse the previous diff as evidence of new work', async t => {
  const f = await fixture(t, 'Fix answer.js', true); await f.start(); const ready = await f.state('ready');
  const previousHead = f.git('rev-parse', ready.branch);
  await writeFile(join(ready.worktree, 'answer.js'), 'export const answer = 43;\n');
  await f.store.transition(f.task.id, 'request-changes', 'no-op');
  const plan = await f.state('plan-ready');
  assert.ok((await f.store.transition(plan.id, 'approve')).ok);
  const stuck = await f.state('stuck');
  assert.equal(stuck.worktree, ready.worktree); assert.match(stuck.needs_you_reason, /without changing anything/);
  assert.equal(f.git('rev-parse', ready.branch), previousHead);
  assert.equal((await f.store.transition(stuck.id, 'accept')).ok, true);
});

test('a subscription pause in the check fix resumes the unfinished fix', { timeout: 120000 }, async t => {
  const f = await fixture(t, 'fix-round pause-fix', true); await f.start(); const ready = await f.state('ready');
  assert.match(ready.result, /passed/); assert.equal((await f.store.readRuns(f.task.id)).length, 3);
  assert.equal(ready.worker?.check_fix, true);
});

test('a subscription pause in the review fix resumes that fix before re-review', { timeout: 120000 }, async t => {
  const f = await fixture(t, 'review-needed blocking-review pause-fix'); await f.start(); const ready = await f.state('ready');
  assert.equal(ready.worker?.review_fix, true);
  assert.deepEqual((await f.store.readRuns(f.task.id)).map(r => r.step), ['plan', 'code', 'review', 'code', 'code', 'review']);
});

test('crash recovery reconstructs receipt usage/session from transcript exactly once', async t => {
  const f = await fixture(t, 'Fix answer.js', true); const worker = await f.start(); const ready = await f.state('ready'); await worker.stop();
  await f.store.writeRun(f.task.id, { run: 2, agent: 'codex', model: '', step: 'code', started: new Date().toISOString(), ended: null, exit: null, tokens: { input: 0, cached: 0, output: 0 }, session_id: '', commits: [], budget_epoch: ready.worker!.epoch }, { prompt: 'Interrupted run', transcript: '{"type":"thread.started","thread_id":"recovered-session"}\n{"type":"turn.completed","usage":{"input_tokens":222,"cached_input_tokens":50,"output_tokens":3}}\n' });
  await f.store.updateTask(f.task.id, task => ({ ...task, state: 'checking', needs_you: false }));
  const second = await f.start(); await f.state('ready'); await second.stop();
  assert.ok((await f.store.readEvents(f.task.id)).some(event =>
    event.data.wait_kind === 'restart' && event.text === 'Foreman just restarted; checks start in a moment'));
  const receipt = await f.store.readRunReceipt(f.task.id, 2);
  assert.equal(receipt.session_id, 'recovered-session'); assert.deepEqual(receipt.tokens, { input: 222, cached: 50, output: 3 });
  assert.equal((await f.store.readUsage()).length, 2);
  await f.start(); assert.equal((await f.store.readUsage()).length, 2);
});

test('restart waits for an unverifiable surviving process group instead of launching a second writer', { timeout: 120000 }, async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const old = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  t.after(() => { try { process.kill(-old.pid!, 'SIGKILL'); } catch {} });
  await f.store.writeRun(f.task.id, { run: 1, agent: 'codex', model: '', step: 'code', started: new Date().toISOString(), ended: null, exit: null, tokens: { input: 0, cached: 0, output: 0 }, session_id: '', commits: [], process_pid: old.pid }, { prompt: 'Old interrupted run', transcript: '' });
  await f.store.updateTask(f.task.id, task => ({ ...task, state: 'running' }));
  await f.start();
  await until(async () => (await f.store.readEvents(f.task.id)).some(e => e.type === 'recovery-waiting'));
  assert.equal((await f.store.readRuns(f.task.id)).length, 1);
  process.kill(-old.pid!, 'SIGTERM');
  await f.state('ready'); assert.equal((await f.store.readRuns(f.task.id)).length, 2);
});

test('a task uses an available reviewer when the configured provider fails an upgrade check', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  await f.store.updateTask(f.task.id, task => ({ ...task, requested_gates: ['review'] }));
  await f.store.pauseChat('claude', { kind: 'upgrade', until: 8640000000000000 });
  await f.start();
  const ready = await f.state('ready');
  assert.equal(ready.gates?.find((g: import('../src/core/types.ts').Gate) => g.key === 'review')?.status, 'passed');
  const review = (await f.store.readRuns(f.task.id)).find(r => r.step === 'review');
  assert.equal(review?.agent, 'codex');
  assert.equal((await f.store.chatPauses()).claude?.kind, 'upgrade');
});
