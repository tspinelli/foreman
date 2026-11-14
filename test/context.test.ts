import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { ForemanStore } from '../src/core/index.ts';
import { managedEdit, contextIndex, prepareSkills, projectContext } from '../src/core/context.ts';

export const skill = '---\nname: check-build\ndescription: Checks builds when changing code. Keywords build, verify.\n---\n## Goal\nCheck the build.\n## Steps\nUse the default project check.\n## Gotchas\nChoose the correct target.\n## Verify\nThe check passes.\n';
export async function fixture(t: any) {
  const root = await mkdtemp(join(tmpdir(), 'foreman-context-')), repo = join(root, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  await writeFile(join(repo, 'base.txt'), 'base\n'); git('add', '.'); git('commit', '-qm', 'Base');
  const store = await ForemanStore.open(join(root, 'data'), { watch: false });
  await store.writeProject({ id: 'trial', name: 'Trial', repo, subdir: '', base: 'main', setup: '', checks: [], agent: 'codex', rules: 'Fallback rule.' });
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  return { root, repo, git, store };
}

test('managed edits preserve owner bytes and enforce the block budget', () => {
  const before = 'Owner\r\n  \r\n<!-- foreman:start -->\r\nold\r\n<!-- foreman:end -->\r\nEnd\r\n';
  assert.equal(managedEdit(before, 'new\nrule'), before.replace('old', 'new\r\nrule'));
  assert.throws(() => managedEdit(before, Array(59).fill('x').join('\n')), /60 lines/);
  assert.throws(() => managedEdit('<!-- foreman:start -->\nowner', 'x'), /markers/);
});

test('index lists descriptions and paths without note or skill bodies; shared runtime copies stay untracked', async t => {
  const f = await fixture(t), project = await f.store.getProject('trial');
  await writeFile(join(f.repo, 'AGENTS.md'), '<!-- foreman:start -->\nManaged rule.\n<!-- foreman:end -->\nOwner text.\n');
  await f.store.writeNote('trial', 'build.md', '---\ndescription: Build notes for native changes.\n---\nSECRET NOTE BODY\n');
  await mkdir(join(f.store.root, 'skills', 'check-build'), { recursive: true });
  await writeFile(join(f.store.root, 'skills', 'check-build', 'SKILL.md'), skill + '\nSECRET SKILL BODY\n');
  const index = await contextIndex(f.store, project);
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
  const lessons = (await readFile(join(f.store.root, 'projects/trial/lessons.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.ok(lessons.some(l => l.kind === 'stuck' && l.text === 'A check failed.'));
  assert.ok(lessons.some(l => l.kind === 'request-changes' && /existing format/.test(l.text)));
  assert.ok(lessons.some(l => l.kind === 'run' && l.tokens === 110));
  const context = await projectContext(f.store, 'trial');
  assert.equal(context.scorecard[0].sent_back, 1); assert.equal(context.scorecard[0].stuck, 1);
});

test('cadence is weekly or ten completions; promotions need no repo change and unmanaged Claude files stay untouched', async t => {
  const f = await fixture(t);
  const { propose, decideProposal, applyProposalFile } = await import('../src/core/proposals.ts');
  const state = join(f.store.root, 'projects/trial/improvement.json');
  await writeFile(state, JSON.stringify({ last_pass: new Date(Date.now() - 8 * 86400000).toISOString(), lesson_count: 0 }));
  assert.equal((await projectContext(f.store, 'trial')).next_pass_reason, 'weekly');
  await writeFile(state, JSON.stringify({ last_pass: new Date(Date.now() - 86400000).toISOString(), lesson_count: 0 }));
  for (let n = 0; n < 10; n++) {
    const task = await f.store.createTask('trial', { title: 'Finished', request: '' });
    await f.store.updateTask(task.id, task => ({ ...task, state: 'done' }));
  }
  assert.equal((await projectContext(f.store, 'trial')).next_pass_reason, '10-tasks');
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
  assert.equal((await projectContext(f.store, 'trial')).skills[0].scope, 'shared');
  assert.equal(f.git('status', '--porcelain'), statusBefore);
  const rules = await propose(f.store, 'trial', { kind: 'rule-add', title: 'Rule', why: 'Owner edit.', after: 'A rule.' });
  await writeFile(join(f.repo, 'AGENTS.md'), 'Owner instructions.\n');
  await writeFile(join(f.repo, 'CLAUDE.md'), 'Owner Claude instructions.\n');
  await assert.rejects(applyProposalFile(f.store, rules, f.repo), /Both files were left alone/);
  assert.equal(await readFile(join(f.repo, 'AGENTS.md'), 'utf8'), 'Owner instructions.\n');
  assert.match((await projectContext(f.store, 'trial')).rules.claude_warning!, /left unchanged/);
  await rm(join(f.repo, 'CLAUDE.md'));
  await applyProposalFile(f.store, rules, f.repo);
  assert.equal(await readFile(join(f.repo, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\n');
  assert.match(await readFile(join(f.repo, 'AGENTS.md'), 'utf8'), /^Owner instructions\.\n<!-- foreman:start -->/);
});
