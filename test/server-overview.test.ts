import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './server-fixture.ts';

test('overview identifies a copy with agents disabled', async t => {
  const { json } = await fixture(t, () => ({ workerEnabled: false }));
  assert.equal((await json('/api/overview')).data.worker_enabled, false);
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
