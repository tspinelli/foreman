import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture } from './server-fixture.ts';

test('graph connects a note and a finished task to a changed file, without writing data', async t => {
  const { store, dir, json } = await fixture(t);
  const repo = join(dir, 'repo'); await mkdir(join(repo, 'src'), { recursive: true });
  await writeFile(join(repo, 'src', 'bird.ts'), 'export const bird = 1;\n');
  const project = await store.getProject('ibird-react');
  await store.writeProject({ ...project, repo, subdir: '', rules: 'Read src/bird.ts.' });
  const task = await store.createTask(project.id, { title: 'Fix bird', request: 'Fix bird.' });
  await store.updateTask(task.id, task => ({ ...task, state: 'done', category: 'ui', result: 'Changed `src/bird.ts`.', needs_you: false }));
  const landed = new Date().toISOString();
  await store.appendEvent(task.id, { t: landed, type: 'done', text: 'Landed the accepted work.', data: { action: 'landed', from: 'landing', to: 'done' } });
  for (const round of [1, 2]) await store.appendReview(task.id, {
    id: `review-${round}`, gate: 'review', step: 'review', round, at: landed,
    agent: 'codex', model: 'test', effort: 'low', commit: 'test', content_hash: 'test', context_hash: 'test',
    result: round === 1 ? 'failed' : 'passed', findings: [], notes: [],
  });
  await store.appendEvent(task.id, { t: landed, type: 'stuck', text: 'Stopped once before landing.', data: { action: 'stuck' } });
  await store.writeNote(project.id, 'birds.md', `# Birds\nSee src/bird.ts and ${task.id}.`);
  const snapshot = async (folder: string): Promise<Record<string, string>> => {
    const result: Record<string, string> = {};
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const path = join(folder, entry.name);
      if (entry.isDirectory()) Object.assign(result, await snapshot(path));
      else if (entry.isFile()) result[path] = await readFile(path, 'utf8');
    }
    return result;
  };
  for (const [state, needs_you] of [['running', false], ['running', true], ['stuck', true]] as const) {
    const extra = await store.createTask(project.id, { title: `${state}-${needs_you}`, request: 'State fixture.' });
    if (state === 'stuck') assert.ok((await store.transition(extra.id, 'stuck')).ok);
    else await store.updateTask(extra.id, t => ({ ...t, state, needs_you }));
  }
  const before = await snapshot(dir);
  const response = await json(`/api/projects/${project.id}/graph`);
  assert.equal(response.status, 200);
  const { nodes, edges } = response.data;
  const file = nodes.find((n: any) => n.kind === 'file' && n.label === 'src/bird.ts');
  const note = nodes.find((n: any) => n.kind === 'note');
  const item = nodes.find((n: any) => n.id === `task:${task.id}`);
  assert.equal(item.state, 'done');
  assert.deepEqual([item.category, item.reviewRounds, item.extraReviewRounds, item.stuckStops], ['ui', 2, 1, 1]);
  assert.equal(item.created, task.created);
  assert.equal(item.landed, landed);
  assert.equal(nodes.find((n: any) => n.label === 'running-false').state, 'running');
  assert.equal(nodes.find((n: any) => n.label === 'running-true').state, 'waiting');
  assert.equal(nodes.find((n: any) => n.label === 'stuck-true').state, 'stuck');
  assert.ok(file); assert.equal(item.label, 'Fix bird');
  assert.ok(edges.some((e: any) => e.from === item.id && e.to === file.id && e.why === 'Changed this file'));
  assert.ok(edges.some((e: any) => e.from === note.id && e.to === file.id && e.why === 'Mentions this path'));
  assert.ok(edges.some((e: any) => e.from === note.id && e.to === item.id));
  assert.equal(file.weight, edges.filter((e: any) => e.from === file.id || e.to === file.id).length);
  assert.deepEqual((await json(`/api/projects/${project.id}/graph`)).data, response.data);
  assert.equal((await json('/api/projects/missing/graph')).status, 404);
  assert.deepEqual(await snapshot(dir), before);
});

test('insights measures cache reuse without suggesting changes that have no action', async t => {
  const { store, json } = await fixture(t);
  const task = await store.createTask('ibird-react', { title: 'Bird names', request: 'Fix names.' });
  const now = Date.now();
  for (let n = 1; n <= 3; n++) {
    const started = new Date(now - (4 - n) * 1000).toISOString();
    if (n === 2) await store.appendEvent(task.id, { t: new Date(Date.parse(started) - 1).toISOString(), type: 'check-failed', text: 'Types failed.', data: { gate: 'types', status: 'failed' } });
    await store.recordRun(task.id, { run: n, agent: 'codex', model: 'gpt-6.1-sol', step: 'code', started, ended: started, exit: 0, tokens: { input: 10000, cached: 1000, output: 2000 }, commits: [], session_id: 'fixture' });
  }
  const { status, data } = await json('/api/insights?project=ibird-react');
  assert.equal(status, 200);
  assert.deepEqual(data.totals, { runs: 3, new_tokens: 33000, cached_share: 0.1 });
  assert.equal(data.project_map.pending, false);
  assert.deepEqual(data.by_step, [{ label: 'code', new_tokens: 33000, share: 1 }]);
  assert.equal(data.rework.fix_rounds, 1);
  assert.equal(data.rework.first_pass_tokens, 22000);
  assert.equal(data.rework.new_tokens, 11000);
  assert.equal(data.rework.share, 1 / 3);
  assert.deepEqual(data.suggestions, []);
  assert.equal((await json('/api/insights?days=bad')).status, 400);
  assert.equal((await json('/api/insights?project=missing')).status, 404);
  assert.equal((await json('/api/insights?days=0')).data.totals.runs, 3);
});

test('graph reads a live diff, skill reads, lessons and rules, and caps shared files', async t => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { store, dir, json } = await fixture(t);
  const repo = join(dir, 'repo'); await mkdir(repo);
  const git = (...args: string[]) => promisify(execFile)('git', args, { cwd: repo, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
  await git('init', '--quiet', '--initial-branch=main');
  await writeFile(join(repo, 'bird.ts'), 'before\n'); await git('add', '.');
  await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--quiet', '-m', 'Initial');
  await git('checkout', '--quiet', '-b', 'work');
  await writeFile(join(repo, 'bird.ts'), 'after\n'); await writeFile(join(repo, 'new.ts'), 'new\n');
  await mkdir(join(repo, '.agents', 'skills', 'bird-care'), { recursive: true });
  await writeFile(join(repo, '.agents', 'skills', 'bird-care', 'SKILL.md'), '---\nname: bird-care\ndescription: Use when caring for birds.\n---\n# Goal\nRead bird.ts\n# Steps\nCheck birds.\n# Verify\nLook.\n# Gotchas\nNone.');
  await writeFile(join(repo, 'AGENTS.md'), 'Read bird.ts'); await writeFile(join(repo, 'CLAUDE.md'), '@AGENTS.md');
  const p = await store.getProject('ibird-react'); await store.writeProject({ ...p, repo, subdir: '', base: 'main', rules: 'Read bird.ts' });
  const task = await store.createTask(p.id, { title: 'Care for birds', request: 'Care.' });
  await store.updateTask(task.id, t => ({ ...t, worktree: repo, base: 'main', branch: 'work' }));
  await store.writeNote(p.id, 'learnings.md', '# Learnings\nBirds need care.');
  await writeFile(await store.path('projects', p.id, 'lessons.jsonl'), JSON.stringify({ task: task.id, kind: 'learned', text: 'Birds need care.' }) + '\n');
  const now = new Date().toISOString();
  await store.recordRun(task.id, { run: 1, agent: 'codex', model: '', step: 'code', started: now, ended: now, exit: 0, tokens: { input: 0, cached: 0, output: 0 }, commits: [], session_id: '' }, { transcript: 'CLI diagnostic retained by runAgent\n' + JSON.stringify({ item: { type: 'command_execution', command: 'cat .agents/skills/bird-care/SKILL.md' } }) + '\n' });
  const { status, data } = await json(`/api/projects/${p.id}/graph`);
  assert.equal(status, 200);
  for (const label of ['bird.ts', 'new.ts']) assert.ok(data.nodes.some((n: any) => n.kind === 'file' && n.label === label));
  assert.equal(data.nodes.filter((n: any) => n.kind === 'rules').length, 3);
  assert.ok(data.edges.some((e: any) => e.from === `task:${task.id}` && e.to === 'skill:bird-care' && e.why === 'Used this skill'));
  assert.ok(data.edges.some((e: any) => e.from === `task:${task.id}` && e.to === 'note:learnings.md' && e.why === 'Added a learned fact'));
  assert.equal((await json(`/api/projects/${p.id}/graph`, 'POST', {})).status, 405);
  // A separate store has a separate cache even for the same project id.
  const { projectGraph } = await import('../src/server/graph.ts');
  const { ForemanStore } = await import('../src/core/store.ts');
  for (let i = 0; i < 2000; i++) await writeFile(join(repo, `source-${i}.ts`), '');
  const uncached = new ForemanStore(dir);
  const capped = await projectGraph(uncached, p.id);
  assert.equal(capped.nodes.filter(n => n.kind === 'file').length, 2000);
});

test('insights separates first pass, owner changes, retries and reviews and handles empty usage', async t => {
  const { store, json } = await fixture(t);
  const empty = (await json('/api/insights')).data;
  assert.deepEqual(empty.totals, { runs: 0, new_tokens: 0, cached_share: 0 });
  assert.deepEqual(empty.suggestions, []);
  for (const field of ['test_minutes', 'by_size', 'tasks']) assert.equal(field in empty, false);
  const task = await store.createTask('ibird-react', { title: 'Small fix', request: 'Fix.' });
  await store.updateTask(task.id, t => ({ ...t, size: 'small' }));
  const start = Date.now() - 100000;
  const event = (offset: number, type: string, data = {}) => store.appendEvent(task.id, { t: new Date(start + offset).toISOString(), type, text: type, data });
  const usage = async (n: number, step: 'review' | 'code') => {
    const date = new Date(start + n * 1000).toISOString();
    await store.recordRun(task.id, { run: n, agent: 'claude', model: 'opus', step, started: date, ended: date, exit: 0, tokens: { input: 100, cached: 50, output: 50 }, commits: [], session_id: '' });
  };
  await usage(1, 'review');
  await event(1500, 'queued', { from: 'ready', to: 'queued' }); await usage(2, 'review');
  await event(2500, 'ready'); await event(2600, 'queued', { from: 'ready', to: 'queued' }); await usage(3, 'review');
  await event(3500, 'ready'); await event(3600, 'queued', { from: 'ready', to: 'queued' }); await usage(4, 'code');
  await event(4500, 'ready'); await event(4600, 'retried'); await usage(5, 'code');
  const data = (await json('/api/insights?days=14')).data;
  assert.equal(data.totals.new_tokens, 500);
  assert.equal(data.rework.new_tokens, 300);
  assert.equal(data.stuck.retries, 1);
  assert.equal(data.by_step_model.find((row: { step: string }) => row.step === 'review').runs, 3);
  assert.deepEqual(data.by_step.map(({ label, new_tokens }: { label: string; new_tokens: number }) => [label, new_tokens]), [['review', 300], ['code', 200]]);
  assert.deepEqual(data.suggestions, []);
  assert.equal((await json('/api/insights', 'PUT', {})).status, 405);
});

test('Usage suggests actions for recurring blocking review findings across tasks', async t => {
  const { store, json } = await fixture(t);
  const project = await store.getProject('ibird-react');
  await store.writeProject({ ...project, plan_critic: false });
  const started = new Date(Date.now() - 1000).toISOString();
  const failed = new Date(Date.parse(started) - 1).toISOString();
  const addFix = async (title: string, findings: string[]) => {
    const task = await store.createTask(project.id, { title, request: 'Make a focused change.' });
    await store.appendEvent(task.id, { t: failed, type: 'gate-finished', text: 'Review failed.', data: {
      gate: 'review', status: 'failed', findings: findings.map(text => ({ text })), notes: [{ text: 'Unrelated edits in the diff.' }],
    } });
    await store.recordRun(task.id, { run: 1, agent: 'codex', model: '', step: 'code', started, ended: started, exit: 0,
      tokens: { input: 100, cached: 0, output: 50 }, commits: [], session_id: 'fixture' });
    return { id: task.id, title };
  };
  await addFix('Fix the first bird label', ['The label is truncated.']);
  await addFix('Fix the second bird label', ['A stale name is shown.']);
  const suggestions = async () => (await json('/api/insights?days=0')).data.suggestions;
  assert.deepEqual(await suggestions(), []);

  const first = await addFix('Keep the selected bird', ['Unrelated changes in the diff.', 'Missing test for the changed behaviour.', 'A plan item was not implemented.']);
  const second = await addFix('Restore the saved bird', ['The diff includes unrequested edits.', 'No regression test covers the restored selection.', 'The approved plan leaves the last step unfinished.']);
  const groups = await suggestions();
  assert.deepEqual(groups.map((s: any) => [s.apply.key, s.apply.planCheck]), [['scope', false], ['tests', false], ['plan', true]]);
  for (const group of groups) {
    assert.equal(group.project_name, project.name);
    assert.equal(group.review.total, 4);
    assert.equal(group.review.rounds, 4);
    assert.deepEqual(group.review.examples.map((task: { id: string }) => task.id).sort(), [first.id, second.id].sort());
    assert.match(group.why, /2 times/);
  }

  const route = `/api/projects/${project.id}/review-rule`;
  const apply = () => json(route, 'POST', { key: 'scope' });
  const { status, data: { proposal } } = await apply();
  assert.equal(status, 200);
  assert.equal(proposal.status, 'open');
  assert.equal(proposal.kind, 'rule-add');
  assert.equal(proposal.after, '- Before handing off, check the diff and remove edits outside the approved task scope.');
  assert.equal((await suggestions()).find((s: any) => s.apply.key === 'scope').apply.proposalId, proposal.id);
  assert.equal((await json(`/api/proposals/${proposal.id}/reject`, 'POST', {})).data.proposal.status, 'rejected');
  assert.equal((await suggestions()).find((s: any) => s.apply.key === 'scope').apply.proposalId, undefined);
  assert.notEqual((await apply()).data.proposal.id, proposal.id);
});
