import test from 'node:test';
import assert from 'node:assert/strict';
import { utimes, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Worker } from '../src/worker/index.ts';
import { promptFor } from '../src/worker/prompts.ts';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { changeRetiredNote } from '../src/core/note-usage.ts';
import { fixture, skill } from './context-fixture.ts';
import { managedEdit, contextIndex, selectNotes, prepareTaskContext, prepareSkills, projectContext } from '../src/core/context.ts';
import type { TaskSummary } from '../src/core/suggestions.ts';

test('page check screenshot guidance is limited to projects that serve Try it pages', async t => {
  const { store } = await fixture(t);
  const project = await store.getProject('trial');
  const task = await store.createTask('trial', { title: 'Update a page', request: 'Capture the changed page' });
  for (const full of ['serve --port {port}', 'open-app']) {
    const web = full.includes('{port}');
    const configured = { ...project, try: [{ name: 'Try it', full }] };
    for (const [step, independence] of [
      ['plan', undefined], ['code', undefined], ['fix', undefined],
      ['critic', undefined], ['critic', 'fresh-session'], ['review', undefined],
    ] as const) {
      const prompt = await promptFor(store, configured, task, step, '', [], undefined, independence);
      assert.equal(/Foreman takes before and after screenshots.*shows them on the task page.*list the pages and states to capture without asking the owner to take or attach screenshots/.test(prompt),
        web && step !== 'review', step);
      assert.equal(prompt.includes('name those pages under “Before you approve”'), web && (step === 'plan' || step === 'critic'), step);
    }
  }
});

test('required fresh review can read the task attachment listed in its prompt without copying unnamed notes', async t => {
  const { store, repo } = await fixture(t);
  const project = await store.getProject('trial');
  await store.writeNote('trial', 'unrelated.md', '# Unrelated\n');
  const bytes = Buffer.from('Attached requirements');
  const task = { ...await store.createTask('trial', { title: 'Review attached requirements', request: 'Follow the attachment',
    attachments: [{ name: 'spec.txt', base64: bytes.toString('base64') }] }), worktree: repo };
  const path = join(repo, '.foreman', 'context', 'attachments', 'spec.txt');
  await prepareTaskContext(store, project, task, repo, [], true);
  const prompt = await promptFor(store, project, task, 'review', '', [], undefined, 'fresh-session', undefined, true);
  assert.ok(prompt.includes(path));
  assert.deepEqual(await readFile(path), bytes);
  await assert.rejects(readFile(join(repo, '.foreman', 'context', 'notes', 'unrelated.md')), { code: 'ENOENT' });
});

test('managed edits preserve owner bytes and enforce the block budget', () => {
  const before = 'Owner\r\n  \r\n<!-- foreman:start -->\r\nold\r\n<!-- foreman:end -->\r\nEnd\r\n';
  assert.equal(managedEdit(before, 'new\nrule'), before.replace('old', 'new\r\nrule'));
  assert.throws(() => managedEdit(before, Array(59).fill('x').join('\n')), /60 lines/);
  assert.throws(() => managedEdit('<!-- foreman:start -->\nowner', 'x'), /markers/);
});

test('a rule suggestion at budget names enough removable lines in the managed block', async t => {
  const { store, repo, git } = await fixture(t);
  const { proposeReviewedRule, decideProposal, applyProposalFile } = await import('../src/core/proposals.ts');
  const project = { ...await store.getProject('trial'), rule_budget_kb: { shared: 8, project: 1 } };
  await store.writeProject(project);
  const outside = 'Extra formatting guidance ' + 'long wording '.repeat(10).trim(), managed = 'Prefer short headings in guides and keep each heading on one line.';
  const path = join(repo, 'AGENTS.md'), source = managedEdit(outside + '\n' + 'Existing guidance '.repeat(40).trim() + '\n', managed + '\nExisting managed rule.');
  await writeFile(path, source); git('add', '.'); git('commit', '-qm', 'Rules near budget');
  const after = 'Keep saved guides available during interrupted downloads.';
  const history: TaskSummary[] = Array.from({ length: 3 }, (_, i) => ({
    id: `trial-000${i + 1}`, title: 'Saved guides', category: 'logic', files: [], finished: new Date().toISOString(),
    fix_rounds: 1, send_backs: 0, reopened: 0, signals: [{ kind: 'review', text: 'Interrupted downloads lose saved guides.' }],
  }));
  const item = { kind: 'rule-add' as const, title: 'Keep saved guides', after, why: 'Repeated lost guides.',
    expected: 'Saved guides stay available.', no_check: 'Reviewers judge whether stale guides remain useful.', tasks: history.map(task => task.id) };
  await assert.rejects(proposeReviewedRule(store, project, item, history, [], source), /enough room/);
  await assert.rejects(proposeReviewedRule(store, project, { ...item, make_room: [{ line: outside }] }, history, [], source), /managed rules/);
  // These cuts outweigh the new line, but the rules would still be over the smaller budget.
  await assert.rejects(proposeReviewedRule(store, { ...project, rule_budget_kb: { shared: 8, project: 0.9 } },
    { ...item, make_room: [{ line: managed }] }, history, [], source), /enough room/);
  const draft = await proposeReviewedRule(store, project, { ...item, make_room: [{ line: managed }] }, history, [], source);
  const approved = await decideProposal(store, draft.id, true);
  await applyProposalFile(store, approved, repo);
  assert.equal(await readFile(path, 'utf8'), managedEdit(source, 'Existing managed rule.\n' + after));
  const grown = 'Newer guidance. '.repeat(4) + '\n' + source;
  await writeFile(path, grown);
  await assert.rejects(applyProposalFile(store, approved, repo), /enough room/);
  assert.equal(await readFile(path, 'utf8'), grown);
});

test('index lists descriptions and paths without note or skill bodies; shared runtime copies stay untracked', async t => {
  const f = await fixture(t), project = await f.store.getProject('trial');
  await writeFile(join(f.repo, 'AGENTS.md'), '<!-- foreman:start -->\nManaged rule.\n<!-- foreman:end -->\nOwner text.\n');
  await f.store.writeNote('trial', 'build.md', '---\ndescription: Build notes for native changes.\n---\nSECRET NOTE BODY\n');
  await mkdir(join(f.store.root, 'skills', 'check-build'), { recursive: true });
  await writeFile(join(f.store.root, 'skills', 'check-build', 'SKILL.md'), skill + '\nSECRET SKILL BODY\n');
  const notes = await selectNotes(f.store, project, 'task', { title: 'Native build', plan: '', request: '', owner_notes: '' });
  const index = await contextIndex(f.store, project, undefined, true, undefined, true, notes);
  assert.match(index, /Managed rule/); assert.match(index, /Build notes for native changes/); assert.match(index, /Checks builds when/);
  assert.doesNotMatch(index, /SECRET|Owner text/);
  const task = await f.store.createTask('trial', { title: 'Read skills', request: '' });
  await f.store.recordRun(task.id, { run: 1, agent: 'claude', model: '', step: 'code', started: task.created, ended: task.created, exit: 0, tokens: { input: 1, cached: 0, output: 1 }, commits: [], session_id: 'read' }, { transcript: JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/tmp/tree/.claude/skills/check-build/SKILL.md' } }] } }) + '\n' });
  assert.equal((await projectContext(f.store, 'trial')).skills[0].used, 1);
  const tree = join(f.root, 'tree'); f.git('worktree', 'add', '-q', '-b', 'trial-task', tree, 'main');
  await prepareSkills(f.store, project, tree);
  assert.equal(await readFile(join(tree, '.claude/skills/check-build/SKILL.md'), 'utf8'), skill + '\nSECRET SKILL BODY\n');
  assert.equal(await readFile(join(tree, '.agents/skills/check-build/SKILL.md'), 'utf8'), skill + '\nSECRET SKILL BODY\n');
  assert.equal(execFileSync('git', ['-C', tree, 'status', '--porcelain'], { encoding: 'utf8' }), '');
  await f.store.writeProject({ ...project, disabled_skills: ['check-build'] });
  await prepareSkills(f.store, await f.store.getProject('trial'), tree);
  assert.doesNotMatch(await contextIndex(f.store, await f.store.getProject('trial')), /Checks builds when/);
  await assert.rejects(readFile(join(tree, '.claude/skills/check-build/SKILL.md')), /ENOENT/);
});

test('lessons capture stuck and owner corrections, receipts, learned facts and weekly scorecard', async t => {
  const f = await fixture(t);
  const task = await f.store.createTask('trial', { title: 'Task', request: '' });
  await f.store.transition(task.id, 'stuck', 'A check failed.');
  await f.store.transition(task.id, 'retry', 'Use the project check.');
  await f.store.updateTask(task.id, task => ({ ...task, state: 'ready' }));
  await f.store.transition(task.id, 'request-changes', 'Keep the existing format.');
  await f.store.recordRun(task.id, { run: 1, agent: 'codex', model: '', step: 'code', started: task.created, ended: task.created, exit: 0, tokens: { input: 100, cached: 0, output: 10 }, commits: [], session_id: 'test' });
  const lessons = (await readFile(join(f.store.root, 'projects/trial/lessons.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.ok(lessons.some(l => l.kind === 'stuck' && l.text === 'A check failed.'));
  assert.ok(lessons.some(l => l.kind === 'request-changes' && /existing format/.test(l.text)));
  assert.ok(lessons.some(l => l.kind === 'run' && l.tokens === 110));
  const context = await projectContext(f.store, 'trial');
  assert.equal(context.scorecard[0].sent_back, 1); assert.equal(context.scorecard[0].stuck, 1);

  const ago = (days: number) => new Date(Date.now() - days * 86400000).toISOString();
  const reading = (days: number, size: number) => ({ date: ago(days).slice(0, 10), rules: size, notes: size, spec: size });
  const state = join(f.store.root, 'projects/trial/improvement.json');
  await writeFile(state, JSON.stringify({ size_readings: [reading(29, 3)] }));
  // Newest first: 20 recent tasks, the 20 before them, then one older task that must not count.
  const finish = async (n: number) => {
    const { id } = await f.store.createTask('trial', { title: 'Finished', request: '' });
    const [tokens, rounds, verdict] = n < 20 ? [100, 1, 'met'] as const : n < 40 ? [300, 2, 'not met'] as const : [90000, 9, 'not met'] as const;
    await f.store.updateTask(id, task => ({ ...task, state: 'done', requirements: [{ text: 'Show units.', note: 0, review: { verdict, evidence: 'answer.js:1' } }] }));
    await f.store.appendEvent(id, { t: ago(n + 1), type: 'done', text: 'Landed.', data: {} });
    for (let round = 1; round <= rounds; round++) {
      await f.store.appendUsage({ task: id, project: 'trial', run: round, agent: 'codex', model: '', step: 'code', started: ago(n + 1), ended: ago(n + 1),
        exit: 0, tokens: { input: tokens / rounds, cached: 0, output: 0 }, commits: [], session_id: 'test', fix_gate: 'review', fix_round: round,
        notes_opened: [], notes_index_chars: 0 });
    }
  };
  for (let n = 0; n < 39; n++) await finish(n);
  const early = (await projectContext(f.store, 'trial')).context_trend;
  assert.equal(early.before, undefined);
  assert.equal(early.results, null);
  await finish(39);
  await finish(40);
  await writeFile(state, JSON.stringify({ size_readings: [reading(45, 1), reading(31, 2), reading(29, 3)] }));
  const trend = (await projectContext(f.store, 'trial')).context_trend;
  assert.deepEqual(trend.before, reading(31, 2));
  assert.deepEqual(trend.results, [[300, 100], [2, 1], [1, 0]]);
});

test('cadence is weekly or ten completions; promotions need no repo change and unmanaged Claude files stay untouched', async t => {
  const f = await fixture(t);
  const { propose, decideProposal, applyProposalFile } = await import('../src/core/proposals.ts');
  const { improvementReason, passState } = await import('../src/core/context.ts');
  const due = async () => improvementReason(f.store, 'trial', await passState(f.store, 'trial'));
  const state = join(f.store.root, 'projects/trial/improvement.json');
  await writeFile(state, JSON.stringify({ last_pass: new Date(Date.now() - 8 * 86400000).toISOString(), lesson_count: 0 }));
  assert.equal((await projectContext(f.store, 'trial')).next_pass_reason, 'weekly');
  await writeFile(state, JSON.stringify({ last_pass: new Date(Date.now() - 86400000).toISOString(), lesson_count: 0 }));
  for (let n = 0; n < 10; n++) {
    const task = await f.store.createTask('trial', { title: 'Finished', request: '' });
    await f.store.updateTask(task.id, task => ({ ...task, state: 'done' }));
  }
  assert.equal((await projectContext(f.store, 'trial')).next_pass_reason, '10-tasks');
  assert.equal(await due(), '10-tasks');
  const suggestion = (await f.store.listTasks('trial')).find(task => task.state === 'done')!;
  await f.store.updateTask(suggestion.id, task => ({ ...task, proposal_id: 'suggestion' }));
  assert.equal(await due(), null);
  const other = (await f.store.listTasks('trial')).find(task => task.state === 'done' && task.id !== suggestion.id)!;
  const record = await f.store.taskFile(other.id);
  const duplicate = join(dirname(dirname(record)), other.id + '-duplicate');
  await mkdir(duplicate);
  await writeFile(join(duplicate, 'task.md'), await readFile(record));
  assert.equal((await projectContext(f.store, 'trial')).next_pass_reason, '10-tasks');
  assert.equal(await due(), '10-tasks');
  await rm(duplicate, { recursive: true });
  await writeFile(state, JSON.stringify({ last_pass: new Date(Date.now() - 8 * 86400000).toISOString() }));
  assert.equal(await due(), 'weekly');
  await mkdir(join(f.repo, '.claude/skills/check-build'), { recursive: true });
  await writeFile(join(f.repo, '.claude/skills/check-build/SKILL.md'), skill);
  const promotion = await propose(f.store, 'trial', { kind: 'skill-promote', name: 'check-build', title: 'Share check-build', why: 'Another project needs the same steps.', after: null });
  const statusBefore = f.git('status', '--porcelain');
  assert.equal((await decideProposal(f.store, promotion.id, true)).status, 'approved');
  assert.equal(await readFile(join(f.store.root, 'skills/check-build/SKILL.md'), 'utf8'), skill);
  assert.equal(f.git('status', '--porcelain'), statusBefore);
  assert.equal((await projectContext(f.store, 'trial')).skills[0].scope, 'shared');
  const { editSkill } = await import('../src/core/proposals.ts');
  assert.ok('skill' in await editSkill(f.store, 'trial', 'check-build', skill + '\nExtra detail.\n'));
  assert.ok('proposal' in await editSkill(f.store, 'trial', 'check-build', skill + '\nLinked content.\n', 'https://github.com/test/repo'));
  assert.equal(await readFile(join(f.store.root, 'skills/check-build/SKILL.md'), 'utf8'), skill + '\nExtra detail.\n');
  assert.equal((await projectContext(f.store, 'trial')).skills[0].scope, 'shared');
  assert.equal(f.git('status', '--porcelain'), statusBefore);
  const rules = await propose(f.store, 'trial', { kind: 'rule-add', title: 'Rule', why: 'Owner edit.', after: 'A rule.' });
  await writeFile(join(f.repo, 'AGENTS.md'), 'Owner instructions.\n');
  await writeFile(join(f.repo, 'CLAUDE.md'), 'Owner Claude instructions.\n');
  f.git('add', 'CLAUDE.md'); f.git('commit', '-qm', 'Owner Claude instructions');
  await assert.rejects(applyProposalFile(f.store, rules, f.repo), /Both files were left alone/);
  assert.equal(await readFile(join(f.repo, 'AGENTS.md'), 'utf8'), 'Owner instructions.\n');
  assert.equal(await readFile(join(f.repo, 'CLAUDE.md'), 'utf8'), 'Owner Claude instructions.\n');
  assert.match((await projectContext(f.store, 'trial')).rules.claude_warning!, /left unchanged/);
  const approved = await decideProposal(f.store, rules.id, true);
  assert.equal(approved.claude_link, true);
  await applyProposalFile(f.store, approved, f.repo);
  assert.equal(await readFile(join(f.repo, 'CLAUDE.md'), 'utf8'), 'Owner Claude instructions.\n\n@AGENTS.md\n');
  assert.match(await readFile(join(f.repo, 'AGENTS.md'), 'utf8'), /^Owner instructions\.\n<!-- foreman:start -->/);
  await applyProposalFile(f.store, approved, f.repo);
  assert.equal(await readFile(join(f.repo, 'CLAUDE.md'), 'utf8'), 'Owner Claude instructions.\n\n@AGENTS.md\n');
  await rm(join(f.repo, 'CLAUDE.md'));
  await applyProposalFile(f.store, rules, f.repo);
  assert.equal(await readFile(join(f.repo, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\n');
});

test('selected rules share a task and merge onto current rules while conflicting removals fail', async t => {
  const f = await fixture(t);
  const { propose, approveProposals, applyProposalFile } = await import('../src/core/proposals.ts');
  const rule = (after: string, kind: 'rule-add' | 'rule-remove' = 'rule-add') => propose(f.store, 'trial', { kind, title: after || 'Remove rule', why: 'Owner edit.', after });
  const first = await rule('First rule.'), second = await rule('Second rule.');
  // Rules only the owner can satisfy are flagged as owner checks.
  const replay = await rule('A Try it replay must be observed before acceptance.');
  assert.match(replay.why, /owner check under "how to check it"/);
  assert.equal(first.why, 'Owner edit.');
  const batch = await approveProposals(f.store, 'trial', [first.id, second.id]);
  assert.deepEqual(batch.left_open, []);
  const task = await f.store.getTask(batch.proposals[0].task!);
  assert.deepEqual(task.proposal_ids, [first.id, second.id]);
  await applyProposalFile(f.store, first, f.repo);
  const removal = await rule('', 'rule-remove');
  await applyProposalFile(f.store, second, f.repo);
  const file = join(f.repo, 'AGENTS.md');
  assert.match(await readFile(file, 'utf8'), /First rule\.\nSecond rule\./);
  await applyProposalFile(f.store, removal, f.repo);
  assert.match(await readFile(file, 'utf8'), /<!-- foreman:start -->\nSecond rule\.\n<!-- foreman:end -->/);
  await assert.rejects(applyProposalFile(f.store, removal, f.repo), /managed rules changed/);
});

for (const symlinkContext of [false, true]) test(`task context uses ignored worktree copies and cleanup ${symlinkContext ? 'rejects symlinked parents' : 'removes the folder'}`, async t => {
  const f = await fixture(t), project = await f.store.getProject('trial');
  const note = '# Build notes\nUse the project check.\n', bytes = Buffer.from([0, 1, 2, 255]);
  await f.store.writeNote('trial', 'build.md', note);
  await f.store.writeNote('trial', 'research/detail.md', note);
  const created = await f.store.createTask('trial', { title: 'Read context', request: 'approval-needed for project check', attachments: [{ name: 'screen.png', base64: bytes.toString('base64') }] });
  const task = await f.store.updateTask(created.id, current => ({ ...current, context_trial: { notes: 'with' } }));
  const tree = join(f.root, 'tree'); f.git('worktree', 'add', '-q', '-b', 'trial-context', tree, 'main');
  task.worktree = tree;
  await prepareTaskContext(f.store, project, task, tree);
  const dir = join(tree, '.foreman', 'context');
  assert.deepEqual(await readFile(join(dir, 'attachments', 'screen.png')), bytes);
  assert.equal(await readFile(join(dir, 'notes', 'build.md'), 'utf8'), note);
  assert.equal(await readFile(join(dir, 'notes', 'research/detail.md'), 'utf8'), note);
  await writeFile(join(dir, 'stale.txt'), 'old');
  await prepareTaskContext(f.store, project, task, tree);
  await assert.rejects(readFile(join(dir, 'stale.txt')), /ENOENT/);
  const prompt = await promptFor(f.store, project, task, 'plan');
  assert.ok(prompt.includes(join(dir, 'attachments', 'screen.png')));
  assert.ok(prompt.includes(join(dir, 'notes', 'build.md')));
  assert.ok(!prompt.includes(f.store.root));
  assert.equal(execFileSync('git', ['-C', tree, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' }), '');
  assert.equal(execFileSync('git', ['-C', tree, 'add', '--all', '--dry-run'], { encoding: 'utf8' }), '');
  const settings = await f.store.readSettings();
  await f.store.writeProject({ ...project, plan_critic: false });
  let executable = fileURLToPath(new URL('./fixtures/agent.mjs', import.meta.url));
  const protectedContext = join(f.root, 'protected', 'context');
  if (symlinkContext) {
    await mkdir(protectedContext, { recursive: true });
    await writeFile(join(protectedContext, 'keep.txt'), 'Owner file');
    const wrapper = join(f.root, 'symlink-agent.mjs');
    await writeFile(wrapper, `import { rm, symlink } from 'node:fs/promises';
await rm(${JSON.stringify(join(tree, '.foreman'))}, { recursive: true, force: true });
await symlink(${JSON.stringify(join(f.root, 'protected'))}, ${JSON.stringify(join(tree, '.foreman'))});
await import(${JSON.stringify(new URL('./fixtures/agent.mjs', import.meta.url).href)});
`);
    executable = wrapper;
  }
  await f.store.writeSettings({ ...settings, model_rules: { plan: { agent: 'claude', model: '' } }, worker: { poll_ms: 25, stagger_ms: 0, executables: { claude: { command: process.execPath, args: ['--import', new URL('./fixtures/provider-status.mjs', import.meta.url).href, executable] } } } });
  await f.store.updateTask(task.id, current => ({ ...current, worktree: tree, branch: 'trial-context', base: 'main' }));
  const worker = new Worker(f.store);
  try {
    await worker.start();
    const deadline = Date.now() + 60000;
    let current = await f.store.getTask(task.id);
    while (!['plan-ready', 'stuck'].includes(current.state) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
      current = await f.store.getTask(task.id);
    }
    assert.equal(current.state, 'plan-ready', current.needs_you_reason);
    if (symlinkContext) assert.equal(await readFile(join(protectedContext, 'keep.txt'), 'utf8'), 'Owner file');
    else await assert.rejects(stat(dir), /ENOENT/);
    assert.ok((await f.store.readRuns(task.id))[0].ended);
  } finally { await worker.stop(); }
});

test('task files select relevant notes and reviews only list notes named in the plan', async t => {
  const { store } = await fixture(t), project = await store.getProject('trial');
  await store.writeNote('trial', 'trial-0009-facts.md', '# Scroll restoration\n\nFile: src/ui/scroll-memory.js\n');
  await store.writeNote('trial', 'research/scroll.md', '# Scroll restoration\n\nFile: src/ui/scroll-memory.js\n');
  await store.writeNote('trial', 'research/other.md', '# Salmon streams\n');
  await store.writeNote('trial', 'expired.md', '# Scroll restoration\n\nFile: src/ui/scroll-memory.js\n');
  const past = new Date(Date.now() - 61 * 86400000);
  await utimes(await store.path('projects', 'trial', 'notes', 'expired.md'), past, past);
  const created = await store.createTask('trial', { title: 'Fix the regression', request: '' });
  const task = await store.updateTask(created.id, current => ({ ...current, context_trial: { notes: 'with' } }));
  task.files = ['src/ui/scroll-memory.js'];
  const code = await promptFor(store, project, task, 'code');
  const transcript = JSON.stringify({ message: { content: [
    { type: 'tool_use', name: 'Read', input: { file_path: '.foreman/context/notes/trial-0009-facts.md' } },
  ] } });
  await store.recordRun(task.id, { run: 1, agent: 'claude', model: '', step: 'code', started: task.created, ended: task.created,
    exit: 0, tokens: { input: 1, cached: 0, output: 1 }, commits: [], session_id: 'read-note' }, { prompt: code, transcript });
  assert.deepEqual((await store.readRunReceipt(task.id, 1)).notes_opened, ['trial-0009-facts.md']);
  assert.equal((await projectContext(store, 'trial')).note_activity.find(note => note.file === 'trial-0009-facts.md')?.count, 1);
  assert.match(code, /research\/scroll\.md:/);
  assert.doesNotMatch(code, /trial-0009-facts\.md:/);
  assert.doesNotMatch(code, /research\/other\.md:|expired\.md:/);
  assert.equal((await projectContext(store, 'trial')).note_activity.find(note => note.file === 'expired.md')?.retired, true);
  await changeRetiredNote(store, 'trial', 'trial-0009-facts.md', 'retire');
  await changeRetiredNote(store, 'trial', 'trial-0009-facts.md', 'restore');
  assert.match(await promptFor(store, project, task, 'code'), /trial-0009-facts\.md:/);
  task.files = ['notes/trial-0009-facts.md'];
  for (const step of ['review', 'security', 'critic'] as const) {
    assert.doesNotMatch(await promptFor(store, project, task, step), /Notes index/);
  }
  task.plan = 'Read notes/trial-0009-facts.md.';
  assert.match(await promptFor(store, project, task, 'review', '', [], undefined, 'fresh-session'), /Notes index[\s\S]*trial-0009-facts\.md:/);
});

test('editing an unopened note does not postpone retirement after 60 days', async t => {
  const { store } = await fixture(t), file = 'old-topic.md';
  await store.writeNote('trial', file, 'Old wording');
  const old = new Date(Date.now() - 61 * 86400000);
  await utimes(await store.path('projects', 'trial', 'notes', file), old, old);
  const edited = await store.writeNote('trial', file, 'New wording', 'Old wording');
  assert.ok(Date.parse(edited.updated) > old.getTime());
  assert.equal((await projectContext(store, 'trial')).note_activity.find(note => note.file === file)?.retired, true);
  assert.deepEqual(await selectNotes(store, await store.getProject('trial'), 'named',
    { title: '', request: '', plan: `Read notes/${file}`, owner_notes: '', files: [] }), []);
});

test('planning and coding offer a checked map of the task base even after the checkout moves', async t => {
  const { store, repo, git } = await fixture(t);
  const project = { ...await store.getProject('trial'), project_map: true };
  await store.writeProject(project);
  await mkdir(join(repo, 'src/ui'), { recursive: true });
  await writeFile(join(repo, 'src/ui/app.js'), '');
  git('add', '.');
  git('commit', '-qm', 'Add the UI');
  const base = git('rev-parse', 'HEAD');
  await writeFile(join(repo, 'src/ui/new.js'), '');
  git('add', '.');
  git('commit', '-qm', 'Add another UI file');
  const note = '---\ndescription: Layout\nsources: [src/ui/app.js, src/ui/removed.js]\n---\n# Layout\n- Start with src/ui/app.js. The former entry was `src/ui/removed.js`.\n';
  const workNote = '---\ndescription: How to work here\n---\n- Open `app.js` and run `node src/ui/app.js`.\n';
  await store.writeNote('trial', 'map/layout.md', note);
  await store.writeNote('trial', 'map/how-to-work.md', workNote);
  const created = await store.createTask('trial', { title: 'Check the layout', request: '' });
  const task = { ...created, worktree: repo, base, context_trial: { notes: 'without' as const, map: 'with' as const } };
  await prepareTaskContext(store, project, task, repo);
  const copy = join(repo, '.foreman/context/notes/map/layout.md');
  assert.match(await readFile(copy, 'utf8'), /Start with src\/ui\/app\.js/);
  assert.doesNotMatch(await readFile(copy, 'utf8'), /removed\.js/);
  assert.equal(await readFile(join(repo, '.foreman/context/notes/map/how-to-work.md'), 'utf8'), workNote);
  assert.equal((await store.readNote('trial', 'map/layout.md')).content, note);

  for (const [i, step] of (['plan', 'code'] as const).entries()) {
    const prompt = await promptFor(store, project, task, step);
    assert.doesNotMatch(prompt, /^Project map index \(at the task base\):/m);
    assert.match(prompt, /^map\/layout\.md: Layout/m);
    const holdout = await promptFor(store, project, { ...task, context_trial: { map: 'without' } }, step);
    assert.doesNotMatch(holdout, /Project map index|^map\//m);
    assert.ok(prompt.includes(copy));
    assert.doesNotMatch(prompt, /removed\.js|new\.js/);
    const run = i + 1;
    await store.recordRun(task.id, { run, agent: 'codex', model: '', step, started: task.created, ended: task.created,
      exit: 0, tokens: { input: 0, cached: 0, output: 0 }, commits: [], session_id: '' }, { prompt });
    assert.equal((await store.readRunReceipt(task.id, run)).map_index, /^map\//m.test(prompt));
  }
  const context = await projectContext(store, 'trial');
  assert.doesNotMatch(context.notesIndex, /^map\/layout\.md:/m);
  assert.match(context.map_stale[0].reason, /src\/ui\/removed\.js/);
  assert.deepEqual(context.map_stale.map(note => note.file), ['map/layout.md']);
});
