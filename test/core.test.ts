import { doFirst, taskWaits } from '../src/core/task-waits.ts';
import { addSampleProject } from './server-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import syncFs from 'node:fs';
import fs, { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { ForemanStore, transition, states, atomicWrite, withLock } from '../src/core/index.ts';
import type { Task, Action, RunReceipt } from '../src/core/index.ts';
import { defaultSettings } from '../src/core/store.ts';
import { TaskIndex } from '../src/core/task-index.ts';
import { withBenchmarkFolder } from '../scripts/bench-scheduler.ts';
import { mentionedWaits } from '../src/core/shared.ts';

// Catches missing/extra edges, retry gating, and incorrect owner attention flags.
test('state table permits exactly the contracted actions and always permits retry from stuck', async () => {
  const fixture = { id: 'ibird-0001', project: 'ibird-react', title: 'Fix scroll', source: 'direct',
    size: 'medium', steps: ['plan', 'code', 'check'], agent: 'codex', model: '',
    budget: { minutes: 45, tokens: 2000000 }, created: '2026-11-14T19:00:00.000Z',
    updated: '2026-11-14T19:00:00.000Z', needs_you: false, needs_you_reason: '',
    request: 'Fix scrolling.', plan: '', result: '', owner_notes: '', attachments: [] };
  const edges: Record<string, Record<string, string>> = {
    inbox: { 'start-planning': 'planning' }, planning: { 'plan-ready': 'plan-ready', ask: 'questions' }, questions: { answer: 'planning', 'change-plan': 'planning' },
    'plan-ready': { approve: 'queued', 'approve-later': 'queued', 'change-plan': 'planning' }, queued: { start: 'running', 'start-planning': 'planning' },
    running: { check: 'checking', decide: 'decision', 'nothing-to-land': 'done' }, checking: { ready: 'ready', decide: 'decision' }, decision: { choose: 'queued', 'stop-here': 'queued', 'finish-unlanded': 'done' },
    ready: { accept: 'landing', 'request-changes': 'queued' },
    landing: { landed: 'done' }, stuck: { retry: 'queued', 'more-budget': 'queued' }, done: { land: 'queued' }, cancelled: {},
  };
  const actions: Action[] = ['decide', 'choose', 'stop-here', 'finish-unlanded', 'nothing-to-land', 'land', 'start-planning', 'ask', 'answer', 'plan-ready', 'queue', 'approve', 'approve-later', 'change-plan', 'start',
    'check', 'ready', 'landed', 'accept', 'request-changes', 'retry', 'more-budget', 'stuck', 'cancel'];
  for (const state of states) for (const action of actions) {
    const task = { ...fixture, state, branch: 'foreman/ibird-0001', stopping: true, unlanded: 1, decision: { report: 'Report', choices: [{ label: 'Pilot', effect: 'Run a pilot' }, { label: 'Build', effect: 'Implement it' }] } } as Task;
    const result = transition(task, action, 'Please try again.');
    const expected = action === 'cancel' ? 'cancelled' : action === 'stuck' ? 'stuck' : edges[state][action];
    assert.equal(result.ok, Boolean(expected), `${state}: ${action}`);
    if (result.ok) {
      assert.equal(result.task.state, expected);
      assert.equal(result.task.needs_you, ['questions', 'plan-ready', 'ready', 'stuck', 'decision'].includes(expected!));
      assert.equal(Boolean(result.task.needs_you_reason), result.task.needs_you);
      assert.ok(result.event.text.length > 5);
      assert.equal(task.state, state);
    } else {
      assert.equal(result.error.code, 'INVALID_ACTION');
      assert.match(result.error.message, /\.$/);
    }
  }
  const decided = { ...fixture, state: 'decision' } as Task;
  for (const task of [decided, { ...decided, outcome: 'research' as const, branch: 'research' }]) {
    const stop = transition(task, 'stop-here');
    assert.ok(stop.ok); assert.equal(stop.task.state, 'done');
  }
  const stopping = transition({ ...decided, worktree: '/copy' }, 'stop-here');
  assert.ok(stopping.ok); assert.equal(stopping.task.stopping, true);
  assert.equal(transition({ ...decided, state: 'done' }, 'land').ok, false);
  const land = transition({ ...decided, state: 'done', unlanded: 1, landed_commit: 'prior' }, 'land');
  assert.ok(land.ok); assert.equal(land.task.base, 'prior'); assert.equal(land.task.landed_commit, 'prior');
  const small = transition({ ...fixture, state: 'planning', size: 'small' } as Task, 'plan-ready');
  assert.ok(small.ok); if (small.ok) assert.equal(small.task.state, 'queued');
  const queue = transition({ ...fixture, state: 'planning', size: 'small' } as Task, 'queue');
  assert.ok(queue.ok);
  for (let i = 0; i < 10; i++) {
    const result = transition({ ...fixture, state: 'stuck', budget: { minutes: 0, tokens: 0 } } as Task, 'retry');
    assert.ok(result.ok); if (result.ok) assert.equal(result.task.state, 'queued');
  }
});

async function eventually(check: () => Promise<boolean>, timeout = 5000) {
  const end = Date.now() + timeout;
  do {
    if (await check()) return;
    await delay(25);
  } while (Date.now() < end);
  assert.fail('Timed out waiting for a data-folder edit');
}

test('cached task and project records isolate callers and see both store writes and external edits', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'foreman-cache-'));
  const store = await ForemanStore.open(dir, { watch: false });
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  store.startWatching();
  await addSampleProject(store, dir);
  const project = await store.getProject('ibird-react');
  project.checks.push('caller-local');
  assert.ok(!(await store.getProject(project.id)).checks.includes('caller-local'));
  await store.writeProject({ ...project, name: 'New project name' });
  assert.equal((await store.getProject(project.id)).name, 'New project name');

  const task = await store.createTask(project.id, { title: 'First title', request: 'Keep the full request.' });
  const [listed] = await store.listTasks(project.id);
  listed.title = 'Caller-local title';
  assert.equal((await store.getTask(task.id)).title, 'First title');
  await store.updateTask(task.id, current => ({ ...current, title: 'Saved title' }));
  const path = await store.taskFile(task.id);
  assert.equal((await store.getTask(task.id)).title, 'Saved title');
  await atomicWrite(path, (await readFile(path, 'utf8')).replace('Saved title', 'Edited title'));
  await eventually(async () => (await store.listTasks(project.id))[0].title === 'Edited title');
  const projectPath = await store.path('projects', project.id, 'project.md');
  await atomicWrite(projectPath, (await readFile(projectPath, 'utf8')).replace('New project name', 'External project'));
  assert.equal((await store.getProject(project.id)).name, 'External project');
});

test('a warm watched scan skips task and chat I/O and refreshes changed paths', async t => {
  const root = await mkdtemp(join(tmpdir(), 'foreman-watch-cache-'));
  const store = await ForemanStore.open(root, { watch: false });
  await addSampleProject(store, root);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const project = 'ibird-react';
  const first = await store.createTask(project, { title: 'First', request: 'Original request' });
  const firstPath = await store.taskFile(first.id);
  const content = await readFile(firstPath, 'utf8');
  const chat = { id: 'test-message', t: first.created, role: 'you', text: 'Please continue.', state: 'sent' } as const;
  await store.saveChat('task', first.id, chat);
  // Deliver watch events explicitly so OS event batching cannot invalidate the warm scan.
  const listeners = new Map<string, (event: 'rename', name: string) => void>();
  const watcher = t.mock.method(syncFs, 'watch', (path: string, _options: unknown, onChange: (event: 'rename', name: string) => void) => {
    listeners.set(String(path), onChange);
    return Object.assign(new EventEmitter(), { close() {} });
  });
  syncBuiltinESMExports();
  try {
    store.startWatching();
    assert.deepEqual(watcher.mock.calls.map(({ arguments: [path, options] }) => [relative(store.root, String(path)), options]), [
      ['projects', { recursive: true }], ['features', { recursive: true }],
    ]);
  } finally { watcher.mock.restore(); syncBuiltinESMExports(); }
  const projects = join(store.root, 'projects');
  const changed = (path: string) => listeners.get(projects)!('rename', relative(projects, path));

  const scan = async () => {
    const tasks = await store.listTasks(project);
    await store.listTaskSummaries(project, task => task.title);
    for (const task of tasks) await store.pendingChat('task', task.id);
    await store.pendingChat('project', project);
  };
  await scan();
  const io = ['lstat', 'readdir', 'readFile'] as const;
  const calls = io.map(method => t.mock.method(fs, method).mock);
  syncBuiltinESMExports();
  try {
    await scan();
    for (const mock of calls) assert.deepEqual(mock.calls.map(call => String(call.arguments[0])).filter(path =>
      path.startsWith(join(store.root, 'projects', project, 'tasks')) || path.endsWith('/chat.jsonl')), []);
    // A direct task read still checks the file, so this also proves the spy sees store I/O.
    await store.getTask(first.id);
    assert.ok(calls[0].calls.some(call => call.arguments[0] === firstPath));
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }

  assert.equal((await store.pendingChat('task', first.id))?.id, chat.id);
  assert.equal(await store.pendingChat('task', first.id, chat.id), undefined);
  await store.saveChat('task', first.id, { ...chat, state: 'answered' });
  assert.equal(await store.pendingChat('task', first.id), undefined);
  await store.saveChat('project', project, chat);
  assert.equal((await store.pendingChat('project', project))?.id, chat.id);
  await store.clearProjectChat(project);
  assert.equal(await store.pendingChat('project', project), undefined);

  await atomicWrite(firstPath, content.replace('Original request', 'Edited request'));
  changed(firstPath);
  assert.equal((await store.listTasks(project))[0]?.request, 'Edited request');

  const added = join(dirname(dirname(firstPath)), 'ibird-9999-external');
  await atomicWrite(join(added, 'task.md'), content.replace(first.id, 'ibird-9999'));
  changed(added);
  assert.ok((await store.listTasks(project)).some(task => task.id === 'ibird-9999'));
  await rm(added, { recursive: true });
  changed(added);
  assert.ok(!(await store.listTasks(project)).some(task => task.id === 'ibird-9999'));

  const attachments = join(dirname(firstPath), 'attachments');
  const target = join(store.root, 'attachment-target');
  await mkdir(target);
  await symlink(target, attachments, 'dir');
  changed(attachments);
  await assert.rejects(store.listTasks(project), /Symbolic links are not allowed/);
});

test('a feature update poll skips a task until its first task.md is written', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'foreman-create-'));
  const store = await ForemanStore.open(dir, { watch: false });
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  await addSampleProject(store, dir);
  const path = store.path.bind(store);
  let during: Task[] | undefined;
  t.mock.method(store, 'path', async (...parts: string[]) => {
    // The created event has made the task directory visible to a concurrent poll.
    if (parts.at(-1) === 'task.md') during = await store.listTasks('ibird-react');
    return path(...parts);
  });
  const task = await store.createTask('ibird-react', { title: 'Update Background Assets', request: '' });
  assert.deepEqual(during, []);
  assert.deepEqual(await store.listTasks('ibird-react'), [task]);
});

// Catches partial reads, lost updates/events, duplicate counters, and markdown section corruption.
test('atomic writes and task locks preserve concurrent file updates', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'foreman-core-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = await ForemanStore.open(dir, { watch: false });
  await addSampleProject(store, dir);
  t.after(() => store.close());
  assert.equal((await store.listTasks()).length, 0);
  assert.equal((await store.getProject('ibird-react')).base, 'Develop');
  const request = '## Request\nA quoted heading.\n\n## Plan \t\nStill request text.\n\n\\## Result\nAlso quoted.';
  const tasks = await Promise.all(Array.from({ length: 8 }, (_, i) => store.createTask('ibird-react', {
    title: `Fix scrolling ${i}`, request, lane: 'full',
  })));
  assert.equal(new Set(tasks.map(task => task.id)).size, 8);
  assert.equal(tasks[0].id, 'ibird-0001');
  assert.equal(tasks[0].request, request);
  assert.equal(tasks[0].plan, '');
  const task = tasks[0];
  await Promise.all(Array.from({ length: 20 }, (_, i) => store.updateTask(task.id, current => ({
    ...current, owner_notes: current.owner_notes + `Note ${i}\n`,
  }))));
  await Promise.all(Array.from({ length: 20 }, (_, i) => store.appendEvent(task.id, {
    t: new Date().toISOString(), type: 'activity', text: `Reading file ${i}.`, data: {},
  })));
  const saved = await store.getTask(task.id);
  assert.equal(saved.owner_notes.trim().split('\n').length, 20);
  assert.equal(saved.request, tasks[0].request);
  assert.equal((await store.readEvents(task.id)).length, 21);
  await Promise.all([store.activity(task.id, 'Running the tests', true), store.activity(task.id, 'Running the tests', true)]);
  await store.activity(task.id, 'Reading answer.js');
  await store.activity(task.id, 'Reading answer.js');
  await store.activity(task.id, 'Running the tests', true);
  assert.equal((await store.readEvents(task.id)).filter(e => e.text === 'Running the tests').length, 2);
  const target = join(dir, 'atomic.json');
  await atomicWrite(target, JSON.stringify({ value: -1 }));
  let writing = true;
  const reads = (async () => { while (writing) JSON.parse(await readFile(target, 'utf8')); })();
  await Promise.all(Array.from({ length: 20 }, (_, value) => withLock(target, () => atomicWrite(target, JSON.stringify({ value })))));
  writing = false; await reads;
  assert.equal(JSON.parse(await readFile(target, 'utf8')).value, 19);
  assert.ok(!(await readdir(dir)).some(name => name.endsWith('.tmp')));
});

test('recovery preserves usage appended by another writer after the atomic replace', async t => {
  const root = await mkdtemp(join(tmpdir(), 'foreman-recovery-usage-'));
  const store = new ForemanStore(root);
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true }).catch(error => { if (error.code !== 'EPERM') throw error; });
  });
  await mkdir(join(root, 'features'));
  await store.writeSettings(defaultSettings);
  await addSampleProject(store, root);
  const task = await store.createTask('ibird-react', { title: 'Recover runs', request: '' });
  const date = task.created;
  const receipt: RunReceipt = { run: 1, agent: 'codex', model: '', step: 'code', started: date, ended: date,
    exit: 0, tokens: { input: 1, cached: 0, output: 1 }, commits: [], session_id: '' };
  await store.appendUsage({ ...receipt, task: task.id, project: task.project });
  const path = await store.path('usage.jsonl');
  const seen = await store.recoveryUsage();
  assert.ok(seen);

  const rename = fs.rename;
  let appended = false;
  const mock = t.mock.method(fs, 'rename', async (from: string, to: string) => {
    await rename(from, to);
    if (to !== path || appended) return;
    appended = true;
    await fs.appendFile(path, JSON.stringify({ ...receipt, task: task.id, project: task.project, run: 4, exit: 17 }) + '\n');
  });
  syncBuiltinESMExports();
  try {
    await store.recordRun(task.id, { ...receipt, run: 2 }, undefined, seen);
    assert.ok(appended);
    assert.equal(await store.recordRun(task.id, { ...receipt, run: 3 }, undefined, seen), false);
    assert.equal(await store.recordRun(task.id, { ...receipt, run: 4 }, undefined, seen), false);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }

  store.endRecoveryUsagePass();
  const next = await store.recoveryUsage();
  assert.ok(next?.has(task.id + ':4'));
  await store.recordRun(task.id, { ...receipt, run: 4 }, undefined, next);
  await store.recordRun(task.id, { ...receipt, run: 3 }, undefined, next);
  assert.deepEqual((await store.readUsage()).map(run => [run.run, run.exit]), [[1, 0], [2, 0], [4, 17], [3, 0]]);
});

async function taskPrefixFixture(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'foreman-prefix-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  await mkdir(repo);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'Initial'], { cwd: repo });
  const store = await ForemanStore.open(join(dir, 'data'), { watch: false, cache: join(dir, 'cache') });
  await addSampleProject(store, repo);
  t.after(() => store.close());
  await store.saveProject({ repo, base: 'main' }, 'ibird-react');
  await store.saveProject({ name: 'iBird', repo, base: 'main' });
  return store;
}

test('an explicit task prefix continues the project counter and can be cleared', async t => {
  const store = await taskPrefixFixture(t);
  const input = { title: 'Task', request: '' };
  assert.equal((await store.createTask('ibird', input)).id, 'ibird-0001');
  assert.equal((await store.createTask('ibird-react', input)).id, 'ibird-0002');
  await store.saveProject({ task_prefix: 'react' }, 'ibird-react');
  assert.equal((await store.createTask('ibird-react', input)).id, 'react-0003');
  assert.equal((await store.createTask('ibird', input)).id, 'ibird-0003');
  await store.saveProject({ task_prefix: '' }, 'ibird-react');
  assert.equal((await store.createTask('ibird-react', input)).id, 'ibird-0004');
});

test('bare task numbers resolve to the project’s old and new IDs in dependencies and request mentions', async t => {
  const store = await taskPrefixFixture(t);
  const input = { title: 'Task', request: '' };
  const old = await store.createTask('ibird-react', input);
  await store.saveProject({ task_prefix: 'react' }, 'ibird-react');
  const latest = await store.createTask('ibird-react', input);
  assert.equal((await store.createTask('ibird', input)).id, 'ibird-0002');
  const dependent = await store.createTask('ibird-react', { ...input, after: ['1', '2'] });
  assert.deepEqual(dependent.after, [old.id, latest.id]);
  assert.equal((await store.getTask(old.id)).project, 'ibird-react');
  assert.deepEqual(mentionedWaits('after 1 lands and after 2 lands', 'ibird-react', await store.listTasks()), dependent.after);

  await store.editTask(latest.id, { after: [old.id] });
  assert.match((await taskWaits(store, dependent)).find(w => w.id === old.id)!.hint, /stays where it is/);
  assert.deepEqual((await doFirst(store, dependent.id, old.id)).task.after, [latest.id]);
  assert.equal((await store.getTask(old.id)).after, undefined);
  assert.match((await doFirst(store, dependent.id, latest.id)).message, /now waits/);
  assert.deepEqual((await store.getTask(latest.id)).after, [old.id, dependent.id]);
  for (const id of [dependent.id, latest.id]) assert.match((await store.readEvents(id)).at(-1)!.text, /now waits/);
  await assert.rejects(doFirst(store, dependent.id, latest.id), /no longer/);

  await store.updateTask(old.id, task => ({ ...task, state: 'queued' }));
  const release = Promise.withResolvers<void>();
  const held = withLock(join(store.root, old.id), () => release.promise);
  const start = store.transition(old.id, 'start');
  const change = doFirst(store, latest.id, old.id);
  release.resolve();
  await held;
  assert.ok((await start).ok);
  assert.match((await change).message, /stays where it is/);
  const backlog = await store.createTask('ibird-react', { ...input, backlog: true });
  await store.updateTask(old.id, task => ({ ...task, after: [backlog.id] }));
  assert.ok((await store.transition(old.id, 'wait-for')).ok);
  assert.equal((await taskWaits(store, await store.getTask(old.id)))[0]?.backlog, true);
  assert.equal((await doFirst(store, old.id, backlog.id)).task.after, undefined);
  assert.deepEqual((await store.getTask(backlog.id)).after, [old.id]);

  await store.updateTask(old.id, task => ({ ...task, started_at: undefined }));
  await store.editTask(dependent.id, { after: [old.id] });
  assert.match((await doFirst(store, dependent.id, old.id)).message, /stays where it is/);
  assert.equal((await store.getTask(old.id)).after, undefined);
});

test('saving a project rejects invalid task prefixes and clashes involving an explicit prefix', async t => {
  const store = await taskPrefixFixture(t);
  await assert.rejects(store.saveProject({ task_prefix: 'React-2' }, 'ibird-react'), /Use lowercase letters and digits only for the task prefix\./);
  await assert.rejects(store.saveProject({ task_prefix: 'ibird' }, 'ibird-react'), /iBird already uses the task prefix "ibird"\. Choose a different one\./);
  await store.saveProject({ task_prefix: 'react' }, 'ibird-react');
  await assert.rejects(store.saveProject({ task_prefix: 'react' }, 'ibird'), /iBird React already uses the task prefix "react"\. Choose a different one\./);
});

test('backlog tasks persist links, support edits and priority, and allow only renaming after planning starts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'foreman-backlog-'));
  const store = await ForemanStore.open(dir, { watch: false });
  await addSampleProject(store, dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const first = await store.createTask('ibird-react', { title: 'First', request: 'Details', backlog: true, links: [' https://example.com ', ''] });
  const second = await store.createTask('ibird-react', { title: 'Second', request: '', backlog: true });
  assert.equal((await store.getTask(first.id)).backlog, true);
  assert.deepEqual((await store.getTask(first.id)).links, ['https://example.com']);
  for (const links of [['javascript:alert(1)'], ['https://' + 'a'.repeat(2000)], Array(21).fill('https://example.com')]) {
    await assert.rejects(store.createTask('ibird-react', { title: 'Bad', request: '', links }));
    await assert.rejects(store.editTask(first.id, { links }));
  }
  await store.orderBacklog('ibird-react', [second.id, first.id]);
  assert.equal((await store.getTask(second.id)).rank, 0);
  assert.equal((await store.getTask(first.id)).rank, 1);
  const edited = await store.editTask(first.id, { title: 'Updated', request: 'New details', links: ['http://example.org'], backlog: false });
  assert.equal(edited.title, 'Updated'); assert.equal(edited.request, 'New details'); assert.equal(edited.backlog, false);
  assert.deepEqual(edited.links, ['http://example.org']);
  assert.ok((await store.readEvents(first.id)).some(event => event.type === 'released'));
  await store.transition(first.id, 'start-planning');
  assert.equal((await store.editTask(first.id, { title: 'Renamed' })).title, 'Renamed');
  await assert.rejects(store.editTask(first.id, { title: 'Renamed', request: 'Too late' }), { status: 409 });
});


test('approved plans can wait in the backlog through a rename until released', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'foreman-approved-backlog-'));
  const store = await ForemanStore.open(dir, { watch: false });
  await addSampleProject(store, dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const task = await store.createTask('ibird-react', { title: 'Later', request: 'Details' });
  await store.updateTask(task.id, task => ({ ...task, state: 'plan-ready', plan: 'Approved work.' }));
  await store.transition(task.id, 'approve-later');
  const saved = await store.getTask(task.id);
  assert.equal(saved.state, 'queued');
  assert.equal(saved.backlog, true);
  assert.equal(saved.needs_you, false);
  assert.equal((await store.readEvents(task.id)).at(-1)?.type, 'approved');
  const renamed = await store.editTask(task.id, { title: 'Renamed' });
  assert.equal(renamed.title, 'Renamed');
  assert.equal(renamed.backlog, true);
  for (const input of [{ request: 'Too late' }, { backlog: true }, {}, { backlog: false, request: 'Changed' }]) {
    await assert.rejects(store.editTask(task.id, input), { status: 409 });
  }
  const released = await store.editTask(task.id, { backlog: false });
  assert.equal(released.state, 'queued');
  assert.equal(released.backlog, false);
  assert.equal(released.plan, 'Approved work.');
  assert.equal((await store.readEvents(task.id)).at(-1)?.type, 'released');
  await assert.rejects(store.editTask(task.id, { backlog: false }), { status: 409 });
  const other = await store.createTask(task.project, { title: 'Already waiting', request: '', backlog: true });
  const beforeRelease = await store.getTask(task.id);
  const release = await store.path('projects', task.project, 'release.json');
  await atomicWrite(release, JSON.stringify({ running: true }));
  await assert.rejects(store.editTask(task.id, { backlog: true }), /A release is running/);
  assert.deepEqual(await store.getTask(task.id), beforeRelease);
  await rm(release);
  const moved = await store.editTask(task.id, { backlog: true });
  assert.equal(moved.state, 'queued');
  assert.equal(moved.backlog, true);
  assert.equal(moved.plan, saved.plan);
  assert.ok(moved.rank! > other.rank!);
  assert.equal((await store.readEvents(task.id)).at(-1)?.text, 'Moved back to the backlog.');
  await store.editTask(task.id, { backlog: false });
  for (const [state, message] of [['checking', 'checking the work'], ['landing', 'merging and pushing']] as const) {
    await store.updateTask(task.id, t => ({ ...t, state }));
    await assert.rejects(store.editTask(task.id, { backlog: true }), { status: 409, message: new RegExp(message) });
  }
});

test('one damaged task leaves good tasks on the board with one repair notice', async t => {
  const root = await mkdtemp(join(tmpdir(), 'foreman-damaged-'));
  const store = await ForemanStore.open(root, { watch: false });
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const project = 'ibird-react';
  await addSampleProject(store, root);
  const good = await store.createTask(project, { title: 'Good', request: '' });
  const input = { title: 'Broken', request: '' };
  const broken = await store.createTask(project, input);
  const file = await store.taskFile(broken.id);
  const original = await readFile(file, 'utf8');
  await writeFile(file, 'damaged');
  const warnings: string[] = [];
  store.changes.on('warning', message => warnings.push(message));
  assert.deepEqual((await store.listTasks()).map(task => task.id), [good.id]);
  const board = await store.overview(task => task);
  assert.equal(board.projects[0].total, 1);
  assert.ok(board.task_warning);
  assert.ok(board.task_warning.includes(relative(store.root, dirname(file))));
  assert.match(board.task_warning, /restore it from a backup/);
  assert.equal(warnings.length, 1);
  assert.notEqual((await store.createTask(project, input)).id, broken.id);
  assert.equal(await readFile(file, 'utf8'), 'damaged');
  await writeFile(file, original);
  assert.equal((await store.overview()).task_warning, undefined);
});

test('scheduler index refreshes task and chat lists after edits, folder changes, restart and polling', async t => {
  const root = await mkdtemp(join(tmpdir(), 'foreman-task-index-'));
  const store = new ForemanStore(root);
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true }).catch(error => { if (error.code !== 'EPERM') throw error; });
  });
  await mkdir(join(root, 'features'));
  await store.writeSettings(defaultSettings);
  const project = 'ibird-react';
  await addSampleProject(store, root);
  const first = await store.createTask(project, { title: 'Finish a feature', request: '' }, task => ({
    ...task, state: 'done', feature_work: { action: 'finish', branch: 'feature/one' },
  }));
  const path = await store.taskFile(first.id);
  const listeners = new Map<string, { changed: (event: 'rename', name: string) => void; watcher: EventEmitter }>();
  const watch = t.mock.method(syncFs, 'watch', (folder: string, _options: unknown, changed: (event: 'rename', name: string) => void) => {
    const watcher = Object.assign(new EventEmitter(), { close() {} });
    listeners.set(folder, { changed, watcher });
    return watcher;
  });
  syncBuiltinESMExports();
  try { store.startWatching(); } finally { watch.mock.restore(); syncBuiltinESMExports(); }
  const projects = join(store.root, 'projects');
  const changed = (file: string) => listeners.get(projects)!.changed('rename', relative(projects, file));
  const pass = () => store.listTasks(undefined, { scheduler: true });
  assert.deepEqual(await pass(), []);
  assert.equal((await store.featureFinishes())(project, 'feature/one'), true);

  const finished = new Set<string>();
  const workerPass = () => store.listTasks(undefined, { scheduler: true, finished });
  await workerPass();
  finished.clear();
  const reads: string[] = [];
  store.observeTaskRead = id => reads.push(id);
  await store.writeProject({ ...await store.getProject(project), name: 'Renamed project' });
  changed(join(projects, project, 'project.md'));
  assert.deepEqual(await workerPass(), []);
  assert.deepEqual(reads, []);
  store.observeTaskRead = undefined;

  const message = { id: 'index-message', t: first.created, role: 'you', text: 'Question', state: 'sent' } as const;
  await store.saveChat('task', first.id, message);
  assert.deepEqual(await store.pendingTaskIds(), [first.id]);
  assert.equal((await pass())[0]?.id, first.id);
  await store.saveChat('task', first.id, { ...message, state: 'answered' });
  assert.deepEqual(await pass(), []);

  const commit = 'a'.repeat(40);
  const undo = await store.createTask(project, { title: 'Undo', request: '' }, task => ({
    ...task, state: 'done', reverts: { task: first.id, commit }, landed_commit: commit,
  }));
  const original = await readFile(path, 'utf8');
  await store.updateTask(first.id, task => ({ ...task, undone: { by: undo.id, commit } }));
  await workerPass();
  finished.clear();
  await writeFile(path, original);
  changed(path);
  await workerPass();
  assert.ok(finished.has(undo.id));

  await store.updateTask(first.id, current => ({ ...current, state: 'inbox' }));
  assert.deepEqual(await store.listTaskSummaries(project, task => task.id, { unfinished: true }), [first.id]);
  const record = await readFile(path, 'utf8');
  await writeFile(path, record.replace('state: inbox', 'state: cancelled'));
  changed(path);
  assert.deepEqual(await pass(), []);
  assert.equal((await store.featureFinishes())(project, 'feature/one'), false);

  const added = join(dirname(dirname(path)), 'ibird-9999-external');
  await mkdir(added);
  await writeFile(join(added, 'task.md'), record.replace(first.id, 'ibird-9999'));
  changed(added);
  assert.deepEqual((await pass()).map(task => task.id), ['ibird-9999']);
  const addedFile = join(added, 'task.md');
  const queued = await readFile(addedFile, 'utf8');
  const select = TaskIndex.prototype.schedulerRows;
  const race = t.mock.method(TaskIndex.prototype, 'schedulerRows', function (this: TaskIndex, ...args: Parameters<typeof select>) {
    const rows = select.apply(this, args);
    syncFs.writeFileSync(addedFile, queued.replace('state: inbox', `state: inbox\nafter: [${first.id}]`));
    changed(addedFile);
    return rows;
  });
  try { await assert.rejects(pass(), /references changed/); } finally { race.mock.restore(); }
  assert.ok((await pass()).some(task => task.id === first.id));
  const dependency = await readFile(path, 'utf8');
  await fs.unlink(path);
  changed(path);
  assert.deepEqual((await pass()).map(task => task.id), ['ibird-9999']);
  await writeFile(path, dependency);
  assert.ok((await pass()).some(task => task.id === first.id));
  await writeFile(addedFile, queued);
  changed(addedFile);

  const reopened = new ForemanStore(root);
  t.after(() => reopened.close());
  const chat = join(dirname(path), 'chat.jsonl');
  const history = await readFile(chat, 'utf8');
  await writeFile(chat, 'invalid\n' + JSON.stringify(message) + '\n');
  assert.ok((await reopened.schedulerStartup()).ids.includes(first.id));
  await assert.rejects(reopened.pendingTaskIds(), { code: 'INVALID_FILE' });
  await writeFile(chat, JSON.stringify(message) + '\n');
  assert.deepEqual(await reopened.pendingTaskIds(), [first.id]);
  await writeFile(chat, history);
  assert.deepEqual((await reopened.listTasks(undefined, { scheduler: true })).map(task => task.id), ['ibird-9999']);
  const duplicate = join(dirname(added), 'ibird-9999-duplicate');
  await mkdir(duplicate);
  await writeFile(join(duplicate, 'task.md'), queued.replace('state: inbox', 'state: queued'));
  await writeFile(join(duplicate, 'chat.jsonl'), JSON.stringify(message) + '\n');
  changed(duplicate);
  assert.equal((await pass())[0]?.state, 'queued');
  // Remove the shadow, then recreate it and remove the row that currently wins.
  await rm(added, { recursive: true });
  changed(added);
  assert.equal((await pass())[0]?.state, 'queued');
  await mkdir(added);
  await writeFile(addedFile, queued);
  changed(added);
  assert.equal((await pass())[0]?.state, 'inbox');
  await rm(added, { recursive: true });
  changed(added);
  assert.deepEqual((await pass()).map(task => task.state), ['queued']);
  assert.deepEqual(await store.pendingTaskIds(), ['ibird-9999']);
  await rm(duplicate, { recursive: true });
  changed(duplicate);
  await mkdir(added);
  await writeFile(addedFile, queued);
  changed(added);

  const index = new TaskIndex();
  const rows = Array.from({ length: 501 }, (_, n) => ({
    ...first, id: 'ibird-' + (1000 + n), updated: new Date(Date.UTC(2026, 0, n + 1)).toISOString(),
  }));
  const paths = new Map(rows.map(row => [join(projects, project, 'tasks', row.id), row]));
  const files = {
    projects: async () => [project], directories: async () => new Set(paths.keys()), creating: () => false,
    read: async (dir: string) => paths.get(dir), pending: async () => false, recordStamp: (task: Task) => task.result,
  };
  await index.refresh(files);
  const startup = index.startup().finished;
  assert.deepEqual(index.schedulerRows([], new Set(), startup), []);
  const rebuilt = new TaskIndex();
  await rebuilt.refresh(files);
  assert.deepEqual(rebuilt.schedulerRows([], new Set(), startup), []);
  index.invalidate(project);
  await index.refresh(files);
  assert.deepEqual(index.schedulerRows([], new Set(), startup), []);
  const edited = rows[0];
  paths.set(join(projects, project, 'tasks', edited.id), { ...edited, result: 'Edited without changing the task date' });
  index.invalidate(project);
  await index.refresh(files);
  assert.deepEqual(index.schedulerRows([], new Set(), startup).map(task => task.id), [edited.id]);
  const groups = [250, 250, 1].map(size => {
    const group = startup.group();
    assert.equal(group.length, size);
    for (const id of group) startup.delete(id);
    return group;
  });
  assert.deepEqual(groups.flat(), rows.reverse().map(row => row.id));
  assert.deepEqual(startup.group(), []);

  listeners.get(projects)!.watcher.emit('error', new Error('Watcher stopped'));
  await writeFile(path, record);
  assert.deepEqual(new Set((await pass()).map(task => task.id)), new Set([first.id, 'ibird-9999']));
  await rm(added, { recursive: true });
  assert.deepEqual((await pass()).map(task => task.id), [first.id]);
});

test('scheduler benchmark isolates inherited paths and removes its temporary folder on failure', async () => {
  const inherited = process.env.FOREMAN_DERIVED_DATA;
  let folder = '';
  await assert.rejects(withBenchmarkFolder(async root => {
    folder = root;
    assert.equal(dirname(root), tmpdir());
    assert.equal(process.env.FOREMAN_DATA, join(root, 'data'));
    assert.equal(process.env.FOREMAN_CACHE, join(root, 'data', 'cache'));
    assert.equal(process.env.FOREMAN_BUILD_LOCK_DIR, join(root, 'build-lock'));
    assert.equal(process.env.FOREMAN_DERIVED_DATA, join(root, 'derived-data'));
    assert.equal(process.env.FOREMAN_PORT, '0');
    assert.equal(process.env.FOREMAN_WORKER, 'off');
    await mkdir(join(root, 'derived-data'));
    throw new Error('Simulated benchmark failure');
  }), /Simulated benchmark failure/);
  assert.equal(process.env.FOREMAN_DERIVED_DATA, inherited);
  await assert.rejects(fs.stat(folder), { code: 'ENOENT' });
});
