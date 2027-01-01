import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, symlink, utimes, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveTarget, terminalFolderAllowed } from '../src/server/folders.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ForemanStore } from '../src/core/store.ts';
import { fixture } from './server-fixture.ts';
import { Jira } from '../src/integrations/jira.ts';
import { TryManager } from '../src/worker/try.ts';

test('running the base again stops Try it before queuing checks', async t => {
  const stopped: string[] = [];
  const { dir, store, json } = await fixture(t, store => {
    const trying = new TryManager(store);
    t.mock.method(trying, 'stop', async (id: string) => store.updateTask(id, task => {
      assert.equal(task.state, 'ready');
      assert.ok(task.trying?.running);
      stopped.push(id);
      return { ...task, trying: { ...task.trying, running: false } };
    }));
    return { trying, workerEnabled: false };
  }, { inMemory: true });
  const task = await store.createTask('ibird-react', { title: 'Check the base again', request: '' });
  const result = { summary: 'Changed the task copy.', how_to_test: '', check_steps: [], watch_for: [] };
  await store.updateTask(task.id, current => ({ ...current, state: 'ready', worktree: dir,
    worker: { epoch: 'old', spent_ms: 0, tokens: 0, result },
    trying: { running: true, since: current.created, output: '', target: 'Web', mode: 'full', reason: '' },
    gates: [{ key: 'check-0', name: 'Project check', why: '', detail: '', rounds: 0, status: 'passed',
      base_reused: { at: current.created, task: task.id, log: '1/gate-base.log' } }],
  }));
  const route = `/api/tasks/${task.id}/run-base-again`;
  assert.equal((await json(route, 'POST', { gate: 'wrong' })).status, 409);
  assert.deepEqual(stopped, []);
  const response = await json(route, 'POST', { gate: 'check-0' });
  assert.equal(response.status, 200);
  assert.deepEqual(stopped, [task.id]);
  assert.equal(response.data.task.state, 'queued');
  assert.equal(response.data.task.trying.running, false);
  assert.equal(response.data.task.gates[0].run_base_again, true);
});

test('Usage compares offers on first coding runs of the same size', async t => {
  const { store, json } = await fixture(t, () => ({ workerEnabled: false }), { inMemory: true });
  const project = 'ibird-react', started = '2026-01-02T12:00:00Z';
  const task = async (title: string) => (await store.createTask(project, { title, request: '' })).id;
  const base = { project, run: 1, agent: 'codex' as const, model: '', step: 'code' as const,
    started, ended: started, exit: 0, tokens: { input: 100, cached: 25, output: 5 }, commits: [], session_id: '' };
  const current = { ...base, context_bytes: { notes_index: 30 }, notes_opened: ['patterns.md'] };
  const taskId = await task('Current notes');
  await store.appendUsage({ ...current, task: taskId, ended: null });
  await store.appendUsage({ ...current, task: taskId });
  const legacyNotes = { ...base, notes_index_chars: 30, map_index: false };
  await store.appendUsage({ ...legacyNotes, task: await task('Legacy notes') });
  const legacyMap = { ...base, notes_index_chars: 30, map_index: true, notes_opened: ['map/layout.md'] };
  await store.appendUsage({ ...legacyMap, task: await task('Legacy map') });
  const earlier = await task('Outside the window');
  await store.appendUsage({ ...current, task: earlier, started: '2026-01-01T12:00:00Z', ended: '2026-01-01T12:01:00Z' });
  await store.appendUsage({ ...current, task: earlier, run: 2 });
  await store.appendUsage({ ...base, task: `map:${project}:layout`, step: 'mapping' });

  const { status, data } = await json(`/api/usage?from=2026-01-02&project=${project}`);
  assert.equal(status, 200);
  assert.deepEqual(data.context_usage, [{ project, notes: { offered: 2, opened: 1 } }]);
  assert.equal(data.titles[`map:${project}:layout`], 'Project map (mapping)');
  assert.deepEqual(data.biggest.find((row: { k: string }) => row.k === `map:${project}:layout`),
    { k: `map:${project}:layout`, project, runs: 1, i: 100, c: 25, o: 5 });
});

test('a project with legacy map settings and a trial task still opens', async t => {
  const { store, json } = await fixture(t, () => ({ workerEnabled: false }), { inMemory: true });
  const id = 'ibird-react';
  const project = { ...await store.getProject(id), project_map: true, map_trial_off: { with: 15, without: 15 } };
  await store.writeProject(project);
  const task = await store.createTask(id, { title: 'Legacy context', request: '' });
  await store.updateTask(task.id, current => ({ ...current, context_trial: { notes: 'without', map: 'with' } }));
  const note = await store.path('projects', id, 'notes', 'map', 'layout.md');
  await mkdir(dirname(note), { recursive: true });
  await writeFile(note, '# Project layout');

  assert.equal((await json(`/api/projects/${id}`)).data.project.name, project.name);
  assert.equal((await json(`/api/tasks/${task.id}`)).data.task.title, task.title);
  assert.deepEqual((await json(`/api/notes/${id}`)).data.notes, []);
  assert.equal((await json(`/api/notes/${id}/map%2Flayout.md`)).status, 404);
  assert.deepEqual((await json(`/api/knowledge?project=${id}&q=layout`)).data.groups, {});
  const { data: graph } = await json(`/api/projects/${id}/graph`);
  assert.deepEqual(graph.nodes.filter((node: { kind: string }) => node.kind === 'note'), []);
  assert.equal(await readFile(note, 'utf8'), '# Project layout');
});

test('terminal folders and conflict files stay in their allowed directories', async t => {
  const { dir, store } = await fixture(t);
  const settings = await store.readSettings(), root = settings.worker!.worktree_root!;
  const worktree = join(root, 'task'), repo = join(dir, 'repo'), link = join(worktree, 'link');
  await mkdir(worktree, { recursive: true });
  await mkdir(repo);
  await symlink(dir, link);
  const allowed = (path: string) => terminalFolderAllowed(settings, [{ repo }], path);
  assert.ok(await allowed(worktree));
  assert.ok(await allowed(repo));
  for (const path of [tmpdir(), root + '/../', link, join(root, 'missing')]) assert.equal(await allowed(path), false);
  await assert.rejects(resolveTarget(settings, { worktree, resolve_files: ['../x'] }), { status: 403 });
  await assert.rejects(resolveTarget(settings, { worktree: repo, resolve_files: ['a.js'] }), { status: 403 });
  await assert.rejects(resolveTarget(settings, { worktree, resolve_files: ['link/x'] }), { status: 403 });
});

test('a malformed ticket import request cannot create a task', async t => {
  class StubJira extends Jira {
    async importTicket(project: string, key: string) {
      return this.store.createTask(project, { title: 'Imported ticket', request: '', jira_key: key });
    }
  }
  const { store, fetch, base } = await fixture(t, store => ({ jira: new StubJira(store) }));
  const response = await fetch(base + '/api/projects/ibird-react/jira/tickets/HELP-57/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' });
  assert.equal(response.status, 400);
  assert.equal((await store.listTasks()).length, 0);
});

test('task console shows commands from the latest run', async t => {
  const { store, json } = await fixture(t, () => ({ workerEnabled: false }));
  const task = await store.createTask('ibird-react', { title: 'Console', request: '' });
  const url = `/api/tasks/${task.id}/console`;
  assert.deepEqual((await json(url)).data.lines, []);
  const receipt = { run: 1, agent: 'codex' as const, model: '', step: 'code' as const, started: new Date().toISOString(), ended: null,
    exit: null, tokens: { input: 0, cached: 0, output: 0 }, commits: [], session_id: '' };
  const bash = JSON.stringify({ message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'pwd' } }] } });
  const item = { type: 'command_execution', command: 'ls' };
  await store.writeRun(task.id, receipt, { transcript: bash });
  await store.writeRun(task.id, { ...receipt, run: 2 }, { transcript: [bash, 'partial', JSON.stringify({ type: 'item.started', item }), JSON.stringify({ type: 'item.completed', item })].join('\n') });
  assert.deepEqual((await json(url)).data, { run: 2, step: 'code', total: 2, lines: ['$ pwd', '$ ls'] });
});

test('opening a Terminal viewer records one history event', async t => {
  const { store, json } = await fixture(t, () => ({ workerEnabled: false }));
  const task = await store.createTask('ibird-react', { title: 'Watch', request: '' });
  await store.updateTask(task.id, task => ({ ...task, state: 'running' }));
  const path = `/api/tasks/${task.id}`;
  assert.equal((await json(path + '/watch')).status, 200);
  assert.equal((await json(path + '/watched', 'POST', {})).status, 200);
  assert.equal((await json(path + '/console')).data.total, 0);
  assert.equal((await store.readEvents(task.id)).filter(event => event.type === 'watched').length, 1);
});

test('task suggestions list open tasks and exclude finished and cancelled tasks', async t => {
  const { store, json } = await fixture(t, () => ({ workerEnabled: false }));
  const open = await store.createTask('ibird-react', { title: 'Open work', request: '' });
  for (const state of ['done', 'cancelled'] as const) {
    const task = await store.createTask('ibird-react', { title: 'Closed work', request: '' });
    await store.updateTask(task.id, task => ({ ...task, state }));
  }
  const result = await json('/api/tasks');
  assert.equal(result.status, 200);
  assert.deepEqual(result.data.tasks, [{ id: open.id, title: open.title, project: open.project, state: open.state }]);
});

test('handoff creates a task in the target project and cancels the original', async t => {
  const { store, json } = await fixture(t);
  await store.writeProject({ ...await store.getProject('ibird-react'), id: 'other', name: 'Other' });
  const original = await store.createTask('ibird-react', { title: 'Implement elsewhere', request: 'Change the other app.', jira_key: 'HELP-32' });
  const handoff = () => json(`/api/tasks/${original.id}/handoff`, 'POST', {});
  assert.equal((await handoff()).status, 409);
  await store.updateTask(original.id, task => ({ ...task, mismatch: { project: 'other', reason: 'Implementation lives there.' } }));
  assert.ok((await store.transition(original.id, 'stuck', 'Wrong project')).ok);
  const created = await handoff();
  assert.equal(created.status, 201);
  const child = await store.getTask(created.data.task.id);
  assert.equal(child.project, 'other');
  assert.equal(child.title, original.title);
  assert.equal(child.jira_key, undefined);
  assert.equal(child.request, `${original.request}\n\nHanded off from ${original.project}/${original.id}: Implementation lives there.`);
  const cancelled = await store.getTask(original.id);
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.mismatch?.handoff, child.id);
  assert.equal((await handoff()).status, 409);
});

test('reporting a finished task as broken creates a linked fix task without changing the original', async t => {
  const { store, json } = await fixture(t);
  const original = await store.createTask('ibird-react', { title: 'Fix headings', request: 'Keep headings visible.', jira_key: 'HELP-32' });
  const report = (note: string, attachments: unknown[] = []) => json(`/api/tasks/${original.id}/reopen`, 'POST', { note, attachments });
  assert.equal((await report('Broken again')).status, 409);
  const done = await store.updateTask(original.id, task => ({ ...task, state: 'done', landed_commit: 'abc123' }));
  assert.equal((await report('  ')).status, 400);
  const created = await report('Headings disappear again.', [{ name: 'screen.png', base64: Buffer.from('image').toString('base64') }]);
  assert.equal(created.status, 201);
  const fix = created.data.task;
  assert.notEqual(fix.id, original.id);
  assert.equal(fix.state, 'inbox');
  assert.equal(fix.lane, 'full');
  assert.equal(fix.project, original.project);
  assert.equal(fix.jira_key, 'HELP-32');
  assert.equal(fix.title, 'Fix again: Fix headings');
  assert.equal(fix.request, `Headings disappear again.\n\nThis came back after ${original.id} ("Fix headings") was done, landed in abc123.\n\nKeep headings visible.`);
  assert.equal(fix.attachments[0].name, 'screen.png');
  assert.deepEqual(await store.getTask(original.id), done);
  await store.updateTask(original.id, task => ({ ...task, kind: 'research' }));
  assert.equal((await report('Broken again')).status, 409);
  await store.updateTask(original.id, task => ({ ...task, kind: undefined, state: 'cancelled' }));
  assert.equal((await report('Broken again')).status, 409);
  assert.equal((await store.listTasks()).length, 2);
});

test('cancelling keeps the task record and removes the decline route', async t => {
  const { store, json } = await fixture(t);
  const task = await store.createTask('ibird-react', { title: 'Cancel this work', request: '' });
  const cancelled = await json(`/api/tasks/${task.id}/actions/cancel`, 'POST', {});
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.data.task.state, 'cancelled');
  assert.equal((await json(`/api/tasks/${task.id}`)).data.task.state, 'cancelled');
  assert.equal((await json(`/api/tasks/${task.id}/decline`, 'POST', {})).status, 404);
});

test('plan approval restores linked follow-ups and reuses them on repeated creation', async t => {
  const { store, json } = await fixture(t, () => ({ workerEnabled: false }));
  const project = 'ibird-react';
  const task = await store.createTask(project, { title: 'Improve the map', request: 'Improve contrast.' });
  await store.updateTask(task.id, task => ({ ...task, state: 'plan-ready', plan: '## Left out\n\n- Add range patterns.' }));
  const url = `/api/projects/${project}/tasks`;
  const input = { title: 'Add range patterns.', request: 'Add range patterns.', backlog: true, links: [task.id] };
  const unrelated = await json(url, 'POST', { ...input, links: [] });
  const created = await json(url, 'POST', { ...input, plan_follow_up: true });
  assert.equal(created.status, 201);
  const id = created.data.task.id;
  assert.notEqual(id, unrelated.data.task.id);
  const detail = await json(`/api/tasks/${task.id}?view=overview`);
  assert.deepEqual(detail.data.plan_approval.follow_ups, [{ id, title: input.title, request: input.request }]);
  const repeated = await json(url, 'POST', { ...input, plan_follow_up: true });
  assert.equal(repeated.data.task.id, id);
  assert.equal((await store.listTasks(project)).length, 3);
});

test('Ready task detail counts landings between its checked base and Ready', async t => {
  const { dir, store, json } = await fixture(t, () => ({ workerEnabled: false }));
  const project = await store.getProject('ibird-react');
  const at = '2026-01-02T12:00:00.000Z';
  const git = (...args: string[]) => promisify(execFile)('git', args, {
    cwd: dir, env: { ...process.env, GIT_COMMITTER_DATE: at, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  });
  await git('init', '-q', '-b', 'main');
  const commit = async (title: string) => {
    await git('-c', 'user.name=Foreman Test', '-c', 'user.email=test@localhost', 'commit', '-q', '--allow-empty', '-m', title);
    return (await git('rev-parse', 'HEAD')).stdout.trim();
  };
  const base = await commit('Checked base');
  const ready = await store.createTask(project.id, { title: 'Review the change', request: '' });
  await store.updateTask(ready.id, task => ({ ...task, state: 'ready', base }));
  const included = await store.createTask(project.id, { title: 'Work already in the checked base', request: '' });
  await store.updateTask(included.id, task => ({ ...task, state: 'done', landed_commit: base }));
  const detail = async () => (await json(`/api/tasks/${ready.id}?view=overview`)).data;
  assert.equal((await detail()).base_behind, undefined);
  const newer = await commit('Newer work');
  const landed = await store.createTask(project.id, { title: 'Earlier accepted work', request: '' });
  const done = await store.updateTask(landed.id, task => ({ ...task, state: 'done', landed_commit: newer }));
  const readyAt = new Date(Date.parse(done.updated) + 1000).toISOString();
  await store.appendEvent(ready.id, { t: readyAt, type: 'ready', text: 'Ready for review.', data: { from: 'checking', to: 'ready' } });
  assert.deepEqual((await detail()).base_behind, { name: project.base, at, landings: 1 });
});

test('HTTP lifecycle creates, plans, approves, checks, retries and accepts a task', async t => {
  const { store, dir, base, json, fetch } = await fixture(t);
  const created = await json('/api/projects/ibird-react/tasks', 'POST', {
    title: 'Keep species headings visible', request: 'Scroll the tapped heading into view.',
    attachments: [{ name: 'screen.txt', base64: Buffer.from('Screenshot notes').toString('base64') }],
  });
  assert.equal(created.status, 201);
  const id = created.data.task.id;
  assert.equal(created.data.task.state, 'inbox');
  assert.equal((await json(`/api/tasks/${id}/chat`, 'POST', {})).status, 400);
  const note = await json(`/api/tasks/${id}/chat`, 'POST', { text: 'Keep it small.' });
  assert.equal(note.data.message.state, 'answered');
  assert.equal((await json(`/api/tasks/${id}/chat`)).data.messages[0].text, 'Keep it small.');
  const action = (name: string, note?: string) => json(`/api/tasks/${id}/actions/${name}`, 'POST', { note });
  assert.equal((await action('approve')).status, 409);
  assert.ok((await store.transition(id, 'start-planning')).ok);
  await store.updateTask(id, task => ({ ...task, questions: ['Which screen?'] }));
  await store.transition(id, 'ask');
  assert.equal((await json(`/api/tasks/${id}/actions/answer`, 'POST', { answers: [] })).status, 400);
  assert.equal((await json(`/api/tasks/${id}/actions/answer`, 'POST', { answers: ['Guide'] })).data.task.state, 'planning');
  await store.updateTask(id, task => ({ ...task, plan: 'Fix scroll.\n\n**Done when**: checks pass.' }));
  assert.ok((await store.transition(id, 'plan-ready')).ok);
  assert.equal((await action('change-plan', 'Cover landscape too.')).data.task.state, 'planning');
  await store.transition(id, 'plan-ready');
  assert.equal((await action('approve')).data.task.state, 'queued');
  await store.transition(id, 'start'); await store.transition(id, 'check');
  await store.transition(id, 'stuck', 'Ran out of its time budget');
  assert.equal((await action('more-budget')).data.task.budget.minutes, 90);
  await store.transition(id, 'stuck', 'The check failed.');
  assert.equal((await action('retry', 'Try the existing helper.')).data.task.state, 'queued');
  await store.transition(id, 'start'); await store.transition(id, 'check'); await store.transition(id, 'ready');
  assert.equal((await action('request-changes', 'Also test landscape.')).data.task.state, 'queued');
  await store.transition(id, 'start'); await store.transition(id, 'check'); await store.transition(id, 'ready');
  const accepted = await json(`/api/tasks/${id}/actions/accept`, 'POST', { build: '104' });
  assert.equal(accepted.data.task.state, 'landing'); assert.equal(accepted.data.task.build, '104');
  assert.equal((await json('/api/projects/ibird-react')).data.project.last_build, '104');
  assert.equal((await json('/api/overview')).data.running[0].state, 'landing');
  assert.equal((await json('/api/overview')).data.projects[0].counts.landing, 1);
  await store.transition(id, 'landed');
  assert.equal((await json(`/api/tasks/${id}/chat`, 'POST', { text: 'Continue' })).status, 409);
  const receipt = { run: 1, agent: 'codex' as const, model: '', step: 'code' as const,
    started: new Date().toISOString(), ended: new Date().toISOString(), exit: 0,
    tokens: { input: 100, cached: 20, output: 30 }, commits: [], session_id: 'test-session' };
  await store.recordRun(id, receipt, { prompt: 'Fix scrolling.', transcript: '{"text":"done"}\n' });
  const detail = (await json(`/api/tasks/${id}`)).data;
  assert.equal(detail.task.state, 'done'); assert.equal(detail.runs.length, 1);
  assert.ok(detail.events.some((event: any) => event.type === 'approved'));
  assert.match(detail.task.owner_notes, /landscape/);
  assert.equal((await json('/api/projects')).data.projects.length, 1);
  assert.equal((await json('/api/projects/ibird-react')).data.tasks.length, 1);
  assert.equal((await json('/api/overview')).data.recent[0].id, id);
  assert.equal((await json(`/api/tasks/${id}/diff`)).data.diff, '');
  // A branch still has a useful diff after its worktree has been removed.
  const repo = join(dir, 'diff-fixture'); await mkdir(repo);
  const git = (...args: string[]) => promisify(execFile)('git', args, { cwd: repo, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
  await git('init', '--quiet', '--initial-branch=main');
  await writeFile(join(repo, 'screen.txt'), 'Before\n'); await git('add', 'screen.txt');
  await git('-c', 'user.name=Foreman Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Base');
  await git('checkout', '--quiet', '-b', `foreman/${id}`);
  await writeFile(join(repo, 'screen.txt'), 'After\n'); await git('add', 'screen.txt');
  await git('-c', 'user.name=Foreman Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Fix');
  // The diff now starts at the fork point with project.base, not the saved task.base.
  await store.writeProject({ ...await store.getProject('ibird-react'), repo, base: 'main' });
  await store.updateTask(id, task => ({ ...task, branch: `foreman/${id}`, base: 'main', worktree: join(dir, 'removed-worktree') }));
  assert.match((await json(`/api/tasks/${id}/diff`)).data.diff, /-Before\n\+After/);
  assert.equal(await (await fetch(`${base}/api/tasks/${id}/attachments/screen.txt`)).text(), 'Screenshot notes');
  assert.equal((await json('/api/notes/ibird-react/patterns.md', 'PUT', { content: '# Scroll helpers\n' })).status, 200);
  assert.equal((await json('/api/notes/ibird-react')).data.notes.length, 1);
  assert.equal((await json('/api/notes/ibird-react/patterns.md')).data.content, '# Scroll helpers\n');
  const started = '2020-05-02T02:00:00.000Z';
  const fallback = { reason: 'off' as const, from: 'claude' };
  await store.appendUsage({ ...receipt, project: 'ibird-react', task: id, started, ended: started, fallback });
  const usagePath = '/api/usage?project=ibird-react&tz=America%2FNew_York';
  const { data: recent } = await json(usagePath + '&from=2020-05-03');
  assert.deepEqual(recent.totals, { runs: 1, input: 100, cached: 20, output: 30 });
  assert.equal(recent.titles[id], (await store.getTask(id)).title);
  assert.equal(recent.biggest[0].project, 'ibird-react');
  assert.equal(recent.usage, undefined);
  assert.deepEqual(recent.fallbackRuns, []);
  const { data: all } = await json(usagePath);
  assert.equal(all.totals.runs, 2);
  assert.deepEqual(all.fallbackRuns, [{ task: id, step: 'code', agent: 'codex', model: '', fallback }]);
  assert.equal(all.days.at(-1).k, '2020-05-01');
  assert.equal(all.models[0].runs, 2);
  assert.equal((await json('/api/usage?project=other')).data.totals.runs, 0);
  assert.equal((await json('/api/projects/ibird-react/tasks', 'POST', { title: 'Unsafe', request: 'No', attachments: [{ name: '../escape', base64: 'aGk=' }] })).status, 400);
  assert.equal((await json('/api/projects/ibird-react/tasks', 'POST', { title: '' })).status, 400);
  assert.equal((await json(`/api/tasks/${id}/actions/start`, 'POST', {})).status, 400);
  assert.deepEqual((await json('/api/projects/ibird-react/chat')).data, { messages: [], conversations: [], changes: false });
  const chat = await json('/api/projects/ibird-react/chat', 'POST', { text: 'Fix the heading.' });
  assert.equal(chat.data.message.state, 'sent');
  assert.equal((await json('/api/projects/ibird-react/chat/task', 'POST', {})).status, 409);
  await store.saveChat('project', 'ibird-react', { ...chat.data.message, state: 'answered' });
  assert.equal((await json('/api/projects/ibird-react/chat/task', 'POST', {})).data.task.state, 'inbox');
  const chatTree = join(dir, 'chat-tree');
  await git('worktree', 'add', '-b', 'foreman/chat-1', chatTree, 'main');
  await writeFile(join(chatTree, 'screen.txt'), 'Chat edit\n');
  await writeFile(join(chatTree, 'new.txt'), 'New chat file\n');
  await store.writeChatSession('ibird-react', { worktree: chatTree, branch: 'foreman/chat-1', base: 'main', title: 'Fix heading', request: 'Fix the heading.' });
  assert.equal((await json('/api/projects/ibird-react/chat')).data.changes, true);
  const chatHelper = join(dir, 'chat-helper'), marker = join(dir, 'chat-helper-ran');
  await writeFile(chatHelper, '#!/bin/sh\ntouch ../chat-helper-ran\n', { mode: 0o755 });
  for (const key of ['core.fsmonitor', 'diff.external']) await git('-C', chatTree, 'config', key, chatHelper);
  const chatDiff = (await json('/api/projects/ibird-react/chat/diff?full=1')).data;
  assert.match(chatDiff.diff, /Chat edit/); assert.match(chatDiff.diff, /New chat file/); assert.match(chatDiff.head, /^[a-f0-9]{40}$/);
  await assert.rejects(stat(marker), { code: 'ENOENT' });
  for (const key of ['core.fsmonitor', 'diff.external']) await git('-C', chatTree, 'config', '--unset', key);
  const adopted = (await json('/api/projects/ibird-react/chat/task', 'POST', { title: 'Adopt the chat' })).data.task;
  assert.equal(adopted.state, 'checking'); assert.equal(adopted.branch, 'foreman/chat-1');
  assert.equal((await json('/api/projects/ibird-react/chat')).data.messages.length, 0);
  assert.equal((await json('/api/projects/ibird-react/chat', 'DELETE')).status, 200);
  const forbidden = await fetch(base + '/api/overview', { headers: { Host: 'evil.example' } });
  assert.equal(forbidden.status, 403); await forbidden.text();
});

// Catches missing notifications for API writes and external atomic edits, or wrong SSE payloads.
test('Notes uses saved run evidence and persists keeping and retiring', async t => {
  const { json, store } = await fixture(t);
  const project = 'ibird-react', file = 'topic-offline.md';
  const task = await store.createTask(project, { title: 'Save pages', request: 'Make them available offline.' });
  const { updated } = await store.writeNote(project, file, '# Offline');
  const old = new Date(Date.parse(updated) - 56 * 86400000);
  const path = await store.path('projects', project, 'notes', file);
  await utimes(path, old, old);
  await store.appendUsage({
    task: task.id, project, run: 1, agent: 'codex', model: '', step: 'code', started: old.toISOString(),
    ended: old.toISOString(), exit: 0, commits: [], session_id: 'notes-demo', tokens: { input: 1, cached: 0, output: 1 },
    notes_opened: [file], notes_index_chars: 10,
  });
  const notes = async () => (await json(`/api/notes/${project}`)).data.notes[0];
  const change = async (action: string) => (await json(`/api/projects/${project}/context/retired-note`, 'POST', { file, action })).status;
  const upcoming = await notes();
  assert.equal(upcoming.runs, 1);
  assert.deepEqual(upcoming.tasks, [task.id]);
  assert.ok(upcoming.retiring_on);
  assert.equal(await change('keep'), 200);
  assert.equal((await notes()).retiring_on, null);
  assert.equal(await change('retire'), 200);
  assert.equal((await notes()).retired, true);
  assert.equal((await notes()).content, '# Offline');
  assert.equal(await change('keep'), 200);
  assert.equal((await notes()).retired, false);
  await json(`/api/notes/${project}/${file}`, 'PUT', { content: '# Offline pages' });
  assert.equal((await notes()).updated_by, 'You');
});

test('SSE identifies task changes and external edits and delivers owner-readable activity', async t => {
  const watching = t.mock.method(ForemanStore.prototype, 'startWatching');
  const { store, base, json, fetch } = await fixture(t);
  assert.equal(watching.mock.callCount(), 0);
  store.startWatching();
  const existing = await store.createTask('ibird-react', { title: 'Existing task', request: 'Check the external edit.' });
  await store.activity(existing.id, 'Another check is running.', true, 'queue');
  const abort = new AbortController(); t.after(() => abort.abort());
  const stream = await fetch(base + '/api/stream', { signal: abort.signal });
  assert.equal(stream.headers.get('content-type'), 'text/event-stream');
  const reader = stream.body!.getReader(); const decoder = new TextDecoder(); let buffer = '';
  async function until(event: string, description: string, predicate: (value: any) => boolean) {
    const timeout = setTimeout(() => abort.abort(), 20000);
    try {
      while (true) {
        const boundary = buffer.indexOf('\n\n');
        if (boundary >= 0) {
          const frame = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
          if (frame.startsWith(`event: ${event}\n`)) { const value = JSON.parse(frame.slice(frame.indexOf('data: ') + 6)); if (predicate(value)) return value; }
        } else { const chunk = await reader.read(); assert.ok(!chunk.done); buffer += decoder.decode(chunk.value, { stream: true }); }
      }
    } catch (error) {
      if (abort.signal.aborted) throw new Error(`Timed out waiting for SSE ${event} (${description})`, { cause: error });
      throw error;
    } finally { clearTimeout(timeout); }
  }
  assert.deepEqual(await until('activity', 'initial queue activity', value => value.id === existing.id),
    { id: existing.id, text: 'Another check is running.', wait_kind: 'queue' });
  const process_started = new Date(Date.now() + 1).toISOString();
  await store.writeRun(existing.id, { run: 1, agent: 'codex', model: '', step: 'code', started: process_started, process_started,
    ended: null, exit: null, tokens: { input: 0, cached: 0, output: 0 }, commits: [], session_id: '' });
  assert.deepEqual(await until('activity', 'activity cleared on run start', value => value.id === existing.id && value.text === ''), { id: existing.id, text: '' });
  const task = (await json('/api/projects/ibird-react/tasks', 'POST', { title: 'Scroll correctly', request: 'Keep heading visible.' })).data.task;
  assert.deepEqual(await until('task', 'task created', value => value.id === task.id), { id: task.id, project: task.project });
  const path = await store.taskFile(existing.id);
  await writeFile(path, (await readFile(path, 'utf8')).replace('title: Existing task', 'title: External edit'));
  await until('task', 'external title edit', value => value.id === existing.id);
  assert.equal((await json('/api/tasks/' + existing.id)).data.task.title, 'External edit');
  assert.deepEqual((await json('/api/tasks/' + existing.id + '?summary=1')).data,
    { task: { id: existing.id, title: 'External edit', state: existing.state, backlog: false } });
  await store.appendEvent(task.id, { t: new Date().toISOString(), type: 'activity', text: 'Reading the species screen.', data: {} });
  assert.equal((await until('task', 'detail-only update', value => value.id === task.id && value.detail_only)).detail_only, true);
  assert.equal((await until('activity', 'recorded activity', value => value.id === task.id)).text, 'Reading the species screen.');
  await store.activity(task.id, 'Reading answer.js');
  assert.equal((await until('activity', 'live activity', value => value.id === task.id)).text, 'Reading answer.js');
  assert.ok(!(await store.readEvents(task.id)).some(event => event.text === 'Reading answer.js'));
  const message = (await json(`/api/tasks/${task.id}/chat`, 'POST', { text: 'Owner note' })).data.message;
  const chatEvent = await until('chat', 'owner note answered', value => value.message.id === message.id);
  assert.equal(chatEvent.scope, 'task'); assert.equal(chatEvent.id, task.id);
  assert.equal(chatEvent.message.state, 'answered');
  await store.saveChat('task', task.id, { ...message, state: 'failed' });
  assert.equal((await until('chat', 'owner note failed', value => value.message.id === message.id && value.message.state === 'failed')).message.text, 'Owner note');
  abort.abort();
});

test('suggested research tasks respect display order, run mode and pick-one alternatives', async t => {
  const { store, json } = await fixture(t, () => ({ workerEnabled: false }));
  for (const mode of ['ordered', 'parallel', 'backlog', 'alternative']) {
    const proposals = [1, 2, 3].map(n => ({ title: `Proposal ${n}`, request: `Do change ${n}`, size: 'small' as const, finding: 1,
      ...(mode === 'alternative' ? { alternative: true } : n === 2 ? { order_reason: '2 builds on 1.' } : {}) }));
    const source = await store.createTask('ibird-react', { title: 'Research', request: '', kind: 'research' });
    const note = 'research/answer.md';
    await store.writeNote('ibird-react', note, '# Report');
    await store.updateTask(source.id, task => ({ ...task, state: 'ready', research: { note,
      report: { question: 'How?', short_answer: 'Take three steps.', recommendation: 'Start here.',
        findings: [{ title: 'Related changes', detail: 'The changes share the same starting point.', sources: [{ title: 'Implementation', path: 'src/index.ts' }] }],
        options: [], uncertain: [], flags: [], proposals } } }));
    const path = `/api/tasks/${source.id}/suggested-tasks/research`;
    const list = (await json(path)).data;
    assert.equal(list.rows[1].alternative, mode === 'alternative' ? true : undefined);
    assert.deepEqual(list.rows[1].evidence, { title: 'Related changes', detail: 'The changes share the same starting point.' });
    const input = { indexes: [2, 0, 1], mode: mode === 'alternative' ? 'ordered' : mode, feature: '', revision: list.revision };
    if (mode === 'alternative') {
      assert.equal((await json(path, 'POST', input)).status, 400);
      assert.equal((await store.listTasks('ibird-react')).filter(task => task.from_research === source.id).length, 0);
      assert.equal((await json(path, 'POST', { indexes: [1] })).status, 200);
      continue;
    }
    const created = await json(path, 'POST', input);
    assert.equal(created.status, 200);
    const { tasks, rows }: { tasks: import('../src/core/types.ts').Task[]; rows: { task: { position: number } }[] } = created.data;
    assert.deepEqual(tasks.map(task => task.title), ['Proposal 3', 'Proposal 1', 'Proposal 2']);
    assert.deepEqual(tasks.map(task => task.after ?? []), mode === 'ordered' ? [[], [tasks[0].id], [tasks[1].id]] : [[], [], []]);
    assert.ok(tasks.every(task => task.state === 'inbox' && Boolean(task.backlog) === (mode === 'backlog') && !task.plan));
    assert.deepEqual(rows.map(row => row.task.position), [1, 2, 3]);
    assert.deepEqual((await store.getTask(source.id)).research?.created, tasks.map(task => task.id));
    const retry = await json(path, 'POST', input);
    assert.deepEqual(retry.data.tasks.map((task: { id: string }) => task.id), tasks.map(task => task.id));
    const refreshed: { rows: typeof rows } = (await json(path)).data;
    assert.deepEqual(refreshed.rows.map(row => row.task.position), [2, 3, 1]);
  }
});

test('queued review follow-ups wait for the reviewed task', async t => {
  const { store, json } = await fixture(t, () => ({ workerEnabled: false }));
  const source = await store.createTask('ibird-react', { title: 'Reviewed task', request: '' });
  for (const mode of ['ordered', 'parallel']) {
    await store.appendEvent(source.id, { t: new Date().toISOString(), type: 'gate-finished', text: 'Review passed',
      data: { gate: 'review', findings: [], notes: ['First note', 'Second note'].map((text, index) => ({ id: String(index), priority: 'P3', text })) } });
    const round = mode === 'ordered' ? 1 : 2;
    const result = await json(`/api/tasks/${source.id}/suggested-tasks/review/review-${round}`, 'POST', { indexes: [0, 1], mode });
    assert.equal(result.status, 200);
    const [first, second] = result.data.tasks;
    assert.deepEqual(first.after, [source.id]);
    assert.deepEqual(second.after, [mode === 'ordered' ? first.id : source.id]);
    assert.ok(!first.backlog && !second.backlog);
  }
});

test('an old task with removed low-risk fields and events still opens', async t => {
  const { store, json } = await fixture(t, () => ({ workerEnabled: false }), { inMemory: true });
  const task = await store.createTask('ibird-react', { title: 'Old landing', request: '' }, task => ({
    ...task, state: 'done', low_risk: { at: task.created, files: 1, lines: 2, fixed: false, why: 'Checks passed.' },
  }));
  const events = [
    { type: 'low-risk-stopped', text: 'Waiting for you: Too many lines.' },
    { type: 'low-risk-landing', text: 'Landing without waiting for you: low risk.' },
  ];
  for (const event of events) await store.appendEvent(task.id, { ...event, t: task.created, data: {} });
  for (const view of ['overview', 'history']) {
    const { status, data } = await json(`/api/tasks/${task.id}?view=${view}`);
    assert.equal(status, 200);
    assert.equal(data.task.state, 'done');
    const shown = view === 'overview' ? data.latest_events : data.events;
    for (const event of events) assert.ok(shown.some((item: typeof event) => item.text === event.text));
  }
});

test('task overview reuses stage receipts and leaves review files for Checks or History', async t => {
  const { store, json } = await fixture(t, () => ({ workerEnabled: false }));
  store.close();
  const task = await store.createTask('ibird-react', { title: 'Task history', request: '', lane: 'full' });
  await store.appendEvent(task.id, { t: task.created, type: 'gate-finished', text: 'Review failed',
    data: { gate: 'review', findings: [{ id: 'finding', priority: 'P2', text: 'Save the changes.' }], notes: [] } });
  const remark = 'About a test file: Check the example.';
  await store.appendEvent(task.id, { t: task.created, type: 'gate-finished', text: 'Security review passed',
    data: { gate: 'security', findings: [], notes: [{ id: 'note', priority: 'P3', text: remark }] } });
  await store.appendEvent(task.id, { t: new Date().toISOString(), type: 'activity', text: 'Reading task history.', data: {} });
  await store.writeRun(task.id, { run: 1, agent: 'codex', model: '', step: 'plan', started: task.created, ended: task.created,
    exit: 0, tokens: { input: 0, output: 0, cached: 0 }, commits: [], session_id: '' });
  const runs = t.mock.method(store, 'readRuns');
  const reviews = t.mock.method(store, 'readReviews');
  const path = `/api/tasks/${task.id}`;
  const overview = await json(path + '?view=overview');
  assert.equal(overview.status, 200);
  assert.equal(overview.data.events.length, 0);
  assert.deepEqual(overview.data.test_review_notes, [remark]);
  assert.deepEqual(overview.data.review_notes, { review: [], security: [{ id: 'note', priority: 'P3', text: remark }] });
  assert.equal(overview.data.review_rounds.review[0].findings[0].text, 'Save the changes.');
  assert.equal(overview.data.latest_activity, 'Reading task history.');
  assert.ok(overview.data.latest_events.some((event: { text: string }) => event.text === 'Reading task history.'));
  assert.equal(overview.data.task.current_stage, 'Plan');
  assert.equal(overview.data.task.stages[0].name, 'Plan');
  assert.ok(overview.data.task.stages[2].checks.length);
  assert.equal(typeof overview.data.task.stage_time.waiting_ms, 'number');
  assert.equal(runs.mock.callCount(), 1);
  assert.equal(reviews.mock.callCount(), 0);
  const history = await json(path + '?view=history');
  assert.deepEqual(history.data.review_rounds.review, overview.data.review_rounds.review);
  assert.ok(history.data.events.some((event: { text: string }) => event.text === 'Reading task history.'));
  assert.equal(runs.mock.callCount(), 1);
  assert.equal(reviews.mock.callCount(), 1);
});

test('project stages stay lightweight while board stages reuse cached task history', async t => {
  const { store, json } = await fixture(t, () => ({ workerEnabled: false }));
  // The live stream can read events in response to filesystem notifications independently of HTTP.
  store.close();
  const task = await store.createTask('ibird-react', { title: 'Stopped at review', request: '' }, row => ({
    ...row, state: 'checking',
    gates: [{ key: 'review', name: 'Review', why: '', detail: '', rounds: 1, status: 'failed' }],
  }));
  assert.ok((await store.transition(task.id, 'stuck', 'Review found a blocker.')).ok);
  store.changes.emit('change', { path: join(await store.path('projects', 'ibird-react', 'tasks'), task.id), external: true, taskId: task.id });
  const events = t.mock.method(store, 'readEvents');
  const runs = t.mock.method(store, 'readRuns');
  const reviews = t.mock.method(store, 'readReviews');
  const project = '/api/projects/ibird-react';
  const page = await json(project + '?view=project');
  assert.equal(page.data.tasks[0].id, task.id);
  assert.ok(!('branches' in page.data));
  assert.ok(!('share_access' in page.data));
  assert.ok(page.data.tasks[0].stages.every((stage: { name: string; state: string }) => !('working_ms' in stage) && !('checks' in stage)));
  assert.equal(events.mock.callCount(), 0);
  assert.equal(runs.mock.callCount(), 0);
  const overview = await json('/api/overview');
  assert.equal(overview.data.needs_you[0].id, task.id);
  assert.equal(overview.data.needs_you[0].stages.find((stage: { name: string; state: string }) => stage.name === 'Verify').state, 'waiting on you');
  // The project infers earlier states from Verify, while the board has no recorded visits to Plan or Build for this task.
  assert.deepEqual(page.data.tasks[0].stages.map((stage: { name: string; state: string }) => stage.state), ['done', 'done', 'waiting on you', 'not started', 'not started']);
  assert.deepEqual(overview.data.needs_you[0].stages.map((stage: { name: string; state: string }) => stage.state), ['skipped', 'skipped', 'waiting on you', 'not started', 'not started']);
  assert.equal(events.mock.callCount(), 1);
  assert.equal(runs.mock.callCount(), 1);
  await json('/api/overview');
  assert.equal(events.mock.callCount(), 1);
  assert.equal(runs.mock.callCount(), 1);
  const detail = await json(`/api/tasks/${task.id}?view=review`);
  assert.equal(detail.status, 200);
  assert.ok(Array.isArray(detail.data.review_rounds.review));
  assert.equal(events.mock.callCount(), 1);
  assert.equal(runs.mock.callCount(), 1);
  assert.equal(reviews.mock.callCount(), 0);
});

test('board includes all of today’s landed tasks beyond the five recent rows', async t => {
  const { store, json } = await fixture(t, () => ({ workerEnabled: false }));
  for (let i = 0; i < 11; i++) {
    await store.createTask('ibird-react', { title: `Finished ${i + 1}`, request: '' },
      row => ({ ...row, state: 'done' }));
  }
  const { data } = await json('/api/overview');
  assert.equal(data.recent.length, 5);
  assert.equal(data.landed.length, 11);
});

test('a details-only task gets a fallback title and can be renamed after planning starts', async t => {
  const { store, json } = await fixture(t, () => ({ intake: async () => { throw new Error('Unavailable'); } }));
  const request = 'Configure available agents. Keep the existing selection.';
  const created = await json('/api/projects/ibird-react/tasks', 'POST', { title: '', request });
  assert.equal(created.data.task.title, 'Configure available agents.');
  const id = created.data.task.id;
  await store.transition(id, 'start-planning');
  const renamed = await json('/api/tasks/' + id, 'PUT', { title: 'Choose agents' });
  assert.equal(renamed.data.task.title, 'Choose agents');
  assert.equal(renamed.data.task.request, request);
});

test('ordered chat suggestions share a newly created feature', async t => {
  const { dir, store, json } = await fixture(t, () => ({ workerEnabled: false }));
  const repo = join(dir, 'feature-repo'), remote = join(dir, 'feature-origin.git');
  const run = promisify(execFile);
  const git = (...args: string[]) => run('git', ['-C', repo, ...args]);
  await run('git', ['init', '-q', '--bare', remote]);
  await run('git', ['init', '-q', '-b', 'main', repo]);
  const commit = () => git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'Test change');
  await git('remote', 'add', 'origin', remote);
  await commit();
  await git('push', 'origin', 'main');
  await store.writeProject({ ...await store.getProject('ibird-react'), repo, base: 'main' });

  const projectUrl = '/api/projects/ibird-react';
  await store.saveChat('project', 'ibird-react', { id: 'feature-suggestions', t: new Date().toISOString(), role: 'agent',
    text: 'Related changes', state: 'answered', suggestions: ['Prepare', 'Render', 'Verify'].map(title => ({ type: 'task', title, request: title, feature_name: 'Suggested Assets' })) });
  const batch = await json(projectUrl + '/suggested-tasks/chat/feature-suggestions', 'POST', {
    indexes: [0, 1, 2], mode: 'ordered', new_feature: 'Suggested Assets',
  });
  assert.equal(batch.status, 200);
  assert.ok(batch.data.tasks.every((task: { feature: string }) => task.feature === 'feature/suggested-assets'));
  assert.deepEqual(batch.data.tasks[1].after, [batch.data.tasks[0].id]);
  assert.deepEqual(batch.data.message.suggestions.map((s: { done: string }) => s.done), batch.data.tasks.map((task: { id: string }) => task.id));
});
