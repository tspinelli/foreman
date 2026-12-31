import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, writeFile, readFile, readdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import type { Gate } from '../src/core/types.ts';
import { stuckReason } from '../src/core/stuck-reasons.ts';
import { transition } from '../src/core/transitions.ts';
import { PLAN_VERSION } from '../src/worker/managed-paths.ts';
import { requiredGates, gateCommand } from '../src/worker/config.ts';
import { providerLevels } from '../src/worker/provider-levels.ts';
import { fixture, until } from './worker-fixture.ts';

test('a repeated stuck retry keeps the coding rule without a reported model catalog', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  for (const type of ['stuck', 'retried', 'stuck', 'retried']) await f.store.appendEvent(f.task.id, {
    type, t: new Date().toISOString(), text: type === 'stuck' ? 'The agent finished without changing anything.' : 'Try again.',
    data: type === 'retried' ? { from: 'stuck', to: 'queued' } : {},
  });
  await f.start();
  await f.state('ready');
  const code = (await f.store.readRuns(f.task.id)).find(r => r.step === 'code');
  assert.ok(code);
  assert.equal(code.escalation, undefined);
  assert.ok((await f.store.readEvents(f.task.id)).some(e => e.type === 'escalation-limit'));
});

for (const gate of ['review', 'security']) test(`scenario: ${gate} can pass after reading an unchanged fix explanation`, async t => {
  const request = 'review-needed unchanged-fix accept-fixer-explanation' + (gate === 'security' ? ' sensitive-order' : '');
  const f = await fixture(t, request, gate === 'security');
  await f.start();
  await f.state('ready');
  const [failed, passed] = (await f.store.readReviews(f.task.id)).filter(record => record.gate === gate);
  assert.equal(failed.result, 'failed');
  assert.equal(passed.result, 'passed');
  assert.equal(passed.commit, failed.commit);
  assert.equal(passed.previous_id, failed.id);
  assert.equal(passed.reused_from, undefined);
  const runs = (await f.store.readRuns(f.task.id)).filter(run => run.step === gate);
  assert.equal(runs.length, 2);
  const prompt = (await f.store.readRunFiles(f.task.id, runs[1].run)).prompt;
  assert.match(prompt, /verify it against the code/);
});

test('scenario: a low-risk review fixes a blocking finding and checks again', async t => {
  const f = await fixture(t, 'review-needed blocking-review. Add an owner-requested comment.');
  await writeFile(join(f.repo, 'answer.js'), 'export const answer = 42;\n');
  f.git('add', 'answer.js');
  f.git('commit', '-qm', 'Set up a comment-only change');
  await f.start();
  const ready = await f.state('ready');
  assert.equal(ready.review_risk?.level, 'low');
  const reviews = await f.store.readReviews(ready.id);
  assert.deepEqual(reviews.map(r => [r.gate, r.result]), [['review', 'failed'], ['review', 'passed']]);
  assert.equal(ready.gates?.find((g: Gate) => g.key === 'review')?.rounds, 1);
  assert.match(await readFile(join(ready.worktree!, 'answer.js'), 'utf8'), /Reviewed edge case/);
});

test('scenario: a code-changing review fix retires a waiting security explanation', async t => {
  const f = await fixture(t, 'review-needed blocking-review sensitive-order', true);
  const updateTask = f.store.updateTask.bind(f.store);
  const explanation = 'The existing answer already handles this edge case.';
  t.mock.method(f.store, 'updateTask', (
    id: Parameters<typeof updateTask>[0], update: Parameters<typeof updateTask>[1],
    ...options: [Parameters<typeof updateTask>[2]?, Parameters<typeof updateTask>[3]?]
  ) => updateTask(id, async task => {
    const current = await update(task);
    if (current.worker?.pending_fix?.gate === 'review' && current.review_explanations?.security === undefined)
      current.review_explanations = { ...current.review_explanations, security: explanation };
    return current;
  }, ...options));
  await f.start();
  const ready = await f.state('ready');
  assert.match(await readFile(join(ready.worktree!, 'answer.js'), 'utf8'), /Reviewed edge case/);
  const security = (await f.store.readRuns(ready.id)).find(run => run.step === 'security');
  assert.ok(security);
  const { prompt } = await f.store.readRunFiles(ready.id, security.run);
  assert.ok(!prompt.includes(explanation));
  assert.equal(ready.review_explanations?.security, null);
});

test('a review fix that changes nothing stops with the fixer explanation', async t => {
  const f = await fixture(t, 'review-needed blocking-review unchanged-fix');
  await f.start();
  const stuck = await f.state('stuck');
  assert.match(stuck.needs_you_reason, /fix attempt changed nothing/);
  assert.equal(stuck.agent_note, 'Stopped: the change needs approval for @scope/pkg 1.2.3.');
  assert.deepEqual((await f.store.readRuns(f.task.id)).map(r => r.step), ['plan', 'code', 'review', 'code', 'review']);
  assert.match(stuck.needs_you_reason, /the reviewer considered the explanation/);
  const [first, second] = await f.store.readReviews(stuck.id);
  assert.equal(second.commit, first.commit);
  assert.equal(second.result, 'failed');
  assert.equal(second.reused_from, undefined);
  assert.equal(stuckReason(stuck.needs_you_reason).key, 'fix-no-change');
  const review = stuck.gates!.find((g: Gate) => g.key === 'review')!;
  assert.equal(review.status, 'failed');
  assert.ok(stuck.result.includes(`${review.name}: failed.`));
  const accepted = await f.store.transition(stuck.id, 'accept-anyway');
  assert.ok(accepted.ok);
  assert.equal(accepted.task.state, 'landing');
  assert.equal(accepted.task.gates!.find(g => g.key === review.key)!.status, 'overridden');
});

test('scenario: an invalid fix decision without an explanation stops before another review', async t => {
  const f = await fixture(t, 'review-needed blocking-review malformed-fix-decision');
  await f.start();
  const stuck = await f.state('stuck');
  assert.match(stuck.needs_you_reason, /fix attempt changed nothing/);
  assert.equal((await f.store.readRuns(stuck.id)).filter(run => run.step === 'review').length, 1);
});

test('retry reuses an unchanged failure until the owner marks the finding wrong', async t => {
  const f = await fixture(t, 'review-needed blocking-review unchanged-fix empty-explanation');
  await f.start();
  const stuck = await f.state('stuck');
  assert.match(stuck.needs_you_reason, /fix attempt changed nothing/);
  assert.equal(stuck.agent_note, '');
  assert.equal((await f.store.readRuns(stuck.id)).filter(r => r.step === 'review').length, 1);
  const [original] = await f.store.readReviews(stuck.id);
  const gate = stuck.gates.find((g: Gate) => g.key === 'review');
  assert.equal(gate.commit, original.commit);
  assert.equal(gate.content_hash, original.content_hash);
  assert.ok((await f.store.transition(stuck.id, 'retry')).ok);
  await f.state('stuck');
  const records = await f.store.readReviews(stuck.id);
  assert.equal(records.at(-1)?.reused_from, original.id);
  assert.equal((await f.store.readRuns(stuck.id)).filter(r => r.step === 'review').length, 1);
  await f.store.updateReview(stuck.id, original.id, record => {
    record.findings[0].correction = { kind: 'wrong', at: new Date().toISOString(), by: 'owner' };
  });
  assert.ok((await f.store.transition(stuck.id, 'retry')).ok);
  await f.state('ready');
  const fresh = (await f.store.readReviews(stuck.id)).at(-1)!;
  assert.equal(fresh.result, 'passed');
  assert.equal(fresh.reused_from, undefined);
  assert.equal(fresh.content_hash, original.content_hash);
  assert.equal((await f.store.readRuns(stuck.id)).filter(r => r.step === 'review').length, 2);
});

test('blocking review gets a fix, worker checks, and a second review', async t => {
  const f = await fixture(t, 'review-needed blocking-review fix-review-minor'); await f.start(); await f.state('ready');
  assert.deepEqual((await f.store.readRuns(f.task.id)).map(r => r.step), ['plan', 'code', 'review', 'code', 'review']);
  const [failed, passed] = await f.store.readReviews(f.task.id);
  assert.equal(passed.previous_id, failed.id);
  assert.deepEqual(passed.resolved, [1]);
  assert.equal(passed.result, 'passed');
  assert.ok(!(await f.store.readEvents(f.task.id)).some(e => e.type === 'review-severity-asked'));
  assert.ok(passed.notes.includes('Clarify the new edge-case comment.'));
  assert.deepEqual(passed.findings, []);
  assert.notEqual(passed.commit, failed.commit);
  const prompt = (await f.store.readRunFiles(f.task.id, 5)).prompt;
  assert.ok(prompt.includes(failed.findings[0].text));
  assert.match(prompt, /This is a fix review.*introduced_by_fix/);
  assert.match(prompt, /What changed since then[\s\S]*\+.*Reviewed edge case/);
  assert.equal((await f.store.readEvents(f.task.id)).filter(e => e.type === 'check-passed').length, 2);
  // A new untracked binary is committed before rechecking a previously passed gate.
  await writeFile(join((await f.store.getTask(f.task.id)).worktree!, 'new.bin'), Buffer.from([0, 255]));
  await f.store.updateTask(f.task.id, task => ({ ...task, state: 'checking', needs_you: false }));
  const changed = await f.state('ready');
  const latest = (await f.store.readReviews(f.task.id)).at(-1)!;
  assert.equal(latest.reused_from, undefined);
  assert.notEqual(latest.content_hash, passed.content_hash);
  assert.equal(changed.gates.find((g: Gate) => g.key === 'review').commit, latest.commit);
  const latestRun = (await f.store.readRuns(f.task.id)).findLast(run => run.step === 'review')!;
  const latestPrompt = (await f.store.readRunFiles(f.task.id, latestRun.run)).prompt;
  assert.match(latestPrompt, /Diff against the base commit/);
  assert.doesNotMatch(latestPrompt, /This is a fix review|Do not restart the review from scratch/);
});

test('scenario: a confirmed data-loss note fails review and gets a fix and a second review', async t => {
  const f = await fixture(t, 'review-needed blocking-review data-loss-note');
  await f.start();
  await f.state('decision');
  const [failed, stillOpen] = await f.store.readReviews(f.task.id);
  assert.equal(failed.result, 'failed');
  assert.deepEqual(failed.findings.map(f => f.text), ['The saved note is permanently lost.']);
  assert.deepEqual(failed.notes, []);
  assert.equal(stillOpen.result, 'failed');
  assert.deepEqual(stillOpen.classified?.blocking.map(f => f.id), failed.classified!.blocking.map(f => f.id));
  assert.equal(stillOpen.previous_id, failed.id);
  const events = (await f.store.readEvents(f.task.id)).filter(e => e.type === 'review-severity-asked');
  assert.deepEqual(events.map(e => e.data), [{ gate: 'review', asked: 1, blocking: 1 }]);
  assert.deepEqual((await f.store.readRuns(f.task.id)).map(r => r.step), ['plan', 'code', 'review', 'review', 'code', 'review']);
});

test('scenario: a blocker does not suppress the data-loss note severity question', async t => {
  const f = await fixture(t, 'review-needed blocking-review blocker-plus-loss-note');
  await f.start();
  await f.state('ready');
  const [failed, passed] = await f.store.readReviews(f.task.id);
  assert.equal(failed.result, 'failed');
  assert.deepEqual(failed.findings.map(f => f.text), [
    'Please finish the requested edge case.',
    'The saved note is permanently lost.',
  ]);
  assert.equal(passed.result, 'passed');
  assert.deepEqual(passed.notes, []);
  const asks = (await f.store.readEvents(f.task.id)).filter(e => e.type === 'review-severity-asked');
  assert.deepEqual(asks.map(e => e.data), [{ gate: 'review', asked: 1, blocking: 1 }]);
});

test('scenario: a fix review keeps an answered data-loss note and its reason', async t => {
  const f = await fixture(t, 'review-needed blocking-review blocker-plus-kept-note');
  const reason = 'The old wording is lost.';
  await f.store.updateTask(f.task.id, task => ({
    ...task, test_updates: [{ key: 'U1', file: 'answer.test.js', test: 'answer', reason }],
  }));
  await f.start();
  await f.state('ready');
  const [failed, passed] = await f.store.readReviews(f.task.id);
  const note = 'The draft copy is permanently lost. (reviewer: not blocking, Only the scratch copy is lost.)';
  assert.equal(failed.result, 'failed');
  assert.deepEqual(failed.findings.map(f => f.text), ['Please finish the requested edge case.']);
  assert.ok(failed.notes.includes(note));
  assert.ok(failed.notes.includes('Test updated: answer in answer.test.js — ' + reason));
  assert.ok(failed.notes.some(text => /^W-[0-9a-f]{6} Inline rule disabled: .*The scratch copy is lost\./.test(text)));
  assert.equal(passed.previous_id, failed.id);
  assert.equal(passed.result, 'passed');
  assert.deepEqual(passed.notes, [note]);
  const asks = (await f.store.readEvents(f.task.id)).filter(e => e.type === 'review-severity-asked');
  assert.deepEqual(asks.map(e => e.data), [{ gate: 'review', asked: 1, blocking: 0 }]);
});

test('a P1-only review keeps a P2 data-loss note without asking the reviewer', async t => {
  const f = await fixture(t, 'review-needed blocking-review data-loss-note');
  await f.store.updateTask(f.task.id, task => ({ ...task, review_scope: { review: { block_only: 'P1' } } }));
  await f.start();
  await f.state('ready');
  const [review] = await f.store.readReviews(f.task.id);
  assert.equal(review.result, 'passed');
  assert.ok(review.notes.includes('The saved note is permanently lost.'));
  assert.ok(!(await f.store.readEvents(f.task.id)).some(e => e.type === 'review-severity-asked'));
});

test('scenario: imported task work stops the gate before a reviewer runs', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const source = await f.store.createTask(f.task.project, { title: 'Other task', request: 'Add other.txt', backlog: true });
  const branch = 'foreman/' + source.id;
  await f.store.updateTask(source.id, task => ({ ...task, branch }));
  f.git('switch', '-qc', branch);
  await writeFile(join(f.repo, 'other.txt'), 'Another task');
  f.git('add', 'other.txt'); f.git('commit', '-qm', 'Other task work');
  f.git('branch', 'foreman/' + f.task.id); f.git('switch', '-q', 'main');
  await f.store.updateTask(f.task.id, task => ({ ...task, requested_gates: ['review'] }));
  await f.start();
  const task = await f.state('stuck');
  assert.equal(stuckReason(task.needs_you_reason).key, 'absorbed-work');
  assert.equal((await f.store.readReviews(task.id)).length, 0);
  const runs = await f.store.readRuns(task.id);
  assert.ok(!runs.some(r => r.step === 'review' || r.step === 'security'));
  f.git('merge', '--ff-only', branch);
  assert.ok((await f.store.transition(task.id, 'retry')).ok);
  await f.state('ready');
  assert.equal((await f.store.readRuns(task.id)).filter(r => r.step === 'code').length, runs.filter(r => r.step === 'code').length);
  assert.deepEqual(await f.store.readRuns(source.id), []);
});

test('scenario: an observed Try it replay is saved as an owner check at Ready', async t => {
  const f = await fixture(t, 'review-needed owner-only-rule');
  await f.start();
  const task = await f.state('ready');
  const step = 'On your screen: Watch the Try it replay.';
  assert.deepEqual(task.check_steps, [step, 'Open the answer screen. Expect 42.', 'Open the question. Expect its title.']);
  assert.ok(task.result.includes(step));
  const review = (await f.store.readReviews(task.id)).at(-1)!;
  assert.equal(review.result, 'passed');
  assert.ok(review.notes.includes('Needs a device check: Watch the Try it replay.'));
});

test('scenario: an invalid owner check is re-asked once in the reviewer session and reaches Ready', async t => {
  const f = await fixture(t, 'review-needed bad-owner-check');
  await f.start();
  await f.state('ready');
  const events = (await f.store.readEvents(f.task.id)).filter(e => e.type === 'result-reasked');
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].data, { gate: 'review', fault: 'Each owner check must say what the owner should check.' });
  const runs = (await f.store.readRuns(f.task.id)).filter(r => r.step === 'review');
  assert.equal(runs.length, 2);
  const { prompt } = await f.store.readRunFiles(f.task.id, runs[1].run);
  assert.match(prompt, /FOREMAN_STEP: review[\s\S]*Each owner check must say what the owner should check\./);
  assert.match(prompt, /"owner_checks":\["  "\],"requirements":\[[^\n]*\]\}\nKeep the code as is; fix only the result\. Return the same JSON with only that fixed\.$/);
});

test('scenario: two invalid owner checks stop with a result-format reason', async t => {
  const f = await fixture(t, 'review-needed bad-owner-check-twice');
  await f.start();
  const stuck = await f.state('stuck');
  assert.equal((await f.store.readEvents(f.task.id)).filter(e => e.type === 'result-reasked').length, 1);
  assert.match(stuck.needs_you_reason, /wrong format twice \(Each owner check must say what the owner should check\)/);
  assert.match(stuck.needs_you_reason, /result-format fault only; the code and tests are intact/);
});

async function arbitrationFixture(t: any, request: string, security = false) {
  const f = await fixture(t, request, true);
  await f.store.updateTask(f.task.id, task => ({ ...task, requested_gates: security ? ['review', 'security'] : ['review'] }));
  const settings = await f.store.readSettings();
  await f.store.writeSettings({ ...settings, escalation: { off: true }, model_rules: {
    plan: { agent: 'claude', model: 'sonnet' }, execute: { agent: 'codex', model: 'gpt-6.1-sol' }, review: { agent: 'claude', model: 'opus' },
  } });
  return f;
}

test('scenario: review and security each get one read-only arbiter and a scoped fix', async t => {
  const f = await arbitrationFixture(t, 'arbiter-scoped', true);
  await f.start();
  const ready = await f.state('ready');
  const reviews = await f.store.readReviews(ready.id);
  const runs = await f.store.readRuns(ready.id);
  assert.equal(runs.filter(r => r.step === 'arbiter').length, 2);
  for (const key of ['review', 'security']) {
    const entry = ready.arbitration[key];
    const original = reviews.find(r => r.id === entry.review_id)!;
    assert.equal(entry.phase, 'accepted');
    assert.equal(entry.distinct, true);
    assert.deepEqual([entry.agent, entry.model], ['claude', 'sonnet']);
    assert.deepEqual([original.agent, original.model], ['claude', 'opus']);
    assert.ok(runs.some(r => r.step === 'code' && r.agent === 'codex' && r.model === 'gpt-6.1-sol'));
    assert.equal(original.findings[2].correction?.by, 'arbiter');
    assert.equal(reviews.find(r => r.id === entry.scoped_review_id)?.result, 'passed');
    const children = (await f.store.listTasks()).filter(t => t.backlog && t.title === key + ' polish' && t.links?.includes(ready.id));
    assert.equal(children.length, 1);
    assert.equal(entry.created[original.findings[1].id], children[0].id);
  }
});

for (const accept of [true, false]) test('scenario: a failed scoped round offers one decision — ' + (accept ? 'accept with follow-ups' : 'extra fix'), async t => {
  const f = await arbitrationFixture(t, 'arbiter-fails');
  await f.start();
  const task = await f.state('decision');
  assert.equal(task.decision.headline, "The review still fails after the arbiter's scoped round");
  for (const section of ['Must fix now', 'Deferred', 'Foreman or plan problems', 'Ruled wrong', 'Still open']) assert.ok(task.decision.report.includes(section));
  assert.match(task.decision.report, /Already handled by the base/);
  assert.match(task.decision.report, /\[trial-\d{4}\]\(\/t\/trial-\d{4}\)/);
  const before = await f.store.readReviews(task.id);
  const choice = task.decision.choices[accept ? 1 : 0];
  assert.ok((await f.store.transition(task.id, 'choose', choice.label + ' — ' + choice.effect)).ok);
  const finished = await f.state(accept ? 'ready' : 'stuck');
  const after = await f.store.readReviews(task.id);
  if (accept) {
    assert.equal(after.length, before.length);
    assert.equal(after.at(-1)?.findings[0].correction?.kind, 'accepted');
    assert.equal((await f.store.listTasks()).filter(t => t.links?.includes(task.id) && t.backlog).length, 2);
  } else {
    assert.equal(stuckReason(finished.needs_you_reason).key, 'arbiter-final');
    assert.ok(finished.result.includes('Still open'));
  }
  assert.equal((await f.store.readRuns(task.id)).filter(r => r.step === 'arbiter').length, 1);
  assert.equal((await f.store.readEvents(task.id)).filter(e => e.type === 'decision-needed').length, 1);
});

test('scenario: a restart resumes saved rulings and reuses a linked follow-up', async t => {
  const f = await arbitrationFixture(t, 'arbiter-scoped');
  const worker = await f.start();
  let stopping: Promise<void> | undefined;
  f.store.changes.on('change', (change: { event?: { type: string } }) => {
    if (change.event?.type === 'arbiter' && !stopping) stopping = worker.stop();
  });
  await until(() => Promise.resolve(!!stopping));
  await stopping;
  const task = await f.store.getTask(f.task.id);
  const entry = task.arbitration!.review!;
  assert.equal(entry.phase, 'ruled');
  const ruling = entry.rulings.find(r => r.kind === 'follow-up')!;
  // Recreate a stop between writing the child and recording its ID in the parent.
  const child = await f.store.createTask(task.project, { title: ruling.title!, backlog: true, links: [task.id],
    request: ruling.request + '\n\nFollow-up from [' + task.id + '](/t/' + task.id + '): ' + ruling.text });
  await f.start();
  const ready = await f.state('ready');
  assert.equal(ready.arbitration.review.created[ruling.id], child.id);
  assert.equal((await f.store.listTasks()).filter(t => t.links?.includes(task.id)).length, 1);
  assert.equal((await f.store.readRuns(task.id)).filter(r => r.step === 'arbiter').length, 1);
});

test('two equally sized failed review rounds ask for a decision with every finding', async t => {
  const f = await fixture(t, 'review-needed blocking-review stalled-review');
  await f.start();
  const task = await f.state('decision');
  assert.equal(task.decision.gate, 'review');
  assert.equal(task.decision.choices.length, 4);
  const events = (await f.store.readEvents(task.id)).filter(e => e.type === 'gate-finished' && e.data.gate === 'review');
  assert.deepEqual(events.map(e => Array.isArray(e.data.findings) && e.data.findings.length), [2, 2]);
  assert.deepEqual(events.map(e => Array.isArray(e.data.notes) && e.data.notes.length), [1, 2]);
  assert.match(task.decision.report, /What Try it would show/);
  assert.ok(transition(task, 'accept-anyway').ok);
  assert.equal(transition({ ...task, decision: { ...task.decision, gate: undefined } }, 'accept-anyway').ok, false);
});

test('Claude sign-in pause keeps planning state while queued Codex work finishes', async t => {
  const f = await fixture(t, 'auth-plan');
  const second = await f.store.createTask('trial', { title: 'Independent answer', request: 'Fix answer.js' });
  await f.store.updateTask(second.id, task => ({ ...task, state: 'queued', plan_version: PLAN_VERSION, size: 'small', plan: 'Fix the answer.' }));
  await f.start();
  await until(async () => (await f.store.getTask(second.id)).state === 'ready');
  const paused = await f.store.getTask(f.task.id);
  assert.equal(paused.state, 'planning'); assert.equal(paused.worker?.pause?.kind, 'auth');
  assert.equal((await f.store.readRuns(f.task.id)).length, 1);
});

test('project policy requires cheap gates, medium review and sensitive security without matching author', () => {
  const project: any = { checks: ['echo legacy'], gates: { types: 'tsc', lint: 'eslint {files}', tests: 'jest {files}' } };
  const task: any = { size: 'small', steps: ['code', 'check'] };
  const keys = (files: string[]) => requiredGates(project, task, files).map(g => g.key);
  assert.deepEqual(gateCommand({ checks: ['npx tsc --noEmit'] } as any, { key: 'check-0' } as any, []), { command: 'npx tsc --noEmit' });
  assert.match(gateCommand(project, { key: 'lint' } as any, []).reason!, /No changed files/);
  assert.equal(gateCommand(project, { key: 'lint' } as any, ['-option.js']).command, "eslint './-option.js'");
  const lint = (command: string, files: string[]) => gateCommand({ ...project, gates: { lint: command } }, { key: 'lint' } as any, files);
  const mixed = ['client/view.js', 'client/view.swift', 'server/api.js'];
  assert.equal(lint('cd client && eslint {files}', mixed).command, "cd client && eslint 'view.js'");
  assert.match(lint('cd client && eslint {files}', mixed.slice(1)).reason!, /No changed files/);
  assert.equal(lint('swiftlint lint {files}', mixed).command, "swiftlint lint 'client/view.swift'");
  assert.deepEqual(keys(['src/author.ts']), ['types', 'lint', 'tests', 'check-0']);
  assert.deepEqual(requiredGates(project, { ...task, size: 'medium' }, ['src/author.ts']).map(g => g.key), ['types', 'lint', 'tests', 'check-0', 'review']);
  for (const path of ['src/AuthService.ts', 'src/login/index.ts', 'package-lock.json', 'App.entitlements', 'src/CloudKitSync.swift', 'src/CloudKit.swift']) {
    assert.deepEqual(keys([path]), ['types', 'lint', 'tests', 'check-0', 'review', 'security'], path);
  }
  assert.deepEqual(requiredGates(project, { ...task, requested_gates: ['security'] }, []).map(g => g.key), ['types', 'lint', 'tests', 'check-0', 'security']);
});


test('required Codex review explains a capacity wait in the pause event', async t => {
  const f = await fixture(t, 'sensitive-order', true);
  const levels = await providerLevels(f.store);
  const view = levels.view.bind(levels);
  f.store.changes.on('change', ({ event }) => {
    if (event?.type === 'gate-started' && event.data.gate === 'review') {
      t.mock.method(levels, 'view', (agent: 'claude' | 'codex') => ({ ...view(agent), blocked: agent === 'codex' }));
    }
  });
  await f.start();
  const pause = await until(async () => (await f.store.readEvents(f.task.id)).find(e => e.type === 'limit-paused'));
  assert.equal(pause.data.agent, 'codex');
  assert.equal(pause.text, 'Waiting for another provider turn.');
});

test('required Codex review reports a trimmed diff once', async t => {
  const f = await fixture(t, 'sensitive-order review-trimmed', true);
  await f.store.updateTask(f.task.id, task => ({ ...task, files: ['answer.js'] }));
  await f.start();
  const ready = await f.state('ready');
  const trims = (await f.store.readEvents(ready.id)).filter(e => e.type === 'prompt-trimmed' && e.data.step === 'review');
  assert.deepEqual(trims.map(e => e.data), [{ step: 'review', summarised: 1, total: 4 }]);
});

test('required reviewers resume Codex for format and Claude for note severity', async t => {
  const f = await fixture(t, 'sensitive-order bad-owner-check security-note', true);
  await f.start();
  const ready = await f.state('ready');
  const runs = await f.store.readRuns(ready.id);
  assert.deepEqual(runs.map(r => r.step), ['code', 'review', 'review', 'security', 'security']);
  assert.notEqual(runs[1].session_id, runs[0].session_id);
  assert.equal(runs[2].session_id, runs[1].session_id);
  const asks = (await f.store.readEvents(ready.id)).filter(e => e.type === 'review-severity-asked');
  assert.deepEqual(asks.map(e => e.data), [{ gate: 'security', asked: 1, blocking: 0 }]);
});

test('a small sensitive change runs ordered command gates, full logs and isolated security', async t => {
  const f = await fixture(t, 'sensitive-order long-review', true);
  const project = await f.store.getProject('trial');
  await f.store.writeProject({ ...project, checks: [], gates: {
    types: `${process.execPath} -e "process.stdout.write('x'.repeat(70000))"`,
    lint: `${process.execPath} -e "process.stdout.write(JSON.stringify(process.argv.slice(1)))" -- {files}`,
    tests: `${process.execPath} --test answer.test.js`,
  } });
  await f.start(); const ready = await f.state('ready');
  assert.deepEqual(ready.gates!.map((g: Gate) => [g.key, g.status]), [['types', 'passed'], ['lint', 'passed'], ['tests', 'passed'], ['review', 'passed'], ['security', 'passed']]);
  assert.ok(ready.gates!.find((g: Gate) => g.key === 'review')!.detail.length > 140);
  for (const line of ready.result.split('Gates:\n')[1].split('\n')) assert.ok(line.split(/: \w+\. /)[1].length <= 140);
  const runDir = join(dirname(await f.store.taskFile(ready.id)), 'runs');
  assert.equal((await readFile(join(runDir, ready.gates![0].log!), 'utf8')).length, 70000);
  assert.deepEqual(JSON.parse(await readFile(join(runDir, ready.gates![1].log!), 'utf8')), ['answer.js', "auth's $(touch injected).js"]);
  assert.ok(!(await readdir(ready.worktree!)).includes('injected'));
  const runs = await f.store.readRuns(ready.id);
  assert.deepEqual(runs.map(r => r.step), ['code', 'review', 'security']);
  const [codeRun, reviewRun, securityRun] = runs;
  assert.equal(codeRun.agent, 'codex');
  assert.equal(reviewRun.agent, 'codex');
  assert.equal(reviewRun.independence, 'fresh-session');
  assert.ok(reviewRun.session_id && reviewRun.session_id !== codeRun.session_id);
  assert.equal(securityRun.agent, 'claude');
  const security = (await f.store.readRunFiles(ready.id, securityRun.run)).prompt;
  assert.match(security, /security problems only/); assert.doesNotMatch(security, /Corrected the answer|ES modules/);
  const started = (await f.store.readEvents(ready.id)).filter(e => e.type === 'gate-started').map(e => e.data.gate);
  assert.deepEqual([started.slice(0, 4).sort(), started.slice(4)], [['lint', 'review', 'tests', 'types'], ['security']]);
});

test('scenario: db-0076 keeps all five notes through a fix and requires a verdict and coverage per item', async t => {
  const f = await fixture(t, 'db-0076 checklist review-needed', true);
  const controls = ['no change status outside edit mode.', "The search 'button' should be next to the find box.",
    "use the label 'Jump to section'.", 'toggle search/replace.', 'make the arrows quieter and take up a little less room.',
    'outline the bottom box.'];
  const notes = ['fixed flush bar with no gaps', 'whole-pixel.',
    controls.join(' '), 'no blank band above My Bar. That worked when `.main-content` was the scrolling element.\nSee the attached image: bar.png',
    'line up the text boxes in replace mode'];
  await f.store.updateTask(f.task.id, task => ({ ...task, size: 'medium', steps: ['code', 'check', 'review'] }));
  for (const note of notes) await f.store.updateTask(f.task.id, task => ({
    ...task, owner_notes: [task.owner_notes, note].filter(Boolean).join('\n\n'),
  }));
  await f.start();
  const ready = await f.state('ready');
  const [failed, passed] = await f.store.readReviews(ready.id);
  assert.equal(failed.result, 'failed');
  assert.equal(failed.findings.length, 2);
  assert.match(failed.findings[0].text, /Requirement #3 .*not met/);
  assert.match(failed.findings[1].text, /Requirement #4 .*covering test/);
  assert.ok(failed.notes.some(note => /Tony, no reviewer verdict was available for Requirement #2/.test(note)));
  assert.equal(passed.result, 'passed');
  const fix = (await f.store.readRuns(ready.id)).filter(run => run.step === 'code')[1];
  const { prompt } = await f.store.readRunFiles(ready.id, fix.run);
  assert.doesNotMatch(prompt, /Requirement #2 .*needs a reviewer verdict/);
  const list = prompt.split('Requirements checklist:\n')[1].split('\n\n')[0];
  const expected = ['The test passes.', notes[0], notes[1], ...controls, 'no blank band above My Bar.', notes[4]];
  assert.deepEqual(ready.requirements.map((item: { text: string }) => item.text), expected);
  assert.equal(list, expected.map((text, i) => (i + 1) + '. ' + text).join('\n'));
  assert.ok(ready.check_steps.some((step: string) => step.includes(notes[4])));
});

test('scenario: a failed verdict retry reaches the alternate reviewer and Ready without a coding fix', async t => {
  const f = await fixture(t, 'db-0076 checklist review-needed verdict-only', true);
  await f.store.updateTask(f.task.id, task => ({
    ...task, size: 'medium', steps: ['code', 'check', 'review'], owner_notes: 'Prevent data loss in the saved draft with an interrupted stream',
  }));
  await f.start();
  const ready = await f.state('ready');
  const runs = await f.store.readRuns(ready.id);
  const reviews = runs.filter(run => run.step === 'review');
  assert.equal(reviews.length, 3);
  assert.ok(reviews[0].session_id);
  assert.equal(reviews[1].agent, reviews[0].agent);
  assert.equal(reviews[1].independence, reviews[0].independence);
  assert.equal(reviews[1].exit, 1);
  assert.notEqual(reviews[2].agent, reviews[0].agent);
  assert.equal(reviews[2].exit, 1);
  for (const run of reviews.slice(1)) {
    const { transcript } = await f.store.readRunFiles(ready.id, run.run);
    assert.match(transcript, /stream disconnected before completion/);
  }
  assert.equal(runs.filter(run => run.step === 'code').length, 1);
  const [record] = await f.store.readReviews(ready.id);
  assert.equal(record.result, 'passed');
  assert.deepEqual(record.findings, []);
  assert.ok(record.notes.some(note => note.includes('Prevent data loss in the saved draft')));
  assert.ok(!record.classified?.notes.some(note => note.text.includes('Prevent data loss in the saved draft')));
});

test('scenario: a reference guard failure during a verdict retry stops review', async t => {
  const f = await fixture(t, 'db-0076 checklist review-needed verdict-only', true);
  const reference = 'verdict-reference.txt';
  await appendFile(join(f.repo, '.git', 'info', 'exclude'), `\n/${reference}\n`);
  await writeFile(join(f.repo, reference), 'reference\n');
  await f.store.writeProject({ ...await f.store.getProject('trial'), reference: [reference] });
  await f.store.updateTask(f.task.id, task => ({
    ...task, size: 'medium', steps: ['code', 'check', 'review'], owner_notes: 'Prevent data loss in the saved draft with a changed reference file',
  }));
  await f.start();
  const stuck = await f.state('stuck');
  assert.match(stuck.needs_you_reason, /changed verdict-reference\.txt.*reference files/);
  const runs = await f.store.readRuns(stuck.id);
  assert.equal(runs.filter(run => run.step === 'review').length, 2);
  assert.equal(runs.filter(run => run.step === 'code').length, 1);
});
