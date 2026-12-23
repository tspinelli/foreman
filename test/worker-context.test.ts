import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { transition } from '../src/core/transitions.ts';
import { noteSettingsPath } from '../src/core/note-usage.ts';
import { claimedWritePaths } from '../src/worker/managed-paths.ts';
import { fixture, until } from './worker-fixture.ts';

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
  for (let n = 0; n < 3; n++) {
    const task = await f.store.createTask('trial', { title: 'Earlier task', request: '' });
    await f.store.updateTask(task.id, task => ({ ...task, state: 'ready' }));
    assert.ok((await f.store.transition(task.id, 'request-changes', 'Explain the assumptions behind the answer changes.')).ok);
    await f.store.updateTask(task.id, task => ({ ...task, state: 'landing' }));
    assert.ok((await f.store.transition(task.id, 'landed')).ok);
  }
  await f.store.writeNote('trial', 'stale.md', '# Stale note\nOld information.\n');
  await f.store.writeNote('trial', 'answers.md', '# Answers\nNever show units.\n');
  const facts = { 'trial-0002-facts.md': 'Explain assumptions.\n', 'trial-0003-facts.md': 'Show units.\n' };
  for (const [file, content] of Object.entries(facts)) await f.store.writeNote('trial', file, content);
  const pinned = 'Owner’s guidance.\n';
  await f.store.writeNote('trial', 'pinned.md', pinned);
  await writeFile(await noteSettingsPath(f.store, 'trial'), JSON.stringify({ pins: { 'pinned.md': { restored: new Date().toISOString() } } }));
  const specs = await f.store.path('projects', 'trial', 'specs');
  await mkdir(specs, { recursive: true });
  const spec = '- Answers show units. <!-- task: trial-0003 -->\n';
  await writeFile(join(specs, 'answers.md'), spec);
  const movedRule = 'rules-12345678-1234-4234-8234-123456789abc.md', movedContent = '# Moved rule\nKeep the original text.\n';
  await f.store.writeNote('trial', movedRule, movedContent);
  const { requestImprovement, listProposals, decideProposal } = await import('../src/core/proposals.ts');
  await requestImprovement(f.store, 'trial');
  await f.start();
  const proposals = await until(async () => { const p = await listProposals(f.store, 'trial'); return p.length && p; });
  assert.equal(proposals[0].kind, 'rule-add'); assert.match(proposals[0].why, /No automatic check/);
  assert.equal(proposals[0].evidence_tasks?.length, 3);
  await until(async () => (await f.store.readNote('trial', 'stale.md')).content === '# Current note\nUse project checks.\n');
  const statePath = join(f.store.root, 'projects/trial/improvement.json');
  const pass = await until(async () => {
    const state = JSON.parse(await readFile(statePath, 'utf8'));
    return state.last_pass && state;
  });
  const topic = '# Answers\nExplain assumptions.\nShow units.\n';
  assert.equal((await f.store.readNote('trial', 'answers.md')).content, topic);
  assert.equal((await f.store.readNote('trial', 'pinned.md')).content, pinned);
  for (const [file, content] of Object.entries(facts)) {
    await assert.rejects(f.store.readNote('trial', file), { status: 404 });
    const hash = createHash('sha256').update(content).digest('hex');
    assert.equal(await readFile(await f.store.path('projects', 'trial', 'note-backups', hash, file), 'utf8'), content);
  }
  const bytes = Buffer.byteLength(topic + pinned + movedContent + '# Current note\nUse project checks.\n');
  assert.equal(pass.size_readings[0].notes, bytes);
  assert.equal(pass.size_readings[0].spec, Buffer.byteLength(spec));
  assert.equal(f.git('show', 'main:AGENTS.md'), 'Owner preface\r\n<!-- foreman:start -->\r\nOld rule.\r\n<!-- foreman:end -->\r\nOwner suffix');
  const approved = await decideProposal(f.store, proposals[0].id, true);
  assert.equal(approved.status, 'applying');
  await until(async () => (await f.store.getTask(approved.task!)).state === 'done');
  assert.equal(execFileSync('git', ['--git-dir', remote, 'show', 'main:AGENTS.md'], { encoding: 'utf8' }),
    'Owner preface\r\n<!-- foreman:start -->\r\nOld rule.\r\nAlways explain the assumptions behind answer changes.\r\n<!-- foreman:end -->\r\nOwner suffix\r\n');
  assert.equal(execFileSync('git', ['--git-dir', remote, 'show', 'main:CLAUDE.md'], { encoding: 'utf8' }), 'Existing instructions.\n@AGENTS.md\n');
  await until(async () => (await listProposals(f.store, 'trial'))[0].status === 'approved');
  assert.equal((await f.store.readRuns(approved.task!)).length, 0);
  const older = new Date(Date.now() - 8 * 86400000).toISOString();
  pass.size_readings[0].date = older.slice(0, 10);
  const extra = 'Show the calculation.\n';
  await f.store.writeNote('trial', 'calculation.md', extra);
  const extraSpec = '- Answers show the calculation. <!-- task: trial-0004 -->\n';
  await writeFile(join(specs, 'calculation.md'), extraSpec);
  await writeFile(statePath, JSON.stringify({ ...pass, last_pass: older }));
  f.store.changes.emit('change', { path: statePath, project: 'trial' });
  await until(async () => { const state = JSON.parse(await readFile(statePath, 'utf8')); return !state.pending && state.last_pass !== older; });
  const { size_readings } = JSON.parse(await readFile(statePath, 'utf8'));
  assert.equal(size_readings.length, 2);
  assert.deepEqual(size_readings[0], pass.size_readings[0]);
  assert.equal(size_readings[1].notes, bytes + Buffer.byteLength(extra));
  assert.equal(size_readings[1].spec, Buffer.byteLength(spec + extraSpec));
  assert.equal((await listProposals(f.store, 'trial')).length, 1);
  assert.equal((await f.store.readNote('trial', movedRule)).content, movedContent);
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

test('missing check steps get one instruction-only agent reply without a gate fix round', async t => {
  const f = await fixture(t, 'missing-check-steps', true); await f.start(); const ready = await f.state('ready');
  assert.deepEqual(ready.check_steps, ['Open the answer screen. Expect 42.']);
  assert.deepEqual(ready.watch_for, ['Other answers still open.']);
  assert.equal((await f.store.readRuns(f.task.id)).length, 2);
  assert.ok(ready.gates!.every((g: import('../src/core/types.ts').Gate) => g.rounds === 0));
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

test('file write claims distinguish outputs from references, versions and timings', () => {
  const summary = 'Read `.foreman/context/notes/learnings.md` and left `node_modules` alone. Updated to 1.2.3 and saved 0.5s. Never edited `build`.';
  const changes = 'Wrote the report to `.foreman/context/report.md`. Edited src/ui/app.js. Created README.md. Updated dist.';
  assert.deepEqual([...claimedWritePaths(summary + '\n' + changes)], ['.foreman/context/report.md', 'src/ui/app.js', 'README.md', 'dist']);
});
