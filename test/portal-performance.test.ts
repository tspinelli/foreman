import assert from 'node:assert/strict';
import { appendFile, readFile, stat, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { knowledgeIndex } from '../src/core/knowledge.ts';
import { saveProposal } from '../src/core/proposals.ts';
import { ForemanStore } from '../src/core/store.ts';
import type { Change, Task } from '../src/core/types.ts';
import { Jira } from '../src/integrations/jira.ts';
import { TaskStages } from '../src/server/task-stages.ts';
import { machineReport, sample } from '../src/worker/machine.ts';
import { ReleaseManager } from '../src/worker/release.ts';
import { fixture } from './server-fixture.ts';

const project = 'ibird-react';
const setup = (t: test.TestContext) => fixture(t, () => ({ workerEnabled: false }), { inMemory: true });

test('search reuses the saved index and reindexes only changed documents', async t => {
  const { store } = await setup(t);
  await store.writeNote(project, 'calendar.md', '# Forecast\n\nExpect an eclipse.');
  const task = await store.createTask(project, { title: 'Update field guide', request: '' },
    row => ({ ...row, state: 'done', result: 'Recorded an eclipse.' }));
  await knowledgeIndex(store, project);
  const reader = new ForemanStore(store.root);
  const saved = await knowledgeIndex(reader, project);
  assert.equal(await knowledgeIndex(reader, project), saved);

  await store.writeNote(project, 'calendar.md', '# Forecast\n\nExpect a solstice.');
  const edited = await knowledgeIndex(reader, project);
  const taskDoc = 'task:' + task.id;
  assert.equal(edited.passages.find(p => p.doc === taskDoc), saved.passages.find(p => p.doc === taskDoc));
  assert.equal(edited.frequencies.eclipse, 1);
  assert.equal(edited.frequencies.solstice, 1);

  await store.updateTask(task.id, row => ({ ...row, state: 'cancelled' }));
  const removed = await knowledgeIndex(reader, project);
  assert.ok(!removed.passages.some(p => p.doc === taskDoc));
  assert.equal(removed.frequencies.eclipse, undefined);
  assert.equal(removed.passages[0], edited.passages.find(p => p.doc === 'calendar.md'));
  assert.deepEqual(removed, await knowledgeIndex(reader, project, true));
});

test('the Release API sends linked task titles and Jira retry data while the internal view keeps full tasks', async t => {
  let releases!: ReleaseManager;
  const { store, json } = await fixture(t, store => ({
    workerEnabled: false, releases: releases = new ReleaseManager(store, new Jira(store)),
  }), { inMemory: true });
  const waiting = await store.createTask(project, { title: 'Update field guide', request: 'Full request.', jira_key: 'BIRD-1' },
    row => ({ ...row, state: 'done', landed_commit: 'a'.repeat(40) }));
  const jiraPending = { build: '123', reason: 'Jira was unavailable.' };
  const shipped = await store.createTask(project, { title: 'Update labels', request: 'Full request.', jira_key: 'BIRD-2' },
    row => ({ ...row, state: 'done', build: jiraPending.build, jira_pending: jiraPending }));
  const response = await json(`/api/projects/${project}/release`);
  assert.equal(response.status, 200);
  assert.deepEqual(response.data.waiting, [{ id: waiting.id, title: waiting.title, jira_key: waiting.jira_key }]);
  assert.deepEqual(response.data.jira_pending, [{ id: shipped.id, title: shipped.title, jira_key: shipped.jira_key, jira_pending: jiraPending }]);
  assert.equal((await releases.view(project)).waiting[0].request, waiting.request);
});

test('Context keeps its response cached across real counter saves and refreshes after a task edit', async t => {
  const { store, json } = await setup(t);
  const task = await store.createTask(project, { title: 'Update calendar', request: '' },
    row => ({ ...row, state: 'running', worker: { epoch: 'test', spent_ms: 10, tokens: 20 } }));
  const changes = t.mock.fn((_change: Change) => {});
  store.changes.on('change', changes);
  const readUsage = t.mock.method(store, 'readUsage');
  const context = () => json(`/api/projects/${project}/context`);
  assert.equal((await context()).status, 200);
  const initialReads = readUsage.mock.callCount();
  assert.ok(initialReads > 0);
  await store.updateTask(task.id, row => ({ ...row, worker: { ...row.worker!, spent_ms: 20, tokens: 40 } }));
  assert.ok(changes.mock.calls.some(call => call.arguments[0].countersOnly));
  assert.equal((await context()).status, 200);
  assert.equal(readUsage.mock.callCount(), initialReads);
  await store.updateTask(task.id, row => ({ ...row, title: 'Edit the calendar' }));
  assert.equal((await context()).status, 200);
  assert.ok(readUsage.mock.callCount() > initialReads);
});

test('counter changes invalidate task history without scheduling stage estimates', async t => {
  const { store } = await setup(t);
  const task = await store.createTask(project, { title: 'Update calendar', request: '' });
  const stages = new TaskStages(store, () => false);
  t.after(() => stages.stop());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const summaries = t.mock.method(store, 'listTaskSummaries', async () => []);
  const projects = await store.listProjects();
  t.mock.method(store, 'listProjects', async () => projects);
  stages.start();
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(summaries.mock.callCount(), 1);

  const history = stages.history(task);
  const change = { taskId: task.id, project, path: await store.taskFile(task.id) };
  stages.changed({ ...change, countersOnly: true });
  assert.notEqual(stages.history(task), history);
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(summaries.mock.callCount(), 1);
  stages.changed(change);
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(summaries.mock.callCount(), 2);
  await stages.history(task);
});

test('board reads reuse frozen records and editing reads return mutable copies', async t => {
  const { store, json } = await setup(t);
  const task = await store.createTask(project, { title: 'Check the field guide', request: '' },
    row => ({ ...row, state: 'queued', worker: { epoch: 'test', spent_ms: 10, tokens: 20 } }));
  const read = t.mock.method(store, 'listTaskRecordsForDisplay');
  assert.equal((await json('/api/overview')).status, 200);
  assert.equal(read.mock.callCount(), 1);
  const records = await read.mock.calls[0].result;
  assert.ok(records);
  const [cached] = records;
  assert.equal(cached, (await store.listTaskRecordsForDisplay())[0]);
  assert.throws(() => { (cached as Task).title = 'Changed'; }, TypeError);
  assert.throws(() => { cached.worker!.tokens = 0; }, TypeError);
  const copy = await store.getTask(task.id);
  copy.worker!.tokens = 100;
  const [listed] = await store.listTasks(project);
  listed.worker!.tokens = 200;
  assert.equal(cached.worker!.tokens, 20);
});

test('overview reads each proposal file once and shares it with Needs you', async t => {
  const { store, json } = await setup(t);
  const proposal = await saveProposal(store, { id: '1234', project, kind: 'rule-add', title: 'Add a calendar rule',
    why: 'Keep dates consistent.', path: 'AGENTS.md', before: null, after: 'Use calendar dates.',
    status: 'open', created: new Date(Date.now() - 3 * 86400000).toISOString() });
  const paths = t.mock.method(store, 'path');
  const overview = () => json('/api/overview');
  const { status, data } = await overview();
  assert.equal(status, 200);
  assert.ok(data.proposals.some((row: { id: string }) => row.id === proposal.id));
  assert.ok(data.waiting.some((row: { title: string }) => row.title === proposal.title));
  const reads = () => paths.mock.calls.filter(call => call.arguments.join('/') === `projects/${project}/proposals/${proposal.id}.json`).length;
  assert.equal(reads(), 1);
  await overview();
  assert.equal(reads(), 2);
});

test('machine samples append through day eight, trim to a week and repair partial rows', async t => {
  const { store } = await setup(t);
  const minute = 60_000, day = 1440 * minute;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const path = await store.path('machine-samples.jsonl');
  const row = (at: number) => JSON.stringify({ at, load1: 0, busy: false, heavy: 0, running: [] }) + '\n';
  const older = row(now - 8 * day);
  const recent = row(now - 7 * day + 2 * minute);
  await writeFile(path, older + recent);
  const original = await stat(path);
  await sample(store);
  assert.equal((await stat(path)).ino, original.ino);
  assert.ok((await readFile(path, 'utf8')).startsWith(older + recent));
  assert.equal((await machineReport(store)).samples, 2);

  now += minute;
  await sample(store);
  const contents = await readFile(path, 'utf8');
  assert.ok(contents.startsWith(recent));
  assert.deepEqual(contents.trimEnd().split('\n').map(line => JSON.parse(line).at), [JSON.parse(recent).at, now - minute, now]);
  assert.equal((await machineReport(store)).samples, 3);

  now += minute;
  await appendFile(path, '{"at":');
  await sample(store);
  const repaired = await readFile(path, 'utf8');
  assert.ok(repaired.startsWith(contents));
  assert.equal(JSON.parse(repaired.slice(contents.length)).at, now);
});
