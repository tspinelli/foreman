import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, skill } from './context-fixture.ts';
import { createServer } from '../src/server/app.ts';
import { memoryAgent, httpFetch } from './http-fixture.ts';

test('Context can keep an active note during its last seven days', async t => {
  const f = await fixture(t);
  const file = 'offline.md';
  await f.store.writeNote('trial', file, '# Offline reading\n');
  const edited = new Date(Date.now() - 56 * 86400000);
  await utimes(await f.store.path('projects', 'trial', 'notes', file), edited, edited);
  const server = createServer(f.store, { models: { claude: '/usr/bin/false', codex: '/usr/bin/false' } });
  const transport = memoryAgent(server), fetch = httpFetch(transport);
  t.after(() => { transport.destroy(); server.closeAllConnections(); server.close(); });
  const url = 'http://127.0.0.1:4319/api/projects/trial/context';
  const activity = async () => (await (await fetch(url)).json() as { note_activity: { file: string }[] }).note_activity.find(note => note.file === file);
  const act = (action: string) => fetch(url + '/retired-note', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ file, action }) });
  assert.deepEqual(await activity(), { file, count: 0, last: null, retired: false, retiring_soon: true });
  assert.equal((await act('delete')).status, 409);
  assert.equal((await act('keep')).status, 200);
  assert.deepEqual(await activity(), { file, count: 0, last: null, retired: false, retiring_soon: false });
  assert.equal((await act('keep')).status, 409);
});

test('skill opens come from tool reads, are unique per receipt, and backfill is cached', async t => {
  const usage = await import('../src/core/skill-usage.ts');
  const f = await fixture(t), project = await f.store.getProject('trial');
  await mkdir(join(f.store.root, 'skills/check-build'), { recursive: true });
  const path = join(f.store.root, 'skills/check-build/SKILL.md');
  await writeFile(path, skill);
  const log = [
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/tmp/.claude/skills/check-build/SKILL.md' } }] } },
    { type: 'item.completed', item: { type: 'command_execution', command: "cat .agents/skills/check-build/SKILL.md", exit_code: 0 } },
    { type: 'item.completed', item: { type: 'command_execution', command: "echo skills/fake/SKILL.md", exit_code: 0 } },
    { type: 'item.completed', item: { type: 'command_execution', command: "cat skills/failed/SKILL.md", exit_code: 1 } },
    { type: 'item.completed', item: { type: 'command_execution', command: 'rg --files skills/listed/SKILL.md', exit_code: 0 } },
    { type: 'item.completed', item: { type: 'command_execution', command: 'grep skills/pattern/SKILL.md README.md', exit_code: 0 } },
  ].map(x => JSON.stringify(x)).join('\n');
  assert.deepEqual(usage.detectSkillsUsed(log), ['check-build']);
  const task = await f.store.createTask('trial', { title: 'Build', request: '' });
  const receipt = { run: 1, agent: 'claude' as const, model: '', step: 'code' as const, started: task.created, ended: task.created, exit: 0, tokens: { input: 1, cached: 0, output: 1 }, commits: [], session_id: '' };
  await f.store.recordRun(task.id, receipt, { transcript: log });
  assert.deepEqual((await f.store.readRuns(task.id))[0].skills_used, ['check-build']);
  const { skills_used, ...old } = receipt as typeof receipt & { skills_used?: string[] };
  await f.store.writeRun(task.id, { ...old, run: 2 }, { transcript: log }); // old receipt
  // Await both parts of the backfill before listSkills can queue a write during fixture cleanup.
  const files = [{ path, scope: 'shared', added: (await stat(path)).birthtime.toISOString() }];
  await usage.backfillSkillUsage(f.store, project.id, files);
  const cache = await readFile(join(f.store.root, 'projects/trial/skill-usage.json'), 'utf8');
  await usage.backfillSkillUsage(f.store, project.id, files);
  assert.equal(await readFile(join(f.store.root, 'projects/trial/skill-usage.json'), 'utf8'), cache);
  const { listSkills } = await import('../src/core/context.ts');
  const [item] = await listSkills(f.store, project);
  assert.equal(item.used, 2); assert.equal(item.last_used, task.created); assert.equal(item.recent_runs, 2);
});

test('whole rules and agents come from base, and file edits land only as proposals with intact markers', async t => {
  const f = await fixture(t), project = await f.store.getProject('trial');
  const source = 'Owner rule.\n<!-- foreman:start -->\nManaged.\n<!-- foreman:end -->\n';
  await writeFile(join(f.repo, 'AGENTS.md'), source);
  await mkdir(join(f.repo, '.claude/agents'), { recursive: true });
  const agent = '---\nname: helper\ndescription: Reviews builds.\nmodel: sonnet\n---\nRead build results.\n';
  await writeFile(join(f.repo, '.claude/agents/helper.md'), agent);
  f.git('add', '.'); f.git('commit', '-qm', 'Context');
  await writeFile(join(f.repo, 'AGENTS.md'), 'Dirty owner text.\n');
  await writeFile(join(f.repo, '.claude/agents/helper.md'), agent.replace('builds', 'dirty'));
  const { listAgents, rulesInfo } = await import('../src/core/context.ts');
  assert.equal((await rulesInfo(project)).whole, source);
  assert.equal((await rulesInfo(project)).managed, project.rules);
  const [helper] = await listAgents(project);
  assert.equal(helper.name, 'helper'); assert.equal(helper.description, 'Reviews builds.'); assert.equal(helper.content, agent); assert.equal(helper.lines, 6);
  const { propose, applyProposalFile } = await import('../src/core/proposals.ts');
  const input = { kind: 'rules-file' as const, title: 'Edit rules', why: 'Owner edit.', after: source.replace('Owner rule.', 'Revised owner rule.') };
  const server = createServer(f.store, { models: { claude: '/usr/bin/false', codex: '/usr/bin/false' } }), transport = memoryAgent(server), fetch = httpFetch(transport);
  t.after(() => { transport.destroy(); server.closeAllConnections(); server.close(); });
  const put = (path: string, content: string) => fetch(`http://127.0.0.1:4319/api/projects/trial/context/${path}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content }) });
  const response = await put('rules-file', input.after);
  assert.equal(response.status, 200);
  const { proposal } = await response.json() as any;
  assert.equal(proposal.before, source); assert.equal(proposal.status, 'open');
  await assert.rejects(propose(f.store, 'trial', { ...input, after: 'No markers.' }), /markers/);
  await assert.rejects(propose(f.store, 'trial', { ...input, after: source.replace('foreman:start', 'changed:start') }), /markers/);
  assert.equal((await put('rules-file', 'No markers.')).status, 400);
  assert.equal((await put('agents/helper', agent + 'Check warnings.\n')).status, 200);
  const tree = join(f.root, 'tree'); f.git('worktree', 'add', '-q', '--detach', tree, 'main');
  await applyProposalFile(f.store, proposal, tree);
  assert.equal(await readFile(join(tree, 'AGENTS.md'), 'utf8'), input.after);
  assert.equal(await readFile(join(f.repo, 'AGENTS.md'), 'utf8'), 'Dirty owner text.\n');
  const change = await propose(f.store, 'trial', { kind: 'agent-update', name: 'helper', title: 'Edit helper', why: 'Owner edit.', after: agent + 'Check warnings.\n' });
  assert.equal(change.path, '.claude/agents/helper.md');
  await applyProposalFile(f.store, change, tree);
  assert.match(await readFile(join(tree, change.path), 'utf8'), /Check warnings/);
});
