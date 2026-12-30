import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ForemanStore, states, transition } from '../src/core/index.ts';
import { pictureUpdateCommand } from '../src/server/picture-update.ts';
import { currentLaunchTree, launchCheckText } from '../src/worker/launch-check.ts';

async function seed(t: TestContext, args: string[], size = '') {
  const root = await mkdtemp(join(tmpdir(), 'foreman-demo-seed-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = join(root, 'data'), cache = join(root, 'cache');
  const env: NodeJS.ProcessEnv = { ...process.env, FOREMAN_DATA: data, FOREMAN_CACHE: cache, FOREMAN_WORKER: 'off', FOREMAN_DEMO_SIZE: size };
  delete env.FOREMAN_PORT;
  if (!size) delete env.FOREMAN_DEMO_SIZE;
  const start = performance.now();
  await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../scripts/demo-data.ts', import.meta.url)), data, ...args], { env });
  t.diagnostic(`Generated ${args.join(' ') || 'default demo'} in ${((performance.now() - start) / 1000).toFixed(2)} s`);
  const store = await ForemanStore.open(data, { watch: false, cache });
  t.after(() => store.close());
  return store;
}

async function atlasSnapshot(store: ForemanStore) {
  const project = await store.getProject('atlas');
  assert.equal(project.name, 'Bird Atlas');
  assert.equal(dirname(project.repo), await store.path('cache'));
  const { stdout } = await promisify(execFile)('git', ['rev-parse', '--verify', `refs/heads/${project.base}^{commit}`], { cwd: project.repo });
  assert.match(stdout.trim(), /^[0-9a-f]{40,64}$/);
  const tasks = (await store.listTasks('atlas')).sort((a, b) => a.id.localeCompare(b.id));
  assert.equal(tasks.length, 300);
  assert.equal(tasks.filter(t => t.backlog).length, 2);
  assert.deepEqual(new Set(tasks.map(t => t.state)), new Set(states));
  const first = Date.parse(tasks[0].created);
  assert.ok(first > Date.now() - 30 * 86_400_000 && first < Date.now() - 7 * 86_400_000);
  const notes = (await store.listNotes('atlas')).map(({ file, content }) => ({ file, content }));
  assert.equal(notes.length, 80);
  const usage = await store.readUsage({ project: 'atlas' });
  assert.ok(usage.length > 200 && usage.every(run => run.tokens.input > run.tokens.cached && run.tokens.output > 0));
  const sample = usage.find(run => run.ended)!;
  assert.deepEqual((await store.readRunReceipt(sample.task, sample.run)).tokens, sample.tokens);

  const ids = new Set(tasks.map(task => task.id));
  const paths = new Set<string>();
  const histories = [];
  for (const task of tasks) {
    const events = await store.readEvents(task.id);
    assert.equal(events[0].type, 'created');
    let from = 'inbox';
    for (const event of events.slice(1)) {
      assert.equal(event.data.from, from);
      from = String(event.data.to);
    }
    assert.equal(from, task.state);
    const text = [task.plan, task.result, ...events.map(e => e.text)].join('\n');
    for (const path of text.match(/\b(?:src|test|docs)\/[\w/-]+\.[\w.]+\b/g) || []) paths.add(path);
    histories.push(events);
  }
  assert.equal(paths.size, 1500);
  const sourceFiles = [...paths].filter(path => path.startsWith('src/'));
  assert.equal(sourceFiles.length, 600);
  assert.ok(sourceFiles.every(path => /^src\/[\w-]+\/[\w-]+\/[\w-]+\.tsx?$/.test(path)));
  const eventCount = histories.reduce((n, events) => n + events.length, 0);
  assert.ok(eventCount >= 1200 && eventCount <= 1800);
  const noteNames = new Set(notes.map(note => note.file));
  for (const note of notes) {
    const related = [...note.content.matchAll(/\]\(([\w-]+\.md)\)/g)].map(m => m[1]);
    assert.ok(related.length && related.every(name => name !== note.file && noteNames.has(name)));
    const linkedTasks = note.content.match(/\batlas-\d{4}\b/g) ?? [];
    assert.ok(linkedTasks.length && linkedTasks.every(id => ids.has(id)));
    const linkedFiles = [...note.content.matchAll(/`([^`]+)`/g)].map(m => m[1]);
    assert.ok(linkedFiles.length && linkedFiles.every(path => paths.has(path)));
  }
  // Keep relative dates and durations so changes to the history distribution are detected too.
  return JSON.stringify({ project: { ...project, repo: 'demo-atlas' }, tasks, histories, notes, usage }, (_, value) =>
    typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(value) ? Date.parse(value) - first : value);
}

test('large demo repeats the same Atlas tasks, linked files, notes and usage', async t => {
  const first = await seed(t, ['--update=1', '--size=large']);
  const second = await seed(t, ['--update=1'], 'large');
  assert.equal(await atlasSnapshot(first), await atlasSnapshot(second));
  for (const store of [first, second]) {
    assert.equal(JSON.parse(await readFile(await store.path('self-update.json'), 'utf8')).tasks.length, 1);
    assert.deepEqual(new Set((await store.listProjects()).map(p => p.id)), new Set(['ibird-react', 'field-guide', 'atlas']));
  }
  const next = await first.createTask('atlas', { title: 'New field observation', request: 'Add a field observation.' });
  assert.equal(next.id, 'atlas-0301');
});

test('default demo keeps its two projects and the update option works after size', async t => {
  const small = await seed(t, []);
  const updated = await seed(t, ['--size=small', '--update=2'], 'large');
  for (const store of [small, updated]) assert.deepEqual(new Set((await store.listProjects()).map(p => p.id)), new Set(['ibird-react', 'field-guide']));
  assert.equal(JSON.parse(await readFile(await updated.path('self-update.json'), 'utf8')).tasks.length, 2);
  assert.equal(await pictureUpdateCommand(await small.getProject('field-guide')), 'cd client && npm run test:visual:update');
  const tasks = await small.listTasks('ibird-react');
  assert.ok(tasks.every(task => task.needs_you_reason !== launchCheckText));
  const stuck = tasks.find(task => task.title === 'Keep photo labels after the gallery reloads');
  assert.ok(stuck && stuck.state === 'stuck');
  assert.ok(stuck.launch_check?.files.length);
  assert.ok(!stuck.launch_check.confirmed_at);
  assert.equal(transition(stuck, 'accept-anyway').ok, true);
  const unknown = tasks.find(task => task.launch_check?.unknown_tree);
  assert.ok(unknown && unknown.launch_check?.target === 'iPhone');
  assert.equal(unknown.launch_check.unknown_tree, await currentLaunchTree(unknown));
  assert.deepEqual(tasks.filter(task => task.trying?.running && task.trying.demo).map(task => task.state).sort(), ['checking', 'queued', 'ready', 'ready']);
});

test('fresh demo starts with no projects or tasks', async t => {
  const store = await seed(t, ['--fresh']);
  assert.deepEqual(await store.listProjects(), []);
  assert.deepEqual(await store.listTasks(), []);
});
