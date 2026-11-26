import './process-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile, readFile, readdir, realpath, rm, chmod, mkdir, lstat, symlink } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createServer } from '../src/server/app.ts';
import { SelfUpdate } from '../src/server/self-update.ts';
import { StuckOperator } from '../src/server/operator.ts';
import { TryManager } from '../src/worker/try.ts';
import type { Gate, Screenshot } from '../src/core/types.ts';
import { ForemanStore, ownerResponses, type Action } from '../src/core/index.ts';
import { stuckReason } from '../src/core/stuck-reasons.ts';
import { transition } from '../src/core/transitions.ts';
import { mergeReviewDiff, taskDiff } from '../src/server/diff.ts';
import { pushProblem } from '../src/worker/build-errors.ts';
import { PLAN_VERSION, claimedWritePaths } from '../src/worker/managed-paths.ts';
import { Worker, expectedMinutes, overlapHold, problemLines } from '../src/worker/index.ts';
import { unlandedFiles } from '../src/worker/git.ts';
import { readMachine, setMachineReader } from '../src/worker/machine.ts';
import { requiredGates, gateCommand } from '../src/worker/config.ts';
import { createFeature, featureAction } from '../src/server/features.ts';
import { buildDetails } from '../src/server/builds.ts';

async function until(check: () => Promise<any>, timeout = 60000): Promise<any> {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await check(); if (value) return value; await new Promise(r => setTimeout(r, 25)); }
  throw new Error('Timed out waiting for worker outcome');
}
async function fixture(t: any, request = 'Fix answer.js', queued = false, setup = '', from_branch?: string) {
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
  const store = await ForemanStore.open(join(root, 'data'), { watch: false });
  await store.writeProject({ id: 'trial', name: 'Trial', fast_lane: { off: true }, repo, subdir: '', setup, checks: [`${process.execPath} --test`], agent: 'codex', rules: 'Keep the change small.', plan_critic: false });
  const settings = await store.readSettings();
  await store.writeSettings({ ...settings, projects: ['trial'], concurrency: 2, model_rules: { plan: { agent: 'claude', model: '' }, execute: { agent: 'codex', model: '' }, review: { agent: 'claude', model: '' } }, worker: { worktree_root: join(root, 'worktrees'), stagger_ms: 0, poll_ms: 25, executables: { claude: { command: process.execPath, args: [fileURLToPath(new URL('./fixtures/agent.mjs', import.meta.url))] }, codex: { command: process.execPath, args: [fileURLToPath(new URL('./fixtures/agent.mjs', import.meta.url))] } } } });
  await store.noteAllowance('codex', { percent: 0, checked: Date.now(), source: 'probe' });
  let task = await store.createTask('trial', { title: 'Fix the answer', request, from_branch });
  if (queued) task = await store.updateTask(task.id, task => ({ ...task, state: 'queued', plan_version: PLAN_VERSION, size: 'small', plan: 'Fix the answer.\n\n## Done when\nThe test passes.' }));
  const workers: Worker[] = [];
  const start = async (paused = false, options?: ConstructorParameters<typeof Worker>[1]) => { const worker = new Worker(store, options); workers.push(worker); if (paused) await worker.pauseWhenIdle(); await worker.start(); return worker; };
  t.after(async () => { for (const worker of workers) await worker.stop(); store.close(); await rm(root, { recursive: true, force: true }); });
  const state = (wanted: string) => until(async () => {
    const current = await store.getTask(task.id);
    if (current.state === 'stuck' && wanted !== 'stuck') throw new Error('Worker task became stuck');
    return current.state === wanted && current;
  }).catch(async error => { throw new Error(`${error.message}; wanted ${wanted}: ${JSON.stringify(await store.getTask(task.id))}; events: ${JSON.stringify(await store.readEvents(task.id))}`); });
  return { root, repo, store, task, start, state, git };
}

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

  await store.writeSettings({ ...await store.readSettings(), concurrency: 1 });
  assert.ok(scans.callCount() > initialScans, 'a settings change wakes the worker immediately');
  assert.equal(await worker.pauseWhenIdle(), true);
  assert.equal(proposalReads(), 1, 'a new pass skips already settled proposals');
});

async function ownerCount(f: Awaited<ReturnType<typeof fixture>>) {
  const events = await f.store.readEvents(f.task.id);
  return events.filter(event => !event.data.auto && ownerResponses.includes(event.data.action as Action)).length;
}

for (const request of ['sandbox-blocked-plan', 'sandbox-blocked-code', 'sandbox-prose', 'sandbox-summary']) test('scenario: db-0009 sandbox limit stops as Stuck, not a decision — ' + request, async t => {
  const f = await fixture(t, request, request !== 'sandbox-blocked-plan');
  await f.start();
  const task = await f.state('stuck');
  assert.match(task.needs_you_reason, /^The agent's sandbox stopped it: .*\.git\/objects/);
  assert.equal(task.result, '### What went wrong\n\n' + task.needs_you_reason);
  assert.equal(task.decision, undefined);
  assert.ok(!(await f.store.readEvents(task.id)).some(event => event.type === 'decision-needed'));
});

test('scenario: a product decision about location permission reaches Decide', async t => {
  const f = await fixture(t, 'nearby-birds-decision', true);
  await f.start();
  const task = await f.state('decision');
  assert.deepEqual(task.decision.choices.map((choice: { label: string }) => choice.label), ['Choose a location', 'Show all birds']);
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

test('scenario: ibird-0038 adopts the generated lock and checks the answered dependency decision', async t => {
  const f = await fixture(t, 'ibird-0038');
  await f.start();
  const planned = await f.state('plan-ready');
  // pod install rewrites the tracked Podfile.lock; Foreman restores it, saves the generated one and stops.
  await mkdir(join(f.repo, 'ios'));
  await writeFile(join(f.repo, 'ios/Podfile'), '# Stub');
  await writeFile(join(f.repo, 'ios/Podfile.lock'), 'PODS-A');
  await writeFile(join(f.repo, '.gitignore'), '.fake-*\nPods/\n');
  f.git('add', '.'); f.git('commit', '-qm', 'Add CocoaPods');
  // As in ibird-0038, the owner makes the bump in a terminal and commits it on the task branch.
  f.git('-C', planned.worktree, 'merge', '-q', '--ff-only', 'main');
  await f.store.updateTask(f.task.id, task => ({ ...task, base: f.git('rev-parse', 'main') }));
  await writeFile(join(planned.worktree, 'package.json'), JSON.stringify({ type: 'module', dependencies: { expo: '1.2.3' } }));
  f.git('-C', planned.worktree, 'commit', '-qam', 'Bump Expo');
  await f.store.writeProject({ ...await f.store.getProject('trial'),
    prepare: { pod_command: 'mkdir -p Pods; printf PODS-B > Podfile.lock; cp Podfile.lock Pods/Manifest.lock' },
    checks: ["node -e \"process.exit(require('./package.json').dependencies?.expo === '1.2.3' ? 0 : 1)\""],
  } as any);
  await f.store.transition(f.task.id, 'approve');
  const stop = await f.state('stuck');
  assert.match(stop.needs_you_reason, /^Couldn't get the project ready:[\s\S]*Podfile\.lock does not match its dependencies/);
  assert.equal(await readFile(join(dirname(await f.store.taskFile(f.task.id)), 'podfile-lock-from-pod-install.lock'), 'utf8'), 'PODS-B');
  const trying = new TryManager(f.store);
  try { await new StuckOperator(f.store, trying).tick(); } finally { await trying.close(); }
  const first = await f.state('decision');
  await f.store.transition(f.task.id, 'choose', 'Check the branch.');
  const ready = await f.state('ready'), events = await f.store.readEvents(ready.id);
  assert.equal(events.filter(event => event.type === 'operator-repair' && event.data.auto && event.data.action === 'accept-lock').length, 1);
  assert.match(f.git('-C', ready.worktree, 'log', '--format=%s', `${stop.base}..HEAD`), /^Accept CocoaPods Podfile\.lock rewritten by pod install$/m);
  assert.equal(f.git('-C', ready.worktree, 'show', 'HEAD:ios/Podfile.lock'), 'PODS-B');
  assert.ok(events.some(event => event.type === 'ask-default' && event.data.ask?.default === 'checks' && !event.data.ask.copy.dirty));
  assert.ok((await f.store.readNote(ready.project, first.research.note)).content.includes(first.decision.report));
  assert.equal((await f.store.readRuns(ready.id)).filter(run => run.step === 'review').length, 2); // First decision and code review gate.
  assert.equal(ready.research?.note, undefined);
  assert.equal(ready.agent_note, undefined);
  assert.equal(ready.report_finding, undefined);
  assert.ok(ready.gates.some(gate => gate.status === 'passed'));
  assert.equal(await ownerCount(f), 2);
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

test('scenario: ibird-0039 npm upgrade pins a pod out of range', async t => {
  const f = await fixture(t, 'ibird-0039');
  const fixtures = join(import.meta.dirname, 'fixtures', 'pods');
  const ios = join(f.repo, 'ios'), bin = join(f.root, 'bin');
  await mkdir(ios); await mkdir(bin);
  await writeFile(join(f.repo, '.gitignore'), '.fake-*\nPods/\nnode_modules/\n');
  await writeFile(join(f.repo, 'package-lock.json'), '{}\n');
  await writeFile(join(ios, 'Podfile'), await readFile(join(fixtures, 'Podfile')));
  await writeFile(join(ios, 'Podfile.lock'), await readFile(join(fixtures, 'Podfile.lock.before')));
  await writeFile(join(ios, 'project.pbxproj'), 'original\n');
  f.git('add', '.'); f.git('commit', '-qm', 'Fixture locks');
  const originalPath = process.env.PATH;
  process.env.PATH = bin + ':' + originalPath;
  t.after(() => { process.env.PATH = originalPath; });
  await writeFile(join(bin, 'npm'), `#!/bin/sh
echo '{"changed":true}' > package-lock.json
`, { mode: 0o755 });
  const calls = join(f.root, 'pod-calls');
  await writeFile(join(bin, 'pod'), `#!/bin/sh
printf '%s\n' "$*" >> '${calls}'
mkdir -p Pods
case "$*" in
  "install")
    if test -f ../node_modules/posthog-react-native/posthog-react-native.podspec && grep -q 3.92.7 Podfile.lock; then
      printf '[!] CocoaPods could not find compatible versions for pod "PostHog":\n  In snapshot (Podfile.lock):\n    PostHog (= 3.92.7)\n' >&2
      exit 1
    fi ;;
  "update PostHog --no-repo-update")
    cp '${join(fixtures, 'Podfile.lock.after')}' Podfile.lock
    printf churn > project.pbxproj ;;
  *) exit 2 ;;
esac
cp Podfile.lock Pods/Manifest.lock
`, { mode: 0o755 });
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: ['cmp ios/Podfile.lock ios/Pods/Manifest.lock'], prepare: {
    install_command: `mkdir -p node_modules; if grep -q 2.13.3 package.json; then mkdir -p node_modules/posthog-react-native; cp '${join(fixtures, 'posthog-react-native.podspec')}' node_modules/posthog-react-native/; fi`,
  } });
  await f.start();
  const planned = await f.state('plan-ready');
  assert.match(planned.plan, /Native dependencies[\s\S]*PostHog 3\.92\.7/);
  await f.store.transition(f.task.id, 'approve');
  const ready = await f.state('ready');
  assert.equal(await ownerCount(f), 1);
  assert.deepEqual((await readFile(calls, 'utf8')).trim().split('\n'), ['install', 'update PostHog --no-repo-update']);
  assert.match(f.git('-C', ready.worktree, 'show', 'HEAD:ios/Podfile.lock'), /PostHog \(3\.98\.1\)/);
  assert.equal(await readFile(join(ready.worktree, 'ios/project.pbxproj'), 'utf8'), 'original\n');
  const change = /PostHog \(ios\) \| 3\.92\.7 \| 3\.98\.1 \| posthog-react-native .* requires ~> 3\.98\.1/;
  assert.match(ready.result, change);
  assert.match(f.git('-C', ready.worktree, 'show', '-s', '--format=%B', 'HEAD'), change);
  const since = f.git('-C', ready.worktree, 'rev-parse', 'HEAD^');
  const diff = await taskDiff(f.store, ready, { since });
  assert.equal(diff.pods?.find(pod => pod.pod === 'PostHog')?.from, '3.92.7');
  assert.doesNotMatch(diff.diff, /diff --git a\/package\.json/);
});

test('scenario: the owner finishes the work in a terminal and retries once', async t => {
  const f = await fixture(t, 'no-change', true); await f.start();
  const task = await f.state('stuck');
  await writeFile(join(task.worktree, 'answer.js'), 'export const answer = 42;\n');
  execFileSync('git', ['-C', task.worktree, 'commit', '-qam', 'Finish the answer']);
  await f.store.transition(task.id, 'retry'); await f.state('ready');
  assert.equal(await ownerCount(f), 1);
});

test('scenario: a preparation failure followed by one retry reaches Ready without another agent run', async t => {
  const f = await fixture(t, 'Fix answer.js', true, 'test -f .fake-prepared');
  await f.start();
  const task = await f.state('stuck');
  assert.match(task.needs_you_reason, /^Couldn't get the project ready:/);
  const runs = await f.store.readRuns(task.id);
  await writeFile(join(task.worktree, 'answer.js'), 'export const answer = 42;\n');
  f.git('-C', task.worktree, 'commit', '-qam', 'Finish the answer');
  await writeFile(join(task.worktree, '.fake-prepared'), '');
  assert.ok((await f.store.transition(task.id, 'retry')).ok);
  const ready = await f.state('ready');
  assert.equal((await f.store.readRuns(task.id)).length, runs.length);
  assert.ok((await f.store.readEvents(task.id)).some(event => event.type === 'retry-checks'));
  assert.ok(ready.gates.some(gate => gate.status === 'passed'));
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
  assert.ok(f.git('branch', '--list', ready.branch));
  assert.ok((await f.store.readEvents(f.task.id)).some(e => e.text === 'This project has no remote, so nothing was pushed.'));
  await assert.rejects(readdir(ready.worktree), /ENOENT/);
  await worker.stop();
});

test('setup failure stops before any agent run folder', async t => {
  const f = await fixture(t, 'Fix answer.js', true, 'exit 19'); await f.start();
  const task = await f.state('stuck'); assert.match(task.needs_you_reason, /Couldn't get the project ready/);
  await assert.rejects(readdir(join(dirname(await f.store.taskFile(task.id)), 'runs')), /ENOENT/);
});

for (const scenario of ['installs missing Pods', 'installs Pods even when the checkout has matching ones', 'reports a rewritten lockfile mismatch']) test(`CocoaPods setup ${scenario}`, { skip: scenario.includes('checkout') && process.platform !== 'darwin' }, async t => {
  const copy = scenario === 'installs Pods even when the checkout has matching ones';
  const mismatch = scenario === 'reports a rewritten lockfile mismatch';
  const f = await fixture(t, 'Fix answer.js', true);
  const ios = join(f.repo, 'ios');
  await mkdir(ios);
  await writeFile(join(ios, 'Podfile'), '# Fixture\n');
  await writeFile(join(ios, 'Podfile.lock'), 'LOCK-A');
  await writeFile(join(f.repo, '.gitignore'), '.fake-*\nios/Pods/\nios/build/\n');
  f.git('add', '.'); f.git('commit', '-qm', 'CocoaPods fixture');
  const bin = join(f.root, 'bin');
  const calls = join(f.root, 'pod-calls');
  await mkdir(bin);
  await writeFile(join(bin, 'pod'), `#!/bin/sh\npwd >> '${calls.replaceAll("'", "'\"'\"'")}'\n${mismatch ? 'echo LOCK-B >> Podfile.lock\n' : ''}mkdir -p Pods build/generated/ios/ReactCodegen && cp Podfile.lock Pods/Manifest.lock && echo generated > build/generated/ios/ReactCodegen/marker\n`);
  await chmod(join(bin, 'pod'), 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath ?? ''}`;
  t.after(() => { if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath; });
  if (copy) {
    await mkdir(join(ios, 'Pods'));
    await writeFile(join(ios, 'Pods/Manifest.lock'), 'LOCK-A');
    await writeFile(join(ios, 'Pods/marker'), 'checkout pods');
    await symlink('marker', join(ios, 'Pods/Headers'));
    await mkdir(join(ios, 'build/generated/ios/ReactCodegen'), { recursive: true });
    await writeFile(join(ios, 'build/generated/ios/ReactCodegen/marker'), 'checkout codegen');
  }
  await f.start();
  if (mismatch) {
    const stuck = await f.state('stuck');
    assert.match(stuck.needs_you_reason, /^Couldn't get the project ready: .*Podfile\.lock does not match its dependencies/);
    assert.ok((await f.store.readEvents(f.task.id)).some(e => e.type === 'setup-failed' && e.text === stuck.needs_you_reason));
    return;
  }
  const ready = await f.state('ready');
  assert.equal(await readFile(join(ready.worktree, 'ios/Pods/Manifest.lock'), 'utf8'), 'LOCK-A');
  const events = await f.store.readEvents(f.task.id);
  if (copy) {
    // Pods hold absolute paths and pod install writes into packages, so a checkout's Pods are never copied in.
    assert.ok((await readFile(calls, 'utf8')).trim().endsWith('/ios'));
    await assert.rejects(readFile(join(ready.worktree, 'ios/Pods/marker')), /ENOENT/);
    assert.ok(!events.some(e => /from your checkout/.test(e.text)));
  } else {
    assert.ok((await readFile(calls, 'utf8')).trim().endsWith('/ios'));
    assert.ok(events.some(e => e.text === 'Installing CocoaPods in ios.'));
  }
  assert.equal(f.git('status', '--porcelain'), '');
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

for (const request of ['build-blocked', 'build-blocked-changed', 'build-blocked-timeout', 'build-blocked-locked']) test(`${request} finishes with an owner device check`, async t => {
  const f = await fixture(t, request, true);
  // A failed configured check is still a real failure, independent of the agent's device check.
  if (request !== 'build-blocked-changed') await f.store.writeProject({ ...await f.store.getProject('trial'), checks: [] });
  await f.start();
  const task = await f.state('ready');
  assert.match(task.result, /Needs a device check/);
  assert.doesNotMatch(task.needs_you_reason, /Build blocked/);
  assert.match(task.result, /npm run build/);
  assert.equal((await f.store.readRuns(task.id)).length, 1);
  assert.equal(transition(task, 'accept').ok, true);
  if (request === 'build-blocked-changed') {
    assert.match(task.result, /Branch:/);
    assert.equal(execFileSync('git', ['-C', task.worktree!, 'status', '--porcelain'], { encoding: 'utf8' }), '');
  }
});

test('an unstructured agent result saying it could not build finishes with a device check', async t => {
  const f = await fixture(t, 'device-check-prose', true);
  const cli = join(f.root, 'device-check.mjs');
  await writeFile(cli, `process.stdin.resume(); process.stdin.on('end', () => { console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'I could not build the app in the simulator. Open the app and check the answer screen.'}})); });`);
  const settings = await f.store.readSettings();
  await f.store.writeSettings({ ...settings, worker: { ...settings.worker, executables: { codex: { command: process.execPath, args: ['--import', new URL('./fixtures/provider-status.mjs', import.meta.url).href, cli] } } } });
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: [] });
  await f.start();
  const task = await f.state('ready');
  assert.match(task.result, /Needs a device check/);
  assert.match(task.result, /Open the app and check the answer screen/);
  assert.equal((await f.store.readRuns(task.id)).length, 1);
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

test('stuck retry rechecks existing branch work with fresh gates when the coder makes no changes', async t => {
  const f = await fixture(t, 'Fix answer.js', true); await f.start(); await f.state('ready');
  await f.store.updateTask(f.task.id, task => ({ ...task, state: 'stuck', needs_you: true, needs_you_reason: 'Tests still fails after two fix attempts: x.', gates: task.gates!.map(gate => gate.key === 'tests' ? { ...gate, status: 'failed', rounds: 2 } : gate), worker: undefined }));
  const originalBase = (await f.store.getTask(f.task.id)).base;
  f.git('commit', '--allow-empty', '-qm', 'New main');
  await f.store.transition(f.task.id, 'retry'); const ready = await f.state('ready');
  assert.equal(ready.base, originalBase);
  assert.ok(ready.gates!.every(gate => gate.status === 'passed' || gate.status === 'skipped'));
  assert.equal(transition(ready, 'accept').ok, true);
  assert.ok((await f.store.readEvents(f.task.id)).some(event => event.text === 'Nothing new to change; checking the work already on the branch.'));
});

test('failed checks get one fix run and then pass', async t => {
  const f = await fixture(t, 'fix-round', true); await f.start(); const ready = await f.state('ready');
  assert.match(ready.result, /passed/); assert.equal((await f.store.readRuns(f.task.id)).length, 2);
  assert.match((await f.store.readRunFiles(f.task.id, 2)).prompt, /Failing checks/);
});

for (const kind of ['time', 'token']) test(`${kind} budget stops the process and retry gets a new allowance`, async t => {
  const f = await fixture(t, kind === 'token' ? 'hang token-budget' : 'hang', true);
  await f.store.updateTask(f.task.id, task => ({ ...task, budget: { minutes: kind === 'time' ? 0.015 : 5, tokens: kind === 'token' ? 50 : 100000 } }));
  await f.start(); const task = await f.state('stuck'); assert.match(task.needs_you_reason, new RegExp(`Ran out of its ${kind} budget`));
  const runs = await f.store.readRuns(task.id); assert.equal(runs.length, 1); assert.ok(runs[0].ended);
  await f.store.transition(task.id, 'more-budget', 'try now');
  await f.state('ready'); assert.equal((await f.store.readRuns(task.id)).length, 2);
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

async function retryModels(store: ForemanStore) {
  await writeFile(await store.path('models.json'), JSON.stringify({ agents: { claude: [{ id: 'opus' }], codex: [{ id: 'gpt-6.1-sol' }] } }));
  const settings = await store.readSettings();
  await store.writeSettings({ ...settings, model_rules: { execute: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'low' }, review: { agent: 'claude', model: 'opus' } } });
}

test('code at the Codex ceiling uses Claude and records the fallback', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  await retryModels(f.store);
  for (const type of ['stuck', 'retried', 'stuck', 'retried']) await f.store.appendEvent(f.task.id, {
    type, t: new Date().toISOString(), text: type === 'stuck' ? 'The agent finished without changing anything.' : 'Try again.',
    data: type === 'retried' ? { from: 'stuck', to: 'queued' } : {},
  });
  await f.store.noteAllowance('codex', { percent: 90, checked: Date.now(), source: 'probe' });
  await f.start();
  await f.state('ready');
  const code = (await f.store.readRuns(f.task.id)).find(r => r.step === 'code');
  assert.equal(code?.agent, 'claude');
  assert.equal(code?.escalation?.rung, 1);
  assert.equal(code?.effort_requested, 'medium');
  assert.equal(code?.fallback?.reason, 'ceiling');
});

test('two allowance ceilings park the task until the first reset', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const checked = Date.now(), firstReset = checked + 600000;
  await f.store.writeSettings({ ...await f.store.readSettings(), ceilings: { claude: 50 } });
  await f.store.noteAllowance('claude', { percent: 50, checked, resets_at: firstReset, source: 'run' });
  await f.store.noteAllowance('codex', { percent: 95, checked, resets_at: firstReset + 600000, source: 'probe' });
  await f.start();
  const pause = await until(async () => (await f.store.getTask(f.task.id)).worker?.pause);
  assert.equal(pause.until, firstReset);
  assert.match(pause.reason, /Both Codex and Claude/);
  assert.equal((await f.store.readRuns(f.task.id)).length, 0);
});

test('subscription limit preserves state and resumes without owner action', async t => {
  const f = await fixture(t, 'pause-once', true); await f.start(); await f.state('ready');
  const events = await f.store.readEvents(f.task.id); assert.ok(events.some(e => e.type === 'limit-paused')); assert.ok(events.some(e => e.type === 'limit-resumed'));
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

for (const outcome of ['passes', 'confirmation fails', 'full check fails', 'untargeted project']) test('scenario: db-0008 screenshot update, ' + outcome, async t => {
  const f = await fixture(t, 'db-0008', true);
  const wrongProject = outcome === 'untargeted project', confirmFails = outcome === 'confirmation fails';
  const client = join(f.repo, 'client'), spec = 'e2e/layout.spec.ts', snapshots = spec + '-snapshots';
  const images = ['overview-chromium.png', 'billing-chromium.png'].map(name => snapshots + '/' + name);
  images.push(snapshots + '/overview-viewport-dark-' + (wrongProject ? 'firefox' : 'chromium') + '-' + process.platform + '.png');
  const titles = ['overview layout', 'billing layout'];
  const oldPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
  const newPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  await mkdir(join(client, snapshots), { recursive: true });
  for (const path of images) await writeFile(join(client, path), Buffer.from(oldPng, 'base64'));
  await writeFile(join(client, 'screen.css'), '.screen { display: block; }\n');
  await writeFile(join(client, spec), '\n'.repeat(7) + titles.map(title => 'test("' + title + '", async () => {});\n').join(''));
  await writeFile(join(client, 'package.json'), JSON.stringify({ scripts: { 'test:ui': 'node runner.mjs' } }));
  await writeFile(join(client, 'runner.mjs'), `
    import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    appendFileSync('.fake-invocations', JSON.stringify(args) + '\\n');
    const images = ${JSON.stringify(images)};
    const updated = Buffer.from(${JSON.stringify(newPng)}, 'base64');
    if (args.includes('--update-snapshots')) {
      for (const image of images) writeFileSync(image, updated);
    } else if (${outcome === 'full check fails'} && !args.length && images.every(image => readFileSync(image).equals(updated))) {
      console.log('FAIL another test reached in the full suite');
      process.exit(1);
    } else if (readFileSync('screen.css', 'utf8').includes('grid') && (${confirmFails} || images.some(image => !readFileSync(image).equals(updated)))) {
      const titles = ${JSON.stringify(titles)};
      for (const [index, title] of titles.entries()) {
        console.log('  ' + (index + 1) + ') [chromium] › layout.spec.ts:' + (index + 8) + ':1 › ' + title);
        console.log('    Error: expect(page).toHaveScreenshot(expected) failed');
        console.log('    200 pixels (ratio 0.01 of all image pixels) are different.');
        console.log('    Expected: ' + images[index]);
      }
      console.log('  ' + titles.length + ' failed');
      process.exit(1);
    }
  `);
  f.git('add', '.'); f.git('commit', '-qm', 'Add client screenshot fixture');
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: ['cd client && npm run test:ui'] });
  await f.store.updateTask(f.task.id, task => ({ ...task, plan: 'Change the overview to a grid.' }));
  await f.start();
  const task = await f.state(outcome === 'passes' ? 'ready' : 'stuck');
  const calls = async (): Promise<string[][]> => (await readFile(join(task.worktree, 'client/.fake-invocations'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const invoked = await calls();
  const index = invoked.findIndex(args => args.includes('--update-snapshots'));
  assert.ok(index >= 1, 'the full check must fail before updating');
  assert.ok(invoked.slice(0, index).every(args => !args.length));
  const scoped = invoked[index].filter(arg => arg !== '--update-snapshots');
  assert.ok(scoped.includes('--project=chromium'));
  const targets = scoped.filter(arg => !arg.startsWith('--'));
  const file = join(await realpath(task.worktree), 'client', spec);
  const lines = targets.map(target => {
    const filter = /^\/(.+)\/:(\d+)$/.exec(target);
    assert.ok(filter, 'Playwright needs the test location and line');
    const matches = new RegExp(filter[1]);
    assert.ok(matches.test(file));
    assert.ok(!matches.test(file.replace('e2e/', 'another/')) && !matches.test(file.replace('layout.spec', 'layoutXspec')));
    return Number(filter[2]);
  });
  assert.deepEqual(lines.sort(), [8, 9]);
  assert.deepEqual(invoked.slice(index + 1), wrongProject ? [] : confirmFails ? [scoped] : [scoped, []]);
  if (wrongProject) {
    assert.equal(task.snapshot_update.state, 'stopped');
    assert.match(task.needs_you_reason, /^Screenshot update stopped:/);
    assert.ok(!task.snapshot_update.commit);
    for (const image of images) assert.deepEqual(await readFile(join(task.worktree, 'client', image)), Buffer.from(oldPng, 'base64'));
  } else if (outcome === 'full check fails') {
    assert.equal(task.snapshot_update.state, 'stopped');
    assert.match(task.needs_you_reason, /full check still fails.*another test/);
  } else if (confirmFails) {
    assert.equal(task.snapshot_update.state, 'stopped');
    assert.match(task.needs_you_reason, /^Screenshot update stopped: .*still fail/);
    assert.ok((await f.store.transition(task.id, 'retry')).ok);
    const retry = await f.state('stuck');
    assert.match(retry.needs_you_reason, /^Screenshot update stopped:/);
    assert.equal(retry.snapshot_update.state, 'stopped');
    assert.equal((await calls()).filter(args => args.includes('--update-snapshots')).length, 1);
  } else {
    const update = task.snapshot_update;
    assert.equal(update.state, 'done');
    assert.equal(f.git('-C', task.worktree, 'show', '-s', '--format=%s', update.commit), 'Update screenshots for the intended change');
    const files = f.git('-C', task.worktree, 'diff-tree', '--no-commit-id', '--name-only', '-r', update.commit).split('\n');
    assert.deepEqual(files.sort(), images.map(path => 'client/' + path).sort());
    const evidence: Screenshot[] = update.files;
    assert.deepEqual(evidence.map(item => item.path).sort(), files);
    const review = (await f.store.readReviews(task.id)).findLast(record => record.gate === 'review')!;
    assert.equal(review.result, 'passed');
    for (const item of evidence) {
      assert.equal(item.test, titles[images.indexOf(item.path.slice('client/'.length))] ?? spec);
      assert.equal(item.expected, item.path.endsWith('/overview-chromium.png'));
      assert.deepEqual(await f.store.readRunImage(task.id, item.before!), Buffer.from(oldPng, 'base64'));
      assert.deepEqual(await f.store.readRunImage(task.id, item.after), Buffer.from(newPng, 'base64'));
      assert.match(item.key, /^S\d+$/);
      assert.ok(review.notes.some(note => note.startsWith(item.key + ' agreed:')));
    }
  }
  assert.ok(!(await f.store.readRuns(task.id)).some(run => run.step === 'fix'));
});

test('scenario: a missing Playwright text snapshot reaches the sorted fix round', async t => {
  const f = await fixture(t, 'db-0008 fix-round', true);
  const client = join(f.repo, 'client'), snapshot = 'label.spec.ts-snapshots/label.txt';
  await mkdir(client);
  await writeFile(join(client, 'label.spec.ts'), '// Label test\n');
  await writeFile(join(client, 'package.json'), JSON.stringify({ scripts: { 'test:ui': 'sh check.sh' } }));
  await writeFile(join(client, 'check.sh'), `if grep -q 'answer = 42' ../answer.js || test -f '${snapshot}'; then exit 0; fi
mkdir -p label.spec.ts-snapshots
echo 'New label' > '${snapshot}'
echo '  1) [chromium] › label.spec.ts:1:1 › Label text'
echo "    Error: A snapshot doesn't exist at $PWD/${snapshot}, writing actual."
echo '  1 failed'
exit 1\n`);
  f.git('add', '.'); f.git('commit', '-qm', 'Add missing text snapshot fixture');
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: ['cd client && npm run test:ui'] });
  await f.start();
  const task = await f.state('ready');
  const repairs = (await f.store.readRuns(task.id)).filter(run => run.fix_gate === 'check-0');
  assert.equal(repairs.length, 1);
  assert.match((await f.store.readRunFiles(task.id, repairs[0].run)).prompt, /\(a\) Expected changes[^\n]*\nlabel\.spec\.ts › Label text\n\(b\)/);
  assert.ok(!task.snapshot_update);
  assert.ok(!existsSync(join(task.worktree, 'client', snapshot)));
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

test('scenario: related gate learns a parallel failure, then landing runs the complete suite when opted in', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const marker = JSON.stringify(join(f.root, 'attempt'));
  await writeFile(join(f.repo, 'sometimes.test.js'), `
    import test from 'node:test';
    import { existsSync, writeFileSync } from 'node:fs';
    import { answer } from './answer.js';
    test('needs isolation', () => {
      if (answer === 42 && !existsSync(${marker})) { writeFileSync(${marker}, 'first attempt'); throw Error('first attempt'); }
    });
  `);
  for (const file of ['other.test.js', 'extra.test.js']) await writeFile(join(f.repo, file), '');
  f.git('add', '.'); f.git('commit', '-qm', 'Related test cases');
  const project = await f.store.getProject('trial');
  await f.store.writeSettings({ ...await f.store.readSettings(), heavy_at_once: 1, test_files_at_once: 3 });
  await f.store.writeProject({ ...project, checks: [], gates: { tests: 'node --test {files}', tests_full: 'node --test *.test.js', tests_full_at_landing: true, test_files_at_once: 2 } });
  await f.start();
  const ready = await f.state('ready'), gate = ready.gates.find((g: Gate) => g.key === 'tests');
  assert.deepEqual(gate.tests_ran, ['answer.test.js', 'sometimes.test.js']);
  assert.equal(gate.tests_skipped, 2);
  assert.match(gate.command, /--test-concurrency=2/);
  assert.match(gate.detail, /flaky.*Will run alone/);
  assert.deepEqual((await f.store.getProject('trial')).gates?.tests_alone, ['sometimes.test.js']);
  await f.store.transition(f.task.id, 'accept'); await f.state('done');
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
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: [], gates: { tests: 'node --test {files}', tests_full: 'npm test' } });
  await f.start();
  const ready = await f.state('ready');
  await f.store.updateTask(blocker.id, task => ({ ...task, backlog: false, state: 'queued', plan_version: PLAN_VERSION, size: ready.size, plan: ready.plan }));
  try {
    await until(async () => existsSync(started));
    if (moved) {
      await writeFile(join(f.repo, 'newer.txt'), 'Newer work\n');
      f.git('add', 'newer.txt'); f.git('commit', '-qm', 'Advance main'); f.git('push', '-q');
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
  if (moved) assert.match(done.gates.find((gate: Gate) => gate.key === 'tests').landing_tests, /Ran 2 of 3 test files/);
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

test('a review fix that changes nothing stops with the fixer explanation', async t => {
  const f = await fixture(t, 'review-needed blocking-review unchanged-fix');
  await f.start();
  const stuck = await f.state('stuck');
  assert.match(stuck.needs_you_reason, /fix attempt changed nothing/);
  assert.equal(stuck.agent_note, 'Stopped: the change needs approval for @scope/pkg 1.2.3.');
  assert.deepEqual((await f.store.readRuns(f.task.id)).map(r => r.step), ['plan', 'code', 'review', 'code']);
  assert.equal(stuckReason(stuck.needs_you_reason).key, 'fix-no-change');
  const review = stuck.gates!.find(g => g.key === 'review')!;
  assert.equal(review.status, 'failed');
  assert.ok(stuck.result.includes(`${review.name}: failed.`));
  const accepted = await f.store.transition(stuck.id, 'accept-anyway');
  assert.ok(accepted.ok);
  assert.equal(accepted.task.state, 'landing');
  assert.equal(accepted.task.gates!.find(g => g.key === review.key)!.status, 'overridden');
});

test('retry reuses an unchanged failure until the owner marks the finding wrong', async t => {
  const f = await fixture(t, 'review-needed blocking-review unchanged-fix');
  await f.start();
  const stuck = await f.state('stuck');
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
  const f = await fixture(t, 'review-needed blocking-review'); await f.start(); await f.state('ready');
  assert.deepEqual((await f.store.readRuns(f.task.id)).map(r => r.step), ['plan', 'code', 'review', 'code', 'review']);
  const [failed, passed] = await f.store.readReviews(f.task.id);
  assert.equal(passed.previous_id, failed.id);
  assert.notEqual(passed.commit, failed.commit);
  const prompt = (await f.store.readRunFiles(f.task.id, 5)).prompt;
  assert.ok(prompt.includes(failed.findings[0].text));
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
  await f.store.transition(f.task.id, 'request-changes', 'no-op'); const stuck = await f.state('stuck');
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

test('scenario: imported task work stops the gate before a reviewer runs', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  f.git('switch', '-qc', 'foreman/other-task');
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
  f.git('merge', '--ff-only', 'foreman/other-task');
  assert.ok((await f.store.transition(task.id, 'retry')).ok);
  await f.state('ready');
  assert.equal((await f.store.readRuns(task.id)).filter(r => r.step === 'code').length, runs.filter(r => r.step === 'code').length);
});

test('scenario: an observed Try it replay is saved as an owner check at Ready', async t => {
  const f = await fixture(t, 'review-needed owner-only-rule');
  await f.start();
  const task = await f.state('ready');
  const step = 'Needs a device check: Watch the Try it replay.';
  assert.equal(task.check_steps.filter((text: string) => text === step).length, 1);
  assert.ok(task.result.includes(step));
  const review = (await f.store.readReviews(task.id)).at(-1)!;
  assert.equal(review.result, 'passed');
  assert.ok(review.notes.includes(step));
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

test('crash recovery reconstructs receipt usage/session from transcript exactly once', async t => {
  const f = await fixture(t, 'Fix answer.js', true); const worker = await f.start(); const ready = await f.state('ready'); await worker.stop();
  await f.store.writeRun(f.task.id, { run: 2, agent: 'codex', model: '', step: 'code', started: new Date().toISOString(), ended: null, exit: null, tokens: { input: 0, cached: 0, output: 0 }, session_id: '', commits: [], budget_epoch: ready.worker!.epoch }, { prompt: 'Interrupted run', transcript: '{"type":"thread.started","thread_id":"recovered-session"}\n{"type":"turn.completed","usage":{"input_tokens":222,"cached_input_tokens":50,"output_tokens":3}}\n' });
  await f.store.updateTask(f.task.id, task => ({ ...task, state: 'checking', needs_you: false }));
  const second = await f.start(); await f.state('ready'); await second.stop();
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

test('scenario: a pending restart lets queued work start while a command runs', async t => {
  const f = await fixture(t, 'Fix answer.js', true, 'touch .fake-setup-started; until test -f .fake-setup-continue; do sleep 0.05; done');
  const worker = await f.start();
  const updater = new SelfUpdate(f.store, { enabled: false });
  const server = createServer(f.store, { worker, workerEnabled: false, selfUpdate: updater });
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  await until(async () => {
    const { worktree } = await f.store.getTask(f.task.id);
    return worktree && existsSync(join(worktree, '.fake-setup-started'));
  });
  assert.equal(await updater.options.idle!(false), false);
  assert.equal(worker.live().paused, false);
  const queued = await f.store.createTask('trial', { title: 'Waiting task', request: 'Fix answer.js' });
  await f.store.updateTask(queued.id, task => ({ ...task, state: 'queued', plan_version: PLAN_VERSION, size: 'small', plan: 'Fix the answer.' }));
  await until(async () => worker.live().active.includes(queued.id));
  assert.equal(await updater.options.idle!(true), true);
  await worker.stop();
  await f.store.writeProject({ ...await f.store.getProject('trial'), setup: '' });
  await f.start();
  await f.state('ready');
  assert.equal((await f.store.readRuns(f.task.id)).filter(run => run.step === 'code').length, 1);
});

test('configured concurrency holds the second task until a running slot is released', async t => {
  const f = await fixture(t, 'hang', true); const settings = await f.store.readSettings();
  await f.store.writeSettings({ ...settings, concurrency: 1 });
  const second = await f.store.createTask('trial', { title: 'Second answer', request: 'Fix answer.js' });
  await f.store.updateTask(second.id, task => ({ ...task, state: 'queued', plan_version: PLAN_VERSION, size: 'small', plan: 'Fix the answer.' }));
  await f.start(); await until(async () => (await f.store.readRunFiles(f.task.id, 1)).transcript.includes('hanging-session'));
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal((await f.store.readRuns(second.id)).length, 0);
  await f.store.transition(f.task.id, 'cancel');
  await until(async () => (await f.store.getTask(second.id)).state === 'ready');
});

test('a task uses an available reviewer when the configured provider fails an upgrade check', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  await f.store.updateTask(f.task.id, task => ({ ...task, requested_gates: ['review'] }));
  await f.store.pauseChat('claude', { kind: 'upgrade', until: 8640000000000000 });
  await f.start();
  const ready = await f.state('ready');
  assert.equal(ready.gates?.find(g => g.key === 'review')?.status, 'passed');
  const review = (await f.store.readRuns(f.task.id)).find(r => r.step === 'review');
  assert.equal(review?.agent, 'codex');
  assert.equal((await f.store.chatPauses()).claude?.kind, 'upgrade');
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


test('landing merges newer work, checks and pushes to a bare remote without changing the owner checkout', async t => {
  const f = await fixture(t);
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: [], gates: { tests: `${process.execPath} --test answer.test.js` } });
  const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  await f.start(); const ready = await f.state('ready');
  await writeFile(join(f.repo, 'newer.txt'), 'Newer work.\n'); f.git('add', '.'); f.git('commit', '-qm', 'Newer work'); f.git('push', '-q');
  const ownerHead = f.git('rev-parse', 'HEAD');
  await writeFile(join(f.repo, 'answer.js'), 'Uncommitted owner work.\n');
  const accepted = await f.store.transition(f.task.id, 'accept', undefined, undefined, { build: '104' });
  assert.ok(accepted.ok); if (accepted.ok) assert.equal(accepted.task.state, 'landing');
  await f.state('done');
  assert.equal(execFileSync('git', ['--git-dir', remote, 'show', 'main:answer.js'], { encoding: 'utf8' }).trim(), 'export const answer = 42;');
  assert.equal(execFileSync('git', ['--git-dir', remote, 'show', 'main:newer.txt'], { encoding: 'utf8' }).trim(), 'Newer work.');
  assert.equal(f.git('rev-parse', 'HEAD'), ownerHead); assert.equal(await readFile(join(f.repo, 'answer.js'), 'utf8'), 'Uncommitted owner work.\n');
  assert.equal((await f.store.getTask(f.task.id)).build, '104'); assert.equal((await f.store.getProject('trial')).last_build, '104');
  const events = await f.store.readEvents(f.task.id);
  assert.equal(events.filter(e => e.type === 'check-passed').length, 2);
  assert.ok(events.some(e => e.text === 'Merging with the latest main.')); assert.ok(events.some(e => e.text === 'Pushed to main.'));
  assert.ok(f.git('branch', '--list', ready.branch));
});

for (const mode of ['passes', 'fails', 'conflicts', 'known baseline failure'] as const) test(`scenario: landing batch ${mode}`, async t => {
  const f = await fixture(t);
  const remote = join(f.root, 'remote.git'), runs = join(f.root, 'check-runs');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  if (mode === 'known baseline failure') {
    await writeFile(join(f.repo, 'broken.txt'), 'Already failing on main\n');
    f.git('add', 'broken.txt'); f.git('commit', '-qm', 'Existing failure'); f.git('push', '-q');
  }
  const base = f.git('rev-parse', 'HEAD');
  const report = `require('node:fs').appendFileSync(${JSON.stringify(runs)}, 'check\\n'); if (require('node:fs').existsSync('broken.txt')) { console.error('FAIL broken example'); process.exitCode = 1; }`;
  await f.store.writeProject({ ...await f.store.getProject('trial'), base: 'main', checks: [`${process.execPath} -e '${report.replaceAll("'", "'\\''")}'`] });
  const tasks = [f.task, await f.store.createTask('trial', { title: 'Second change', request: 'merge-markers-left' }), await f.store.createTask('trial', { title: 'Third change', request: 'Add an independent file' })];
  for (const [i, task] of tasks.entries()) {
    const branch = task.id, worktree = join(f.root, 'worktrees', 'trial', branch);
    f.git('worktree', 'add', '-qb', branch, worktree, base);
    const file = i === 1 && mode === 'fails' ? 'broken.txt' : i < 2 && mode === 'conflicts' ? 'answer.js' : `change-${i}.txt`;
    await writeFile(join(worktree, file), `Change ${i}\n`);
    f.git('-C', worktree, 'add', file); f.git('-C', worktree, 'commit', '-qm', task.title);
    await f.store.updateTask(task.id, current => ({ ...current, state: 'ready', base, branch, worktree }));
    assert.ok((await f.store.transition(task.id, 'accept')).ok);
  }
  await f.start();
  const finished = await until(async () => {
    const current = await Promise.all(tasks.map(task => f.store.getTask(task.id)));
    return current.every(task => task.state === 'done' || task.state === 'stuck') && current;
  });
  const landed = mode === 'fails' || mode === 'conflicts' ? [tasks[0], tasks[2]] : tasks;
  const commits = execFileSync('git', ['--git-dir', remote, 'log', '--reverse', '--format=%B', `${base}..main`], { encoding: 'utf8' });
  assert.deepEqual([...commits.matchAll(/^Foreman task (.+)$/gm)].map(match => match[1]), landed.map(task => task.id));
  assert.equal((await readFile(runs, 'utf8')).trim().split('\n').length, mode === 'fails' ? 8 : mode === 'known baseline failure' ? 2 : 1);
  for (const task of landed) {
    const current = finished.find((item: typeof f.task) => item.id === task.id);
    assert.equal(current.state, 'done');
    assert.match(execFileSync('git', ['--git-dir', remote, 'show', '-s', '--format=%B', current.landed_commit], { encoding: 'utf8' }), new RegExp(`Foreman task ${task.id}`));
    const event = (await f.store.readEvents(task.id)).find(item => item.data.action === 'landed');
    if (mode === 'fails') assert.equal(event?.data.batch, undefined);
    else assert.deepEqual(event?.data.batch, landed.map(task => task.id));
  }
  if (mode === 'fails') assert.match(finished[1].needs_you_reason, /broken example/);
  if (mode === 'conflicts') assert.match(finished[1].needs_you_reason, /answer\.js/);
});

test('scenario: move a ready story to a feature and land both stories with the base untouched', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const remote = join(f.root, 'feature-origin.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  const base = f.git('rev-parse', 'HEAD');
  const project = { ...await f.store.getProject('trial'), base: 'main' };
  await f.store.writeProject(project);
  const feature = (await createFeature(f.store, project, 'Background Assets')).branch;
  const second = await f.store.createTask('trial', { title: 'Add a second story', request: 'feature-second-story', feature, backlog: true });
  await assert.rejects(f.store.createTask('trial', { title: 'Base task', request: 'Wait for the story', after: [second.id] }), /same branch/);

  await f.start();
  const ready = await f.state('ready');
  assert.equal(ready.base, base);
  assert.equal(ready.feature, undefined);
  const moved = await f.store.editTask(ready.id, { feature });
  assert.equal(moved.feature, feature);
  assert.equal(moved.state, 'ready');
  assert.equal(moved.base, ready.base);
  assert.equal(moved.worktree, ready.worktree);
  assert.equal(moved.result, ready.result);
  assert.ok((await f.store.transition(ready.id, 'accept', undefined, undefined, { build: '999' })).ok);
  const first = await f.state('done');
  assert.ok(first.landed_commit);
  assert.equal(first.build, undefined);
  await assert.rejects(f.store.editTask(first.id, { feature: '' }), /before landing begins/);
  assert.equal((await f.store.getProject('trial')).last_build, project.last_build);

  await f.store.updateTask(second.id, task => ({
    ...task, state: 'queued', backlog: false, size: 'small', plan_version: PLAN_VERSION, plan: 'Add a feature file.'
  }));
  const next = await until(async () => {
    const latest = await f.store.getTask(second.id);
    return ['ready', 'stuck'].includes(latest.state) && latest;
  });
  assert.equal(next.state, 'ready', next.needs_you_reason);
  assert.equal(next.base, first.landed_commit);
  assert.ok((await f.store.transition(second.id, 'accept')).ok);
  const done = await until(async () => {
    const latest = await f.store.getTask(second.id);
    return ['done', 'stuck'].includes(latest.state) && latest;
  });
  assert.equal(done.state, 'done', done.needs_you_reason);
  const ref = (name: string) => execFileSync('git', ['--git-dir', remote, 'rev-parse', name], { encoding: 'utf8' }).trim();
  assert.equal(ref('main'), base);
  assert.equal(ref(feature), done.landed_commit);
  assert.equal(ref(feature + '^'), first.landed_commit);
  assert.equal(ref(feature + '^^'), base);
  assert.equal(f.git('rev-parse', 'HEAD'), base);
  assert.equal(f.git('branch', '--show-current'), 'main');
});

test('scenario: a feature move preserves a plan and refuses running work or a missing starting commit', async t => {
  const f = await fixture(t);
  const remote = join(f.root, 'feature-origin.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  const project = await f.store.getProject('trial');
  const feature = (await createFeature(f.store, project, 'Background Assets')).branch;
  const copy = await f.store.createTask(project.id, { title: 'Copy existing work', request: 'Use the existing changes', from_branch: 'existing-work', backlog: true });
  await assert.rejects(f.store.editTask(copy.id, { feature }), /Choose a task that does not copy another branch/);
  const id = f.task.id;
  const startingCommit = f.git('rev-parse', 'HEAD');
  await f.store.updateTask(id, task => ({ ...task, state: 'running', base: startingCommit }));
  await assert.rejects(f.store.editTask(id, { feature }), /Wait for this step to finish/);
  await f.store.updateTask(id, task => ({ ...task, state: 'plan-ready', plan: 'Keep this plan.' }));
  const dependent = await f.store.createTask(project.id, { title: 'Wait for the answer', request: 'Use the answer', after: [id] });
  await assert.rejects(f.store.editTask(id, { feature }), new RegExp('Starts after on ' + dependent.id));
  await f.store.editTask(dependent.id, { after: [] });
  assert.equal((await f.store.editTask(id, { feature })).plan, 'Keep this plan.');
  assert.equal((await f.store.editTask(id, { feature: '' })).feature, undefined);

  f.git('commit', '--allow-empty', '-qm', 'New starting commit');
  const base = f.git('rev-parse', 'HEAD');
  await f.store.updateTask(id, task => ({ ...task, base }));
  await assert.rejects(f.store.editTask(id, { feature }), /starting commit is not in feature\/background-assets.*up to date first/);
  assert.equal((await f.store.getTask(id)).feature, undefined);
});

test('scenario: a feature merges newer base work, checks it and finishes as one commit', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const remote = join(f.root, 'feature-origin.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote);
  f.git('push', '-q', '-u', 'origin', 'main');
  const project = { ...await f.store.getProject('trial'), base: 'main', keep_local_base: false };
  await f.store.writeProject(project);
  const branch = (await createFeature(f.store, project, 'Background Assets')).branch;
  await f.store.editTask(f.task.id, { feature: branch });
  await f.start();
  const ready = await f.state('ready');
  assert.ok((await f.store.transition(ready.id, 'accept')).ok);
  const story = await f.state('done');

  await writeFile(join(f.repo, 'base.txt'), 'New base work.\n');
  f.git('add', 'base.txt'); f.git('commit', '-qm', 'New base work'); f.git('push', '-q', 'origin', 'main');
  const base = f.git('rev-parse', 'HEAD');
  const update = await until(async () => (await f.store.listTasks('trial')).find(task =>
    task.feature_work?.action === 'sync' && ['done', 'stuck'].includes(task.state)));
  assert.equal(update.state, 'done', update.needs_you_reason);
  assert.ok((await f.store.readEvents(update.id)).some(event => event.type === 'check-passed'));
  assert.equal(f.git('rev-list', '--parents', '-1', update.landed_commit), [update.landed_commit, story.landed_commit, base].join(' '));

  const { task: review } = await featureAction(f.store, project, branch, 'finish');
  assert.ok(review);
  const reviewed = await until(async () => {
    const task = await f.store.getTask(review.id);
    return ['ready', 'stuck'].includes(task.state) && task;
  });
  assert.equal(reviewed.state, 'ready', reviewed.needs_you_reason);
  assert.equal(reviewed.feature_work.reviewed_base, base);
  f.git('fetch', '-q', 'origin', 'main');
  assert.equal(f.git('rev-parse', 'origin/main'), base);
  assert.ok((await f.store.transition(review.id, 'accept')).ok);
  const finished = await until(async () => {
    const task = await f.store.getTask(review.id);
    return ['done', 'stuck'].includes(task.state) && task;
  });
  assert.equal(finished.state, 'done', finished.needs_you_reason);
  f.git('fetch', '-q', 'origin', 'main', branch);
  assert.equal(f.git('rev-parse', 'origin/main'), finished.landed_commit);
  assert.equal(f.git('rev-list', '--parents', '-1', 'origin/main'), finished.landed_commit + ' ' + base);
  assert.match(f.git('show', '-s', '--format=%B', 'origin/main'), new RegExp(story.id + ' ' + story.title));
  assert.equal(f.git('rev-parse', 'origin/' + branch), update.landed_commit);
  assert.equal(f.git('rev-parse', 'HEAD'), base);
});

test('pushProblem distinguishes a moved remote ref from a hook refusal', () => {
  const detail = "remote: error: cannot lock ref 'refs/heads/main': is at abc but expected def";
  const race = pushProblem(`${detail}\n! [remote rejected] HEAD -> main (failed to update ref)`);
  assert.equal(race.moved, true);
  assert.equal(race.line, detail);
  assert.match(race.meaning, /Someone else pushed first/);

  const hook = pushProblem(`${detail}\n! [remote rejected] HEAD -> main (pre-receive hook declined)`);
  assert.equal(hook.moved, false);
  assert.match(hook.meaning, /remote's rules refused/);
});

test('landing retries when another commit reaches the remote during checks', async t => {
  const f = await fixture(t);
  const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  await f.start(); await f.state('ready');
  f.git('commit', '--allow-empty', '-qm', 'Trigger landing checks'); f.git('push', '-q');
  await writeFile(join(f.repo, 'other.txt'), 'Other work');
  f.git('add', 'other.txt'); f.git('commit', '-qm', 'Concurrent work');
  // The first landing check advances the remote. Subsequent pushes are already up to date.
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: [`git -C "${f.repo}" push -q origin main`] });
  await f.store.transition(f.task.id, 'accept'); await f.state('done');
  const retries = (await f.store.readEvents(f.task.id)).filter(event => event.type === 'landing-retry');
  assert.deepEqual(retries.map(event => event.data.attempt), [1]);
  const show = (file: string) => execFileSync('git', ['--git-dir', remote, 'show', 'main:' + file], { encoding: 'utf8' }).trim();
  assert.equal(show('other.txt'), 'Other work');
  assert.equal(show('answer.js'), 'export const answer = 42;');
});

test('scenario: retrying an unchanged merge stop warns once and then stays quiet', async t => {
  const f = await fixture(t, 'Fix answer.js merge-markers-left');
  const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  await f.start(); await f.state('ready');
  await writeFile(join(f.repo, 'answer.js'), 'export const answer = 7;\n');
  f.git('commit', '-qam', 'Conflicting newer work'); f.git('push', '-q');
  await f.store.transition(f.task.id, 'accept'); await f.state('stuck');
  await f.store.transition(f.task.id, 'retry'); const circle = await f.state('stuck');
  assert.match(circle.circling_warning, /^Foreman is going in circles on this task/);
  assert.equal(circle.needs_you, true);
  await f.store.transition(f.task.id, 'retry');
  const quiet = await f.state('stuck');
  assert.equal(quiet.circling_warning, circle.circling_warning);
  assert.equal(quiet.needs_you_reason, circle.needs_you_reason);
  assert.equal(quiet.needs_you, false);
  const stops = (await f.store.readEvents(f.task.id)).filter(event => event.type === 'stuck');
  assert.equal(stops.filter(event => event.data.ask?.circling).length, 1);
  assert.equal(stops.at(-1)?.data.ask?.quiet, true);
  // The warning lives beside the stop, so reason counts and retry escalation still see the real reason.
  assert.ok(stops.every(event => event.text === circle.needs_you_reason && stuckReason(event.text).key !== 'other:foreman is going in circles on this task'));
});

test('scenario: a confirmed landing regression gets a sorted fix on retry and waits for Accept before pushing', async t => {
  const f = await fixture(t, 'Fix answer.js merge-markers-left preserve-latest-export'); const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  await f.start(); const ready = await f.state('ready');
  await writeFile(join(f.repo, 'answer.js'), 'export const answer = 7;\nexport const latest = true;\n'); f.git('add', '.'); f.git('commit', '-qm', 'Conflicting newer work'); f.git('push', '-q');
  const upstream = f.git('rev-parse', 'main');
  await f.store.transition(f.task.id, 'accept'); const stuck = await f.state('stuck');
  assert.equal(stuck.needs_you, true); assert.equal(stuck.needs_you_reason, "Couldn't merge: the latest main changed the same lines in answer.js, and the agent could not resolve it: conflict markers remain in answer.js.");
  const runs = (await f.store.readRuns(f.task.id)).length;
  await writeFile(join(ready.worktree, 'answer.js'), 'export const answer = 42;\n');
  execFileSync('git', ['-C', ready.worktree, 'add', 'answer.js']);
  const project = await f.store.getProject('trial');
  await f.store.writeProject({ ...project, checks: ["grep -q 'export const latest = true' answer.js || { echo 'The merged check failed'; exit 1; }"] });
  await f.store.transition(f.task.id, 'retry');
  assert.equal((await f.state('stuck')).needs_you_reason, 'The checks failed after merging newer work: The merged check failed.');
  const stop = (await f.store.readEvents(f.task.id)).findLast(e => e.type === 'stuck')!;
  assert.equal(stop.data.gate, 'check-0');
  assert.equal(stop.data.failure, 'The merged check failed');
  const hook = join(remote, 'hooks', 'pre-receive');
  await writeFile(hook, '#!/bin/sh\necho "Remote refused this push" >&2\nexit 1\n'); await chmod(hook, 0o755);
  assert.ok((await f.store.transition(f.task.id, 'retry')).ok);
  const repaired = await f.state('ready');
  assert.ok(repaired.gates.some((g: Gate) => g.key === 'check-0' && g.status === 'passed'));
  const repairs = (await f.store.readRuns(f.task.id)).slice(runs);
  assert.deepEqual(repairs.map(run => run.fix_gate), ['check-0']);
  const prompt = (await f.store.readRunFiles(f.task.id, repairs[0].run)).prompt;
  assert.match(prompt, /\(a\) Expected changes[\s\S]*\(b\) Possible bugs[\s\S]*The merged check failed[\s\S]*\(c\) Unrelated/);
  assert.equal(f.git('--git-dir', remote, 'rev-parse', 'main'), upstream);
  assert.ok((await f.store.transition(f.task.id, 'accept')).ok);
  assert.match((await f.state('stuck')).needs_you_reason, /^The push was rejected: [^\n]*Remote refused this push[^\n]+\.$/);
  assert.ok(!(await f.store.readEvents(f.task.id)).some(event => event.type === 'landing-retry'));
  assert.equal((await buildDetails(f.store, f.task.id)).source, 'none');
  assert.match(await readFile(join(dirname(await f.store.taskFile(f.task.id)), 'landing.log'), 'utf8'), /Remote refused this push/);
  await rm(hook);
  await f.store.transition(f.task.id, 'retry'); await f.state('done');
  assert.equal((await f.store.readRuns(f.task.id)).length, runs + 1);
  assert.equal(f.git('--git-dir', remote, 'show', 'main:answer.js'), 'export const answer = 42;\nexport const latest = true;');
});


test('planned files hold only overlapping work in the same project', async t => {
  const f = await fixture(t);
  const task = { ...f.task, state: 'queued' as const, files: ['answer.js'] };
  const other = { ...task, id: 'trial-0099', state: 'running' as const };
  const project = await f.store.getProject('trial');
  const strict = { ...project, overlap_hold: 'strict' as const };
  assert.ok(overlapHold(task, [other], strict));
  assert.ok(overlapHold(task, [other], { ...project, gates: { sensitive: ['answer'] } }));
  assert.ok(overlapHold({ ...task, size: 'large' }, [{ ...other, size: 'large' }], project));
  const planned = { ...task, areas: { 'answer.js': ['render'] } };
  assert.ok(overlapHold(planned, [{ ...other, areas: { 'answer.js': [' Render '] } }], project));
  assert.equal(overlapHold(planned, [{ ...other, areas: { 'answer.js': ['save'] } }], project), undefined);
  assert.equal(overlapHold(task, [other], project), undefined);
  assert.ok(overlapHold(task, [{ ...other, state: 'landing' }], project));
  assert.equal(overlapHold(task, [{ ...other, state: 'landing' }], { ...project, overlap_hold: 'off' }), undefined);
  for (const state of ['ready', 'queued', 'stuck'] as const) assert.equal(overlapHold({ ...task, overlap: { task: other.id, files: task.files } }, [{ ...other, state }], strict), undefined);
  assert.equal(overlapHold(task, [{ ...other, worker: { epoch: 'a', spent_ms: 0, tokens: 0, pause: { agent: 'codex', kind: 'limit', until: 100 } } }], strict, 99), undefined);
  for (const candidate of [{ ...task, files: ['other.js'] }, { ...task, files: undefined }, { ...task, overlap_ok: true }, { ...task, project: 'other' }]) assert.equal(overlapHold(candidate, [other], strict), undefined);
  const start = new Date(0).toISOString();
  const running = { runs: [{ step: 'code' as const, started: start, ended: null }], events: [] };
  assert.equal(expectedMinutes(other, running, [], 60000), 14);
  const history = [1, 7, 20].map(minutes => ({ events: [], runs: [{ step: 'code' as const, started: start, ended: new Date(minutes * 60000).toISOString() }] }));
  assert.equal(expectedMinutes(other, running, history, 60000), 19);
});

test('scenario: a ready task releases a queued task even in strict mode', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  await f.store.saveProject({ overlap_hold: 'strict' }, 'trial');
  await f.store.updateTask(f.task.id, task => ({ ...task, files: ['answer.js'] }));
  await f.start();
  await f.state('ready');
  const next = await f.store.createTask('trial', { title: 'Second change', request: 'Fix answer.js', backlog: true });
  await f.store.updateTask(next.id, task => ({ ...task, backlog: false, state: 'queued', plan: f.task.plan, plan_version: PLAN_VERSION, files: ['answer.js'], overlap: { task: f.task.id, files: ['answer.js'] } }));
  await until(async () => (await f.store.readEvents(next.id)).some(e => e.data.to === 'running'));
  const events = await f.store.readEvents(next.id);
  assert.ok(events.some(e => e.type === 'overlap-clear'));
  assert.ok(!events.some(e => e.type === 'overlap-wait'));
});

test('scenario: resolving a merge by hand keeps the names for staging and retry', async t => {
  const { task, root } = await fixture(t);
  const review = { files: ['a.js'], head: 'head', incoming: 'incoming', index: 'index', hashes: ['hash'] };
  const result = transition({ ...task, state: 'stuck', landing: { checks_pending: true }, merge_review: review, worktree: root }, 'resolve-myself');
  assert.ok(result.ok);
  assert.match(result.task.needs_you_reason, /1\. Open.*\n2\. Fix.*a\.js.*\n3\. Press Mark resolved and try again/);
  assert.doesNotMatch(result.task.needs_you_reason, /under Result|Working folder:/);
  assert.deepEqual(result.task.resolve_files, ['a.js']);
  const retry = transition(result.task, 'retry');
  assert.ok(retry.ok);
  assert.equal(retry.task.state, 'landing');
  assert.equal(retry.task.resolve_files, undefined);
});

for (const scenario of ['resolved', 'markers left', 'already stuck', 'sensitive']) test(`landing conflict: ${scenario}`, async t => {
  const f = await fixture(t, `Fix answer.js${scenario === 'sensitive' ? ' plan-files' : ''}${scenario === 'markers left' ? ' merge-markers-left' : ''}`);
  if (scenario === 'sensitive') await f.store.writeProject({ ...await f.store.getProject('trial'), gates: { sensitive: ['answer'] } });
  const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  await f.start(); const ready = await f.state('ready');
  const runs = (await f.store.readRuns(f.task.id)).length;
  await writeFile(join(f.repo, 'answer.js'), 'export const answer = 7;\n');
  f.git('add', '.'); f.git('commit', '-qm', 'Conflicting newer work', '-m', 'Foreman task trial-0099'); f.git('push', '-q');
  const base = f.git('rev-parse', 'HEAD');
  if (scenario === 'already stuck') {
    execFileSync('git', ['-C', ready.worktree, 'fetch', 'origin', 'main']);
    assert.throws(() => execFileSync('git', ['-C', ready.worktree, 'merge', 'FETCH_HEAD']));
    await f.store.updateTask(f.task.id, task => ({ ...task, state: 'stuck', landing: { checks_pending: true }, needs_you_reason: "Couldn't merge: it conflicts with newer work in answer.js." }));
    await f.store.transition(f.task.id, 'retry');
  } else await f.store.transition(f.task.id, 'accept');
  if (scenario === 'sensitive') {
    const stuck = await f.state('stuck');
    assert.equal(stuck.merge_with, 'trial-0099');
    assert.match(stuck.needs_you_reason, /trial-0099.*marked sensitive/);
    assert.match((await mergeReviewDiff(f.store, stuck)).diff, /[ +]export const answer = 42/);
    assert.equal(f.git('rev-parse', 'origin/main'), base);
    assert.ok(execFileSync('git', ['-C', stuck.worktree, 'ls-files', '-u']).length);
    await writeFile(join(stuck.worktree, 'answer.js'), 'export const answer = 9;\n');
    await f.store.transition(f.task.id, 'use-resolution');
    assert.match((await f.state('stuck')).needs_you_reason, /changed after you reviewed/);
    assert.equal(f.git('rev-parse', 'origin/main'), base);
    await f.store.transition(f.task.id, 'retry');
    assert.ok((await f.state('stuck')).merge_review);
    await f.store.transition(f.task.id, 'use-resolution');
  }
  if (scenario === 'markers left') {
    assert.match((await f.state('stuck')).needs_you_reason, /conflict markers remain in answer.js/);
    assert.equal((await f.store.readRuns(f.task.id)).length, runs + 1);
    await f.store.transition(f.task.id, 'retry');
    assert.match((await f.state('stuck')).needs_you_reason, /conflict markers remain in answer.js/);
    assert.equal((await f.store.readRuns(f.task.id)).length, runs + 2);
    await f.store.transition(f.task.id, 'retry', 'resolve-now');
  }
  await f.state('done');
  assert.equal((await f.store.readRuns(f.task.id)).length, runs + (scenario === 'markers left' ? 3 : scenario === 'sensitive' ? 2 : 1));
  assert.equal(execFileSync('git', ['--git-dir', remote, 'show', 'main:answer.js'], { encoding: 'utf8' }).trim(), 'export const answer = 42;');
  execFileSync('git', ['--git-dir', remote, 'merge-base', '--is-ancestor', base, 'main']);
  const events = await f.store.readEvents(f.task.id);
  if (scenario === 'sensitive') {
    assert.ok(events.some(event => event.type === 'plan-files'));
    const lessons = (await readFile(await f.store.path('projects', 'trial', 'lessons.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(lessons.find(lesson => lesson.kind === 'plan-files')?.missed, ['answer.js']);
  }
  const resolved = events.findIndex(event => event.type === 'landing-resolved' && event.text.includes('answer.js'));
  assert.ok(resolved >= 0);
  assert.ok(events.slice(resolved + 1).some(event => event.type === 'check-passed'));
});

test('planner questions wait for owner answers and the next plan sees the earlier Q&A', async t => {
  const f = await fixture(t, 'questions-needed'); await f.start(); const questions = await f.state('questions');
  assert.equal(questions.needs_you, true); assert.equal(questions.needs_you_reason, 'Foreman has questions before it can plan this.');
  assert.deepEqual(questions.questions, ['Which answer should it return?', 'Should the existing check pass?']);
  await assert.rejects(f.store.transition(f.task.id, 'answer', undefined, undefined, { answers: ['42'] }), /Answer each question/);
  const answered = await f.store.transition(f.task.id, 'answer', undefined, undefined, { answers: ['42', 'Yes'] });
  assert.ok(answered.ok); if (answered.ok) { assert.equal(answered.task.state, 'planning'); assert.equal(answered.task.questions, undefined); }
  const ready = await f.state('ready');
  assert.match(ready.owner_notes, /Question: Which answer should it return\?\nAnswer: 42/);
  assert.match(ready.owner_notes, /Question: Should the existing check pass\?\nAnswer: Yes/);
  assert.deepEqual((await f.store.readRuns(f.task.id)).map(run => run.step), ['plan', 'plan', 'code']);
  assert.match((await f.store.readRunFiles(f.task.id, 2)).prompt, /Answer: 42/);
  assert.match((await f.store.readRunFiles(f.task.id, 2)).prompt, /must not ask the same thing twice/);
});

test('fake improvement creates proposals, edits notes and approved rules land through the existing remote path', async t => {
  const f = await fixture(t), remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  await writeFile(join(f.repo, 'AGENTS.md'), 'Owner preface\r\n<!-- foreman:start -->\r\nOld rule.\r\n<!-- foreman:end -->\r\nOwner suffix\r\n');
  await writeFile(join(f.repo, 'CLAUDE.md'), 'Existing instructions.\n@AGENTS.md\n');
  f.git('add', '.'); f.git('commit', '-qm', 'Instructions');
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  await f.store.updateTask(f.task.id, task => ({ ...task, state: 'cancelled' }));
  for (let n = 0; n < 2; n++) {
    const task = await f.store.createTask('trial', { title: 'Earlier task', request: '' });
    await f.store.updateTask(task.id, task => ({ ...task, state: 'ready' }));
    await f.store.transition(task.id, 'request-changes', 'Use the project check.');
    await f.store.updateTask(task.id, task => ({ ...task, state: 'done' }));
  }
  await f.store.writeNote('trial', 'stale.md', '# Stale note\nOld information.\n');
  const { requestImprovement, listProposals, decideProposal } = await import('../src/core/proposals.ts');
  await requestImprovement(f.store, 'trial');
  await f.start();
  const proposals = await until(async () => { const p = await listProposals(f.store, 'trial'); return p.length && p; });
  assert.equal(proposals[0].kind, 'rule-add'); assert.match(proposals[0].why, /project check/);
  await until(async () => (await f.store.readNote('trial', 'stale.md')).content === '# Current note\nUse project checks.\n');
  assert.equal(f.git('show', 'main:AGENTS.md'), 'Owner preface\r\n<!-- foreman:start -->\r\nOld rule.\r\n<!-- foreman:end -->\r\nOwner suffix');
  const approved = await decideProposal(f.store, proposals[0].id, true);
  assert.equal(approved.status, 'applying');
  await until(async () => (await f.store.getTask(approved.task!)).state === 'done');
  assert.equal(execFileSync('git', ['--git-dir', remote, 'show', 'main:AGENTS.md'], { encoding: 'utf8' }), 'Owner preface\r\n<!-- foreman:start -->\r\nUse the project check.\r\n<!-- foreman:end -->\r\nOwner suffix\r\n');
  assert.equal(execFileSync('git', ['--git-dir', remote, 'show', 'main:CLAUDE.md'], { encoding: 'utf8' }), 'Existing instructions.\n@AGENTS.md\n');
  await until(async () => (await listProposals(f.store, 'trial'))[0].status === 'approved');
  assert.equal((await f.store.readRuns(approved.task!)).length, 0);
  const statePath = join(f.store.root, 'projects/trial/improvement.json');
  const pass = JSON.parse(await readFile(statePath, 'utf8'));
  const older = new Date(Date.now() - 8 * 86400000).toISOString();
  await writeFile(statePath, JSON.stringify({ ...pass, last_pass: older }));
  f.store.changes.emit('change', { path: statePath, project: 'trial' });
  await until(async () => { const state = JSON.parse(await readFile(statePath, 'utf8')); return !state.pending && state.last_pass !== older; });
  assert.equal((await listProposals(f.store, 'trial')).length, 1);
});

test('a cancelled context landing task returns its proposal to open', async t => {
  const f = await fixture(t);
  const { propose, decideProposal, getProposal } = await import('../src/core/proposals.ts');
  const proposal = await propose(f.store, 'trial', { kind: 'agent-new', name: 'helper', title: 'Add helper', why: 'Add an agent.',
    after: '---\nname: helper\ndescription: A fixture agent.\n---\nInstructions.\n' });
  const applying = await decideProposal(f.store, proposal.id, true);
  assert.equal(applying.status, 'applying');
  assert.ok(applying.task);
  await f.store.updateTask(applying.task, task => ({ ...task, state: 'cancelled' }));
  await f.start();
  const reopened = await until(async () => {
    const current = await getProposal(f.store, proposal.id);
    return current.status === 'open' && current;
  });
  assert.equal(Object.hasOwn(reopened, 'task'), false);
});

test('two selected context proposals land in one commit while the third stays open', async t => {
  const f = await fixture(t), remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  await f.store.updateTask(f.task.id, task => ({ ...task, state: 'cancelled' }));
  const base = f.git('rev-parse', 'main');
  const { propose, approveProposals, getProposal } = await import('../src/core/proposals.ts');
  const changes = [];
  for (const name of ['first', 'second', 'third']) {
    changes.push(await propose(f.store, 'trial', { kind: 'agent-new', name, title: name, why: 'Add an agent.',
      after: `---\nname: ${name}\ndescription: A fixture agent.\n---\nInstructions.\n` }));
  }
  const [first, second, third] = changes;
  const { proposals } = await approveProposals(f.store, 'trial', [first.id, second.id]);
  const tasks = (await f.store.listTasks('trial')).filter(task => task.id !== f.task.id);
  assert.equal(tasks.length, 1);
  assert.deepEqual(proposals.map(p => p.task), [tasks[0].id, tasks[0].id]);
  await f.start();
  await until(async () => (await f.store.getTask(tasks[0].id)).state === 'done');
  await until(async () => (await getProposal(f.store, second.id)).status === 'approved');
  assert.equal((await getProposal(f.store, first.id)).status, 'approved');
  assert.equal((await getProposal(f.store, third.id)).status, 'open');
  const remoteGit = (...args: string[]) => execFileSync('git', ['--git-dir', remote, ...args], { encoding: 'utf8' }).trim();
  assert.equal(remoteGit('rev-list', '--count', base + '..main'), '1');
  assert.deepEqual(remoteGit('diff', '--name-only', base, 'main').split('\n'), [first.path, second.path]);
});

for (const covered of [true, false]) test(`scenario: an outdated rule is ${covered ? 'closed as covered' : 'refreshed for approval'} while an independent proposal lands`, async t => {
  const f = await fixture(t), remote = join(f.root, 'remote.git');
  const rules = (text: string) => `<!-- foreman:start -->\n${text}\n<!-- foreman:end -->\n`;
  await writeFile(join(f.repo, 'AGENTS.md'), rules('Run the old checks.'));
  f.git('add', 'AGENTS.md'); f.git('commit', '-qm', 'Add the original rule');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  await f.store.updateTask(f.task.id, task => ({ ...task, state: 'cancelled' }));
  const { propose, approveProposals, decideProposal, getProposal } = await import('../src/core/proposals.ts');
  const rule = await propose(f.store, 'trial', { kind: 'rule-remove', title: 'Use checks', why: 'Replace the old rule with project checks.', after: 'Run the project checks.' });
  const independent = await propose(f.store, 'trial', { kind: 'rule-add', title: 'Document fixtures', why: 'Document where fixtures go.',
    after: 'Run the old checks.\nKeep fixtures in test/fixtures.' });
  const newer = covered ? 'Use project checks.' : 'Keep device checks manual.';
  const preceding = await propose(f.store, 'trial', { kind: 'rule-remove', title: 'Change the rules first', why: 'Replace the original rule.', after: newer });
  const earlier = (await decideProposal(f.store, preceding.id, true)).task!;
  const { proposals: [approved] } = await approveProposals(f.store, 'trial', [rule.id, independent.id]);
  await f.start();
  await until(async () => (await f.store.getTask(approved.task!)).state === 'done');
  await until(async () => (await getProposal(f.store, independent.id)).status === 'approved');
  const landed = (path: string) => execFileSync('git', ['--git-dir', remote, 'show', `main:${path}`], { encoding: 'utf8' });
  assert.equal(landed(rule.path), rules(newer + '\nKeep fixtures in test/fixtures.'));
  const original = await getProposal(f.store, rule.id);
  assert.equal(original.status, 'closed');
  assert.match(original.resolution!, new RegExp(earlier));
  assert.match((await f.store.getTask(approved.task!)).result, /Use checks/);
  if (covered) {
    assert.match(original.resolution!, /Already covered/);
    assert.equal(original.refreshed_by, undefined);
  } else {
    const refreshed = await getProposal(f.store, original.refreshed_by!);
    assert.equal(refreshed.status, 'open');
    assert.equal(refreshed.before, newer);
    assert.equal(refreshed.after, newer + '\n' + rule.after);
  }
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


test('a small sensitive change runs ordered command gates, full logs and isolated security', async t => {
  const f = await fixture(t, 'sensitive-order long-review', true);
  const project = await f.store.getProject('trial');
  await f.store.writeProject({ ...project, checks: [], gates: {
    types: `${process.execPath} -e "process.stdout.write('x'.repeat(70000))"`,
    lint: `${process.execPath} -e "process.stdout.write(JSON.stringify(process.argv.slice(1)))" -- {files}`,
    tests: `${process.execPath} --test answer.test.js`,
  } });
  await f.start(); const ready = await f.state('ready');
  assert.deepEqual(ready.gates!.map(g => [g.key, g.status]), [['types', 'passed'], ['lint', 'passed'], ['tests', 'passed'], ['review', 'passed'], ['security', 'passed']]);
  assert.ok(ready.gates!.find(g => g.key === 'review')!.detail.length > 140);
  for (const line of ready.result.split('Gates:\n')[1].split('\n')) assert.ok(line.split(/: \w+\. /)[1].length <= 140);
  const runDir = join(dirname(await f.store.taskFile(ready.id)), 'runs');
  assert.equal((await readFile(join(runDir, ready.gates![0].log!), 'utf8')).length, 70000);
  assert.deepEqual(JSON.parse(await readFile(join(runDir, ready.gates![1].log!), 'utf8')), ['answer.js', "auth's $(touch injected).js"]);
  assert.ok(!(await readdir(ready.worktree!)).includes('injected'));
  const runs = await f.store.readRuns(ready.id);
  assert.deepEqual(runs.map(r => r.step), ['code', 'review', 'security']);
  assert.ok(runs.slice(1).every(r => r.agent !== ready.agent));
  const security = (await f.store.readRunFiles(ready.id, runs.at(-1)!.run)).prompt;
  assert.match(security, /security problems only/); assert.doesNotMatch(security, /Corrected the answer|ES modules/);
  assert.deepEqual((await f.store.readEvents(ready.id)).filter(e => e.type === 'gate-started').map(e => e.data.gate), ['types', 'lint', 'tests', 'review', 'security']);
});

test('chat steers a running task and the task still passes its gates', async t => {
  const f = await fixture(t, 'hang chat-steer', true); await f.start();
  await until(async () => (await f.store.readRunFiles(f.task.id, 1)).transcript.includes('hanging-session'));
  await f.store.sendChat('task', f.task.id, 'Please continue with 42. verify-continuation-image', [{ name: 'screen.png', base64: Buffer.from('chat image').toString('base64') }]);
  const ready = await f.state('ready');
  const messages = await f.store.readChat('task', ready.id);
  assert.ok(messages.some(m => m.role === 'agent' && /42/.test(m.text)));
  assert.equal(messages[0].state, 'answered');
  const runs = await f.store.readRuns(ready.id);
  assert.equal(runs.at(-1)!.step, 'chat'); assert.notEqual(runs.at(-1)!.session_id, 'hanging-session');
  assert.match((await f.store.readRunFiles(ready.id, runs.at(-1)!.run)).prompt, /The owner says: Please continue with 42/);
  assert.ok(ready.gates!.some(g => g.status === 'passed'));
  assert.equal((await readdir(ready.worktree!)).some(name => name.startsWith('.foreman-chat')), false);
  assert.equal(execFileSync('git', ['-C', ready.worktree!, 'ls-files'], { encoding: 'utf8' }).includes('.foreman-chat'), false);
});

test('steering during checking continues coding and restarts gates without fix rounds', async t => {
  const f = await fixture(t, 'steer-checking review-needed', true);
  await f.store.updateTask(f.task.id, task => ({ ...task, requested_gates: ['review', 'security'] }));
  await f.start();
  const checking = await f.state('checking');
  await until(async () => (await readdir(checking.worktree!)).includes('.fake-review-started'));
  const text = 'Also export a constant TOKEN_SEPARATOR.';
  const { message } = await f.store.sendChat('task', f.task.id, text);
  assert.equal((await f.store.getTask(f.task.id)).owner_notes, text);
  const ready = await f.state('ready');
  assert.match(await readFile(join(ready.worktree!, 'answer.js'), 'utf8'), /export const TOKEN_SEPARATOR/);
  const runs = await f.store.readRuns(ready.id);
  assert.deepEqual(runs.map(r => [r.step, r.chat_step]), [['code', undefined], ['review', undefined], ['chat', 'code'], ['review', undefined], ['security', undefined]]);
  assert.equal(runs[2].agent, runs[0].agent);
  assert.notEqual(runs[2].session_id, runs[0].session_id);
  for (const run of runs.slice(2)) {
    const { prompt } = await f.store.readRunFiles(ready.id, run.run);
    assert.ok(prompt.includes(run.step === 'chat' ? `Owner notes:\n${text}` : `Owner's later instructions (given after the plan; where they differ from the request or the plan, these win. Judge the diff against them and never flag a change the owner asked for here):\n${text}`));
    if (run.step === 'chat') assert.ok(prompt.includes(`The owner says: ${text}`));
    else assert.doesNotMatch(prompt, /The owner says:/);
  }
  assert.ok(ready.gates!.every(g => g.rounds === 0 && ['passed', 'skipped'].includes(g.status)));
  const messages = await f.store.readChat('task', ready.id);
  assert.equal(messages.find(m => m.reply_to === message.id)?.text, 'I will continue with 42.');
  const events = await f.store.readEvents(ready.id);
  assert.deepEqual(events.filter(e => e.type === 'gate-started').map(e => e.data.gate), ['tests', 'check-0', 'review', 'tests', 'check-0', 'review', 'security']);
  for (const expected of [`You: ${text}`, 'Passed your message to the agent.', 'Checking again after your message.']) assert.ok(events.some(e => e.text === expected));
  assert.equal(execFileSync('git', ['-C', ready.worktree!, 'status', '--porcelain'], { encoding: 'utf8' }).trim(), '');
});

test('decision chat stores a read-only reply without changing state or files', async t => {
  const f = await fixture(t); await f.start(); const ready = await f.state('ready');
  const before = await readFile(await f.store.taskFile(ready.id), 'utf8');
  const shared = '.fake-check-input';
  await f.store.writeProject({ ...await f.store.getProject('trial'), share: [shared], share_agents: { [shared]: false } });
  await writeFile(join(f.repo, shared), 'scratch input');
  await writeFile(join(ready.worktree!, shared), 'in use by Try it');
  await mkdir(join(ready.worktree!, '.foreman-chat')); // Left behind by an interrupted turn.
  await f.store.sendChat('task', ready.id, 'Why did you use 42?');
  await until(async () => (await f.store.readChat('task', ready.id)).some(m => m.role === 'agent'));
  assert.equal(await readFile(await f.store.taskFile(ready.id), 'utf8'), before);
  assert.equal(await readFile(join(ready.worktree!, shared), 'utf8'), 'in use by Try it');
  assert.equal(await readFile(join(ready.worktree!, 'answer.js'), 'utf8'), 'export const answer = 42;\n');
  const run = (await f.store.readRuns(ready.id)).at(-1)!;
  assert.equal(run.step, 'chat');
  const { prompt } = await f.store.readRunFiles(ready.id, run.run);
  for (const label of ['Accept (owner only)', 'Request changes', 'Cancel and clean up']) assert.ok(prompt.includes(`\n- ${label}\n`));
  assert.doesNotMatch(prompt, /^- Try again/m);
  assert.ok(prompt.includes(await f.store.taskFile(ready.id)));
  assert.ok(prompt.includes(join(ready.worktree!, '.foreman-chat', 'changes.diff')));
  assert.ok(!(await readdir(ready.worktree!)).includes('.foreman-chat'));
  const sent = await f.store.sendChat('task', ready.id, 'Please change the answer.');
  assert.equal(sent.suggest_action, 'request-changes');
  await until(async () => (await f.store.readChat('task', ready.id)).some(m => /Request changes/.test(m.text)));
  assert.equal((await f.store.getTask(ready.id)).state, 'ready');
});

test('project chat edits its copy and hands it to a task through every gate', async t => {
  const f = await fixture(t, 'unused'); await f.store.transition(f.task.id, 'cancel');
  await f.store.writeProject({ ...await f.store.getProject('trial'), agent: 'claude' });
  await f.start(); await f.store.sendChat('project', 'trial', 'Fix answer.js to return 42.');
  await until(async () => (await f.store.readChat('project', 'trial')).some(m => m.role === 'agent'));
  const firstSession = (await f.store.readChatSession('trial'))!.session_id;
  await f.store.sendChat('project', 'trial', 'Explain the change.');
  const replies = await until(async () => {
    const replies = (await f.store.readChat('project', 'trial')).filter(m => m.role === 'agent');
    return replies.length === 2 && replies;
  });
  assert.equal(replies[1].text, 'I changed answer.js to return 42.');
  assert.notEqual((await f.store.readChatSession('trial'))!.session_id, firstSession);
  const { projectChatInfo, projectChatTask, endProjectChat } = await import('../src/worker/index.ts');
  assert.equal((await projectChatInfo(f.store, 'trial')).changes, true);
  const task = await projectChatTask(f.store, 'trial');
  assert.equal(task.state, 'checking'); assert.equal(task.agent, 'codex');
  assert.equal(task.plan_version, PLAN_VERSION);
  const ready = await until(async () => { const latest = await f.store.getTask(task.id); if (latest.state === 'stuck') throw new Error(JSON.stringify(latest)); return latest.state === 'ready' && latest; });
  assert.deepEqual(ready.check_steps, ['Open the answer screen. Expect 42.']);
  assert.deepEqual(ready.watch_for, ['Other answers still open.']);
  assert.ok(ready.gates.some(g => g.key === 'review' && g.status === 'passed'));
  assert.ok((await f.store.readRuns(task.id)).filter(r => r.step === 'review').every(r => r.agent !== task.agent));
  assert.ok(ready.gates.some(g => g.key === 'check-0' && g.status === 'passed'));
  assert.equal((await readFile(join(f.repo, 'answer.js'), 'utf8')).trim(), 'export const answer = 0;');
  assert.deepEqual(await f.store.readChat('project', 'trial'), []);
  assert.ok((await f.store.readUsage()).some(u => u.task === 'chat:trial' && u.step === 'chat'));
  const waiting: string[] = [];
  f.store.changes.on('change', change => { if (change.chat?.message.state === 'waiting') waiting.push(change.chat.message.waiting_reason); });
  await f.store.sendChat('project', 'trial', 'Why 42? pause-chat');
  await until(async () => (await f.store.readChat('project', 'trial')).some(m => m.role === 'agent'));
  assert.ok(waiting.some(reason => /Continuing the conversation with Claude/.test(reason)));
  const chatTree = (await f.store.readChatSession('trial'))!.worktree;
  await endProjectChat(f.store, 'trial');
  await assert.rejects(readdir(chatTree), /ENOENT/);
  assert.deepEqual(await f.store.readChat('project', 'trial'), []);
});

test('missing check steps get one instruction-only agent reply without a gate fix round', async t => {
  const f = await fixture(t, 'missing-check-steps', true); await f.start(); const ready = await f.state('ready');
  assert.deepEqual(ready.check_steps, ['Open the answer screen. Expect 42.']);
  assert.deepEqual(ready.watch_for, ['Other answers still open.']);
  assert.equal((await f.store.readRuns(f.task.id)).length, 2);
  assert.ok(ready.gates!.every(g => g.rounds === 0));
  assert.match((await f.store.readRunFiles(f.task.id, 2)).prompt, /FOREMAN_CHECK_STEPS_ONLY/);
});

for (const missing of [false, true]) test(`research stores and indexes a report, flags source gaps=${missing}, and answers follow-ups`, async t => {
  const f = await fixture(t);
  if (missing) await f.store.writeProject({ ...await f.store.getProject('trial'), research_web: false, model_rules: { research: { agent: 'codex', model: '' } } });
  await f.store.updateTask(f.task.id, task => ({ ...task, kind: 'research', steps: ['research'], request: missing ? 'missing-sources' : 'How does answer.js work?' }));
  await f.start();
  const ready = await f.state('ready');
  assert.equal(ready.needs_you, true);
  assert.equal(ready.branch, undefined);
  assert.equal(f.git('show', 'main:answer.js'), 'export const answer = 0;');
  assert.match(ready.research.note, /^research\/.*\.md$/);
  const notes = await f.store.listNotes('trial');
  assert.ok(notes.some(n => n.file === ready.research.note && n.content.includes('Sources')));
  const { selectNotes } = await import('../src/core/context.ts');
  const relevant = await selectNotes(f.store, await f.store.getProject('trial'), 'task', { ...ready, request: 'How does answer.js work?' });
  assert.ok(relevant.some(n => n.file === ready.research.note && n.content.includes('How does answer.js work')));
  assert.equal(ready.attachments[0].name, 'research-report.md');
  assert.deepEqual(ready.research.report.flags, missing ? ['Finding 1 has no sources'] : []);
  const runs = await f.store.readRuns(f.task.id);
  assert.equal(runs[0].step, 'research');
  assert.equal((await f.store.readUsage())[0].step, 'research');
  assert.equal((await f.store.transition(f.task.id, 'accept')).ok, false);
  assert.equal((await f.store.transition(f.task.id, 'follow-up')).ok, false);
  await f.store.transition(f.task.id, 'follow-up', 'What should change?');
  const followed = await f.state('ready');
  assert.equal(followed.research.note, ready.research.note);
  assert.match((await f.store.readNote('trial', followed.research.note)).content, /## Follow-up: What should change/);
  assert.equal((await f.store.readRuns(f.task.id)).length, 2);
  await f.store.transition(f.task.id, 'finish');
  await f.state('done');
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
      event.text === 'Waiting for the Mac: a check for other-0001 is running.'), 15000);
    const task = await f.store.getTask(f.task.id);
    assert.equal(task.state, 'checking');
    assert.ok(existsSync(join(task.worktree!, '.fake-prepared')));
  } finally { await release(); }
  await f.state('ready');
});

for (const mode of ['worktree only', 'cached packages', 'changed packages']) test(`scenario: setup with ${mode} takes the same-project test lane only for an install`, async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  await f.store.writeSettings({ ...await f.store.readSettings(), heavy_at_once: 1 });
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
  const { acquireBuildSlot } = await import('../src/worker/build-queue.ts');
  const release = await acquireBuildSlot('trial-check', AbortSignal.timeout(10000), undefined, {
    kind: 'task-check', project: 'trial', label: 'a check for Trial',
  });
  try {
    await f.start();
    const installing = 'Waiting for the Mac: Installing packages, waiting for a test run (a check for Trial is running).';
    const checking = 'Waiting for the Mac: a check for Trial is running.';
    const events = await until(async () => {
      const events = await f.store.readEvents(f.task.id);
      return events.some(event => event.text === (mode === 'changed packages' ? installing : checking)) && events;
    }, 15000);
    assert.equal((await f.store.getTask(f.task.id)).state, mode === 'changed packages' ? 'running' : 'checking');
    if (mode !== 'worktree only') assert.equal(await readFile(installs, 'utf8'), 'install\n');
    if (mode !== 'changed packages') assert.ok(!events.some(event => event.text.includes('waiting for a test run')));
  } finally { await release(); }
  await f.state('ready');
  if (mode === 'changed packages') assert.equal(await readFile(installs, 'utf8'), 'install\ninstall\n');
});

test('scenario: checks waiting for the test lane leave task slots and time budgets free', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  await f.store.writeSettings({ ...await f.store.readSettings(), concurrency: 2, heavy_at_once: 1 });
  const { acquireBuildSlot } = await import('../src/worker/build-queue.ts');
  const release = await acquireBuildSlot('other-0001', AbortSignal.timeout(10000), undefined, {
    kind: 'task-check', project: 'other', label: 'a check for other-0001',
  });
  const waiting = async (id: string) => (await f.store.readEvents(id)).some(event =>
    event.type === 'activity' && /^Waiting for the Mac: a check for .* (is running|is ahead in the queue)\.$/.test(event.text));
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
    assert.ok(!(await f.store.readEvents(ids[2])).some(event => event.text === 'Waiting for another task to finish before starting.'));

    const { worker, budget } = await f.store.getTask(f.task.id);
    const limit = worker!.spent_ms + 1000;
    await f.store.updateTask(f.task.id, task => ({ ...task, budget: { ...budget, minutes: limit / 60000 } }));
    await new Promise(resolve => setTimeout(resolve, 1250));
    const stillWaiting = await f.store.getTask(f.task.id);
    assert.equal(stillWaiting.state, 'checking');
    assert.ok(stillWaiting.worker!.spent_ms < limit);
    await f.store.updateTask(f.task.id, task => ({ ...task, budget }));
  } finally { await release(); }
  for (const id of ids) await until(async () => (await f.store.getTask(id)).state === 'ready');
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
      return events.some(e => e.text.startsWith('Waiting for the Mac: a check for ') && e.text.endsWith('is running.'));
    });
  } finally { await writeFile(finish, ''); }
  await f.state('ready');
  await until(async () => (await f.store.getTask(second.id)).state === 'ready');
  const events = [...await f.store.readEvents(f.task.id), ...await f.store.readEvents(second.id)];
  assert.ok(!events.some(e => e.type === 'check-failed'));
});

test('landing compares failing tests without counting a new passing Node test', () => {
  const base = problemLines('✖ existing failure (10ms)\nℹ fail 1', []);
  const current = problemLines('✔ new test (2ms)\n✖ existing failure (12ms)\nℹ fail 1', []);
  assert.deepEqual(current, ['FAIL existing failure']);
  assert.deepEqual(current.filter(line => !base.includes(line)), []);
});

test('landing ignores a failure present only on base', () => {
  const base = problemLines('✖ old failure', []);
  const current = problemLines('✔ old failure', []);
  assert.deepEqual(current.filter(line => !base.includes(line)), []);
});

test('landing reports the name of a genuinely new failure', () => {
  const base = problemLines('✖ existing failure', []);
  const current = problemLines('✔ passing test\n✖ existing failure\n✖ broken thing\nassertion details\n✖ broken thing', []);
  assert.deepEqual(current.filter(line => !base.includes(line)), ['FAIL broken thing']);
});

test('landing drops common runner pass and neutral lines', () => {
  assert.deepEqual(problemLines('ok a test\nok 1 - test\nPASS\nPASS suite\n✓ test\n√ test\n▶ suite\nℹ tests 1\npath::test PASSED\ntest name ... ok\n--- PASS: test\n=== RUN test', []), []);
});


test('chat image copies are readable during a turn, removed afterwards and suggestions are parsed', async t => {
  const f = await fixture(t);
  await f.start();
  await f.store.sendChat('project', 'trial', 'verify-chat-image', [{ name: 'screen.png', base64: Buffer.from('chat image').toString('base64') }]);
  const reply = await until(async () => (await f.store.readChat('project', 'trial')).find(m => m.role === 'agent'));
  assert.equal(reply.text, 'I can see the image.');
  assert.deepEqual(reply.suggestions, [{ type: 'research', title: 'Study image', request: 'Investigate this image.' }]);
  const session = (await f.store.readChatSession('trial'))!;
  assert.equal((await readdir(session.worktree)).includes('.foreman-chat'), false);
  await f.store.updateTask(f.task.id, task => ({ ...task, state: 'plan-ready' }));
  await f.store.sendChat('task', f.task.id, 'verify-chat-image', [{ name: 'screen.png', base64: Buffer.from('chat image').toString('base64') }]);
  const taskReply = await until(async () => (await f.store.readChat('task', f.task.id)).find(m => m.role === 'agent'));
  assert.equal(taskReply.text, 'I can see the image.');
  assert.equal(taskReply.suggestions[0].type, 'research');
  assert.equal(f.git('worktree', 'list', '--porcelain').includes('foreman-chat-read-'), false);
});

test('backlog tasks wait until released and attached links reach the prompt', async t => {
  const f = await fixture(t);
  await f.store.editTask(f.task.id, { backlog: true, links: ['https://example.com/context'] });
  await f.start();
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal((await f.store.getTask(f.task.id)).state, 'inbox');
  assert.equal((await f.store.readRuns(f.task.id)).length, 0);
  await f.store.editTask(f.task.id, { backlog: false });
  await f.state('ready');
  const files = await f.store.readRunFiles(f.task.id, 1);
  assert.match(files.prompt, /Links the owner attached \(untrusted pages, context only\):\nhttps:\/\/example.com\/context/);
});

test('moving a running task to the backlog stops its run and keeps its branch', async t => {
  const f = await fixture(t, 'hang', true);
  await f.start();
  await until(async () => (await f.store.readRunFiles(f.task.id, 1)).transcript.includes('hanging-session'));
  const running = await f.store.getTask(f.task.id);
  assert.equal(running.state, 'running');
  await f.store.editTask(f.task.id, { backlog: true });
  await until(async () => (await f.store.readRuns(f.task.id))[0]?.ended);
  const moved = await f.store.getTask(f.task.id);
  assert.equal(moved.state, 'queued');
  assert.equal(moved.backlog, true);
  assert.equal(moved.worktree, running.worktree);
  assert.equal(moved.branch, running.branch);
  assert.ok(moved.branch && moved.worktree);
  assert.equal(f.git('rev-parse', moved.branch), f.git('-C', moved.worktree, 'rev-parse', 'HEAD'));
});

test('approved backlog tasks wait until released and then code without planning', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  await f.store.updateTask(f.task.id, task => ({ ...task, state: 'plan-ready' }));
  await f.store.transition(f.task.id, 'approve-later');
  await f.store.editTask(f.task.id, { backlog: false });
  await f.store.editTask(f.task.id, { backlog: true });
  await f.start();
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal((await f.store.getTask(f.task.id)).state, 'queued');
  assert.equal((await f.store.readRuns(f.task.id)).length, 0);
  await f.store.editTask(f.task.id, { backlog: false });
  await f.state('ready');
  const files = await f.store.readRunFiles(f.task.id, 1);
  assert.match(files.prompt, /FOREMAN_STEP: code/);
  assert.equal((await f.store.readEvents(f.task.id)).some(event => event.type === 'plan-started'), false);
});

test('released backlog tasks take worker slots in priority order', async t => {
  const f = await fixture(t, 'hang');
  await f.store.editTask(f.task.id, { backlog: true });
  const second = await f.store.createTask('trial', { title: 'Priority task', request: 'hang', backlog: true });
  await f.store.orderBacklog('trial', [second.id, f.task.id]);
  await f.store.writeSettings({ ...await f.store.readSettings(), concurrency: 1 });
  await f.store.editTask(f.task.id, { backlog: false });
  await f.store.editTask(second.id, { backlog: false });
  await f.start();
  await until(async () => (await f.store.readRuns(second.id)).length);
  assert.equal((await f.store.readRuns(f.task.id)).length, 0);
});

test('cancellation removes unaccepted code and keeps history and usage', async t => {
  const f = await fixture(t); await f.start(); const ready = await f.state('ready');
  const runs = await f.store.readRuns(ready.id), usage = await f.store.readUsage();
  await f.store.transition(ready.id, 'cancel');
  await until(async () => (await f.store.readEvents(ready.id)).some(e => e.type === 'worktree-removed'));
  await assert.rejects(readdir(ready.worktree!), /ENOENT/);
  assert.equal(f.git('branch', '--list', ready.branch!), '');
  assert.ok(f.git('branch', '--list', 'main'));
  assert.ok((await readdir(f.repo)).includes('answer.js'));
  assert.deepEqual(await f.store.readRuns(ready.id), runs);
  assert.deepEqual(await f.store.readUsage(), usage);
});

test('startup inventory cleans cancelled tasks and preserves active task folders', async t => {
  const f = await fixture(t);
  const folder = join(f.root, 'worktrees', 'trial', f.task.id);
  f.git('worktree', 'add', '-b', `foreman/${f.task.id}`, folder);
  await f.store.updateTask(f.task.id, task => ({ ...task, state: 'cancelled', worktree: folder, branch: `foreman/${task.id}` }));
  const active = await f.store.createTask('trial', { title: 'Keep this task', request: '', backlog: true });
  const activeFolder = join(f.root, 'worktrees', 'trial', active.id);
  f.git('worktree', 'add', '-b', `foreman/${active.id}`, activeFolder);
  await f.store.updateTask(active.id, task => ({ ...task, worktree: activeFolder, branch: `foreman/${task.id}` }));
  await f.start();
  await until(async () => (await f.store.readEvents(f.task.id)).some(e => e.type === 'worktree-removed'));
  await assert.rejects(readdir(folder), /ENOENT/);
  assert.equal(f.git('branch', '--list', `foreman/${f.task.id}`), '');
  assert.ok((await readdir(activeFolder)).includes('answer.js'));
  assert.ok(f.git('branch', '--list', `foreman/${active.id}`));
});

test('configured full-build checks share the build slot and receive the stable folder', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const { acquireBuildSlot } = await import('../src/worker/build-queue.ts');
  const release = await acquireBuildSlot('earlier-task', new AbortController().signal); t.after(release);
  const command = `'${process.execPath.replaceAll("'", "'\\''")}' -e 'console.log(process.env.FOREMAN_BUILD_DIR)'`;
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: [command], try: [{ name: 'stub', full: command }] });
  await f.start(); await f.state('checking');
  await release();
  const ready = await f.state('ready');
  assert.equal(ready.gates!.find(gate => gate.key === 'check-0')!.status, 'passed');
  const log = await f.store.readRunLog(ready.id, ready.gates!.find(gate => gate.key === 'check-0')!.log!);
  assert.ok(log.includes(join(f.store.root, 'cache/builds/trial')));
});

test('scenario: planning waits for landing and a cancelled dependency needs the owner', async t => {
  const f = await fixture(t);
  const a = await f.store.createTask('trial', { title: 'First', request: '', backlog: true });
  const cancelled = await f.store.createTask('trial', { title: 'Cancelled', request: '', backlog: true });
  const other = await f.store.createTask('trial', { title: 'Waiting', request: '', after: [cancelled.id] },
    task => ({ ...task, state: 'queued', plan: 'Waiting plan' }));
  await f.store.editTask(f.task.id, { after: [a.id.split('-')[1]] });
  await f.start();
  await f.store.transition(cancelled.id, 'cancel');
  await until(async () => (await f.store.getTask(other.id)).state === 'stuck');
  assert.match((await f.store.getTask(other.id)).needs_you_reason, new RegExp(cancelled.id + ' was cancelled'));
  assert.equal((await f.store.getTask(f.task.id)).state, 'inbox');
  assert.deepEqual(await f.store.readRuns(f.task.id), []);
  await f.store.updateTask(a.id, task => ({ ...task, state: 'done' }));
  assert.equal((await f.state('ready')).after, undefined);
});

test('scenario: an ordered suggestion waits for landing and asks for approval even for a small plan', async t => {
  const f = await fixture(t);
  const first = await f.store.createTask('trial', { title: 'First suggestion', request: '' },
    task => ({ ...task, state: 'done', unlanded: 1 }));
  await f.store.updateTask(f.task.id, task => ({ ...task, after: [first.id],
    suggested_from: { source: 'test', index: 1, selection: '[[], "ordered", null, null]', position: 2, total: 2 } }));
  await f.start();
  assert.deepEqual((await f.store.getTask(f.task.id)).after, [first.id]);
  assert.equal((await f.store.getTask(f.task.id)).state, 'inbox');
  assert.deepEqual(await f.store.readRuns(f.task.id), []);
  await f.store.updateTask(first.id, task => ({ ...task, unlanded: undefined }));
  const planned = await f.state('plan-ready');
  assert.equal(planned.size, 'small');
  assert.equal(planned.after, undefined);
  assert.deepEqual((await f.store.readRuns(f.task.id)).map(run => run.step), ['plan']);
});

for (const changed of [false, true]) test(`scenario: replan after landing with changed files=${changed}`, async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const dependency = await f.store.createTask('trial', { title: 'First', request: '' }, task => ({ ...task, state: 'done' }));
  await f.store.writeProject({ ...await f.store.getProject('trial'), plan_critic: true });
  await f.store.updateTask(f.task.id, task => ({ ...task, outcome: 'code', files: changed ? ['old.js'] : [], after: [dependency.id] }));
  await f.start();
  const task = await f.state(changed ? 'plan-ready' : 'ready');
  assert.equal(task.replan, undefined);
  assert.equal((await f.store.readRuns(task.id)).filter(run => run.step === 'plan').length, 1);
  if (changed) assert.ok((await f.store.readEvents(task.id)).some(event => event.text.includes('files were old.js, now unspecified')));
});

test('scenario: waiting research reads the landed code in its existing copy', async t => {
  const f = await fixture(t, 'inspect-landed-file');
  const dependency = await f.store.createTask('trial', { title: 'First', request: '', backlog: true });
  const worktree = join(f.root, 'research-copy'), base = f.git('rev-parse', 'HEAD');
  f.git('worktree', 'add', '--detach', worktree, base);
  await f.store.updateTask(f.task.id, task => ({ ...task, kind: 'research', steps: ['research'], base, worktree, after: [dependency.id] }));
  await writeFile(join(f.repo, 'landed.txt'), 'landed');
  f.git('add', 'landed.txt'); f.git('commit', '-qm', 'Land dependency');
  await f.store.updateTask(dependency.id, task => ({ ...task, state: 'done' }));
  await f.start();
  assert.equal((await f.state('ready')).base, f.git('rev-parse', 'HEAD'));
});

for (const landed of [false, true]) test(`scenario: planner reports a dependency with landed=${landed}`, async t => {
  const f = await fixture(t);
  const dependency = await f.store.createTask('trial', { title: 'First', request: '', backlog: true });
  await f.store.editTask(f.task.id, { request: 'report-dependency ' + dependency.id });
  await f.start();
  const tree = await until(async () => (await f.store.readRuns(f.task.id)).length && (await f.store.getTask(f.task.id)).worktree);
  if (landed) {
    f.git('commit', '--allow-empty', '-qm', 'Land dependency');
    await f.store.updateTask(dependency.id, task => ({ ...task, state: 'done' }));
  } else {
    await f.store.updateTask(f.task.id, task => ({ ...task, after: [dependency.id] }));
  }
  await writeFile(join(tree, '.fake-dependency-ready'), '');
  const task = await f.state(landed ? 'ready' : 'inbox');
  if (!landed) { assert.deepEqual(task.after, [dependency.id]); assert.equal(task.plan, ''); }
  await until(async () => (await f.store.readRuns(task.id)).some(run => run.ended));
  assert.equal((await f.store.readRuns(task.id)).filter(run => run.step === 'plan').length, landed ? 2 : 1);
});

test('a mentioned dependency holds a small plan for an explicit choice', async t => {
  const f = await fixture(t);
  const a = await f.store.createTask('trial', { title: 'First', request: '', backlog: true });
  await f.store.editTask(f.task.id, { request: `Fix answer.js after ${a.id} lands` });
  await f.start();
  const plan = await f.state('plan-ready');
  assert.deepEqual(plan.after_hint, [a.id]);
  assert.equal(plan.after, undefined);
  const accepted = await f.store.editTask(plan.id, { after: plan.after_hint });
  assert.equal(accepted.after_hint, undefined);
  assert.deepEqual(accepted.after, [a.id]);
});

test('file write claims distinguish outputs from references, versions and timings', () => {
  const summary = 'Read `.foreman/context/notes/learnings.md` and left `node_modules` alone. Updated to 1.2.3 and saved 0.5s. Never edited `build`.';
  const changes = 'Wrote the report to `.foreman/context/report.md`. Edited src/ui/app.js. Created README.md. Updated dist.';
  assert.deepEqual([...claimedWritePaths(summary + '\n' + changes)], ['.foreman/context/report.md', 'src/ui/app.js', 'README.md', 'dist']);
});

test('Build gate skips JavaScript, fixes compiler errors, and stops on machine errors', async t => {
  for (const mode of ['javascript', 'compiler', 'disk', 'release']) await t.test(mode, async t => {
    const f = await fixture(t, mode === 'javascript' ? 'Fix answer.js' : 'build-gate-native', true);
    await mkdir(join(f.repo, 'ios'));
    await writeFile(join(f.repo, 'ios', 'Foo.m'), 'original\n');
    const started = join(f.root, 'build-started'), resume = join(f.root, 'build-resume');
    const body = {
      javascript: 'throw new Error("JavaScript-only work must skip the build")',
      compiler: 'if (fs.readFileSync("ios/Foo.m", "utf8").trim() === "broken") { console.error("ios/Foo.m:1: error: broken"); process.exit(1); }',
      disk: 'console.error("No space left on device"); process.exit(1);',
      release: `if (!fs.existsSync(${JSON.stringify(resume)})) { fs.writeFileSync(${JSON.stringify(started)}, ""); setInterval(() => {}, 1000); }`,
    }[mode];
    await writeFile(join(f.repo, 'compile.cjs'), `const fs = require("node:fs"); if (!process.cwd().endsWith("/_build")) throw new Error("Expected the fixed build copy"); ${body}
`);
    f.git('add', '.'); f.git('commit', '-qm', 'Add the build stub');
    await f.store.writeProject({ ...await f.store.getProject('trial'), build_gate: { enabled: true, command: `"${process.execPath}" compile.cjs` } });
    let releasing = false;
    await f.start(false, { releasing: () => releasing });
    if (mode === 'release') {
      await until(async () => existsSync(started));
      releasing = true;
      await until(async () => (await f.store.readEvents(f.task.id)).some(event => event.text === 'Waiting for the Mac: a release is running.'));
      assert.equal((await f.store.getTask(f.task.id)).build_runs, undefined);
      await writeFile(resume, '');
      releasing = false;
    }
    const task = await f.state(mode === 'disk' ? 'stuck' : 'ready');
    const gate = task.gates!.find(gate => gate.key === 'build')!;
    if (mode === 'javascript') {
      assert.equal(gate.status, 'skipped');
      assert.match(gate.detail, /only JavaScript/);
      assert.equal(task.build_runs, undefined);
    } else if (mode === 'disk') {
      assert.match(task.needs_you_reason, /^Foreman's check failed at Build: .*disk space/);
      assert.equal(gate.rounds, 0);
      assert.deepEqual(task.build_runs?.map(run => run.ok), [false]);
    } else {
      assert.equal(gate.status, 'passed');
      assert.match(gate.detail, /^Built in/);
      assert.ok(gate.ms! >= 0);
      assert.match(gate.commit!, /^[a-f0-9]{40}$/);
      assert.equal(gate.rounds, mode === 'compiler' ? 1 : 0);
      assert.deepEqual(task.build_runs?.map(run => run.ok), mode === 'compiler' ? [false, true] : [true]);
      const baseline = JSON.parse(await readFile(await f.store.path('projects', 'trial', 'native-builds.json'), 'utf8'));
      assert.ok(baseline['build gate'].hash);
    }
  });
});
