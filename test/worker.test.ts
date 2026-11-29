import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Gate } from '../src/core/types.ts';
import { existsSync } from 'node:fs';
import { createServer } from '../src/server/app.ts';
import { SelfUpdate } from '../src/server/self-update.ts';
import { transition } from '../src/core/transitions.ts';
import { PLAN_VERSION } from '../src/worker/managed-paths.ts';
import { unlandedFiles } from '../src/worker/git.ts';
import { budgetFromReading, liveScheduler, SchedulerAdmission, setSchedulerMachineReader } from '../src/worker/scheduler-admission.ts';
import { acquireBuildSlot, checkAdmission, reserveTryStart } from '../src/worker/build-queue.ts';
import { machineJobs } from '../src/worker/machine-jobs.ts';
import { admitLight, setMachineReader } from '../src/worker/machine.ts';
import { admitTaskStarts, finishTaskStart } from '../src/worker/task-shadow.ts';
import { fixture, until, ownerCount } from './worker-fixture.ts';
import { idleSchedulerReading } from './process-fixture.ts';

test('research saves its confidence, method and files alongside its sources', async t => {
  const f = await fixture(t);
  await f.store.updateTask(f.task.id, task => ({ ...task, kind: 'research', steps: ['research'], request: 'How does answer.js work?' }));
  await f.start();
  const ready = await f.state('ready');
  const notes = await f.store.listNotes('trial');
  const saved = notes.find(n => n.file === ready.research.note);
  assert.match(saved?.content ?? '', /Confidence.*High\. The export is explicit\.[\s\S]+How it was found[\s\S]+Looked at[\s\S]+answer.js, line 1[\s\S]+Sources/);
});

test('scenario: an idle worker skips task scans and remembers settled proposals', async t => {
  const { saveProposal } = await import('../src/core/proposals.ts');
  const { store, task, start } = await fixture(t);
  const proposalId = 'a1';
  await saveProposal(store, {
    id: proposalId, project: task.project, kind: 'rule-add', title: 'Add a rule', why: 'Test settlement',
    path: 'AGENTS.md', before: null, after: 'Run the checks.', created: task.created, status: 'approved', task: task.id,
  });
  await store.updateTask(task.id, current => ({ ...current, state: 'done', proposal_id: proposalId, unlanded: 1 }));
  // Improvement checks include the seeded project and read proposals for their skill inventories.
  const improvementState = JSON.stringify({ retry_after: Date.now() + 60_000 });
  for (const project of await store.listProjects()) {
    await writeFile(await store.path('projects', project.id, 'improvement.json'), improvementState);
  }
  const scans = t.mock.method(store, 'listTasks').mock;
  const paths = t.mock.method(store, 'path').mock;
  const proposalReads = () => paths.calls.filter(call => call.arguments.at(-1) === proposalId + '.json').length;
  const worker = await start();
  const initialScans = scans.callCount();
  assert.equal(proposalReads(), 1);

  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(scans.callCount(), initialScans);
  assert.equal(proposalReads(), 1);

  await store.writeSettings({ ...await store.readSettings(), landing_batch_size: 2 });
  assert.ok(scans.callCount() > initialScans, 'a settings change wakes the worker immediately');
  assert.equal(await worker.pauseWhenIdle(), true);
  assert.equal(proposalReads(), 1, 'a new pass skips already settled proposals');
});

for (const request of ['sandbox-blocked-plan', 'sandbox-blocked-code', 'sandbox-prose', 'sandbox-summary']) test('scenario: db-0009 sandbox limit stops as Stuck, not a decision — ' + request, async t => {
  const f = await fixture(t, request, request !== 'sandbox-blocked-plan');
  await f.start();
  const task = await f.state('stuck');
  assert.match(task.needs_you_reason, /^The agent's sandbox stopped it: .*\.git\/objects/);
  assert.equal(task.result, '### What went wrong\n\n' + task.needs_you_reason);
  assert.equal(task.decision, undefined);
  assert.ok(!(await f.store.readEvents(task.id)).some(event => event.type === 'decision-needed'));
});

for (const stillBlocked of [false, true]) test('scenario: db-0012 retries a restricted Git read once — ' + (stillBlocked ? 'still blocked' : 'continues'), async t => {
  const f = await fixture(t, 'restricted-git-retry' + (stillBlocked ? ' still-blocked' : ''), true);
  await f.store.writeProject({ ...await f.store.getProject('trial'), share_agents: { '.gitignore': false } });
  await f.start();
  const task = await f.state(stillBlocked ? 'stuck' : 'ready');
  const runs = (await f.store.readRuns(task.id)).filter(run => run.step === 'code');
  assert.equal(runs.length, 2);
  for (const run of runs) {
    const { prompt } = await f.store.readRunFiles(task.id, run.run);
    assert.match(prompt, /git status, git log, git diff and git show will fail here/);
    assert.match(prompt, /Read and edit the files directly\. Foreman records and commits your changes/);
    assert.equal(prompt.includes('Foreman is retrying because the previous attempt reported a blocked Git read.'), run === runs[1]);
  }
  if (stillBlocked) assert.match(task.needs_you_reason, /sandbox stopped it: .*git status/);
  else assert.equal(await readFile(join(task.worktree, 'answer.js'), 'utf8'), 'export const answer = 42;\n');
});

test('scenario: a product decision about location permission reaches Decide', async t => {
  const f = await fixture(t, 'nearby-birds-decision', true);
  await f.start();
  const task = await f.state('decision');
  assert.deepEqual(task.decision.choices.map((choice: { label: string }) => choice.label), ['Choose a location', 'Show all birds']);
});

for (const newFinding of [false, true]) test(newFinding
  ? 'scenario: a new blocker alongside approved findings reaches Decide'
  : 'scenario: Foreman answers an approved decision once and the repeat reaches Decide', async t => {
  const f = await fixture(t, 'approved-finding-decision' + (newFinding ? ' new-finding' : ''), true);
  await f.store.updateTask(f.task.id, task => ({ ...task, state: 'plan-ready', outcome: 'code',
    plan: '## Before you approve\n\n- Keep the existing test. — Suggested fix: Edit answer.js only.\n- Use the existing answer screen. — Suggested fix: Keep the route.\n\n## Done when\n- The answer screen was removed after approval.\n',
  }));
  assert.ok((await f.store.transition(f.task.id, 'approve')).ok);
  await f.start();
  const task = await f.state('decision');
  assert.equal(task.decision.report.includes('The answer screen was removed after approval.'), newFinding);
  const events = await f.store.readEvents(task.id);
  assert.deepEqual(events.filter(event => event.type === 'approved-decision-answered').map(event => event.text),
    newFinding ? [] : ['Build the plan as approved']);
  assert.equal(events.filter(event => event.type === 'decision-needed').length, 1);
  const codingRuns = (await f.store.readRuns(task.id)).filter(run => run.step === 'code');
  assert.equal(codingRuns.length, newFinding ? 1 : 2);
  for (const [index, run] of codingRuns.entries()) {
    const { prompt } = await f.store.readRunFiles(task.id, run.run);
    assert.match(prompt, /The approved plan settles every item under Before you approve and Needs approval/);
    assert.equal(prompt.includes('Build the plan as approved'), index === 1);
  }
  if (!newFinding) {
    assert.ok((await f.store.transition(task.id, 'choose', 'Use 42 and keep the test.')).ok);
    const ready = await f.state('ready');
    assert.match(ready.request, /Owner's decision: Use 42 and keep the test\./);
  }
});

for (const request of ['unsupported-choice', 'one-usable-choice']) test('scenario: decision choices Foreman cannot carry out are dropped — ' + request, async t => {
  const f = await fixture(t, request, true);
  await f.start();
  const task = await f.state('stuck');
  assert.equal(task.decision, undefined);
  assert.equal(task.agent_note, 'Two approaches were considered.');
  if (request === 'unsupported-choice') {
    assert.match(task.needs_you_reason, /None of the agent's choices.*Choose how to proceed/);
  } else {
    assert.match(task.needs_you_reason, /only one choice.*"Change the answer"/);
    assert.ok((await f.store.transition(task.id, 'retry')).ok);
    assert.match((await f.state('ready')).request, /Owner's decision: Change the answer — Return 42/);
  }
});

for (const history of ['straight', 'clash', 'merge']) test('scenario: task from a branch gets its commits before coding — ' + history, async t => {
  const f = await fixture(t, 'verify-branch no-change', true, '', 'feature');
  f.git('switch', '-qc', 'feature');
  await writeFile(join(f.repo, 'first.txt'), 'first');
  f.git('add', 'first.txt'); f.git('commit', '-qm', 'First change');
  if (history === 'merge') f.git('switch', '-qc', 'side');
  await writeFile(join(f.repo, 'feature.txt'), 'feature');
  f.git('add', 'feature.txt'); f.git('commit', '-qm', 'Feature work');
  if (history === 'merge') {
    f.git('switch', '-q', 'feature'); f.git('merge', '--no-ff', '-qm', 'Merge side', 'side');
  }
  const head = f.git('rev-parse', 'feature');
  f.git('switch', '-q', 'main');
  if (history === 'clash') {
    await writeFile(join(f.repo, 'feature.txt'), 'base');
    f.git('add', 'feature.txt'); f.git('commit', '-qm', 'Conflicting base');
  }
  let first: string | undefined;
  if (history === 'straight') {
    const worktree = join(f.root, 'worktrees', 'trial', f.task.id);
    // Simulate a copy interrupted after its first commit, before Foreman recorded the import.
    f.git('worktree', 'add', '-b', 'foreman/' + f.task.id, worktree, 'main');
    f.git('-C', worktree, 'cherry-pick', '-x', 'feature^');
    first = f.git('-C', worktree, 'rev-parse', 'HEAD');
  }
  await f.start();
  const task = await f.state('stuck');
  const git = (...args: string[]) => f.git('-C', task.worktree, ...args);
  if (history === 'straight') {
    assert.equal(task.needs_you_reason, 'The agent finished without changing anything.');
    assert.deepEqual(task.from_branch_copied, { branch: 'feature', head, commits: 2 });
    const imported = git('rev-parse', 'HEAD');
    assert.equal(git('rev-parse', 'HEAD^'), first);
    assert.equal(await readFile(join(task.worktree, 'feature.txt'), 'utf8'), 'feature');
    assert.ok((await f.store.transition(task.id, 'retry', 'try now')).ok);
    await f.state('ready');
    assert.equal(git('rev-parse', 'HEAD^'), imported);
    assert.equal((await f.store.readEvents(task.id)).filter(e => e.type === 'from-branch').length, 1);
  } else {
    assert.match(task.needs_you_reason, history === 'merge' ? /Branch feature contains merge commits/ : /commit [a-f0-9]+ clashes in feature.txt/);
    assert.equal(task.from_branch_copied, undefined);
    assert.equal(git('rev-parse', 'HEAD'), task.base);
    assert.equal(git('status', '--porcelain'), '');
    assert.throws(() => git('rev-parse', '-q', '--verify', 'CHERRY_PICK_HEAD'));
    assert.equal((await f.store.readRuns(task.id)).length, 0);
  }
});

test('scenario: an unaffected older plan runs to Ready', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  await f.store.updateTask(f.task.id, task => ({ ...task, plan_version: PLAN_VERSION - 1 }));
  await f.start(); await f.state('ready');
  assert.equal(await ownerCount(f), 0);
});

test('scenario: foreman-0134 keeps the report after one stale-plan approval', async t => {
  const f = await fixture(t, 'foreman-0134', true);
  await f.store.updateTask(f.task.id, task => ({ ...task, outcome: 'decision', plan_version: PLAN_VERSION - 1, plan: 'Write one report note in `.foreman/context/notes/research/`.' }));
  await f.start(); assert.equal((await f.state('plan-ready')).plan_stale, true);
  await f.store.transition(f.task.id, 'approve');
  const task = await f.state('decision');
  assert.ok((await f.store.readNote(task.project, task.research.note)).content.includes(task.decision.report));
  assert.equal((await f.store.readEvents(task.id)).filter(event => event.type === 'decision-needed').length, 1);
  assert.equal(await ownerCount(f), 1);
});

test('an answered decision with uncommitted work is saved before the ask and then checked', async t => {
  // Preparation leaves the bump uncommitted; Foreman commits it before asking, so the repeat sees the same clean copy.
  const f = await fixture(t, 'ibird-0038', true, `printf '{"type":"module","dependencies":{"expo":"1.2.3"}}' > package.json`);
  await f.store.updateTask(f.task.id, task => ({ ...task, files: ['package.json'] }));
  await f.start();
  await f.state('decision');
  await f.store.transition(f.task.id, 'choose', 'Check the branch.');
  await f.state('ready');
  const asks = (await f.store.readEvents(f.task.id)).filter(event => event.data.ask?.kind === 'decide');
  assert.equal(asks[0].data.ask.copy.dirty, false);
  assert.ok(asks.some(event => event.type === 'ask-default' && event.data.ask.default === 'checks'));
});

test('scenario: the owner finishes the work in a terminal and retries once', async t => {
  const f = await fixture(t, 'no-change', true); await f.start();
  const task = await f.state('stuck');
  await writeFile(join(task.worktree, 'answer.js'), 'export const answer = 42;\n');
  execFileSync('git', ['-C', task.worktree, 'commit', '-qam', 'Finish the answer']);
  await f.store.transition(task.id, 'retry'); await f.state('ready');
  assert.equal(await ownerCount(f), 1);
});

test('login handover pauses queued starts but refuses to pause an active worker', async t => {
  const f = await fixture(t, 'hang', true);
  const worker = await f.start(true);
  await new Promise(r => setTimeout(r, 100));
  assert.equal((await f.store.getTask(f.task.id)).state, 'queued');
  assert.equal((await f.store.readRuns(f.task.id)).length, 0);
  worker.resume();
  await f.state('running');
  assert.equal(await worker.pauseWhenIdle(), false);
  assert.equal((await f.store.getTask(f.task.id)).state, 'running');
});

test('inbox reaches ready with independent checks, receipts, usage, learnings, diff and accept cleanup', async t => {
  const f = await fixture(t);
  const settings = await f.store.readSettings();
  await f.store.writeSettings({ ...settings, model_rules: { ...settings.model_rules, plan: { agent: 'claude', model: 'opus', effort: 'medium' } } });
  const worker = await f.start(); const ready = await f.state('ready');
  assert.equal(ready.needs_you, true); assert.match(ready.plan, /Done when/);
  assert.deepEqual(ready.check_steps, ['Open the answer screen. Expect 42.']);
  assert.deepEqual(ready.watch_for, ['Other answers still open.']);
  assert.equal(ready.change_report?.file_reasons[0]?.reason, 'Set the correct answer.');
  assert.match(ready.result, /How to check it/); assert.match(ready.result, /Also watch for/);
  assert.match(ready.result, /Corrected the answer/); assert.match(ready.result, /passed/);
  assert.equal((await readFile(join(ready.worktree, 'answer.js'), 'utf8')).trim(), 'export const answer = 42;');
  assert.equal(f.git('show', 'main:answer.js').trim(), 'export const answer = 0;');
  const runs = await f.store.readRuns(f.task.id); assert.equal(runs.length, 2);
  assert.ok(runs.every(r => r.ended && r.exit === 0 && r.tokens.input === 100 && r.session_id));
  const claudeRun = runs.find(r => r.agent === 'claude')!;
  assert.equal(claudeRun.effort_requested, 'medium');
  assert.equal(claudeRun.effort_reported, null);
  assert.equal(claudeRun.usage?.total_cost_usd, 0.012);
  assert.equal(claudeRun.usage?.num_turns, 2);
  assert.equal(claudeRun.usage?.duration_ms, 1234);
  assert.equal(claudeRun.usage?.subtype, 'success');
  assert.equal(claudeRun.usage?.cost_is_estimate, true);
  assert.equal(claudeRun.model, 'opus');
  assert.deepEqual(claudeRun.usage?.modelUsage, { 'claude-fixture': { inputTokens: 80, outputTokens: 10, cacheReadInputTokens: 20, cacheCreationInputTokens: 0, costUSD: 0.012 } });
  const usage = await f.store.readUsage();
  assert.equal(usage.length, 2);
  assert.deepEqual(usage.find(r => r.agent === 'claude')?.usage, claudeRun.usage);
  const files = await f.store.readRunFiles(f.task.id, 2); assert.match(files.prompt, /no push/i); assert.match(files.transcript, /file_change/);
  assert.equal((await f.store.listNotes('trial')).filter(note => note.file.startsWith('topic-')).map(note => note.content).join('\n').match(/ES modules/g)?.length, 1);
  await f.store.transition(f.task.id, 'accept');
  await until(async () => (await f.store.readEvents(f.task.id)).some(e => e.type === 'worktree-removed'));
  assert.deepEqual((await f.store.getTask(ready.id)).change_report, ready.change_report);
  assert.ok(f.git('branch', '--list', ready.branch));
  assert.ok((await f.store.readEvents(f.task.id)).some(e => e.text === 'This project has no remote, so nothing was pushed.'));
  await assert.rejects(readdir(ready.worktree), /ENOENT/);
  await worker.stop();
});

test('a code result wrapped in a JSON fence still reaches the project checks', async t => {
  const f = await fixture(t, 'wrapped-code', true); await f.start();
  const task = await f.state('ready');
  assert.match(task.result, /Corrected the answer/);
});

for (const step of ['plan', 'code']) test(`wrong-project ${step} stops unresolved without allowing acceptance`, async t => {
  const f = await fixture(t, `wrong-project-${step}`, step === 'code'); await f.start();
  const task = await f.state('stuck');
  assert.match(task.needs_you_reason, /Wrong project: this work belongs in other/);
  assert.deepEqual(task.mismatch, { project: 'other', reason: 'The implementation lives there.' });
  assert.equal(task.needs_you, true);
  if (step === 'plan') assert.equal(task.plan, '');
  assert.equal(transition(task, 'accept').ok, false);
  assert.equal(transition({ ...task, needs_you_reason: 'The agent finished without changing anything.' }, 'accept').ok, false);
});

test('planning, coding, fixing and research leave preparation and builds to Foreman', async t => {
  const f = await fixture(t);
  const { promptFor } = await import('../src/worker/prompts.ts');
  const project = await f.store.getProject('trial');
  for (const step of ['plan', 'code', 'fix', 'research'] as const) {
    const prompt = await promptFor(f.store, project, f.task, step);
    assert.match(prompt, /must not build, run, install or launch apps, simulators, emulators or dev servers/);
    assert.match(prompt, /Never call build\/simulator MCP tools/);
    assert.match(prompt, /Foreman's job and is already approved/);
    assert.match(prompt, /Needs a device check/);
    assert.match(prompt, /You will check/);
    assert.doesNotMatch(prompt, /run the same build step again|derivedDataPath|switch to a folder/);
  }
});

test('a plan that calls several code steps "staged" is accepted as a code plan', async () => {
  const { validatePlan } = await import('../src/worker/index.ts');
  const plan: any = { size: 'medium', steps: ['code', 'check'], plan_markdown: 'Two steps.', done_when: 'It works.', outcome: 'staged', stages: [{ outcome: 'code', what: 'Stage 1' }, { outcome: 'code', what: 'Stage 2' }] };
  validatePlan(plan);
  assert.equal(plan.outcome, 'code'); assert.equal(plan.stages, undefined);
  const three: any = { ...plan, outcome: 'staged', stages: [{ outcome: 'decision', what: 'Report' }, { outcome: 'code', what: 'A' }, { outcome: 'code', what: 'B' }] };
  validatePlan(three);
  assert.deepEqual(three.stages.map((stage: any) => stage.outcome), ['decision', 'code']);
  assert.throws(() => validatePlan({ ...plan, outcome: 'staged', stages: [{ outcome: 'code', what: 'A' }, { outcome: 'decision', what: 'B' }] }), /invalid stages/);
});

test('code prompts require a decision when files will stay unchanged and the work is unfinished', async t => {
  const f = await fixture(t);
  const { promptFor } = await import('../src/worker/prompts.ts');
  const prompt = await promptFor(f.store, await f.store.getProject('trial'), f.task, 'code');
  assert.match(prompt, /If the requested work is already in the task copy, return the normal result/);
  assert.match(prompt, /Once the request is met, never ask about optional tuning or extra documentation\. List those ideas as notes in the summary\./);
  assert.match(prompt, /Otherwise, if you will leave the files unchanged, return \{"decision":/);
  assert.match(prompt, /Foreman stops any code run that ends with no file changes and no decision as 'The agent finished without changing anything\.'/);
  assert.doesNotMatch(prompt, /should plan normally/);
});

test('a report-first pilot request saves its four choices without code gates', async t => {
  const f = await fixture(t, 'foreman-0134: Can an agent run the owner check steps? Report first.');
  await f.start();
  const task = await f.state('decision');
  assert.equal(task.outcome, 'decision');
  assert.equal(task.decision.choices.length, 4);
  assert.ok(task.research.note.startsWith('research/'));
  assert.ok((await f.store.readNote(task.project, task.research.note)).content.includes(task.decision.report));
  assert.ok(!(await f.store.readEvents(task.id)).some(event => event.type === 'gate-started'));
  assert.deepEqual((await f.store.readRuns(task.id)).map(run => run.step), ['plan', 'code', 'review']);
});

test('scenario: foreman-0311 closes a report decision after a written answer without another agent run', async t => {
  const f = await fixture(t, 'foreman-0134 close-report');
  await f.start();
  const first = await f.state('decision');
  assert.equal(first.outcome, 'decision');
  const answered = await f.store.transition(first.id, 'choose', 'Keep the pilot report and review the handoff.');
  assert.ok(answered.ok);
  assert.equal(answered.task.state, 'queued');
  const task = await f.state('decision');
  assert.equal(task.outcome, 'code');
  const runCount = (await f.store.readRuns(task.id)).length;
  const choice = task.decision.choices.find(choice => choice.action === 'none')!;

  const closed = await f.store.transition(task.id, 'choose', choice.label + ' — ' + choice.effect);
  assert.ok(closed.ok);
  assert.equal(closed.task.stopping, true);
  const done = await f.state('done');
  assert.equal(done.result, task.decision.headline + '\n\n' + task.decision.report);
  assert.equal((await f.store.readRuns(task.id)).length, runCount);
  assert.equal((await f.store.readEvents(task.id)).filter(event => event.type === 'decision-needed').length, 2);
});

test('an impossible plan replans once before returning to the owner', async t => {
  const f = await fixture(t, 'plan-wrong review-needed');
  await f.start();
  const task = await f.state('plan-ready');
  assert.equal(task.plan, task.plan_problem.corrected_plan);
  const events = await f.store.readEvents(task.id);
  assert.equal(events.filter(event => event.type === 'replan').length, 1);
  assert.equal(events.filter(event => event.type === 'plan-problem').length, 2);
  assert.equal((await f.store.readRuns(task.id)).filter(run => run.step === 'code').length, 2);
});

test('scenario: db-0008 an already-done reply on a task with changes goes to checks', async t => {
  const f = await fixture(t, 'already-present', true);
  const branch = 'foreman/' + f.task.id, worktree = join(f.root, 'worktrees', 'trial', f.task.id);
  f.git('worktree', 'add', '-b', branch, worktree);
  const task = await f.store.updateTask(f.task.id, task => ({ ...task, branch, worktree, base: f.git('rev-parse', 'main') }));
  const count = () => unlandedFiles(f.repo, 'main', task, AbortSignal.timeout(5000));
  await writeFile(join(worktree, 'answer.js'), 'export const answer = 42;\n');
  assert.equal(await count(), 1);
  f.git('-C', worktree, 'commit', '-qam', 'Already implemented');
  assert.equal(await count(), 1);
  await f.start();
  const ready = await f.state('ready'), events = await f.store.readEvents(task.id);
  assert.equal(events.some(event => event.type === 'decision-needed'), false);
  assert.ok(ready.gates.some(gate => gate.status === 'passed'));
  assert.deepEqual(ready.options?.map(option => option.request), ['Use a number — Show 42.', 'Use words — Spell out the answer.']);
  await writeFile(join(f.repo, 'answer.js'), 'export const answer = 42;\n');
  f.git('commit', '-qam', 'Same result on main');
  assert.equal(await count(), 0);
});

for (const reply of ['decision', 'completed-summary']) test('scenario: foreman-0209 already-finished work goes to checks from a ' + reply, async t => {
  const f = await fixture(t, 'foreman-0209-' + reply, true);
  const branch = 'foreman/' + f.task.id, worktree = join(f.root, 'worktrees', 'trial', f.task.id);
  f.git('worktree', 'add', '-b', branch, worktree);
  const task = await f.store.updateTask(f.task.id, task => ({ ...task, branch, worktree, base: f.git('rev-parse', 'main') }));
  const count = () => unlandedFiles(f.repo, 'main', task, AbortSignal.timeout(5000));
  await writeFile(join(worktree, 'answer.js'), 'export const answer = 42;\n');
  assert.equal(await count(), 1);
  f.git('-C', worktree, 'commit', '-qam', 'Already implemented');
  assert.equal(await count(), 1);
  await f.start();
  const ready = await f.state('ready'), events = await f.store.readEvents(task.id);
  assert.equal(events.some(event => event.type === 'decision-needed'), false);
  assert.ok(ready.gates.some(gate => gate.status === 'passed'));
  assert.deepEqual(ready.options?.map(option => option.title) ?? [], reply === 'decision'
    ? ['Use a 15-second safety interval', 'Document what can still wake an idle worker'] : []);
  await writeFile(join(f.repo, 'answer.js'), 'export const answer = 42;\n');
  f.git('commit', '-qam', 'Same result on main');
  assert.equal(await count(), 0);
});

test('scenario: foreman-0209 a blocking question waits for the owner', async t => {
  const f = await fixture(t, 'foreman-0209-blocking-decision', true);
  await f.start();
  const waiting = await f.state('decision');
  assert.equal(waiting.needs_you, true);
  assert.match(waiting.decision.report, /needs your decision/);
  assert.equal(waiting.options?.length ?? 0, 0);
  await new Promise(resolve => setTimeout(resolve, 1100));
  const after = await f.store.getTask(f.task.id);
  assert.equal(after.state, 'decision');
  assert.equal(after.worker!.spent_ms, waiting.worker!.spent_ms);
});

for (const action of ['stop-here', 'finish-unlanded'] as const) test('scenario: db-0008 ' + (action === 'stop-here' ? 'stop here on a code decision with changes goes to checks' : 'a task finished without landing can go back to checks'), async t => {
  const f = await fixture(t, 'unlanded-decision', true);
  await f.start();
  const waiting = await f.state('decision');
  const codeRuns = async () => (await f.store.readRuns(waiting.id)).filter(run => run.step === 'code').length;
  const before = await codeRuns();
  assert.equal(waiting.unlanded, 1);
  assert.deepEqual(waiting.decision.choices.map(choice => choice.action), ['code', 'code']);
  const stop = await f.store.transition(waiting.id, action);
  assert.ok(stop.ok);
  if (action === 'finish-unlanded') {
    assert.equal(stop.task.state, 'done'); assert.equal(stop.task.unlanded, 1);
    const land = await f.store.transition(waiting.id, 'land');
    assert.ok(land.ok); assert.equal(land.task.state, 'queued');
  } else assert.equal(stop.task.state, 'queued');
  const ready = await f.state('ready');
  assert.ok(ready.gates.some((g: Gate) => g.status === 'passed'));
  assert.equal(await codeRuns(), before);
});

for (const request of ['report-decision', 'report-options']) test(request + ' waits for the owner', async t => {
  const f = await fixture(t, request, true);
  await f.start();
  const waiting = await f.state('decision');
  assert.equal(waiting.needs_you, true);
  assert.equal(waiting.decision.choices.length, 2);
  assert.equal(waiting.decision.choices[1].effect, 'Build it now');
  assert.equal(transition(waiting, 'choose', ' ').ok, false);
  const answer = await f.store.transition(waiting.id, 'choose', 'Run a pilot');
  assert.ok(answer.ok);
  assert.equal(answer.task.id, waiting.id);
  assert.equal(answer.task.state, 'queued');
  assert.equal(answer.event.type, 'decided');
  assert.match(answer.task.request, /Owner's decision: Run a pilot$/);
  const repeated = await f.state('decision');
  assert.match(repeated.circling_warning, /^Foreman is going in circles/);
  assert.equal(transition(repeated, 'choose', 'Build it now').ok, true);
  const stop = await f.store.transition(waiting.id, 'stop-here');
  assert.ok(stop.ok);
  assert.equal(stop.task.state, 'queued');
  assert.equal(stop.task.needs_you, false);
  assert.ok((await f.state('done')).result.includes(waiting.decision.report));
  assert.ok((await f.store.readEvents(waiting.id)).some(e => e.data.action === 'nothing-to-land'));
});
test('scenario: a pending restart lets queued work start while a command runs (new)', async t => {
  const f = await fixture(t, 'Fix answer.js', true, 'case "$PWD" in *-0001) touch .fake-setup-started; until test -f .fake-setup-continue; do sleep 0.05; done;; esac');
  liveScheduler(f.store, async () => ({ cores: 4, memory: 16 }));
  const worker = await f.start();
  const updater = new SelfUpdate(f.store, { enabled: false });
  const server = createServer(f.store, { worker, workerEnabled: false, selfUpdate: updater });
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  await until(async () => {
    const { worktree } = await f.store.getTask(f.task.id);
    return worktree && existsSync(join(worktree, '.fake-setup-started'));
  });
  const job = machineJobs(f.store).find(job => job.label === 'Task ' + f.task.id);
  assert.equal(job?.waiting, false);
  assert.equal(await updater.options.idle!(false), false);
  assert.equal(worker.live().paused, false);
  const queued = await f.store.createTask('trial', { title: 'Waiting task', request: 'Fix answer.js' });
  await f.store.updateTask(queued.id, task => ({ ...task, state: 'queued', plan_version: PLAN_VERSION, size: 'small', plan: 'Fix the answer.' }));
  await until(async () => worker.live().active.includes(queued.id), 5000);
  assert.equal(await updater.options.idle!(true), true);
  assert.equal(worker.live().paused, true);
  const { worktree } = await f.store.getTask(f.task.id);
  assert.equal(worktree, join(f.root, 'worktrees', 'trial', f.task.id));
  assert.deepEqual([...worker.live().active].sort(), [f.task.id, queued.id].sort());
  await writeFile(join(worktree, '.fake-setup-continue'), '');
  await f.state('ready');
  assert.equal((await f.store.readRuns(f.task.id)).filter(run => run.step === 'code').length, 1);
});

test('scenario: eight preparations start during a test, including setup for another project', async t => {
  const { store } = await fixture(t);
  liveScheduler(store, async () => ({ cores: 6, memory: 16 }));
  const signal = AbortSignal.timeout(5000);
  const releaseTest = await acquireBuildSlot('trial-check', signal, undefined, {
    shadow: { store, project: 'trial', kind: 'test' }, kind: 'task-check', project: 'trial',
  });
  const preparations = Array.from({ length: 8 }, async (_, index) => {
    const project = index === 7 ? 'other' : 'trial';
    const release = await acquireBuildSlot('prepare-' + index, signal, undefined, {
      shadow: { store, project, kind: 'prepare' }, kind: 'prepare', project, resource: 'prepare:' + project,
    });
    await release();
  });
  try {
    await Promise.all(preparations);
  } finally {
    await Promise.allSettled(preparations);
    await releaseTest();
  }
});

test('scenario: a pending restart holds new-scheduler checks until the hold clears', async t => {
  const { store } = await fixture(t);
  liveScheduler(store, async () => ({ cores: 4, memory: 16 }));
  checkAdmission.set(store.root, () => true);
  try {
    const signal = AbortSignal.timeout(5000);
    const options = { shadow: { store, project: 'trial', kind: 'test' as const }, checkScope: store.root };
    await assert.rejects(acquireBuildSlot('trial-check', signal, undefined, {
      ...options, rejectOnRestart: true,
    }), { status: 409 });
    const paused = Promise.withResolvers<void>();
    const ready = acquireBuildSlot('trial-check', signal, undefined, {
      ...options, onWait: reason => { if (reason.includes('restart')) paused.resolve(); },
    });
    void ready.then(release => { t.after(release); paused.reject(new Error('Check started before the restart hold cleared')); }, paused.reject);
    await paused.promise;
    checkAdmission.delete(store.root);
    const release = await ready;
    assert.deepEqual(machineJobs(store).map(job => [job.label, job.kind, job.waiting]), [['a build for trial-check', 'test', false]]);
    await release();
  } finally { checkAdmission.delete(store.root); }
});

test('scenario: an accepted task starts while queued checks spend no time budget', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  let cores = 4;
  const scheduler = liveScheduler(f.store, async () => ({ cores, memory: 16 }));
  const worker = await f.start();
  await f.state('ready');
  cores = 1.5;
  const hold = await acquireBuildSlot('other-check', AbortSignal.timeout(20000), undefined, {
    shadow: { store: f.store, project: 'other', kind: 'test' },
  });
  const queued = await f.store.createTask('trial', { title: 'Another change', request: f.task.request });
  try {
    await f.store.updateTask(queued.id, task => ({ ...task, state: 'queued', plan: f.task.plan, plan_version: PLAN_VERSION, size: 'small' }));
    await until(async () => (await f.store.getTask(queued.id)).state === 'checking' && scheduler.waitingTasks().includes(queued.id));
    const before = await f.store.getTask(queued.id);
    await f.store.updateTask(queued.id, task => ({ ...task, budget: { ...task.budget, minutes: (before.worker!.spent_ms + 500) / 60000 } }));
    await f.store.transition(f.task.id, 'accept');
    await until(async () => worker.live().active.includes(f.task.id) || (await f.store.getTask(f.task.id)).state === 'done', 5000);
    await new Promise(resolve => setTimeout(resolve, 600));
    const waiting = await f.store.getTask(queued.id);
    assert.equal(waiting.state, 'checking');
    assert.equal(waiting.worker?.spent_ms, before.worker?.spent_ms);
    await f.store.updateTask(queued.id, task => ({ ...task, budget: before.budget }));
  } finally { await hold(); }
  await f.state('done');
  await until(async () => (await f.store.getTask(queued.id)).state === 'ready');
  assert.equal((await f.store.readRuns(queued.id)).filter(run => run.step === 'code').length, 1);
});

test('scenario: a fix marked Land this first lands ahead of waiting quick and regular changes', async t => {
  const f = await fixture(t, 'fix-round');
  const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote);
  f.git('push', '-qu', 'origin', 'main');
  await f.store.writeProject({ ...await f.store.getProject('trial'), base: 'main',
    gates: { tests: 'node --test {files}', tests_full_at_landing: true },
  });
  liveScheduler(f.store, async () => ({ cores: 4, memory: 16 }));
  const ids: string[] = [];
  for (const [index, title] of ['Regular change', 'Quick change', 'Fix the landing checks'].entries()) {
    const task = index === 0 ? f.task : await f.store.createTask('trial', { title, request: 'Add a file' });
    const base = f.git('rev-parse', 'HEAD'), branch = 'foreman/' + task.id;
    const worktree = join(f.root, task.id);
    f.git('worktree', 'add', '-qb', branch, worktree, base);
    await writeFile(join(worktree, task.id + '.txt'), title);
    f.git('-C', worktree, 'add', '.');
    f.git('-C', worktree, 'commit', '-qm', title);
    await f.store.updateTask(task.id, current => ({ ...current, title, state: 'ready', base, branch, worktree, lane: index === 1 ? 'fast' : 'full' }));
    assert.ok((await f.store.transition(task.id, 'accept', undefined, undefined, { land_first: index === 2 })).ok);
    ids.push(task.id);
  }
  const landed: string[] = [];
  f.store.changes.on('transition', (task, event) => {
    if (event.data.action === 'landed') landed.push(task.id);
  });
  await f.start();
  await until(async () => landed.length === ids.length, 30_000);
  assert.deepEqual(landed, ids.toReversed());
  for (const id of ids) {
    assert.ok((await f.store.readEvents(id)).some(event => event.type === 'gate-started' && event.data.landing));
  }
});

test('scenario: the Tests gate keeps its active time across retries and gets its own extension', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const startSpent = 45 * 60000 - 100;
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: [], gates: { tests: 'sleep 0.3' } });
  await f.store.updateTask(f.task.id, task => ({ ...task, tests_spent_ms: startSpent }));
  await f.start();
  const stopped = await f.state('stuck');
  assert.equal(stopped.needs_you_reason, 'The Tests gate ran out of its time budget.');
  assert.ok(stopped.tests_spent_ms! >= startSpent + 100);
  assert.ok(stopped.worker?.result);

  assert.ok((await f.store.transition(f.task.id, 'retry')).ok);
  const retried = await f.state('stuck');
  assert.equal(retried.tests_spent_ms, stopped.tests_spent_ms);
  assert.deepEqual(retried.budget, stopped.budget);
  assert.equal(retried.worker?.spent_ms, stopped.worker?.spent_ms);

  const extended = await f.store.transition(f.task.id, 'more-budget');
  assert.ok(extended.ok);
  assert.equal(extended.task.tests_budget_minutes, 90);
  assert.deepEqual(extended.task.budget, stopped.budget);
  const ready = await f.state('ready');
  assert.ok(ready.tests_spent_ms! > retried.tests_spent_ms!);
  assert.equal(ready.worker?.spent_ms, stopped.worker?.spent_ms);
  assert.equal((await f.store.readRuns(ready.id)).filter(run => run.step === 'code').length, 1);

  const exhausted = extended.task.tests_budget_minutes! * 60000;
  const revised = transition({ ...ready, tests_spent_ms: exhausted }, 'request-changes', 'Revise the answer.');
  assert.ok(revised.ok);
  assert.deepEqual([revised.task.tests_spent_ms, revised.task.tests_budget_minutes], [undefined, undefined]);
  await f.store.writeProject({ ...await f.store.getProject('trial'), gates: { tests: 'node --test {files}', tests_full_at_landing: true } });
  await f.store.updateTask(ready.id, task => ({ ...task, tests_spent_ms: exhausted }));
  assert.ok((await f.store.transition(ready.id, 'accept')).ok);
  const done = await f.state('done');
  assert.equal(done.tests_spent_ms, exhausted);
  assert.ok((await f.store.readEvents(done.id)).some(event => event.type === 'gate-started' && event.data.gate === 'tests' && event.data.landing));
});

test('scenario: a release leaves room for other work and the owner can move a waiter to the front', async t => {
  const { store } = await fixture(t);
  const scheduler = liveScheduler(store, async () => ({ cores: 9, memory: 16 }));
  const signal = AbortSignal.timeout(5000);
  const release = await acquireBuildSlot('release', signal, undefined, {
    shadow: { store, project: 'trial', kind: 'release' }, kind: 'release',
  });
  const testJob = (label: string, onWait?: () => void) => acquireBuildSlot(label, signal, undefined, {
    shadow: { store, project: 'other', kind: 'test' }, label, onWait,
  });
  try {
    const first = await testJob('a check for other-0001');
    try {
      const waiting = Promise.withResolvers<void>();
      const order: string[] = [];
      const run = async (id: string) => {
        const finish = await testJob('a check for ' + id, waiting.resolve);
        order.push(id);
        await finish();
      };
      const older = run('other-0002');
      const newer = run('other-0003');
      await waiting.promise;
      assert.ok(scheduler.moveToFront('other-0003'));
      await first();
      await Promise.all([older, newer]);
      assert.deepEqual(order, ['other-0003', 'other-0002']);
    } finally { await first(); }
  } finally { await release(); }
});

test('scenario: large release and Build gate jobs start on a smaller Mac, with owner Try it protected', async t => {
  const { store } = await fixture(t);
  let pressure: 'normal' | 'warn' | 'critical' = 'normal';
  liveScheduler(store, async () => ({
    cores: pressure === 'normal' ? 1.7 : 0, memory: 8,
    ...(pressure !== 'normal' && { hold: pressure }),
    ...(pressure === 'critical' && { criticalHold: pressure }),
  }));
  const release = await acquireBuildSlot('release', AbortSignal.timeout(5000), undefined, {
    kind: 'release', shadow: { store, project: null, kind: 'release' },
  });
  await release();
  const releaseStart = reserveTryStart('trial-0001');
  const controller = new AbortController();
  t.after(() => { releaseStart(); controller.abort(); });
  const waiting = Promise.withResolvers<string>();
  const check = acquireBuildSlot('gate', AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]), undefined, {
    kind: 'task-check', shadow: { store, project: 'trial', kind: 'build' }, onWait: waiting.resolve,
  });
  assert.match(await Promise.race([waiting.promise, check.then(async finish => {
    await finish();
    throw new Error('The Build gate started before owner Try it.');
  })]), /Waiting for Try it to start/);
  pressure = 'critical';
  const tryWaiting = Promise.withResolvers<string>();
  const trying = acquireBuildSlot('trial-0001', AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]), undefined, {
    kind: 'try-owner', shadow: { store, project: 'trial', kind: 'build' }, onWait: tryWaiting.resolve,
  });
  assert.match(await Promise.race([tryWaiting.promise, trying.then(async finish => {
    await finish();
    throw new Error('Owner Try it started under critical memory pressure.');
  })]), /critical/);
  pressure = 'warn';
  const finish = await trying;
  try {
    assert.deepEqual(machineJobs(store).map(job => [job.label, job.kind, job.waiting]), [
      ['a build for gate', 'build', true],
      ['a build for trial-0001', 'build', false],
    ]);
  }
  finally { await finish(); }
  pressure = 'normal';
  releaseStart();
  await (await check)();
});

test('scenario: a busy Mac reading holds a new-scheduler check and says why', async t => {
  const { store } = await fixture(t);
  const controller = new AbortController();
  t.after(() => { controller.abort(); setSchedulerMachineReader(idleSchedulerReading); });
  setSchedulerMachineReader(async () => ({ cores: 0, memory: 16, hold: 'The Mac is busy (warn memory pressure).' }));
  const waiting = Promise.withResolvers<string>();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
  const check = acquireBuildSlot('check for trial-0001', signal, undefined, {
    kind: 'task-check', shadow: { store, project: 'trial', kind: 'test' }, onWait: waiting.resolve,
  });
  assert.match(await Promise.race([waiting.promise, check.then(async release => {
    await release();
    throw new Error('The check started while the Mac was busy.');
  })]), /busy/);
  setSchedulerMachineReader(idleSchedulerReading);
  const release = await check;
  try { assert.deepEqual(machineJobs(store).map(job => [job.task, job.kind, job.waiting]), [['trial-0001', 'test', false]]); }
  finally { await release(); }
});

test('scenario: an idle Mac reading starts a new-scheduler check at once', async t => {
  const { store } = await fixture(t);
  t.after(() => setSchedulerMachineReader(idleSchedulerReading));
  const release = await acquireBuildSlot('check for trial-0001', AbortSignal.timeout(5000), undefined, {
    kind: 'task-check', shadow: { store, project: 'trial', kind: 'test' },
    onWait: reason => assert.fail('The idle Mac reported a wait: ' + reason),
  });
  try { assert.deepEqual(machineJobs(store).map(job => [job.task, job.kind, job.waiting]), [['trial-0001', 'test', false]]); }
  finally { await release(); }
});

test('scenario: warn admits a plan and a task start while a test check waits', async t => {
  const { store, task } = await fixture(t);
  const signal = AbortSignal.timeout(5000);
  const warn = budgetFromReading({ pressure: 'warn', allowed: { cores: 0, memoryBytes: 0 } });
  const idle = { cores: 4, memory: 16 * 1024 ** 3, load: [0, 0, 0] };
  setSchedulerMachineReader(async () => warn);
  setMachineReader(() => ({ ...idle, pressure: 'warn', freePercent: 20 }));
  t.after(() => { setSchedulerMachineReader(idleSchedulerReading); setMachineReader(() => idle); });

  const finish = await admitLight('plan', 'plan for ' + task.id, signal,
    reason => assert.fail('The plan waited at warn with 20% free: ' + reason),
    undefined, { store, project: task.project, kind: 'plan' });
  try {
    const started: string[] = [];
    await admitTaskStarts(store, [{ ...task, state: 'planning' }], async task => { started.push(task.id); });
    assert.deepEqual(started, [task.id]);
    const waiting = Promise.withResolvers<string>();
    const check = acquireBuildSlot(task.id, signal, undefined, {
      kind: 'task-check', shadow: { store, project: task.project, kind: 'test' }, onWait: waiting.resolve,
    });
    assert.equal(await Promise.race([waiting.promise, check.then(async release => {
      await release();
      throw new Error('The test check started at warn.');
    })]), warn.hold);
    setSchedulerMachineReader(idleSchedulerReading);
    await (await check)();
  } finally {
    finish();
    finishTaskStart(store, task.id);
  }
});

test('scenario: changing resource readings produce one plain wait message per reason', async t => {
  const { store } = await fixture(t);
  let readings = 0;
  liveScheduler(store, async () => {
    readings++;
    return { cores: readings <= 3 ? -readings / 10 : 16, memory: readings <= 6 ? -readings / 10 : 16 };
  });
  const messages: string[] = [];
  const release = await acquireBuildSlot('check for trial-0001', AbortSignal.timeout(5000), undefined, {
    kind: 'task-check', shadow: { store, project: 'trial', kind: 'test' },
    onWait: reason => { messages.push(reason); },
  });
  await release();
  assert.deepEqual(messages, [
    'Waiting for a free core (the Mac is busy)',
    'Waiting for free memory (the Mac is busy)',
  ]);
});

test('scenario: consecutive failed machine readings send one outage notice and one recovery', async () => {
  let now = 0;
  let failure: string | undefined = 'Process list unavailable';
  const notices: { text: string; kind: string; recovered?: boolean }[] = [];
  const scheduler = new SchedulerAdmission({
    now: () => now,
    budget: async () => {
      if (failure) throw new Error(failure);
      return { cores: 4, memory: 16 };
    },
    notice: (text, kind, recovered) => { notices.push({ text, kind, recovered }); },
  });
  const needs = { cores: 1, memory: 1, rank: 2 };
  scheduler.register('build', 'Release build', needs).start();
  const job = scheduler.register('job', 'Waiting check', needs);

  await job.poll();
  assert.match(scheduler.readingError() ?? '', /Process list unavailable/);
  assert.equal(job.claim(), false);
  failure = undefined;
  await job.poll();
  assert.equal(scheduler.readingError(), undefined);
  assert.deepEqual(notices, []);

  now = 5_000;
  failure = 'Process list unavailable';
  await job.poll();
  now += 119_999;
  failure = 'Process list timed out';
  await job.poll();
  assert.match(scheduler.readingError() ?? '', /Process list timed out/);
  assert.equal(job.claim(), false);
  assert.deepEqual(notices, []);

  now++;
  await Promise.all([job.poll(), job.poll()]);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].kind, 'machine-reading');
  assert.ok(notices[0].text.includes(new Date(5_000).toLocaleString()));
  assert.match(notices[0].text, /Waiting check/);
  assert.doesNotMatch(notices[0].text, /Release build/);

  now += 120_000;
  failure = 'Memory reading unavailable';
  await job.poll();
  assert.equal(notices.length, 1);
  failure = undefined;
  await job.poll();
  await job.poll();
  assert.equal(scheduler.readingError(), undefined);
  assert.deepEqual(notices.slice(1), [{ text: 'Machine readings are back.', kind: 'machine-reading', recovered: true }]);
  assert.equal(job.claim(), true);
});

test('scenario: an idle scheduler warns once after a missed reading', async () => {
  let now = 0;
  const notices: string[] = [];
  let visible: string | undefined;
  const scheduler = new SchedulerAdmission({
    now: () => now,
    budget: async () => {
      if (now === 0) throw new Error('machine reading unavailable');
      return { cores: 0, memory: 16 };
    },
    notice: text => { notices.push(text); visible = text; },
    clearNotice: () => { visible = undefined; },
  });
  const job = scheduler.register('job', 'Waiting check', { cores: 1, memory: 1, rank: 2 });
  assert.equal(await job.poll(), 'new');
  assert.deepEqual(notices, []);
  now = 120_000;
  assert.equal(await job.poll(), 'new');
  assert.match(notices[0], /two minutes.*Waiting check.*Waiting for a free core \(the Mac is busy\)/);
  now = 600_000;
  assert.equal(await job.poll(), 'new');
  assert.equal(notices.length, 1);
  assert.equal(visible, notices[0]);
  job.start();
  assert.equal(visible, undefined);
});

test('scenario: ten minutes of all work held by memory pressure sends one notice and recovery', async () => {
  let now = 0;
  const warn = budgetFromReading({ pressure: 'warn', allowed: { cores: 0, memoryBytes: 0 } });
  let budget = warn;
  const notices: { text: string; recovered?: boolean }[] = [];
  const scheduler = new SchedulerAdmission({
    now: () => now,
    budget: async () => budget,
    notice: (text, kind, recovered) => { if (kind === 'machine-hold') notices.push({ text, recovered }); },
  });
  const needs = { cores: 1, memory: 1, rank: 2 } as const;
  const running = scheduler.register('running', 'Running check', needs);
  running.start();
  const waiting = scheduler.register('waiting', 'Waiting check', needs);
  await waiting.poll();
  now += 600_000;
  await waiting.poll();
  assert.deepEqual(notices, []);
  running.finish();
  await waiting.poll();
  now += 599_999;
  await waiting.poll();
  assert.deepEqual(notices, []);
  now++;
  await waiting.poll();
  now += 600_000;
  await waiting.poll();
  assert.deepEqual(notices, [{ text: 'Foreman has held all waiting work for 10 minutes because the Mac is under warn memory pressure. Waiting: Waiting check.', recovered: undefined }]);
  budget = { cores: 4, memory: 16 };
  await waiting.poll();
  await waiting.poll();
  assert.deepEqual(notices.slice(1), [{ text: 'Work can start again: the memory pressure eased or a job started.', recovered: true }]);
});

test('scenario: a sensitive landing conflict directs the owner to Merge review', async t => {
  const f = await fixture(t, 'Fix answer.js plan-files');
  await f.store.writeProject({ ...await f.store.getProject('trial'), gates: { sensitive: ['answer'] } });
  const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  await f.start();
  await f.state('ready');
  await writeFile(join(f.repo, 'answer.js'), 'export const answer = 7;\n');
  f.git('add', '.'); f.git('commit', '-qm', 'Conflicting newer work', '-m', 'Foreman task trial-0099'); f.git('push', '-q');
  await f.store.transition(f.task.id, 'accept');
  const stuck = await f.state('stuck');
  assert.equal(stuck.merge_with, 'trial-0099');
  assert.match(stuck.needs_you_reason, /trial-0099.*marked sensitive.*Open Merge review below/);
});

for (const mode of ['worktree only', 'cached packages', 'changed packages']) test(`scenario: setup with ${mode} takes the same-project test lane only for an install`, async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  let cores = 4;
  liveScheduler(f.store, async () => ({ cores, memory: 16 }));
  const installs = join(f.root, 'installs');
  if (mode !== 'worktree only') {
    const project = { ...await f.store.getProject('trial'), prepare: { install_command: `mkdir -p node_modules; echo install >> '${installs}'` } };
    await f.store.writeProject(project);
    await writeFile(join(f.repo, '.gitignore'), '.fake-*\nnode_modules/\n');
    await writeFile(join(f.repo, 'package-lock.json'), '{}\n');
    f.git('add', '.gitignore', 'package-lock.json');
    f.git('commit', '-qm', 'Add package lock');
    const seed = join(f.root, 'seed');
    f.git('worktree', 'add', '--detach', seed);
    const { prepareCopy } = await import('../src/worker/preparation.ts');
    await prepareCopy(f.store, project, seed);
    if (mode === 'changed packages') {
      await writeFile(join(f.repo, 'package-lock.json'), '{"lockfileVersion":3}\n');
      f.git('commit', '-qam', 'Change package lock');
    }
  }
  cores = mode === 'changed packages' ? 2.5 : 1.5;
  const release = await acquireBuildSlot('trial-check', AbortSignal.timeout(10000), undefined, {
    kind: 'task-check', project: 'trial', label: 'a check for Trial', shadow: { store: f.store, project: 'trial', kind: 'test' },
  });
  try {
    await f.start();
    const waiting = 'Waiting for a free core (the Mac is busy)';
    const events = await until(async () => {
      const events = await f.store.readEvents(f.task.id);
      return events.some(event => event.text === waiting) && events;
    }, 15000);
    assert.equal((await f.store.getTask(f.task.id)).state, mode === 'changed packages' ? 'running' : 'checking');
    if (mode !== 'worktree only') assert.equal(await readFile(installs, 'utf8'), 'install\n');
    if (mode !== 'changed packages') assert.ok(!events.some(event => event.text.includes('after the test run')));
  } finally { await release(); }
  await f.state('ready');
  if (mode === 'changed packages') assert.equal(await readFile(installs, 'utf8'), 'install\ninstall\n');
});

test('scenario: the worker merges a base that moved while the final check was waiting', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-qu', 'origin', 'main');
  const check = join(f.root, 'checked');
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: [
    `echo checked >> '${check}'; test -f upstream.txt && ${process.execPath} --test answer.test.js`,
  ] });
  liveScheduler(f.store, async () => ({ cores: 1.5, memory: 16 }));
  const release = await acquireBuildSlot('trial-check', AbortSignal.timeout(10000), undefined, {
    kind: 'task-check', project: 'trial', label: 'a check for Trial', shadow: { store: f.store, project: 'trial', kind: 'test' },
  });
  let advanced: string;
  try {
    await f.start();
    await until(async () => (await f.store.readEvents(f.task.id)).some(event => event.text === 'Waiting for a free core (the Mac is busy)'));
    const checking = await f.store.getTask(f.task.id);
    assert.equal(checking.state, 'checking');
    await writeFile(join(checking.worktree!, '.gitignore'), '.fake-*\nlocal.tmp\n');
    await writeFile(join(f.repo, '.gitignore'), '.fake-*\nlocal.tmp\n');
    await writeFile(join(f.repo, 'upstream.txt'), 'already on main');
    f.git('add', '.gitignore', 'upstream.txt'); f.git('commit', '-qm', 'Advance main'); f.git('push', '-q');
    advanced = f.git('rev-parse', 'HEAD');
  } finally { await release(); }
  const ready = await f.state('ready');
  assert.equal(ready.base, advanced);
  assert.equal(await readFile(join(ready.worktree, 'upstream.txt'), 'utf8'), 'already on main');
  assert.equal(await readFile(check, 'utf8'), 'checked\n');
  assert.ok((await f.store.transition(ready.id, 'accept')).ok);
  await f.state('done');
  const events = await f.store.readEvents(ready.id);
  const wait = events.findIndex(event => event.text === 'Waiting for a free core (the Mac is busy)');
  const merge = events.findIndex(event => event.type === 'check-merge');
  assert.equal(events.filter(event => event.type === 'hiccup-retried' && event.data.hiccup === 'base-moved').length, 1);
  assert.ok(merge > wait && events.slice(wait + 1, merge).some(event => event.type === 'committed' && event.text === 'Saved the remaining changes in a local commit.'));
  assert.equal(events.filter(event => event.type === 'check-passed').length, 1);
  assert.ok(!events.some(event => event.type === 'check-failed' || event.type === 'stuck'));
});

for (const mode of ['stable', 'exhausted', 'queued landings'] as const) test('scenario: final checks on a moving base — ' + mode, async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote);
  f.git('push', '-qu', 'origin', 'main');
  const checkpoint = join(f.root, 'check-count');
  await writeFile(checkpoint, '0');
  await f.store.writeProject({ ...await f.store.getProject('trial'), base: 'main', checks: [
    `if ! test -f '${f.root}/finish' && grep -q 'answer = 42' answer.js; then n=$(cat '${checkpoint}'); n=$((n+1)); echo "$n" > '${checkpoint}'; while ! test -f '${f.root}/release-'"$n"; do sleep 0.05; done; fi`,
  ] });
  await f.store.writeSettings({ ...await f.store.readSettings(), landing_batch_size: 1 });
  const events = () => f.store.readEvents(f.task.id);
  const refreshes = async () => (await events()).filter(event => event.type === 'hiccup-retried' && event.data.hiccup === 'base-moved');
  const advance = async (n: number) => {
    await writeFile(join(f.repo, `upstream-${n}.txt`), 'New work');
    f.git('add', `upstream-${n}.txt`);
    f.git('commit', '-qm', `Advance main ${n}`);
    f.git('push', '-q');
    await writeFile(join(f.root, `release-${n}`), '');
  };
  const check = (n: number) => until(async () => Number(await readFile(checkpoint, 'utf8')) === n, 20_000);
  const release = (n: number) => writeFile(join(f.root, `release-${n}`), '');
  await f.start();
  for (const n of [1, 2]) { await check(n); await advance(n); }
  await check(3);
  assert.equal((await refreshes()).length, 2);
  assert.match((await refreshes())[1].text, /refresh 2 of 2/);
  if (mode === 'stable') {
    await release(3);
  } else if (mode === 'exhausted') {
    await advance(3);
    await check(4);
    await advance(4);
    const stopped = await f.state('stuck');
    assert.equal(stopped.needs_you, true);
    assert.match(stopped.needs_you_reason, /main advanced from .*Advance main 4.*refreshed 3 times this attempt/);
    assert.ok((await f.store.transition(f.task.id, 'retry')).ok);
    await check(5);
    await advance(5);
    await check(6);
    assert.match((await refreshes()).at(-1)!.text, /refresh 1 of 2/);
    await advance(6);
    await check(7);
    assert.match((await refreshes()).at(-1)!.text, /refresh 2 of 2/);
    await release(7);
    assert.equal((await f.store.readRuns(f.task.id)).filter(run => run.step === 'code').length, 1);
  } else {
    const queueLanding = async (n: number, paused: boolean) => {
      const task = await f.store.createTask('trial', { title: `Land change ${n}`, request: 'Add a file' });
      const branch = 'foreman/' + task.id, worktree = join(f.root, `landing-${n}`);
      const base = f.git('rev-parse', 'HEAD');
      f.git('worktree', 'add', '-qb', branch, worktree, base);
      await writeFile(join(worktree, `landing-${n}.txt`), 'Already approved');
      f.git('-C', worktree, 'add', '.');
      f.git('-C', worktree, 'commit', '-qm', `Land change ${n}`);
      await f.store.updateTask(task.id, current => ({ ...current, state: 'landing', base, branch, worktree,
        landing_queued_at: new Date().toISOString(), landing: { checks_pending: false },
        worker: paused ? { epoch: task.id, spent_ms: 0, tokens: 0,
          landing_network_retry: { at: Date.now() + 120_000, attempts: 1 } } : undefined,
      }));
      return task.id;
    };
    const earlier = [await queueLanding(1, true), await queueLanding(2, true)];
    await advance(3);
    const waiting = await until(async () => {
      const task = await f.store.getTask(f.task.id);
      const history = await events();
      return history.some(e => e.type === 'base-check-wait') && task;
    }, 20_000);
    assert.equal(waiting.state, 'checking');
    assert.equal(waiting.needs_you, false);
    for (const id of earlier) {
      assert.equal(Number(await readFile(checkpoint, 'utf8')), 3);
      await f.store.updateTask(id, task => ({ ...task, worker: undefined }));
      await until(async () => (await f.store.getTask(id)).state === 'done', 20_000);
    }
    await check(4);
    const checking = await f.store.getTask(f.task.id);
    const finalBase = f.git('ls-remote', 'origin', 'main').split(/\s/)[0];
    assert.equal(checking.base, finalBase);
    for (const n of [1, 2]) assert.equal(await readFile(join(checking.worktree!, `landing-${n}.txt`), 'utf8'), 'Already approved');
    const later = await queueLanding(3, false);
    await release(4);
    const ready = await f.state('ready');
    assert.equal(ready.base, finalBase);
    assert.equal((await f.store.getTask(later)).state, 'landing');
    await writeFile(join(f.root, 'finish'), '');
    assert.ok((await f.store.transition(ready.id, 'accept')).ok);
    const landed = await f.state('done');
    await until(async () => (await f.store.getTask(later)).state === 'done', 20_000);
    const newer = await f.store.getTask(later);
    assert.equal(f.git('merge-base', landed.landed_commit!, newer.landed_commit!), landed.landed_commit);
    return;
  }
  const ready = await f.state('ready');
  assert.equal(ready.base, f.git('ls-remote', 'origin', 'main').split(/\s/)[0]);
});

test('scenario: project chat reports the test queue while a read-only question skips preparation', async t => {
  const f = await fixture(t, 'unused', false, 'touch .fake-prepared');
  await f.store.transition(f.task.id, 'cancel');
  const { acquireBuildSlot } = await import('../src/worker/build-queue.ts');
  let cores = 4;
  liveScheduler(f.store, async () => ({ cores, memory: 16 }));
  const release = await acquireBuildSlot('trial-previous', new AbortController().signal, undefined, {
    shadow: { store: f.store, project: 'trial', kind: 'test', parallelFiles: 2 },
    kind: 'task-check', project: 'trial', label: 'a check for trial-previous',
  });
  const replies = async (id: string) => (await f.store.readChat('project', 'trial')).find(m => m.role === 'agent' && m.reply_to === id);
  let editId: string;
  try {
    await f.start();
    for (const text of [
      'what is the workflow for a ticket',
      "What is the typical workflow for a ticket? I'd like to consider a UI to go\nthrough the steps. Don't build this yet, ideate and report back",
    ]) {
      const question = await f.store.sendChat('project', 'trial', text);
      const answer = await until(() => replies(question.message.id), 15000);
      assert.equal(answer.state, 'answered');
      assert.equal(await f.store.readChatSession('trial'), undefined);
      assert.equal(f.git('worktree', 'list', '--porcelain').includes('/trial/chat'), false);
      assert.equal(existsSync(join(f.repo, '.fake-prepared')), false);
    }

    const waiting: string[] = [];
    f.store.changes.on('change', change => {
      const message = change.chat?.message;
      if (message?.waiting_reason?.startsWith('Waiting for a test run')) waiting.push(message.waiting_reason);
    });
    cores = 1.5;
    const edit = await f.store.sendChat('project', 'trial', 'Fix answer.js to return 42.');
    editId = edit.message.id;
    await until(async () => (await f.store.readChat('project', 'trial')).some(m => m.id === editId && m.waiting_reason?.startsWith('Waiting for a test run')), 15000);
    assert.deepEqual(waiting, ['Waiting for a test run to finish (usually about 6 minutes).']);
    assert.equal(await replies(editId), undefined);
  } finally { await release(); }
  assert.equal((await until(() => replies(editId), 15000)).state, 'answered');
});

test('scenario: a small plan waits for approval when the owner chose Full process', async t => {
  const { store, task: automatic } = await fixture(t);
  const owner = await store.createTask('trial', { title: 'Fix the answer', request: automatic.request, lane: 'full' });
  for (const [task, expected] of [[owner, 'plan-ready'], [automatic, 'queued']] as const) {
    assert.equal(task.lane, 'full');
    assert.ok((await store.transition(task.id, 'start-planning')).ok);
    await store.updateTask(task.id, current => ({ ...current, size: 'small' }));
    assert.ok((await store.transition(task.id, 'plan-ready')).ok);
    assert.equal((await store.getTask(task.id)).state, expected);
  }
});

test('scenario: an ordered suggestion waits for landing and asks for approval even for a small plan', async t => {
  const f = await fixture(t);
  const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-qu', 'origin', 'main');
  const initial = f.git('rev-parse', 'HEAD');
  const earlier = join(f.root, 'earlier-copy');
  f.git('worktree', 'add', '--detach', earlier, initial);
  await writeFile(join(earlier, 'landed.txt'), 'earlier task');
  f.git('-C', earlier, 'add', 'landed.txt'); f.git('-C', earlier, 'commit', '-qm', 'Earlier task');
  const commit = f.git('-C', earlier, 'rev-parse', 'HEAD');
  const first = await f.store.createTask('trial', { title: 'First suggestion', request: '' },
    task => ({ ...task, state: 'done', unlanded: 1 }));
  const legacy = await f.store.createTask('trial', { title: 'Already finished', request: '' },
    task => ({ ...task, state: 'done', branch: `foreman/${task.id}` }));
  await f.store.updateTask(f.task.id, task => ({ ...task, after: [first.id, legacy.id],
    suggested_from: { source: 'test', index: 1, selection: '[[], "ordered", null, null]', position: 2, total: 2 } }));
  await f.start();
  await until(async () => (await f.store.getTask(f.task.id)).after?.join() === first.id);
  assert.equal((await f.store.getTask(f.task.id)).state, 'inbox');
  assert.deepEqual(await f.store.readRuns(f.task.id), []);
  assert.equal((await f.store.getTask(f.task.id)).worktree, undefined);
  await f.store.updateTask(first.id, task => ({ ...task, unlanded: undefined, landed_commit: commit }));
  await until(async () => (await f.store.readEvents(f.task.id)).some(event => event.text === `Waiting for ${first.id} to reach main before starting this task.`));
  assert.equal((await f.store.getTask(f.task.id)).worktree, undefined);
  f.git('-C', earlier, 'push', '-q', 'origin', 'HEAD:main');
  const planned = await f.state('plan-ready');
  assert.equal(planned.size, 'small');
  assert.equal(f.git('rev-parse', 'main'), initial);
  assert.equal(planned.base, commit);
  assert.equal(await readFile(join(planned.worktree, 'landed.txt'), 'utf8'), 'earlier task');
  assert.equal(planned.after, undefined);
  assert.deepEqual((await f.store.readRuns(f.task.id)).map(run => run.step), ['plan']);
});
