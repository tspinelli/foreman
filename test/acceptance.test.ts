import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { secretsStop } from '../src/core/stuck-reasons.ts';
import { transition } from '../src/core/transitions.ts';
import type { Project, Task } from '../src/core/types.ts';
import { ownChange, sinceAccepted } from '../src/worker/acceptance.ts';
import { requiredGates } from '../src/worker/config.ts';
import { estimatePlanRisk, planHasApprovalConcerns, planMustWait, planRiskForDiff, reviewRisk, riskIncreased, taskDiffRisk, taskReviewRisk } from '../src/worker/review-risk.ts';

async function fixture(t: TestContext, text: string) {
  const repo = await mkdtemp(join(tmpdir(), 'foreman-acceptance-'));
  t.after(() => rm(repo, { recursive: true, force: true }).catch(error => {
    if (error.code !== 'EPERM' && error.code !== 'ENOTEMPTY') throw error;
  }));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Foreman Test', '-c', 'user.email=test@example.invalid',
    '-c', 'core.filemode=true', ...args], { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  const write = (file: string, content: string) => writeFile(join(repo, file), content);
  const commit = (parent?: string) => {
    git('add', '-A');
    const head = git('commit-tree', git('write-tree'), '-m', 'Fixture snapshot', ...(parent ? ['-p', parent] : []));
    git('update-ref', 'HEAD', head);
    return head;
  };
  await write('a.txt', text);
  await write('b.txt', text);
  const base = commit();
  const snapshot = (from = base) => ownChange(repo, from, AbortSignal.timeout(10_000));
  return { repo, write, commit, base, snapshot, ref: (name: string, commit: string) => git('update-ref', 'refs/heads/' + name, commit) };
}

test('upstream lines shifting the same hunk keep the fingerprint', async t => {
  const text = 'heading\nfirst\nsecond\nthird\nold\nfifth\nsixth\nseventh\n';
  const f = await fixture(t, text);
  await f.write('a.txt', text.replace('old', 'new'));
  f.commit(f.base);
  const accepted = await f.snapshot();
  await f.write('a.txt', 'upstream addition\n' + text);
  const mergedBase = f.commit(f.base);
  await f.write('a.txt', 'upstream addition\n' + text.replace('old', 'new'));
  f.commit(mergedBase);
  const merged = await f.snapshot(mergedBase);
  assert.notEqual(merged.head, accepted.head);
  assert.equal(merged.id, accepted.id);
});

test('changing a task line changes the fingerprint and shows the changed hunk', async t => {
  const f = await fixture(t, 'old\n');
  await f.write('a.txt', 'accepted\n');
  f.commit(f.base);
  const accepted = await f.snapshot();
  await f.write('a.txt', 'revised\n');
  f.commit(f.base);
  const revised = await f.snapshot();
  assert.notEqual(revised.id, accepted.id);
  assert.deepEqual(sinceAccepted(accepted, revised), [{ file: 'a.txt', removed: ['-old', '+accepted'], added: ['-old', '+revised'] }]);
});

test('a changed hunk with the same edited lines shows a file note', async t => {
  const f = await fixture(t, 'heading\nold\n');
  await f.write('a.txt', 'heading\nnew\n');
  f.commit(f.base);
  const accepted = await f.snapshot();
  await f.write('a.txt', 'new heading\nold\n');
  const mergedBase = f.commit(f.base);
  await f.write('a.txt', 'new heading\nnew\n');
  f.commit(mergedBase);
  const merged = await f.snapshot(mergedBase);
  assert.notEqual(merged.id, accepted.id);
  assert.deepEqual(sinceAccepted(accepted, merged), [{
    file: 'a.txt', notes: ["The task's edited lines are the same. Their surrounding lines or location changed."], removed: [], added: [],
  }]);
});

test('the same edit in an identical block or another file has a different fingerprint', async t => {
  const block = 'first\nsecond\nthird\nold\nfifth\nsixth\nseventh\n';
  const edited = block.replace('old', 'new');
  const f = await fixture(t, block + block);
  await f.write('a.txt', edited + block);
  f.commit(f.base);
  const first = await f.snapshot();
  await f.write('a.txt', block + edited);
  f.commit(f.base);
  assert.notEqual((await f.snapshot()).id, first.id);
  await f.write('a.txt', block + block);
  await f.write('b.txt', edited + block);
  f.commit(f.base);
  assert.notEqual((await f.snapshot()).id, first.id);
});

test('a mode-only change shows a permissions note without lines', async t => {
  const f = await fixture(t, 'old\n');
  const accepted = await f.snapshot();
  await chmod(join(f.repo, 'a.txt'), 0o755);
  f.commit(f.base);
  const executable = await f.snapshot();
  assert.notEqual(executable.id, accepted.id);
  assert.deepEqual(sinceAccepted(accepted, executable), [{
    file: 'a.txt', notes: ['This file is newly changed by this task.', 'File permissions changed (now executable).'], removed: [], added: [],
  }]);
});

test('ready carries acceptance only after passed or skipped gates and before send-back', () => {
  const reviewed_change = { id: 'reviewed', head: 'head' };
  const ready: Task = {
    id: 'trial-0001', project: 'trial', title: 'Keep acceptance', state: 'ready', needs_you: true, needs_you_reason: '',
    source: 'direct', size: 'small', steps: ['code', 'check'], agent: 'codex', model: '', budget: { minutes: 1, tokens: 1 },
    created: '', updated: '', request: '', plan: '', result: '', owner_notes: '', attachments: [], reviewed_change, since_accepted: [],
  };
  const accepted = transition(ready, 'accept');
  assert.ok(accepted.ok);
  assert.deepEqual(accepted.task.accepted_change, reviewed_change);
  assert.equal(accepted.task.since_accepted, undefined);
  const checking: Task = { ...accepted.task, state: 'checking', carry_acceptance: true,
    gates: [{ key: 'tests', name: 'Tests', status: 'passed', detail: '', why: '', rounds: 0 }] };
  const carried = transition(checking, 'ready');
  assert.ok(carried.ok);
  assert.equal(carried.task.state, 'landing');
  assert.equal(carried.task.carry_acceptance, undefined);
  assert.equal(carried.event.type, 'acceptance-kept');
  assert.equal(carried.event.data.carried, true);
  assert.equal(transition({ ...checking, gates: [{ ...checking.gates![0], status: 'failed' }] }, 'ready').ok, false);
  const sentBack = transition({ ...checking, state: 'ready' }, 'request-changes', 'Try again.');
  assert.ok(sentBack.ok);
  assert.equal(sentBack.task.accepted_change, undefined);
  const checkedAgain = transition({ ...sentBack.task, state: 'checking', carry_acceptance: true }, 'ready');
  assert.ok(checkedAgain.ok);
  assert.equal(checkedAgain.task.state, 'ready');

  const decision: Task = { ...checking, state: 'decision', branch: 'trial-0001',
    decision: { report: 'The work can stop here.', choices: [{ label: 'Stop here', effect: 'Close the report', action: 'none' }] } };
  const unlanded: Task = { ...decision, state: 'done', unlanded: 1 };
  const flagged: Task = { ...checking, state: 'stuck', needs_you_reason: secretsStop,
    secrets: { found: [{ file: 'fixture.txt', line: 1, rule: 'example-rule' }] } };
  for (const [action, task, state, note] of [
    ['retry', flagged, 'queued', 'Remove the flagged value.'],
    ['stop-here', decision, 'queued'],
    ['choose', decision, 'queued', 'Stop here'],
    ['finish-unlanded', decision, 'done'],
    ['land', unlanded, 'queued'],
  ] as const) {
    const result = transition(task, action, note);
    assert.ok(result.ok, action);
    assert.equal(result.task.state, state, action);
    assert.equal(result.task.accepted_change, undefined, action);
    assert.equal(result.task.carry_acceptance, undefined, action);
    if (state === 'queued') {
      const rechecked = transition({ ...result.task, state: 'checking' }, 'ready');
      assert.ok(rechecked.ok, action);
      assert.equal(rechecked.task.state, 'ready', action);
    }
  }
});

test('review risk follows the actual Git diff and enforces the corresponding review gates', async t => {
  const f = await fixture(t, 'old\n');
  const project: Project = {
    id: 'risk-fixture', name: 'Risk fixture', repo: f.repo, subdir: '', setup: '', checks: [],
    agent: 'codex', rules: '', base: 'risk-base', shared_rules: join(f.repo, 'team.md'),
    gates: { sensitive: ['private-style.css'], types: 'types', lint: 'lint' },
  };
  const task = { worktree: f.repo, lane: 'fast', size: 'small', steps: [], requested_gates: ['security'] } as unknown as Task;
  const signal = AbortSignal.timeout(60_000);
  await f.write('source.js', '// Old explanation\nexport const value = 1;\n');
  const sourceBase = f.commit(f.base);
  f.ref(project.base!, sourceBase);
  await f.write('source.js', '// New explanation\nexport const value = 1;\n');
  f.commit(sourceBase);
  assert.deepEqual(await taskReviewRisk(project, task, signal), { level: 'low', reason: 'comments only' });

  await f.write('README.md', '# Guide\n');
  await f.write('highlights.css', '.highlight { font-weight: bold; }\n');
  await f.write('download.test.ts', 'test("downloads", () => {});\n');
  f.commit(sourceBase);
  const low = await taskReviewRisk(project, task, signal);
  assert.equal(low.level, 'low');
  assert.equal(low.style, true);
  const { files } = await f.snapshot(sourceBase);
  for (const path of ['README.md', 'highlights.css', 'download.test.ts'])
    assert.equal(reviewRisk(project, files.filter(file => file.file === path)).level, 'low', path);
  const gates = (overrides: Partial<Task>) => requiredGates(project, { ...task, review_risk: low, ...overrides }, []).map(g => g.key);
  assert.deepEqual(gates({}), ['types', 'lint', 'tests']);
  assert.deepEqual(gates({ lane: 'full' }), ['types', 'lint', 'tests']);
  assert.deepEqual(gates({ lane: 'full', requested_gates: ['review', 'security'] }), ['types', 'lint', 'tests', 'review']);

  const raisedTask: Task = { ...task, review_risk: low, review_risk_min: 'high' };
  assert.deepEqual(await taskDiffRisk(project, raisedTask, signal), low);
  const raised = await taskReviewRisk(project, raisedTask, signal);
  assert.deepEqual(raised, { level: 'high', reason: 'Raised by the owner' });

  await f.write('source.js', 'export const value = 2;\n');
  f.commit(sourceBase);
  assert.equal(reviewRisk(project, (await f.snapshot(sourceBase)).files).level, 'normal');

  await f.write('private-style.css', '.private { display: none; }\n');
  f.commit(sourceBase);
  const high = await taskReviewRisk(project, task, signal);
  assert.deepEqual(high, { level: 'high', reason: 'Protected or destructive change in private-style.css' });
  assert.deepEqual(requiredGates(project, { ...task, review_risk: high }, []).map(g => g.key), ['types', 'lint', 'tests', 'review', 'security']);

  const expected = {
    'README.md': 'low', 'docs/guide.md': 'low', 'notes.md': 'low',
    'AGENTS.md': 'normal', 'AGENTS.override.md': 'normal', 'sub/CLAUDE.local.md': 'normal', 'sub/CLAUDE.md': 'normal', 'skills/x/SKILL.md': 'normal', 'rules/safety.md': 'normal',
    '.claude/agents/a.md': 'normal', 'prompts/review.txt': 'normal', 'team.md': 'normal', 'src/worker/prompts.ts': 'normal',
    'GEMINI.md': 'normal', 'SKILL.md': 'normal', 'skills/x/guide.md': 'normal', 'review.prompt.md': 'normal',
    'ios/README.md': 'low', 'src/modules/x.css': 'low', 'ios/View.swift': 'normal',
    'ios/Info.plist': 'high', 'patches/library.patch': 'high', 'yarn.lock': 'high',
    'src/AuthenticationService.ts': 'high', 'src/AuthorizationPolicy.ts': 'high',
    'src/worker/cleanup.ts': 'high', 'CMakeLists.txt': 'high', 'Jenkinsfile': 'high',
    'src/worker/merge-state.ts': 'high', 'src/worker/local-base.ts': 'high', 'src/worker/stage-command.ts': 'high',
    'android/app/src/main/AndroidManifest.xml': 'high', 'setup.py': 'high', 'setup.cfg': 'high',
    'pubspec.yaml': 'high', 'pubspec.lock': 'high',
    '.gitlab-ci.yml': 'high', 'azure-pipelines.yml': 'high',
    'remove-file.js': 'high', 'unlink-file.js': 'high', 'remove-directory.js': 'high', 'remove-sync.js': 'high',
    'cleanup.test.ts': 'low',
  };
  const deletion = {
    'remove-file.js': 'await fs.rm(path);',
    'unlink-file.js': 'await fs.unlink(path);',
    'remove-directory.js': 'await fs.rmdir(path);',
    'remove-sync.js': 'fs.rmSync(path);',
    'cleanup.test.ts': 'test("cleans up", t => t.after(() => rm(dir, { recursive: true })));',
  };
  for (const path of Object.keys(expected)) {
    await mkdir(join(f.repo, path, '..'), { recursive: true });
    await f.write(path, (deletion[path as keyof typeof deletion] ?? 'fixture') + '\n');
  }
  await f.write('src/worker/prompts.ts', '// Original instructions\n');
  const promptBase = f.commit(sourceBase);
  const classified = (await f.snapshot(sourceBase)).files;
  for (const [path, level] of Object.entries(expected))
    assert.equal(reviewRisk(project, classified.filter(file => file.file === path)).level, level, path);

  f.ref(project.base!, promptBase);
  await f.write('src/worker/prompts.ts', '// Updated instructions\n');
  const commentBase = f.commit(promptBase);
  assert.deepEqual(await taskReviewRisk(project, task, signal), {
    level: 'normal', reason: 'Agent instruction or rule files changed: src/worker/prompts.ts',
  });
  f.ref(project.base!, commentBase);
  for (const [name, separator] of Object.entries({ 'U+2028': '\u2028', 'U+2029': '\u2029', 'bare CR': '\r' })) {
    await f.write('source.js', `// Explanation${separator}console.log('hello');\nexport const value = 2;\n`);
    f.commit(commentBase);
    assert.equal((await taskReviewRisk(project, task, signal)).level, 'normal', name);
  }

  await f.write('source.js', 'export const view = <span>\n// Placeholder\n</span>;\n');
  const jsxBase = f.commit(commentBase);
  f.ref(project.base!, jsxBase);
  await f.write('source.js', 'export const view = <span>\n// {renderValue()}\n</span>;\n');
  f.commit(jsxBase);
  assert.equal((await taskReviewRisk(project, task, signal)).level, 'normal', 'JSX text in a .js file');
});

test('plan approval concerns distinguish ordinary wording from explicit concerns', () => {
  const project = { subdir: '' } as Project;
  const plan = { size: 'small', files: ['answer.js'], done_when: 'No open questions.', approval_concerns: [],
    plan_markdown: 'No data migration is needed. Changing the settings page is out of scope.' };
  assert.equal(planHasApprovalConcerns(plan), false);
  const notes = '## Good to know\n- The test uses demo data.';
  for (const prefix of ['', '## Before you approve\n\n', '## Before you approve\n- None.\n\n', '## Before you approve\n### None ###\n\n']) {
    const info = { ...plan, plan_markdown: prefix + notes };
    assert.equal(planMustWait(info), false);
    assert.equal(estimatePlanRisk(project, info, planHasApprovalConcerns(info)).level, 'normal');
  }
  for (const details of [{ category: 'native' }, { category: 'deps' }, { category: 'data' }, { files: ['package.json'] }])
    assert.equal(planMustWait({ ...plan, ...details }), false);
  const question = { ...plan, plan_markdown: '## Before you approve\n### Data migration\n- Confirm the migration' };
  const operation = { ...question, sensitive_operations: ['Delete saved answers'] };
  assert.equal(planHasApprovalConcerns(question), true);
  assert.equal(planHasApprovalConcerns({ ...plan, approval_concerns: ['Confirm the migration'] }), true);
  assert.equal(planMustWait(question), true);
  const headingQuestion = { ...plan, plan_markdown: '## Before you approve\n### May I remove offline access?' };
  assert.equal(planHasApprovalConcerns(headingQuestion), true);
  assert.equal(planMustWait(headingQuestion), true);
  assert.equal(planMustWait({ ...plan, sensitive_operations: operation.sensitive_operations }), true);
  const approved = question.plan_markdown + '\n\n## Sensitive operations\n- Delete saved answers';
  const refreshed = { ...operation, plan_markdown: question.plan_markdown + '\n- Delete saved answers',
    approval_concerns: ['Confirm the migration', 'Delete saved answers'] };
  assert.equal(planMustWait(refreshed, approved), false);
  assert.equal(planMustWait(headingQuestion, approved), true);
  assert.equal(planMustWait({ ...question, approval_concerns: ['Confirm the backup'] }, approved), true);
  assert.equal(planMustWait({ ...plan, sensitive_operations: ['Delete all answers'] }, approved), true);
});

test('sending back a high-risk replan keeps the last approved tier for the existing changes', async t => {
  const f = await fixture(t, 'old\n');
  const project: Project = { id: 'risk-fixture', name: 'Risk fixture', repo: f.repo, subdir: '',
    setup: '', checks: [], agent: 'codex', rules: '', base: 'risk-base' };
  f.ref(project.base!, f.base);
  const signal = AbortSignal.timeout(10_000);
  const initial = { state: 'planning', plan_risk: 'normal', plan_auto_approved: true, plan: 'Change source.js.',
    worktree: f.repo, size: 'medium', budget: { tokens: 1000, minutes: 1 } } as Task;
  const queued = transition(initial, 'plan-ready');
  assert.ok(queued.ok);
  assert.equal(queued.task.state, 'queued');
  const started = transition(queued.task, 'start');
  assert.ok(started.ok);
  await f.write('source.js', 'export const value = 1;\n');
  const first = f.commit(f.base);

  const proposed = transition({ ...started.task, state: 'planning', plan_risk: 'high', plan_auto_approved: false }, 'plan-ready');
  assert.ok(proposed.ok);
  assert.equal(proposed.task.state, 'plan-ready');
  const sentBack = transition(proposed.task, 'change-plan', 'Leave auth.js out of the plan.');
  assert.ok(sentBack.ok);
  assert.equal(sentBack.task.state, 'planning');
  const revisedRisk = await planRiskForDiff(project, sentBack.task, 'low', signal);
  assert.equal(revisedRisk, 'normal');

  await f.write('auth.js', 'export const access = false;\n');
  f.commit(first);
  const actual = await taskDiffRisk(project, sentBack.task, signal);
  assert.equal(actual.level, 'high');
  assert.equal(riskIncreased(revisedRisk, actual.level), true);
});
