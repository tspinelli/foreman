import test from 'node:test';
import assert from 'node:assert/strict';
import type { ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { EventEmitter, once } from 'node:events';
import syncFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, relative } from 'node:path';
import { ForemanStore } from '../src/core/index.ts';
import { LiveStream } from '../src/server/stream.ts';
import { addSampleProject } from './server-fixture.ts';

test('counter saves and their watcher echoes send no task message, but a state change does', { timeout: 5000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'foreman-stream-'));
  const store = await ForemanStore.open(dir, { watch: false });
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  await addSampleProject(store, dir);
  const { id } = await store.createTask('ibird-react', { title: 'Live updates', request: '' });
  await store.updateTask(id, task => ({ ...task, state: 'running', worker: { epoch: 'run', spent_ms: 0, tokens: 0 } }));
  const projects = join(store.root, 'projects');
  let echo!: (event: string, name: string) => void;
  const watch = t.mock.method(syncFs, 'watch', (folder: string, _options: unknown, changed: typeof echo) => {
    if (folder === projects) echo = changed;
    return Object.assign(new EventEmitter(), { close() {} });
  });
  syncBuiltinESMExports();
  try { store.startWatching(); } finally { watch.mock.restore(); syncBuiltinESMExports(); }
  const stream = new LiveStream(store);
  t.after(() => stream.close());
  const messages: string[] = [];
  await stream.connect({ writeHead() {}, flushHeaders() {}, on() {}, end() {}, writableLength: 0,
    write(frame: string) { if (frame.startsWith('event: task\n')) messages.push(frame); },
  } as unknown as ServerResponse);
  await store.updateTask(id, task => ({ ...task, worker: { ...task.worker!, spent_ms: 1000, tokens: 10 }, tests_spent_ms: 500 }));
  const saved = once(store.changes, 'change');
  echo('rename', relative(projects, await store.taskFile(id)));
  await saved;
  assert.equal(messages.length, 0);
  await store.updateTask(id, task => ({ ...task, state: 'checking' }));
  assert.ok(messages.some(frame => frame.includes(id)));
});

test('note and shared skill saves notify the open project pages', async t => {
  const { runInNewContext } = await import('node:vm');
  const { fixture } = await import('./server-fixture.ts');
  const { store } = await fixture(t, undefined, { inMemory: true });
  const stream = new LiveStream(store);
  t.after(() => stream.close());
  const messages: string[] = [];
  await stream.connect({ writeHead() {}, flushHeaders() {}, on() {}, end() {}, writableLength: 0,
    write(frame: string) { if (frame.startsWith('event: overview\n')) messages.push(frame.split('data: ')[1]); },
  } as unknown as ServerResponse);
  messages.length = 0;
  await store.writeNote('ibird-react', 'topic-birds.md', 'Birds');
  store.changes.emit('change', { path: join(store.root, 'skills', 'bird-care') });
  assert.deepEqual(messages.map(data => JSON.parse(data)), [{ project: 'ibird-react', context: true }, { context: true }]);

  const source = syncFs.readFileSync(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const handler = source.slice(source.indexOf('es.addEventListener("overview"'), source.indexOf('es.addEventListener("activity"'));
  for (const current of [{ p: 'ibird-react' }, { p: 'other' }]) {
    let calls = 0;
    const listener = runInNewContext(handler, {
      es: { addEventListener: (_name: string, fn: Function) => fn }, current, views: { graph: current },
      liveProjects: new Set(), liveOverview: false, overviewDirty: false, refreshSoon() { calls++; },
    });
    for (const data of messages) listener({ data });
    assert.equal(calls, current.p === 'ibird-react' ? 2 : 1);
  }
});
