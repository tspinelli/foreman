import test from 'node:test';
import assert from 'node:assert/strict';
import { batchPlan } from '../src/core/validation.ts';
import { fixture } from './server-fixture.ts';

function answer(ids: string[]) {
  return { items: ids.map((task, i) => ({ task, size: 'small', steps: ['code'], files: [i < 2 ? 'shared.ts' : 'other.ts'], plan_markdown: 'Update the labels.', done_when: 'The labels match.', after: i === 1 ? [ids[0]] : [] })), order: ids };
}

test('batch planning requires every item and prerequisites first', () => {
  const ids = ['a', 'b'], value = answer(ids);
  assert.throws(() => batchPlan({ ...value, items: value.items.slice(1) }, ids));
  assert.throws(() => batchPlan({ ...value, order: ['b', 'a'] }, ids));
  value.items[1].after = [];
  assert.deepEqual(batchPlan(value, ids).plans[1].after, []);
});

test('batch approval queues kept items together and leaves dropped work in the backlog', async t => {
  const { store, json } = await fixture(t);
  const project = 'ibird-react', ids: string[] = [];
  for (const title of ['First', 'Second', 'Dropped']) ids.push((await store.createTask(project, { title, request: title, backlog: true })).id);
  const created = await json(`/api/projects/${project}/batches`, 'POST', { next: 3 });
  assert.equal(created.status, 201);
  const id = created.data.task.id;
  await store.updateTask(id, task => ({ ...task, state: 'ready', batch: { ...task.batch!, ...batchPlan(answer(ids), ids) } }));
  const approve = (order: string[]) => json(`/api/tasks/${id}/batch-approve`, 'POST', { order });
  assert.match((await approve([ids[1], ids[0]])).data.error, /Move Second below First/);
  assert.equal((await store.getTask(ids[0])).backlog, true);
  assert.equal((await approve(ids.slice(0, 2))).status, 200);
  for (const [i, taskId] of ids.slice(0, 2).entries()) {
    const task = await store.getTask(taskId);
    assert.equal(task.state, 'queued');
    assert.equal(task.backlog, false);
    assert.match(task.plan, /Files expected to change[\s\S]*Done when/);
    assert.deepEqual(task.files, ['shared.ts']);
    assert.deepEqual(task.after, i ? [ids[0]] : []);
    assert.deepEqual(task.steps, ['code', 'check']);
  }
  assert.equal((await store.getTask(ids[2])).backlog, true);
  assert.equal((await store.getTask(id)).state, 'done');
  assert.deepEqual((await store.getTask(id)).batch?.approved, ids.slice(0, 2));
});
