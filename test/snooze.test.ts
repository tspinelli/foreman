import assert from 'node:assert/strict';
import test from 'node:test';
import { postNotice, taskNotices } from '../src/core/task-notices.ts';
import { fixture } from './server-fixture.ts';

test('a waiting task can snooze until a deadline, Wake or a change in what needs review', async t => {
  const { store, json } = await fixture(t, undefined, { inMemory: true });
  const { id } = await store.createTask('ibird-react', { title: 'Review a report', request: '', kind: 'research' });
  const post = (duration: string) => json('/api/tasks/' + id + '/snooze', 'POST', { for: duration });
  const saved = async () => (await store.getTask(id)).snooze;
  assert.equal((await post('day')).status, 409);
  const waiting = { state: 'ready' as const, needs_you: true, needs_you_reason: 'Read the report.' };
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { updated } = await store.updateTask(id, task => ({ ...task, ...waiting }));
  t.mock.timers.setTime(Date.now() + 1000);
  for (const [duration, days] of [['day', 1], ['week', 7]] as const) {
    const start = Date.now(), offset = days * 86_400_000;
    assert.equal((await post(duration)).status, 200);
    assert.equal((await store.getTask(id)).updated, updated);
    const snooze = await saved();
    assert.equal(snooze?.state, waiting.state);
    assert.equal(snooze?.reason, waiting.needs_you_reason);
    const until = Date.parse(snooze!.until!);
    assert.ok(until >= start + offset && until <= Date.now() + offset);
  }
  assert.equal((await post('wake')).status, 200);
  assert.equal(await saved(), undefined);
  assert.equal((await store.getTask(id)).updated, updated);
  assert.equal((await post('reopen')).status, 200);
  assert.equal((await store.getTask(id)).updated, updated);
  await json('/api/tasks/' + id + '/seen', 'POST');
  assert.deepEqual(await saved(), { state: waiting.state, reason: waiting.needs_you_reason });
  await store.updateTask(id, task => ({ ...task, state: 'questions' }));
  await store.updateTask(id, task => ({ ...task, ...waiting }));
  assert.equal(await saved(), undefined);
  await post('reopen');
  await store.updateTask(id, task => ({ ...task, needs_you_reason: 'Review the revised report.' }));
  assert.equal(await saved(), undefined);
});

test('the suggestion snooze route accepts day and wake and rejects invalid durations and unknown ids', async t => {
  const { store, json } = await fixture(t, undefined, { inMemory: true });
  await postNotice(store, 'ibird-react', { title: 'Review a follow-up', request: '' });
  const [{ id }] = await taskNotices(store);
  const post = (duration: string, notice = id) => json('/api/task-notices/' + notice + '/snooze', 'POST', { for: duration });
  const day = await post('day');
  assert.equal(day.status, 200);
  assert.ok(day.data.snooze.until);
  const wake = await post('wake');
  assert.equal(wake.status, 200);
  assert.equal(wake.data.snooze, undefined);
  const invalid = await post('soon');
  assert.equal(invalid.status, 400);
  assert.equal(invalid.data.error, 'Choose how long to snooze this suggestion, or press Wake.');
  assert.equal((await post('day', 'unknown')).status, 404);
});
