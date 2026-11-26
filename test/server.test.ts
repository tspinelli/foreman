import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, mkdtemp, rm, symlink, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveTarget, terminalFolderAllowed } from '../src/server/folders.ts';
import { SelfUpdate } from '../src/server/self-update.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { fixture } from './server-fixture.ts';
import { Jira } from '../src/integrations/jira.ts';
import { chatSuggestions } from '../src/server/chat-suggestions.ts';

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
  await store.updateTask(original.id, task => ({ ...task, state: 'stuck', needs_you: true, needs_you_reason: 'Wrong project', mismatch: { project: 'other', reason: 'Implementation lives there.' } }));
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

test('Context reuses a snapshot until the project changes', async t => {
  const { store, json } = await fixture(t, () => ({ workerEnabled: false }));
  store.close(); // Use the store's synchronous change events without duplicate watcher events.
  const task = await store.createTask('ibird-react', { title: 'Context history', request: '' });
  const readUsage = t.mock.method(store, 'readUsage');
  const readRuns = t.mock.method(store, 'readRuns');
  const path = '/api/projects/ibird-react/context';
  const first = await json(path);
  assert.equal(first.status, 200);
  assert.deepEqual(readRuns.mock.calls.map(call => call.arguments), [[task.id]]);
  const reads = readUsage.mock.callCount();
  assert.ok(reads > 0);
  assert.deepEqual(await json(path), first);
  assert.equal(readUsage.mock.callCount(), reads);
  await store.writeNote('ibird-react', 'cache-check.md', '# Cache check');
  const updated = await json(path);
  assert.ok(updated.data.note_activity.some(note => note.file === 'cache-check.md'));
});

// Catches wrong routes/envelopes, non-persisted transitions, unsafe inputs and omitted records.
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
  assert.deepEqual((await json('/api/projects/ibird-react/chat')).data, { messages: [], changes: false });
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
  const chatDiff = (await json('/api/projects/ibird-react/chat/diff?full=1')).data;
  assert.match(chatDiff.diff, /Chat edit/); assert.match(chatDiff.diff, /New chat file/); assert.match(chatDiff.head, /^[a-f0-9]{40}$/);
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
  const old = new Date(Date.parse(updated) - 26 * 86400000);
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
  const { store, base, json, fetch } = await fixture(t);
  const existing = await store.createTask('ibird-react', { title: 'Existing task', request: 'Check the external edit.' });
  const abort = new AbortController(); t.after(() => abort.abort());
  const stream = await fetch(base + '/api/stream', { signal: abort.signal });
  assert.equal(stream.headers.get('content-type'), 'text/event-stream');
  const reader = stream.body!.getReader(); const decoder = new TextDecoder(); let buffer = '';
  async function until(event: string, predicate: (value: any) => boolean) {
    const timeout = setTimeout(() => abort.abort(), 5000);
    try {
      while (true) {
        const boundary = buffer.indexOf('\n\n');
        if (boundary >= 0) {
          const frame = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
          if (frame.startsWith(`event: ${event}\n`)) { const value = JSON.parse(frame.slice(frame.indexOf('data: ') + 6)); if (predicate(value)) return value; }
        } else { const chunk = await reader.read(); assert.ok(!chunk.done); buffer += decoder.decode(chunk.value, { stream: true }); }
      }
    } finally { clearTimeout(timeout); }
  }
  const task = (await json('/api/projects/ibird-react/tasks', 'POST', { title: 'Scroll correctly', request: 'Keep heading visible.' })).data.task;
  assert.deepEqual(await until('task', value => value.id === task.id), { id: task.id, project: task.project });
  const path = await store.taskFile(existing.id);
  await writeFile(path, (await readFile(path, 'utf8')).replace('title: Existing task', 'title: External edit'));
  await until('task', value => value.id === existing.id);
  assert.equal((await json('/api/tasks/' + existing.id)).data.task.title, 'External edit');
  assert.deepEqual((await json('/api/tasks/' + existing.id + '?summary=1')).data,
    { task: { id: existing.id, title: 'External edit', state: existing.state, backlog: false } });
  await store.appendEvent(task.id, { t: new Date().toISOString(), type: 'activity', text: 'Reading the species screen.', data: {} });
  assert.equal((await until('task', value => value.id === task.id && value.detail_only)).detail_only, true);
  assert.equal((await until('activity', value => value.id === task.id)).text, 'Reading the species screen.');
  await store.activity(task.id, 'Reading answer.js');
  assert.equal((await until('activity', value => value.id === task.id)).text, 'Reading answer.js');
  assert.ok(!(await store.readEvents(task.id)).some(event => event.text === 'Reading answer.js'));
  const message = (await json(`/api/tasks/${task.id}/chat`, 'POST', { text: 'Owner note' })).data.message;
  const chatEvent = await until('chat', value => value.message.id === message.id);
  assert.equal(chatEvent.scope, 'task'); assert.equal(chatEvent.id, task.id);
  assert.equal(chatEvent.message.state, 'answered');
  await store.saveChat('task', task.id, { ...message, state: 'failed' });
  assert.equal((await until('chat', value => value.message.id === message.id && value.message.state === 'failed')).message.text, 'Owner note');
  abort.abort();
});

test('context API returns indices, proposals, decisions and skill settings with input validation', async t => {
  const { store, dir, json } = await fixture(t), repo = join(dir, 'context-repo'); await mkdir(repo);
  await store.writeProject({ ...await store.getProject('ibird-react'), repo });
  const rules = await json('/api/projects/ibird-react/rules', 'PUT', { managed: 'Keep edits small.' });
  assert.equal(rules.status, 200); assert.equal(rules.data.proposal.status, 'open');
  assert.equal((await json('/api/overview')).data.proposals[0].id, rules.data.proposal.id);
  const rejected = await json(`/api/proposals/${rules.data.proposal.id}/reject`, 'POST', {});
  assert.equal(rejected.data.proposal.status, 'rejected');
  assert.equal((await json(`/api/proposals/${rules.data.proposal.id}/approve`, 'POST', {})).status, 409);
  assert.equal((await json('/api/projects/ibird-react/proposals')).data.proposals.length, 1);
  const content = '---\nname: check-build\ndescription: Checks builds when editing code. Keywords build, verify.\n---\n## Goal\nCheck builds.\n## Steps\nUse the default check.\n## Gotchas\nChoose the target.\n## Verify\nThe check passes.\n';
  const created = await json('/api/projects/ibird-react/skills/check-build', 'PUT', { content });
  assert.equal(created.data.proposal.kind, 'skill-new');
  const approved = await json(`/api/proposals/${created.data.proposal.id}/approve`, 'POST', {});
  assert.equal(approved.data.proposal.status, 'applying');
  assert.equal((await store.getTask(approved.data.proposal.task)).proposal_id, created.data.proposal.id);
  await mkdir(join(store.root, 'skills/check-build'), { recursive: true });
  await writeFile(join(store.root, 'skills/check-build/SKILL.md'), content);
  assert.equal((await json('/api/projects/ibird-react/skills/check-build')).data.scope, 'shared');
  const saved = await json('/api/projects/ibird-react/skills/check-build', 'PUT', { content: content + 'More details.\n' });
  assert.equal(saved.data.skill.scope, 'shared');
  assert.equal((await json('/api/projects/ibird-react/skills/check-build/enabled', 'POST', { enabled: false })).data.enabled, false);
  assert.deepEqual((await store.getProject('ibird-react')).disabled_skills, ['check-build']);
  const context = (await json('/api/projects/ibird-react/context')).data;
  assert.equal(context.skills[0].enabled, false); assert.equal(context.rules.managed, ''); assert.equal(context.last_pass, null);
  assert.equal((await json('/api/projects/ibird-react/improve', 'POST', {})).data.started, true);
  assert.equal((await json('/api/projects/ibird-react/improve', 'POST', {})).status, 409);
  assert.equal((await json('/api/projects/ibird-react/skills/check-build/enabled', 'POST', { enabled: 'false' })).status, 400);
  assert.equal((await json('/api/projects/ibird-react/skills/check-build', 'PUT', { content: 'invalid' })).status, 400);
  assert.equal((await json('/api/projects/ibird-react/rules', 'PUT', { managed: Array(59).fill('x').join('\n') })).status, 400);
});

test('owner rule edits save directly without a proposal', async t => {
  const { store, dir, json } = await fixture(t), repo = join(dir, 'owner-repo');
  await mkdir(repo); await promisify(execFile)('git', ['init', '-q', '-b', 'main', repo]);
  await promisify(execFile)('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'Initial']);
  await store.writeProject({ ...await store.getProject('ibird-react'), repo, base: 'main' });
  const saved = await json('/api/projects/ibird-react', 'PUT', { rules: 'Run the project checks.' });
  assert.equal(saved.status, 200); assert.equal(saved.data.project.rules, 'Run the project checks.');
  assert.equal((await store.getProject('ibird-react')).rules, 'Run the project checks.');
  assert.deepEqual((await json('/api/projects/ibird-react/proposals')).data.proposals, []);
});

test('manual improve runs before the automatic threshold and reports its result', async t => {
  const { store, dir, json } = await fixture(t), repo = join(dir, 'improve-repo');
  await mkdir(repo);
  const git = (...args: string[]) => promisify(execFile)('git', ['-C', repo, ...args]);
  await git('init', '-q', '-b', 'main');
  await git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'Initial');
  await store.writeProject({ ...await store.getProject('ibird-react'), repo, base: 'main' });
  const settings = await store.readSettings();
  await store.writeSettings({ ...settings, worker: { executables: { claude: { command: process.execPath, args: [join(import.meta.dirname, 'fixtures', 'agent.mjs')] } } } });
  assert.equal((await json('/api/projects/ibird-react/context')).data.next_pass_reason, null);
  assert.equal((await json('/api/projects/ibird-react/improve', 'POST', {})).data.started, true);
  const duplicate = await json('/api/projects/ibird-react/improve', 'POST', {});
  assert.equal(duplicate.status, 409); assert.match(duplicate.data.error, /already/);
  const { ImprovementRunner } = await import('../src/worker/improvement.ts');
  const runner = new ImprovementRunner(store); t.after(() => runner.stop());
  await runner.pump(1);
  await Promise.all([...runner.active.values()].map(job => job.promise));
  const status = await json('/api/projects/ibird-react/improve');
  assert.equal(status.status, 200); assert.equal(status.data.running, false);
  assert.ok(status.data.last_started); assert.ok(status.data.last_finished >= status.data.last_started);
  assert.match(status.data.last_result, /1 note updated/);
  const [run] = await store.readUsage({ project: 'ibird-react' });
  assert.deepEqual(Object.keys(run.context_bytes ?? {}).sort(), ['map_index', 'notes_index', 'project_rules', 'shared_rules', 'skills_index']);
  assert.equal(status.data.tasks_since, 0);
  assert.equal((await json('/api/projects/ibird-react/improve', 'POST', {})).data.started, true);
});

test('improve GET reports the next automatic review and queued state', async t => {
  const { store, dir, json } = await fixture(t), repo = join(dir, 'status-repo'); await mkdir(repo);
  await store.writeProject({ ...await store.getProject('ibird-react'), repo });
  const before = await json('/api/projects/ibird-react/improve');
  assert.equal(before.status, 200);
  assert.deepEqual({ ...before.data, next_automatic: undefined }, { running: false, last_started: null, last_finished: null, last_result: null, tasks_since: 0, next_automatic: undefined });
  assert.equal(before.data.next_automatic.tasks_remaining, 10); assert.equal(before.data.next_automatic.due, false);
  assert.ok(Date.parse(before.data.next_automatic.at) > Date.now());
  await json('/api/projects/ibird-react/improve', 'POST', {});
  assert.equal((await json('/api/projects/ibird-react/improve')).data.running, true);
  assert.equal((await json('/api/projects/missing/improve')).status, 404);
});

test('research notes can be opened and saved through the Notes API', async t => {
  const { json } = await fixture(t);
  const path = '/api/notes/ibird-react/research%2F2026-11-16-answer.md';
  assert.equal((await json(path, 'PUT', { content: '# Research report' })).status, 200);
  assert.equal((await json(path)).data.content, '# Research report');
  assert.equal((await json(path, 'PUT', { content: '# Updated report' })).status, 200);
  assert.equal((await json(path)).data.content, '# Updated report');
  assert.ok((await json('/api/notes/ibird-react')).data.notes.some(note => note.file === 'research/2026-11-16-answer.md'));
  assert.equal((await json('/api/notes/ibird-react/research%2Fnested%2Fanswer.md', 'PUT', { content: 'No' })).status, 404);
});

test('research proposals create ordinary tasks with reports and links in both directions', async t => {
  const { store, json } = await fixture(t);
  const creation = await json('/api/projects/ibird-react/tasks', 'POST', { title: 'Which answer?', request: 'Investigate', kind: 'research' });
  assert.equal(creation.status, 201);
  const { task } = creation.data;
  const report = { question: 'Which answer?', short_answer: '42', findings: [{ title: 'Code', detail: 'Test expects 42', sources: [{ title: 'Test', path: 'answer.test.js' }] }], options: [], recommendation: 'Fix it', uncertain: [], flags: [], proposals: [{ title: 'Fix answer', request: 'Return 42', size: 'small', finding: 1 }, { title: 'Other', request: 'Other work', size: 'medium', finding: 1 }] };
  await store.writeNote('ibird-react', 'research/2026-11-16-answer.md', '# Research report');
  await store.updateTask(task.id, t => ({ ...t, state: 'ready', needs_you: true, research: { report, note: 'research/2026-11-16-answer.md' } }));
  const created = await json(`/api/tasks/${task.id}/research-tasks`, 'POST', { indexes: [0] });
  assert.equal(created.status, 200);
  assert.equal(created.data.tasks.length, 1);
  const child = created.data.tasks[0];
  assert.equal(child.from_research, task.id);
  assert.equal(child.backlog, true);
  assert.equal(child.kind, undefined);
  assert.equal(child.state, 'inbox');
  assert.match(child.request, /From research: Which answer/);
  await store.transition(child.id, 'start-planning');
  await store.transition(child.id, 'plan-ready');
  assert.equal((await store.getTask(child.id)).state, 'plan-ready');
  assert.equal((await store.readAttachment(child.id, 'research-report.md')).toString(), '# Research report');
  assert.deepEqual((await store.getTask(task.id)).research.created, [child.id]);
  await json(`/api/tasks/${task.id}/seen`, 'POST');
  assert.equal((await store.getTask(task.id)).needs_you, false);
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
    const input = { indexes: [2, 0, 1], mode: mode === 'alternative' ? 'ordered' : mode, feature: '', revision: list.revision };
    if (mode === 'alternative') {
      assert.equal((await json(path, 'POST', input)).status, 400);
      assert.equal((await store.listTasks('ibird-react')).filter(task => task.from_research === source.id).length, 0);
      assert.equal((await json(path, 'POST', { indexes: [1] })).status, 200);
      continue;
    }
    const created = await json(path, 'POST', input);
    assert.equal(created.status, 200);
    const { tasks, rows } = created.data;
    assert.deepEqual(tasks.map(task => task.title), ['Proposal 3', 'Proposal 1', 'Proposal 2']);
    assert.deepEqual(tasks.map(task => task.after ?? []), mode === 'ordered' ? [[], [tasks[0].id], [tasks[1].id]] : [[], [], []]);
    assert.ok(tasks.every(task => task.state === 'inbox' && Boolean(task.backlog) === (mode === 'backlog') && !task.plan));
    assert.deepEqual(rows.map(row => row.task.position), [1, 2, 3]);
    assert.deepEqual((await store.getTask(source.id)).research?.created, tasks.map(task => task.id));
    const retry = await json(path, 'POST', input);
    assert.deepEqual(retry.data.tasks.map(task => task.id), tasks.map(task => task.id));
    const refreshed = (await json(path)).data;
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

test('task options create one follow-up task with the source plan', async t => {
  const { store, json } = await fixture(t);
  const { task } = (await json('/api/projects/ibird-react/tasks', 'POST', { title: 'Audit answer', request: 'Give options' })).data;
  await store.updateTask(task.id, t => ({ ...t, state: 'done', plan: '# Options\nImplement the answer.', options: [{ title: 'Fix answer (recommended)', request: 'Return 42', size: 'medium' }] }));
  const path = `/api/tasks/${task.id}/option-task`;
  const created = await json(path, 'POST', { index: 0 });
  assert.equal(created.status, 200);
  const child = created.data.task;
  assert.equal(child.title, 'Fix answer (recommended)');
  assert.equal(child.state, 'inbox');
  assert.equal(child.size, 'medium');
  assert.equal(child.request, `Return 42\n\nChosen option from: Audit answer (${task.id})`);
  assert.equal((await store.readAttachment(child.id, 'options-source-plan.md')).toString(), '# Options\nImplement the answer.');
  assert.equal((await store.getTask(task.id)).options[0].task, child.id);
  assert.equal((await json(path, 'POST', { index: 0 })).status, 409);
});

test('overview identifies a copy with agents disabled', async t => {
  const { json } = await fixture(t, () => ({ workerEnabled: false }));
  assert.equal((await json('/api/overview')).data.worker_enabled, false);
});

test('task overview reuses stage receipts and leaves review files for Checks or History', async t => {
  const { store, json } = await fixture(t, () => ({ workerEnabled: false }));
  store.close();
  const task = await store.createTask('ibird-react', { title: 'Task history', request: '', lane: 'full' });
  await store.appendEvent(task.id, { t: new Date().toISOString(), type: 'activity', text: 'Reading task history.', data: {} });
  await store.writeRun(task.id, { run: 1, agent: 'codex', model: '', step: 'plan', started: task.created, ended: task.created,
    exit: 0, tokens: { input: 0, output: 0, cached: 0 }, commits: [], session_id: '' });
  const runs = t.mock.method(store, 'readRuns');
  const reviews = t.mock.method(store, 'readReviews');
  const path = `/api/tasks/${task.id}`;
  const overview = await json(path + '?view=overview');
  assert.equal(overview.status, 200);
  assert.equal(overview.data.events.length, 0);
  assert.ok(overview.data.latest_events.some(event => event.text === 'Reading task history.'));
  assert.equal(overview.data.task.current_stage, 'Plan');
  assert.equal(overview.data.task.stages[0].name, 'Plan');
  assert.ok(overview.data.task.stages[2].checks.length);
  assert.equal(typeof overview.data.task.stage_time.waiting_ms, 'number');
  assert.equal(runs.mock.callCount(), 1);
  assert.equal(reviews.mock.callCount(), 0);
  const history = await json(path + '?view=history');
  assert.ok(history.data.events.some(event => event.text === 'Reading task history.'));
  assert.equal(runs.mock.callCount(), 1);
  assert.equal(reviews.mock.callCount(), 1);
});

test('board and project views show stages without reading task history', async t => {
  const { store, json } = await fixture(t, () => ({ workerEnabled: false }));
  // The live stream can read events in response to filesystem notifications independently of HTTP.
  store.close();
  const task = await store.createTask('ibird-react', { title: 'Stopped at review', request: '' }, row => ({
    ...row, state: 'stuck', needs_you: true, needs_you_reason: 'Review found a blocker.',
    gates: [{ key: 'review', name: 'Review', why: '', detail: '', rounds: 1, status: 'failed' }],
  }));
  store.changes.emit('change', { path: join(await store.path('projects', 'ibird-react', 'tasks'), task.id), external: true, taskId: task.id });
  const events = t.mock.method(store, 'readEvents');
  const runs = t.mock.method(store, 'readRuns');
  const reviews = t.mock.method(store, 'readReviews');
  const project = '/api/projects/ibird-react';
  const overview = await json('/api/overview');
  assert.equal(overview.data.needs_you[0].id, task.id);
  assert.equal(overview.data.needs_you[0].stages.find(stage => stage.name === 'Verify').state, 'waiting on you');
  assert.equal(events.mock.callCount(), 0);
  assert.equal(runs.mock.callCount(), 0);
  const page = await json(project + '?view=project');
  assert.equal(page.data.tasks[0].id, task.id);
  assert.ok(!('branches' in page.data));
  assert.ok(!('share_access' in page.data));
  assert.ok(page.data.tasks[0].stages.every(stage => !('working_ms' in stage) && !('checks' in stage)));
  assert.deepEqual(page.data.tasks[0].stages.map(stage => stage.state), overview.data.needs_you[0].stages.map(stage => stage.state));
  assert.equal(events.mock.callCount(), 0);
  assert.equal(runs.mock.callCount(), 0);
  await json('/api/overview');
  assert.equal(events.mock.callCount(), 0);
  assert.equal(runs.mock.callCount(), 0);
  const detail = await json(`/api/tasks/${task.id}?view=review`);
  assert.equal(detail.status, 200);
  assert.ok(Array.isArray(detail.data.review_rounds.review));
  assert.equal(events.mock.callCount(), 1);
  assert.equal(runs.mock.callCount(), 1);
  assert.equal(reviews.mock.callCount(), 0);
});

test('board sends five finished rows and continues from the last shown task', async t => {
  const { store, json } = await fixture(t, () => ({ workerEnabled: false }));
  for (let i = 0; i < 11; i++) {
    await store.createTask('ibird-react', { title: `Finished ${i + 1}`, request: '' },
      row => ({ ...row, state: 'done' }));
  }
  const { data } = await json('/api/overview');
  assert.equal(data.recent.length, 5);
  assert.equal(data.recent_more, true);
  const project = '/api/projects/ibird-react?view=';
  const initial = (await json(project + 'project')).data;
  assert.equal(initial.finished_count, 11);
  assert.equal(initial.tasks.length, 5);
  assert.equal((await json(project + 'project-tasks&finished=10')).data.tasks.length, 10);
  const more = (after: string) => json(`/api/recent-tasks?after=${after}`);
  const second = (await more(data.recent.at(-1).id)).data;
  assert.equal(second.tasks.length, 5);
  assert.equal(second.more, true);
  const third = (await more(second.tasks.at(-1).id)).data;
  assert.equal(third.tasks.length, 1);
  assert.equal(third.more, false);
  assert.equal(new Set([...data.recent, ...second.tasks, ...third.tasks].map(row => row.id)).size, 11);
});

test('a 250-task board fits the overview response time and size budgets', async t => {
  const { store, fetch, base, json } = await fixture(t, () => ({ workerEnabled: false }));
  for (let i = 0; i < 250; i++) {
    await store.createTask('ibird-react', { title: `Task ${i + 1}`, request: 'Task details. '.repeat(300) },
      task => ({ ...task, state: 'queued', plan: 'Make the requested change.' }));
  }
  const started = performance.now();
  const response = await fetch(base + '/api/overview');
  assert.equal(response.status, 200);
  const payload = await response.text();
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 300, `250-task overview took ${elapsed.toFixed(1)} ms (budget: under 300 ms)`);
  assert.equal(JSON.parse(payload).running.length, 250);
  assert.ok(Buffer.byteLength(payload) <= 300_000);
  const { data } = await json('/api/health');
  assert.equal(data.items.find(item => item.id === 'overview-duration')?.status, 'pass');
  assert.equal(data.items.find(item => item.id === 'overview-size')?.status, 'pass');
});

test('chat images, suggestions and task amendments use stored owner actions', async t => {
  const { store, json, fetch, base } = await fixture(t);
  const sent = await json('/api/projects/ibird-react/chat', 'POST', { text: '', attachments: [{ name: 'screen.png', base64: Buffer.from('image bytes').toString('base64') }] });
  assert.equal(sent.status, 200);
  assert.equal(await (await fetch(base + sent.data.message.attachments[0].url)).text(), 'image bytes');
  assert.equal((await json('/api/projects/ibird-react/chat', 'POST', { text: '', attachments: [{ name: 'script.js', base64: '' }] })).status, 400);
  await store.saveChat('project', 'ibird-react', { id: 'suggestion', t: new Date().toISOString(), role: 'agent', text: 'Suggested work', state: 'answered', suggestions: [{ type: 'task', title: 'From chat', request: 'Keep the context.' }, { type: 'project-setting', changes: { setup: 'unsafe command' } }, { type: 'project-setting', changes: { gates: { tests: 'unsafe command' } } }] });
  const route = '/api/projects/ibird-react/chat/suggestions/suggestion/';
  const applied = await json(route + '0', 'POST', {});
  assert.equal(applied.status, 200);
  assert.equal(applied.data.message.suggestions[0].done, applied.data.task.id);
  assert.equal(applied.data.task.project, 'ibird-react');
  assert.equal((await json(route + '0', 'POST', {})).status, 409);
  assert.equal((await json(route + '1', 'POST', {})).status, 400);
  assert.equal((await json(route + '2', 'POST', {})).status, 400);
  await store.saveChat('project', 'ibird-react', { id: 'disabled-skills', t: new Date().toISOString(), role: 'agent', text: 'Disable a skill', state: 'answered', suggestions: [{ type: 'project-setting', changes: { disabled_skills: ['check-build'] } }] });
  const disabledBefore = (await store.getProject('ibird-react')).disabled_skills;
  const disabled = await json('/api/projects/ibird-react/chat/suggestions/disabled-skills/0', 'POST', {});
  assert.equal(disabled.status, 400);
  assert.match(disabled.data.error, /Chat cannot change/);
  assert.deepEqual((await store.getProject('ibird-react')).disabled_skills, disabledBefore);
  assert.equal((await store.readChat('project', 'ibird-react')).find(m => m.id === 'disabled-skills')!.suggestions![0].done, undefined);
  const id = applied.data.task.id;
  const amended = await json(`/api/tasks/${id}/amend`, 'POST', { text: 'Also check images.' });
  assert.equal(amended.data.task.request, 'Keep the context.\n\nAdded from chat:\nAlso check images.');
  const image = await json(`/api/tasks/${id}/chat`, 'POST', { attachments: [{ name: 'task.webp', base64: 'aGk=' }] });
  assert.equal(image.status, 200);
  assert.equal(await (await fetch(base + image.data.message.attachments[0].url)).text(), 'hi');
  assert.equal((await store.getTask(id)).attachments.length, 1);
  await store.saveChat('project', 'ibird-react', { ...sent.data.message, state: 'answered' });
  const converted = await json('/api/projects/ibird-react/chat/task', 'POST', { title: 'Keep image' });
  assert.equal(converted.data.task.attachments.length, 1);
});


test('dependent chat suggestions require the earlier task and save its id', async t => {
  const { store, json } = await fixture(t);
  const suggestions = chatSuggestions([
    { type: 'task', title: 'Prepare', request: 'Prepare the materials.' },
    { type: 'task', title: 'Assemble', request: 'Use the prepared materials.', after: [0] },
  ], 'project');
  await store.saveChat('project', 'ibird-react', { id: 'sequence', t: new Date().toISOString(), role: 'agent', text: 'Two tasks', state: 'answered', suggestions });
  const route = '/api/projects/ibird-react/chat/suggestions/sequence/';
  const blocked = await json(route + '1', 'POST', {});
  assert.equal(blocked.status, 409);
  assert.match(blocked.data.error, /Create “Prepare” first/);
  const first = await json(route + '0', 'POST', {});
  const second = await json(route + '1', 'POST', {});
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual((await store.getTask(second.data.task.id)).after, [first.data.task.id]);
});

test('chat suggestions preserve destinations and create only in the suggested or current project on apply', async t => {
  const { store, json } = await fixture(t);
  await store.writeProject({ ...await store.getProject('ibird-react'), id: 'other', name: 'Other' });
  const suggestion = { type: 'task' as const, title: 'Elsewhere', request: 'Work for the other project.', project: 'other', reason: 'This belongs to the other project.' };
  assert.deepEqual(chatSuggestions([suggestion], 'project'), [suggestion]);
  assert.deepEqual(chatSuggestions([{ ...suggestion, project: '../other', reason: 'x'.repeat(501) }], 'project'), [{ type: 'task', title: suggestion.title, request: suggestion.request }]);
  for (const type of ['task', 'research'] as const) {
    const before = (await store.listTasks()).length;
    await store.saveChat('project', 'ibird-react', { id: type, t: new Date().toISOString(), role: 'agent', text: 'Suggested destination', state: 'answered', suggestions: chatSuggestions([{ ...suggestion, type }, { ...suggestion, type }, { ...suggestion, type, project: 'missing' }], 'project') });
    const route = `/api/projects/ibird-react/chat/suggestions/${type}/`;
    assert.deepEqual((await store.readChat('project', 'ibird-react')).find(m => m.id === type)!.suggestions![0], { ...suggestion, type });
    assert.equal((await store.listTasks()).length, before);
    assert.equal((await json(route + '0', 'POST', { project: 'unrelated' })).status, 400);
    assert.equal((await json(route + '2', 'POST', {})).status, 404);
    assert.equal((await store.listTasks()).length, before);
    const applied = await json(route + '0', 'POST', {});
    assert.equal(applied.status, 200);
    assert.equal(applied.data.task.project, 'other');
    if (type === 'research') assert.equal(applied.data.task.kind, 'research');
    assert.equal(applied.data.message.suggestions[0].reason, suggestion.reason);
    const kept = await json(route + '1', 'POST', { project: 'ibird-react' });
    assert.equal(kept.status, 200);
    assert.equal(kept.data.task.project, 'ibird-react');
  }
});

test('manual cleanup is refused when the worker is disabled', async t => {
  const { json, store } = await fixture(t, () => ({ workerEnabled: false }));
  const response = await json('/api/projects/ibird-react/cleanup', 'POST', {});
  assert.equal(response.status, 409);
  assert.match(response.data.error, /worker is disabled/);
  await assert.rejects(readFile(await store.path('cleanup.json')), { code: 'ENOENT' });
});

test('serves startup UI through checkout changes and refreshes it only for a UI-only update', async t => {
  const uiDir = await mkdtemp(join(tmpdir(), 'foreman-ui-'));
  t.after(() => rm(uiDir, { recursive: true, force: true }));
  await writeFile(join(uiDir, 'index.html'), '<script type="module" src="/assets/UI_VERSION/app.js"></script>');
  await writeFile(join(uiDir, 'app.js'), '// first version');
  let updater!: SelfUpdate;
  const { json, store, fetch, base, beforeClose } = await fixture(t, store => {
    updater = new SelfUpdate(store, { enabled: false });
    return { uiDir, workerEnabled: false, selfUpdate: updater };
  });
  const response = await json('/api/overview');
  assert.equal(response.status, 200);
  const version = response.data.ui_version;
  assert.match(version, /^[a-f0-9]{12}$/);
  const assetPath = '/assets/' + version + '/app.js';
  assert.ok((await (await fetch(base + '/')).text()).includes(assetPath));
  const asset = await fetch(base + assetPath, { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(asset.headers.get('content-encoding'), 'gzip');
  assert.equal(asset.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(gunzipSync(Buffer.from(await asset.arrayBuffer())).toString(), '// first version');
  const head = await fetch(base + assetPath, { method: 'HEAD', headers: { 'Accept-Encoding': 'gzip;q=0' } });
  assert.equal(head.headers.get('content-encoding'), null);
  assert.equal(await head.text(), '');
  const abort = new AbortController();
  beforeClose(() => abort.abort());
  const stream = await fetch(base + '/api/stream', { signal: abort.signal });
  const reader = stream.body!.getReader();
  await writeFile(join(uiDir, 'app.js'), '// next version');
  await writeFile(join(uiDir, 'index.html'), '<script type="module" src="/assets/UI_VERSION/app.js"></script><p>Next UI</p>');
  // A server update also writes this receipt, but the running UI must stay pinned.
  await writeFile(await store.path('self-update.json'), JSON.stringify({ state: 'restart-pending' }));
  store.changes.emit('change', { path: join(store.root, 'self-update.json') });
  assert.equal((await json('/api/overview')).data.ui_version, version);
  assert.equal(await (await fetch(base + assetPath)).text(), '// first version');
  assert.doesNotMatch(await (await fetch(base + '/usage')).text(), /Next UI/);

  updater.options.refreshUi!();
  const updatedVersion = (await json('/api/overview')).data.ui_version;
  assert.notEqual(updatedVersion, version);
  assert.equal(await (await fetch(base + assetPath)).text(), '// first version');
  assert.equal(await (await fetch(base + '/assets/' + updatedVersion + '/app.js')).text(), '// next version');
  const timeout = setTimeout(() => abort.abort(), 5000);
  try {
    const decoder = new TextDecoder(); let buffer = '';
    while (!buffer.includes(`event: overview\ndata: ${JSON.stringify({ ui_version: updatedVersion })}\n\n`)) {
      const chunk = await reader.read();
      assert.ok(!chunk.done);
      buffer += decoder.decode(chunk.value, { stream: true });
    }
  } finally { clearTimeout(timeout); abort.abort(); }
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

test('creating a feature branches from the remote base without moving the checkout', async t => {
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
  const base = (await git('rev-parse', 'HEAD')).stdout.trim();
  await commit();
  const local = (await git('rev-parse', 'HEAD')).stdout.trim();
  await store.writeProject({ ...await store.getProject('ibird-react'), repo, base: 'main' });

  const projectUrl = '/api/projects/ibird-react';
  const create = (name: string) => json(projectUrl + '/features', 'POST', { name });
  assert.equal((await create('Background Assets')).status, 201);
  assert.equal((await create('Background assets')).status, 409);
  const remoteHeads = (await git('ls-remote', '--heads', 'origin')).stdout.trim().split('\n').sort();
  assert.deepEqual(remoteHeads, [base + '\trefs/heads/feature/background-assets', base + '\trefs/heads/main']);
  assert.equal((await git('rev-parse', 'HEAD')).stdout.trim(), local);
  assert.equal((await git('branch', '--show-current')).stdout.trim(), 'main');
  assert.deepEqual((await json(projectUrl)).data.features, [
    { name: 'Background Assets', branch: 'feature/background-assets', state: 'open', ahead: 0, behind: 0 },
  ]);

  await store.saveChat('project', 'ibird-react', { id: 'feature-suggestions', t: new Date().toISOString(), role: 'agent',
    text: 'Related changes', state: 'answered', suggestions: ['Prepare', 'Render', 'Verify'].map(title => ({ type: 'task', title, request: title, feature_name: 'Suggested Assets' })) });
  const batch = await json(projectUrl + '/suggested-tasks/chat/feature-suggestions', 'POST', {
    indexes: [0, 1, 2], mode: 'ordered', new_feature: 'Suggested Assets',
  });
  assert.equal(batch.status, 200);
  assert.ok(batch.data.tasks.every(task => task.feature === 'feature/suggested-assets'));
  assert.deepEqual(batch.data.tasks[1].after, [batch.data.tasks[0].id]);
  assert.deepEqual(batch.data.message.suggestions.map(s => s.done), batch.data.tasks.map(task => task.id));
});
