import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { SchedulerShadow, shadowJob, shadowReading, summarizeShadow, type ShadowEvent } from '../src/worker/scheduler-shadow.ts';
import { fixture } from './server-fixture.ts';

test('shadow records decisions and replays old durations to calculate starts and utilization', () => {
  const a = { id: 'a', label: 'Check a', cores: 1, memory: 1, rank: 2 as const, queuedAt: 0, exclusive: 'sim' };
  const b = { ...a, id: 'b', label: 'Check b', queuedAt: 10 };
  const c = { ...b, id: 'c', label: 'Check c', exclusive: 'other' };
  const budget = { cores: 2, memory: 2 };
  const events: ShadowEvent[] = [
    { at: 0, old: 'reading', budget },
    { at: 0, old: 'start', job: a, reason: 'Admitted' },
    { at: 10, old: 'wait', job: b, reason: 'Old slot full' },
    { at: 10, old: 'wait', job: c, reason: 'Old slot full' },
    { at: 20, old: 'finish', job: a, reason: 'Done' },
    { at: 30, old: 'start', job: b, reason: 'Admitted' },
    { at: 40, old: 'finish', job: b, reason: 'Done' },
    { at: 45, old: 'start', job: c, reason: 'Admitted' },
    { at: 50, old: 'finish', job: c, reason: 'Done' },
  ];
  const shadow = new SchedulerShadow('recorded');
  const records = events.map(event => shadow.record(event));
  assert.deepEqual(records[2], {
    session: 'recorded', event: events[2], unsafe: [],
    shadow: [{ id: 'b', action: 'wait', reason: 'sim is in use by a' }],
  });
  assert.ok(records[3].shadow.some(decision => decision.id === 'c' && decision.action === 'start'));
  assert.ok(records[4].shadow.some(decision => decision.id === 'b' && decision.action === 'start'));

  const [day] = summarizeShadow(records);
  assert.deepEqual(day.starts.map(row => [row.id, row.sooner_ms]), [['a', 0], ['b', 10], ['c', 35]]);
  assert.deepEqual(day.old, { waiting_ms: 35, used_core_ms: 20, allowed_core_ms: 70, utilization: 20 / 70 });
  assert.deepEqual(day.shadow, { waiting_ms: 10, used_core_ms: 15, allowed_core_ms: 20, utilization: 0.75 });
  assert.equal(day.observed_ms, 50);
  assert.deepEqual(day.unsafe, []);

  const unsafe = new SchedulerShadow('unsafe', (_budget, _running, waiting) => waiting.map(job => ({ id: job.id, start: true })));
  const unsafeRows = [
    unsafe.record({ at: 0, old: 'reading', budget: { cores: 1, memory: 1 } }),
    unsafe.record(events[1]),
    unsafe.record(events[2]),
    unsafe.record({ at: 11, old: 'reading', budget: { cores: 0, memory: 0 } }),
  ];
  assert.deepEqual(unsafeRows[3].unsafe, []);
  assert.deepEqual(summarizeShadow(unsafeRows)[0].unsafe.map(issue => issue.reason), [
    'Core budget exceeded.', 'Memory budget exceeded.', 'Exclusive resource shared: sim',
  ]);
});

test('machine shadow endpoint summarizes the append-only log and setting stops new records', async t => {
  const { store, json } = await fixture(t);
  shadowReading(store, { cores: 2, memory: 4 }, Date.now());
  const observe = shadowJob(store, 'Demo check', () => ({ cores: 1, memory: 1, rank: 2 }));
  observe('wait', 'Old slot full');
  observe('start', 'Admitted');
  observe('finish', 'Done');

  const first = await json('/api/machine/shadow');
  assert.equal(first.status, 200);
  assert.equal(first.data.enabled, true);
  assert.equal(first.data.write_errors, 0);
  assert.equal(first.data.days.at(-1).decisions, 3);
  const path = await store.path('cache', 'scheduler-decisions.jsonl');
  const log = await readFile(path, 'utf8');
  assert.deepEqual(log.trim().split('\n').map(line => JSON.parse(line).event.old), ['reading', 'wait', 'start', 'finish']);

  assert.equal((await json('/api/settings', 'PUT', { scheduler_shadow: false })).status, 200);
  observe('start', 'Admitted again');
  assert.deepEqual((await json('/api/machine/shadow')).data, { ...first.data, enabled: false });
  assert.equal(await readFile(path, 'utf8'), log);
});
