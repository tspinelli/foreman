import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { restartStop } from '../src/core/task-stop.ts';
import { ForemanError, ownerActions, type Task } from '../src/core/types.ts';
import { fixture } from './context-fixture.ts';

test('only the transition table directly sets the stuck state, and stuck is not an owner action', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  // The event-kind lookup and the two retry preconditions do not write task state.
  const nonWrites = new Map([
    ['src/core/owner-asks.ts', "const legacyKinds: Record<string, AskKind> = { stuck: 'stuck',"],
    ['src/server/app.ts', "store.transition(match[1], 'retry', undefined, { state: 'stuck', beforeSave:"],
    ['src/server/operator.ts', "this.store.transition(id, 'retry', undefined, { state: 'stuck', event: stamp }"],
  ]);
  const directStop = /\bstate\s*=\s*(['"`])stuck\1|(?:\b(?:state|stuck)\b|'(?:state|stuck)'|"(?:state|stuck)")\s*:\s*(['"`])stuck\2/g;
  const violations: string[] = [];
  for (const area of ['core', 'worker', 'server', 'integrations']) {
    const entries = await readdir(join(root, 'src', area), { recursive: true, withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
      const path = join(entry.parentPath, entry.name);
      const file = relative(root, path);
      if (file === 'src/core/transitions.ts') continue;
      const source = await readFile(path, 'utf8');
      const nonWrite = nonWrites.get(file);
      const checked = nonWrite ? source.replace(nonWrite, ' '.repeat(nonWrite.length)) : source;
      for (const match of checked.matchAll(directStop)) {
        const line = source.slice(0, match.index).split('\n').length;
        violations.push(`${file}:${line}`);
      }
    }
  }
  assert.deepEqual(violations.sort(), [], 'Use store.transition to stop a task.');
  assert.ok(!(ownerActions as readonly string[]).includes('stuck'), 'Stuck is reserved for internal transitions.');
});

test('the store retries a restart once through the stop sorter', async t => {
  const { store } = await fixture(t);
  const { id } = await store.createTask('trial', { title: 'Interrupted task', request: '' });
  const epoch = 'interrupted-run';
  await store.updateTask(id, task => ({ ...task, state: 'running', worker: { epoch, spent_ms: 0, tokens: 0 } }));

  assert.ok((await store.transition(id, 'stuck', restartStop, { epoch })).ok);
  assert.equal((await store.getTask(id)).state, 'running');
  const retried = (await store.readEvents(id)).at(-1);
  assert.equal(retried?.type, 'hiccup-retried');
  assert.equal(retried?.data.hiccup, 'restart');

  assert.ok((await store.transition(id, 'stuck', restartStop, { epoch })).ok);
  const stopped = await store.getTask(id);
  assert.equal(stopped.state, 'stuck');
  assert.match(stopped.needs_you_reason, /This happened again/);
});

test('updateTask refuses to save a newly stuck state', async t => {
  const { store } = await fixture(t);
  const { id } = await store.createTask('trial', { title: 'Direct stop', request: '' });
  const path = await store.taskFile(id);
  const before = await readFile(path, 'utf8');
  const state: Task['state'] = 'stuck';

  await assert.rejects(store.updateTask(id, task => ({ ...task, state })), {
    name: ForemanError.name,
    message: 'A task can only be stopped through the stop sorter.',
  });
  assert.equal(await readFile(path, 'utf8'), before);
});
